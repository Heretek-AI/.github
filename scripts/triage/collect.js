'use strict';

// Evidence collection. Read-only.
//
// Everything here is constructed field by field from API responses, so an
// unexpected key in a GitHub payload cannot silently widen the bundle. Output
// is bounded to MAX_BUNDLE_BYTES before it crosses the artifact boundary.

const { derivePrSignals } = require('./pr-checks');

const SCHEMA_VERSION = 1;
const MAX_BUNDLE_BYTES = 60 * 1024;
const MODES = Object.freeze(['issue', 'pr', 'ci', 'sweep']);
const DEFAULT_MAX_ITEMS = 25;
const MAX_SWEEP_ITEMS = 25;

// The issues endpoint returns pull requests and issues interleaved, oldest
// first, one page per 100 rows. Sweep evidence therefore walks the pages
// instead of asking for a raw prefix: with 75 old pull requests and 5 real
// issues, a 75-row prefix contains no issues at all. Pull requests are dropped
// BEFORE counting toward the item cap, and the walk is hard-bounded at ten
// pages (1000 raw rows) per sweep, so a repository whose backlog is entirely
// pull requests still costs a fixed, small number of requests.
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 10;
const SWEEP_MAX_FETCH = SWEEP_PAGE_SIZE * SWEEP_MAX_PAGES;

const LIMITS = Object.freeze({
  body: 4000,
  comment: 1000,
  comments: 20,
  files: 100,
  jobs: 50,
  steps: 20,
  items: 25,
  reasons: 10,
});

function assertPositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function assertRunId(runId) {
  return assertPositiveInteger(runId, 'run_id');
}

function clampMaxItems(value, fallback) {
  const base = Number.isInteger(value) && value >= 0 ? value : fallback;
  return Math.max(0, Math.min(base, MAX_SWEEP_ITEMS));
}

function truncate(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const label of labels) {
    const name = typeof label === 'string' ? label : (label && typeof label.name === 'string' ? label.name : null);
    if (name !== null && !names.includes(name)) names.push(name);
  }
  return names;
}

function isoString(value) {
  if (typeof value === 'string') {
    const time = new Date(value).getTime();
    if (Number.isFinite(time)) return new Date(time).toISOString();
    return '';
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  return '';
}

function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function trimLargestArray(bundle) {
  for (const key of ['comments', 'files', 'jobs', 'items', 'issues', 'steps']) {
    const value = bundle[key];
    if (Array.isArray(value) && value.length > 1) {
      bundle[key] = value.slice(0, Math.max(1, Math.floor(value.length / 2)));
      return true;
    }
  }
  return false;
}

function truncateLongestString(node, minLength) {
  let best = null;
  const visit = (value, parent, key) => {
    if (typeof value === 'string') {
      if (value.length > (best ? best.value.length : 0)) best = { parent, key, value };
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) visit(value[index], value, index);
      return;
    }
    if (value && typeof value === 'object') {
      for (const entryKey of Object.keys(value)) visit(value[entryKey], value, entryKey);
    }
  };
  visit(node, null, null);
  if (!best || best.value.length <= minLength) return false;
  const nextLength = Math.max(minLength, Math.floor(best.value.length / 2));
  best.parent[best.key] = `${best.value.slice(0, nextLength)}…`;
  return true;
}

// Deterministically shrink the bundle until it fits the artifact budget.
function enforceBundleLimit(bundle, maxBytes) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_BUNDLE_BYTES;
  if (byteLength(bundle) <= limit) return bundle;
  bundle.truncated = true;
  let iterations = 0;
  while (byteLength(bundle) > limit && iterations < 500) {
    iterations += 1;
    if (!trimLargestArray(bundle)) {
      if (!truncateLongestString(bundle, 64)) break;
    }
  }
  if (byteLength(bundle) > limit) {
    const fallback = {
      schemaVersion: SCHEMA_VERSION,
      mode: bundle.mode,
      repository: bundle.repository,
      generatedAt: bundle.generatedAt,
      truncated: true,
      limitExceeded: true,
    };
    // Even the emergency byte-budget fallback remains a sweep evidence result,
    // so preserve whether the raw-row page scan itself reached its cap.
    if (bundle.mode === 'sweep') fallback.scanCapped = bundle.scanCapped === true;
    return fallback;
  }
  return bundle;
}

