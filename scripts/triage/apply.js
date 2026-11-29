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
const { TRIAGE_COMMENT_MARKER, buildTriageComment } = require('./markers');
const { upsertTracker } = require('./tracker');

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

async function applyComment({ client, number, verdict, dryRun }) {
  const body = buildTriageComment(verdict);
  // Scan well past the first page so a marker comment on a long issue is still
  // found; pagination stops early when there are fewer comments.
  const comments = await client.listComments(number, { max: 500, perPage: 100 });
  const list = Array.isArray(comments) ? comments : [];
  const existing = list.find((comment) => comment && typeof comment.body === 'string' && comment.body.includes(TRIAGE_COMMENT_MARKER));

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
  const { client, verdict, dryRun, now } = input;
  const number = verdict.subject.number;
  const issue = await client.getIssue(number);
  const current = normalizeLabelNames(issue && issue.labels);
  const desired = desiredLabelsFor(verdict);

  const toAdd = desired.filter((label) => !current.includes(label));
  const toRemove = current
    .filter((label) => REMOVABLE_LABELS.includes(label) && !desired.includes(label))
    .filter((label) => label !== NEEDS_HUMAN)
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

  const commentAction = await applyComment({ client, number, verdict, dryRun });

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
  const { client, verdict, dryRun, now } = input;
  const tracker = await upsertTracker({
    client,
    workflow: verdict.subject.workflow,
    runId: verdict.subject.runId,
    summary: verdict.summary,
    reasons: verdict.reasons,
    suspectedInjection: verdict.suspectedInjection,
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
  const opts = {
    client,
    verdict: validation.verdict,
    dryRun: options.dryRun === true,
    now: options.now === undefined ? new Date() : options.now,
  };
  if (validation.verdict.subject.kind === 'ci') {
    return applyCi(opts);
  }
  return applyIssueOrPull(opts);
}

module.exports = {
  ALLOWED_LABELS,
  REMOVABLE_LABELS,
  desiredLabelsFor,
  applyVerdict,
};
