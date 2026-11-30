'use strict';

// In-memory fake of the narrow GitHub client surface used by apply, tracker,
// sweep and the CLI tests. Every method records the call so tests can assert
// that forbidden writes never happen.

const WRITE_METHODS = Object.freeze([
  'addLabels',
  'removeLabel',
  'createComment',
  'updateComment',
  'createIssue',
  'updateIssueBody',
]);

const FORBIDDEN_METHODS = Object.freeze([
  'closeIssue',
  'closePullRequest',
  'mergePullRequest',
  'markReadyForReview',
  'deleteComment',
  'replaceLabels',
]);

function normalizeUser(user) {
  if (user && typeof user === 'object' && typeof user.login === 'string' && user.login !== '') {
    return {
      login: user.login,
      ...(typeof user.type === 'string' ? { type: user.type } : {}),
    };
  }
  if (user === undefined) {
    // GitHub responses always carry an author. Fixtures that omit the author
    // model the normal case: the repository's own automation created the
    // issue/comment. Tests for unknown/deleted/unexpected authors must pass an
    // explicit user object instead of relying on this default.
    return { login: 'triage-bot', type: 'Bot' };
  }
  // An explicitly malformed author (null, a non-object, or a missing login)
  // must never be silently upgraded to a trusted bot identity.
  return { login: 'ghost', type: 'User' };
}

function normalizeIssue(issue) {
  const createdAt = issue.createdAt || issue.created_at || '2026-01-01T00:00:00Z';
  return {
    number: issue.number,
    title: issue.title || `Issue ${issue.number}`,
    state: issue.state || 'open',
    body: issue.body || '',
    user: normalizeUser(issue.user),
    created_at: createdAt,
    updated_at: issue.updatedAt || issue.updated_at || createdAt,
    labels: (issue.labels || []).map((label) => (typeof label === 'string' ? { name: label } : label)),
    ...(issue.pull_request ? { pull_request: issue.pull_request } : {}),
    ...(issue.repository_url ? { repository_url: issue.repository_url } : {}),
  };
}

function cloneIssue(issue) {
  return {
    ...issue,
    ...(issue.user ? { user: { ...issue.user } } : {}),
    labels: issue.labels.map((label) => ({ ...label })),
  };
}

function normalizeLabelFilter(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  const names = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part !== '');
  return names.length === 0 ? null : names;
}