function pickRun(run) {
  return {
    id: run.id,
    name: truncate(run.name, 200),
    displayTitle: truncate(typeof run.display_title === 'string' ? run.display_title : '', 300),
    path: truncate(run.path, 300),
    event: truncate(run.event, 80),
    status: truncate(run.status, 40),
    conclusion: truncate(run.conclusion === null || run.conclusion === undefined ? '' : run.conclusion, 40),
    headBranch: truncate(run.head_branch, 200),
    headSha: truncate(run.head_sha, 64),
    runAttempt: Number.isInteger(run.run_attempt) ? run.run_attempt : null,
    createdAt: isoString(run.created_at),
    updatedAt: isoString(run.updated_at),
    htmlUrl: truncate(run.html_url, 500),
  };
}

function pickJob(job) {
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const failedSteps = steps
    .filter((step) => step && step.conclusion !== 'success' && step.conclusion !== 'skipped')
    .slice(0, LIMITS.steps)
    .map((step) => ({
      name: truncate(step.name, 200),
      status: truncate(step.status, 40),
      conclusion: truncate(step.conclusion === null || step.conclusion === undefined ? '' : step.conclusion, 40),
    }));
  return {
    id: job.id,
    name: truncate(job.name, 200),
    status: truncate(job.status, 40),
    conclusion: truncate(job.conclusion === null || job.conclusion === undefined ? '' : job.conclusion, 40),
    startedAt: isoString(job.started_at),
    completedAt: isoString(job.completed_at),
    failedSteps,
  };
}

async function collectIssue(client, number, now) {
  const issueNumber = assertPositiveInteger(number, 'issue number');
  const issue = await client.getIssue(issueNumber);
  if (!issue || typeof issue !== 'object' || Array.isArray(issue)) {
    throw new Error(`issue #${issueNumber} returned an invalid payload`);
  }
  // The comments endpoint is oldest-first and has no reverse ordering. Fetching
  // a small prefix and then slicing its tail yields the middle of the thread,
  // not the newest comments: a 200-comment issue would keep comments 21..40.
  // Use the issue's own comment count to start at the page that still contains
  // the newest `windowSize` comments, then read FORWARD until the last page.
  // Starting at the last page alone is not enough: a 201-comment issue puts a
  // single comment on page 3, so the retained window would collapse to one.
  const declaredCount = Number.isInteger(issue.comments) && issue.comments >= 0
    ? issue.comments
    : null;
  const perPage = 100;
  const windowSize = LIMITS.comments;
  let list = [];
  if (declaredCount !== 0) {
    let startPage = 1;
    let maxPages = 1;
    if (declaredCount !== null) {
      const lastPage = Math.max(1, Math.ceil(declaredCount / perPage));
      // floor((count - windowSize) / perPage) + 1 is the earliest page that can
      // still hold `windowSize` comments; never past the last page or below 1.
      startPage = Math.max(1, Math.min(Math.floor((declaredCount - windowSize) / perPage) + 1, lastPage));
      // windowSize (20) is far smaller than perPage (100), so the forward scan
      // needs at most two pages. The bound keeps the fetch cost flat.
      maxPages = lastPage - startPage + 1;
    }
    const comments = await client.listComments(issueNumber, {
      max: perPage * 2,
      perPage,
      page: startPage,
      maxPages,
    });
    list = Array.isArray(comments) ? comments : [];
  }
  const kept = list.slice(-windowSize);
  // Report the true totals. When the payload omits the count (older fixtures,
  // not the real API) fall back to what was actually fetched and say so by
  // construction rather than claiming the whole thread was read.
  const commentCount = declaredCount === null ? list.length : declaredCount;
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'issue',
    repository: client.repository,
    generatedAt: isoString(now),
    issue: {
      number: issue.number,
      title: truncate(issue.title, 300),
      state: truncate(issue.state, 40),
      author: truncate(issue.user && issue.user.login, 100),
      createdAt: isoString(issue.created_at),
      updatedAt: isoString(issue.updated_at),
      labels: normalizeLabels(issue.labels),
      body: truncate(issue.body, LIMITS.body),
    },
    comments: kept.map((comment) => ({
      id: comment.id,
      author: truncate(comment.user && comment.user.login, 100),
      createdAt: isoString(comment.created_at),
      body: truncate(comment.body, LIMITS.comment),
    })),
    commentsTruncated: kept.length < commentCount,
    commentCount,
    omittedComments: Math.max(0, commentCount - kept.length),
  };
}

