#!/usr/bin/env bash
# List unresolved PR review threads (including OCR inline threads) as JSONL.
#
# Usage:
#   list-unresolved-threads.sh <owner/repo> <pr-number>
#   list-unresolved-threads.sh --resolve <thread-id> --confirm
#
# List mode prints one JSON object per unresolved thread to stdout:
#   {"id": ..., "path": ..., "line": ..., "isOutdated": ...,
#    "author": ..., "body": <first 500 chars>, "url": ...}
# The unresolved count goes to stderr. Exit status is always 0 in list mode
# so agents can pipe stdout straight into `jq`.
#
# Resolve mode calls the resolveReviewThread mutation for a single thread
# and refuses unless --confirm is also passed (exit 2 on refusal).
set -euo pipefail

usage() {
	cat >&2 <<'EOF'
Usage:
  list-unresolved-threads.sh <owner/repo> <pr-number>
  list-unresolved-threads.sh --resolve <thread-id> --confirm
EOF
}

# --- Resolve mode ---------------------------------------------------------
if [ "${1:-}" = "--resolve" ]; then
	thread_id="${2:-}"
	if [ -z "$thread_id" ]; then
		echo "ERROR: --resolve requires a thread id." >&2
		usage
		exit 2
	fi
	confirmed=0
	for arg in "$@"; do
		if [ "$arg" = "--confirm" ]; then
			confirmed=1
		fi
	done
	if [ "$confirmed" -ne 1 ]; then
		echo "ERROR: refusing to resolve thread $thread_id without --confirm." >&2
		echo "Re-run with: list-unresolved-threads.sh --resolve $thread_id --confirm" >&2
		exit 2
	fi
	# shellcheck disable=SC2016 # GraphQL $variables are expanded by gh, not the shell.
	gh api graphql \
		-f query='mutation($threadId:ID!){ resolveReviewThread(input:{threadId:$threadId}){ thread{ id isResolved } } }' \
		-f threadId="$thread_id" \
		--jq '.data.resolveReviewThread.thread'
	exit 0
fi

# --- List mode ------------------------------------------------------------
if [ "$#" -ne 2 ]; then
	usage
	exit 2
fi

repo="$1"
pr_number="$2"
owner="${repo%%/*}"
name="${repo#*/}"

if [ -z "$owner" ] || [ -z "$name" ] || [ "$owner" = "$repo" ]; then
	echo "ERROR: first argument must be <owner/repo> (got '$repo')." >&2
	usage
	exit 2
fi
if ! [[ "$pr_number" =~ ^[0-9]+$ ]]; then
	echo "ERROR: second argument must be a PR number (got '$pr_number')." >&2
	usage
	exit 2
fi

# shellcheck disable=SC2016 # GraphQL $variables are expanded by gh, not the shell.
query='query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$cursor){
        pageInfo{hasNextPage endCursor}
        nodes{id isResolved isOutdated path line
          comments(first:1){nodes{author{login} body url}}}
      }
    }
  }
}'

cursor=""
count=0
while true; do
	if [ -z "$cursor" ]; then
		page="$(gh api graphql -F owner="$owner" -F name="$name" -F number="$pr_number" -f query="$query")"
	else
		page="$(gh api graphql -F owner="$owner" -F name="$name" -F number="$pr_number" -F cursor="$cursor" -f query="$query")"
	fi

	# Emit one compact JSON object per unresolved thread.
	unresolved="$(printf '%s' "$page" | jq -c '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false) | {id, path, line, isOutdated, author: .comments.nodes[0].author.login, body: (.comments.nodes[0].body // "" | .[0:500]), url: .comments.nodes[0].url}')"
	if [ -n "$unresolved" ]; then
		printf '%s\n' "$unresolved"
		# Count lines without depending on bashisms under `set -e`.
		n="$(printf '%s\n' "$unresolved" | wc -l | tr -d '[:space:]')"
		count=$((count + n))
	fi

	has_next="$(printf '%s' "$page" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage')"
	if [ "$has_next" != "true" ]; then
		break
	fi
	cursor="$(printf '%s' "$page" | jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.endCursor')"
	if [ -z "$cursor" ] || [ "$cursor" = "null" ]; then
		break
	fi
done

echo "unresolved_threads=$count" >&2
exit 0
