# AGENTS.md

Canonical agent instructions for `Heretek-AI/.github` (the organization control plane for `Heretek-AI`).

## Canonical Surfaces

| Surface | Source of Truth | Validation / Sync Command |
| --- | --- | --- |
| Active fleet inventory & tiers | `fleet-manifest.json` (`schema_version: 2`) | `jq empty fleet-manifest.json && python3 scripts/audit_org.py` |
| Organization labels | `labels.json` | `bash scripts/sync-labels.sh --update <owner/repo>` |
| Org Actions allowlist | `org-actions-allowlist.json` (`schema_version: 1`) | `bash scripts/harden-org.sh [--dry-run]` (validated by `ci.yml` and `lefthook.yml`) |
| Unified LLM provider profiles | `llm-profiles.json` | `bash scripts/set-llm-profile.sh <profile>` |
| Reusable workflows | `.github/workflows/{checks,proxmox-test,hygiene,secrets,ocr-review,triage,resolve-runner,security-scan,sast-semgrep,code-quality,dead-code-and-deps,secfoo-audit}.yml` | `uvx "zizmor@1.33.1" --format=plain .` |
| Shared required checks | `.github/workflows/checks.yml`, `templates/workflows/checks.yml`, `docs/required-checks.md` | `uvx "zizmor@1.33.1" --format=plain .` (blocking; opt-in caller, one `Required` result per repository) |
| Test scripts on a throwaway Proxmox VE | `.github/workflows/proxmox-test.yml`, `.github/actions/proxmox-vm/`, `templates/workflows/proxmox-test.yml`, `docs/proxmox-test.md` | `.github/workflows/proxmox-selftest.yml` runs `scripts/test/proxmox-container.sh` on it |
| Managed dead-code/quality callers (advisory) | `templates/workflows/{dead-code-and-deps,code-quality}.yml` via `scripts/sync-fleet.sh` | `bash scripts/sync-fleet.sh --dry-run --tier 1` |
| Agent-assisted triage (workflow, scripts, label vocabulary) | `.github/workflows/triage.yml`, `templates/workflows/triage.yml`, `scripts/triage/`, `docs/triage.md`, `labels.json` (triage labels) | `jq empty labels.json && node --test "scripts/triage/test/*.test.js" && uvx "zizmor@1.33.1" --format=plain .` (manual caller install; not seeded by `scripts/sync-fleet.sh`) |
| Shared Agent Skills | `skills/*/SKILL.md` | `bash scripts/validate-skills.sh` |
| Lefthook v2 stack profiles | `templates/lefthook/*.yml` | Synced to fleet via `scripts/sync-fleet.sh` |
| Claude Code Hooks & settings | `templates/claude/hooks/*.sh`, `templates/claude/settings/*.json` | Synced to fleet via `scripts/sync-fleet.sh`; validated by `ci.yml` (`shellcheck` + `jq`) |
| CodeRabbit review config | `templates/configs/coderabbit.yaml` (`.coderabbit.yaml` at root) | Synced to fleet via `scripts/sync-fleet.sh` |
| Tier 1 branch & tag rulesets (zero-bypass, PR-only) | `templates/rulesets/tier1-{main,tags}.json` | `bash scripts/sync-rulesets.sh [--dry-run]` (reconciles existing rulesets) |
| Org security, Actions allowlist, OIDC, code-security & scoping baseline | `scripts/harden-org.sh` | `bash scripts/harden-org.sh [--dry-run]` |
| Org custom properties | `scripts/sync-custom-properties.sh` | `bash scripts/sync-custom-properties.sh [--dry-run]` |
| Per-repo security & hygiene settings | `scripts/sync-repo-settings.sh` | `bash scripts/sync-repo-settings.sh [--dry-run]` |
| Hourly change alerts for the organization | `scripts/github_watch.py`, `docs/github-watch.md` | `python3 -m unittest discover -s scripts/test -p 'test_*.py'` (runs outside GitHub, on the monitoring host) |
| Proxmox self-hosted runner | `docs/self-hosted-runner-proxmox.md` | Optional caller: `.github/workflows/resolve-runner.yml` |

## Commands & Gotchas

