'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, main, UsageError } = require('../cli');
const { createFakeFetch } = require('./helpers/fake-fetch');

const NOW = new Date('2026-11-28T12:00:00.000Z');
const ENV = { GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'own/repo' };

function io(fetchImpl, overrides) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    options: {
      env: ENV,
      fetchImpl,
      now: NOW,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      ...(overrides || {}),
    },
  };
}

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-cli-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function verdictPayload(overrides) {
  return {
    schemaVersion: 1,
    subject: { kind: 'issue', number: 5, runId: null, workflow: null },
    classification: 'bug',
    priority: 'p2',
    areas: ['area/docs'],
    state: 'needs triage',
    summary: 'A summary.',
    reasons: ['A reason.'],
    confidence: 0.5,
    suspectedInjection: false,
    ...(overrides || {}),
  };
}

test('parseArgs supports both --flag value and --flag=value', () => {
  assert.deepEqual(parseArgs(['collect', '--mode', 'ci', '--out', 'dist', '--run-id=42']), {
    command: 'collect',
    flags: { mode: 'ci', out: 'dist', 'run-id': '42' },
  });
  assert.deepEqual(parseArgs(['apply', '--in', 'v.json', '--dry-run']), {
    command: 'apply',
    flags: { in: 'v.json', 'dry-run': true },
  });
});

test('parseArgs rejects unknown commands, flags, duplicates and missing values', () => {
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(['nope']), /unknown command/);
  assert.throws(() => parseArgs(['apply', '--in', 'a', '--bogus']), /unknown flag/);
  assert.throws(() => parseArgs(['apply', '--in', 'a', '--in', 'b']), /duplicate flag/);
  assert.throws(() => parseArgs(['apply', '--in']), /requires a value/);
  assert.throws(() => parseArgs(['apply', 'positional']), /unexpected argument/);
});

test('main returns 2 and prints usage when there is no command', async () => {
  const captured = io(undefined);
  const code = await main([], captured.options);
  assert.equal(code, 2);
  assert.match(captured.err.join(''), /Usage:/);
});

test('validate writes a normalised verdict and exits 0', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'verdict.json');
  const output = path.join(dir, 'validated.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload({ areas: ['area/docs', 'area/ci'] })), 'utf8');

  const captured = io(undefined);
  const code = await main(['validate', '--in', input, '--out', output], captured.options);

  assert.equal(code, 0);
  const written = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.deepEqual(written.areas, ['area/ci', 'area/docs']);
});

test('validate exits 1 on an invalid verdict', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'bad.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload({ confidence: 2 })), 'utf8');

  const captured = io(undefined);
  const code = await main(['validate', '--in', input], captured.options);

  assert.equal(code, 1);
  assert.match(captured.err.join(''), /confidence/);
});

test('validate exits 1 on an unreadable or unparseable file', async () => {
  const captured = io(undefined);
  assert.equal(await main(['validate', '--in', '/nonexistent/verdict.json'], captured.options), 1);
  assert.equal(await main(['validate', '--in', '/nonexistent/verdict.json'], captured.options), 1);
});

test('collect writes a bounded evidence.json for the given run', async (t) => {
  const dir = await makeTempDir(t);
  const run = {
    id: 42,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    event: 'push',
    status: 'completed',
    conclusion: 'failure',
    head_branch: 'main',
    head_sha: 'abc',
    created_at: '2026-11-28T10:00:00Z',
    updated_at: '2026-11-28T10:05:00Z',
    repository: { full_name: 'own/repo' },
  };
  const fetchImpl = createFakeFetch((call) => {
    if (call.path === '/repos/own/repo/actions/runs/42') return run;
    if (call.path === '/repos/own/repo/actions/runs/42/jobs') {
      return { total_count: 1, jobs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure', steps: [] }] };
    }
    return { status: 404, body: { message: 'not found' } };
  });

  const captured = io(fetchImpl);
  const code = await main(['collect', '--mode', 'ci', '--out', dir, '--run-id', '42'], captured.options);

  assert.equal(code, 0);
  const evidence = JSON.parse(await fs.readFile(path.join(dir, 'evidence.json'), 'utf8'));
  assert.equal(evidence.mode, 'ci');
  assert.equal(evidence.run.id, 42);
  assert.equal(evidence.jobs.length, 1);
  assert.deepEqual(
    fetchImpl.calls.filter((call) => call.path.includes('/actions/runs')).map((call) => call.path),
    ['/repos/own/repo/actions/runs/42', '/repos/own/repo/actions/runs/42/jobs'],
  );
});

test('apply --dry-run makes no write requests', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'validated.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload()), 'utf8');

  const fetchImpl = createFakeFetch((call) => {
    if (call.path === '/repos/own/repo/issues/5') {
      return { number: 5, state: 'open', body: '', labels: [{ name: 'needs triage' }] };
    }
    if (call.path === '/repos/own/repo/issues/5/comments') return [];
    return { status: 404, body: { message: 'not found' } };
  });

  const captured = io(fetchImpl);
  const code = await main(['apply', '--in', input, '--dry-run'], captured.options);

  assert.equal(code, 0);
  const methods = fetchImpl.calls.map((call) => call.method);
  assert.deepEqual(methods, ['GET', 'GET']);
  const result = JSON.parse(captured.out.join(''));
  assert.equal(result.ok, true);
  assert.equal(result.commentAction, 'would-create');
  assert.ok(result.plannedLabelsAdded.includes('bug'));
});

test('network commands require GITHUB_TOKEN and GITHUB_REPOSITORY', async () => {
  const captured = io(undefined, { env: {} });
  const code = await main(['sweep', '--max-items', '5'], captured.options);
  assert.equal(code, 2);
  assert.match(captured.err.join(''), /GITHUB_TOKEN is required/);
});

test('collect rejects a non-numeric run id with exit code 2', async () => {
  const captured = io(createFakeFetch(() => ({ status: 500, body: {} })));
  const code = await main(['collect', '--mode', 'ci', '--out', '/tmp/x', '--run-id', '12abc'], captured.options);
  assert.equal(code, 2);
  assert.match(captured.err.join(''), /--run-id must be a positive integer/);
});
