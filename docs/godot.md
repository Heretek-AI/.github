# Godot / GDScript toolchain (fleet profile `godot-gdscript`)

Fleet standard for Godot 4.x repositories. TAT-2 (`Heretek-AI/TAT-2`,
Godot 4.7.2) is the pilot repo; every gate below ships advisory first and
only ratchets to blocking once the repo baseline is clean.

## Standard: gdstyle (lint + format)

- [`atelico/gdstyle`](https://github.com/atelico/gdstyle) **0.8.0** (58 rules)
  is the fleet GDScript standard: `gdstyle check` for lint,
  `gdstyle fmt --check` / `gdstyle fmt` for format.
- Verified behavior (re-verify with `gdstyle --help`, `gdstyle check --help`):
  - `gdstyle check` exits **0 with warnings**, **1 only on errors** — no
    `--max-warnings` tuning needed. TAT-2's baseline (274 files,
    ~11.6k warnings, 0 errors) therefore passes the lint half of
    `gdscript-lint` while staying advisory.
  - `gdstyle fmt --check` exits **1 on any format drift** (0 when clean),
    exactly like the `gdformat --check` it replaces. TAT-2 currently has
    ~260 files with format drift, so syncing repos must run `gdstyle fmt`
    first or the format half will fail on touched files.
  - `--format json` is supported (`--format text|json`); JSON findings carry
    `rule`, `message`, `severity`, `span`, `file`.
- Install pin (same as PR #60): `cargo install --locked gdstyle@0.8.0`.

## Fallbacks (kept, not preferred)

- GDQuest [`GDScript-formatter`](https://github.com/GDQuest/GDScript-formatter)
  is the optional formatter fallback (`--check` supported, incl. `--safe`).
- [`gdtoolkit`](https://github.com/Scony/godot-gdscript-toolkit)
  (`gdlint`/`gdformat`) stays only as a last-resort fallback for hosts
  without gdstyle. The Lefthook `gdscript-lint` job and the Claude
  `post-edit-format.sh` `*.gd` case both try
  `gdstyle` → `gdformat`/`gdscript-formatter` in that order and degrade with
  `|| true` / WARN-plus-skip so a thin workstation can still commit.

## Advisory TAT-2-only pilots (not fleet gates)

### godot-dead-code

- [`wozniakpl/godot-dead-code-finder`](https://github.com/wozniakpl/godot-dead-code-finder)
  **v1.1.1**, verified locally after installing from the PR #60 pin:
  `cargo install --git https://github.com/wozniakpl/godot-dead-code-finder --rev 39a147f01a0409254052ae7b37ad9e3499d3b2d6 # v1.1.1`
  reports `godot-dead-code 1.1.1`.
- Verified flags: `-q/--quiet` exits 1 with no output when unused or
  test-only functions are found; `--test-dir <DIR>` is repeatable
  (defaults: `tests/`, `test/`, `*_test.gd`, `test_*.gd`; `--tests-dir` is an
  alias); default excludes are `**/addons`. A probe (one unused function)
  exited 1 silently under `-q`, as expected.
- Lefthook `pre-push` runs `godot-dead-code -q .` only when the binary is
  installed **and** a repo-root `project.godot` exists; findings are advisory.
  Known layout caveat: TAT-2 keeps its project at `game/project.godot`, so the
  stock template skips there until the TAT-2 follow-up PR adapts the path.

### gdUnit4 tests

- Test runner is the addon's own script: `addons/gdUnit4/runtest.sh`
  (confirmed present in `godot-gdunit-labs/gdUnit4`), driven headless as
  `./addons/gdUnit4/runtest.sh --headless --audio-driver Dummy --continue --add <path>`
  (invocation confirmed from the `gdUnit4-action` runner source,
  `.gdunit4_action/unit-test/index.js`). Underneath it runs
  `godot --path . -s -d --remote-debug tcp://127.0.0.1:0 res://addons/gdUnit4/bin/GdUnitCmdTool.gd`
  with `GODOT_BIN` (env or `--godot_binary`) pointing at the engine.
  Exit codes: 0 success, 100 error, 101 warnings, 103 headless-unsupported,
  104 version-unsupported, 444 abnormal termination.
- Deviations from the plan recorded here: the CLI runner command **is**
  confirmed (see above), so the Lefthook `pre-push` `gdunit4` job is included
  rather than skipped — but it passes `--add res://tests` / `res://test`
  only for suite dirs that exist, and skips with WARN when none does, because
  the runner scans **only** `--add` paths (verified in
  `GdUnitTestCIRunner.gd`: an empty `_included_tests` discovers zero suites —
  a bare run would be a vacuous pass).
- Headless runs need gdUnit4 **v7+** (v6 needs `--ignoreHeadlessMode`); the job
  does not pass version-specific flags, so on v6 it fails advisory and the
  WARN output tells the repo to upgrade. Requires `godot` on `PATH`
  (TAT-2 drives the engine via `tools/godot`, not `PATH`, so the stock job
  skips there until the TAT-2 follow-up PR wires `GODOT_BIN`).

### gdUnit4-coverage (TAT-2 follow-up PR, not this repo)

- Recipe: [`gdUnit4-coverage` EXAMPLES.md](https://github.com/godot-gdunit-labs/gdUnit4-coverage/blob/main/docs/EXAMPLES.md)
  (fetched via `gh api`), requirements from its INSTALLATION.md:
  **Godot 4.7+** (4.7.2 / 4.8-rc1), **gdUnit4 v6.2.3+**, a **patched `gdcov`**
  runner whose **minor version matches the project exactly**, LCOV export,
  **Linux x86_64** on CI. TAT-2's `tools/godot` pins
  `4.7.2.stable.official.ed1daf0bf`, which satisfies the minor requirement.
- Coverage needs the gdcov runner, not stock Godot; test runs end with
  `-- --gdunit4-coverage`, cannot take `--headless` (gdUnit4 refuses it), and
  run under `xvfb` on Linux CI. There is **no Marketplace action** for it yet
  (EXAMPLES.md: "set it up as its own workflow steps ... a dedicated action to
  simplify this is planned").
- TAT-2 plan (separate PR in that repo, after this merges and syncs): install
  gdUnit4 + gdcov per the recipe, produce an LCOV tracefile, publish it as a
  workflow artifact first. No coverage threshold yet; Codecov upload is a
  follow-up (`codecov/codecov-action` is already in
  `org-actions-allowlist.json`).

## Explicit rejections

- **`tree-sitter-gdscript`**: rejected as a gate. It is a grammar library, not
  a linter/formatter; GDScript-formatter already embeds a tree-sitter grammar.
- **`gdUnit4-action` (`godot-gdunit-labs/gdUnit4-action`)**: rejected for now.
  It is not in `org-actions-allowlist.json`, and adding actions requires
  `scripts/harden-org.sh` plus an allowlist PR — out of scope for this
  milestone. Revisit if the TAT-2 pilot wants CI test runs instead of local
  pre-push runs.
