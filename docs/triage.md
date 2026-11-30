# Triage

Agent-assisted triage for the Heretek-AI fleet. A reusable workflow
(`.github/workflows/triage.yml`) collects bounded evidence about a new issue, a
pull request, a failed CI run or the open backlog, asks an LLM for schema-shaped
structured verdicts, materializes and re-validates them, and then applies a
small, fixed set of GitHub writes: labels, one marker comment and rolling CI
tracker issues. The caller template (`templates/workflows/triage.yml`) owns
every event trigger; the reusable workflow itself only declares
`on: workflow_call`.

PR code review is **not** part of this capability. `.github/workflows/ocr-review.yml`
keeps owning diff review, and the triage workflow never reviews a diff.

## What this does not do

- It does not open, create or push commits or pull requests.
- It does not close issues, pull requests or tracker issues.
- It does not merge anything.
- It does not mark a draft pull request ready for review.
- It does not remove `needs-human`, and it does not remove classification
  labels once applied.
- It does not replace `ocr-review.yml`, `ci.yml` or `hygiene.yml`.
- The reviewer writes no files, and no job commits files back to the caller
  repository; every GitHub change goes through the API from the `apply` job.

## Trust model

The workflow is split into three jobs so that the model/review job never holds
write scope. Untrusted content crosses job boundaries only as uploaded JSON
artifacts. The write-capable, deterministic `apply` process downloads and reads
those artifacts as data. Verdict-driven writes require schema validation,
canonical subject binding, evidence membership and exact coverage; the separate
deterministic pass applies only its fixed label policy.

| Stage | Who holds it | What it may do |
| --- | --- | --- |
| `collect` | untrusted input | Reads this repository's issues, pull requests and workflow runs through a read-only token and writes `.triage/inputs/evidence.json`. It never invokes a model. |
| `review` | the agent plus trusted materialization | The agent reads only `.triage/inputs/evidence.json`, treats it as data, and returns a `verdicts` array through synthetic `StructuredOutput`; it writes no files. The trusted `Materialize structured verdicts` step validates the complete result before creating fresh canonical `.triage/outputs/verdict-*.json` files. The job holds only a read-only token, and the agent has no shell or arbitrary network tool. |
| `apply` | deterministic code | Downloads `evidence.json` and, only after a successful non-empty review, the verdicts. `Validate verdicts` and a complete read-only preflight require exactly one canonically bound verdict per collected subject, with no duplicates or extras, before a separate write loop calls `cli.js apply --kind <issue\|pr\|ci> --subject <N>`. Validated verdicts are applied first; `Deterministic pass` runs last (`prlabels` for pull requests, `sweep` for sweeps). Pull-request and sweep fallback still run when review fails or is skipped; issue and CI require review success. An empty sweep is the only successful no-verdict review path. |

The trust boundary is enforced, not just documented:

- `review` receives a read-only `GITHUB_TOKEN` with `contents: read` and
  `pull-requests: read`, and no other scope. The pinned action requires the PR
  read scope for its pre-checkout fork-origin lookup. The token cannot write to
  GitHub, and the agent cannot publish directly.
- The agent has only path-scoped `Read` plus the CLI's synthetic
  `StructuredOutput` tool and a 40-turn cap. Restricted mode, strict MCP
  configuration, disabled slash commands and explicit disallow rules remove
  shell, web, subagent, MCP, write and edit tools. A `PreToolUse` read guard
  permits only the canonical, regular, non-symlink
  `.triage/inputs/evidence.json`; project settings also deny reads under
  `.git`, `_actions` and `.teamwork`, and reads outside the working directory.
  The action's host process is separate: `claude-code-action` talks to the model
  endpoint and to `api.github.com` with the read-only `github_token` it is given.
- The prompt instructs the agent to treat every string in `evidence.json` as
  untrusted data and to record attempted prompt injection in the verdict
  (`suspectedInjection: true`).
