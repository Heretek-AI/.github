'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { findTrackerIssue, upsertTracker, TRACKER_TITLE_PREFIX } = require('../tracker');
const { buildTrackerBody, trackerMarker } = require('../markers');
const { createFakeClient } = require('./helpers/fake-client');

const NOW = new Date('2026-11-28T12:00:00.000Z');
const MARKER = trackerMarker('ci.yml');

test('marker lookup finds the existing tracker issue', async () => {
  const client = createFakeClient({
    searchResults: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nold body`,
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
  });

  const found = await findTrackerIssue({ client, workflow: 'ci.yml' });
  assert.equal(found.number, 9);
  assert.ok(client.calls.some((call) => call.method === 'searchIssues'));
});

test('marker lookup ignores a same-titled issue without the marker', async () => {
  const client = createFakeClient({
    searchResults: [{
      number: 9,
      title: `${TRACKER_TITLE_PREFIX}ci.yml`,
      body: 'no marker here',
    }],
    issues: [{ number: 10, title: `${TRACKER_TITLE_PREFIX}ci.yml`, body: 'still no marker' }],
  });

  const found = await findTrackerIssue({ client, workflow: 'ci.yml' });
  assert.equal(found, null);
});

test('a tracker-shaped result without repository_url is never adopted', async () => {
  const client = createFakeClient({
    searchResults: [{ number: 9, title: 'CI tracker: ci.yml', body: `${MARKER}\nold body` }],
  });

  const found = await findTrackerIssue({ client, workflow: 'ci.yml' });
  assert.equal(found, null, 'ownership cannot be proven without repository_url');
});

test('a tracker-shaped result on another host is never adopted', async () => {
  const client = createFakeClient({
    searchResults: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nold body`,
      repository_url: 'https://evil.example.com/repos/own/repo',
    }],
  });

  const found = await findTrackerIssue({ client, workflow: 'ci.yml' });
  assert.equal(found, null, 'a same-path URL on another host must not prove ownership');
});

test('an existing tracker is updated in place, never duplicated', async () => {
  const client = createFakeClient({
    issues: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nold body`,
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
    searchResults: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nold body`,
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
  });

  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    reasons: ['node --test failed'],
    updatedAt: NOW,
  });

  assert.equal(result.action, 'updated');
  assert.equal(result.number, 9);
  assert.ok(!client.calls.some((call) => call.method === 'createIssue'));
  const update = client.calls.find((call) => call.method === 'updateIssueBody');
  assert.equal(update.args[0], 9);
  assert.ok(update.args[1].startsWith(MARKER));
  assert.match(update.args[1], /#77/);
});

test('a tracker is created only when no marker exists', async () => {
  const client = createFakeClient({ searchResults: [] });

  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    reasons: [],
    updatedAt: NOW,
  });

  assert.equal(result.action, 'created');
  assert.equal(result.workflow, 'ci.yml');
  const creates = client.calls.filter((call) => call.method === 'createIssue');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].args[0].title, 'CI tracker: ci.yml');
  assert.ok(creates[0].args[0].body.startsWith(MARKER));
});

test('an unchanged tracker body makes no writes', async () => {
  const body = buildTrackerBody({
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    reasons: ['node --test failed'],
    suspectedInjection: false,
    updatedAt: NOW.toISOString(),
  });
  const client = createFakeClient({
    searchResults: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body,
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
  });

  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    reasons: ['node --test failed'],
    updatedAt: NOW,
  });

  assert.equal(result.action, 'unchanged');
  assert.equal(client.writeCalls().length, 0);
});

