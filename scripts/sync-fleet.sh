#!/usr/bin/env bash
# Propagate standardized Agent Skills, Lefthook v2 configs, .editorconfig,
# .coderabbit.yaml, org-managed hygiene/OCR/dead-code/quality workflow
# callers, workflow/action SHA pins, and labels from Heretek-AI/.github to
# target repositories via idempotent DCO-signed PRs.
# Repositories that track an upstream project can set `sync_workflows: false`
# in fleet-manifest.json to keep upstream workflow files untouched.
#
# Usage:
#   scripts/sync-fleet.sh [--dry-run] [--repo <repo-name>] [--tier <1|2>]
#
# FORKS (limited active-fork sync design): entries under `forks[]` in
# fleet-manifest.json (currently heretek-control-core as a reference fork, and
# OmniRoute / openrig as active forks) are NEVER file-synced by this script —
# the main loop below iterates `.repositories[]` only. Forks receive org custom
# properties only (tier=fork, managed_by=manual via
# scripts/sync-custom-properties.sh). File sync to a fork requires an explicit
# opt-in (a `repositories[]` entry or a dedicated opt-in flag), never a
# default. See fleet-manifest.json `_forks_design` and
# docs/organization-governance.md §3.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
manifest="$root/fleet-manifest.json"
dry_run=false
filter_repo=""
filter_tier=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      dry_run=true
      shift
      ;;
    --repo)
      if [ $# -ge 2 ] && [ -n "${2:-}" ]; then
        filter_repo="${2:-}"
        shift 2
      else
        echo "usage: $0 [--dry-run] [--repo <repo-name>] [--tier <1|2>]" >&2
        exit 2
      fi
      ;;
    --tier)
      if [ $# -ge 2 ] && [ -n "${2:-}" ]; then
        filter_tier="${2:-}"
        shift 2
      else
        echo "usage: $0 [--dry-run] [--repo <repo-name>] [--tier <1|2>]" >&2
        exit 2
      fi
      ;;
    *)
      echo "usage: $0 [--dry-run] [--repo <repo-name>] [--tier <1|2>]" >&2
      exit 2
      ;;
  esac
done

# Validate filters up front: --tier accepts only 1|2, and --repo must name a
# repository present in fleet-manifest.json. Invalid filters fail fast with
# usage instead of silently syncing nothing. Empty values (--repo "" /
# --tier "") are rejected by the parser above, so they can never fall through
# to an unfiltered full-fleet run.
if [ -n "$filter_tier" ] && [ "$filter_tier" != "1" ] && [ "$filter_tier" != "2" ]; then
  echo "usage: $0 [--dry-run] [--repo <repo-name>] [--tier <1|2>]" >&2
  echo "error: --tier must be 1 or 2 (got '$filter_tier')" >&2
  exit 2
fi

if [ -n "$filter_repo" ] && ! jq -e --arg r "$filter_repo" \
  '.repositories[] | select(.name == $r)' "$manifest" >/dev/null; then
  echo "error: --repo '$filter_repo' matches no repository in fleet-manifest.json" >&2
  exit 1
fi

org="$(jq -r '.organization' "$manifest")"
sync_branch="$(jq -r '.sync_branch' "$manifest")"
source_sha="$(git -C "$root" rev-parse HEAD)"
short_sha="$(git -C "$root" rev-parse --short HEAD)"

# Load the Actions allowlist once per run for the pin cross-check inside
# pin_workflow_actions(). Failing closed here (exit 2): without the allowlist
# the cross-check cannot prove coverage, so no pinning run may proceed.
if ! _allowlist_github_owned="$(jq -r '.github_owned_allowed // false' "$root/org-actions-allowlist.json")" ||
  ! mapfile -t _allowlist_patterns < <(jq -r '.patterns_allowed[]' "$root/org-actions-allowlist.json") ||
  [ "${#_allowlist_patterns[@]}" -eq 0 ]; then
  echo "error: could not load org-actions-allowlist.json patterns; refusing to pin" >&2
  exit 2
fi
# Validate allowlist entry shape up front: every entry must be an
# `owner/repo@*` pin-pattern or an `owner/*` repo-path glob. Anything else
# (multiple `@`, stray whitespace) would parse ambiguously against the
# `owner/repo@ref` grammar enforced below, so fail closed here.
for _allowlist_entry in "${_allowlist_patterns[@]}"; do
  if [[ ! "$_allowlist_entry" =~ ^[^@[:space:]]+(@\*|/\*)$ ]]; then
    echo "error: malformed patterns_allowed entry '$_allowlist_entry' (expected 'owner/repo@*' or 'owner/*'); refusing to pin" >&2
    exit 2
  fi
done
unset _allowlist_entry

# Commit as the token owner. Rulesets may enable
# require_extra_approval_for_unattributed_changes; a synthetic bot identity
# makes org-sync PRs require an approval nobody can self-supply. Attributing
# the commits to the account that opens the PR keeps them mergeable.
sync_name="heretek-fleet-sync[bot]"
sync_email="heretek-fleet-sync[bot]@users.noreply.github.com"
if user_json="$(gh api user --jq '{login: .login, id: .id}' 2>/dev/null)"; then
  sync_login="$(jq -r '.login // empty' <<<"$user_json")"
  sync_id="$(jq -r '.id // empty' <<<"$user_json")"
  if [ -n "$sync_login" ] && [ -n "$sync_id" ]; then
    sync_name="$sync_login"
    sync_email="${sync_id}+${sync_login}@users.noreply.github.com"
  fi
fi
if [ "$sync_name" = "heretek-fleet-sync[bot]" ]; then
  echo "::warning::Could not resolve the token owner; org-sync commits stay unattributed and may require extra approval." >&2
fi

work_tmp="$(mktemp -d -t heretek-fleet-sync-XXXXXX)"
trap 'rm -rf "$work_tmp"' EXIT