- **Self-repository workflow calls:** Use GitHub's `$/...` syntax (`uses: $/.github/workflows/hygiene.yml`), NOT `./...` — `zizmor@1.33.1` enforces `$/...` in CI.
- **Action SHA pinning:** `sha_pinning_required: true` is enforced at the org level. Always pin third-party actions to full 40-char commit SHAs (Dependabot bumps them weekly with a 7-day cooldown).
- **Fleet action pinning:** `scripts/sync-fleet.sh` resolves third-party action tags to full 40-char commit SHAs and rewrites them; never hand-pin only some repositories.
- **Claude Code hooks sync:** `scripts/sync-fleet.sh` syncs executable `.claude/hooks/*.sh` scripts and a marker-gated `.claude/settings.json` per stack profile (`PreToolUse` Bash/Edit guards, `PostToolUse` single-file auto-format, `Stop` diff hygiene gate). Custom non-managed `.claude/settings.json` files are preserved, and `.claude/settings.local.json` is never touched (and ensured gitignored).
- **CodeRabbit review scope:** `scripts/sync-fleet.sh` seeds `.coderabbit.yaml` (`inheritance: true` plus the `chore(org-sync)` `ignore_title_keywords` entry) into every repository, so automated `chore(org-sync): ...` PRs are skipped by CodeRabbit auto-review while human PRs are still reviewed. The keyword is the automation convention (the sync title's `chore(org-sync):` prefix), so a human title that merely mentions `org-sync` — for example `fix: prevent org-sync failures` — is still reviewed. Repo-local configs inherit organization defaults, and a custom `.coderabbit.yaml` without the `Managed by Heretek-AI/.github fleet-sync` marker is never overwritten.
- **Upstream-tracking forks:** a repository can set `"sync_workflows": false` in `fleet-manifest.json` to skip `scripts/sync-fleet.sh`'s `.github/workflows` sync and action pinning (labels, Agent Skills, Claude Code hooks, Lefthook, `.editorconfig`, and `.gitignore` still sync). `ProxmoxVE` does so because its `Upstream files untouched` guard requires inherited upstream workflow files to stay pristine; treat upstream workflow findings there (`pull_request_target`, App-token permissions) as accepted upstream risk, not org drift.
- **Secret visibility migration:** org secret visibility `all` -> `selected` requires a one-time UI re-scope because the API cannot change visibility without re-uploading the value.
- **Shallow-clone fleet sync:** `scripts/sync-fleet.sh` uses `--force-with-lease="$sync_branch:$remote_sha"` via `git ls-remote`; never revert to bare `--force-with-lease` on `--depth=1` clones.
- **Switching org LLM provider/model:** Run `bash scripts/set-llm-profile.sh <profile>` (or trigger `.github/workflows/set-llm-profile.yml`). It updates canonical `LLM_*` org vars and mirrors legacy `OCR_LLM_*` / `OPENCODE_MODEL` vars atomically. Never hardcode LLM endpoints or model IDs in workflows.
- **Never commit secrets or local state:** `.opencode/`, `__pycache__/`, and `drift-report.md` are gitignored; always stage explicit paths.

## Invariants

| Invariant | Enforced By |
| --- | --- |
| No machine-local paths in tracked files | `lefthook.yml`, `.github/workflows/hygiene.yml`, `.claude/hooks/stop-verify-gate.sh` |
| Zero high-severity `zizmor` findings across all workflows & Dependabot (medium/low reported locally) | `.github/workflows/hygiene.yml` (`audit_workflows: true`, `--min-severity high`) |
| Workflow files that GitHub can read (actionlint, syntax only) | `.github/workflows/hygiene.yml` (`audit_workflows: true`) |
| Valid `fleet-manifest.json` v2, `labels.json`, `llm-profiles.json`, `org-actions-allowlist.json`, `SKILL.md`, `templates/claude/settings/*.json`, and `scripts/*.sh` / `templates/claude/hooks/*.sh` | `.github/workflows/ci.yml` (`Labels and scripts`), `lefthook.yml` |
| `allowed_actions=selected` matching `org-actions-allowlist.json` | `scripts/harden-org.sh`; drift in `scripts/audit_org.py` |
| Tier 1 zero-bypass PR-only rulesets | `scripts/sync-rulesets.sh` (`bypass_actors: []`) |
| Zero-bypass `main` branch protection on `.github` | Ruleset `keep summer safe` (`bypass_actors: []`) |
| Org secrets scoped to the active fleet | `scripts/harden-org.sh`, `scripts/audit_org.py` (`secret_hygiene`) |
| PVR + secret-scanning push protection on public repos (validity/non-provider are plan-limited) | `Heretek-AI fleet baseline`, `scripts/audit_org.py` (`repo_security`); advisory in `hygiene_gaps` |
| Fleet code-security baseline attachment | `scripts/harden-org.sh`, `scripts/audit_org.py` |
| `audit_org.py --strict` fails closed on unreadable APIs | `scripts/audit_org.py` (`unavailable`) |
| Non-blocking `OpenCodeReview` (skips `chore/sync-org-standards` PRs) | `.github/workflows/ocr-review.yml` (`continue-on-error: true`) |
| Fork PRs never execute on self-hosted `stx-halo` runner | `.github/workflows/resolve-runner.yml` trust gate + org `all_external_contributors` approval |
| Weekly governance drift visibility | `.github/workflows/org-drift-audit.yml` (`scripts/audit_org.py`) |

## Workflow

- Always work on a topic branch and open a pull request — `main` enforces zero-bypass required checks (`hygiene / No machine-local paths` and `Labels and scripts`).
- Commit with DCO sign-off (`git commit --signoff`).
- Run `uvx "zizmor@1.33.1" --format=plain .`, `shellcheck scripts/*.sh templates/claude/hooks/*.sh`, `python3 -m py_compile scripts/*.py`, `bash scripts/validate-skills.sh`, and `python3 scripts/audit_org.py --format markdown --strict` before pushing.
- Include verbatim command evidence in every PR description and watch checks (`gh pr checks --watch`) before merging.
