'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateVerdict, assertValidVerdict, VerdictError } = require('../verdict');
const { applyVerdict } = require('../apply');
const { createFakeClient } = require('./helpers/fake-client');

function validVerdict(overrides) {
  return {
    schemaVersion: 1,
    subject: { kind: 'issue', number: 12, runId: null, workflow: null },
    classification: 'bug',
    priority: 'p1',
    areas: ['area/ci'],
    state: 'needs triage',
    summary: 'A short summary.',
    reasons: ['Because the check fails.'],
    confidence: 0.7,
    suspectedInjection: false,
    ...overrides,
  };
}

function errorPaths(result) {
  return result.errors.map((error) => error.path);
}

async function assertSubjectFieldRejectedBeforeClientCalls(subject, field, expectedSubject) {
  const input = validVerdict({ subject });
  const expectedError = {
    path: `subject.${field}`,
    message: `must be null when subject.kind is ${subject.kind}`,
  };
  const result = validateVerdict(input);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [expectedError]);

  assert.throws(
    () => assertValidVerdict(input),
    (error) => {
      assert.ok(error instanceof VerdictError);
      assert.deepEqual(error.errors, [expectedError]);
      return true;
    },
  );

  const client = createFakeClient({
    issues: expectedSubject.kind === 'ci' ? [] : [{ number: expectedSubject.number }],
    searchResults: [],
  });
  const applied = await applyVerdict({
    verdict: input,
    client,
    expectedSubject: { ...expectedSubject, repository: 'own/repo' },
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.applied, false);
  assert.deepEqual(applied.errors, [expectedError]);
  assert.equal(client.calls.length, 0, 'schema rejection must happen before any client call');
}

