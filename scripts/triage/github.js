'use strict';

// Thin GitHub REST wrapper over global fetch (Node 20+). No dependencies.
//
// Deliberately narrow: there is no method to close an issue, close or merge a
// pull request, mark a draft ready, or replace labels wholesale. Callers can
// therefore only do what the triage write policy allows.

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_USER_AGENT = 'heretek-triage';
const API_VERSION = '2022-11-28';
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// A dot-only path segment is not a legal owner/repository name and would be
// normalised away by URL resolution, letting "/repos/../issues/5" escape the
// repository prefix.
const DOT_SEGMENT_PATTERN = /^\.+$/;

class GitHubError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'GitHubError';
    this.status = details && details.status;
    this.method = details && details.method;
    this.url = details && details.url;
    this.details = details || {};
  }
}

function assertRepository(repository) {
  if (typeof repository !== 'string' || !REPOSITORY_PATTERN.test(repository)) {
    throw new TypeError('repository must be "owner/name"');
  }
  const [owner, name] = repository.split('/');
  if (DOT_SEGMENT_PATTERN.test(owner) || DOT_SEGMENT_PATTERN.test(name)) {
    throw new TypeError('repository must not contain "." or ".." path segments');
  }
  return repository;
}

// The default GitHub API base is HTTPS. Any override (GHE, tests) must also be
// HTTPS: an http apiBase would put a bearer token on the wire in clear text.
function normalizeApiBase(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return DEFAULT_API_BASE;
  const trimmed = value.replace(/\/+$/, '');
  if (trimmed === DEFAULT_API_BASE) return DEFAULT_API_BASE;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new TypeError('apiBase must be an absolute https URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new TypeError('apiBase must use https unless it is the default GitHub API');
  }
  return trimmed;
}

function assertPositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function encodeSegment(value) {
  return encodeURIComponent(String(value));
}

