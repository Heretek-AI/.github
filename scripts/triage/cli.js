#!/usr/bin/env node
'use strict';

// Command line entry point: node scripts/triage/cli.js <command> [flags]
//
// Exit codes:
//   0  command succeeded
//   1  invalid input, invalid verdict, or a GitHub API failure
//   2  usage or configuration error (bad flags, missing GITHUB_TOKEN/REPOSITORY)

const fs = require('node:fs/promises');
const path = require('node:path');

const { createClient } = require('./github');
const { collectEvidence } = require('./collect');
const { validateVerdict } = require('./verdict');
const { applyVerdict } = require('./apply');
const { mapPathsToAreas, derivePrSignals } = require('./pr-checks');
const { runSweep } = require('./sweep');

const COMMANDS = Object.freeze(['collect', 'validate', 'apply', 'prlabels', 'sweep']);

const COMMAND_FLAGS = Object.freeze({
  collect: ['mode', 'out', 'run-id', 'max-items'],
  validate: ['in', 'out'],
  apply: ['in', 'dry-run'],
  prlabels: ['pr', 'base', 'dry-run'],
  sweep: ['max-items', 'dry-run'],
});

const BOOLEAN_FLAGS = Object.freeze(['dry-run']);

const USAGE = [
  'Usage:',
  '  node scripts/triage/cli.js collect --mode <issue|pr|ci|sweep> --out <dir> [--run-id N] [--max-items N]',
  '  node scripts/triage/cli.js validate --in <verdict.json> [--out <validated.json>]',
  '  node scripts/triage/cli.js apply --in <validated.json> [--dry-run]',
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
  const flags = {};
  const rest = argv.slice(1);
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--') {
      throw new UsageError(`unexpected argument: ${token}`);
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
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

async function readJsonFile(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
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
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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
  if (flags['run-id'] !== undefined) {
    const parsed = parsePositiveInteger(flags['run-id'], 'run-id');
    if (mode === 'ci') runId = parsed;
    else number = parsed;
  }
  if (flags['max-items'] !== undefined) {
    maxItems = parsePositiveInteger(flags['max-items'], 'max-items');
  }

  const bundle = await collectEvidence({
    mode,
    client,
    runId,
    number,
    maxItems,
    now: io.now,
  });
  await fs.mkdir(out, { recursive: true });
  const file = path.join(out, 'evidence.json');
  await fs.writeFile(file, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  const bytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  printJson(io, { ok: true, mode, out: file, bytes, truncated: bundle.truncated === true });
  return 0;
}

async function commandValidate(flags, io) {
  const inputFile = requireFlag(flags, 'in');
  const payload = await readJsonFile(inputFile);
  const result = validateVerdict(payload);
  if (!result.ok) {
    io.stderr(`${JSON.stringify({ ok: false, errors: result.errors }, null, 2)}\n`);
    return 1;
  }
  if (flags.out !== undefined) {
    await writeJsonFile(flags.out, result.verdict);
    printJson(io, { ok: true, out: flags.out });
  } else {
    printJson(io, result.verdict);
  }
  return 0;
}

async function commandApply(flags, io) {
  const inputFile = requireFlag(flags, 'in');
  const payload = await readJsonFile(inputFile);
  const client = makeClient(io);
  const result = await applyVerdict({
    verdict: payload,
    client,
    dryRun: flags['dry-run'] === true,
    now: io.now,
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
