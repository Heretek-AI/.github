'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ALLOWED_LABELS,
  REMOVABLE_LABELS,
  desiredLabelsFor,
  applyVerdict,
} = require('../apply');
const { createFakeClient } = require('./helpers/fake-client');

const NOW = new Date('2026-11-28T12:00:00.000Z');

function verdict(overrides) {
  return {
    schemaVersion: 1,
    subject: { kind: 'issue', number: 5, runId: null, workflow: null },
    classification: 'bug',
    priority: 'p2',
    areas: ['area/docs'],
    state: 'needs triage',
    summary: 'The check fails on main.',
    reasons: ['The failing step is node --test.'],
    confidence: 0.8,
    suspectedInjection: false,
    ...overrides,
  };
}

test('an invalid verdict is refused with zero client calls', async () => {
  const client = createFakeClient({ issues: [{ number: 5 }] });
  const result = await applyVerdict({ verdict: { ...verdict(), extra: true }, client, now: NOW });

  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.ok(result.errors.some((error) => error.path === 'extra'));
  assert.equal(client.calls.length, 0);
  assert.equal(client.writeCalls().length, 0);
});

test('desired labels cover classification, priority, state and areas', () => {
  assert.deepEqual(desiredLabelsFor({
    classification: 'security',
    priority: 'p0',
    state: 'needs repro',
    areas: ['area/ci'],
    suspectedInjection: false,
  }), ['area/ci', 'needs repro', 'priority/p0', 'security']);

  assert.deepEqual(desiredLabelsFor({
    classification: 'unknown',
    priority: null,
    state: null,
    areas: [],
    suspectedInjection: true,
  }), ['needs-human']);
});

test('applies labels additively and reconciles only managed labels', async () => {
  const client = createFakeClient({
    issues: [{
      number: 5,
      labels: ['needs triage', 'priority/p0', 'area/ci', 'needs-human', 'human-only'],
    }],
  });
  const result = await applyVerdict({ verdict: verdict(), client, now: NOW });

  assert.equal(result.ok, true);
  assert.deepEqual(result.labelsAdded, ['area/docs', 'bug', 'priority/p2']);
  assert.deepEqual(result.labelsRemoved, ['area/ci', 'priority/p0']);
  assert.equal(result.commentAction, 'created');

  const labels = client.labelNames(5);
  assert.ok(labels.includes('needs-human'), 'needs-human must survive');
  assert.ok(labels.includes('human-only'), 'unmanaged labels must survive');
  assert.ok(labels.includes('bug'));
  assert.ok(labels.includes('area/docs'));
  assert.ok(!labels.includes('area/ci'));
  assert.ok(!labels.includes('priority/p0'));
  assert.equal(client.forbiddenCalls().length, 0);
});

test('re-running is idempotent: one marker comment, no duplicate writes', async () => {
  const client = createFakeClient({ issues: [{ number: 5, labels: ['needs triage'] }] });

  const first = await applyVerdict({ verdict: verdict(), client, now: NOW });
  const afterFirst = client.writeCalls().length;
  const second = await applyVerdict({ verdict: verdict(), client, now: NOW });

  assert.equal(first.commentAction, 'created');
  assert.equal(second.commentAction, 'unchanged');
  assert.deepEqual(second.labelsAdded, []);
  assert.deepEqual(second.labelsRemoved, []);
  assert.equal(client.commentBodies(5).length, 1);
  assert.equal(client.writeCalls().length, afterFirst, 'second run must not write');
});

test('dry-run performs zero writes and reports the plan', async () => {
  const client = createFakeClient({ issues: [{ number: 5, labels: ['needs triage'] }] });
  const result = await applyVerdict({ verdict: verdict(), client, now: NOW, dryRun: true });

  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.equal(result.dryRun, true);
  assert.equal(result.commentAction, 'would-create');
  assert.deepEqual(result.plannedLabelsAdded, ['area/docs', 'bug', 'priority/p2']);
  assert.deepEqual(result.labelsAdded, []);
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.commentBodies(5).length, 0);
  assert.deepEqual(client.labelNames(5), ['needs triage']);
});

test('suspectedInjection adds needs-human and later runs never remove it', async () => {
  const client = createFakeClient({ issues: [{ number: 5, labels: ['needs triage'] }] });

  await applyVerdict({ verdict: verdict({ suspectedInjection: true }), client, now: NOW });
  assert.ok(client.labelNames(5).includes('needs-human'));

  const second = await applyVerdict({
    verdict: verdict({ suspectedInjection: false, state: null, areas: [] }),
    client,
    now: NOW,
  });

  assert.equal(second.ok, true);
  assert.ok(!second.labelsRemoved.includes('needs-human'));
  assert.ok(client.labelNames(5).includes('needs-human'));
  assert.equal(client.forbiddenCalls().length, 0);
});

test('needs-human is not in the removable set', () => {
  assert.ok(ALLOWED_LABELS.includes('needs-human'));
  assert.ok(!REMOVABLE_LABELS.includes('needs-human'));
  assert.ok(Object.isFrozen(ALLOWED_LABELS));
  assert.ok(Object.isFrozen(REMOVABLE_LABELS));
});

test('ci verdicts upsert a tracker and never touch an issue directly', async () => {
  const created = [];
  const client = createFakeClient({ searchResults: [] });
  const originalCreate = client.createIssue;
  client.createIssue = async (input) => {
    created.push(input);
    return originalCreate(input);
  };

  const result = await applyVerdict({
    verdict: verdict({
      subject: { kind: 'ci', number: null, runId: 77, workflow: 'ci.yml' },
      state: null,
    }),
    client,
    now: NOW,
  });

  assert.equal(result.ok, true);
  assert.equal(result.tracker.action, 'created');
  assert.equal(result.commentAction, 'skipped');
  assert.equal(created.length, 1);
  assert.match(created[0].title, /ci\.yml/);
  assert.match(created[0].body, /<!-- teamwork:ci-tracker:ci\.yml -->/);
  assert.ok(!client.calls.some((call) => call.method === 'getIssue'));
  assert.equal(client.forbiddenCalls().length, 0);
});

test('the apply module has no shell, network or filesystem escape hatch', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'apply.js'), 'utf8');
  assert.ok(!source.includes('child_process'));
  assert.ok(!source.includes('node:fs'));
  assert.ok(!/\bexecFile\b|\bexecSync\b|\bspawn\b|\bfetch\b/.test(source));
  for (const forbidden of ['closeIssue', 'closePullRequest', 'mergePullRequest', 'markReadyForReview', 'replaceLabels']) {
    assert.ok(!source.includes(forbidden), `apply.js must not reference ${forbidden}`);
  }
});