function buildQuery(query) {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

function parseLinkNext(linkHeader) {
  if (typeof linkHeader !== 'string') return false;
  return /rel="next"/.test(linkHeader);
}

function createClient(options) {
  const opts = options || {};
  const repository = assertRepository(opts.repository);
  const [owner, repo] = repository.split('/');
  const token = typeof opts.token === 'string' && opts.token !== '' ? opts.token : null;
  const apiBase = normalizeApiBase(opts.apiBase);
  const userAgent = typeof opts.userAgent === 'string' && opts.userAgent !== '' ? opts.userAgent : DEFAULT_USER_AGENT;
  const injectedFetch = opts.fetchImpl;

  async function request(method, route, requestOptions) {
    const requestOpts = requestOptions || {};
    if (typeof route !== 'string' || !route.startsWith('/')) {
      throw new TypeError('route must start with "/"');
    }
    const url = `${apiBase}${route}${buildQuery(requestOpts.query)}`;
    const fetchImpl = injectedFetch || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('no fetch implementation available');
    }
    const headers = {
      Accept: requestOpts.accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': userAgent,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const init = { method, headers, redirect: 'follow' };
    if (requestOpts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(requestOpts.body);
    }
    const response = await fetchImpl(url, init);
    if (!response || typeof response.status !== 'number') {
      throw new GitHubError(`GitHub request failed: invalid response for ${method} ${route}`, {
        method,
        url,
      });
    }
    const text = typeof response.text === 'function' ? await response.text() : '';
    let payload = null;
    if (text !== '') {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        payload = null;
      }
    }
    if (response.ok === false || response.status >= 400) {
      const message = payload && typeof payload.message === 'string' ? payload.message : response.statusText || 'request failed';
      const error = new GitHubError(`GitHub ${method} ${route} failed with ${response.status}: ${message}`, {
        method,
        url,
        status: response.status,
        body: payload,
      });
      throw error;
    }
    return payload;
  }

  async function paginate(route, pagination) {
    const opts = pagination || {};
    const perPage = Number.isInteger(opts.perPage) && opts.perPage > 0 ? Math.min(opts.perPage, 100) : 100;
    const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 300;
    const maxPages = Number.isInteger(opts.maxPages) && opts.maxPages > 0 ? opts.maxPages : 10;
    // Callers that only need one item (for example the triage marker comment)
    // can stop the scan as soon as it appears instead of paging the whole
    // thread. The predicate sees the accumulated items.
    const stopWhen = typeof opts.stopWhen === 'function' ? opts.stopWhen : null;
    // Some callers need a specific page rather than the prefix: issue comments
    // are oldest-first, so keeping the newest N means starting at the last
    // page. `page` is the first page fetched and `maxPages` counts fetches.
    const startPage = Number.isInteger(opts.page) && opts.page > 0 ? opts.page : 1;
    const items = [];
    let page = startPage;
    let pages = 0;
    while (items.length < max && pages < maxPages) {
      pages += 1;
      const batch = await request('GET', route, {
        query: Object.assign({}, opts.query, { per_page: perPage, page }),
        accept: opts.accept,
      });
      if (!Array.isArray(batch)) {
        throw new GitHubError(`GitHub GET ${route} did not return an array`, { method: 'GET', route });
      }
      items.push(...batch);
      if (stopWhen && stopWhen(items)) break;
      if (batch.length < perPage) break;
      page += 1;
    }
    return items.slice(0, max);
  }

  const issueRoute = (number) => `/repos/${owner}/${repo}/issues/${assertPositiveInteger(number, 'issue number')}`;

  const client = {
    repository,
    apiBase,
    request,
    paginate,

    getRepo() {
      return request('GET', `/repos/${owner}/${repo}`);
    },

    getIssue(number) {
      return request('GET', issueRoute(number));
    },

    listComments(number, options) {
      return paginate(`${issueRoute(number)}/comments`, options);
    },

    createComment(number, body) {
      if (typeof body !== 'string' || body === '') throw new TypeError('comment body must be a non-empty string');
      return request('POST', `${issueRoute(number)}/comments`, { body: { body } });
    },

    updateComment(commentId, body) {
      assertPositiveInteger(commentId, 'comment id');
      if (typeof body !== 'string' || body === '') throw new TypeError('comment body must be a non-empty string');
      return request('PATCH', `/repos/${owner}/${repo}/issues/comments/${commentId}`, { body: { body } });
    },

    // Additive only: the caller cannot replace the full label set in one call.
    addLabels(number, labels) {
      if (!Array.isArray(labels) || labels.length === 0) throw new TypeError('labels must be a non-empty array');
      return request('POST', `${issueRoute(number)}/labels`, { body: { labels } });
    },

    removeLabel(number, label) {
      if (typeof label !== 'string' || label === '') throw new TypeError('label must be a non-empty string');
      return request('DELETE', `${issueRoute(number)}/labels/${encodeSegment(label)}`);
    },

    createIssue(input) {
      const body = input || {};
      return request('POST', `/repos/${owner}/${repo}/issues`, {
        body: {
          title: body.title,
          body: body.body,
          labels: Array.isArray(body.labels) ? body.labels : undefined,
        },
      });
    },

    // Only the body may change. No state, labels, draft or merge fields.
    updateIssueBody(number, body) {
      if (typeof body !== 'string' || body === '') throw new TypeError('issue body must be a non-empty string');
      return request('PATCH', issueRoute(number), { body: { body } });
    },

    // perPage/page/maxPages/stopWhen are forwarded so a caller can walk the
    // oldest-first pages itself instead of asking for a single prefix. The
    // issues endpoint interleaves pull requests, so one page can yield zero
    // usable rows and a prefix cap can hide the whole issue backlog.
    listIssues(options) {
      const opts = options || {};
      return paginate(`/repos/${owner}/${repo}/issues`, {
        max: opts.max,
        perPage: opts.perPage,
        maxPages: opts.maxPages,
        page: opts.page,
        stopWhen: opts.stopWhen,
        query: {
          state: opts.state || 'open',
          sort: opts.sort || 'created',
          direction: opts.direction || 'asc',
          labels: opts.labels,
        },
      });
    },

    getIssueTimeline(number, options) {
      return paginate(`${issueRoute(number)}/timeline`, options);
    },

    getPull(number) {
      return request('GET', `/repos/${owner}/${repo}/pulls/${assertPositiveInteger(number, 'pull request number')}`);
    },

    listPullFiles(number, options) {
      return paginate(`/repos/${owner}/${repo}/pulls/${assertPositiveInteger(number, 'pull request number')}/files`, options);
    },

    getWorkflowRun(runId) {
      return request('GET', `/repos/${owner}/${repo}/actions/runs/${assertPositiveInteger(runId, 'run id')}`);
    },

    async listRunJobs(runId, options) {
      const opts = options || {};
      const route = `/repos/${owner}/${repo}/actions/runs/${assertPositiveInteger(runId, 'run id')}/jobs`;
      const perPage = Number.isInteger(opts.perPage) && opts.perPage > 0 ? Math.min(opts.perPage, 100) : 100;
      const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 300;
      const items = [];
      let page = 1;
      // The jobs endpoint returns { total_count, jobs: [...] }, not an array.
      while (items.length < max && page <= 10) {
        const payload = await request('GET', route, { query: { per_page: perPage, page } });
        const batch = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
        items.push(...batch);
        if (batch.length < perPage) break;
        page += 1;
      }
      return items.slice(0, max);
    },

    async searchIssues(query, options) {
      const opts = options || {};
      if (typeof query !== 'string' || query === '') throw new TypeError('search query must be a non-empty string');
      const perPage = Number.isInteger(opts.perPage) && opts.perPage > 0 ? Math.min(opts.perPage, 100) : 50;
      const payload = await request('GET', '/search/issues', {
        query: { q: query, per_page: perPage },
      });
      const items = payload && Array.isArray(payload.items) ? payload.items : [];
      return items.slice(0, Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 50);
    },
  };

  // `token` stays reachable for diagnostics/tests but is not enumerable, so
  // spreading or serialising the client cannot leak the credential. `request`
  // and `paginate` stay public on purpose: they are the single, narrow REST
  // surface every other module builds on.
  Object.defineProperty(client, 'token', {
    value: token,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return client;
}

module.exports = {
  DEFAULT_API_BASE,
  REPOSITORY_PATTERN,
  GitHubError,
  buildQuery,
  parseLinkNext,
  assertRepository,
  normalizeApiBase,
  createClient,
};
