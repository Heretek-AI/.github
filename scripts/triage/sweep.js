'use strict';

// Daily backlog sweep. Selection is bounded and oldest-first; the only write is
// the needs-repro demotion (add `needs triage`, remove `needs repro`). This
// module has no path that closes an issue.
//
// Demotion discovery is deliberately independent of the general age window: a
// second bounded query fetches needs-repro candidates by label, so no number of
// older needs-triage issues can starve the demotion pass.

const { clampMaxItems, MAX_SWEEP_ITEMS } = require('./collect');

const DEMOTE_AFTER_DAYS = 14;
// The timeline endpoint is ascending and has no reverse order. A single 100
// event page is not the event log: a needs-repro label applied after 100 prior
// events would be invisible. Page through a bounded prefix, then probe one page
// past the cap when all ten pages are full. That distinguishes an exactly-full
// final page from a truncated timeline. If the terminal probe cannot establish
// completeness, treat the label age as unknown rather than falling back to
// updated_at as if it were the label age.
const TIMELINE_PAGE_SIZE = 100;
const TIMELINE_MAX_PAGES = 10;
const TIMELINE_MAX = TIMELINE_PAGE_SIZE * TIMELINE_MAX_PAGES;
const TIMELINE_PROBE_PAGE_SIZE = 100;
const TIMELINE_PROBE_MAX = 100;
const TIMELINE_PROBE_MAX_PAGES = 1;
const TIMELINE_MAX_REQUESTS = TIMELINE_MAX_PAGES + TIMELINE_PROBE_MAX_PAGES;
const ISSUE_LIST_FACTOR = 3;
const ISSUE_LIST_MAX = 100;
const REPRO_LABEL = 'needs repro';
const TRIAGE_LABEL = 'needs triage';

function labelNames(labels) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const label of labels) {
    const name = typeof label === 'string' ? label : (label && typeof label.name === 'string' ? label.name : null);
    if (name !== null && !names.includes(name)) names.push(name);
  }
  return names;
}

function createdAtTime(issue) {
  const value = issue && (issue.created_at || issue.createdAt);
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

function oldestFirst(left, right) {
  const delta = createdAtTime(left) - createdAtTime(right);
  if (delta !== 0) return delta;
  return (left.number || 0) - (right.number || 0);
}

function isSweepCandidate(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.pull_request) return false;
  if (issue.state !== undefined && issue.state !== 'open') return false;
  const labels = labelNames(issue.labels);
  return labels.includes(TRIAGE_LABEL) || labels.includes(REPRO_LABEL);
}

// Bound for each discovery query: enough items to fill the selection budget
// with a reserve, never more than the hard list cap. A non-integer limit falls
// back to the default budget rather than producing NaN (which the paginator
// would silently read as "use the 300-item default").
function listBound(limit) {
  const budget = Number.isInteger(limit) && limit > 0 ? limit : MAX_SWEEP_ITEMS;
  return Math.min(ISSUE_LIST_MAX, Math.max(budget, budget * ISSUE_LIST_FACTOR));
}

// Merge independently fetched pages into one candidate set. The needs-repro
// query and the general age window overlap, so dedupe by issue number.
function mergeCandidates(lists) {
  const byNumber = new Map();
  let anonymous = 0;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const issue of list) {
      if (!issue || typeof issue !== 'object') continue;
      let key;
      if (Number.isInteger(issue.number)) {
        key = `number:${issue.number}`;
      } else {
        anonymous += 1;
        key = `anonymous:${anonymous}`;
      }
      if (!byNumber.has(key)) byNumber.set(key, issue);
    }
  }
  return [...byNumber.values()];
}

// At most maxItems (hard-capped at 25), oldest-first, tie-broken by number.
//
// The demotion pass gets its own share of the budget: needs-repro candidates
// are selected first, then needs-triage fills the remainder. Choosing purely by
// age across both states lets a backlog of older needs-triage issues starve
// every needs-repro demotion forever.
function selectSweepItems(issues, maxItems) {
  const limit = clampMaxItems(maxItems, MAX_SWEEP_ITEMS);
  if (!Array.isArray(issues)) return [];
  const candidates = issues.filter(isSweepCandidate).slice().sort(oldestFirst);
  const isRepro = (issue) => labelNames(issue.labels).includes(REPRO_LABEL);
  const repro = candidates.filter(isRepro).slice(0, limit);
  const triage = candidates
    .filter((issue) => !isRepro(issue))
    .slice(0, Math.max(0, limit - repro.length));
  return [...repro, ...triage].sort(oldestFirst).slice(0, limit);
}

