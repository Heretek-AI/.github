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
  // GitHub responses always carry an author. Tests model the normal case: the
  // repository's own automation created the issue/comment.
  return { login: 'triage-bot', type: 'Bot' };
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
  for (const [number, list] of Object.entries(opts.comments || {})) {
    comments.set(Number(number), list.map((comment, index) => ({
      id: comment.id || index + 1,
      body: comment.body,
      user: normalizeUser(comment.user),
    })));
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
  let nextCommentId = 9000;
  let nextIssueNumber = opts.nextIssueNumber || 7001;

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
      record('listIssues', [listOptions]);
      const options = listOptions || {};
      // `labels` mirrors the REST filter: a comma-separated string (or an
      // array) whose names must all be present.
      const wanted = normalizeLabelFilter(options.labels);
      const list = [...issues.values()]
        .filter((issue) => !options.state || issue.state === options.state)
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
      // real endpoint would return.
      return paginateFixture(list, {
        max: Number.isInteger(options.max) ? options.max : undefined,
        perPage: options.perPage,
        maxPages: options.maxPages,
        page: options.page,
        stopWhen: options.stopWhen,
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
      return searchList(query, searchOptions).map((issue) => cloneIssue(normalizeIssue(issue)));
    },
    async getWorkflowRun(runId) {
      record('getWorkflowRun', [runId]);
      const run = runs.get(Number(runId));
      if (!run) throw new Error(`fake: run ${runId} not found`);
      return run;
    },
    async listRunJobs(runId) {
      record('listRunJobs', [runId]);
      const jobs = runJobs.get(Number(runId));
      if (!jobs) throw new Error(`fake: jobs for run ${runId} not found`);
      return jobs;
    },
    async getPull(number) {
      record('getPull', [number]);
      const pull = pulls.get(Number(number));
      if (!pull) throw new Error(`fake: pull ${number} not found`);
      return pull;
    },
    async listPullFiles(number) {
      record('listPullFiles', [number]);
      return (pullFiles.get(Number(number)) || []).map((file) => ({ ...file }));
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
