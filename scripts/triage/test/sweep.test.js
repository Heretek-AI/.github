'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEMOTE_AFTER_DAYS,
  TIMELINE_PAGE_SIZE,
  TIMELINE_MAX,
  TIMELINE_PROBE_PAGE_SIZE,
  TIMELINE_PROBE_MAX,
  TIMELINE_PROBE_MAX_PAGES,
  listBound,
  mergeCandidates,
  selectSweepItems,
  findNeedsReproLabeledAt,
  ageInDays,
  runSweep,
} = require('../sweep');
const { createFakeClient } = require('./helpers/fake-client');

const NOW = new Date('2026-11-28T12:00:00.000Z');

function issue(number, createdAt, labels, extra) {
  return {
    number,
    title: `issue ${number}`,
    created_at: createdAt,
    labels,
    ...(extra || {}),
  };
}

function commentedEvents(length) {
  return Array.from({ length }, () => ({
    event: 'commented',
    created_at: '2026-09-01T00:00:00Z',
  }));
}

function timelineRequests(client) {
  return client.calls.filter((call) => call.method === 'getIssueTimeline');
}

test('selection caps at max-items, oldest-first', () => {
  const issues = Array.from({ length: 30 }, (_, index) => issue(
    200 + index,
    new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
    ['needs triage'],
  ));

  assert.deepEqual(selectSweepItems(issues, 10).map((item) => item.number), [
    200, 201, 202, 203, 204, 205, 206, 207, 208, 209,
  ]);
  assert.equal(selectSweepItems(issues, 25).length, 25);
  assert.equal(selectSweepItems(issues, 100).length, 25, 'hard cap is 25');
  assert.equal(selectSweepItems(issues).length, 25, 'default is 25');
  assert.equal(selectSweepItems(issues, 0).length, 0);
});

test('selection ignores pull requests and non-triage issues', () => {
  const issues = [
    issue(1, '2026-01-01T00:00:00Z', ['needs triage']),
    issue(2, '2026-01-02T00:00:00Z', ['needs triage'], { pull_request: { url: 'x' } }),
    issue(3, '2026-01-03T00:00:00Z', ['bug']),
    issue(4, '2026-01-04T00:00:00Z', ['needs repro']),
    issue(5, '2026-01-05T00:00:00Z', [], { state: 'closed' }),
  ];
  assert.deepEqual(selectSweepItems(issues, 10).map((item) => item.number), [1, 4]);
});

