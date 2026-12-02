# Fleet Tooling Modernization Report (November 2026 Baseline)

This report documents the gap analysis, live November 2026 open-source tooling evaluation, and three-layer upgrade architecture for `Heretek-AI/.github` across **Claude Code Hooks**, **Lefthook v2**, and **GitHub Actions Reusable Workflows**.

## 1. Current vs. Proposed Matrix

### By Stack and Execution Layer

| Stack Profile | Layer | Current Baseline (`b1bce86a`) | Proposed Upgrade (Nov 2026) |
| --- | --- | --- | --- |
| **Universal** (all repos) | Claude Code Hooks | None | `PreToolUse` (`Bash` destructive command guard + `Edit\|Write` sensitive/managed file guard), `PostToolUse` (`Edit\|Write` instant format/lint + local-path warning), `Stop` (lightweight diff hygiene check with `stop_hook_active` guard) |
| **Universal** | Lefthook `pre-commit` | `no-local-paths`, `gitleaks`, `json-validate`, `shellcheck`, `workflow-audit` (`actionlint` + `zizmor`) | + `typos` (staged-file spell check), `rumdl` (staged-file Markdown lint), `toml-format` (`tombi` with `taplo` fallback) |
| **Universal** | GitHub Actions CI | `hygiene.yml` (`local-paths` + `zizmor@1.33.1`), `secrets.yml`, `security-scan.yml`, `sast-semgrep.yml`, `code-quality.yml` (`aislop@0.23.0`), `osv-scanner-reusable.yml`, `docs-lint.yml` | + optional `check_typos` in `hygiene.yml` (`uvx typos@1.52.2`), + new reusable `dead-code-and-deps.yml` |
| **`python-uv`** | Claude Code `PostToolUse` | None | Targeted `ruff check --fix` + `ruff format` on edited `.py`/`.pyi` files |
| **`python-uv`** | Lefthook `pre-commit` | `ruff check --fix`, `ruff format`, `taplo fmt`, universal checks | Upgrade `taplo` -> `tombi` (with `taplo` fallback), add `typos` + `rumdl`, expand `templates/configs/ruff.toml` (`C90`, `PERF`, `PIE`, `PT`) |
| **`python-uv`** | Lefthook `pre-push` | `uv lock --check`, `ty check`, `tach check` (advisory) | + `deptry` (unused/missing/transitive deps) + `skylos` (advisory dead-code scan) |
| **`python-uv`** | GitHub Actions CI | `code-quality.yml`, `sast-semgrep.yml`, `osv-scanner` | + `dead-code-and-deps.yml` (`deptry@0.25.1` + `skylos@4.47.0` with SARIF upload) |
| **`bun-biome`** | Claude Code `PostToolUse` | None | Targeted `biome check --write` on edited JS/TS/JSON/CSS files |
| **`bun-biome`** | Lefthook `pre-commit` | `biome check --write`, universal checks | + `typos`, `rumdl`; tighten `templates/configs/biome.jsonc` (`noDebugger`, `noConsole` warn, complexity) |
| **`bun-biome`** | Lefthook `pre-push` | `bun test`, `fallow health --score` (advisory) | Keep `bun test` + `fallow health --score` (advisory) |
| **`bun-biome`** | GitHub Actions CI | `code-quality.yml`, `osv-scanner` | + `dead-code-and-deps.yml` (`npx fallow@3.50.0` dead code, unused deps, duplication, complexity) |
| **`node-zerodep`** | Claude Code `PostToolUse` | None | Targeted `node --check` on edited JS/MJS/CJS files + JSON validation |
| **`node-zerodep`** | Lefthook `pre-commit` | `node --check`, `json-validate`, universal checks | + `typos`, `rumdl` |
| **`node-zerodep`** | Lefthook `pre-push` | `node --test`, `fallow health --score` (advisory) | Keep `node --test` + `fallow health --score` (advisory) |
| **`rust-cargo`** | Claude Code `PostToolUse` | None | Targeted `rustfmt` on edited `.rs` files |
| **`rust-cargo`** | Lefthook `pre-commit` | `cargo fmt --all -- --check`, universal checks | + `toml-format` (`tombi`/`taplo`), `typos`, `rumdl` |
| **`rust-cargo`** | Lefthook `pre-push` | `cargo clippy --all-targets -- -D warnings`, `cargo test` | + `cargo machete` (advisory unused deps) + `cargo deny check` (advisory advisories/licenses/bans) |
| **`rust-cargo`** | GitHub Actions CI | `security-scan.yml`, `osv-scanner` | + `dead-code-and-deps.yml` (Rust job: `cargo-machete` + `cargo-deny` when `Cargo.toml` exists) |
| **`cpp-cmake`** | Claude Code `PostToolUse` | None | Targeted `clang-format -i` on edited C/C++ files |
| **`cpp-cmake`** | Lefthook `pre-commit` | `clang-format --dry-run --Werror`, universal checks | + `typos`, `rumdl` |
| **`cpp-cmake`** | Lefthook `pre-push` | None | + `cppcheck` (advisory static analysis) + `clang-tidy` (when `compile_commands.json` exists) |
| **`godot-gdscript`** | Claude Code `PostToolUse` | None | Targeted `gdformat` (or `gdscript-formatter`) on edited `.gd` files |
| **`godot-gdscript`** | Lefthook `pre-commit` | `gdlint`, `gdformat --check`, universal checks | + fallback/support for `gdscript-formatter` (`GDQuest/GDScript-formatter`), + `typos`, `rumdl` |