# Shared SHA cache across ALL repositories in this run. pin_workflow_actions
# runs inside a command substitution (a subshell per repository), so in-memory
# associative arrays cannot propagate between repositories; the cache therefore
# lives in a per-run TSV file under $work_tmp. Only successful resolutions are
# cached: failures are retried in every repository (bounded 3 attempts each),
# so a transient DNS/network failure in one repository never poisons later
# ones. Branch refs resolve fresh on every run (minutes-long window), so a
# moved branch can never serve a stale SHA beyond the current run.
_pin_cache_file="$work_tmp/pin-sha-cache.tsv"
: >"$_pin_cache_file" || {
  echo "error: cannot create pin SHA cache; refusing to pin" >&2
  exit 2
}
# Look up a cached SHA for a `owner@ref` key (prints the SHA, exit 1 on miss).
_pin_cache_get() {
  awk -F'\t' -v k="$1" '$1 == k { print $2; exit }' "$_pin_cache_file"
}
# Record a successful resolution (key has no tabs/newlines: owner and ref come
# from the constrained `uses:` regex above).
_pin_cache_put() {
  printf '%s\t%s\n' "$1" "$2" >>"$_pin_cache_file"
}
# _allowlist_patterns / _allowlist_github_owned are loaded ONCE above (the
# single source of truth). They must NOT be re-initialised here: a second
# `_allowlist_patterns=()` wipe would make allowlist_allows() deny every
# owner (including actions/*) and silently downgrade pinning to
# safe-files-only PRs. Post-init assertion fails closed if the load broke.
if [ "${#_allowlist_patterns[@]}" -eq 0 ]; then
  echo "error: org-actions-allowlist.json patterns empty after load; refusing to pin" >&2
  exit 2
fi
if [ "$_allowlist_github_owned" != "true" ] && [ "$_allowlist_github_owned" != "false" ]; then
  echo "error: org-actions-allowlist.json github_owned_allowed is not a boolean; refusing to pin" >&2
  exit 2
fi

# Fail-closed allowlist gate: every third-party `owner/repo` pinned below
# must be covered by org-actions-allowlist.json. `actions/*` and `github/*`
# are covered by the `github_owned_allowed` creator class; every other owner
# needs an explicit `patterns_allowed` glob (matched with bash globbing, so
# `Homebrew/actions/*` covers any repo under that owner). Verified-creator
# actions have no offline creator signal, so they are NOT exempt here: they
# need an explicit pattern too. Uncovered owners fail closed (the caller
# restores workflow files and syncs safe files only).
allowlist_allows() {
  local owner_repo="$1"
  local owner="${owner_repo%%/*}"
  local pat base
  # The github-owned class mirrors `github_owned_allowed` in the canonical
  # file (which harden-org.sh PUTs verbatim to the API allowlist): it is org
  # policy, not an exemption invented here. The first class-based allowance
  # per repository is logged so reviewers can see which refs rode the class
  # rather than an explicit pattern.
  if [ "$_allowlist_github_owned" = "true" ]; then
    case "$owner" in
      actions | github)
        if [ "${_class_allowance_noticed:-false}" != true ]; then
          echo "::notice::Allowing $owner_repo via the github_owned_allowed class from org-actions-allowlist.json (not an explicit pattern)." >&2
          _class_allowance_noticed=true
        fi
        return 0
        ;;
    esac
  fi
  for pat in ${_allowlist_patterns[@]+"${_allowlist_patterns[@]}"}; do
    # Strip only a trailing literal `@*` suffix: entries are validated at
    # load to `owner/repo@*` or `owner/*` form, so no other `@` handling
    # (first-@, last-@) is ever ambiguous here.
    base="$pat"
    if [[ "$pat" == *'@*' ]]; then
      base="${pat%'@*'}"
    fi
    # Intentional glob match against allowlist patterns (may contain `*`).
    # shellcheck disable=SC2053
    if [[ "$owner_repo" == $base ]]; then
      return 0
    fi
    # A trailing `/*` also covers the repo itself: `Homebrew/actions/*`
    # must cover `uses: Homebrew/actions/<subpath>`, whose parsed
    # owner_repo is exactly `Homebrew/actions`.
    if [[ "$base" == */\* ]] && [[ "$owner_repo" == "${base%/\*}" ]]; then
      return 0
    fi
  done
  return 1
}

# Pass workflow `uses:` lines on stdin; exit 0 if any is an unpinned
# third-party ref. Mirrors pin_workflow_actions() skips (40-hex pins,
# local/composite/container targets, Heretek-AI/.github reusable refs), so
# the pin-failure restore below selects exactly the refs pinning could not
# converge. The Heretek-AI/.github exclusion is anchored to the `uses:`
# target (same skip semantics as the pinner): a mere mention in a comment
# never suppresses detection.
_wf_unpinned_refs() {
  tr -d "\"'" |
    grep -vE '@[0-9a-f]{40}([[:space:]#]|$)' |
    grep -vE 'uses:[[:space:]]*(\./|\$/|docker://)' |
    grep -vE 'uses:[[:space:]]*Heretek-AI/\.github(/|@)' |
    grep -qE '^[[:space:]]*(-[[:space:]]+)?uses:[^#]*@'
}

# True when a workflow file still contains unpinned third-party refs.
_wf_has_unpinned_refs() {
  grep -E '^[[:space:]]*(-[[:space:]]+)?uses:' "$1" 2>/dev/null | _wf_unpinned_refs
}

# Restore only still-unpinned lines of a workflow file from its pre-pin
# snapshot twin. Both files have identical line counts — pinning and the sed
# bumps are strictly line-preserving (one output line per input line) — so
# snapshot line N always corresponds to worktree line N, and
# successfully-pinned lines in the same file are kept.
_wf_restore_from_snapshot() {
  local _dst="$1" _src="$2" _merged="" _n=0 _line _src_lines _dst_lines
  _merged="$(mktemp "${TMPDIR:-/tmp}/wf-merge-XXXXXX")" || return 1
  # Fail closed on line-count divergence: pinning and the sed bumps are
  # strictly line-preserving, so any mismatch means the snapshot no longer
  # corresponds to this file and a per-line merge would corrupt it. (awk NR
  # counts logical lines, so a missing trailing newline cannot false-positive
  # the way wc -l would.)
  _src_lines="$(awk 'END{print NR}' "$_src")"
  _dst_lines="$(awk 'END{print NR}' "$_dst")"
  if [ "$_src_lines" != "$_dst_lines" ]; then
    echo "::error::pre-pin snapshot line count ($_src_lines) differs from workflow file ($_dst_lines); refusing to merge to avoid corrupting it." >&2
    rm -f "$_merged"
    return 1
  fi
  while IFS= read -r _line || [ -n "$_line" ]; do
    _n=$((_n + 1))
    if printf '%s\n' "$_line" | _wf_unpinned_refs; then
      sed -n "${_n}p" "$_src" >>"$_merged" || {
        rm -f "$_merged"
        return 1
      }
    else
      printf '%s\n' "$_line" >>"$_merged" || {
        rm -f "$_merged"
        return 1
      }
    fi
  done <"$_dst"
  cat "$_merged" >"$_dst" || {
    rm -f "$_merged"
    return 1
  }
  rm -f "$_merged"
}

