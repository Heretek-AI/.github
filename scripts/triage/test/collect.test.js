'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_BUNDLE_BYTES,
  LIMITS,
  SWEEP_MAX_FETCH,
  SWEEP_MAX_PAGES,
  SWEEP_PAGE_SIZE,
  assertRunId,
  collectEvidence,
  enforceBundleLimit,
  byteLength,
} = require('../collect');
const { createFakeClient } = require('./helpers/fake-client');

const NOW = new Date('2026-11-28T12:00:00.000Z');

function runPayload(id, overrides) {
  return {
    id,
    name: 'CI',
    display_title: 'CI run',
    path: '.github/workflows/ci.yml',
    event: 'push',
    status: 'completed',
    conclusion: 'failure',
    head_branch: 'main',
    head_sha: 'abc123',
    run_attempt: 1,
    created_at: '2026-11-28T10:00:00Z',
    updated_at: '2026-11-28T10:05:00Z',
    html_url: `https://example.test/runs/${id}`,
    repository: { full_name: 'own/repo' },
    ...(overrides || {}),
  };
}

const JOBS = [
  {
    id: 1,
    name: 'test',
    status: 'completed',
    conclusion: 'failure',
    started_at: '2026-11-28T10:00:00Z',
    completed_at: '2026-11-28T10:05:00Z',
    steps: [
      { name: 'checkout', status: 'completed', conclusion: 'success' },
      { name: 'node --test', status: 'completed', conclusion: 'failure' },
    ],
  },
];

test('run ids must be positive integers', () => {
  for (const bad of ['12', 12.5, 0, -3, null, undefined, true]) {
    assert.throws(() => assertRunId(bad), /run_id must be a positive integer/);
  }
  assert.equal(assertRunId(12), 12);
});

test('ci collection reads only the given run', async () => {
  const client = createFakeClient({
    runs: { 555: runPayload(555), 999: runPayload(999, { head_sha: 'def456' }) },
    jobs: { 555: JOBS, 999: JOBS },
  });
  const bundle = await collectEvidence({ mode: 'ci', client, runId: 555, now: NOW });

  assert.equal(bundle.mode, 'ci');
  assert.equal(bundle.run.id, 555);
  assert.equal(bundle.generatedAt, NOW.toISOString());
  const runCalls = client.calls.filter((call) => call.method === 'getWorkflowRun');
  assert.deepEqual(runCalls.map((call) => call.args[0]), [555]);
  assert.equal(bundle.failedJobs.length, 1);
  assert.equal(bundle.failedJobs[0].failedSteps[0].name, 'node --test');
});

test('a run that reports another repository is refused', async () => {
  const client = createFakeClient({
    runs: { 42: runPayload(42, { repository: { full_name: 'other/repo' } }) },
    jobs: { 42: JOBS },
  });
  await assert.rejects(
    () => collectEvidence({ mode: 'ci', client, runId: 42, now: NOW }),
    /belongs to other\/repo/,
  );
});

test('ci collection rejects a non-integer run id before any request', async () => {
  const client = createFakeClient({ runs: {}, jobs: {} });
  await assert.rejects(
    () => collectEvidence({ mode: 'ci', client, runId: '555', now: NOW }),
    /run_id must be a positive integer/,
  );
  assert.equal(client.calls.length, 0);
});

test('issue evidence bounds bodies, comments and total size', async () => {
  const comments = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: 'y'.repeat(20000),
    user: { login: `user${index}` },
    created_at: '2026-11-01T00:00:00Z',
  }));
  const client = createFakeClient({
    issues: [{
      number: 7,
      title: 'Huge issue',
      body: 'x'.repeat(200000),
      labels: ['needs triage', { name: 'bug' }],
      created_at: '2026-11-01T00:00:00Z',
    }],
    comments: { 7: comments },
  });

  const bundle = await collectEvidence({ mode: 'issue', client, number: 7, now: NOW, maxBytes: 4096 });

  assert.ok(bundle.issue.body.length <= LIMITS.body);
  assert.ok(bundle.comments.length <= LIMITS.comments);
  assert.equal(bundle.commentCount, 100);
  assert.equal(bundle.omittedComments, 100 - LIMITS.comments);
  assert.deepEqual(bundle.issue.labels, ['needs triage', 'bug']);
  assert.equal(bundle.truncated, true);
  assert.ok(byteLength(bundle) <= 4096);
  assert.ok(byteLength(bundle) <= MAX_BUNDLE_BYTES);
});