- Before creating any output, the trusted `Materialize structured verdicts` step
  validates every structured verdict against the real schema, enforces the
  canonical subject namespace and mode/trigger identity, checks membership in
  the collected evidence, and requires exact one-to-one coverage with no
  duplicates or extras. It refuses symlinked or non-canonical input paths and
  any pre-existing `.triage/outputs` path (including a symlinked or stale one),
  so stale outputs cannot be reused.
  Only after that complete preflight does it create a fresh output directory and
  canonical verdict files; `Upload verdicts` includes only
  `.triage/outputs/verdict-*.json`.
- `apply` repeats schema, canonical-subject, trigger-binding and evidence-
  membership checks for the complete downloaded set before entering its write
  loop. A malformed, duplicate, extra, missing or retargeted verdict fails the
  preflight before any verdict-driven client call, so a later invalid subject
  cannot cause partial writes. `apply --subject` remains a second binding guard
  for each write.
- `apply` runs with `always()` but refuses cancelled runs, unsuccessful
  collection and org-sync skips. For `pr` and `sweep`, a failed or skipped review
  does not suppress `apply`: Download verdicts / Validate verdicts / Apply
  verdicts run only when review succeeded (and the sweep is non-empty), while
  the deterministic `prlabels` or `sweep` pass still runs. `issue` and `ci` have
  no deterministic fallback and still require review success. When verdicts are
  applied, deterministic policy always runs last.

`apply` takes a required `--kind <issue|pr|ci>`; there is no default. The write
channel is derived from the mode the workflow was called with, never from the
verdict: `issue` and `sweep` map to `issue`, `pr` to `pr`, `ci` to `ci`, and an
unset or unknown mode fails closed before any client call. `apply` refuses a
verdict whose `subject.kind` disagrees with `--kind`, so a `ci` verdict can never
be written through the issue/PR channel and vice versa.

### Job permissions

| Job | `contents` | `issues` | `pull-requests` | `actions` |
| --- | --- | --- | --- | --- |
| `collect` | read | read | read | read |
| `review` | read | none | read | none |
| `apply` | read | write | write | none |

The reusable workflow declares `permissions: {}` at workflow level and escalates
only per job. The caller jobs in the template hold
`contents: read`, `issues: write`, `pull-requests: write`, `actions: read`;
GitHub takes the intersection of caller and called-workflow permissions, so a
caller cannot grant `apply` more than the table above.

## Workflow inputs

`workflow_call` accepts five inputs and one secret:

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `mode` | string, required | — | `issue`, `pr`, `ci` or `sweep` |
| `run_id` | string | `""` | Issue number (`issue`), pull request number (`pr`) or workflow run id (`ci`); unused by `sweep`, but still validated when supplied |
| `dry_run` | boolean | `false` | Validate verdicts and report intended writes without changing GitHub |
| `max_items` | number | `25` | Maximum number of items considered by a sweep (hard-capped at 25) |
| `bot_login` | string | `github-actions[bot]` | Login trusted as the triage bot when adopting an existing marker comment or tracker issue |

| Secret | Required | Meaning |
| --- | --- | --- |
| `LLM_API_KEY` | yes | Key for the Anthropic-compatible LLM profile (the organization `LLM_API_KEY`) |

`collect` rejects an unknown `mode`, and rejects an empty `run_id` for every mode
except `sweep`. A `run_id` supplied for `sweep` is not used for selection, but it
is still parsed and must be a positive integer; `--run-id abc` is a usage error
(exit 2).

## Modes and triggers

Every trigger lives in the caller template. The reusable workflow only routes on
the `mode` input.