---

## 2. Live 2026 Tool Evaluation Table

Every tool below was verified against upstream GitHub releases and package registries as of November 2026.

| Tool | Repository | Latest 2026 Activity | License | Purpose | Speed Profile | Rationale Over Alternatives |
| --- | --- | --- | --- | --- | --- | --- |
| **Ruff** | [astral-sh/ruff](https://github.com/astral-sh/ruff) | Nov 19, 2026 | MIT | Python linter & formatter | Sub-100ms (staged) | Industry-standard Rust Python linter/formatter; replaces Flake8/Black/isort/Bandit subsets in one binary |
| **ty** | [astral-sh/ty](https://github.com/astral-sh/ty) | Nov 30, 2026 | MIT | Python type checker | Sub-second | 10–100x faster than mypy/Pyright; native Astral ecosystem alignment with `uv` and `ruff` |
| **deptry** | [osprey-oss/deptry](https://github.com/osprey-oss/deptry) | v0.25.1 (Mar 18, 2026) | MIT | Python unused/missing/transitive dep checker | < 1s | Rust-accelerated, reads `.gitignore` and `pyproject.toml`, zero config needed, runs via `uvx` |
| **Skylos** | [duriantaco/skylos](https://github.com/duriantaco/skylos) | v4.47.0 (Nov 30, 2026) | Apache-2.0 | Python dead code & quality scanner | 1–3s | Lower false-positive rate than `vulture` on Flask/FastAPI/Django; Apache-2.0 (unlike AGPL `deadcode`); native SARIF export |
| **Tach** | [tach-org/tach](https://github.com/tach-org/tach) | v0.35.3 (Oct 6, 2026) | MIT | Python module boundary & cycle enforcement | < 1s | Written in Rust; enforces declared module interfaces and acyclic dependency graphs |
| **Biome** | [biomejs/biome](https://github.com/biomejs/biome) | v2.5+ (Nov 25, 2026) | MIT / Apache-2.0 | JS/TS/JSON/CSS formatter & linter | Sub-100ms (staged) | Single Rust binary replacing ESLint + Prettier with type-aware rules; already fleet standard for `bun-biome` |
| **Fallow** | [fallow-rs/fallow](https://github.com/fallow-rs/fallow) | v3.50.0 (Nov 29, 2026) | MIT | JS/TS dead code, unused deps, duplication, complexity | Sub-second (< 3s on 20k files) | 10–36x faster than `knip` using Oxc parser + Rayon; zero config; handles dead code + complexity + duplication in one graph |
| **cargo-deny** | [EmbarkStudios/cargo-deny](https://github.com/EmbarkStudios/cargo-deny) | Nov 17, 2026 | MIT / Apache-2.0 | Rust advisory, license, ban & build-script audit | 1–5s | Essential Rust supply-chain gate (especially given Nov 2026 crates.io malware advisories); supersedes standalone `cargo-audit` for policy |
| **cargo-machete** | [bnjbvr/cargo-machete](https://github.com/bnjbvr/cargo-machete) | Active (MIT) | MIT | Fast unused Rust dependency detector | < 1s | Orders of magnitude faster than `cargo-udeps` (no nightly compiler or full rebuild required) |
| **Tombi** | [tombi-toml/tombi](https://github.com/tombi-toml/tombi) | v1.11.3 (Nov 16, 2026) | MIT | Rust TOML formatter, linter & LSP | Sub-100ms | Actively maintained 2026 successor to stalled `taplo`; hooks prefer `tombi format` and fall back to `taplo fmt` |
| **Cppcheck** | [cppcheck-opensource/cppcheck](https://github.com/cppcheck-opensource/cppcheck) | v2.22.0 (2026) | GPL-3.0 | C/C++ static analysis | 2–10s | Catches memory leaks, UB, and unused functions without requiring a full Clang AST build |
| **GDScript-formatter** | [GDQuest/GDScript-formatter](https://github.com/GDQuest/GDScript-formatter) | Active 2026 | MIT | Fast tree-sitter GDScript formatter & linter | Sub-100ms | Fast native binary for Godot 4; paired with `gdtoolkit` (`gdlint`/`gdformat`) fallback for existing setups |
| **typos** | [crate-ci/typos](https://github.com/crate-ci/typos) | v1.52.2 (Nov 2026) | MIT / Apache-2.0 | Low-false-positive source code spell checker | Sub-100ms | Written in Rust; tuned specifically for source identifiers; runs locally and via `uvx typos@1.52.2` |
| **rumdl** | [rvben/rumdl](https://github.com/rvben/rumdl) | v0.3.0+ (Nov 29, 2026) | MIT | Fast Rust Markdown linter & formatter (90 rules) | Sub-100ms | Drop-in Rust alternative to Node-based `markdownlint-cli2` for sub-second local hooks; runs via `uvx` or native binary |
| **zizmor** | [zizmorcore/zizmor](https://github.com/zizmorcore/zizmor) | v1.33.1 (Nov 22, 2026) | MIT | GitHub Actions & Dependabot static security analysis | Sub-second | Already pinned at `1.33.1` in `hygiene.yml`; catches template injection, unpinned actions, dangerous triggers |
| **actionlint** | [rhysd/actionlint](https://github.com/rhysd/actionlint) | v1.7.12 (Mar 30, 2026) | MIT | GitHub Actions workflow syntax & expression checker | Sub-second | Complements `zizmor` by validating workflow schema, runner labels, and shellcheck inside `run:` blocks |

---

## 3. Claude Code Hooks Sync Design

Based on the [Claude Code Hooks Reference](https://code.claude.com/docs/en/hooks) (verified December 2026):

### Directory & Template Layout

```text
templates/claude/
├── hooks/
│   ├── pre-bash-guard.sh       # PreToolUse (Bash): blocks destructive shell/git commands (exit 2)
│   ├── pre-edit-guard.sh       # PreToolUse (Edit|Write): blocks edits to secrets, .env, .git, fleet-managed files (exit 2)
│   ├── post-edit-format.sh     # PostToolUse (Edit|Write): fast stack-aware auto-format/lint + local-path warning
│   └── stop-verify-gate.sh     # Stop: lightweight diff hygiene check (respects stop_hook_active to prevent loops)
└── settings/
    ├── bun-biome.json
    ├── cpp-cmake.json
    ├── godot-gdscript.json
    ├── node-zerodep.json
    ├── python-uv.json
    ├── rust-cargo.json
    └── universal.json
```

### Schema & Exit Code Semantics

- `.claude/settings.json` uses the three-level `hooks.<Event>[].{matcher, hooks: [{type: "command", command: "${CLAUDE_PROJECT_DIR}/.claude/hooks/<script>.sh", timeout: <sec>}]}` structure.
- **Blocking security guards** (`pre-bash-guard.sh`, `pre-edit-guard.sh`) exit **`2`** with an explicit reason on `stderr` so Claude Code deterministically blocks the tool call and surfaces the explanation to the model. They parse stdin JSON with `jq` and fall back to `python3` so a missing `jq` binary never silently bypasses security checks (failing closed with exit `2` if neither parser is available).
- **Formatting & hygiene hooks** (`post-edit-format.sh`, `stop-verify-gate.sh`) gracefully degrade (exit `0` with no disruption) when an optional language formatter is absent locally, ensuring no developer session is ever bricked.
- **`Stop` loop protection**: `stop-verify-gate.sh` inspects `.stop_hook_active` in the stdin JSON payload and exits `0` immediately when `true`, preventing infinite stop-hook loops.

### Fleet Sync Integration (`scripts/sync-fleet.sh` & `fleet-manifest.json`)

- Each profile in `fleet-manifest.json` declares `claude_settings_template` (`templates/claude/settings/<profile>.json`) and `sync_claude_hooks: true`.
- `scripts/sync-fleet.sh`:
  1. Copies `templates/claude/hooks/*.sh` into `$clone_dir/.claude/hooks/` and sets `chmod +x`.
  2. Seeds `$clone_dir/.claude/settings.json` if missing, or refreshes it if it carries the `Managed by Heretek-AI/.github fleet-sync` marker (`_managed_by` key). Custom non-managed `.claude/settings.json` files are left untouched.
  3. **Never touches `.claude/settings.local.json`** and ensures `.claude/settings.local.json` is listed in `.gitignore` if not already ignored.
  4. Force-adds `.claude/settings.json` and `.claude/hooks` when committing if a repo's `.gitignore` ignores `.claude/`, matching the existing `.agents/skills` pattern.

---

## 4. Allowlist & Governance Impact

- **Zero new third-party GitHub Actions required**: All new CI checks execute via `uvx --no-build` (using the already-allowlisted and SHA-pinned `astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0`), pre-installed `npx` on `ubuntu-latest`, or `cargo`, and upload SARIF via the already-pinned `github/codeql-action/upload-sarif@38112626f97ac1fd7acf3df7ebca51f4677c1b38`.
- **`org-actions-allowlist.json`**: Remains unchanged and minimal — no new external publishers need to be added to the org's `allowed_actions=selected` policy.
- **Secrets & Permissions**: `dead-code-and-deps.yml` requires only `contents: read` and `security-events: write` (for optional SARIF upload); no org secrets or paid SaaS tokens are needed.
