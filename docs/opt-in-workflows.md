# Opt-In Fleet Workflows

`scripts/sync-fleet.sh` automatically seeds four workflow callers in every
workflow-enabled repository: `hygiene.yml` and `ocr.yml` (from
`templates/workflows/hygiene.yml` and `templates/workflows/ocr.yml`) plus
`dead-code-and-deps.yml` and `code-quality.yml` (from
`templates/workflows/dead-code-and-deps.yml` and
`templates/workflows/code-quality.yml`). All four callers stay advisory
(`blocking: false`) until a repository ratchets up. It also
rewrites reusable-workflow pins (`Heretek-AI/.github/.github/workflows/*@<sha>`)
for repositories with `actions_enabled == true` and `sync_workflows == true`.

Every other caller template in `templates/workflows/` is **opt-in**:
sync-fleet never copies it, but once you install the caller manually,
sync-fleet keeps its reusable-workflow pin current on later syncs. The four
managed callers (`hygiene.yml`, `ocr.yml`, `dead-code-and-deps.yml`,
`code-quality.yml`) are re-bootstrapped automatically when missing; every
other installed caller is never recreated after deletion, which stays a
manual change. Each
template ships with a header comment marking it managed or opt-in, and a
deliberately unresolvable pin — an all-zero placeholder SHA (`@0000...`), or
(triage only) a pre-merge
`main` SHA that predates the reusable workflow so a caller left on it cannot
resolve. The catalog below covers the caller templates, including the
two managed ones;
`triage` additionally has full protocol documentation in
[`docs/triage.md`](triage.md).

## Installing an opt-in caller

1. Copy the template: `cp templates/workflows/<name>.yml <repo>/.github/workflows/<name>.yml`.
2. Replace **every** placeholder `uses:` pin (all-zero `@0000...`, or the
   pre-merge `main` SHA in `triage.yml` — see [`docs/triage.md`](triage.md))
   with the full 40-hex commit SHA of the current `Heretek-AI/.github` `main`
   (`git rev-parse HEAD` on `main`) — never a branch, never a tag. Triage
   callers have five pins (issue, pull request, CI, slash command, sweep).
3. Add the secrets/variables the reusable workflow needs (see table below).
4. Open a pull request and review it like any other workflow change. Do not add
   a check that is red by design on forks (triage, secfoo-audit) to required
   status checks.
5. After merge, later fleet syncs rewrite the reusable-workflow pin in place.
   Deleting an opt-in caller is a manual change; sync-fleet never recreates
   it (managed callers are re-bootstrapped automatically when missing).

## Catalog