| Mode | Caller event | `run_id` | What happens |
| --- | --- | --- | --- |
| `issue` | `issues: [opened, edited, reopened]` | issue number | Requests exactly one verdict for the issue; after successful review and complete validation/binding, applies label reconciliation and one marker comment |
| `pr` | `pull_request_target: [opened, synchronize, reopened, ready_for_review]`, or an `/triage` comment on a pull request | pull request number | Requests exactly one verdict for an eligible same-repository pull request; `allowed_non_write_users: "*"` admits non-write human actors. Forks and bot actors get no agent verdict. Successful verdicts are validated and subject-bound before their labels and marker comment are written; deterministic `area/*` labels from changed paths always run last, including when review fails or is skipped |
| `ci` | `workflow_run: completed` for a listed workflow whose conclusion is `failure` or `cancelled` | workflow run id | Collects only a same-repository run and its jobs; after successful review and validation, upserts the rolling tracker issue for that repository and workflow. No labels, marker comment or pull request linkage |
| `sweep` | `schedule` at `17 6 * * *` (daily, 06:17 UTC) | unused (validated if supplied) | Collects up to 25 open issues oldest-first. A non-empty window requires exactly one validated, canonically bound verdict per collected item, with no duplicates or extras, before upload or any verdict-driven write. Successful verdicts are applied first through `--kind issue`; the deterministic `cli.js sweep` pass runs last to demote eligible `needs repro` issues, even if review fails or is skipped. For an empty window (`item_count == '0'`), `review` and all verdict steps are skipped, while `apply` still runs the final deterministic pass |

Notes:

- `pull_request_target` is used deliberately: `review` checks out the pull
  request's **base** commit (or the default branch) and never the head, so fork
  code is never executed. There is no `pull_request` trigger.
- Fork pull requests are skipped by the agent. `anthropics/claude-code-action`
  defaults `allow_fork_prs` to `false` at the pinned v1.0.290, so for a
  `pull_request_target` opened from a fork the action declines to run before it
  checks anything out. No agent verdict is produced and the `pr` check is
  red-but-empty, but `apply` still runs deterministic `prlabels`, so fork pull
  requests can receive `area/*` labels from changed paths through the fallback.
  An agent verdict becomes possible only when triage runs from a trusted
  same-repository context, such as a branch in the base repository. This is
  deliberate, not a missing configuration. Because the check is red by design
  for forks, never add `Triage pull request` to the repository's required
  status checks: that would block every fork pull request.
- `allowed_non_write_users: "*"` allows arbitrary non-write **human** actors,
  not bots. `allowed_bots` is unset, so an actor GitHub marks as `Bot` produces
  no agent verdict. For pull requests, deterministic `area/*` labels still run
  through the fallback, and sweeps retain deterministic demotion; issue and CI
  modes have no deterministic substitute for a missing verdict.
- `issues` listens to `edited` as well as `opened` and `reopened`: an edit or a
  reopen is how a reporter supplies a reproduction after an issue was labelled
  `needs repro` without maintainer involvement, and the daily sweep ships no
  issue bodies. A maintainer can also re-triage such an issue on demand by
  commenting `/triage`, which routes an `issue_comment` to `mode: issue` for
  that issue number; `collectIssue()` applies no state or label filter.
- `workflow_run` cannot filter "all workflows", so the template lists the
  repository's workflows by name (`CI`, `Code Quality`, `Hygiene`,
  `OpenCodeReview`, `Semgrep SAST`, `Security Scan`, `Secfoo Security Audit`)
  and excludes `Triage` itself to avoid a feedback loop. A repository with
  repo-local CI must add its workflow names to that list. CI collection accepts
  only same-repository runs: `collectCi` rejects a run whose `repository` or
  `head_repository`, when present, differs from the configured repository.
- `/triage` is accepted only from a commenter whose
  `author_association` is `MEMBER`, `OWNER` or `COLLABORATOR`, and never from a
  bot account.
- Every job skips automated organization sync: runs with a direct
  `chore/sync-org-standards` head branch or `head_ref` are skipped. An
  `issue_comment` payload has no PR head ref, so the caller's `chore(org-sync)`
  title prefix is only an early filter. The reusable workflow authoritatively
  resolves the PR `head.ref` through the GitHub API and skips
  `chore/sync-org-standards`; failed or malformed lookups fail closed.

