'use strict';

// One rolling tracker issue per repository per workflow.
//
// Identity is the HTML marker in the issue body, never the title alone. A
// tracker is created only when no issue carries the marker; otherwise its body
// is replaced in place. There is no code path that closes a tracker.

const { buildTrackerBody, trackerMarker, assertWorkflow, isBotAuthor } = require('./markers');

const TRACKER_SEARCH_MAX = 20;
// The scan is newest-first, so a recently created/updated tracker is within the
// first page. The hard cap only bounds how far back a stale tracker is found;
// it never causes a duplicate of a recent tracker.
const TRACKER_SCAN_MAX = 500;
const TRACKER_TITLE_PREFIX = 'CI tracker: ';

function issueBody(issue) {
  return issue && typeof issue.body === 'string' ? issue.body : '';
}

function belongsToRepository(issue, repository) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.pull_request) return false;
  // Search results always carry repository_url; a candidate without one cannot
  // be proven to belong to this repository, so it must not be adopted (a
  // tracker-shaped issue from another repository must never be updated).
  if (typeof issue.repository_url !== 'string') return false;
  if (!issue.repository_url.endsWith(`/repos/${repository}`)) {
    return false;
  }
  return true;
}

async function findTrackerIssue(input) {
  const client = input.client;
  const workflow = assertWorkflow(input.workflow);
  const botLogin = input.botLogin;
  const marker = trackerMarker(workflow);

  const matches = (issue) => belongsToRepository(issue, client.repository)
    && isBotAuthor(issue.user, botLogin)
    && issueBody(issue).includes(marker);

  if (typeof client.searchIssues === 'function') {
    const query = `repo:${client.repository} "${marker}" in:body`;
    try {
      const results = await client.searchIssues(query, { max: TRACKER_SEARCH_MAX });
      const items = Array.isArray(results) ? results : (results && Array.isArray(results.items) ? results.items : []);
      const hit = items.find(matches);
      if (hit) return hit;
    } catch (error) {
      // Search indexing is best-effort; fall back to scanning open issues. If
      // there is no list surface either, surface the original failure.
      if (typeof client.listIssues !== 'function') throw error;
    }
  }

  if (typeof client.listIssues === 'function') {
    // Newest-first: the tracker was updated by the previous run, so it is at
    // the front regardless of how many older issues exist. Sorting oldest-first
    // here would hide a recent tracker behind the first page and create a new
    // one on every run.
    const open = await client.listIssues({
      state: 'open',
      sort: 'updated',
      direction: 'desc',
      max: TRACKER_SCAN_MAX,
    });
    const items = Array.isArray(open) ? open : [];
    return items.find(matches) || null;
  }

  return null;
}

async function upsertTracker(input) {
  const options = input || {};
  const client = options.client;
  if (!client || typeof client.repository !== 'string') {
    throw new TypeError('client with a repository is required');
  }
  const workflow = assertWorkflow(options.workflow);
  const dryRun = options.dryRun === true;
  const updatedAt = options.updatedAt === undefined ? new Date() : options.updatedAt;
  const body = buildTrackerBody({
    workflow,
    runId: options.runId,
    summary: options.summary,
    reasons: options.reasons,
    suspectedInjection: options.suspectedInjection === true,
    updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : updatedAt,
  });

  const existing = await findTrackerIssue({ client, workflow, botLogin: options.botLogin });
  if (existing) {
    if (issueBody(existing) === body) {
      return { action: 'unchanged', number: existing.number, workflow };
    }
    if (dryRun) {
      return { action: 'would-update', number: existing.number, workflow };
    }
    await client.updateIssueBody(existing.number, body);
    return { action: 'updated', number: existing.number, workflow };
  }

  if (dryRun) {
    return { action: 'would-create', number: null, workflow };
  }
  const created = await client.createIssue({
    title: `${TRACKER_TITLE_PREFIX}${workflow}`,
    body,
  });
  return { action: 'created', number: created && created.number, workflow };
}

module.exports = {
  TRACKER_SEARCH_MAX,
  TRACKER_SCAN_MAX,
  TRACKER_TITLE_PREFIX,
  findTrackerIssue,
  upsertTracker,
};