async function collectPull(client, number, now) {
  const pullNumber = assertPositiveInteger(number, 'pull request number');
  const pull = await client.getPull(pullNumber);
  if (!pull || typeof pull !== 'object' || Array.isArray(pull)) {
    throw new Error(`pull request #${pullNumber} returned an invalid payload`);
  }
  const allFiles = await client.listPullFiles(pullNumber, { max: LIMITS.files, perPage: 100 });
  const files = (Array.isArray(allFiles) ? allFiles : []).slice(0, LIMITS.files).map((file) => ({
    filename: truncate(file.filename, 500),
    status: truncate(file.status, 40),
    additions: Number.isFinite(file.additions) ? Math.max(0, Math.trunc(file.additions)) : 0,
    deletions: Number.isFinite(file.deletions) ? Math.max(0, Math.trunc(file.deletions)) : 0,
  }));
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'pr',
    repository: client.repository,
    generatedAt: isoString(now),
    pull: {
      number: pull.number,
      title: truncate(pull.title, 300),
      state: truncate(pull.state, 40),
      draft: pull.draft === true,
      author: truncate(pull.user && pull.user.login, 100),
      baseRef: truncate(pull.base && pull.base.ref, 200),
      headRef: truncate(pull.head && pull.head.ref, 200),
      additions: Number.isFinite(pull.additions) ? Math.max(0, Math.trunc(pull.additions)) : 0,
      deletions: Number.isFinite(pull.deletions) ? Math.max(0, Math.trunc(pull.deletions)) : 0,
      changedFiles: Number.isFinite(pull.changed_files) ? Math.max(0, Math.trunc(pull.changed_files)) : files.length,
      body: truncate(pull.body, LIMITS.body),
    },
    files,
    signals: derivePrSignals({ files }),
  };
}

function repositoryNames(run) {
  const names = [];
  for (const container of [run.repository, run.head_repository]) {
    if (container && typeof container.full_name === 'string' && container.full_name !== '') {
      names.push(container.full_name);
    }
  }
  return names;
}

async function collectCi(client, runId, now) {
  const id = assertRunId(runId);
  const run = await client.getWorkflowRun(id);
  if (!run || typeof run !== 'object' || Array.isArray(run)) {
    throw new Error(`workflow run ${id} returned an invalid payload`);
  }
  // A run is only ever addressed through the configured repository path. If the
  // API still reports another repository, refuse rather than mix evidence.
  for (const fullName of repositoryNames(run)) {
    if (fullName !== client.repository) {
      throw new Error(`run ${id} belongs to ${fullName}, not ${client.repository}`);
    }
  }
  const jobs = await client.listRunJobs(id, { max: LIMITS.jobs, perPage: 100 });
  const jobList = (Array.isArray(jobs) ? jobs : []).slice(0, LIMITS.jobs).map(pickJob);
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'ci',
    repository: client.repository,
    generatedAt: isoString(now),
    run: pickRun(run),
    jobs: jobList,
    failedJobs: jobList
      .filter((job) => job.conclusion !== '' && job.conclusion !== 'success' && job.conclusion !== 'skipped')
      .map((job) => ({
        name: job.name,
        conclusion: job.conclusion,
        failedSteps: job.failedSteps,
      })),
    jobCount: jobList.length,
  };
}