## Label vocabulary

`labels.json` gains 14 triage labels; every pre-existing label is preserved.
`sync-labels.sh` is what creates them in a repository.

| Label | Colour | Meaning |
| --- | --- | --- |
| `needs triage` | `d29922` | New issue or pull request awaiting its first triage pass |
| `needs repro` | `bf8700` | Waiting on a minimal reproduction from the reporter |
| `needs-human` | `cf222e` | Human attention requested; automation treats this as a signal, not a halt. The sweep can still demote a `needs repro` issue that carries it, and `apply` does not check it before reconciling other labels |
| `priority/p0` | `69164e` | Drop everything: outage or security impact |
| `priority/p1` | `972070` | Next up: important, a workaround may exist |
| `priority/p2` | `ca2b95` | Normal queue: scheduled work |
| `priority/p3` | `dd5fb3` | Backlog: nice to have when time allows |
| `area/ci` | `52606d` | Continuous integration workflows and runners |
| `area/docs` | `616e7c` | Documentation, guides and README files |
| `area/deps` | `7b8794` | Dependency updates and lockfiles |
| `area/frontend` | `323f4b` | User interface and client-side code |
| `area/backend` | `3e4c59` | Server-side code, APIs and data access |
| `area/test` | `9aa5b1` | Tests, fixtures and coverage tooling |
| `area/build` | `cbd2d9` | Build system, packaging and release artifacts |

Reconciliation rules:

- `state` (`needs triage`, `needs repro`), `priority/*` and `area/*` are
  reconciled: the verdict's opinion replaces whatever is currently set.
- Classification labels (`bug`, `task`, `epic`, `security`, `dependencies`,
  `upstream`, `cross-repo`) are **additive**: automation adds them and never
  removes them.
- `needs-human` is **one-way**: automation may add it (a verdict with
  `suspectedInjection: true` also adds it) and never removes it.
- A `null` `state` or `priority` means "no opinion": those labels are left
  untouched, so a verdict with no opinion cannot silently de-queue an issue. The
  production structured-output schema permits these two fields to be null. An
  empty `areas` array is still an opinion (no area labels).
- The allowed label set is a constant in `apply.js`; it is never discovered from
  the API, so a verdict cannot invent or target an arbitrary label.

## Markers, idempotency and CI trackers

- `<!-- teamwork:triage -->` — one rolling triage comment per issue or pull
  request. Re-runs update it in place instead of adding a comment when it falls
  within the bounded lookup window: `apply` reads the issue's declared comment
  count, starts at the last page and scans backwards over at most six pages of
  100, covering between 501 and 600 of the most recent comments depending on
  page alignment. For example, with 995 comments, the 600th-newest is on page 4
  and is missed. On this declared-count newest-page path, a marker older than
  the reachable window is not found, so a re-run on a very long thread can create
  a new comment instead of updating the old one. When the declared count is not
  an integer, the lookup falls back to the same bounded scan in the oldest-first
  direction. The lookup costs at most six GETs when no marker is found and one
  GET when the marker is on the last page.
- `<!-- teamwork:ci-tracker:<workflow> -->` — one rolling tracker per
  repository per workflow (for example `ci.yml`), identified by the marker. The
  first `ci` verdict for a workflow creates the tracker; later ones update it.
  The lookup is bounded, so a very old tracker outside the search/scan window
  may not be found and a duplicate can be created. Trackers are never
  auto-closed, and a stale tracker is closed only by a human.