function createFakeClient(options) {
  const opts = options || {};
  const repository = opts.repository || 'own/repo';

  const issues = new Map();
  for (const issue of opts.issues || []) issues.set(issue.number, normalizeIssue(issue));

  const comments = new Map();
  // Comment IDs must be globally unique: per-issue `index + 1` defaults create
  // duplicate IDs across issues, so findComment can return the wrong issue's
  // comment. Derive defaults from one monotonic counter seeded past every
  // explicitly seeded ID, and reject duplicate explicit IDs so fixture
  // mistakes surface instead of silently aliasing two comments.
  const seenCommentIds = new Set();
  let nextCommentId = 0;
  for (const list of Object.values(opts.comments || {})) {
    for (const comment of list) {
      if (Number.isInteger(comment.id)) {
        if (seenCommentIds.has(comment.id)) {
          throw new TypeError(`duplicate fixture comment id ${comment.id}`);
        }
        seenCommentIds.add(comment.id);
        if (comment.id > nextCommentId) nextCommentId = comment.id;
      }
    }
  }
  if (nextCommentId < 9000) nextCommentId = 9000;
  for (const [number, list] of Object.entries(opts.comments || {})) {
    comments.set(Number(number), list.map((comment) => {
      let id = comment.id;
      if (!Number.isInteger(id)) {
        nextCommentId += 1;
        id = nextCommentId;
      } else {
        seenCommentIds.add(id);
      }
      return {
        id,
        body: comment.body,
        user: normalizeUser(comment.user),
      };
    }));
  }

  const timelines = new Map();
  for (const [number, list] of Object.entries(opts.timeline || {})) {
    timelines.set(Number(number), list);
  }

  const runs = new Map(Object.entries(opts.runs || {}).map(([id, run]) => [Number(id), run]));
  const runJobs = new Map(Object.entries(opts.jobs || {}).map(([id, jobs]) => [Number(id), jobs]));
  const pulls = new Map(Object.entries(opts.pulls || {}).map(([number, pull]) => [Number(number), pull]));
  const pullFiles = new Map(Object.entries(opts.pullFiles || {}).map(([number, files]) => [Number(number), files]));

  const calls = [];
  const forbiddenCalls = [];
  // Generated issue numbers must not collide with seeded fixtures.
  let nextIssueNumber = opts.nextIssueNumber || 7001;
  for (const number of issues.keys()) {
    if (Number.isInteger(number) && number >= nextIssueNumber) nextIssueNumber = number + 1;
  }

  // Faithful stand-in for the real client's `paginate`: per_page/page/max and
  // maxPages are honoured, so a caller that asks for the wrong window sees the
  // same truncated result the REST API would return. `onPage` lets a method
  // record one call per HTTP page.
  function paginateFixture(source, options, onPage) {
    const list = Array.isArray(source) ? source : [];
    const value = options || {};
    const perPage = Number.isInteger(value.perPage) && value.perPage > 0 ? Math.min(value.perPage, 100) : 100;
    const max = Number.isInteger(value.max) && value.max > 0 ? value.max : list.length;
    const maxPages = Number.isInteger(value.maxPages) && value.maxPages > 0 ? value.maxPages : 10;
    const startPage = Number.isInteger(value.page) && value.page > 0 ? value.page : 1;
    const stopWhen = typeof value.stopWhen === 'function' ? value.stopWhen : null;
    const items = [];
    let page = startPage;
    let pages = 0;
    while (items.length < max && pages < maxPages) {
      const batch = list.slice((page - 1) * perPage, page * perPage);
      if (onPage) onPage(page, batch);
      items.push(...batch);
      pages += 1;
      if (stopWhen && stopWhen(items)) break;
      if (batch.length < perPage) break;
      page += 1;
    }
    return items.slice(0, max);
  }

  function record(method, args) {
    calls.push({ method, args });
    if (FORBIDDEN_METHODS.includes(method)) forbiddenCalls.push({ method, args });
  }

  function getIssueRecord(number) {
    const issue = issues.get(Number(number));
    if (!issue) throw new Error(`fake: issue ${number} not found`);
    return issue;
  }

  function findComment(commentId) {
    for (const [number, list] of comments.entries()) {
      const index = list.findIndex((comment) => comment.id === commentId);
      if (index !== -1) return { number, list, index };
    }
    throw new Error(`fake: comment ${commentId} not found`);
  }

  function searchList(query, searchOptions) {
    const source = typeof opts.searchResults === 'function'
      ? opts.searchResults(query, searchOptions)
      : (opts.searchResults || []);
    return Array.isArray(source) ? source : [];
  }

  const client = {
    repository,
    apiBase: opts.apiBase || 'https://api.github.com',
    calls,
    issues,
    async getIssue(number) {
      record('getIssue', [number]);
      const copy = cloneIssue(getIssueRecord(number));
      // The REST payload reports the comment count on the issue itself; collect
      // uses it to address the last page instead of an oldest-first prefix.
      if (!Number.isInteger(copy.comments)) {
        copy.comments = (comments.get(Number(number)) || []).length;
      }
      return copy;
    },
    async listComments(number, commentOptions) {
      const list = comments.get(Number(number)) || [];
      const copy = (comment) => ({ ...comment, user: { ...comment.user } });
      // One recorded call per page models one HTTP request, so a test can assert
      // the scan stayed inside its page budget.
      const collected = paginateFixture(list, commentOptions, (page) => {
        record('listComments', [number, { ...(commentOptions || {}), page }]);
      });
      return collected.map(copy);
    },
    async createComment(number, body) {
      record('createComment', [number, body]);
      const list = comments.get(Number(number)) || [];
      nextCommentId += 1;
      const comment = { id: nextCommentId, body, user: { login: 'triage-bot', type: 'Bot' } };
      list.push(comment);
      comments.set(Number(number), list);
      return { ...comment };
    },
    async updateComment(commentId, body) {
      record('updateComment', [commentId, body]);
      const found = findComment(commentId);
      found.list[found.index] = { ...found.list[found.index], body };
      return { ...found.list[found.index] };
    },
    async addLabels(number, labels) {
      record('addLabels', [number, labels]);
      const issue = getIssueRecord(number);
      const names = issue.labels.map((label) => label.name);
      for (const label of labels) {
        if (!names.includes(label)) {
          issue.labels.push({ name: label });
          names.push(label);
        }
      }
      return issue.labels.map((label) => ({ ...label }));
    },
    async removeLabel(number, label) {
      record('removeLabel', [number, label]);
      if (label === 'needs-human') throw new Error('fake: needs-human is one-way');
      const issue = getIssueRecord(number);
      issue.labels = issue.labels.filter((entry) => entry.name !== label);
      return issue.labels.map((entry) => ({ ...entry }));
    },
    async createIssue(input) {
      record('createIssue', [input]);
      const number = nextIssueNumber;
      nextIssueNumber += 1;
      const issue = normalizeIssue({
        number,
        title: input.title,
        body: input.body,
        labels: input.labels || [],
      });
      issues.set(number, issue);
      return cloneIssue(issue);
    },
    async updateIssueBody(number, body) {
      record('updateIssueBody', [number, body]);
      const issue = getIssueRecord(number);
      issue.body = body;
      return cloneIssue(issue);
    },
    async listIssues(listOptions) {
      const options = listOptions || {};
      // Like the real REST endpoint (and github.js:listIssues), the default
      // state filter is `open`: a caller that omits `state` must not see
      // closed issues it would never receive in production.
      const effectiveState = options.state === undefined ? 'open' : options.state;
      // `labels` mirrors the REST filter: a comma-separated string (or an
      // array) whose names must all be present.
      const wanted = normalizeLabelFilter(options.labels);
      const list = [...issues.values()]
        // `state: 'all'` is a valid REST filter matching every state; only
        // other explicit states filter exactly.
        .filter((issue) => effectiveState === 'all' || !effectiveState || issue.state === effectiveState)
        .filter((issue) => wanted === null || wanted.every((name) => issue.labels.some((label) => label.name === name)))
        .map(cloneIssue);
      const sortKey = options.sort === 'updated' ? 'updated_at' : 'created_at';
      const direction = options.direction === 'desc' ? -1 : 1;
      list.sort((left, right) => {
        const delta = new Date(left[sortKey]) - new Date(right[sortKey]);
        if (delta !== 0) return delta * direction;
        return (left.number - right.number) * direction;
      });
      // Page through the fixture like the REST client does: `max` is the total
      // row cap, `perPage`/`page`/`maxPages`/`stopWhen` drive the walk. A caller
      // that asks for only an oldest-first prefix sees the same truncation the
      // real endpoint would return. Record one entry per fetched page so page
      // budget regressions are observable, like the other paginated methods.
      return paginateFixture(list, {
        max: Number.isInteger(options.max) ? options.max : undefined,
        perPage: options.perPage,
        maxPages: options.maxPages,
        page: options.page,
        stopWhen: options.stopWhen,
      }, (page) => {
        record('listIssues', [{ ...(listOptions || {}), page }]);
      });
    },
    async getIssueTimeline(number, timelineOptions) {
      const events = timelines.get(Number(number)) || [];
      // Like the real client, page through the ascending timeline. A caller
      // that asks for only a prefix gets only that prefix.
      const collected = paginateFixture(events, timelineOptions, (page) => {
        record('getIssueTimeline', [number, { ...(timelineOptions || {}), page }]);
      });
      return collected.map((event) => ({ ...event }));
    },
    async searchIssues(query, searchOptions) {
      record('searchIssues', [query, searchOptions]);
      const results = searchList(query, searchOptions).map((issue) => cloneIssue(normalizeIssue(issue)));
      // Mirror the real client exactly: one request, then `slice(0, max)` with
      // a default max of 50. `max` may exceed `perPage` because the cap applies
      // to the fixture payload, not the request page.
      const opts = searchOptions || {};
      const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 50;
      return results.slice(0, max);
    },
    async getWorkflowRun(runId) {
      record('getWorkflowRun', [runId]);
      const run = runs.get(Number(runId));
      if (!run) throw new Error(`fake: run ${runId} not found`);
      return run;
    },
    async listRunJobs(runId, jobOptions) {
      record('listRunJobs', [runId, jobOptions]);
      const jobs = runJobs.get(Number(runId));
      if (!jobs) throw new Error(`fake: jobs for run ${runId} not found`);
      return paginateFixture(jobs, jobOptions).map((job) => ({ ...job }));
    },
    async getPull(number) {
      record('getPull', [number]);
      const pull = pulls.get(Number(number));
      if (!pull) throw new Error(`fake: pull ${number} not found`);
      return pull;
    },
    async listPullFiles(number, fileOptions) {
      record('listPullFiles', [number, fileOptions]);
      return paginateFixture(pullFiles.get(Number(number)) || [], fileOptions).map((file) => ({ ...file }));
    },
  };

  for (const method of FORBIDDEN_METHODS) {
    client[method] = async (...args) => {
      record(method, args);
      throw new Error(`fake: forbidden operation ${method} was called`);
    };
  }

  client.writeCalls = () => calls.filter((call) => WRITE_METHODS.includes(call.method));
  client.forbiddenCalls = () => forbiddenCalls.slice();
  client.labelNames = (number) => getIssueRecord(number).labels.map((label) => label.name);
  client.commentBodies = (number) => (comments.get(Number(number)) || []).map((comment) => comment.body);
  return client;
}

module.exports = {
  WRITE_METHODS,
  FORBIDDEN_METHODS,
  createFakeClient,
};
