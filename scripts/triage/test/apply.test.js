'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ALLOWED_LABELS,
  REMOVABLE_LABELS,
  COMMENT_SCAN_MAX,
  COMMENT_SCAN_MAX_PAGES,
  desiredLabelsFor,
  applyVerdict,
} = require('../apply');
const { buildTriageComment, TRIAGE_COMMENT_MARKER } = require('../markers');
const { createFakeClient } = require('./helpers/fake-client');

const NOW = new Date('2026-11-28T12:00:00.000Z');

// Tests that exercise label/comment behaviour still need a triggering subject.
// Binding itself is tested explicitly with applyVerdict below.
function apply(input) {
  const options = input || {};
  if (options.expectedSubject !== undefined) return applyVerdict(options);
  const subject = options.verdict && options.verdict.subject ? options.verdict.subject : {};
  const kind = ['issue', 'pr', 'ci'].includes(subject.kind) ? subject.kind : 'issue';
  return applyVerdict({
    ...options,
    expectedSubject: {
      kind,
      number: kind === 'ci' ? subject.runId : subject.number,
      repository: 'own/repo',
    },
  });
}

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
  const result = await apply({ verdict: { ...verdict(), extra: true }, client, now: NOW });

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
  const result = await apply({ verdict: verdict(), client, now: NOW });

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

  const first = await apply({ verdict: verdict(), client, now: NOW });
  const afterFirst = client.writeCalls().length;
  const second = await apply({ verdict: verdict(), client, now: NOW });

  assert.equal(first.commentAction, 'created');
  assert.equal(second.commentAction, 'unchanged');
  assert.deepEqual(second.labelsAdded, []);
  assert.deepEqual(second.labelsRemoved, []);
  assert.equal(client.commentBodies(5).length, 1);
  assert.equal(client.writeCalls().length, afterFirst, 'second run must not write');
});

