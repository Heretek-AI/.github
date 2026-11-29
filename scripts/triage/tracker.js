'use strict';

// One rolling tracker issue per repository per workflow.
//
// Identity is the HTML marker in the issue body, never the title alone. A
// tracker is created only when no issue carries the marker; otherwise its body
// is replaced in place. There is no code path that closes a tracker.

const { buildTrackerBody, trackerMarker, assertWorkflow } = require('./markers');

const TRACKER_SEARCH_MAX = 20;
const TRACKER_SCAN_MAX = 100;
const TRACKER_TITLE_PREFIX = 'CI tracker: ';

function issueBody(issue) {
  return issue && typeof issue.body === 'string' ? issue.body : '';
}

function belongsToRepository(issue, repository) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.pull_request) return false;
  if (typeof issue.repository_url === 'string' && !issue.repository_url.endsWith(`/repos/${repository}`)) {
    return false;
  }
  return true;
}

async function findTrackerIssue(input) {
  const client = input.client;
  const workflow = assertWorkflow(input.workflow);
  const marker = trackerMarker(workflow);

  const matches = (issue) => belongsToRepository(issue, client.repository) && issueBody(issue).includes(marker);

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
    const open = await client.listIssues({ state: 'open', max: TRACKER_SCAN_MAX });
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

  const existing = await findTrackerIssue({ client, workflow });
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
