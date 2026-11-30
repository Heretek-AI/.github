#!/usr/bin/env node
'use strict';

// Command line entry point: node scripts/triage/cli.js <command> [flags]
//
// Exit codes:
//   0  command succeeded
//   1  invalid input, invalid verdict, or a GitHub API failure
//   2  usage or configuration error (bad flags, missing GITHUB_TOKEN/REPOSITORY)

const fs = require('node:fs/promises');
const { constants: FS_CONSTANTS } = require('node:fs');
const path = require('node:path');

const { createClient } = require('./github');
const { collectEvidence } = require('./collect');
const { SUBJECT_KINDS, validateVerdict } = require('./verdict');
const { applyVerdict } = require('./apply');
const { mapPathsToAreas, derivePrSignals } = require('./pr-checks');
const { runSweep } = require('./sweep');

const COMMANDS = Object.freeze(['collect', 'validate', 'apply', 'prlabels', 'sweep']);

const COMMAND_FLAGS = Object.freeze({
  collect: ['mode', 'out', 'run-id', 'max-items'],
  validate: ['in', 'out'],
  apply: ['in', 'subject', 'kind', 'bot-login', 'dry-run'],
  prlabels: ['pr', 'base', 'dry-run'],
  sweep: ['max-items', 'dry-run'],
});

const BOOLEAN_FLAGS = Object.freeze(['dry-run']);

const USAGE = [
  'Usage:',
  '  node scripts/triage/cli.js collect --mode <issue|pr|ci|sweep> --out <dir> [--run-id N] [--max-items N]',
  '  node scripts/triage/cli.js validate --in <verdict.json> [--out <validated.json>]',
  '  node scripts/triage/cli.js apply --in <validated.json> --kind <issue|pr|ci> --subject <N> [--bot-login <login>] [--dry-run]',
  '  node scripts/triage/cli.js prlabels --pr <N> --base <ref> [--dry-run]',
  '  node scripts/triage/cli.js sweep --max-items <N> [--dry-run]',
].join('\n');

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new UsageError('a command is required');
  }
  const command = argv[0];
  if (!COMMANDS.includes(command)) {
    throw new UsageError(`unknown command: ${command}`);
  }
  const allowed = COMMAND_FLAGS[command];
  // `flags` is a plain object keyed by CLI flag names. Prototype pollution is
  // prevented by the allowlist below: only strings in COMMAND_FLAGS[command]
  // (a fixed list with no __proto__/constructor/prototype entries) can reach
  // the assignments. The explicit guard is defense in depth so a future
  // allowlist edit cannot reintroduce the sink.
  const flags = {};
  const rest = argv.slice(1);
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--') {
      throw new UsageError(`unexpected argument: ${token}`);
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
      throw new UsageError(`unknown flag for ${command}: --${name}`);
    }
    if (!allowed.includes(name)) {
      throw new UsageError(`unknown flag for ${command}: --${name}`);
    }
    if (Object.prototype.hasOwnProperty.call(flags, name)) {
      throw new UsageError(`duplicate flag: --${name}`);
    }
    if (BOOLEAN_FLAGS.includes(name)) {
      if (equals === -1) {
        flags[name] = true;
      } else {
        const raw = token.slice(equals + 1);
        if (raw !== 'true' && raw !== 'false') {
          throw new UsageError(`--${name} accepts only true or false`);
        }
        flags[name] = raw === 'true';
      }
      continue;
    }
    if (equals !== -1) {
      const value = token.slice(equals + 1);
      if (value === '') throw new UsageError(`--${name} requires a value`);
      flags[name] = value;
      continue;
    }
    const next = rest[index + 1];
    if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
      throw new UsageError(`--${name} requires a value`);
    }
    flags[name] = next;
    index += 1;
  }
  return { command, flags };
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === true || value === '') {
    throw new UsageError(`--${name} is required`);
  }
  return value;
}

function parsePositiveInteger(raw, name) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
    throw new UsageError(`--${name} must be a positive integer`);
  }
  return Number(raw);
}

function defaultIo(overrides) {
  const opts = overrides || {};
  return {
    env: opts.env || process.env,
    fetchImpl: opts.fetchImpl,
    stdout: opts.stdout || ((text) => process.stdout.write(text)),
    stderr: opts.stderr || ((text) => process.stderr.write(text)),
    now: opts.now || new Date(),
    baseDir: opts.baseDir,
  };
}

function requireGitHubContext(io) {
  const token = io.env.GITHUB_TOKEN;
  const repository = io.env.GITHUB_REPOSITORY;
  if (typeof token !== 'string' || token === '') {
    throw new UsageError('GITHUB_TOKEN is required for this command');
  }
  if (typeof repository !== 'string' || repository === '') {
    throw new UsageError('GITHUB_REPOSITORY is required for this command');
  }
  return {
    token,
    repository,
    apiBase: typeof io.env.GITHUB_API_URL === 'string' && io.env.GITHUB_API_URL !== '' ? io.env.GITHUB_API_URL : undefined,
  };
}

