'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
      baseDir: os.tmpdir(),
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

test('validate exits 1 on an unreadable or unparseable file', async (t) => {
  const dir = await makeTempDir(t);
  const captured = io(undefined, { baseDir: dir });
  assert.equal(await main(['validate', '--in', 'missing.json'], captured.options), 1);
  assert.match(captured.err.join(''), /cannot read/);
  await fs.writeFile(path.join(dir, 'bad.json'), '{not json', 'utf8');
  assert.equal(await main(['validate', '--in', 'bad.json'], captured.options), 1);
  assert.match(captured.err.join(''), /cannot parse/);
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
  const code = await main(['apply', '--in', input, '--kind', 'issue', '--subject', '5', '--dry-run'], captured.options);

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

test('collect --mode issue without --run-id is a usage error (exit 2)', async (t) => {
  const dir = await makeTempDir(t);
  const fetchImpl = createFakeFetch(() => {
    throw new Error('network must not be used for a usage error');
  });
  const captured = io(fetchImpl, { baseDir: dir });
  const code = await main(['collect', '--mode', 'issue', '--out', dir], captured.options);

  assert.equal(code, 2);
  assert.match(captured.err.join(''), /--run-id is required for --mode issue/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('apply refuses a verdict for a different subject before any request', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'injected.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload({
    subject: { kind: 'issue', number: 42, runId: null, workflow: null },
  })), 'utf8');

  const fetchImpl = createFakeFetch(() => {
    throw new Error('a rejected verdict must not reach the network');
  });
  const captured = io(fetchImpl, { baseDir: dir });
  const code = await main(['apply', '--in', input, '--kind', 'issue', '--subject', '1', '--dry-run'], captured.options);

  assert.equal(code, 1);
  const result = JSON.parse(captured.out.join(''));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.number'));
  assert.equal(fetchImpl.calls.length, 0);
});

test('apply requires --kind and rejects an unknown kind', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'verdict.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload()), 'utf8');
  const fetchImpl = createFakeFetch(() => {
    throw new Error('a usage error must not reach the network');
  });
  const captured = io(fetchImpl, { baseDir: dir });

  assert.equal(await main(['apply', '--in', input, '--subject', '5'], captured.options), 2);
  assert.match(captured.err.join(''), /--kind is required/);

  assert.equal(
    await main(['apply', '--in', input, '--kind', 'workflow', '--subject', '5'], captured.options),
    2,
  );
  assert.match(captured.err.join(''), /--kind must be one of: issue, pr, ci/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('apply rejects an empty or whitespace --bot-login as a usage error', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'verdict.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload()), 'utf8');
  const fetchImpl = createFakeFetch(() => {
    throw new Error('a usage error must not reach the network');
  });
  const captured = io(fetchImpl, { baseDir: dir });

  assert.equal(
    await main(['apply', '--in', input, '--kind', 'issue', '--subject', '5', '--bot-login', ''], captured.options),
    2,
  );
  assert.match(captured.err.join(''), /--bot-login must not be empty/);

  assert.equal(
    await main(['apply', '--in', input, '--kind', 'issue', '--subject', '5', '--bot-login', '   '], captured.options),
    2,
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test('an issue-triggered verdict cannot reroute into the CI writer via --kind', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'injected.json');
  await fs.writeFile(input, JSON.stringify(verdictPayload({
    subject: { kind: 'ci', number: null, runId: 42, workflow: 'injected-token' },
    state: null,
  })), 'utf8');

  const fetchImpl = createFakeFetch(() => {
    throw new Error('a rejected verdict must not reach the network');
  });
  const captured = io(fetchImpl, { baseDir: dir });
  const code = await main(['apply', '--in', input, '--kind', 'issue', '--subject', '42', '--dry-run'], captured.options);

  assert.equal(code, 1);
  const result = JSON.parse(captured.out.join(''));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.path === 'subject.kind'));
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(captured.out.join('').includes('createIssue'), false);
});

test('--in larger than 1 MiB exits non-zero with a clear message', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'huge.json');
  await fs.writeFile(file, Buffer.alloc(1024 * 1024 + 1, 0x20));

  const captured = io(undefined, { baseDir: dir });
  const code = await main(['validate', '--in', 'huge.json'], captured.options);

  assert.equal(code, 1);
  assert.match(captured.err.join(''), /larger than 1048576 bytes/);
});

test('--in rejects a directory or FIFO as a usage error without opening it', { timeout: 5000 }, async (t) => {
  const base = await makeTempDir(t);
  const captured = io(undefined, { baseDir: base });

  await fs.mkdir(path.join(base, 'subdir'));
  assert.equal(await main(['validate', '--in', 'subdir'], captured.options), 2);
  assert.match(captured.err.join(''), /--in must be a regular file/);

  // A FIFO would block open() forever if it were not rejected by lstat first.
  const fifo = path.join(base, 'pipe.json');
  let hasFifo = false;
  try {
    execFileSync('mkfifo', [fifo]);
    hasFifo = true;
  } catch (error) {
    // Non-POSIX host: the lstat regular-file guard still covers the path.
  }
  if (hasFifo) {
    assert.equal(await main(['validate', '--in', 'pipe.json'], captured.options), 2);
    assert.match(captured.err.join(''), /--in must be a regular file/);
  }
});

test('--in and --out stay inside the base directory and refuse symlinks', async (t) => {
  const base = await makeTempDir(t);
  const outside = await makeTempDir(t);
  await fs.writeFile(path.join(base, 'ok.json'), JSON.stringify(verdictPayload()), 'utf8');
  await fs.writeFile(path.join(outside, 'secret.json'), JSON.stringify(verdictPayload()), 'utf8');

  const captured = io(undefined, { baseDir: base });

  // Absolute path outside the base.
  assert.equal(await main(['validate', '--in', path.join(outside, 'secret.json')], captured.options), 2);
  // `..` traversal outside the base.
  assert.equal(
    await main(['validate', '--in', `../${path.basename(outside)}/secret.json`], captured.options),
    2,
  );

  // A symlink inside the base that points outside it.
  await fs.symlink(path.join(outside, 'secret.json'), path.join(base, 'link.json'));
  assert.equal(await main(['validate', '--in', 'link.json'], captured.options), 2);

  // A symlinked output directory.
  await fs.symlink(outside, path.join(base, 'linkdir'));
  assert.equal(await main(['validate', '--in', 'ok.json', '--out', 'linkdir/out.json'], captured.options), 2);

  // The contained happy path still works.
  assert.equal(await main(['validate', '--in', 'ok.json', '--out', 'out.json'], captured.options), 0);
  const written = JSON.parse(await fs.readFile(path.join(base, 'out.json'), 'utf8'));
  assert.equal(written.schemaVersion, 1);
  assert.match(captured.err.join(''), /must stay inside|must not traverse a symlink/);
});
