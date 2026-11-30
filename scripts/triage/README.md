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
node scripts/triage/cli.js apply --in <validated.json> --kind <issue|pr|ci> --subject <N> [--bot-login <login>] [--dry-run]
node scripts/triage/cli.js prlabels --pr <N> --base <ref> [--dry-run]
node scripts/triage/cli.js sweep --max-items <N> [--dry-run]
```

For `--mode issue` and `--mode pr`, `--run-id` is the issue or pull request
number and is required. For `--mode ci` it is the workflow run id and is
required. `--mode sweep` does not need it.

For `apply`, `--kind` is **required** and is the kind of the triggering subject
(`issue`, `pr` or `ci`). `--subject` is the triggering issue/PR number (or the
workflow run id for `ci`). Both are supplied by the workflow that triggered the
job, never by the verdict, and the verdict must match both: `subject.kind` must
equal `--kind`, and `subject.number` (or `subject.runId` for `ci`) must equal
`--subject`. A missing or invalid expectation is an error, not a skipped check,
so an issue-triggered verdict cannot claim `kind: "ci"` and reroute into the
tracker writer. The repository comes from `GITHUB_REPOSITORY`; a verdict cannot
retarget a different issue or repository.

`--bot-login` pins the account whose marker comment and tracker issue are
trusted (`TRIAGE_BOT_LOGIN` is the environment fallback). An empty or
whitespace-only `--bot-login` is a usage error; the pin is never silently
disabled.

## Paths

`--in` and `--out` are resolved against a fixed base directory (the working
directory, or `TRIAGE_BASE_DIR`). Absolute paths, `..`, and symlinks that leave
that directory are rejected with exit code 2. `collect` only ever writes
`<out>/evidence.json`.

An existing `--in`/`--out` target must be a regular file. A directory, device
or FIFO is a usage error (exit 2) and is rejected before any `open()`, so a FIFO
cannot block the process. Reads open with `O_NOFOLLOW | O_NONBLOCK` and `fstat`
the resulting handle (regular file, size cap); writes open with `O_NOFOLLOW`
too. That closes the final-component swap between the containment `lstat` and
the open. The residual TOCTOU is a *parent directory*
being replaced with a symlink between the `lstat` walk and the open; closing
that would require `openat2` with `RESOLVE_BENEATH` (Linux 5.6+), which Node
does not expose portably, so it is documented rather than silently assumed
away.

## Environment

| Variable | Used by | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | collect, apply, prlabels, sweep | Token with the workflow's job permissions |
| `GITHUB_REPOSITORY` | collect, apply, prlabels, sweep | `owner/name`; the only repository ever addressed |
| `GITHUB_API_URL` | all network commands | Optional API base override (GHE, tests); must be HTTPS |
| `TRIAGE_BOT_LOGIN` | apply | Optional pinned login trusted for marker ownership |
| `TRIAGE_BASE_DIR` | validate, apply, collect | Optional base directory for `--in`/`--out` containment |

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
state (`needs triage`, `needs repro`), priority (`priority/p0`-`p3`) and `area/*`
labels are reconciled.

A **null `state` or `priority` means "no opinion"**: triage neither adds nor
removes those labels, so a verdict without an opinion cannot silently de-queue
an issue. An empty `areas` array is still an opinion (no area labels), so
`area/*` labels are reconciled normally.

Labels are an explicit in-repo constant (`ALLOWED_LABELS`); the allowed set is
never discovered from the API.

## Markers and idempotency

- `<!-- teamwork:triage -->` - one rolling triage comment per subject. The
  issue's `comments` count selects the last page of the oldest-first comments
  endpoint and the scan walks backwards at most 6 pages (600 comments), stopping
  as soon as the bot's own marker appears. A marker within the newest 600
  comments is therefore found at any position — including past the old
  600-comment prefix, where an oldest-first scan used to post a duplicate. Both
  the found and not-found cases stay within a fixed, small number of GETs, and a
  marker buried more than 600 comments deep is not found (documented residual,
  bounded by design).
- `<!-- teamwork:ci-tracker:<workflow> -->` - one rolling tracker issue per
  repository per workflow. The fallback scan is newest-first and bounded, so a
  recently updated tracker is found even when the repository has hundreds of
  older issues.

Markers only count when the **bot authored** the comment/issue: GitHub must
report `user.type === "Bot"`, and when `--bot-login` / `TRIAGE_BOT_LOGIN` pins a
login the exact login must match too. A login match without the Bot flag never
counts, so a user who pre-comments the marker cannot hijack dedupe.

Evidence text is neutralised before it is rendered: HTML is escaped, `@`
mentions are broken, Unicode bidi and zero-width characters are stripped, and
markdown syntax is escaped — including ATX (`#`) headings and setext (`-`/`=`)
heading underlines, links and images. Bare `scheme://` URLs and `www.` prefixes
are also broken with an inserted zero-width character, because GitHub autolinks
them even without markdown link syntax.

## Evidence bundles

Issue evidence fetches the **newest** comments, not an oldest-first prefix: the
`issue.comments` count selects the last page of the oldest-first comments
endpoint, the whole page is bounded to 100, and only the newest 20 are kept.
`commentCount` is the API's true total and `omittedComments` is the true number
not included, so the agent can see how much it did not read.

Sweep evidence walks the issues endpoint oldest-first one 100-row page at a
time and drops pull requests **before** counting toward the `maxItems` cap
(hard maximum 25), so a backlog of older pull requests cannot hide the issue
backlog. The walk stops as soon as `maxItems` real issues are collected and is
hard-capped at 10 pages (1000 raw rows) per sweep. `items.length` is the item
count in the evidence JSON. `scanCapped` is true only when all 10 pages were
full and fewer than `maxItems` real issues were collected, meaning more raw rows
may exist; it is false for a zero-item sweep, a short final page, or normal
item-limit completion. This signal does not set `truncated` or `limitExceeded`
(reserved for artifact byte-budget enforcement) and does not suppress the
deterministic demotion pass.

## Sweep

Selection is at most 25 items, oldest-first, with a reserved share for
`needs repro` candidates fetched independently by label. Demotion to
`needs triage` happens after 14 days **with the label**. The timeline is read
in ten bounded 100-event pages. When those pages contain exactly 1,000 events,
one additional terminal request probes page 11 with `perPage: 100`, `max: 100`,
and `maxPages: 1`: an empty page proves the 1,000-event timeline is complete,
while a non-empty page proves it is capped. A probe error or non-array response
also fails safe as capped, because completeness is unknown. Total timeline
requests therefore never exceed 11. Capped timelines never trust prefix anchors,
even when the fetched prefix contains a `needs repro` label event: later events
may have removed and re-applied the label. Every capped timeline is skipped with
`ageBasis: "unknown-capped"` instead of silently substituting `updated_at`, which
measures inactivity rather than label age. A timeline that is read to the end
and still has no such event is skipped with
`reason: "timeline-complete-no-event"` and `ageBasis: "unknown-no-event"`, because
a complete log without the event is not evidence for any age. `updated_at` is
used only when the initial timeline request is genuinely unavailable (the
endpoint is missing, the request fails, or it returns a non-array); a failed
terminal probe is different and never enables that fallback. `created_at` is
never used as label-age evidence; if the initial timeline is unavailable and
`updated_at` is missing or invalid, the item is skipped with
`reason: "no-label-evidence"` and no writes. A zero-item sweep performs no API
calls.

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

The `github.js` client exposes `request` and `paginate` on purpose: they are the
single narrow REST surface the other modules build on, and `paginate` accepts a
`stopWhen` predicate so a scan can bound its own request count. The bearer
`token` is stored as a non-enumerable, non-writable property, so spreading or
serialising the client cannot leak the credential.

## Tests

```
node --test "scripts/triage/test/*.test.js"
```

Tests inject fake clients and fake `fetch` implementations; no test touches the
network.
