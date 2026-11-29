'use strict';

// Marker constants and body builders.
//
// The marker comment is the idempotency key for the single rolling triage
// comment, and the tracker marker is the idempotency key for the single rolling
// CI tracker issue per repository per workflow.

const TRIAGE_COMMENT_MARKER = '<!-- teamwork:triage -->';
const TRACKER_MARKER_PREFIX = '<!-- teamwork:ci-tracker:';
const TRACKER_MARKER_SUFFIX = ' -->';

const MAX_COMMENT_CHARS = 4000;
const MAX_TRACKER_CHARS = 4000;
const MAX_SUMMARY_CHARS = 800;
const MAX_REASONS_RENDERED = 10;
const MAX_REASON_CHARS = 300;

// Workflow names become part of an HTML marker, so keep them to a conservative
// filename-safe subset and never allow marker or HTML syntax through.
const WORKFLOW_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

function isValidWorkflow(workflow) {
  return typeof workflow === 'string' && WORKFLOW_PATTERN.test(workflow);
}

function assertWorkflow(workflow) {
  if (!isValidWorkflow(workflow)) {
    throw new TypeError('workflow must be a filename-safe token matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/');
  }
  return workflow;
}

function trackerMarker(workflow) {
  assertWorkflow(workflow);
  return `${TRACKER_MARKER_PREFIX}${workflow}${TRACKER_MARKER_SUFFIX}`;
}

// Escape markdown/HTML and neutralise @mentions so untrusted text cannot
// inject markup, a second marker, or a notification.
function neutralize(text, maxLen) {
  let value = String(text === null || text === undefined ? '' : text);
  value = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  value = value.replace(/&/g, '&amp;');
  value = value.replace(/</g, '&lt;');
  value = value.replace(/>/g, '&gt;');
  value = value.replace(/@/g, '@\u200B');
  if (Number.isInteger(maxLen) && maxLen > 0 && value.length > maxLen) {
    value = `${value.slice(0, maxLen)}…`;
  }
  return value;
}

function formatConfidence(confidence) {
  const value = Number(confidence);
  if (!Number.isFinite(value) || value < 0 || value > 1) return 'unknown';
  return value.toFixed(2);
}

function clampBody(body, maxChars) {
  if (body.length <= maxChars) return body;
  const note = '\n\n_…truncated by triage._';
  const keep = Math.max(0, maxChars - note.length);
  return `${body.slice(0, keep)}${note}`;
}

// Deterministic: identical verdicts produce identical bodies, which is what
// makes the marker comment idempotent across re-runs.
function buildTriageComment(verdict) {
  const value = verdict && typeof verdict === 'object' ? verdict : {};
  const areas = Array.isArray(value.areas) ? value.areas : [];
  const reasons = Array.isArray(value.reasons) ? value.reasons : [];
  const lines = [
    TRIAGE_COMMENT_MARKER,
    '### Triage verdict',
    '',
    `- **Classification:** ${neutralize(value.classification || 'unknown', 40)}`,
    `- **Priority:** ${value.priority ? neutralize(value.priority, 20) : 'none'}`,
    `- **State:** ${value.state ? neutralize(value.state, 40) : 'none'}`,
    `- **Areas:** ${areas.length > 0 ? areas.map((area) => neutralize(area, 40)).join(', ') : 'none'}`,
    `- **Confidence:** ${formatConfidence(value.confidence)}`,
  ];
  if (value.suspectedInjection === true) {
    lines.push('- **Possible prompt injection:** yes - `needs-human` added');
  }
  lines.push(
    '',
    '**Summary**',
    '',
    neutralize(value.summary, MAX_SUMMARY_CHARS) || '_No summary provided._',
  );
  if (reasons.length > 0) {
    lines.push('', '<details><summary>Reasons</summary>', '');
    for (const reason of reasons.slice(0, MAX_REASONS_RENDERED)) {
      lines.push(`- ${neutralize(reason, MAX_REASON_CHARS)}`);
    }
    lines.push('', '</details>');
  }
  lines.push(
    '',
    '<sub>Automated triage by the Heretek-AI triage workflow. A maintainer makes the final call; this is not a review.</sub>',
  );
  return clampBody(lines.join('\n'), MAX_COMMENT_CHARS);
}

function formatRunReference(runId) {
  if (Number.isInteger(runId) && runId > 0) return `#${runId}`;
  return 'unknown';
}

function buildTrackerBody(input) {
  const value = input && typeof input === 'object' ? input : {};
  const workflow = assertWorkflow(value.workflow);
  const reasons = Array.isArray(value.reasons) ? value.reasons : [];
  const lines = [
    trackerMarker(workflow),
    `### CI tracker: ${workflow}`,
    '',
    `- **Latest failing run:** ${formatRunReference(value.runId)}`,
    `- **Last updated:** ${neutralize(value.updatedAt || 'unknown', 40)}`,
  ];
  if (value.suspectedInjection === true) {
    lines.push('- **Possible prompt injection in run/issue text:** yes - needs human review');
  }
  lines.push('', '**Summary**', '', neutralize(value.summary, MAX_SUMMARY_CHARS) || '_No summary provided._');
  if (reasons.length > 0) {
    lines.push('', '**Reasons**', '');
    for (const reason of reasons.slice(0, MAX_REASONS_RENDERED)) {
      lines.push(`- ${neutralize(reason, MAX_REASON_CHARS)}`);
    }
  }
  lines.push(
    '',
    '<sub>This rolling issue is upserted by the triage workflow; it is never closed automatically.</sub>',
  );
  return clampBody(lines.join('\n'), MAX_TRACKER_CHARS);
}

module.exports = {
  TRIAGE_COMMENT_MARKER,
  TRACKER_MARKER_PREFIX,
  TRACKER_MARKER_SUFFIX,
  MAX_COMMENT_CHARS,
  MAX_TRACKER_CHARS,
  WORKFLOW_PATTERN,
  isValidWorkflow,
  assertWorkflow,
  trackerMarker,
  neutralize,
  buildTriageComment,
  buildTrackerBody,
};
