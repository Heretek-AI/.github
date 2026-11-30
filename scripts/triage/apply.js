'use strict';

// The only module that writes. It can:
//   - add labels,
//   - remove labels from the triage-managed set (state, priority, area) except
//     needs-human, which is never removed,
//   - upsert exactly one marker comment per subject,
//   - create or update exactly one rolling CI tracker issue per workflow.
// There is no close, merge, ready-for-review, or file-system path here.

const {
  validateVerdict,
  CLASSIFICATION_LABELS,
  PRIORITY_LABELS,
  STATE_LABELS,
  NEEDS_HUMAN,
  SUBJECT_KINDS,
} = require('./verdict');
const { AREA_LABELS } = require('./pr-checks');
const { TRIAGE_COMMENT_MARKER, buildTriageComment, isBotAuthor } = require('./markers');
const { upsertTracker } = require('./tracker');

// The comments endpoint is oldest-first and has no reverse ordering, so the
// rolling marker is located from the NEWEST end: the issue's own comment count
// gives the last page, and the scan walks backwards toward older pages until it
// finds the bot's marker. Scanning oldest-first stopped at a fixed 600-comment
// prefix, so a marker at position 601+ was invisible and every later run posted
// a duplicate comment. The backwards walk is still hard-bounded at six pages
// (600 comments), so both the found and not-found cases cost a small, fixed
// number of GETs and a flooded thread cannot inflate the per-apply request
// count. When the payload does not declare a comment count the scan falls back
// to the same bounded walk in the oldest-first direction.
const COMMENTS_PER_PAGE = 100;
const COMMENT_SCAN_MAX_PAGES = 6;
const COMMENT_SCAN_MAX = COMMENTS_PER_PAGE * COMMENT_SCAN_MAX_PAGES;

const ALLOWED_LABELS = Object.freeze([
  ...CLASSIFICATION_LABELS,
  ...STATE_LABELS,
  NEEDS_HUMAN,
  ...PRIORITY_LABELS,
  ...AREA_LABELS,
]);

// Reconciliation only applies to triage-managed labels. Classification labels
// and needs-human are additive: automation never removes them.
const REMOVABLE_LABELS = Object.freeze([
  ...STATE_LABELS,
  ...PRIORITY_LABELS,
  ...AREA_LABELS,
]);

function normalizeLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const label of labels) {
    const name = typeof label === 'string' ? label : (label && typeof label.name === 'string' ? label.name : null);
    if (name !== null && !names.includes(name)) names.push(name);
  }
  return names;
}

function desiredLabelsFor(verdict) {
  const labels = new Set();
  if (CLASSIFICATION_LABELS.includes(verdict.classification)) {
    labels.add(verdict.classification);
  }
  if (verdict.priority) {
    labels.add(`priority/${verdict.priority}`);
  }
  if (verdict.state) {
    labels.add(verdict.state);
  }
  for (const area of verdict.areas) {
    if (AREA_LABELS.includes(area)) labels.add(area);
  }
  if (verdict.suspectedInjection === true) {
    labels.add(NEEDS_HUMAN);
  }
  return [...labels].filter((label) => ALLOWED_LABELS.includes(label)).sort();
}

// Only the bot's own marker counts. An attacker can pre-comment the marker;
// without the author check their comment becomes the dedupe key and the PATCH
// fails after labels were already written.
function isOwnMarkerComment(comment, botLogin) {
  return Boolean(comment
    && typeof comment.body === 'string'
    && comment.body.includes(TRIAGE_COMMENT_MARKER)
    && isBotAuthor(comment.user, botLogin));
}