// Most recent labeled/unlabeled event for `needs repro`. Returns an ISO string
// for the moment it was added, or null when the timeline gives no evidence.
function findNeedsReproLabeledAt(events) {
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || typeof event !== 'object') continue;
    const name = event.label && typeof event.label.name === 'string' ? event.label.name : null;
    if (name !== 'needs repro') continue;
    if (event.event === 'labeled') {
      const timestamp = typeof event.created_at === 'string' ? event.created_at : event.createdAt;
      return typeof timestamp === 'string' ? timestamp : null;
    }
    if (event.event === 'unlabeled') return null;
  }
  return null;
}

// A capped ascending prefix is never label-age evidence: later events beyond
// the fetched pages may have removed and re-applied the label. Check the cap
// before scanning prefix events, so even an old visible label event cannot
// anchor demotion. For a complete timeline, prefer the moment the label was
// applied. The conservative fallback to updated_at (label changes touch it) is
// reserved for a timeline that is genuinely unavailable (the endpoint errored or
// does not exist). created_at is never label-age evidence: an issue can be old
// while its current needs-repro label is new. A timeline that is fully available
// and still has no `needs repro` labeled event is evidence of absence: the issue
// carries the label but the event log never shows it being applied, so returning
// updated_at would silently convert "14 days with the label" into "14 days of
// inactivity". When the bounded timeline budget was exhausted, the age is
// unknown regardless of visible prefix events. Both unknown paths make the
// caller skip demotion and report the distinct basis.
function resolveReproAnchor(events, issue, timeline) {
  if (timeline && timeline.capped === true) {
    return { since: null, basis: 'unknown-capped', capped: true };
  }
  const labeledAt = findNeedsReproLabeledAt(events);
  if (labeledAt !== null) return { since: labeledAt, basis: 'label-event' };
  // The timeline was read to the end and simply never had a needs-repro event.
  if (timeline && timeline.available === true) {
    return { since: null, basis: 'unknown-no-event' };
  }
  const updatedAt = issue && (issue.updated_at || issue.updatedAt);
  if (typeof updatedAt === 'string' && Number.isFinite(new Date(updatedAt).getTime())) {
    return { since: updatedAt, basis: 'updated-at' };
  }
  return null;
}

// Fetch the ascending timeline in at most eleven bounded requests: ten prefix
// pages, followed by a single terminal probe only when the prefix fills the
// cap. A full prefix alone does not prove truncation; exactly 1,000 events is
// complete when page 11 is empty. A failed or malformed probe leaves that fact
// unknown, which must suppress both prefix anchors and the updated_at fallback.
async function fetchTimeline(client, number) {
  if (typeof client.getIssueTimeline !== 'function') {
    return { events: [], capped: false, available: false };
  }

  let events;
  try {
    events = await client.getIssueTimeline(number, {
      max: TIMELINE_MAX,
      perPage: TIMELINE_PAGE_SIZE,
      maxPages: TIMELINE_MAX_PAGES,
    });
  } catch (error) {
    // The initial timeline is optional evidence; only updated_at is permitted.
    return { events: [], capped: false, available: false };
  }
  if (!Array.isArray(events)) return { events: [], capped: false, available: false };
  if (events.length < TIMELINE_MAX) return { events, capped: false, available: true };

  try {
    const terminal = await client.getIssueTimeline(number, {
      page: TIMELINE_MAX_PAGES + 1,
      perPage: TIMELINE_PROBE_PAGE_SIZE,
      max: TIMELINE_PROBE_MAX,
      maxPages: TIMELINE_PROBE_MAX_PAGES,
    });
    if (!Array.isArray(terminal)) return { events, capped: true, available: true };
    if (terminal.length === 0) return { events, capped: false, available: true };
    return { events, capped: true, available: true };
  } catch (error) {
    return { events, capped: true, available: true };
  }
}

function ageInDays(since, now) {
  const sinceTime = new Date(since).getTime();
  const nowTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(sinceTime) || !Number.isFinite(nowTime)) return null;
  return (nowTime - sinceTime) / 86400000;
}