# Pin third-party `uses:` refs to full-length commit SHAs (org policy:
# sha_pinning_required). Rewrites every workflow file in the clone and prints
# the number of refs pinned to stdout; unresolved refs warn on stderr.
pin_workflow_actions() {
  local clone_dir="$1"
  local wf line re prefix owner_repo path ref suffix quote key sha out tmp pinned unpinned attempt _ls_err
  # NOTE: the SHA cache is file-backed ($_pin_cache_file) because this
  # function runs inside a command substitution, where in-memory variables
  # cannot propagate back to later repositories.

  re="^([[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*[\"']?)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(/[^@[:space:]\"']+)?@([^[:space:]\"'#]+)([\"']?[[:space:]]*(#.*)?)\$"

  pinned=0
  unpinned=0
  for wf in "$clone_dir"/.github/workflows/*.yml "$clone_dir"/.github/workflows/*.yaml; do
    [ -f "$wf" ] || continue
    tmp="$(mktemp "${TMPDIR:-/tmp}/pin-workflow-actions-XXXXXX")"
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ ! "$line" =~ $re ]]; then
        printf '%s\n' "$line" >>"$tmp"
        continue
      fi

      prefix="${BASH_REMATCH[1]}"
      owner_repo="${BASH_REMATCH[3]}"
      path="${BASH_REMATCH[4]}"
      ref="${BASH_REMATCH[5]}"
      suffix="${BASH_REMATCH[6]}"
      quote=""
      case "$suffix" in
        \"* | \'*) quote="${suffix:0:1}" ;;
      esac

      # Skip existing full-SHA pins, local/composite/container targets, and
      # reusable workflows owned by this repository (rewritten above).
      if [[ "$ref" =~ ^[0-9a-f]{40}$ ]] ||
        [[ "$owner_repo" == ./* ]] ||
        [[ "$owner_repo" == \$/* ]] ||
        [[ "$owner_repo" == docker://* ]] ||
        [[ "$owner_repo" == "Heretek-AI/.github" ]]; then
        printf '%s\n' "$line" >>"$tmp"
        continue
      fi

      key="$owner_repo@$ref"
      # Fail closed BEFORE any network: an owner the allowlist does not
      # cover is never resolved or pinned. The message names the exact
      # pattern the operator must add to org-actions-allowlist.json.
      if ! allowlist_allows "$owner_repo"; then
        echo "::error::$(basename "$clone_dir") uses $owner_repo@$ref, which is not covered by org-actions-allowlist.json; add '$owner_repo@*' to patterns_allowed (or enable the matching creator class) before fleet-sync can pin it. Leaving workflow files untouched for this repository." >&2
        printf '%s\n' "$line" >>"$tmp"
        unpinned=$((unpinned + 1))
        continue
      fi
      # File-backed shared cache (see _pin_cache_get): only successes are
      # cached, so a transient failure is retried fresh below instead of
      # poisoning later repositories.
      sha="$(_pin_cache_get "$key")"
      if [ -z "$sha" ]; then
        sha=""
        out=""
        # Bounded retry with linear backoff (2s, 4s): transient
        # network/DNS failures retry; permanent git failures (unknown
        # repo, revoked access) fail fast instead of burning timeouts
        # + backoff, and the shared cache records the outcome so later
        # repos skip it too.
        for attempt in 1 2 3; do
          _ls_err="$(mktemp "${TMPDIR:-/tmp}/ls-remote-err-XXXXXX")" || return 1
          if out="$(timeout 30 git ls-remote "https://github.com/$owner_repo" \
            "refs/tags/$ref^{}" "refs/tags/$ref" "refs/heads/$ref" 2>"$_ls_err")"; then
            rm -f "$_ls_err"
            break
          fi
          out=""
          if grep -qiE 'repository not found|authentication failed|could not read (Username|Password)|permission denied|invalid username|remote:.*not found' "$_ls_err" 2>/dev/null; then
            echo "::warning::Could not resolve $owner_repo@$ref (permanent git failure; not retrying)." >&2
            rm -f "$_ls_err"
            break
          fi
          rm -f "$_ls_err"
          if [ "$attempt" -lt 3 ]; then
            sleep "$((attempt * 2))"
          fi
        done
        unset _ls_err
        if [ -n "$out" ]; then
          # Prefer the peeled tag commit, then the tag, then the branch.
          sha="$(printf '%s\n' "$out" | awk -v want="refs/tags/$ref^{}" '$2 == want { print $1; exit }')"
          if [ -z "$sha" ]; then
            sha="$(printf '%s\n' "$out" | awk -v want="refs/tags/$ref" '$2 == want { print $1; exit }')"
          fi
          if [ -z "$sha" ]; then
            sha="$(printf '%s\n' "$out" | awk -v want="refs/heads/$ref" '$2 == want { print $1; exit }')"
          fi
        fi
        if [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
          _pin_cache_put "$key" "$sha"
        else
          echo "::error::Could not resolve $owner_repo@$ref after 3 attempts; leaving unpinned" >&2
        fi
      fi

      if [ -z "$sha" ]; then
        printf '%s\n' "$line" >>"$tmp"
        unpinned=$((unpinned + 1))
        continue
      fi
      printf '%s\n' "${prefix}${owner_repo}${path}@${sha}${quote} # ${ref}" >>"$tmp"
      pinned=$((pinned + 1))
    done <"$wf"

    if ! cmp -s "$tmp" "$wf"; then
      cat "$tmp" >"$wf"
    fi
    rm -f "$tmp"
  done

  echo "$pinned"
  if [ "$unpinned" -gt 0 ]; then
    echo "::error::Refusing to open PR: $unpinned unpinned action ref(s) in $clone_dir" >&2
    return 1
  fi
}

if [ "$dry_run" = false ]; then
  gh auth setup-git
fi

echo "=== Heretek-AI Fleet Sync v2 (@$short_sha, dry_run=$dry_run, tier=${filter_tier:-all}) ==="

# Per-repository sync body. Runs once per manifest entry that passes the
# filters. Every fallible step guards with `|| return 1` (never bare `set -e`
# reliance: errexit is suppressed inside functions invoked in a condition, so
# explicit guards are what isolate one repository's failure). The caller warns
# and continues with the remaining repositories on any non-zero return, so a
# single broken clone, missing template, or failed push can never abort the
# whole fleet run.
sync_one_repo() {
  local repo_name="$1" tier="$2" profile="$3" actions_enabled="$4" sync_workflows="$5"
  local full_repo clone_dir default_branch
  # Fail-closed repo_name charset guard: manifest-controlled but used in
  # clone_dir/git -C/cp paths, so reject path separators and traversal
  # before any filesystem use.
  if [[ ! "$repo_name" =~ ^[A-Za-z0-9_.-]+$ ]] || [[ "$repo_name" == *".."* ]] || [[ "$repo_name" == *"/"* ]] || [[ "$repo_name" == "." ]]; then
    echo "::error::$org/$repo_name has an invalid repository name; refusing to sync." >&2
    return 1
  fi
  full_repo="$org/$repo_name"
  echo "--- Processing $full_repo (tier=$tier, profile=$profile, actions_enabled=$actions_enabled, sync_workflows=$sync_workflows) ---"

  # Skip archived repositories defensively
  local is_archived
  is_archived="$(gh api "/repos/$full_repo" --jq '.archived' 2>/dev/null || echo "true")"
  if [ "$is_archived" = "true" ]; then
    echo "::notice::$full_repo is archived or inaccessible; skipping."
    return 0
  fi

  # 1. Sync organization labels
  if [ "$dry_run" = false ]; then
    "$root/scripts/sync-labels.sh" --update "$full_repo" || echo "::warning::Label sync skipped for $full_repo"
  else
    echo "[dry-run] Would sync labels.json to $full_repo"
  fi

  # 2. Clone target repository default branch
  clone_dir="$work_tmp/$repo_name"
  if ! gh repo clone "$full_repo" "$clone_dir" -- --depth=1 2>/dev/null; then
    echo "::warning::Could not clone $full_repo; skipping."
    return 0
  fi

  # Skip empty repositories with no commits
  if ! git -C "$clone_dir" rev-parse --verify HEAD >/dev/null 2>&1; then
    echo "::notice::$full_repo has no commits on default branch; skipping."
    return 0
  fi

  default_branch="$(git -C "$clone_dir" rev-parse --abbrev-ref HEAD)" || return 1
  git -C "$clone_dir" checkout -B "$sync_branch" || return 1

  # Marker shared by every fleet-managed dotfile seed below (.editorconfig,
  # .gitattributes, .coderabbit.yaml): a missing file is seeded, a file
  # carrying the marker is refreshed, and a custom file without the marker
  # is never overwritten.
  fleet_marker="Managed by Heretek-AI/.github fleet-sync"
  # Pin steps below may fail per-repository; when they do, only workflow
  # files are restored so safe-file changes (Lefthook, skills, dotfiles)
  # are still committed. Never `checkout -- .` here: that would discard
  # safe-file work.
  pin_note=""

  # 3. Copy stack-specific lefthook.yml
  lefthook_tpl="$(jq -r --arg p "$profile" '.profiles[$p].lefthook_template' "$manifest")" || return 1
  # Fail-closed template containment guard: the manifest profile controls
  # this relative path, so require the templates/lefthook/ prefix and a
  # safe charset before joining it onto $root.
  if [[ ! "$lefthook_tpl" =~ ^templates/lefthook/[A-Za-z0-9_.-]+\.yml$ ]] || [[ "$lefthook_tpl" == *".."* ]]; then
    echo "::error::$full_repo has an invalid lefthook_template ($lefthook_tpl); refusing to sync." >&2
    return 1
  fi
  cp "$root/$lefthook_tpl" "$clone_dir/lefthook.yml" || return 1

  # 4. Seed .editorconfig (marker-gated: seed missing, refresh managed,
  # keep custom). A file counts as managed only when it carries the exact
  # fleet-sync header line (current or legacy form); a merely similar
  # comment in a custom file must never trigger an overwrite.
  sync_editorconfig="$(jq -r --arg p "$profile" '.profiles[$p].sync_editorconfig // false' "$manifest")" || return 1
  if [ "$sync_editorconfig" = "true" ]; then
    if [ ! -f "$clone_dir/.editorconfig" ]; then
      cp "$root/templates/configs/.editorconfig" "$clone_dir/.editorconfig" || return 1
      echo "$repo_name: seeded .editorconfig from templates/configs/.editorconfig"
    elif grep -qxF '# Managed by Heretek-AI/.github fleet-sync — Standardized EditorConfig' "$clone_dir/.editorconfig" || grep -qxF '# Standardized EditorConfig — Managed by Heretek-AI/.github' "$clone_dir/.editorconfig"; then
      cp "$root/templates/configs/.editorconfig" "$clone_dir/.editorconfig" || return 1
      echo "$repo_name: refreshed fleet-managed .editorconfig"
    else
      echo "::notice::$full_repo has a custom .editorconfig without the fleet-sync marker; leaving it unchanged."
    fi
  fi

  # Native formatting gates compare checkout line endings against
  # .editorconfig; seed .gitattributes so Windows checkouts stay LF too.
  # Marker-gated like .editorconfig (seed missing, refresh managed, keep
  # custom).
  sync_gitattributes="$(jq -r --arg p "$profile" '.profiles[$p].sync_gitattributes // false' "$manifest")" || return 1
  if [ "$sync_gitattributes" = "true" ]; then
    if [ ! -f "$clone_dir/.gitattributes" ]; then
      cp "$root/templates/configs/.gitattributes" "$clone_dir/.gitattributes" || return 1
      echo "$repo_name: seeded .gitattributes from templates/configs/.gitattributes"
    elif grep -qF "$fleet_marker" "$clone_dir/.gitattributes"; then
      cp "$root/templates/configs/.gitattributes" "$clone_dir/.gitattributes" || return 1
      echo "$repo_name: refreshed fleet-managed .gitattributes"
    else
      echo "::notice::$full_repo has a custom .gitattributes without the fleet-sync marker; leaving it unchanged."
    fi
  fi

  # Seed the per-profile formatter config so local hooks and CI agree.
  # Seed-if-missing only (never refreshed): formatter rules are
  # repository-tunable, and a repo that configures Ruff via pyproject
  # [tool.ruff] must not gain a competing ruff.toml.
  sync_biome_config="$(jq -r --arg p "$profile" '.profiles[$p].sync_biome_config // false' "$manifest")" || return 1
  if [ "$sync_biome_config" = "true" ] &&
    [ -z "$(find "$clone_dir" -maxdepth 2 \( -name 'biome.json' -o -name 'biome.jsonc' \) -not -path "$clone_dir/.git/*" 2>/dev/null)" ]; then
    cp "$root/templates/configs/biome.jsonc" "$clone_dir/biome.jsonc" || return 1
    echo "$repo_name: seeded biome.jsonc from templates/configs/biome.jsonc"
  fi

  sync_ruff_config="$(jq -r --arg p "$profile" '.profiles[$p].sync_ruff_config // false' "$manifest")" || return 1
  # A missing pyproject.toml simply means Ruff is not configured there (seed
  # below); an unreadable one is treated the same and seeding stays
  # idempotent. Nested pyproject.toml files (maxdepth 2) count too, so a
  # monorepo with Ruff configured in a subdirectory does not gain a
  # competing root ruff.toml.
  _ruff_configured=false
  if [ -f "$clone_dir/ruff.toml" ] || [ -f "$clone_dir/.ruff.toml" ]; then
    _ruff_configured=true
  else
    while IFS= read -r _pyproject; do
      if grep -qE '\[tool\.ruff(\.|])' "$_pyproject" 2>/dev/null; then
        _ruff_configured=true
        break
      fi
    done < <(find "$clone_dir" -maxdepth 2 -name 'pyproject.toml' -not -path "$clone_dir/.git/*" 2>/dev/null)
    unset _pyproject
  fi
  if [ "$sync_ruff_config" = "true" ] && [ "$_ruff_configured" = "false" ]; then
    cp "$root/templates/configs/ruff.toml" "$clone_dir/ruff.toml" || return 1
    echo "$repo_name: seeded ruff.toml from templates/configs/ruff.toml"
  fi
  unset _ruff_configured

  # Seed standardized rumdl (Markdown) and typos (spell check) configs when
  # the profile opts in and the repo has no existing config (seed-if-missing).
  sync_rumdl_config="$(jq -r --arg p "$profile" '.profiles[$p].sync_rumdl_config // false' "$manifest")" || return 1
  if [ "$sync_rumdl_config" = "true" ] && [ ! -f "$clone_dir/.rumdl.toml" ] && [ ! -f "$clone_dir/rumdl.toml" ]; then
    cp "$root/templates/configs/rumdl.toml" "$clone_dir/.rumdl.toml" || return 1
    echo "$repo_name: seeded .rumdl.toml from templates/configs/rumdl.toml"
  fi
  sync_typos_config="$(jq -r --arg p "$profile" '.profiles[$p].sync_typos_config // false' "$manifest")" || return 1
  if [ "$sync_typos_config" = "true" ] && [ ! -f "$clone_dir/typos.toml" ] && [ ! -f "$clone_dir/_typos.toml" ]; then
    cp "$root/templates/configs/typos.toml" "$clone_dir/typos.toml" || return 1
    echo "$repo_name: seeded typos.toml from templates/configs/typos.toml"
  fi

  # Seed the managed CodeRabbit config so automated org-sync PRs are excluded
  # from auto-review: CodeRabbit threads otherwise block the Tier 1
  # required_review_thread_resolution gate. This is a repo-local config file,
  # not an upstream workflow, so it is seeded for every repository including
  # sync_workflows: false forks. The template sets inheritance: true so
  # organization defaults and UI overrides survive; a custom file without the
  # managed marker is never overwritten.
  if [ ! -f "$clone_dir/.coderabbit.yaml" ]; then
    cp "$root/templates/configs/coderabbit.yaml" "$clone_dir/.coderabbit.yaml" || return 1
    echo "$repo_name: seeded .coderabbit.yaml from templates/configs/coderabbit.yaml"
  elif grep -qF "$fleet_marker" "$clone_dir/.coderabbit.yaml"; then
    cp "$root/templates/configs/coderabbit.yaml" "$clone_dir/.coderabbit.yaml" || return 1
  else
    echo "::notice::$full_repo has a custom .coderabbit.yaml without the fleet-sync marker; leaving it unchanged."
  fi

  # 5. Sync canonical Agent Skills into .agents/skills/ and harness symlinks
  mkdir -p "$clone_dir/.agents/skills" || return 1
  for skill_dir in "$root"/skills/*/; do
    [ -d "$skill_dir" ] || continue
    skill_name="$(basename "$skill_dir")"
    rm -rf "$clone_dir/.agents/skills/$skill_name" || return 1
    cp -R "$skill_dir" "$clone_dir/.agents/skills/$skill_name" || return 1
  done

  # Ensure cross-agent discovery symlinks (.opencode/skills, .claude/skills,
  # .github/skills). A symlink pointing anywhere else (including a
  # dangling one) is repaired; a real file or directory is never touched.
  for harness_dir in .opencode .claude .github; do
    mkdir -p "$clone_dir/$harness_dir" || return 1
    harness_link="$clone_dir/$harness_dir/skills"
    if [ -L "$harness_link" ]; then
      if [ "$(readlink "$harness_link")" != "../.agents/skills" ]; then
        ln -sfn ../.agents/skills "$harness_link" || return 1
        echo "$repo_name: repaired $harness_dir/skills symlink"
      fi
    elif [ ! -e "$harness_link" ]; then
      ln -s ../.agents/skills "$harness_link" || return 1
    else
      echo "::warning::$repo_name has a real file or directory at $harness_dir/skills; leaving it in place (cross-agent discovery for $harness_dir will not resolve to .agents/skills)." >&2
    fi
  done

  # Repositories commonly ignore .agents/ (local agent state). Fleet skills are
  # tracked source, so ensure the synced skills are not effectively ignored.
  # git check-ignore evaluates the ignore stack in order. The `!.agents/`
  # negation re-includes the directory itself, but an ignore rule that
  # excludes the *contents* (`.agents/*`, `.agents/**`) still leaves
  # `.agents/skills` ignored — so `!.agents/**` is appended alongside it.
  # Growth is bounded: once our block is the tail of the file, a still-
  # ignored status means a later rule the fleet cannot satisfy, so warn
  # instead of appending again.
  if [ -f "$clone_dir/.gitignore" ] &&
    git -C "$clone_dir" check-ignore -q '.agents/skills' 2>/dev/null; then
    if [ "$(grep -v '^[[:space:]]*$' "$clone_dir/.gitignore" 2>/dev/null | tail -n 1)" = '!.agents/**' ]; then
      echo "::warning::$full_repo ignores .agents/skills even with fleet negations present; skills are force-added to the PR, but review the ignore rules." >&2
    else
      printf '\n# Fleet-managed Agent Skills are tracked\n!.agents/\n!.agents/**\n' >>"$clone_dir/.gitignore" || return 1
      if git -C "$clone_dir" check-ignore -q '.agents/skills' 2>/dev/null; then
        echo "::warning::$full_repo ignores .agents/skills even after adding fleet negations; skills are force-added to the PR, but review the ignore rules." >&2
      fi
    fi
  fi

  # 5b. Sync Claude Code hooks (.claude/hooks/*.sh) and stack-matched .claude/settings.json
  # Marker-gated like .editorconfig/.coderabbit.yaml: seed if missing, refresh if
  # carrying the fleet-sync marker, leave custom non-managed files untouched.
  # Never touch .claude/settings.local.json (ensure it is gitignored).
  sync_claude_hooks="$(jq -r --arg p "$profile" '.profiles[$p].sync_claude_hooks // false' "$manifest")" || return 1
  if [ "$sync_claude_hooks" = "true" ]; then
    claude_tpl="$(jq -r --arg p "$profile" '.profiles[$p].claude_settings_template // empty' "$manifest")" || return 1
    if [[ ! "$claude_tpl" =~ ^templates/claude/settings/[A-Za-z0-9_.-]+\.json$ ]] || [[ "$claude_tpl" == *".."* ]]; then
      echo "::error::$full_repo has an invalid claude_settings_template ($claude_tpl); refusing to sync." >&2
      return 1
    fi
    mkdir -p "$clone_dir/.claude/hooks" || return 1
    for hook_src in "$root"/templates/claude/hooks/*.sh; do
      [ -f "$hook_src" ] || continue
      hook_dst="$clone_dir/.claude/hooks/$(basename "$hook_src")"
      cp "$hook_src" "$hook_dst" || return 1
      chmod +x "$hook_dst" || return 1
    done
    if [ ! -f "$clone_dir/.claude/settings.json" ]; then
      cp "$root/$claude_tpl" "$clone_dir/.claude/settings.json" || return 1
      echo "$repo_name: seeded .claude/settings.json from $claude_tpl"
    elif grep -qF "Managed by Heretek-AI/.github fleet-sync" "$clone_dir/.claude/settings.json"; then
      cp "$root/$claude_tpl" "$clone_dir/.claude/settings.json" || return 1
      echo "$repo_name: refreshed fleet-managed .claude/settings.json"
    else
      echo "::notice::$full_repo has a custom .claude/settings.json without the fleet-sync marker; leaving it unchanged."
    fi
    # Ensure .claude/settings.local.json is gitignored without clobbering existing rules
    if [ -f "$clone_dir/.gitignore" ] &&
      ! git -C "$clone_dir" check-ignore -q '.claude/settings.local.json' 2>/dev/null; then
      printf '\n# Local Claude Code overrides (never synced by fleet-sync)\n.claude/settings.local.json\n' >>"$clone_dir/.gitignore" || return 1
    fi
  fi

  # 6. For workflow-enabled repos (unless sync_workflows is false), sync
  # .github/actionlint.yaml, refresh org-managed hygiene/ocr callers, and bump SHAs
  if [ "$actions_enabled" = "true" ] && [ "$sync_workflows" = "true" ]; then
    mkdir -p "$clone_dir/.github/workflows" || return 1
    cp "$root/.github/actionlint.yaml" "$clone_dir/.github/actionlint.yaml" || return 1

    # Refresh hygiene.yml / ocr.yml / dead-code-and-deps.yml / code-quality.yml
    # when the caller is missing or still uses an insecure pattern
    # (pull_request_target or secrets: inherit). Safe org-managed callers are
    # kept so repo-specific inputs such as a custom exclude list or
    # audit_workflows stay intact; the pin bump below still moves them to the
    # current reusable workflow. A custom workflow that does not call the
    # reusable workflow is left untouched.
    for entry in "hygiene.yml:hygiene.yml" "ocr.yml:ocr-review.yml" "dead-code-and-deps.yml:dead-code-and-deps.yml" "code-quality.yml:code-quality.yml"; do
      caller_file="${entry%%:*}"
      reusable_file="${entry##*:}"
      caller_path="$clone_dir/.github/workflows/$caller_file"
      if [ ! -f "$caller_path" ]; then
        cp "$root/templates/workflows/$caller_file" "$caller_path" || return 1
        echo "$repo_name: bootstrapped .github/workflows/$caller_file from templates/workflows/$caller_file"
      elif grep -qF "Heretek-AI/.github/.github/workflows/$reusable_file" "$caller_path"; then
        if grep -qE 'pull_request_target:|secrets:[[:space:]]*inherit' "$caller_path"; then
          cp "$root/templates/workflows/$caller_file" "$caller_path" || return 1
          echo "$repo_name: refreshed .github/workflows/$caller_file from templates/workflows/$caller_file"
        else
          echo "$repo_name: kept .github/workflows/$caller_file (org-managed, no insecure trigger or inherited secrets)"
          # Propagate the zizmor dangerous-triggers suppression to this
          # org-managed ocr caller when it predates the template marker, so
          # the log never claims an unchanged file while modifying it below.
          # Only a bare `issue_comment:` line gains the comment; a caller
          # with a custom comment is left exactly as kept above.
          if [ "$caller_file" = "ocr.yml" ]; then
            if grep -qE '^[[:space:]]*issue_comment:[[:space:]]*$' "$caller_path" &&
              ! grep -q 'zizmor: ignore\[dangerous-triggers\]' "$caller_path"; then
              # Single quotes intentional: the sed backreference and regex anchors must stay literal.
              # shellcheck disable=SC2016
              sed -i -E 's|^([[:space:]]*issue_comment:[[:space:]]*)$|\1 # zizmor: ignore[dangerous-triggers] manual opt-in trigger; execution gated on MEMBER/OWNER/COLLABORATOR association plus an explicit /open-code-review command prefix (job `if` below, re-checked in ocr-review.yml), least-privilege permissions, no PR-code execution.|' "$caller_path" || return 1
              echo "$repo_name: added zizmor dangerous-triggers suppression to .github/workflows/ocr.yml"
            fi
          fi
        fi
      else
        echo "::notice::$full_repo has a custom .github/workflows/$caller_file that does not call $reusable_file; leaving it unchanged."
      fi
    done

    # Rewrite Heretek-AI/.github/.github/workflows/<wf>.yml@<40-hex> to @$source_sha # main
    # and keep matching tooling_ref: <40-hex> in sync (triage caller pin).
    for wf in "$clone_dir"/.github/workflows/*.{yml,yaml}; do
      [ -f "$wf" ] || continue
      sed -i -E \
        "s|(Heretek-AI/\.github/\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml)@[0-9a-f]{40}([[:space:]]*#.*)?|\1@${source_sha} # main|g" \
        "$wf" || return 1
      sed -i -E \
        "s|(tooling_ref:[[:space:]]*)[0-9a-f]{40}([[:space:]]*(#.*)?)|\1${source_sha}\2|g" \
        "$wf" || return 1
    done

    # Snapshot the pre-pin workflow tree so a pin failure restores exactly
    # the pre-pin state per file — tracked or untracked. Plain checkout
    # ignores untracked bootstrapped callers while clean would delete
    # them; the snapshot covers both.
    _wf_snapshot="$(mktemp -d "${TMPDIR:-/tmp}/wf-snapshot-XXXXXX")" || return 1
    mkdir -p "$_wf_snapshot/workflows" || {
      rm -rf "$_wf_snapshot"
      return 1
    }
    cp -R "$clone_dir"/.github/workflows/. "$_wf_snapshot/workflows/" 2>/dev/null || {
      rm -rf "$_wf_snapshot"
      return 1
    }
    _snap_actionlint=false
    if [ -f "$clone_dir/.github/actionlint.yaml" ]; then
      cp "$clone_dir/.github/actionlint.yaml" "$_wf_snapshot/actionlint.yaml" || {
        rm -rf "$_wf_snapshot"
        return 1
      }
      _snap_actionlint=true
    fi

    # Pin third-party action/workflow refs to full commit SHAs (the org
    # enforces sha_pinning_required: true; tag refs fail workflow startup).
    if ! pinned_count="$(pin_workflow_actions "$clone_dir")"; then
      echo "::error::$full_repo has unpinned action refs; restoring affected workflow lines to their pre-pin state and proceeding with safe files only." >&2
      # Restore only the still-unpinned lines from the pre-pin snapshot,
      # so one disallowed action cannot discard caller refreshes and
      # reusable-workflow SHA bumps — even within the same file. Files
      # the snapshot lacks were bootstrapped by this run: an unpinned
      # ref there means the template itself ships an unpinnable ref, so
      # fail the repository loudly instead of shipping it.
      if [ -f "$clone_dir/.github/actionlint.yaml" ] && _wf_has_unpinned_refs "$clone_dir/.github/actionlint.yaml"; then
        if [ "$_snap_actionlint" = true ]; then
          _wf_restore_from_snapshot "$clone_dir/.github/actionlint.yaml" "$_wf_snapshot/actionlint.yaml" || {
            rm -rf "$_wf_snapshot"
            return 1
          }
        else
          echo "::error::$full_repo bootstrapped actionlint.yaml with unpinned refs (template placeholders unresolved); refusing to ship it — fix the template pin first." >&2
          rm -rf "$_wf_snapshot"
          return 1
        fi
      fi
      for _wf in "$clone_dir"/.github/workflows/*.yml "$clone_dir"/.github/workflows/*.yaml; do
        [ -f "$_wf" ] || continue
        if _wf_has_unpinned_refs "$_wf"; then
          _snap_file="$_wf_snapshot/workflows/$(basename "$_wf")"
          if [ -f "$_snap_file" ]; then
            _wf_restore_from_snapshot "$_wf" "$_snap_file" || {
              rm -rf "$_wf_snapshot"
              return 1
            }
          else
            echo "::error::$full_repo bootstrapped $(basename "$_wf") with unpinned refs (template placeholders unresolved); refusing to ship it — fix the template pin first." >&2
            rm -rf "$_wf_snapshot"
            return 1
          fi
        fi
      done
      unset _wf _snap_file
      rm -rf "$_wf_snapshot"
      unset _wf_snapshot _snap_actionlint
      pinned_count=0
      pin_note="- Action pinning FAILED (unpinned refs remain): affected workflow lines are restored to their pre-pin state; only safe files (Lefthook, skills, dotfiles) plus successfully-pinned refs sync."
    fi
    if [ -n "${_wf_snapshot:-}" ]; then
      rm -rf "$_wf_snapshot" || true
      unset _wf_snapshot _snap_actionlint
    fi
    if [ "$pinned_count" -gt 0 ]; then
      echo "$repo_name: pinned $pinned_count action ref(s)"
    fi
  elif [ "$actions_enabled" = "true" ]; then
    # EXCEPTION DESIGN — sync_workflows: false (currently ProxmoxVE, a
    # detached upstream-tracking mirror). Workflow sync AND third-party action pinning
    # are both skipped here so inherited upstream workflow files stay
    # pristine per the mirror's `Upstream files untouched` guard; never force
    # workflow sync onto such repositories. Labels, Lefthook, .editorconfig,
    # .coderabbit.yaml, and Agent Skills/.gitignore still sync above.
    # Upstream workflow findings on these repos (e.g. pull_request_target,
    # App-token permissions) are accepted upstream risk, not org drift —
    # see fleet-manifest.json `_exception_design` and AGENTS.md.
    echo "::notice::$full_repo sets sync_workflows=false (detached upstream-tracking mirror); skipping workflow sync and pinning."
  fi

  # 7. Check if anything changed
  if [ -z "$(git -C "$clone_dir" status --porcelain)" ]; then
    echo "$full_repo: already up to date with @$short_sha"
    return 0
  fi

  git -C "$clone_dir" status --short || true

  if [ "$dry_run" = true ]; then
    echo "[dry-run] Would commit and open/update PR on $full_repo ($sync_branch -> $default_branch)"
    return 0
  fi

  # 8. Commit with DCO sign-off (web_commit_signoff_required: true) and open/update PR
  git -C "$clone_dir" config user.name "$sync_name" || return 1
  git -C "$clone_dir" config user.email "$sync_email" || return 1
  git -C "$clone_dir" add -A || return 1
  # .agents/ is often ignored; force-add the synced skills and harness links so
  # the PR actually carries them.
  git -C "$clone_dir" add -f .agents .opencode/skills .claude/skills .claude/settings.json .claude/hooks .github/skills 2>/dev/null || true
  git -C "$clone_dir" commit --signoff -m "chore(org-sync): propagate Heretek-AI/.github@$short_sha standards" || return 1
  if ! remote_out="$(git -C "$clone_dir" ls-remote --heads origin "$sync_branch" 2>/dev/null)"; then
    echo "::warning::Could not ls-remote $sync_branch for $full_repo; skipping push to avoid clobbering remote." >&2
    return 0
  fi
  remote_sha="$(printf '%s\n' "$remote_out" | awk '{print $1}')" || return 1
  if [ -n "$remote_sha" ]; then
    push_cmd=(git -C "$clone_dir" push --force-with-lease="$sync_branch:$remote_sha" origin "$sync_branch")
  else
    push_cmd=(git -C "$clone_dir" push origin "$sync_branch")
  fi
  if ! "${push_cmd[@]}"; then
    echo "::warning::Failed to push $sync_branch to $full_repo; continuing with remaining repositories."
    return 0
  fi

  pr_title="chore(org-sync): sync Heretek-AI/.github@$short_sha standards (tier-$tier / $profile)"
  pr_body="$(
    cat <<EOF
## What and why

Automated organization standardization sync from \`Heretek-AI/.github@${source_sha}\` (tier: \`${tier}\`, profile: \`${profile}\`).

- Updates \`lefthook.yml\` to the \`${profile}\` Lefthook v2 job profile
- Seeds \`.editorconfig\` (missing) or refreshes it (fleet-managed marker; custom files kept)
- Seeds \`biome.jsonc\` (\`bun-biome\`) / \`ruff.toml\` (\`python-uv\`) when the repo has no formatter config
- Seeds \`.coderabbit.yaml\` with \`inheritance: true\` and the \`chore(org-sync)\` title keyword so org-sync PRs are excluded from CodeRabbit auto-review (custom files without the managed marker are left alone)
- Syncs shared Agent Skills under \`.agents/skills/\` (with \`.opencode/skills\`, \`.claude/skills\`, and \`.github/skills\` discovery symlinks)
- Syncs Claude Code hooks (\`.claude/hooks/*.sh\` + marker-gated \`.claude/settings.json\`; \`.claude/settings.local.json\` is never touched)
- Ensures baseline \`hygiene.yml\` / \`ocr.yml\` / \`dead-code-and-deps.yml\` / \`code-quality.yml\` callers and bumps reusable workflow pins (\`Heretek-AI/.github/.github/workflows/*\`) to \`${source_sha}\` (skipped when the repository sets \`sync_workflows: false\`)
- Pins third-party action and reusable-workflow \`uses:\` refs to full-length commit SHAs (org \`sha_pinning_required\`)
${pin_note}

## Evidence

\`\`\`text
Source commit: Heretek-AI/.github@${source_sha}
Target tier: ${tier}
Target profile: ${profile}
Validated by: Heretek-AI/.github CI (hygiene, zizmor, validate-skills.sh, shellcheck)
\`\`\`

## Linked issues

Tracked by \`Heretek-AI/.github\` organization standardization.
EOF
  )"

  existing_pr="$(gh pr list --repo "$full_repo" --head "$sync_branch" --base "$default_branch" --json number --jq '.[0].number // empty')" || return 1
  if [ -n "$existing_pr" ]; then
    gh pr edit "$existing_pr" --repo "$full_repo" --title "$pr_title" --body "$pr_body" >/dev/null || return 1
    echo "$full_repo: updated PR #$existing_pr"
  else
    pr_url="$(gh pr create --repo "$full_repo" --head "$sync_branch" --base "$default_branch" --title "$pr_title" --body "$pr_body" --label "org-sync")" || return 1
    echo "$full_repo: created $pr_url"
  fi
}

matched=0
failed=0
while IFS=$'\t' read -r repo_name tier profile actions_enabled sync_workflows; do
  if [ -n "$filter_repo" ] && [ "$repo_name" != "$filter_repo" ]; then
    continue
  fi
  if [ -n "$filter_tier" ] && [ "$tier" != "$filter_tier" ]; then
    continue
  fi

  matched=$((matched + 1))
  # Per-repo isolation: a failure inside sync_one_repo only warns here; the
  # loop always continues with the remaining repositories.
  if ! sync_one_repo "$repo_name" "$tier" "$profile" "$actions_enabled" "$sync_workflows"; then
    echo "::warning::$org/$repo_name sync failed; continuing with remaining repositories."
    failed=$((failed + 1))
  fi
done < <(jq -r '.repositories[] | [.name, (.tier | tostring), .profile, (.actions_enabled | tostring), ((if has("sync_workflows") then .sync_workflows else true end) | tostring)] | @tsv' "$manifest")

# Filters are validated up front, but an unexpected empty match (e.g. every
# match skipped before this point cannot happen — matched counts filter hits)
# must never look like a successful no-op sync.
if [ "$matched" -eq 0 ]; then
  echo "error: filters matched no repositories (repo='${filter_repo:-all}', tier='${filter_tier:-all}')" >&2
  exit 1
fi
echo "=== Fleet sync complete: $matched repositorie(s) processed ==="
if [ "$failed" -gt 0 ]; then
  echo "::error::Fleet sync completed with $failed failed repositorie(s); inspect the warnings above." >&2
  exit 1
fi