test('a valid verdict passes and is normalised', () => {
  const result = validateVerdict(validVerdict({
    areas: ['area/docs', 'area/ci', 'area/docs'],
    reasons: ['  first  ', 'second'],
    summary: '  padded  ',
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.verdict.areas, ['area/ci', 'area/docs']);
  assert.deepEqual(result.verdict.reasons, ['first', 'second']);
  assert.equal(result.verdict.summary, 'padded');
});

test('optional fields default sensibly', () => {
  const result = validateVerdict({
    schemaVersion: 1,
    subject: { kind: 'issue', number: 3 },
    classification: 'unknown',
    areas: [],
    summary: 'No priority yet.',
    confidence: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.verdict.priority, null);
  assert.equal(result.verdict.state, null);
  assert.deepEqual(result.verdict.reasons, []);
  assert.equal(result.verdict.suspectedInjection, false);
});

test('unknown top-level keys are rejected', () => {
  const result = validateVerdict(validVerdict({ surprise: true }));
  assert.equal(result.ok, false);
  assert.ok(errorPaths(result).includes('surprise'));
});

test('unknown subject keys are rejected', () => {
  const result = validateVerdict(validVerdict({
    subject: { kind: 'issue', number: 1, surprise: 'x' },
  }));
  assert.equal(result.ok, false);
  assert.ok(errorPaths(result).includes('subject.surprise'));
});

test('bad enums are rejected', () => {
  assert.equal(validateVerdict(validVerdict({ classification: 'not-a-class' })).ok, false);
  assert.equal(validateVerdict(validVerdict({ priority: 'p9' })).ok, false);
  assert.equal(validateVerdict(validVerdict({ state: 'done' })).ok, false);
  assert.equal(validateVerdict(validVerdict({ schemaVersion: 2 })).ok, false);
});

test('summary must be a string of at most 800 characters without markers', () => {
  assert.equal(validateVerdict(validVerdict({ summary: 'x'.repeat(800) })).ok, true);
  const tooLong = validateVerdict(validVerdict({ summary: 'x'.repeat(801) }));
  assert.equal(tooLong.ok, false);
  assert.ok(errorPaths(tooLong).includes('summary'));

  assert.equal(validateVerdict(validVerdict({ summary: '' })).ok, false);
  assert.equal(validateVerdict(validVerdict({ summary: 42 })).ok, false);
  assert.equal(validateVerdict(validVerdict({ summary: 'evil <!-- marker -->' })).ok, false);
});

test('areas must be an array of known area labels', () => {
  for (const areas of ['area/ci', null, 42, { '0': 'area/ci' }]) {
    const result = validateVerdict(validVerdict({ areas }));
    assert.equal(result.ok, false, `areas=${JSON.stringify(areas)} must fail`);
    assert.ok(errorPaths(result).includes('areas'));
  }
  const unknown = validateVerdict(validVerdict({ areas: ['area/unknown'] }));
  assert.equal(unknown.ok, false);
  assert.ok(errorPaths(unknown).includes('areas[0]'));
});

test('confidence must be a number in 0..1', () => {
  for (const confidence of [-0.1, 1.1, '0.5', null, Number.NaN, Infinity]) {
    const result = validateVerdict(validVerdict({ confidence }));
    assert.equal(result.ok, false, `confidence=${String(confidence)} must fail`);
    assert.ok(errorPaths(result).includes('confidence'));
  }
  assert.equal(validateVerdict(validVerdict({ confidence: 1 })).ok, true);
});

test('reasons must be an array of bounded strings', () => {
  assert.equal(validateVerdict(validVerdict({ reasons: 'because' })).ok, false);
  assert.equal(validateVerdict(validVerdict({ reasons: [42] })).ok, false);
  assert.equal(validateVerdict(validVerdict({ reasons: ['x'.repeat(501)] })).ok, false);
  assert.equal(validateVerdict(validVerdict({ reasons: ['ok', 'fine'] })).ok, true);
});

test('suspectedInjection must be boolean when present', () => {
  assert.equal(validateVerdict(validVerdict({ suspectedInjection: 'yes' })).ok, false);
});

test('subject cross-field rules', () => {
  assert.equal(validateVerdict(validVerdict({
    subject: { kind: 'ci', runId: 99 },
  })).ok, false, 'ci without workflow must fail');
  assert.equal(validateVerdict(validVerdict({
    subject: { kind: 'ci', runId: 99, workflow: 'ci.yml' },
  })).ok, true);
  assert.equal(validateVerdict(validVerdict({
    subject: { kind: 'issue', number: null },
  })).ok, false);
  assert.equal(validateVerdict(validVerdict({
    subject: { kind: 'weird', number: 1 },
  })).ok, false);
  assert.equal(validateVerdict(validVerdict({
    subject: { kind: 'pr', number: -2 },
  })).ok, false);
});

test('issue subjects reject a non-null runId before any client call', async () => {
  await assertSubjectFieldRejectedBeforeClientCalls(
    { kind: 'issue', number: 7, runId: 999, workflow: null },
    'runId',
    { kind: 'issue', number: 7 },
  );
});

test('issue subjects reject a non-null workflow before any client call', async () => {
  await assertSubjectFieldRejectedBeforeClientCalls(
    { kind: 'issue', number: 7, runId: null, workflow: 'other.yml' },
    'workflow',
    { kind: 'issue', number: 7 },
  );
});

test('PR subjects reject non-null runId and workflow fields before any client call', async () => {
  for (const subject of [
    { kind: 'pr', number: 8, runId: 999, workflow: null },
    { kind: 'pr', number: 8, runId: null, workflow: 'other.yml' },
  ]) {
    const field = subject.runId === null ? 'workflow' : 'runId';
    await assertSubjectFieldRejectedBeforeClientCalls(subject, field, { kind: 'pr', number: 8 });
  }
});

test('CI subjects reject a non-null number before any client call', async () => {
  await assertSubjectFieldRejectedBeforeClientCalls(
    { kind: 'ci', number: 999, runId: 777, workflow: 'ci.yml' },
    'number',
    { kind: 'ci', number: 777 },
  );
});

test('canonical issue, PR and CI subjects pass and normalise missing irrelevant fields to null', () => {
  const cases = [
    [{ kind: 'issue', number: 7 }, { kind: 'issue', number: 7, runId: null, workflow: null }],
    [{ kind: 'pr', number: 8 }, { kind: 'pr', number: 8, runId: null, workflow: null }],
    [
      { kind: 'ci', runId: 777, workflow: 'ci.yml' },
      { kind: 'ci', number: null, runId: 777, workflow: 'ci.yml' },
    ],
  ];
  for (const [subject, expected] of cases) {
    const result = validateVerdict(validVerdict({ subject }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.verdict.subject, expected);
  }
});

test('canonical subjects with explicitly null irrelevant fields still pass', () => {
  for (const subject of [
    { kind: 'issue', number: 7, runId: null, workflow: null },
    { kind: 'pr', number: 8, runId: null, workflow: null },
    { kind: 'ci', number: null, runId: 777, workflow: 'ci.yml' },
  ]) {
    const result = validateVerdict(validVerdict({ subject }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.verdict.subject, subject);
  }
});

test('non-object input is rejected', () => {
  for (const input of [null, undefined, 42, 'verdict', []]) {
    const result = validateVerdict(input);
    assert.equal(result.ok, false);
  }
});

test('assertValidVerdict throws VerdictError with structured errors', () => {
  assert.throws(
    () => assertValidVerdict(validVerdict({ priority: 'p9' })),
    (error) => {
      assert.ok(error instanceof VerdictError);
      assert.ok(Array.isArray(error.errors));
      assert.equal(error.errors[0].path, 'priority');
      return true;
    },
  );
});

// Guard against the area vocabulary drifting without the tests noticing.
test('the module exports the canonical area list through pr-checks', () => {
  const { AREA_LABELS } = require('../pr-checks');
  assert.deepEqual(AREA_LABELS, [
    'area/ci',
    'area/docs',
    'area/deps',
    'area/frontend',
    'area/backend',
    'area/test',
    'area/build',
  ]);
});