test('needs-repro label timestamp comes from the latest label event', () => {
  assert.equal(findNeedsReproLabeledAt([
    { event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-01T00:00:00Z' },
  ]), '2026-11-01T00:00:00Z');

  assert.equal(findNeedsReproLabeledAt([
    { event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-01T00:00:00Z' },
    { event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-10T00:00:00Z' },
  ]), '2026-11-10T00:00:00Z');

  assert.equal(findNeedsReproLabeledAt([
    { event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-01T00:00:00Z' },
    { event: 'unlabeled', label: { name: 'needs repro' }, created_at: '2026-11-05T00:00:00Z' },
  ]), null);

  assert.equal(findNeedsReproLabeledAt([]), null);
  assert.equal(findNeedsReproLabeledAt(undefined), null);
});

test('ageInDays is exact enough for the 14-day boundary', () => {
  assert.equal(ageInDays('2026-11-14T12:00:00Z', NOW), DEMOTE_AFTER_DAYS);
  assert.ok(ageInDays('2026-11-15T12:00:00Z', NOW) < DEMOTE_AFTER_DAYS);
  assert.equal(ageInDays('not-a-date', NOW), null);
});

test('a demotion pass is not starved by a larger needs-triage backlog', async () => {
  const issues = [];
  const timeline = {};
  for (let index = 0; index < 30; index += 1) {
    issues.push(issue(100 + index, `2025-01-${String(index + 1).padStart(2, '0')}T00:00:00Z`, ['needs triage']));
  }
  for (let index = 0; index < 10; index += 1) {
    const number = 500 + index;
    issues.push(issue(number, `2025-02-${String(index + 1).padStart(2, '0')}T00:00:00Z`, ['needs repro']));
    timeline[number] = [{
      event: 'labeled',
      label: { name: 'needs repro' },
      created_at: '2026-10-01T00:00:00Z',
    }];
  }

  const client = createFakeClient({ issues, timeline });
  const result = await runSweep({ client, maxItems: 25, now: NOW });

  assert.equal(result.inspected, 25);
  assert.equal(result.demoted, 10);
  assert.ok(result.demoted > 0, 'older needs-triage issues must not starve demotion');
  assert.equal(client.labelNames(500).includes('needs triage'), true);
  assert.equal(client.labelNames(500).includes('needs repro'), false);
});

test('candidate merging dedupes overlapping windows and keeps the fetch bound', () => {
  const repro = issue(1, '2026-01-01T00:00:00Z', ['needs repro']);
  const triage = issue(2, '2026-01-02T00:00:00Z', ['needs triage']);

  assert.deepEqual(
    mergeCandidates([[repro], [repro, triage]]).map((item) => item.number),
    [1, 2],
  );
  assert.deepEqual(mergeCandidates([undefined, null]).length, 0);
  assert.equal(listBound(10), 30);
  assert.equal(listBound(25), 75);
  assert.equal(listBound(100), 100, 'hard cap');
  assert.equal(listBound(undefined), 75, 'invalid limits fall back to the default budget');
  assert.equal(listBound(Number.NaN), 75);
});

test('needs-repro discovery is independent of the general age window', async () => {
  const issues = [];
  const timeline = {};
  const triageCount = 100;
  const reproCount = 10;

  // Older than every needs-repro issue and far beyond any single fetch window.
  for (let index = 0; index < triageCount; index += 1) {
    issues.push(issue(
      1000 + index,
      new Date(Date.UTC(2024, 0, 1 + index)).toISOString(),
      ['needs triage'],
    ));
  }
  for (let index = 0; index < reproCount; index += 1) {
    const number = 2000 + index;
    issues.push(issue(
      number,
      new Date(Date.UTC(2025, 5, 1 + index)).toISOString(),
      ['needs repro'],
    ));
    timeline[number] = [{
      event: 'labeled',
      label: { name: 'needs repro' },
      created_at: '2026-10-01T00:00:00Z',
    }];
  }

  const client = createFakeClient({ issues, timeline });
  const result = await runSweep({ client, maxItems: 25, now: NOW });

  // The demotion budget is guaranteed even though every needs-triage issue is
  // older: the selection budget is 25 (10 repro + 15 triage).
  assert.equal(result.demoted, reproCount, 'all stale needs-repro issues are demoted');
  assert.equal(result.inspected, 25);
  assert.equal(result.actions.filter((action) => action.action === 'demoted').length, reproCount);

  // The label-scoped window surfaces needs-repro candidates by itself.
  const queries = client.calls
    .filter((call) => call.method === 'listIssues')
    .map((call) => call.args[0] || {});
  assert.equal(queries.length, 2, 'one bounded needs-repro query plus one general query');

  const reproQuery = queries.find((query) => query.labels === 'needs repro');
  assert.ok(reproQuery, 'needs-repro candidates are fetched directly by label');
  assert.equal(reproQuery.state, 'open');
  assert.equal(reproQuery.sort, 'created');
  assert.equal(reproQuery.direction, 'asc');
  assert.ok(Number.isInteger(reproQuery.max), 'the needs-repro query is bounded');
  assert.ok(reproQuery.max >= 25 && reproQuery.max <= 100, `needs-repro max=${reproQuery.max} stays bounded`);

  const generalQuery = queries.find((query) => query.labels === undefined);
  assert.ok(generalQuery, 'the general age window is still fetched');
  assert.equal(generalQuery.state, 'open');
  assert.equal(generalQuery.sort, 'created');
  assert.equal(generalQuery.direction, 'asc');
  assert.ok(Number.isInteger(generalQuery.max), 'the general query is bounded');
  assert.ok(generalQuery.max >= 25 && generalQuery.max <= 100, `general max=${generalQuery.max} stays bounded`);
  assert.equal(generalQuery.max, 75, 'general fetch does not scale with the 100-issue backlog');

  // Bounded total work: two capped windows, never the whole backlog.
  assert.ok(reproQuery.max + generalQuery.max <= 200);
  assert.ok(result.inspected <= 25);
  assert.equal(client.forbiddenCalls().length, 0);
  assert.equal(client.labelNames(2000).includes('needs triage'), true);
  assert.equal(client.labelNames(2000).includes('needs repro'), false);
});

test('sweep demotes needs repro older than 14 days to needs triage', async () => {
  const client = createFakeClient({
    issues: [
      issue(1, '2026-10-01T00:00:00Z', ['needs repro', 'needs-human']),
      issue(2, '2026-10-02T00:00:00Z', ['needs repro']),
      issue(3, '2026-10-03T00:00:00Z', ['needs triage']),
    ],
    timeline: {
      1: [{ event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-01T00:00:00Z' }],
      2: [{ event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-20T00:00:00Z' }],
    },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.inspected, 3);
  assert.equal(result.demoted, 1);
  assert.equal(result.actions.find((action) => action.number === 1).action, 'demoted');
  assert.equal(result.actions.find((action) => action.number === 2).action, 'kept');

  assert.ok(client.labelNames(1).includes('needs triage'));
  assert.ok(!client.labelNames(1).includes('needs repro'));
  assert.ok(client.labelNames(1).includes('needs-human'), 'unrelated labels survive');
  assert.ok(client.labelNames(2).includes('needs repro'));

  const writes = client.calls
    .filter((call) => call.method === 'addLabels' || call.method === 'removeLabel')
    .map((call) => call.method);
  assert.deepEqual(writes, ['addLabels', 'removeLabel'], 'add before remove');
  assert.equal(client.forbiddenCalls().length, 0);
});

test('sweep dry-run writes nothing', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2026-10-01T00:00:00Z', ['needs repro'])],
    timeline: {
      1: [{ event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-01T00:00:00Z' }],
    },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW, dryRun: true });

  assert.equal(result.dryRun, true);
  assert.equal(result.demoted, 0);
  assert.equal(result.actions[0].action, 'would-demote');
  assert.equal(client.writeCalls().length, 0);
  assert.ok(client.labelNames(1).includes('needs repro'));
});

test('sweep falls back to updated_at when the timeline is unavailable', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-10-01T00:00:00Z' })],
    timeline: { 1: [] },
  });
  delete client.getIssueTimeline;

  const result = await runSweep({ client, maxItems: 10, now: NOW });
  assert.equal(result.demoted, 1);
  assert.equal(result.actions[0].ageBasis, 'updated-at');
});

test('sweep falls back to updated_at when the timeline request fails', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-10-01T00:00:00Z' })],
  });
  client.getIssueTimeline = async () => {
    throw new Error('timeline unavailable');
  };

  const result = await runSweep({ client, maxItems: 10, now: NOW });
  assert.equal(result.demoted, 1);
  assert.equal(result.actions[0].ageBasis, 'updated-at');
});

test('a complete timeline without a needs-repro event is unknown, not updated_at', async () => {
  // updated_at is 30 days old, which the old fallback would have demoted. The
  // timeline is complete (two events, not capped) and simply never shows the
  // label being applied, so the label age is unknown: no demotion.
  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-10-29T00:00:00Z' })],
    timeline: {
      1: [
        { event: 'commented', created_at: '2026-09-02T00:00:00Z' },
        { event: 'labeled', label: { name: 'bug' }, created_at: '2026-09-03T00:00:00Z' },
      ],
    },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a complete timeline without a repro event must not guess an age');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-complete-no-event');
  assert.equal(action.ageBasis, 'unknown-no-event');
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.writeCalls().length, 0);
});

