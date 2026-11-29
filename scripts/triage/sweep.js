'use strict';

// Daily backlog sweep. Selection is bounded and oldest-first; the only write is
// the needs-repro demotion (add `needs triage`, remove `needs repro`). This
// module has no path that closes an issue.

const { clampMaxItems, MAX_SWEEP_ITEMS } = require('./collect');

const DEMOTE_AFTER_DAYS = 14;
const TIMELINE_MAX = 100;
const ISSUE_LIST_FACTOR = 3;
const ISSUE_LIST_MAX = 100;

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
  return labels.includes('needs triage') || labels.includes('needs repro');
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
  const isRepro = (issue) => labelNames(issue.labels).includes('needs repro');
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

// Prefer the moment the label was applied. If the timeline is unavailable, fall
// back to updated_at (label changes touch it) and finally created_at, so the
// sweep still works against a minimal API surface.
function resolveReproAnchor(events, issue) {
  const labeledAt = findNeedsReproLabeledAt(events);
  if (labeledAt !== null) return { since: labeledAt, basis: 'label-event' };
  for (const [basis, value] of [
    ['updated-at', issue && (issue.updated_at || issue.updatedAt)],
    ['created-at', issue && (issue.created_at || issue.createdAt)],
  ]) {
    if (typeof value !== 'string') continue;
    if (Number.isFinite(new Date(value).getTime())) return { since: value, basis };
  }
  return null;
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
  const listMax = Math.min(ISSUE_LIST_MAX, Math.max(limit, limit * ISSUE_LIST_FACTOR));

  const issues = await client.listIssues({
    state: 'open',
    sort: 'created',
    direction: 'asc',
    max: listMax,
  });
  const selected = selectSweepItems(issues, limit);
  const actions = [];
  let demoted = 0;

  for (const issue of selected) {
    const labels = labelNames(issue.labels);
    if (!labels.includes('needs repro')) {
      actions.push({ number: issue.number, action: 'kept', reason: 'no needs-repro-label' });
      continue;
    }

    let events = [];
    if (typeof client.getIssueTimeline === 'function') {
      try {
        events = await client.getIssueTimeline(issue.number, { max: TIMELINE_MAX, perPage: 100 });
      } catch (error) {
        // Timeline is optional evidence; fall back to updated_at/created_at.
        events = [];
      }
    }
    const anchor = resolveReproAnchor(events, issue);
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
    await client.addLabels(issue.number, ['needs triage']);
    await client.removeLabel(issue.number, 'needs repro');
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
  TIMELINE_MAX,
  selectSweepItems,
  findNeedsReproLabeledAt,
  resolveReproAnchor,
  ageInDays,
  runSweep,
};