async function collectSweep(client, maxItems, now) {
  const limit = clampMaxItems(maxItems, DEFAULT_MAX_ITEMS);
  // A zero-item sweep is a no-op. Returning before the two list calls keeps
  // maxItems=0 from still costing a bounded (but non-zero) fetch.
  if (limit === 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      mode: 'sweep',
      repository: client.repository,
      generatedAt: isoString(now),
      maxItems: 0,
      items: [],
      scanCapped: false,
    };
  }
  // The issues endpoint also returns pull requests. Filter them out page by
  // page and keep walking until `limit` real issues are collected or the page
  // budget is exhausted; a fixed raw prefix can be entirely pull requests and
  // report an empty backlog.
  const collected = [];
  const seen = new Set();
  let scanCapped = false;
  for (let page = 1; page <= SWEEP_MAX_PAGES; page += 1) {
    if (collected.length >= limit) break;
    const batch = await client.listIssues({
      state: 'open',
      sort: 'created',
      direction: 'asc',
      max: SWEEP_PAGE_SIZE,
      perPage: SWEEP_PAGE_SIZE,
      // One request per turn: the caller owns the page walk and its bound.
      maxPages: 1,
      page,
    });
    const rows = Array.isArray(batch) ? batch : [];
    for (const issue of rows) {
      if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
      if (seen.has(issue.number)) continue;
      seen.add(issue.number);
      collected.push(issue);
    }
    // A short page is the end of the backlog; further pages would be empty.
    if (rows.length < SWEEP_PAGE_SIZE) break;
    // Only a full final page at the hard page budget can hide more raw rows.
    // Reaching the real-issue item limit is normal completion, not a capped scan.
    if (page === SWEEP_MAX_PAGES && collected.length < limit) scanCapped = true;
  }
  const items = collected
    .sort((left, right) => {
      const leftTime = new Date(left.created_at).getTime();
      const rightTime = new Date(right.created_at).getTime();
      const safeLeft = Number.isFinite(leftTime) ? leftTime : Number.MAX_SAFE_INTEGER;
      const safeRight = Number.isFinite(rightTime) ? rightTime : Number.MAX_SAFE_INTEGER;
      if (safeLeft !== safeRight) return safeLeft - safeRight;
      return (left.number || 0) - (right.number || 0);
    })
    .slice(0, limit)
    .map((issue) => ({
      number: issue.number,
      title: truncate(issue.title, 300),
      state: truncate(issue.state, 40),
      author: truncate(issue.user && issue.user.login, 100),
      createdAt: isoString(issue.created_at),
      updatedAt: isoString(issue.updated_at),
      labels: normalizeLabels(issue.labels),
    }));
  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'sweep',
    repository: client.repository,
    generatedAt: isoString(now),
    maxItems: limit,
    items,
    scanCapped,
  };
}

async function collectEvidence(input) {
  const options = input || {};
  const mode = options.mode;
  if (!MODES.includes(mode)) {
    throw new TypeError(`mode must be one of: ${MODES.join(', ')}`);
  }
  const client = options.client;
  if (!client || typeof client.repository !== 'string') {
    throw new TypeError('client with a repository is required');
  }
  if (!client.repository.includes('/')) {
    throw new TypeError('client.repository must be "owner/name"');
  }
  const now = options.now === undefined ? new Date() : options.now;

  let bundle;
  const subjectNumber = options.number === undefined ? options.runId : options.number;
  if (mode === 'issue') {
    bundle = await collectIssue(client, subjectNumber, now);
  } else if (mode === 'pr') {
    bundle = await collectPull(client, subjectNumber, now);
  } else if (mode === 'ci') {
    bundle = await collectCi(client, options.runId, now);
  } else {
    bundle = await collectSweep(client, options.maxItems, now);
  }
  return enforceBundleLimit(bundle, options.maxBytes);
}

module.exports = {
  SCHEMA_VERSION,
  MAX_BUNDLE_BYTES,
  MODES,
  DEFAULT_MAX_ITEMS,
  MAX_SWEEP_ITEMS,
  SWEEP_PAGE_SIZE,
  SWEEP_MAX_PAGES,
  SWEEP_MAX_FETCH,
  LIMITS,
  assertRunId,
  clampMaxItems,
  byteLength,
  enforceBundleLimit,
  collectEvidence,
  collect: collectEvidence,
};