function makeClient(io) {
  const context = requireGitHubContext(io);
  return createClient({
    token: context.token,
    repository: context.repository,
    apiBase: context.apiBase,
    fetchImpl: io.fetchImpl,
  });
}

function printJson(io, value) {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function baseDirectory(io) {
  if (typeof io.baseDir === 'string' && io.baseDir !== '') return path.resolve(io.baseDir);
  if (typeof io.env.TRIAGE_BASE_DIR === 'string' && io.env.TRIAGE_BASE_DIR !== '') {
    return path.resolve(io.env.TRIAGE_BASE_DIR);
  }
  return path.resolve(process.cwd());
}

// Resolve a --in/--out path against the fixed base directory and refuse both
// escapes and symlinks. `path.resolve` alone is not enough: an absolute path,
// `..`, or a symlinked parent can all point outside the base while the string
// still looks harmless.
async function resolveContainedPath(io, inputPath, purpose) {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw new UsageError(`--${purpose} requires a path`);
  }
  const base = baseDirectory(io);
  const resolved = path.resolve(base, inputPath);
  const relative = path.relative(base, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UsageError(`--${purpose} must stay inside ${base}`);
  }
  let current = base;
  let finalStat = null;
  for (const part of relative.split(path.sep).filter((entry) => entry !== '')) {
    current = path.join(current, part);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      // A missing final component is fine: --in reports "cannot read" (exit 1)
      // and --out creates it. A missing parent is also left to the later open.
      if (error && error.code === 'ENOENT') return resolved;
      throw new UsageError(`--${purpose} path is invalid: ${path.relative(base, current)}`);
    }
    if (stat.isSymbolicLink()) {
      throw new UsageError(`--${purpose} must not traverse a symlink: ${path.relative(base, current)}`);
    }
    finalStat = stat;
  }
  // An existing --in/--out target must be a regular file. A directory is a
  // usage error (not an unreadable input), and a FIFO would block the open
  // forever, so both are refused here before any open() call.
  if (finalStat !== null && !finalStat.isFile()) {
    throw new UsageError(`--${purpose} must be a regular file: ${path.relative(base, resolved)}`);
  }
  return resolved;
}

// `--in` is untrusted workflow output. Cap the read so a huge (or deliberately
// inflated) file cannot exhaust memory, and open with O_NOFOLLOW so the final
// path component cannot be swapped for a symlink between the containment lstat
// and the open. A bounded read later rejects a file that grows past the cap.
const MAX_INPUT_BYTES = 1024 * 1024;
const NOFOLLOW = FS_CONSTANTS.O_NOFOLLOW || 0;
// O_NONBLOCK closes the last FIFO race: containment rejects an existing FIFO by
// lstat, but a path swapped after that check would still block open() without
// it. The descriptor is only read/written after `stat()` confirms a regular
// file, and non-blocking regular-file I/O behaves normally.
const NONBLOCK = FS_CONSTANTS.O_NONBLOCK || 0;