| Caller (`templates/workflows/`) | Reusable workflow | Needs | Notes |
| --- | --- | --- | --- |
| `checks.yml` | `.github/workflows/checks.yml` | None | Every check that must pass before a merge, plus one **Required** result for the ruleset. All blocking. Merge it into the repository's own `ci.yml`. Guide: [`docs/required-checks.md`](required-checks.md). |
| `proxmox-test.yml` | `.github/workflows/proxmox-test.yml` | A test script in the repository | Runs the script on a clean, throwaway Proxmox VE on GitHub's own machines. Guide: [`docs/proxmox-test.md`](proxmox-test.md). |
| `triage.yml` | `.github/workflows/triage.yml` | Labels from `labels.json` (`bash scripts/sync-labels.sh --update <repo>`); org `LLM_BASE_URL` / `LLM_MODEL` vars and `LLM_API_KEY` secret readable by the repo | Agent-assisted triage (issues, PRs, CI failures, `/triage`, daily sweep). Triggers include `pull_request_target` and `workflow_run`; the reusable workflow never checks out PR code. Full protocol in [`docs/triage.md`](triage.md). Pilot: `mo-vidia`. |
| `secrets.yml` | `.github/workflows/secrets.yml` | None (uses `GITHUB_TOKEN` + SARIF) | Gitleaks + TruffleHog OSS secret scanning, advisory by default. Push, pull request, weekly schedule, workflow dispatch. |
| `security-scan.yml` | `.github/workflows/security-scan.yml` | None (uses `GITHUB_TOKEN` + SARIF) | Deterministic Trivy filesystem scan (`vuln,misconfig,secret`) with SARIF upload to code scanning. |
| `sast-semgrep.yml` | `.github/workflows/sast-semgrep.yml` | None by default | Deterministic Semgrep CE multi-language SAST with SARIF upload. Supports custom rule packs (e.g. `0xdea/semgrep-rules` for C/C++ repos). |
| `code-quality.yml` | `.github/workflows/code-quality.yml` | None | Deterministic `aislop` scan catching AI-agent anti-patterns with zero runtime LLM usage. Caller is **fleet-managed** (bootstrapped and refreshed by `scripts/sync-fleet.sh`), advisory by default. |
| `dead-code-and-deps.yml` | `.github/workflows/dead-code-and-deps.yml` | None (uses `GITHUB_TOKEN` + optional SARIF); optional `DEAD_CODE_BLOCKING` repo variable (`'true'` fails the run with no workflow edit) | Deterministic dead-code and dependency-hygiene scan across stacks (`deptry` + `skylos` for Python, `fallow` for JS/TS, `cargo-machete` + `cargo-deny` for Rust, `gdstyle` + `godot-dead-code` for Godot when `project.godot` exists — Godot stays advisory-only, `govulncheck` + `deadcode` for Go when `go.mod` exists). Caller is **fleet-managed**, advisory by default. |
| `coverage.yml` | `.github/workflows/coverage.yml` | Optional `CODECOV_TOKEN` / `QLTY_COVERAGE_TOKEN` secrets (OIDC `id-token: write` preferred; public repos may need no token) | Dual-upload coverage (Codecov + Qlty Cloud) with artifact fallback. Generates LCOV/XML per stack (`pytest-cov`, `bun`/`node --test`, `cargo-llvm-cov`, `go test -coverprofile`), advisory by default. |
| `secfoo-audit.yml` | `.github/workflows/secfoo-audit.yml` | Org `LLM_*` variables/secrets (`LLM_API_KEY` / `OCR_LLM_TOKEN`) readable by the repo | Manual (`workflow_dispatch`) or scheduled BYOK AI security audit with SARIF upload. Excludes fork PRs and `chore/sync-org-standards` PRs. |
| `osv-scanner.yml` | `.github/workflows/osv-scanner-reusable.yml` | None (uses `GITHUB_TOKEN` + SARIF) | Google OSV-Scanner dependency vulnerability scan with SARIF upload. Weekly schedule plus push/PR. |
| `scorecard.yml` | `.github/workflows/scorecard.yml` | None (uses `GITHUB_TOKEN` + SARIF) | OpenSSF Scorecard supply-chain health scan with SARIF upload. |
| `docs-lint.yml` | `.github/workflows/docs-lint.yml` | None | Markdown lint (markdownlint-cli2), prose lint (vale), and link checking (lychee). Push, pull request, weekly schedule. |
| `release-sbom.yml` | (caller-owned jobs) | Release signing identity (cosign keyless via GitHub OIDC; no long-lived secret) | SBOM generation, provenance attestation, and keyless cosign signing. Runs **only** on `release: [published]` — no `pull_request` trigger anywhere in the chain, so the signing identity never mints per-PR. |

## Relationship to fleet sync

- Installing an opt-in caller is always a deliberate per-repository change,
  including for Tier 1 repositories. The four managed callers (`hygiene.yml`,
  `ocr.yml`, `dead-code-and-deps.yml`, `code-quality.yml`) are seeded
  automatically instead.
- Repositories with `sync_workflows: false` (currently `ProxmoxVE`) never get
  workflow sync or pin bumps; an opt-in caller there would freeze on its
  installed pin. Do not install opt-in callers on upstream-tracking forks.
- The installer (`hygiene.yml` / `ocr.yml` / `dead-code-and-deps.yml` /
  `code-quality.yml` refresh rules, insecure-trigger
  detection, marker gates) is documented in
  [`docs/organization-governance.md`](organization-governance.md) §4 and
  [`README.md`](../README.md) §2.