test('sweep never uses issue creation age when the timeline and updated_at are unavailable', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2020-01-01T00:00:00Z', ['needs repro'], { updated_at: 'not-a-date' })],
  });
  delete client.getIssueTimeline;

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(result.demoted, 0, 'an old issue must not satisfy the label-age requirement');
  assert.equal(result.actions[0].action, 'skipped');
  assert.equal(result.actions[0].reason, 'no-label-evidence');
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.labelNames(1).includes('needs triage'), false);
});

test('sweep skips malformed issue numbers instead of aborting', async () => {
  const client = createFakeClient({
    issues: [{ title: 'malformed candidate', labels: ['needs repro'], state: 'open' }],
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(result.demoted, 0, 'a malformed candidate must not abort the sweep');
  assert.equal(result.actions[0].action, 'skipped');
  assert.equal(result.actions[0].reason, 'invalid-issue-number');
  assert.equal(client.writeCalls().length, 0);
});

test('a needs-repro label event past the first timeline page is still found', async () => {
  const events = [];
  for (let index = 0; index < 120; index += 1) {
    events.push({ event: 'commented', created_at: '2026-09-01T00:00:00Z' });
  }
  events.push({ event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-10-01T00:00:00Z' });
  for (let index = 0; index < 79; index += 1) {
    events.push({ event: 'commented', created_at: '2026-11-27T00:00:00Z' });
  }

  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(events.length, 200);
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(action.action, 'demoted', 'the far label event anchors the age');
  assert.equal(action.ageBasis, 'label-event');
  assert.equal(client.labelNames(1).includes('needs triage'), true);
  assert.equal(client.labelNames(1).includes('needs repro'), false);

  // The fake honours pagination: reaching event 120 needs a second page.
  const timelineCalls = timelineRequests(client);
  assert.ok(timelineCalls.length >= 2, `expected paginated timeline reads, saw ${timelineCalls.length}`);
});

test('a capped timeline never trusts a visible prefix label anchor', async () => {
  const events = [{
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2020-01-01T00:00:00Z',
  }];
  for (let index = 1; index <= 999; index += 1) {
    events.push({
      event: 'commented',
      created_at: new Date(Date.UTC(2020, 0, 1 + index)).toISOString(),
    });
  }
  // These last two events are outside the 1,000-event prefix. The old visible
  // label event is not the current label age: the label was removed and re-added.
  events.push(
    { event: 'unlabeled', label: { name: 'needs repro' }, created_at: '2026-11-27T12:00:00Z' },
    { event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-11-27T12:00:00Z' },
  );

  const client = createFakeClient({
    issues: [issue(1, '2020-01-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(events.length, 1002);
  const timelineCalls = timelineRequests(client);
  assert.equal(timelineCalls.length, 11, 'the terminal probe adds one request to the ten-page prefix');
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a hidden newer label event must not be missed');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-capped');
  assert.equal(action.ageBasis, 'unknown-capped');
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.labelNames(1).includes('needs triage'), false);
});

test('a capped timeline without a label event is unknown, not updated_at', async () => {
  const events = commentedEvents(1100);

  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(timelineRequests(client).length, 11, 'a non-empty terminal probe confirms truncation');
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a capped scan must not demote on a guessed age');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-capped');
  assert.equal(action.ageBasis, 'unknown-capped');
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.writeCalls().length, 0);
});

test('exactly 1000 timeline events are complete after the terminal probe and can demote', async () => {
  const events = [{
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2026-10-01T00:00:00Z',
  }, ...commentedEvents(999)];

  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(events.length, 1000);
  const timelineCalls = timelineRequests(client);
  assert.equal(timelineCalls.length, 11, 'ten full pages plus one terminal probe');
  assert.deepEqual(timelineCalls[10].args[1], {
    page: 11,
    perPage: TIMELINE_PROBE_PAGE_SIZE,
    max: TIMELINE_PROBE_MAX,
    maxPages: TIMELINE_PROBE_MAX_PAGES,
  });
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(action.action, 'demoted', 'an empty terminal probe establishes completeness');
  assert.equal(action.ageBasis, 'label-event');
  assert.equal(result.demoted, 1);
  assert.equal(client.labelNames(1).includes('needs triage'), true);
  assert.equal(client.labelNames(1).includes('needs repro'), false);
});

test('a timeline with 1001 events is unknown-capped and never trusts a hidden newer relabel', async () => {
  const events = [{
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2020-01-01T00:00:00Z',
  }, ...commentedEvents(999), {
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2026-11-27T12:00:00Z',
  }];

  const client = createFakeClient({
    issues: [issue(1, '2020-01-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(events.length, 1001);
  const timelineCalls = timelineRequests(client);
  assert.equal(timelineCalls.length, 11, 'the non-empty terminal page proves truncation');
  assert.deepEqual(timelineCalls[10].args[1], {
    page: 11,
    perPage: TIMELINE_PROBE_PAGE_SIZE,
    max: TIMELINE_PROBE_MAX,
    maxPages: TIMELINE_PROBE_MAX_PAGES,
  });
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a hidden newer label event must not be missed');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-capped');
  assert.equal(action.ageBasis, 'unknown-capped');
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.labelNames(1).includes('needs triage'), false);
});

test('a non-array page-11 terminal probe fails safe as unknown-capped', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
  });
  let probeAttempts = 0;
  client.getIssueTimeline = async (number, options) => {
    if (options.page === 11) {
      probeAttempts += 1;
      return { message: 'invalid terminal response' };
    }
    return [{
      event: 'labeled',
      label: { name: 'needs repro' },
      created_at: '2026-10-01T00:00:00Z',
    }, ...commentedEvents(999)];
  };

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(probeAttempts, 1);
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a malformed terminal probe must not enable demotion');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-capped');
  assert.equal(action.ageBasis, 'unknown-capped');
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.labelNames(1).includes('needs repro'), true);
});

test('a page-11 terminal probe error fails safe as unknown-capped', async () => {
  const events = [{
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2026-10-01T00:00:00Z',
  }, ...commentedEvents(999)];
  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
  });
  const recordedOptions = [];
  client.getIssueTimeline = async (number, options) => {
    recordedOptions.push(options);
    if (options.page === 11) throw new Error('terminal probe unavailable');
    return events.map((event) => ({ ...event }));
  };

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(recordedOptions.length, 2, 'the prefix paginator and probe each make one client call');
  assert.deepEqual(recordedOptions[0], {
    max: TIMELINE_MAX,
    perPage: TIMELINE_PAGE_SIZE,
    maxPages: 10,
  });
  assert.deepEqual(recordedOptions[1], {
    page: 11,
    perPage: TIMELINE_PROBE_PAGE_SIZE,
    max: TIMELINE_PROBE_MAX,
    maxPages: TIMELINE_PROBE_MAX_PAGES,
  });
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(result.demoted, 0, 'a failed terminal probe must not demote');
  assert.equal(action.action, 'skipped');
  assert.equal(action.reason, 'timeline-capped');
  assert.equal(action.ageBasis, 'unknown-capped');
  assert.equal(client.writeCalls().length, 0);
  assert.equal(client.labelNames(1).includes('needs repro'), true);
  assert.equal(client.labelNames(1).includes('needs triage'), false);
});