// Locate the bot's rolling marker without ever reading the whole thread. With a
// declared comment count the scan starts at the last page and walks backwards
// within COMMENT_SCAN_MAX_PAGES; without one it falls back to the bounded
// oldest-first walk. Both paths issue at most COMMENT_SCAN_MAX_PAGES GETs.
async function findOwnMarkerComment({ client, number, commentCount, botLogin }) {
  if (!Number.isInteger(commentCount) || commentCount < 0) {
    const comments = await client.listComments(number, {
      max: COMMENT_SCAN_MAX,
      perPage: COMMENTS_PER_PAGE,
      maxPages: COMMENT_SCAN_MAX_PAGES,
      stopWhen: (batch) => batch.some((comment) => isOwnMarkerComment(comment, botLogin)),
    });
    const list = Array.isArray(comments) ? comments : [];
    return list.find((comment) => isOwnMarkerComment(comment, botLogin)) || null;
  }
  const lastPage = Math.max(1, Math.ceil(commentCount / COMMENTS_PER_PAGE));
  const firstPage = Math.max(1, lastPage - COMMENT_SCAN_MAX_PAGES + 1);
  for (let page = lastPage; page >= firstPage; page -= 1) {
    const batch = await client.listComments(number, {
      max: COMMENTS_PER_PAGE,
      perPage: COMMENTS_PER_PAGE,
      maxPages: 1,
      page,
    });
    const list = Array.isArray(batch) ? batch : [];
    const existing = list.find((comment) => isOwnMarkerComment(comment, botLogin));
    if (existing) return existing;
    // An empty page means the declared count was overstated; the thread ends
    // before here, so older pages cannot contain a newer marker. Stop early.
    if (list.length === 0) break;
  }
  return null;
}

async function applyComment({ client, number, commentCount, verdict, dryRun, botLogin }) {
  const body = buildTriageComment(verdict);
  const existing = await findOwnMarkerComment({ client, number, commentCount, botLogin });

  if (existing) {
    if (existing.body === body) return 'unchanged';
    if (dryRun) return 'would-update';
    await client.updateComment(existing.id, body);
    return 'updated';
  }

  if (dryRun) return 'would-create';
  await client.createComment(number, body);
  return 'created';
}

async function applyIssueOrPull(input) {
  const { client, verdict, dryRun, now, botLogin } = input;
  const number = verdict.subject.number;
  const issue = await client.getIssue(number);
  const current = normalizeLabelNames(issue && issue.labels);
  const desired = desiredLabelsFor(verdict);

  const toAdd = desired.filter((label) => !current.includes(label));
  // A null state/priority verdict field means "no opinion", not "remove the
  // label". Unlike areas, dropping state or priority would silently de-queue an
  // issue, so those dimensions are only reconciled when the verdict names them.
  const toRemove = current
    .filter((label) => {
      if (label === NEEDS_HUMAN) return false;
      if (STATE_LABELS.includes(label)) return verdict.state !== null && !desired.includes(label);
      if (PRIORITY_LABELS.includes(label)) return verdict.priority !== null && !desired.includes(label);
      if (AREA_LABELS.includes(label)) return !desired.includes(label);
      return false;
    })
    .sort();

  if (!dryRun) {
    if (toAdd.length > 0) await client.addLabels(number, toAdd);
    for (const label of toRemove) {
      // Defensive second guard: needs-human is one-way even if the removable
      // set is ever widened by mistake.
      if (label === NEEDS_HUMAN) continue;
      await client.removeLabel(number, label);
    }
  }

  // getIssue already reported the true comment total; reuse it instead of
  // paying for another request just to address the last comments page.
  const commentCount = issue && Number.isInteger(issue.comments) ? issue.comments : undefined;
  const commentAction = await applyComment({ client, number, commentCount, verdict, dryRun, botLogin });

  return {
    ok: true,
    dryRun,
    applied: !dryRun,
    subject: verdict.subject,
    desiredLabels: desired,
    labelsAdded: dryRun ? [] : toAdd,
    labelsRemoved: dryRun ? [] : toRemove,
    plannedLabelsAdded: toAdd,
    plannedLabelsRemoved: toRemove,
    commentAction,
    tracker: null,
    suspectedInjection: verdict.suspectedInjection,
    appliedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
  };
}

