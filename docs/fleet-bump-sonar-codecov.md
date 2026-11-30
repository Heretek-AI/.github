# Fleet walkthrough: SonarCloud org bind + Codecov tokenless-first (deferred pilot)

Status: **walkthrough only — not enabled fleet-wide yet**. No workflow ships in
this bump for SonarCloud or Codecov; no required-check change. When the pilot
lands, both scanners stay **non-blocking/advisory** until calibrated, per
`docs/organization-governance.md` §4 ("Third-party scanners … kept
non-blocking/advisory unless explicitly required in a Tier 1 repository's
ruleset").

## 1. SonarCloud org bind (Tier-1 pilot)

1. **Bind the org in SonarCloud UI.** Create/confirm the `Heretek-AI`
   organization in SonarCloud, install the `sonarqubecloud` GitHub App scoped
   to the Tier-1 pilot repos only (see §4 UI checklist: review
   `sonarqubecloud` for unnecessary scope).
2. **Add the org secret.** Create org secret `SONAR_TOKEN`
   (`selected` visibility: Tier-1 pilot repos only). Per-repo variables are
   not needed; any pilot repo that must override stays listed in
   `fleet-manifest.json` `secret_exceptions` (same convention as
   `homebrew-tap` / `ProxmoxVE` in §2) so `scripts/audit_org.py` stays green.
3. **Caller workflow (pilot repos only).** New reusable caller pinned by SHA:
   - Action: `SonarSource/sonarqube-scan-action@v7.2.1` (SHA-pin the tag via
     `scripts/sync-fleet.sh`; Dependabot bumps weekly with the 7-day
     cooldown — never hand-pin only some repos).
   - `runs-on: ubuntu-latest`. `resolve-runner.yml` (`stx-halo`) is reserved
     for heavy jobs (Bun/CM/Godot builds); analysis jobs stay on
     `ubuntu-latest` unless a pilot repo already opts into
     `self_hosted_runner: true`.
   - `continue-on-error: true` + warning annotation (same pattern as
     `ocr-review.yml`); SARIF upload to Code Scanning where the plan covers
     it. Never add to `templates/rulesets/tier1-main.json`
     `required_status_checks` during the pilot (sole check stays
     `hygiene / No machine-local paths`).
4. **Allowlist:** already covered — `SonarSource/sonarqube-scan-action@*` is
   in `org-actions-allowlist.json` (`allowed_actions=selected`,
   `sha_pinning_required: true`).

## 2. Codecov tokenless-first (pilot)

1. **Public repos first, no token.** Use `codecov/codecov-action@v7.1.1`
   (Sep 17) tokenless on public repos — no secret required. Keep the upload
   step `continue-on-error: true` / advisory; failures must not fail the job
   while calibrating across stack profiles.
2. **Private repos only if needed.** If a private pilot repo (or a public
   repo whose coverage upload needs authentication) requires it, create org
   secret `CODECOV_TOKEN` (`selected`: that repo only) and list it in that
   repo's `secret_exceptions`. Do not grant `all`.
3. **Coverage floor deferred.** Per-profile coverage-upload floors (which
   repos must upload, minimum thresholds) are **deferred** — this walkthrough
   sets no thresholds and adds no required check. Calibrate from pilot upload
   data first.
4. **Allowlist:** already covered — `codecov/codecov-action@*` is in
   `org-actions-allowlist.json`. Same SHA-pin + Dependabot-weekly discipline
   as §1; `runs-on: ubuntu-latest`; no `resolve-runner` unless the coverage
   job is already heavy.

## 3. Pinning, Dependabot, and required checks (both)

- **SHA-pin everything.** Org policy `sha_pinning_required: true`; every
  `uses:` ref is a full 40-char SHA. `scripts/sync-fleet.sh` resolves tags
  via `git ls-remote` inside `pin_workflow_actions()` and rewrites
  third-party refs (plus the `Heretek-AI/.github/.github/workflows/<wf>.yml@<sha>`
  reusable pins and matching `tooling_ref: <sha>` triage caller pins
  alongside it). Dependabot bumps tags weekly; the sync rewrites them to SHAs
  fleet-wide.
- **No required-check change yet.** `templates/rulesets/tier1-main.json` keeps
  the single required check `hygiene / No machine-local paths`
  (zero-bypass, PR-only). SonarCloud/Codecov stay out of
  `required_status_checks` until a follow-up explicitly promotes them after
  pilot calibration.

## 4. Fleet gate status (this bump, for the verifier)

- `templates/rulesets/tier1-main.json`: sole required check is
  `hygiene / No machine-local paths` — unchanged.
- `zizmor@1.33.1 --min-severity high` green over `.` (CI + Lefthook +
  skills all reference `1.33.1`).
- `scripts/sync-fleet.sh` SHA-rewrite intact: `pin_workflow_actions()`
  (tag → `git ls-remote` → full-SHA rewrite with `# <tag>` comment, refuse PR
  on unresolvable refs) plus the `tooling_ref:` / reusable-workflow `@<sha>`
  rewrite loop. No change needed; cited, not modified.