test('dry-run performs zero writes and reports the plan', async () => {
  const client = createFakeClient({ issues: [{ number: 5, labels: ['needs triage'] }] });
  const result = await apply({ verdict: verdict(), client, now: NOW, dryRun: true });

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

  await apply({ verdict: verdict({ suspectedInjection: true }), client, now: NOW });
  assert.ok(client.labelNames(5).includes('needs-human'));

  const second = await apply({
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

  const result = await apply({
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

test('a marker comment past the first 500 comments is found from the newest page (no duplicate post)', async () => {
  const body = buildTriageComment(verdict());
  const comments = Array.from({ length: 600 }, (_, index) => ({
    id: index + 1,
    body: `ordinary comment ${index}`,
    user: { login: 'someone', type: 'User' },
  }));
  comments[550] = { id: 551, body, user: { login: 'triage-bot', type: 'Bot' } };

  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage'] }],
    comments: { 5: comments },
  });

  const result = await apply({ verdict: verdict(), client, now: NOW });

  assert.equal(result.commentAction, 'unchanged');
  assert.equal(client.calls.filter((call) => call.method === 'createComment').length, 0);
  assert.equal(client.calls.filter((call) => call.method === 'updateComment').length, 0);
  assert.equal(client.commentBodies(5).length, 600);
  // 600 comments means the last page is 6, and the marker at position 551 is on
  // that page: the scan starts at the newest end, one GET.
  const scans = client.calls.filter((call) => call.method === 'listComments');
  assert.equal(scans.length, 1);
  assert.equal(scans[0].args[1].max, 100);
  assert.equal(scans[0].args[1].perPage, 100);
  assert.equal(scans[0].args[1].maxPages, 1);
  assert.equal(scans[0].args[1].page, 6);
  assert.equal(COMMENT_SCAN_MAX, 600);
});

// The rolling comment is located from the newest end. These counts sit on and
// around the old 600-comment boundary, where an oldest-first prefix scan
// stopped finding the marker and posted a duplicate.
for (const priorCount of [599, 600, 601, 2000]) {
  test(`re-running with ${priorCount} prior comments keeps exactly one rolling marker`, async () => {
    const comments = Array.from({ length: priorCount }, (_, index) => ({
      id: index + 1,
      body: `ordinary comment ${index}`,
      user: { login: 'someone', type: 'User' },
    }));
    const client = createFakeClient({
      issues: [{ number: 5, labels: ['needs triage'] }],
      comments: { 5: comments },
    });

    const first = await apply({ verdict: verdict(), client, now: NOW });
    assert.equal(first.commentAction, 'created');
    assert.equal(client.commentBodies(5).length, priorCount + 1);

    // The first apply cannot find a marker: the bounded not-found scan.
    const firstScans = client.calls.filter((call) => call.method === 'listComments');
    assert.ok(firstScans.length <= COMMENT_SCAN_MAX_PAGES, `expected at most ${COMMENT_SCAN_MAX_PAGES} GETs, saw ${firstScans.length}`);
    if (priorCount >= 2000) {
      assert.equal(firstScans.length, COMMENT_SCAN_MAX_PAGES, 'the not-found scan uses exactly the fixed budget');
    }

    const second = await apply({ verdict: verdict(), client, now: NOW });

    assert.equal(second.commentAction, 'unchanged');
    assert.equal(client.commentBodies(5).length, priorCount + 1, 'no duplicate marker comment');
    assert.equal(
      client.commentBodies(5).filter((body) => body.includes(TRIAGE_COMMENT_MARKER)).length,
      1,
      'exactly one rolling marker',
    );
    assert.equal(client.calls.filter((call) => call.method === 'createComment').length, 1);
    // The marker is the newest comment, so the re-run finds it on the first page.
    const allScans = client.calls.filter((call) => call.method === 'listComments');
    assert.equal(allScans.length - firstScans.length, 1, 'the re-run reads exactly the newest page');
  });
}

test('a flooded thread stays inside the comment request budget and still finds a real marker', async () => {
  const body = buildTriageComment(verdict());
  const flood = Array.from({ length: 5000 }, (_, index) => ({
    id: index + 1,
    body: `flood comment ${index}`,
    user: { login: 'someone', type: 'User' },
  }));
  // Position 4501 sits inside the newest 600 comments (pages 46-50) but not on
  // the last page, so the backwards walk is exercised without exceeding its cap.
  flood[4500] = { id: 100001, body, user: { login: 'triage-bot', type: 'Bot' } };

  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage'] }],
    comments: { 5: flood },
  });

  const result = await apply({ verdict: verdict(), client, now: NOW });

  // One recorded listComments call == one GET. The page budget is the per-apply
  // request budget for the comment scan.
  const scans = client.calls.filter((call) => call.method === 'listComments');
  assert.ok(scans.length <= COMMENT_SCAN_MAX_PAGES, `expected at most ${COMMENT_SCAN_MAX_PAGES} comment GETs, saw ${scans.length}`);
  assert.equal(scans.length, 5, 'the walk starts at the newest page and stops at the marker');
  assert.equal(result.commentAction, 'unchanged');
  assert.equal(client.calls.filter((call) => call.method === 'createComment').length, 0);
});

test('the comment scan stops at the newest owned marker instead of reading the thread', async () => {
  const body = buildTriageComment(verdict());
  const comments = Array.from({ length: 5000 }, (_, index) => ({
    id: index + 1,
    body: `flood comment ${index}`,
    user: { login: 'someone', type: 'User' },
  }));
  comments[4999] = { id: 100001, body, user: { login: 'triage-bot', type: 'Bot' } };

  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage'] }],
    comments: { 5: comments },
  });

  const result = await apply({ verdict: verdict(), client, now: NOW });

  assert.equal(result.commentAction, 'unchanged');
  assert.equal(client.calls.filter((call) => call.method === 'listComments').length, 1);
});

test('a marker comment authored by someone else is never adopted', async () => {
  const hijack = buildTriageComment(verdict());
  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage'] }],
    comments: { 5: [{ id: 1, body: hijack, user: { login: 'attacker', type: 'User' } }] },
  });

  const result = await apply({ verdict: verdict(), client, now: NOW });

  assert.equal(result.commentAction, 'created');
  assert.equal(client.calls.filter((call) => call.method === 'updateComment').length, 0);
  const creates = client.calls.filter((call) => call.method === 'createComment');
  assert.equal(creates.length, 1);
  assert.equal(client.commentBodies(5).length, 2);
});

test('a bot-typed marker from another login is rejected when a bot login is pinned', async () => {
  const hijack = buildTriageComment(verdict());
  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage'] }],
    comments: { 5: [{ id: 1, body: hijack, user: { login: 'other-bot', type: 'Bot' } }] },
  });

  const result = await apply({
    verdict: verdict(),
    client,
    now: NOW,
    botLogin: 'triage-bot',
  });

  assert.equal(result.commentAction, 'created');
  assert.equal(client.calls.filter((call) => call.method === 'updateComment').length, 0);
});

test('apply refuses a verdict that targets a different issue before any client call', async () => {
  const client = createFakeClient({ issues: [{ number: 1 }, { number: 42 }] });
  const injected = verdict({ subject: { kind: 'issue', number: 42, runId: null, workflow: null } });

  const result = await apply({
    verdict: injected,
    client,
    now: NOW,
    expectedSubject: { kind: 'issue', number: 1, repository: 'own/repo' },
  });

  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.number'));
  assert.equal(client.calls.length, 0, 'binding is checked before getIssue');
});