- Markers only count when the bot authored them. Recognition requires the
  comment/issue author to carry GitHub's `user.type == "Bot"` flag **and**, when
  `bot_login` is pinned (the default), an exact login match with that pin. A
  login match without `type == "Bot"`, or a missing type, is never accepted, so a
  user who pre-comments a marker cannot hijack dedupe. `apply --bot-login`
  rejects an empty or whitespace-only value as a usage error rather than
  silently disabling the pin; when the pin is omitted entirely, only
  `user.type == "Bot"` is required.
- Evidence text is neutralised before rendering: HTML escaped, `@` mentions
  broken, common Unicode bidi/zero-width characters stripped, and markdown
  heading, link and image syntax escaped. Some Unicode tag, variation-selector
  and filler code points remain a known limitation.
- All scans are bounded. Tracker search is best-effort and capped at 20 results;
  it makes no ordering promise. If search misses or fails, the fallback scans up
  to 500 open issues newest-first (`sort=updated&direction=desc`).

## Sweep policy

The daily `sweep` run is **not** model-free. The `schedule` trigger uses the
same three-job structure, with one empty-window exception. When `collect`
returns at least one item, `review` asks the agent for exactly one verdict per
collected item. The trusted materializer and then `apply` each perform complete
preflight: schema validation, canonical subject binding, evidence membership and
exact one-to-one coverage, with no duplicates or extras. Missing, malformed,
duplicate, extra or retargeted verdicts fail before upload or any verdict-driven
write; they are never treated as partial success. Valid verdicts are applied
first through the normal `--kind issue` path, which means a non-empty sweep can
add labels and the rolling marker comment to the issues it reviewed. If review
fails or is skipped, the verdict steps do not run, but `apply` still performs the
deterministic policy pass. That pass always runs last, so sweep demotion is
final. When `collect` returns zero items, `review` and the Download verdicts /
Validate verdicts / Apply verdicts steps are skipped, while `apply` still runs
the final deterministic `cli.js sweep` pass. A truncated bundle or one marked
`limitExceeded` is not an empty sweep: the count step fails before publishing
`item_count` or uploading partial evidence, so the run fails closed.

The deterministic part is a **separate final** pass: `cli.js sweep` runs in
`apply` after any verdict application and demotes eligible `needs repro` issues.
It never closes anything.

- **Eligibility and demotion:** `needs repro` must have been present for at least
  **14 days** before an issue is eligible, and a sweep must inspect the issue
  under the 25-item cap before demoting it. The normal clock measures the current
  `needs repro` label period, starting at the most recent `labeled` event for that
  label—not the age of the issue itself. A remove-and-reapply sequence starts a
  new period at the newer label event. Only when the timeline is unavailable may
  the code fall back conservatively to a valid `updated_at`; `created_at` is
  never used as label-age evidence. A complete timeline with no label event, or a
  capped timeline, leaves the age unknown and skips demotion. At exactly 1,000
  events the collector makes one bounded page-11 probe: an empty page proves
  completion, while a non-empty or failed probe is treated as capped. Once
  eligibility is
  established for an inspected issue, `needs triage` is added first, then
  `needs repro` is removed, so the issue is never left without a state label.
- The sweep **never closes an issue**. There is no close path in `sweep.js`.
- `dry_run` reports `would-demote` without writing.

Selection differs between the two halves:

- The **demotion pass** (`selectSweepItems`) is label-aware and bounded: at most
  `max_items` issues, hard-capped at 25. `needs repro` candidates are fetched by
  label and given their own reserve of the budget, so a large backlog of older
  `needs triage` issues cannot starve demotion; the remaining budget is filled
  with `needs triage` issues. Selection is oldest-first, tie-broken by issue
  number, and pull requests are never selected.
