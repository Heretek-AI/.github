'use strict';

// Verdict schema validation and normalisation.
//
// The review job is untrusted from the apply job's point of view: apply calls
// validateVerdict() and refuses to act unless ok === true. Validation is
// deliberately strict about unknown fields and about text that could smuggle
// HTML markers into the comment.

const { AREA_LABELS } = require('./pr-checks');
const { isValidWorkflow } = require('./markers');

const SCHEMA_VERSION = 1;

const CLASSIFICATIONS = Object.freeze([
  'bug',
  'task',
  'epic',
  'security',
  'dependencies',
  'upstream',
  'cross-repo',
  'unknown',
]);

const PRIORITIES = Object.freeze(['p0', 'p1', 'p2', 'p3']);
const STATES = Object.freeze(['needs triage', 'needs repro']);
const SUBJECT_KINDS = Object.freeze(['issue', 'pr', 'ci']);

const CLASSIFICATION_LABELS = Object.freeze([
  'bug',
  'task',
  'epic',
  'security',
  'dependencies',
  'upstream',
  'cross-repo',
]);
const PRIORITY_LABELS = Object.freeze(['priority/p0', 'priority/p1', 'priority/p2', 'priority/p3']);
const STATE_LABELS = Object.freeze(['needs triage', 'needs repro']);
const NEEDS_HUMAN = 'needs-human';

const MAX_SUMMARY_CHARS = 800;
const MAX_REASONS = 20;
const MAX_REASON_CHARS = 500;

const TOP_LEVEL_KEYS = Object.freeze([
  'schemaVersion',
  'subject',
  'classification',
  'priority',
  'areas',
  'state',
  'summary',
  'reasons',
  'confidence',
  'suspectedInjection',
]);

const SUBJECT_KEYS = Object.freeze(['kind', 'number', 'runId', 'workflow']);

class VerdictError extends Error {
  constructor(errors) {
    super(`invalid verdict: ${errors.map((error) => `${error.path}: ${error.message}`).join('; ')}`);
    this.name = 'VerdictError';
    this.errors = errors;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasMarkerBreak(text) {
  return text.includes('<!--') || text.includes('-->');
}

function formatPath(pathParts) {
  if (pathParts.length === 0) return '<root>';
  return pathParts.map((part) => (typeof part === 'number' ? `[${part}]` : part)).join('.');
}

function validateString(value, pathParts, errors, options) {
  const opts = options || {};
  const where = formatPath(pathParts);
  if (typeof value !== 'string') {
    errors.push({ path: where, message: 'must be a string' });
    return null;
  }
  const trimmed = value.trim();
  if (opts.required !== false && trimmed === '') {
    errors.push({ path: where, message: 'must not be empty' });
    return null;
  }
  if (Number.isInteger(opts.maxChars) && trimmed.length > opts.maxChars) {
    errors.push({ path: where, message: `must be at most ${opts.maxChars} characters` });
    return null;
  }
  if (hasMarkerBreak(trimmed)) {
    errors.push({ path: where, message: 'must not contain an HTML comment marker' });
    return null;
  }
  return trimmed;
}

function validateEnum(value, pathParts, allowed, errors, options) {
  const opts = options || {};
  const where = formatPath(pathParts);
  if (value === null || value === undefined) {
    if (opts.optional === true) return null;
    errors.push({ path: where, message: `must be one of: ${allowed.join(', ')}` });
    return null;
  }
  if (typeof value !== 'string' || !allowed.includes(value)) {
    errors.push({ path: where, message: `must be one of: ${allowed.join(', ')}` });
    return null;
  }
  return value;
}

function validatePositiveNullableInteger(value, pathParts, errors) {
  if (value === null || value === undefined) return null;
  const where = formatPath(pathParts);
  if (!Number.isInteger(value) || value <= 0) {
    errors.push({ path: where, message: 'must be a positive integer or null' });
    return null;
  }
  return value;
}

function validateSubject(subject, errors) {
  const where = formatPath(['subject']);
  if (!isPlainObject(subject)) {
    errors.push({ path: where, message: 'must be an object' });
    return null;
  }
  for (const key of Object.keys(subject)) {
    if (!SUBJECT_KEYS.includes(key)) {
      errors.push({ path: `${where}.${key}`, message: 'unknown field' });
    }
  }
  const kind = validateEnum(subject.kind, ['subject', 'kind'], SUBJECT_KINDS, errors);
  const number = validatePositiveNullableInteger(subject.number, ['subject', 'number'], errors);
  const runId = validatePositiveNullableInteger(subject.runId, ['subject', 'runId'], errors);

  let workflow = null;
  if (subject.workflow !== null && subject.workflow !== undefined) {
    workflow = validateString(subject.workflow, ['subject', 'workflow'], errors, { maxChars: 120 });
    if (workflow !== null && !isValidWorkflow(workflow)) {
      errors.push({ path: 'subject.workflow', message: 'must be a filename-safe workflow name' });
      workflow = null;
    }
  }

  // Each subject kind has one identity namespace. Irrelevant fields may be
  // omitted (and normalise to null), but any non-null value is ambiguous and
  // must be rejected before apply can route the verdict to a client operation.
  if (kind === 'issue' || kind === 'pr') {
    if (subject.runId !== null && subject.runId !== undefined) {
      errors.push({ path: 'subject.runId', message: `must be null when subject.kind is ${kind}` });
    }
    if (subject.workflow !== null && subject.workflow !== undefined) {
      errors.push({ path: 'subject.workflow', message: `must be null when subject.kind is ${kind}` });
    }
    if (number === null) {
      errors.push({ path: 'subject.number', message: `is required when subject.kind is ${kind}` });
    }
  }
  if (kind === 'ci') {
    if (subject.number !== null && subject.number !== undefined) {
      errors.push({ path: 'subject.number', message: 'must be null when subject.kind is ci' });
    }
    if (runId === null) {
      errors.push({ path: 'subject.runId', message: 'is required when subject.kind is ci' });
    }
    if (workflow === null) {
      errors.push({ path: 'subject.workflow', message: 'is required when subject.kind is ci' });
    }
  }

  return {
    kind: kind || null,
    number,
    runId,
    workflow,
  };
}

// Returns { ok, errors, verdict }. `verdict` is present only when ok is true.
function validateVerdict(input) {
  const errors = [];

  if (!isPlainObject(input)) {
    return {
      ok: false,
      errors: [{ path: '<root>', message: 'must be a JSON object' }],
    };
  }

  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      errors.push({ path: key, message: 'unknown field' });
    }
  }