test('apply refuses a verdict for another repository before any client call', async () => {
  const client = createFakeClient({ issues: [{ number: 5 }] });
  const result = await apply({
    verdict: verdict(),
    client,
    now: NOW,
    expectedSubject: { kind: 'issue', number: 5, repository: 'other/repo' },
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.repository'));
  assert.equal(client.calls.length, 0);
});

test('apply accepts the matching triggering subject', async () => {
  const client = createFakeClient({ issues: [{ number: 5, labels: ['needs triage'] }] });
  const result = await apply({
    verdict: verdict(),
    client,
    now: NOW,
    expectedSubject: { kind: 'issue', number: 5, repository: 'own/repo' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.subject.number, 5);
});

test('an issue-triggered verdict claiming kind "ci" is rejected with zero client calls', async () => {
  const client = createFakeClient({ issues: [{ number: 42 }], searchResults: [] });
  const injected = verdict({
    subject: { kind: 'ci', number: null, runId: 42, workflow: 'injected-token' },
    state: null,
  });

  const result = await applyVerdict({
    verdict: injected,
    client,
    now: NOW,
    expectedSubject: { kind: 'issue', number: 42, repository: 'own/repo' },
  });

  assert.equal(result.ok, false);
  assert.equal(result.applied, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.kind'));
  // Reaching applyCi would call searchIssues/listIssues and then createIssue.
  assert.equal(client.calls.length, 0);
  assert.equal(client.calls.filter((call) => call.method === 'createIssue').length, 0);
});

test('a ci-triggered verdict claiming kind "issue" is rejected with zero client calls', async () => {
  const client = createFakeClient({ issues: [{ number: 42 }], searchResults: [] });
  const injected = verdict({
    subject: { kind: 'issue', number: 42, runId: null, workflow: null },
  });

  const result = await applyVerdict({
    verdict: injected,
    client,
    now: NOW,
    expectedSubject: { kind: 'ci', number: 42, repository: 'own/repo' },
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.kind'));
  assert.equal(client.calls.length, 0);
});

test('a ci verdict with the matching kind and run id is accepted', async () => {
  const client = createFakeClient({ searchResults: [] });
  const result = await applyVerdict({
    verdict: verdict({
      subject: { kind: 'ci', number: null, runId: 77, workflow: 'ci.yml' },
      state: null,
    }),
    client,
    now: NOW,
    expectedSubject: { kind: 'ci', number: 77, repository: 'own/repo' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.tracker.action, 'created');
});

test('a missing or invalid expected kind or number is an error, never a silent skip', async () => {
  const client = createFakeClient({ issues: [{ number: 5 }], searchResults: [] });

  const missingKind = await applyVerdict({
    verdict: verdict(),
    client,
    now: NOW,
    expectedSubject: { number: 5, repository: 'own/repo' },
  });
  assert.equal(missingKind.ok, false);
  assert.ok(missingKind.errors.some((error) => error.path === 'subject.kind'));

  const badKind = await applyVerdict({
    verdict: verdict(),
    client,
    now: NOW,
    expectedSubject: { kind: 'workflow', number: 5, repository: 'own/repo' },
  });
  assert.equal(badKind.ok, false);
  assert.ok(badKind.errors.some((error) => error.path === 'subject.kind'));

  const badNumber = await applyVerdict({
    verdict: verdict(),
    client,
    now: NOW,
    expectedSubject: { kind: 'issue', number: 0, repository: 'own/repo' },
  });
  assert.equal(badNumber.ok, false);
  assert.ok(badNumber.errors.some((error) => error.path === 'subject.number'));

  const noExpectation = await applyVerdict({ verdict: verdict(), client, now: NOW });
  assert.equal(noExpectation.ok, false);
  assert.ok(noExpectation.errors.some((error) => error.path === 'subject.kind'));

  assert.equal(client.calls.length, 0);
});

test('a null state or priority means no opinion: existing labels are kept', async () => {
  const client = createFakeClient({
    issues: [{ number: 5, labels: ['needs triage', 'priority/p0'] }],
  });

  const result = await apply({
    verdict: verdict({ state: null, priority: null, areas: [] }),
    client,
    now: NOW,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.labelsRemoved, []);
  assert.ok(client.labelNames(5).includes('needs triage'), 'null state must not de-queue');
  assert.ok(client.labelNames(5).includes('priority/p0'), 'null priority must not drop p0');
  assert.ok(!client.calls.some((call) => call.method === 'removeLabel'));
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
