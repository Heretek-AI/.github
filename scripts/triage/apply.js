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
} = require('./verdict');
const { AREA_LABELS } = require('./pr-checks');
const { TRIAGE_COMMENT_MARKER, buildTriageComment, isBotAuthor } = require('./markers');
const { upsertTracker } = require('./tracker');

// The marker comment is found by scanning the whole thread (bounded), not just
// the first page. A triage comment at position 600 must still be found, or each
// run posts another copy.
const COMMENT_SCAN_MAX = 10000;
const COMMENTS_PER_PAGE = 100;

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

async function applyComment({ client, number, verdict, dryRun, botLogin }) {
  const body = buildTriageComment(verdict);
  // Paginate the whole thread (with a hard bound) so a marker comment past the
  // first 500 entries is still found. Pagination stops early on a short page.
  const comments = await client.listComments(number, {
    max: COMMENT_SCAN_MAX,
    perPage: COMMENTS_PER_PAGE,
    maxPages: Math.ceil(COMMENT_SCAN_MAX / COMMENTS_PER_PAGE),
  });
  const list = Array.isArray(comments) ? comments : [];
  // Only the bot's own marker counts. An attacker can pre-comment the marker;
  // without the author check their comment becomes the dedupe key and the PATCH
  // fails after labels were already written.
  const existing = list.find((comment) => comment
    && typeof comment.body === 'string'
    && comment.body.includes(TRIAGE_COMMENT_MARKER)
    && isBotAuthor(comment.user, botLogin));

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

  const commentAction = await applyComment({ client, number, verdict, dryRun, botLogin });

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
// apply job was triggered for; otherwise an injected verdict for #42 would edit
// issue #1. When no expectation is supplied by a caller (unit tests), it
// defaults to the verdict's own subject so behaviour stays backwards
// compatible; the CLI always supplies the triggering number.
function checkSubjectBinding(verdict, expectedSubject, repository) {
  const errors = [];
  if (!expectedSubject) return errors;
  if (expectedSubject.repository !== undefined && expectedSubject.repository !== repository) {
    errors.push({
      path: 'subject.repository',
      message: `verdict applies to ${repository}, not ${expectedSubject.repository}`,
    });
  }
  const expectedNumber = expectedSubject.number;
  if (!Number.isInteger(expectedNumber) || expectedNumber <= 0) return errors;
  const actual = verdict.subject.kind === 'ci' ? verdict.subject.runId : verdict.subject.number;
  if (actual !== expectedNumber) {
    errors.push({
      path: verdict.subject.kind === 'ci' ? 'subject.runId' : 'subject.number',
      message: `does not match the triggering subject ${expectedNumber}`,
    });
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
  const expectedSubject = options.expectedSubject === undefined || options.expectedSubject === null
    ? {
      number: verdict.subject.kind === 'ci' ? verdict.subject.runId : verdict.subject.number,
      repository: client.repository,
    }
    : options.expectedSubject;
  const bindingErrors = checkSubjectBinding(verdict, expectedSubject, client.repository);
  if (bindingErrors.length > 0) {
    return {
      ok: false,
      applied: false,
      dryRun: options.dryRun === true,
      errors: bindingErrors,
    };
  }
  const opts = {
    client,
    verdict,
    dryRun: options.dryRun === true,
    now: options.now === undefined ? new Date() : options.now,
    botLogin: typeof options.botLogin === 'string' && options.botLogin !== '' ? options.botLogin : undefined,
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
  desiredLabelsFor,
  checkSubjectBinding,
  applyVerdict,
};