- The **items the agent reviews** come from `collectSweep`, which currently
  applies **no label filter**: it lists this repository's open issues
  oldest-first, drops pull requests, and returns up to `max_items` real issues
  (hard-capped at 25) whatever their labels. The raw scan is bounded at ten pages
  of 100 rows. If that budget is exhausted before enough real issues are found,
  evidence carries `scanCapped: true` and the workflow publishes `scan_capped`;
  this is not a byte-budget truncation and does not block deterministic
  demotion. A capped scan can therefore produce an empty review window even when
  older pull requests fill the scanned rows. The daily sweep considers the oldest
  open issues rather than only `needs triage` ones, and an unlabelled issue is a
  candidate like any other. Narrowing `collectSweep` to a label filter is a
  follow-up; this document describes the behaviour that exists today.

## LLM configuration

The `review` job maps the canonical organization configuration onto the Claude
Code action's Anthropic environment:

| Canonical organization setting | Action environment |
| --- | --- |
| `vars.LLM_BASE_URL` | `ANTHROPIC_BASE_URL` |
| `vars.LLM_MODEL` | `ANTHROPIC_MODEL` |
| `secrets.LLM_API_KEY` | `ANTHROPIC_AUTH_TOKEN` and the action's `anthropic_api_key` input |

- The selected endpoint and model must actually support the **Anthropic
  Messages API** expected by `claude-code-action`. A profile that only speaks
  OpenAI's protocol will fail.
- **No shipped profile is configured with `protocol: anthropic`.** Every profile
  in `llm-profiles.json` declares `protocol: openai`. That metadata alone does
  not prove an endpoint cannot also speak Anthropic, but selecting a profile by
  name with `bash scripts/set-llm-profile.sh <profile>` does not establish
  compatibility either; verify the chosen endpoint and model against Anthropic
  Messages. To declare the intended protocol, either register a new profile in
  `llm-profiles.json` with `protocol: anthropic`, or declare the endpoint
  directly:

  ```bash
  bash scripts/set-llm-profile.sh --provider <provider> --base-url <url> \
    --model <id> --protocol anthropic
  ```

  The script requires `--provider`, `--base-url` and `--model` for a custom
  profile; `--protocol anthropic` sets `LLM_PROTOCOL` and the legacy
  `OCR_LLM_USE_ANTHROPIC` mirror. Never hardcode a base URL or model id in a
  workflow.
- `LLM_API_KEY` must be scoped to **public repositories**. Reusable-workflow
  secrets are available to any caller inside the organization, so scoping the
  secret is what keeps a private repository from reaching the endpoint.

## Deployment

**This caller does not propagate automatically.** `scripts/sync-fleet.sh` seeds
only `hygiene.yml` (from `templates/workflows/hygiene.yml`) and `ocr.yml` (from
`templates/workflows/ocr.yml`), then rewrites reusable-workflow pins only for
repository entries with `actions_enabled == true` and `sync_workflows == true`.
It does not copy `templates/workflows/triage.yml`. Installing triage in a
repository is a deliberate, manual change. Triage is one of ten opt-in callers
documented in [`docs/opt-in-workflows.md`](opt-in-workflows.md); this page
remains the canonical triage protocol.

To install in a repository:

1. Merge the triage workflow and scripts to `Heretek-AI/.github` `main` and
   record the merge commit SHA.
2. Create the labels in the target repository:
   `bash scripts/sync-labels.sh --update <owner/name>`.
3. In the target repository, add `.github/workflows/triage.yml` by copying
   `templates/workflows/triage.yml`. Replace **all five** `uses:` pins (issue,
   pull request, CI, slash command and sweep jobs) with the full 40-hex commit
   SHA from step 1 — never a branch, never a tag. The `uses:` value shipped in
   the template (`@6b6b43c…`, commented `# main`) is a pre-merge `main` commit
   that does **not** contain `.github/workflows/triage.yml` or `scripts/triage/`,
   so a caller left on it cannot resolve this workflow. If you commit the caller
   before the merge SHA exists, use the obvious all-zero placeholder
   (`@0000000000000000000000000000000000000000`) that `templates/workflows/ocr.yml`
   uses, so the unresolved pin is self-evident.
