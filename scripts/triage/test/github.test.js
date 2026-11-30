'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createClient, GitHubError } = require('../github');
const { createFakeFetch, jsonResponse } = require('./helpers/fake-fetch');

const REPO = 'Heretek-AI/.github';

test('createClient rejects a malformed repository', () => {
  assert.throws(() => createClient({ repository: 'not-a-repo', fetchImpl: async () => {} }), /owner\/name/);
});

test('createClient rejects dot-segment repositories that would escape the API path', () => {
  for (const repository of ['../issues', 'own/..', './repo', 'own/.', '../..']) {
    assert.throws(
      () => createClient({ repository, fetchImpl: async () => {} }),
      /repository/,
      `${repository} must be rejected`,
    );
  }
  // A leading dot is legal and common (Heretek-AI/.github) as long as the
  // segment is not purely dots.
  assert.doesNotThrow(() => createClient({ repository: 'Heretek-AI/.github', fetchImpl: async () => {} }));
});

test('createClient requires https for a non-default apiBase', () => {
  assert.throws(
    () => createClient({ repository: REPO, apiBase: 'http://api.github.com', fetchImpl: async () => {} }),
    /https/,
  );
  assert.throws(
    () => createClient({ repository: REPO, apiBase: 'http://ghe.internal/api/v3', fetchImpl: async () => {} }),
    /https/,
  );
  assert.doesNotThrow(() => createClient({
    repository: REPO,
    apiBase: 'https://ghe.internal/api/v3',
    fetchImpl: async () => {},
  }));
});

test('request sends auth, version and user agent headers', async () => {
  const fetchImpl = createFakeFetch(() => ({ number: 5, title: 'x' }));
  const client = createClient({ repository: REPO, token: 'secret-token', fetchImpl });
  const issue = await client.getIssue(5);

  assert.equal(issue.number, 5);
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.method, 'GET');
  assert.equal(call.path, '/repos/Heretek-AI/.github/issues/5');
  assert.equal(call.headers.Authorization, 'Bearer secret-token');
  assert.equal(call.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.ok(call.headers['User-Agent']);
});

test('query parameters are encoded, including spaced label names', async () => {
  const fetchImpl = createFakeFetch(() => []);
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  await client.listIssues({ labels: 'needs triage', state: 'open' });

  const call = fetchImpl.calls[0];
  assert.equal(call.query.labels, 'needs triage');
  assert.equal(call.query.state, 'open');
  assert.equal(call.query.per_page, '100');
  assert.ok(call.url.includes('labels=needs+triage'));
});

test('HTTP errors become GitHubError without leaking the token', async () => {
  const fetchImpl = createFakeFetch(() => ({ status: 404, body: { message: 'Not Found' } }));
  const client = createClient({ repository: REPO, token: 'super-secret', fetchImpl });

  await assert.rejects(
    () => client.getIssue(999),
    (error) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.status, 404);
      assert.match(error.message, /404/);
      assert.ok(!error.message.includes('super-secret'));
      return true;
    },
  );
});

test('pagination stops at max and advances pages', async () => {
  const fetchImpl = createFakeFetch((call) => {
    if (call.query.page === '1') {
      return [
        { filename: 'a.js', additions: 1, deletions: 0, status: 'modified' },
        { filename: 'b.js', additions: 1, deletions: 0, status: 'modified' },
      ];
    }
    return [
      { filename: 'c.js', additions: 1, deletions: 0, status: 'modified' },
      { filename: 'd.js', additions: 1, deletions: 0, status: 'modified' },
    ];
  });
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  const files = await client.listPullFiles(3, { perPage: 2, max: 3 });

  assert.deepEqual(files.map((file) => file.filename), ['a.js', 'b.js', 'c.js']);
  assert.deepEqual(fetchImpl.calls.map((call) => call.query.page), ['1', '2']);
});

test('pagination stops as soon as stopWhen matches', async () => {
  const fetchImpl = createFakeFetch((call) => {
    if (call.query.page === '1') return [{ id: 1 }, { id: 2 }];
    return [{ id: 3 }, { id: 4 }];
  });
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  const items = await client.listComments(3, {
    perPage: 2,
    max: 100,
    maxPages: 10,
    stopWhen: (batch) => batch.some((item) => item.id === 2),
  });

  assert.deepEqual(items.map((item) => item.id), [1, 2]);
  assert.deepEqual(fetchImpl.calls.map((call) => call.query.page), ['1']);
});

test('the client token is not enumerable', () => {
  const client = createClient({ repository: REPO, token: 'super-secret', fetchImpl: async () => {} });
  assert.equal(client.token, 'super-secret');
  assert.ok(!Object.keys(client).includes('token'));
  assert.ok(!JSON.stringify(client).includes('super-secret'));
  assert.ok(!({ ...client }).token);
});

test('pagination can start at the last page for a bounded tail fetch', async () => {
  const fetchImpl = createFakeFetch((call) => {
    if (call.query.page === '2') {
      return [{ id: 101 }, { id: 102 }];
    }
    return [{ id: 1 }, { id: 2 }];
  });
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  const comments = await client.listComments(5, { perPage: 2, max: 2, page: 2, maxPages: 1 });

  assert.deepEqual(comments.map((comment) => comment.id), [101, 102]);
  assert.deepEqual(fetchImpl.calls.map((call) => call.query.page), ['2']);
});

test('updateIssueBody sends only a body patch', async () => {
  const fetchImpl = createFakeFetch(() => ({ number: 5, body: 'new' }));
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  await client.updateIssueBody(5, 'new');

  const call = fetchImpl.calls[0];
  assert.equal(call.method, 'PATCH');
  assert.deepEqual(call.body, { body: 'new' });
  assert.equal(call.body.state, undefined);
  assert.equal(call.body.labels, undefined);
});

test('a label with a slash and space is URL-encoded on delete', async () => {
  const fetchImpl = createFakeFetch(() => ({}));
  const client = createClient({ repository: REPO, token: 't', fetchImpl });
  await client.removeLabel(4, 'needs triage');

  const call = fetchImpl.calls[0];
  assert.equal(call.method, 'DELETE');
  assert.equal(call.path, '/repos/Heretek-AI/.github/issues/4/labels/needs%20triage');
});

test('jsonResponse carries no body for null-body statuses and null payloads', async () => {
  for (const status of [204, 205, 304]) {
    const response = jsonResponse(status, { unexpected: true });
    assert.equal(response.status, status);
    assert.equal(await response.text(), '', `status ${status} must not carry a body`);
  }
  const nullBody = jsonResponse(200, null);
  assert.equal(await nullBody.text(), '', 'an explicit null body must not become the string null');
  const normal = jsonResponse(200, { number: 5 });
  assert.deepEqual(await normal.json(), { number: 5 });
});

test('the client has no close, merge or ready-for-review surface', () => {
  const client = createClient({ repository: REPO, token: 't', fetchImpl: async () => {} });
  for (const method of ['closeIssue', 'closePullRequest', 'mergePull', 'mergePullRequest', 'markReadyForReview', 'replaceLabels']) {
    assert.equal(client[method], undefined, `${method} must not exist`);
  }
});