test('a 999-event timeline remains complete and demotes without a terminal probe', async () => {
  const events = [{
    event: 'labeled',
    label: { name: 'needs repro' },
    created_at: '2026-10-01T00:00:00Z',
  }, ...commentedEvents(998)];

  const client = createFakeClient({
    issues: [issue(1, '2026-09-01T00:00:00Z', ['needs repro'], { updated_at: '2026-11-28T00:00:00Z' })],
    timeline: { 1: events },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });

  assert.equal(events.length, 999);
  const timelineCalls = timelineRequests(client);
  assert.equal(timelineCalls.length, 10, 'a short final page completes the timeline without a probe');
  assert.equal(timelineCalls.at(-1).args[1].page, 10, 'the final page contains 99 events');
  const action = result.actions.find((entry) => entry.number === 1);
  assert.equal(action.action, 'demoted');
  assert.equal(action.ageBasis, 'label-event');
  assert.equal(result.demoted, 1);
  assert.equal(client.labelNames(1).includes('needs triage'), true);
  assert.equal(client.labelNames(1).includes('needs repro'), false);
});

test('maxItems 0 performs no discovery or timeline calls', async () => {
  const client = createFakeClient({ issues: [issue(1, '2026-01-01T00:00:00Z', ['needs triage'])] });
  const result = await runSweep({ client, maxItems: 0, now: NOW });

  assert.equal(result.inspected, 0);
  assert.equal(result.demoted, 0);
  assert.equal(result.actions.length, 0);
  assert.equal(client.calls.filter((call) => call.method === 'listIssues').length, 0);
});

test('sweep never closes an issue', async () => {
  const client = createFakeClient({
    issues: [issue(1, '2026-10-01T00:00:00Z', ['needs repro'])],
    timeline: {
      1: [{ event: 'labeled', label: { name: 'needs repro' }, created_at: '2026-10-01T00:00:00Z' }],
    },
  });

  const result = await runSweep({ client, maxItems: 10, now: NOW });
  assert.ok(!client.calls.some((call) => /close|merge|ready/i.test(call.method)));
  assert.ok(!result.actions.some((action) => action.action === 'closed'));
  assert.equal(client.forbiddenCalls().length, 0);
});