  if (input.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ path: 'schemaVersion', message: `must equal ${SCHEMA_VERSION}` });
  }

  const subject = validateSubject(input.subject, errors);

  const classification = validateEnum(input.classification, ['classification'], CLASSIFICATIONS, errors);
  const priority = validateEnum(input.priority, ['priority'], PRIORITIES, errors, { optional: true });
  const state = validateEnum(input.state, ['state'], STATES, errors, { optional: true });

  let areas = [];
  if (!Array.isArray(input.areas)) {
    errors.push({ path: 'areas', message: 'must be an array of area/* labels' });
  } else {
    for (let index = 0; index < input.areas.length; index += 1) {
      const area = input.areas[index];
      if (typeof area !== 'string' || !AREA_LABELS.includes(area)) {
        errors.push({
          path: `areas[${index}]`,
          message: `must be one of: ${AREA_LABELS.join(', ')}`,
        });
      } else if (!areas.includes(area)) {
        areas.push(area);
      }
    }
    areas = AREA_LABELS.filter((area) => areas.includes(area));
  }

  const summary = validateString(input.summary, ['summary'], errors, {
    maxChars: MAX_SUMMARY_CHARS,
  });

  let reasons = [];
  if (input.reasons === undefined || input.reasons === null) {
    reasons = [];
  } else if (!Array.isArray(input.reasons)) {
    errors.push({ path: 'reasons', message: 'must be an array of strings' });
  } else {
    for (let index = 0; index < input.reasons.length; index += 1) {
      const reason = validateString(input.reasons[index], ['reasons', index], errors, {
        maxChars: MAX_REASON_CHARS,
      });
      if (reason !== null && reason !== '') reasons.push(reason);
    }
    reasons = reasons.slice(0, MAX_REASONS);
  }

  let confidence = null;
  if (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence)) {
    errors.push({ path: 'confidence', message: 'must be a number between 0 and 1' });
  } else if (input.confidence < 0 || input.confidence > 1) {
    errors.push({ path: 'confidence', message: 'must be between 0 and 1' });
  } else {
    confidence = input.confidence;
  }

  let suspectedInjection = false;
  if (input.suspectedInjection !== undefined) {
    if (typeof input.suspectedInjection !== 'boolean') {
      errors.push({ path: 'suspectedInjection', message: 'must be a boolean' });
    } else {
      suspectedInjection = input.suspectedInjection;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    errors: [],
    verdict: {
      schemaVersion: SCHEMA_VERSION,
      subject,
      classification,
      priority,
      areas,
      state,
      summary,
      reasons,
      confidence,
      suspectedInjection,
    },
  };
}

function assertValidVerdict(input) {
  const result = validateVerdict(input);
  if (!result.ok) throw new VerdictError(result.errors);
  return result.verdict;
}

module.exports = {
  SCHEMA_VERSION,
  CLASSIFICATIONS,
  PRIORITIES,
  STATES,
  SUBJECT_KINDS,
  CLASSIFICATION_LABELS,
  PRIORITY_LABELS,
  STATE_LABELS,
  NEEDS_HUMAN,
  MAX_SUMMARY_CHARS,
  MAX_REASONS,
  MAX_REASON_CHARS,
  TOP_LEVEL_KEYS,
  SUBJECT_KEYS,
  VerdictError,
  validateVerdict,
  assertValidVerdict,
};