test('issue comments keep the most recent bounded slice', async () => {
  const comments = Array.from({ length: 25 }, (_, index) => ({
    id: index + 1,
    body: `comment ${index}`,
    user: { login: 'u' },
    created_at: '2026-11-01T00:00:00Z',
  }));
  const client = createFakeClient({
    issues: [{ number: 8, title: 't', body: 'b' }],
    comments: { 8: comments },
  });
  const bundle = await collectEvidence({ mode: 'issue', client, number: 8, now: NOW });
  assert.equal(bundle.comments.length, LIMITS.comments);
  assert.equal(bundle.comments[0].body, 'comment 5');
  assert.equal(bundle.comments[bundle.comments.length - 1].body, 'comment 24');
});

test('issue evidence keeps the newest comments from the last page, not the oldest prefix', async () => {
  const comments = Array.from({ length: 200 }, (_, index) => ({
    id: 1001 + index,
    body: `comment ${1001 + index}`,
    user: { login: 'u' },
    created_at: '2026-11-01T00:00:00Z',
  }));
  const client = createFakeClient({
    issues: [{ number: 9, title: 'busy issue', body: 'b' }],
    comments: { 9: comments },
  });

  const bundle = await collectEvidence({ mode: 'issue', client, number: 9, now: NOW });

  assert.equal(bundle.commentCount, 200, 'the true total comes from the issue payload');
  assert.equal(bundle.omittedComments, 180);
  assert.equal(bundle.commentsTruncated, true);
  assert.equal(bundle.comments.length, LIMITS.comments);
  assert.equal(bundle.comments[0].id, 1181, 'the oldest kept comment is in the newest 20');
  assert.equal(bundle.comments[bundle.comments.length - 1].id, 1200, 'the newest comment is kept');
  assert.deepEqual(
    bundle.comments.map((comment) => comment.id),
    Array.from({ length: LIMITS.comments }, (_, index) => 1181 + index),
  );

  const calls = client.calls.filter((call) => call.method === 'listComments');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[1].page, 2, 'the last page is requested, not page 1');
});

test('issue evidence keeps the newest comment window regardless of page alignment', async (t) => {
  const window = LIMITS.comments;
  // Counts chosen around every page boundary: a partial last page must not
  // shrink the retained window (201 comments used to keep exactly one).
  for (const count of [0, 1, 19, 20, 21, 99, 100, 101, 199, 200, 201, 250, 351]) {
    await t.test(`count ${count}`, async () => {
      const comments = Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        body: `comment ${index}`,
        user: { login: 'u' },
        created_at: '2026-11-01T00:00:00Z',
      }));
      const client = createFakeClient({
        issues: [{ number: 11, title: 'long thread', body: 'b' }],
        comments: { 11: comments },
      });

      const bundle = await collectEvidence({ mode: 'issue', client, number: 11, now: NOW });

      const kept = Math.min(window, count);
      assert.equal(bundle.commentCount, count, 'the true total is reported');
      assert.equal(bundle.comments.length, kept, `kept min(window, count) for ${count}`);
      assert.equal(bundle.omittedComments, count - kept);
      assert.equal(bundle.commentsTruncated, count > window);
      assert.deepEqual(
        bundle.comments.map((comment) => comment.id),
        Array.from({ length: kept }, (_, index) => count - kept + index + 1),
        'the kept comments are the newest suffix',
      );

      const calls = client.calls.filter((call) => call.method === 'listComments');
      assert.ok(calls.length <= 2, `at most two comment pages are fetched (got ${calls.length})`);
      if (count === 0) assert.equal(calls.length, 0, 'no fetch when the thread is empty');
    });
  }
});

test('issue evidence with no declared comment count still reports what it fetched', async () => {
  const comments = Array.from({ length: 25 }, (_, index) => ({
    id: index + 1,
    body: `comment ${index}`,
    user: { login: 'u' },
  }));
  const client = createFakeClient({
    issues: [{ number: 10, title: 't', body: 'b' }],
    comments: { 10: comments },
  });
  const getIssue = client.getIssue.bind(client);
  client.getIssue = async (number) => {
    const issue = await getIssue(number);
    delete issue.comments;
    return issue;
  };

  // An unknown count addresses page 1 and reports the fetched total honestly.
  const bundle = await collectEvidence({ mode: 'issue', client, number: 10, now: NOW });
  assert.equal(bundle.commentCount, 25);
  assert.equal(bundle.omittedComments, 5);
});

test('sweep collection with maxItems 0 performs no list calls', async () => {
  const client = createFakeClient({ issues: [] });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 0, now: NOW });
  assert.equal(bundle.items.length, 0);
  assert.equal(bundle.maxItems, 0);
  assert.equal(bundle.scanCapped, false);
  assert.equal(client.calls.filter((call) => call.method === 'listIssues').length, 0);
});

