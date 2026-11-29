# scripts/triage

Zero-dependency Node modules for deterministic, agent-assisted triage of issues,
pull requests and CI failures. Everything here uses `node:` built-ins only; there
is no `package.json` and no install step.

Node 20 or newer is required at runtime. The quoted-glob form of the test
command needs a Node whose test runner expands globs (Node 22+).

## Commands

```
node scripts/triage/cli.js collect --mode <issue|pr|ci|sweep> --out <dir> [--run-id N] [--max-items N]
node scripts/triage/cli.js validate --in <verdict.json> [--out <validated.json>]
node scripts/triage/cli.js apply --in <validated.json> [--dry-run]
node scripts/triage/cli.js prlabels --pr <N> --base <ref> [--dry-run]
node scripts/triage/cli.js sweep --max-items <N> [--dry-run]
```

For `--mode issue` and `--mode pr`, `--run-id` is the issue or pull request
number. For `--mode ci` it is the workflow run id, and only that run is read.

## Environment

| Variable | Used by | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | collect, apply, prlabels, sweep | Token with the workflow's job permissions |
| `GITHUB_REPOSITORY` | collect, apply, prlabels, sweep | `owner/name`; the only repository ever addressed |
| `GITHUB_API_URL` | all network commands | Optional API base override (tests, GHE) |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Invalid verdict, unreadable input, or GitHub API failure |
| 2 | Usage or configuration error (bad flags, missing env) |

## Write policy

`apply.js` can only add labels, remove triage-managed labels, upsert one marker
comment, and create or update one rolling tracker issue. It never closes an
issue or pull request, never merges, never marks a draft ready, and never writes
files. `needs-human` is one-way: automation may add it (`suspectedInjection:
true` also adds it) and never removes it. Classification labels are additive;
only state (`needs triage`, `needs repro`), priority (`priority/p0`-`p3`) and
`area/*` labels are reconciled.

Labels are an explicit in-repo constant (`ALLOWED_LABELS`); the allowed set is
never discovered from the API.

## Markers

- `<!-- teamwork:triage -->` - one rolling triage comment per subject.
- `<!-- teamwork:ci-tracker:<workflow> -->` - one rolling tracker issue per
  repository per workflow.

## Modules

| Module | Role |
| --- | --- |
| `cli.js` | Argument parsing and command dispatch |
| `collect.js` | Bounded evidence bundles for issue/PR/CI/sweep |
| `verdict.js` | Strict verdict schema validation and normalisation |
| `pr-checks.js` | Deterministic path-to-`area/*` mapping and PR signals |
| `apply.js` | Label, comment and tracker writes from a validated verdict |
| `tracker.js` | Rolling per-workflow tracker issue upsert |
| `sweep.js` | Oldest-first backlog selection and `needs repro` demotion |
| `github.js` | Thin REST wrapper over global `fetch` |
| `markers.js` | Marker constants and body builders |

## Tests

```
node --test "scripts/triage/test/*.test.js"
```

Tests inject fake clients and fake `fetch` implementations; no test touches the
network.