async function runSweep(input) {
  const options = input || {};
  const client = options.client;
  if (!client || typeof client.repository !== 'string') {
    throw new TypeError('client with a repository is required');
  }
  const limit = clampMaxItems(options.maxItems, MAX_SWEEP_ITEMS);
  const now = options.now === undefined ? new Date() : options.now;
  const dryRun = options.dryRun === true;
  // A zero-item sweep must do no work at all, not two bounded list calls.
  if (limit === 0) {
    return { ok: true, dryRun, maxItems: 0, inspected: 0, demoted: 0, actions: [] };
  }
  const listMax = listBound(limit);

  // Two independent, bounded discovery windows:
  //  1. needs-repro candidates fetched directly by label, so an arbitrarily
  //     large backlog of older needs-triage issues can never hide them; the
  //     demotion budget is therefore guaranteed regardless of issue age order.
  //     created-asc is NOT a staleness order: an older non-stale needs-repro
  //     issue can occupy a slot ahead of a newer stale one. The label-scoped
  //     window is still bounded, so a pathological set of young needs-repro
  //     issues can delay (not permanently hide) demotion; the next sweep picks
  //     them up as they age.
  //  2. the general oldest-first window that supplies needs-triage work.
  // Both queries are capped by listMax (<= ISSUE_LIST_MAX), so total work is
  // bounded at 2 * ISSUE_LIST_MAX items regardless of backlog size.
  const reproIssues = await client.listIssues({
    labels: REPRO_LABEL,
    state: 'open',
    sort: 'created',
    direction: 'asc',
    max: listMax,
  });
  const issues = await client.listIssues({
    state: 'open',
    sort: 'created',
    direction: 'asc',
    max: listMax,
  });
  const selected = selectSweepItems(mergeCandidates([reproIssues, issues]), limit);
  const actions = [];
  let demoted = 0;

  for (const issue of selected) {
    // A malformed candidate (missing or non-integer number) must never abort
    // the whole sweep via a client assertion. Skip it with a visible reason.
    if (!issue || !Number.isInteger(issue.number) || issue.number <= 0) {
      actions.push({ number: issue && issue.number, action: 'skipped', reason: 'invalid-issue-number' });
      continue;
    }
    const labels = labelNames(issue.labels);
    if (!labels.includes(REPRO_LABEL)) {
      actions.push({ number: issue.number, action: 'kept', reason: 'no needs-repro-label' });
      continue;
    }

    const timeline = await fetchTimeline(client, issue.number);
    const anchor = resolveReproAnchor(timeline.events, issue, timeline);
    if (anchor !== null && anchor.capped === true) {
      actions.push({
        number: issue.number,
        action: 'skipped',
        reason: 'timeline-capped',
        ageBasis: 'unknown-capped',
      });
      continue;
    }
    if (anchor !== null && anchor.since === null) {
      // A complete timeline without a needs-repro labeled event: the label age
      // is unknown, so demoting on updated_at would guess. Report it apart from
      // the capped case so the reason is visible.
      actions.push({
        number: issue.number,
        action: 'skipped',
        reason: 'timeline-complete-no-event',
        ageBasis: 'unknown-no-event',
      });
      continue;
    }
    if (anchor === null) {
      actions.push({ number: issue.number, action: 'skipped', reason: 'no-label-evidence' });
      continue;
    }

    const days = ageInDays(anchor.since, now);
    if (days === null) {
      actions.push({ number: issue.number, action: 'skipped', reason: 'invalid-label-evidence' });
      continue;
    }
    if (days < DEMOTE_AFTER_DAYS) {
      actions.push({ number: issue.number, action: 'kept', reason: 'within-14-days', ageDays: days, ageBasis: anchor.basis });
      continue;
    }

    if (dryRun) {
      actions.push({ number: issue.number, action: 'would-demote', ageDays: days, ageBasis: anchor.basis });
      continue;
    }

    // Add first, then remove: never leave the issue without a state label.
    await client.addLabels(issue.number, [TRIAGE_LABEL]);
    await client.removeLabel(issue.number, REPRO_LABEL);
    demoted += 1;
    actions.push({ number: issue.number, action: 'demoted', ageDays: days, ageBasis: anchor.basis });
  }

  return {
    ok: true,
    dryRun,
    maxItems: limit,
    inspected: selected.length,
    demoted,
    actions,
  };
}

module.exports = {
  DEMOTE_AFTER_DAYS,
  TIMELINE_PAGE_SIZE,
  TIMELINE_MAX_PAGES,
  TIMELINE_MAX,
  TIMELINE_PROBE_PAGE_SIZE,
  TIMELINE_PROBE_MAX,
  TIMELINE_PROBE_MAX_PAGES,
  TIMELINE_MAX_REQUESTS,
  REPRO_LABEL,
  TRIAGE_LABEL,
  listBound,
  mergeCandidates,
  selectSweepItems,
  findNeedsReproLabeledAt,
  resolveReproAnchor,
  fetchTimeline,
  ageInDays,
  runSweep,
};