test('pr evidence includes deterministic signals and bounded files', async () => {
  const client = createFakeClient({
    pulls: {
      3: {
        number: 3,
        title: 'Docs',
        state: 'open',
        draft: false,
        user: { login: 'author' },
        base: { ref: 'main' },
        head: { ref: 'docs' },
        additions: 3,
        deletions: 1,
        changed_files: 1,
        body: 'body',
      },
    },
    pullFiles: {
      3: [{ filename: 'docs/triage.md', status: 'modified', additions: 3, deletions: 1 }],
    },
  });
  const bundle = await collectEvidence({ mode: 'pr', client, number: 3, now: NOW });
  assert.equal(bundle.mode, 'pr');
  assert.deepEqual(bundle.signals.areas, ['area/docs']);
  assert.equal(bundle.signals.docsOnly, true);
});

test('sweep evidence is capped oldest-first and excludes pull requests', async () => {
  const issues = [];
  for (let index = 0; index < 30; index += 1) {
    issues.push({
      number: 100 + index,
      title: `issue ${index}`,
      created_at: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
      labels: ['needs triage'],
    });
  }
  issues.push({
    number: 500,
    title: 'a pull request',
    created_at: '2025-01-01T00:00:00Z',
    labels: ['needs triage'],
    pull_request: { url: 'https://example.test/pulls/500' },
  });
  const client = createFakeClient({ issues });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 5, now: NOW });

  assert.equal(bundle.items.length, 5);
  assert.deepEqual(bundle.items.map((item) => item.number), [100, 101, 102, 103, 104]);
  assert.ok(bundle.items.every((item) => item.number !== 500));
  const times = bundle.items.map((item) => new Date(item.createdAt).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('sweep evidence pages past a large pull-request backlog', async () => {
  // Reproduced falsifier case: 75 older open pull requests and 5 real issues.
  // The issues endpoint interleaves both and sorts oldest-first, so the old
  // fixed `limit * 3` raw prefix contained only pull requests and reported an
  // empty backlog.
  const rows = [];
  for (let index = 0; index < 75; index += 1) {
    rows.push({
      number: index + 1,
      title: `pull ${index + 1}`,
      created_at: new Date(Date.UTC(2024, 0, 1 + index)).toISOString(),
      pull_request: { url: `https://example.test/pulls/${index + 1}` },
    });
  }
  for (let index = 0; index < 5; index += 1) {
    rows.push({
      number: 76 + index,
      title: `issue ${index}`,
      created_at: new Date(Date.UTC(2025, 0, 1 + index)).toISOString(),
    });
  }

  const client = createFakeClient({ issues: rows });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  assert.equal(bundle.items.length, 5, 'the issue backlog is not empty');
  assert.deepEqual(bundle.items.map((item) => item.number), [76, 77, 78, 79, 80]);
  assert.equal(bundle.maxItems, 25, 'the item cap is preserved');
  assert.ok(bundle.items.every((item) => item.state === 'open'));

  const scans = client.calls.filter((call) => call.method === 'listIssues');
  assert.ok(scans.length >= 1, 'the backlog is scanned');
  assert.ok(
    scans.every((call) => call.args[0].max <= SWEEP_PAGE_SIZE),
    'each scan request stays within one page',
  );
  assert.deepEqual(scans.map((call) => call.args[0].page), scans.map((_, index) => index + 1));
});

test('sweep evidence paginates when pull requests are interleaved throughout', async () => {
  const rows = [];
  const issueNumbers = [];
  for (let index = 0; index < 150; index += 1) {
    const createdAt = new Date(Date.UTC(2024, 0, 1) + index * 60000).toISOString();
    rows.push({
      number: index + 1,
      title: `pull ${index + 1}`,
      created_at: createdAt,
      pull_request: { url: `https://example.test/pulls/${index + 1}` },
    });
    if (index % 12 === 0) {
      const issueNumber = 1001 + issueNumbers.length;
      issueNumbers.push(issueNumber);
      rows.push({
        number: issueNumber,
        title: `issue at ${index}`,
        created_at: createdAt,
      });
    }
  }

  const client = createFakeClient({ issues: rows });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  const scans = client.calls.filter((call) => call.method === 'listIssues');
  assert.equal(scans.length, 2, 'the first page is not enough, so the next page is requested');
  assert.deepEqual(scans.map((call) => call.args[0].page), [1, 2]);
  assert.equal(bundle.items.length, issueNumbers.length, 'every issue is found despite interleaving');
  assert.deepEqual(bundle.items.map((item) => item.number), issueNumbers, 'oldest-first item order is preserved');
  assert.ok(
    bundle.items.every((item) => issueNumbers.includes(item.number)),
    'no pull request leaks into items',
  );
});

test('sweep evidence stops at the page cap when the backlog is only pull requests', async () => {
  const rows = [];
  for (let index = 0; index < 2000; index += 1) {
    rows.push({
      number: index + 1,
      title: `pull ${index + 1}`,
      created_at: new Date(Date.UTC(2023, 0, 1) + index * 60000).toISOString(),
      pull_request: { url: `https://example.test/pulls/${index + 1}` },
    });
  }

  const client = createFakeClient({ issues: rows });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  assert.deepEqual(bundle.items, []);
  assert.equal(bundle.scanCapped, true);
  const scans = client.calls.filter((call) => call.method === 'listIssues');
  assert.equal(scans.length, SWEEP_MAX_PAGES, 'the total fetch is bounded by the hard page cap');
  assert.equal(scans.length * SWEEP_PAGE_SIZE, SWEEP_MAX_FETCH);
});

test('sweep evidence reports a capped scan when the first issue is beyond 1000 older pull requests', async () => {
  const rows = [];
  for (let index = 0; index < 1000; index += 1) {
    rows.push({
      number: index + 1,
      title: `pull ${index + 1}`,
      created_at: new Date(Date.UTC(2023, 0, 1) + index * 60000).toISOString(),
      pull_request: { url: `https://example.test/pulls/${index + 1}` },
    });
  }
  rows.push({
    number: 1001,
    title: 'first real issue',
    created_at: '2024-01-01T00:00:00Z',
  });

  const client = createFakeClient({ issues: rows });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  assert.deepEqual(bundle.items, []);
  assert.equal(bundle.scanCapped, true, 'the full final page can hide more raw rows');
  assert.equal(bundle.truncated, undefined, 'a raw-row cap is not artifact truncation');
  assert.equal(bundle.limitExceeded, undefined, 'a raw-row cap is not the byte-budget fallback');
  const scans = client.calls.filter((call) => call.method === 'listIssues');
  assert.equal(scans.length, SWEEP_MAX_PAGES);
  assert.equal(scans[scans.length - 1].args[0].page, SWEEP_MAX_PAGES);
});

test('sweep evidence reports no cap when a short page completes the backlog', async () => {
  const client = createFakeClient({
    issues: [
      { number: 1, title: 'one', created_at: '2026-01-01T00:00:00Z' },
      { number: 2, title: 'two', created_at: '2026-01-02T00:00:00Z' },
      { number: 3, title: 'three', created_at: '2026-01-03T00:00:00Z' },
    ],
  });

  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  assert.deepEqual(bundle.items.map((item) => item.number), [1, 2, 3]);
  assert.equal(bundle.scanCapped, false);
  assert.equal(client.calls.filter((call) => call.method === 'listIssues').length, 1);
});

test('sweep evidence reports no cap when the item limit is reached on the full final page', async () => {
  const rows = [];
  for (let index = 0; index < 975; index += 1) {
    rows.push({
      number: index + 1,
      title: `pull ${index + 1}`,
      created_at: new Date(Date.UTC(2023, 0, 1) + index * 60000).toISOString(),
      pull_request: { url: `https://example.test/pulls/${index + 1}` },
    });
  }
  for (let index = 0; index < 25; index += 1) {
    rows.push({
      number: 1001 + index,
      title: `issue ${index}`,
      created_at: new Date(Date.UTC(2024, 0, 1) + index * 60000).toISOString(),
    });
  }

  const client = createFakeClient({ issues: rows });
  const bundle = await collectEvidence({ mode: 'sweep', client, maxItems: 25, now: NOW });

  assert.equal(bundle.items.length, 25);
  assert.equal(bundle.scanCapped, false, 'the real-issue limit was reached, so no item is hidden');
  assert.equal(client.calls.filter((call) => call.method === 'listIssues').length, SWEEP_MAX_PAGES);
});

test('unknown modes are rejected', async () => {
  const client = createFakeClient();
  await assert.rejects(() => collectEvidence({ mode: 'everything', client, now: NOW }), /mode must be one of/);
});

test('enforceBundleLimit shrinks to the byte budget deterministically', () => {
  const bundle = {
    schemaVersion: 1,
    mode: 'issue',
    repository: 'own/repo',
    generatedAt: NOW.toISOString(),
    issue: { body: 'z'.repeat(50000) },
    comments: Array.from({ length: 50 }, () => ({ body: 'q'.repeat(5000) })),
  };
  const bounded = enforceBundleLimit(bundle, 3000);
  assert.equal(bounded.truncated, true);
  assert.ok(byteLength(bounded) <= 3000);
  const again = enforceBundleLimit({
    schemaVersion: 1,
    mode: 'issue',
    repository: 'own/repo',
    generatedAt: NOW.toISOString(),
    issue: { body: 'z'.repeat(50000) },
    comments: Array.from({ length: 50 }, () => ({ body: 'q'.repeat(5000) })),
  }, 3000);
  assert.deepEqual(again.issue, bounded.issue);
});