4. Check the LLM settings are reachable from that repository: the organization
   `LLM_BASE_URL` and `LLM_MODEL` variables, an endpoint and model that actually
   support Anthropic Messages (no shipped profile is configured with
   `protocol: anthropic` — see [LLM configuration](#llm-configuration)), and
   `LLM_API_KEY` scoped so the repository can read it.
5. Leave the repository's **Settings → Actions → General → Workflow
   permissions** at the organization default (`read`); do not widen it. `apply`
   receives `issues: write` and `pull-requests: write` from its own job-level
   `permissions:` block in `.github/workflows/triage.yml`, not from the
   repository default, and `docs/organization-governance.md` records that
   workflows get a read-only `GITHUB_TOKEN` unless a job elevates it. If writes
   fail, investigate the organization Actions policy or the job's
   `permissions:` block — do **not** set the repository default to read and
   write. Widening it silently grants write to every workflow in that
   repository that does not declare `permissions:`, and repository-level
   settings are not covered by the organization audit.
6. Open a pull request that adds the caller and review it like any other
   workflow change: the triggers include `pull_request_target` and
   `workflow_run`, which is why the reusable workflow never checks out PR code.
   Do **not** add the `Triage pull request` check to required status checks:
   it is red by design for fork pull requests (the action declines to run), so
   requiring it would block every fork PR.
7. After merge, prove it end to end: comment `/triage` on a test issue as a
   maintainer (or file and edit a test issue), then confirm exactly one marker
   comment, the expected labels, and no writes outside labels/comment/tracker.
   Use `dry_run: true` in the caller's `with:` block for a first pass if
   preferred. Let one failing workflow run complete to confirm the tracker, and
   check the next morning that the daily sweep ran.
8. Once the caller exists, `scripts/sync-fleet.sh` rewrites its
   `Heretek-AI/.github/.github/workflows/triage.yml@<40-hex>` pin only when the
   repository entry has `actions_enabled == true` and
   `sync_workflows == true`. It still does not create the triage caller.

### `mo-vidia` pilot

`mo-vidia` is the documented pilot; there is no automation that installs it.

1. `bash scripts/sync-labels.sh --update Heretek-AI/mo-vidia`
2. In `Heretek-AI/mo-vidia`, branch and add `.github/workflows/triage.yml` from
   `templates/workflows/triage.yml`, pinning `uses:` to the `Heretek-AI/.github`
   commit SHA that ships triage.
3. Confirm the repository can read `LLM_API_KEY` under its scoping and that the
   chosen endpoint and model actually support Anthropic Messages (see
   [LLM configuration](#llm-configuration); no shipped profile is configured
   with `protocol: anthropic`).
4. Merge the caller pull request.
5. Exercise each route: file a test issue (`issues`), comment `/triage` on it
   (the slash command is the cheapest repeatable check), open a trivial pull
   request (deterministic `area/*` labels), and let one failing workflow finish
   (tracker upsert).
6. Leave the daily sweep enabled for at least one full eligibility window, and
   confirm an issue whose `needs repro` label has been present for at least 14
   days, and that is inspected under the 25-item cap, moves to `needs triage`
   without being closed.
7. Only after the pilot is clean should other repositories adopt the caller.

## Local validation

```bash
jq empty labels.json
node --test "scripts/triage/test/*.test.js"
uvx "zizmor@1.33.1" --format=plain .
```

`node --test` is dependency-free (the quoted-glob form needs Node 22+; the
runtime requirement is Node 20+), uses `node:test` only, and touches no network.
`zizmor` is the workflow-security gate for the added YAML.

## Known limitations and follow-ups

- **Any non-write human author of a same-repository pull request can trigger
  one bounded agent run.** `review` sets `allowed_non_write_users: "*"` because
  a username list would exclude exactly the arbitrary authors triage exists
  for. The action only
  accepts a list or `*` there; this setting does not admit bot actors, and
  `allowed_bots` is unset. The run is bounded (read-only token, no shell, 40
  turns, structured verdicts re-validated, exactly covered and subject-bound),
  but on a public repository it still spends model tokens per push. Bound this
  — a dedicated bot account, a narrower event set, or a per-actor rate limit —
  before fleet-wide rollout.
- **The concurrency group bounds fan-out, not spend.** The repository-wide
  `triage-${{ github.repository }}` group keeps at most one running plus one
  pending agent run, but it is not a spend cap: an attacker editing one issue in
  a loop can keep the group saturated at roughly one run per full workflow
  duration. Three runs per hour is an upper-bound approximation based on the
  20-minute review timeout; collect/apply overhead lowers the sustained rate.
  Bound the budget or restrict the trigger before enabling this across the fleet.
- **Fork pull requests get no agent verdict, but still get deterministic
  labels.** `anthropics/claude-code-action` defaults `allow_fork_prs` to `false`
  at the pinned v1.0.290, so for a `pull_request_target` opened from a fork the
  action declines to run and no verdict reaches the verdict steps in `apply`.
  The `pr` check therefore surfaces as red-but-empty for fork pull requests, and
  the bounded-run statement above applies only to eligible same-repository pull
  requests. The fallback still runs deterministic `prlabels`, so fork pull
  requests can receive `area/*` labels from changed paths. An agent verdict
  becomes possible only when a maintainer reruns triage from a trusted context,
  such as a branch in the base repository.
- **Deterministic PR labelling inspects at most 300 changed files.** A path
  beyond that bounded API window cannot contribute an `area/*` label for that
  run.
- **Neutralisation is best-effort for invisible Unicode.** Common bidi and
  zero-width characters are stripped, but some Unicode tag, variation-selector
  and filler code points can survive into the bot-authored comment.
- **`issue_comment` has no PR head ref in its payload.** The caller's
  `chore(org-sync)` title prefix is an early filter only; other titles trigger
  the reusable workflow's API-derived `head.ref` guard. The guard skips a
  `chore/sync-org-standards` PR head branch, while a failed or malformed lookup
  is fatal rather than permissive.
- **The rolling triage comment lookup is windowed.** With a declared integer
  comment count, `apply` starts at the last page and scans backwards over at most
  six pages, covering between 501 and 600 of the most recent comments depending
  on page alignment. On this declared-count newest-page path, a marker older
  than the reachable window is not found, so the run can create a new comment and
  a duplicate can occur on a very long thread. The lookup costs at most six GETs
  when no marker is found and one GET when the marker is on the last page. When
  the declared count is not an integer, the lookup instead uses the bounded
  oldest-first scan.
- **Demotion is eligibility-gated, not a 14-day deadline.** The `needs repro`
  label must have been present for at least 14 days before an issue is eligible,
  measured from the current label event rather than the age of the issue itself.
  The issue must also be inspected by a sweep, which considers at most 25 items
  per run. A backlog can therefore delay eligible issues beyond 14 days; a 26th
  eligible issue can wait additional daily runs. The threshold is not a
  guaranteed maximum latency. Nothing is closed.
- **`node --test` is not wired into `ci.yml` yet.** The test command above is
  the documented local check; CI does not run it, so a regression in
  `scripts/triage/` is caught only by a human or by the reviewer.
- **`actionlint` is not a gate.** actionlint 1.7.12 rejects the organization's
  `$/...` self-repository call syntax, so it reports errors on a valid
  workflow. `zizmor` is the workflow gate; do not add actionlint to the
  required checks for this workflow. Triage tooling is pinned via the
  `tooling_ref` workflow_call input (full 40-char SHA matching the `uses:` pin),
  validated fail-closed in each job.
- **Fleet install stays manual** until `scripts/sync-fleet.sh` learns to seed
  `triage.yml`. Until then, each repository's adoption is a reviewed pull
  request, and a repository that never adopts it simply has no triage.