async function readJsonFile(file) {
  let handle;
  try {
    handle = await fs.open(file, FS_CONSTANTS.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
  let text;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`cannot read ${file}: not a regular file`);
    }
    if (stat.size > MAX_INPUT_BYTES) {
      throw new Error(`cannot read ${file}: file is larger than ${MAX_INPUT_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_INPUT_BYTES) {
      throw new Error(`cannot read ${file}: file is larger than ${MAX_INPUT_BYTES} bytes`);
    }
    text = buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`cannot parse ${file}: ${error.message}`);
  }
}

async function writeJsonFile(file, value) {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const handle = await fs.open(
    file,
    FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_CREAT | FS_CONSTANTS.O_TRUNC | NOFOLLOW | NONBLOCK,
  );
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

async function commandCollect(flags, io) {
  const mode = requireFlag(flags, 'mode');
  if (!['issue', 'pr', 'ci', 'sweep'].includes(mode)) {
    throw new UsageError('--mode must be one of: issue, pr, ci, sweep');
  }
  const out = requireFlag(flags, 'out');
  const client = makeClient(io);

  let runId;
  let number;
  let maxItems;
  if (mode === 'ci') {
    if (flags['run-id'] === undefined) {
      throw new UsageError('--run-id is required for --mode ci');
    }
    runId = parsePositiveInteger(flags['run-id'], 'run-id');
  } else if (mode === 'issue' || mode === 'pr') {
    if (flags['run-id'] === undefined) {
      throw new UsageError(`--run-id is required for --mode ${mode}`);
    }
    number = parsePositiveInteger(flags['run-id'], 'run-id');
  } else if (flags['run-id'] !== undefined) {
    number = parsePositiveInteger(flags['run-id'], 'run-id');
  }
  if (flags['max-items'] !== undefined) {
    maxItems = parsePositiveInteger(flags['max-items'], 'max-items');
  }

  const evidenceFile = await resolveContainedPath(io, path.join(out, 'evidence.json'), 'out');
  const bundle = await collectEvidence({
    mode,
    client,
    runId,
    number,
    maxItems,
    now: io.now,
  });
  // Use the hardened writer (O_NOFOLLOW | O_NONBLOCK, descriptor-checked) so a
  // symlinked final component or a parent swapped after containment validation
  // cannot redirect the collect output outside the intended base directory.
  await writeJsonFile(evidenceFile, bundle);
  // Report the actual file size, not a re-serialization: writeJsonFile emits
  // pretty-printed JSON plus a trailing newline, and any duplicated format
  // logic here would drift from what was really written.
  const bytes = (await fs.stat(evidenceFile)).size;
  printJson(io, { ok: true, mode, out: evidenceFile, bytes, truncated: bundle.truncated === true });
  return 0;
}

async function commandValidate(flags, io) {
  const inputFile = await resolveContainedPath(io, requireFlag(flags, 'in'), 'in');
  const outputFile = flags.out === undefined ? undefined : await resolveContainedPath(io, flags.out, 'out');
  const payload = await readJsonFile(inputFile);
  const result = validateVerdict(payload);
  if (!result.ok) {
    io.stderr(`${JSON.stringify({ ok: false, errors: result.errors }, null, 2)}\n`);
    return 1;
  }
  if (outputFile !== undefined) {
    await writeJsonFile(outputFile, result.verdict);
    printJson(io, { ok: true, out: outputFile });
  } else {
    printJson(io, result.verdict);
  }
  return 0;
}

// `--kind` is supplied by the workflow that triggered the apply job. The
// verdict does not get to choose it: binding both the kind and the number keeps
// an issue-triggered verdict from rerouting into the CI tracker writer.

// An empty or whitespace-only --bot-login must not silently disable the pin.
// The environment fallback is optional, but if set it is trimmed (empty means
// "no pin", which still requires `user.type === "Bot"`).
function resolveBotLogin(flags, io) {
  if (flags['bot-login'] !== undefined) {
    const trimmed = String(flags['bot-login']).trim();
    if (trimmed === '') throw new UsageError('--bot-login must not be empty');
    return trimmed;
  }
  const fromEnv = io.env.TRIAGE_BOT_LOGIN;
  if (typeof fromEnv !== 'string') return undefined;
  const trimmed = fromEnv.trim();
  return trimmed === '' ? undefined : trimmed;
}

async function commandApply(flags, io) {
  const inputFile = await resolveContainedPath(io, requireFlag(flags, 'in'), 'in');
  const kind = requireFlag(flags, 'kind');
  if (!SUBJECT_KINDS.includes(kind)) {
    throw new UsageError(`--kind must be one of: ${SUBJECT_KINDS.join(', ')}`);
  }
  const subjectNumber = parsePositiveInteger(requireFlag(flags, 'subject'), 'subject');
  const botLogin = resolveBotLogin(flags, io);
  const payload = await readJsonFile(inputFile);
  const client = makeClient(io);
  const result = await applyVerdict({
    verdict: payload,
    client,
    dryRun: flags['dry-run'] === true,
    now: io.now,
    expectedSubject: { kind, number: subjectNumber, repository: client.repository },
    botLogin,
  });
  printJson(io, result);
  return result.ok ? 0 : 1;
}

async function commandPrLabels(flags, io) {
  const pullNumber = parsePositiveInteger(requireFlag(flags, 'pr'), 'pr');
  const base = requireFlag(flags, 'base');
  const client = makeClient(io);
  const dryRun = flags['dry-run'] === true;

  const pull = await client.getPull(pullNumber);
  const files = await client.listPullFiles(pullNumber, { max: 300, perPage: 100 });
  const areas = mapPathsToAreas(files.map((file) => file.filename));
  const signals = derivePrSignals({ files, pull });

  let added = [];
  if (areas.length > 0 && !dryRun) {
    await client.addLabels(pullNumber, areas);
    added = areas;
  }
  printJson(io, {
    ok: true,
    dryRun,
    pull: pullNumber,
    base,
    baseRef: pull && pull.base ? pull.base.ref : null,
    areas,
    added,
    signals,
  });
  return 0;
}

async function commandSweep(flags, io) {
  const maxItems = flags['max-items'] === undefined
    ? 25
    : parsePositiveInteger(flags['max-items'], 'max-items');
  const client = makeClient(io);
  const result = await runSweep({
    client,
    maxItems,
    now: io.now,
    dryRun: flags['dry-run'] === true,
  });
  printJson(io, result);
  return 0;
}

async function main(argv, overrides) {
  const io = defaultIo(overrides);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    io.stderr(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  try {
    if (parsed.command === 'collect') return await commandCollect(parsed.flags, io);
    if (parsed.command === 'validate') return await commandValidate(parsed.flags, io);
    if (parsed.command === 'apply') return await commandApply(parsed.flags, io);
    if (parsed.command === 'prlabels') return await commandPrLabels(parsed.flags, io);
    return await commandSweep(parsed.flags, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n${USAGE}\n`);
      return 2;
    }
    io.stderr(`${error && error.message ? error.message : String(error)}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  COMMANDS,
  COMMAND_FLAGS,
  USAGE,
  UsageError,
  parseArgs,
  main,
};