async function applyCi(input) {
  const { client, verdict, dryRun, now, botLogin } = input;
  const tracker = await upsertTracker({
    client,
    workflow: verdict.subject.workflow,
    runId: verdict.subject.runId,
    summary: verdict.summary,
    reasons: verdict.reasons,
    suspectedInjection: verdict.suspectedInjection,
    botLogin,
    updatedAt: now,
    dryRun,
  });
  return {
    ok: true,
    dryRun,
    applied: !dryRun,
    subject: verdict.subject,
    desiredLabels: [],
    labelsAdded: [],
    labelsRemoved: [],
    plannedLabelsAdded: [],
    plannedLabelsRemoved: [],
    commentAction: 'skipped',
    tracker,
    suspectedInjection: verdict.suspectedInjection,
    appliedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
  };
}

// The verdict is untrusted review output. It may only describe the subject the
// apply job was triggered for, and that expectation comes from the caller, not
// from the verdict. Both the kind and the number must match: comparing only the
// number lets an issue-triggered verdict claim `kind: "ci"` with the issue
// number as `runId` and route into the CI tracker writer (creating arbitrary
// bot-authored issues). There is no defaulting to the verdict's own subject: a
// missing or invalid expectation is an error, never a silent skip.
function checkSubjectBinding(verdict, expectedSubject, repository) {
  const errors = [];
  if (!expectedSubject || typeof expectedSubject !== 'object') {
    errors.push({
      path: 'subject.kind',
      message: 'the triggering subject kind is required',
    });
    return errors;
  }
  if (expectedSubject.repository !== undefined && expectedSubject.repository !== repository) {
    errors.push({
      path: 'subject.repository',
      message: `verdict applies to ${repository}, not ${expectedSubject.repository}`,
    });
  }
  const expectedKind = expectedSubject.kind;
  const hasExpectedKind = SUBJECT_KINDS.includes(expectedKind);
  if (!hasExpectedKind) {
    errors.push({
      path: 'subject.kind',
      message: `the triggering subject kind must be one of: ${SUBJECT_KINDS.join(', ')}`,
    });
  } else if (verdict.subject.kind !== expectedKind) {
    errors.push({
      path: 'subject.kind',
      message: `verdict targets ${verdict.subject.kind || 'an unknown kind'}, not the triggering ${expectedKind}`,
    });
  }
  const expectedNumber = expectedSubject.number;
  if (!Number.isInteger(expectedNumber) || expectedNumber <= 0) {
    errors.push({
      path: 'subject.number',
      message: 'the triggering subject number is required',
    });
    return errors;
  }
  // Do not add a misleading number error when the kind already failed.
  if (hasExpectedKind && verdict.subject.kind === expectedKind) {
    const actual = expectedKind === 'ci' ? verdict.subject.runId : verdict.subject.number;
    const path = expectedKind === 'ci' ? 'subject.runId' : 'subject.number';
    if (actual !== expectedNumber) {
      errors.push({
        path,
        message: `does not match the triggering subject ${expectedNumber}`,
      });
    }
  }
  return errors;
}

async function applyVerdict(input) {
  const options = input || {};
  const validation = validateVerdict(options.verdict);
  if (!validation.ok) {
    return {
      ok: false,
      applied: false,
      dryRun: options.dryRun === true,
      errors: validation.errors,
    };
  }
  const client = options.client;
  if (!client || typeof client.repository !== 'string') {
    throw new TypeError('client with a repository is required');
  }
  const verdict = validation.verdict;
  const bindingErrors = checkSubjectBinding(verdict, options.expectedSubject, client.repository);
  if (bindingErrors.length > 0) {
    return {
      ok: false,
      applied: false,
      dryRun: options.dryRun === true,
      errors: bindingErrors,
    };
  }
  const botLogin = typeof options.botLogin === 'string' ? options.botLogin.trim() : '';
  const opts = {
    client,
    verdict,
    dryRun: options.dryRun === true,
    now: options.now === undefined ? new Date() : options.now,
    botLogin: botLogin === '' ? undefined : botLogin,
  };
  if (verdict.subject.kind === 'ci') {
    return applyCi(opts);
  }
  return applyIssueOrPull(opts);
}

module.exports = {
  ALLOWED_LABELS,
  REMOVABLE_LABELS,
  COMMENT_SCAN_MAX,
  COMMENT_SCAN_MAX_PAGES,
  desiredLabelsFor,
  checkSubjectBinding,
  applyVerdict,
};