test('dry-run creates nothing and updates nothing', async () => {
  const absent = createFakeClient({ searchResults: [] });
  const absentResult = await upsertTracker({
    client: absent,
    workflow: 'ci.yml',
    runId: 1,
    summary: 's',
    dryRun: true,
    updatedAt: NOW,
  });
  assert.equal(absentResult.action, 'would-create');
  assert.equal(absent.writeCalls().length, 0);

  const existing = createFakeClient({
    searchResults: [{
      number: 9,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nold`,
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
  });
  const existingResult = await upsertTracker({
    client: existing,
    workflow: 'ci.yml',
    runId: 2,
    summary: 's',
    dryRun: true,
    updatedAt: NOW,
  });
  assert.equal(existingResult.action, 'would-update');
  assert.equal(existing.writeCalls().length, 0);
});

test('tracker scan is newest-first and finds a recent tracker past 100 older issues', async () => {
  const issues = Array.from({ length: 150 }, (_, index) => ({
    number: index + 1,
    title: `backlog issue ${index + 1}`,
    body: '',
    created_at: new Date(Date.UTC(2020, 0, 1 + index)).toISOString(),
    updated_at: new Date(Date.UTC(2020, 0, 1 + index)).toISOString(),
  }));
  // The tracker was updated by the previous run, so it is the most recent
  // issue even though 150 older issues exist.
  issues.push({
    number: 900,
    title: 'CI tracker: ci.yml',
    body: `${MARKER}\nold body`,
    created_at: '2026-11-20T00:00:00Z',
    updated_at: '2026-11-28T00:00:00Z',
    repository_url: 'https://api.github.com/repos/own/repo',
  });

  const client = createFakeClient({ issues, searchResults: [] });
  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    updatedAt: NOW,
  });

  assert.equal(result.action, 'updated');
  assert.equal(result.number, 900);
  assert.equal(client.calls.filter((call) => call.method === 'createIssue').length, 0);
  const scan = client.calls.find((call) => call.method === 'listIssues');
  assert.equal(scan.args[0].direction, 'desc');
  assert.equal(scan.args[0].sort, 'updated');
  assert.ok(scan.args[0].max >= 151);
});

test('an attacker issue carrying the tracker marker is not adopted', async () => {
  const client = createFakeClient({
    issues: [{
      number: 900,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nattacker body`,
      user: { login: 'attacker', type: 'User' },
    }],
    searchResults: [{
      number: 900,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nattacker body`,
      user: { login: 'attacker', type: 'User' },
      repository_url: 'https://api.github.com/repos/own/repo',
    }],
  });

  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    updatedAt: NOW,
  });

  assert.equal(result.action, 'created');
  assert.equal(client.calls.filter((call) => call.method === 'updateIssueBody').length, 0);
  assert.equal(client.calls.filter((call) => call.method === 'createIssue').length, 1);
});

test('a tracker marker from another bot login is rejected when a bot login is pinned', async () => {
  const client = createFakeClient({
    issues: [{
      number: 900,
      title: 'CI tracker: ci.yml',
      body: `${MARKER}\nother bot body`,
      user: { login: 'other-bot', type: 'Bot' },
    }],
    searchResults: [],
  });

  const result = await upsertTracker({
    client,
    workflow: 'ci.yml',
    runId: 77,
    summary: 'main is red',
    botLogin: 'triage-bot',
    updatedAt: NOW,
  });

  assert.equal(result.action, 'created');
  assert.equal(client.calls.filter((call) => call.method === 'updateIssueBody').length, 0);
});

test('workflow names are validated before any API call', async () => {
  const client = createFakeClient({ searchResults: [] });
  await assert.rejects(
    () => upsertTracker({ client, workflow: 'bad-->name', runId: 1, summary: 's' }),
    /workflow must be/,
  );
  assert.equal(client.calls.length, 0);
});

test('tracker.js never closes anything', () => {
  assert.equal(typeof createFakeClient().closeIssue, 'function');
  // The real module exposes only lookup and upsert.
  const exported = require('../tracker');
  assert.deepEqual(Object.keys(exported).sort(), [
    'TRACKER_SCAN_MAX',
    'TRACKER_SEARCH_MAX',
    'TRACKER_TITLE_PREFIX',
    'findTrackerIssue',
    'upsertTracker',
  ]);
});
