#!/usr/bin/env bash
# Managed by Heretek-AI/.github fleet-sync — Claude Code Stop verification gate
# Performs a fast diff-only hygiene check before Claude finishes responding.
# Respects stop_hook_active to prevent infinite Stop hook loops.
set -euo pipefail

payload="$(cat)"

# Prevent infinite Stop hook loops per Claude Code specification
stop_active="false"
if [ -n "$payload" ]; then
  if command -v jq >/dev/null 2>&1; then
    stop_active="$(printf '%s' "$payload" | jq -r '.stop_hook_active // false' 2>/dev/null || echo "false")"
  elif command -v python3 >/dev/null 2>&1; then
    stop_active="$(printf '%s' "$payload" | python3 -c 'import json,sys
try:
    print("true" if json.load(sys.stdin).get("stop_hook_active") else "false")
except Exception:
    print("false")')"
  fi
fi
[ "$stop_active" = "true" ] && exit 0

project_dir="${CLAUDE_PROJECT_DIR:-.}"
if ! git -C "$project_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  exit 0
fi

# Collect modified/staged files (fast, no untracked scan)
mapfile -t changed_files < <(
  {
    git -C "$project_dir" diff --name-only --diff-filter=ACMR 2>/dev/null || true
    git -C "$project_dir" diff --cached --name-only --diff-filter=ACMR 2>/dev/null || true
  } | sort -u
)

[ "${#changed_files[@]}" -eq 0 ] && exit 0

LOCAL_PATH_RE='file:///(home|Users|root)/|/(home|Users)/[^/[:space:]"'"'"'`<>]+/(Projects|Documents|Desktop|Downloads|\.gemini|\.claude|\.codex|\.cursor)(/|[^A-Za-z0-9_-]|$)'
DEBUG_RE='(^|[[:space:];])(breakpoint\(\)|pdb\.set_trace\(\)|debugger;)([[:space:];]|$)'

issues=()
for rel in "${changed_files[@]}"; do
  [ -f "$project_dir/$rel" ] || continue
  # Skip evidence/report directories and hook scripts themselves
  case "$rel" in
    docs/evidence/* | docs/reports/* | .omo/* | .claude/hooks/* | templates/claude/hooks/*)
      continue
      ;;
  esac
  if grep -nIE "$LOCAL_PATH_RE" "$project_dir/$rel" >/dev/null 2>&1; then
    issues+=("machine-local path in $rel")
  fi
  case "$rel" in
    *.py | *.js | *.ts | *.jsx | *.tsx | *.mjs | *.cjs)
      if grep -nE "$DEBUG_RE" "$project_dir/$rel" >/dev/null 2>&1; then
        issues+=("leftover debug breakpoint in $rel")
      fi
      ;;
  esac
done

if [ "${#issues[@]}" -gt 0 ]; then
  echo "BLOCKED by Heretek-AI stop-verify-gate: Clean up these hygiene issues before finishing:" >&2
  for item in "${issues[@]}"; do
    echo "  - $item" >&2
  done
  exit 2
fi

exit 0
