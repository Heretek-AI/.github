# fleet-p1 summary

Implemented all R3 scope on branch `teamwork/fleet-sync-harden-20261130-fleet-p1`
(commit `81438fb`, DCO-signed, base P0 merge `e02d637` included, nothing of P0
reverted): wired `biome.jsonc`/`ruff.toml` per-profile seeding into
`sync-fleet.sh` (+ manifest keys) instead of deleting the orphan templates;
chose the document-as-opt-in path for the 10 unwired workflow callers (new
`docs/opt-in-workflows.md` + `OPT-IN` template headers + README/governance/
triage cross-links, no `sync_workflows_extra[]` array); marker-gated
`.editorconfig`/`.gitattributes` like `.coderabbit.yaml`; pin failures now
restore only workflow files and still commit safe files with a `pin_note` in
the PR body (never `checkout -- .`); symlink repair (`-L` + readlink check,
real files untouched); tightened the `.gitignore` negation gate to top-level
only; empty `--repo`/`--tier` values fail closed (exit 2). Verified:
shellcheck (all scripts), `jq empty` (manifest+labels), `audit_org.py`
(executed; strict FAIL is pre-existing live allowlist drift, untouched by P1),
zizmor 1.33.1 (no findings), triage node tests (172 pass), validate-skills,
plus functional simulations of every new gate. Mid-work I caught and fixed a
whitespace-only whole-file rewrite of `sync-fleet.sh` (restored HEAD, re-applied
as a minimal 79+/18- diff). Verifier should re-check: the `git clean -f`
scoping on pin failure, ruff-vs-pyproject precedence choice, and confirm the
live allowlist drift finding is out of P1 scope.
