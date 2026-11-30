#!/usr/bin/env bash
# Atomically switch the active Heretek-AI organization LLM profile across all
# repositories by updating canonical LLM_* org variables and mirroring legacy
# OCR_LLM_* and OPENCODE_MODEL variables.
#
# Usage:
#   scripts/set-llm-profile.sh --list
#   scripts/set-llm-profile.sh [--dry-run] [--set-key-stdin] <profile-name>
#   scripts/set-llm-profile.sh [--dry-run] --provider <p> --base-url <u> --model <m> [--opencode-model <om>] [--protocol openai|anthropic]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profiles_file="$root/llm-profiles.json"
manifest="$root/fleet-manifest.json"
org="$(jq -r '.organization // empty' "$manifest")"
if [ -z "$org" ]; then
	echo "ERROR: Missing .organization in $manifest" >&2
	exit 1
fi

dry_run=false
set_key_stdin=false
profile_name=""
provider=""
base_url=""
model=""
opencode_model=""
protocol=""
protocol_set=false
key_secret=""

while [ "$#" -gt 0 ]; do
	case "$1" in
	--list)
		jq -r '.profiles | to_entries[] | "\(.key)\t\(.value.provider)\t\(.value.model)\t\(.value.base_url)"' "$profiles_file"
		exit 0
		;;
	--dry-run)
		dry_run=true
		shift
		;;
	--set-key-stdin)
		set_key_stdin=true
		shift
		;;
	--provider)
		if [ $# -lt 2 ]; then
			echo "ERROR: --provider requires a value" >&2
			exit 2
		elif [[ "${2:-}" == -* ]]; then
			echo "ERROR: --provider requires a value (got '$2', which looks like an option)" >&2
			exit 2
		else
			provider="${2:-}"
			shift 2
		fi
		;;
	--base-url)
		if [ $# -lt 2 ]; then
			echo "ERROR: --base-url requires a value" >&2
			exit 2
		elif [[ "${2:-}" == -* ]]; then
			echo "ERROR: --base-url requires a value (got '$2', which looks like an option)" >&2
			exit 2
		else
			base_url="${2:-}"
			shift 2
		fi
		;;
	--model)
		if [ $# -lt 2 ]; then
			echo "ERROR: --model requires a value" >&2
			exit 2
		elif [[ "${2:-}" == -* ]]; then
			echo "ERROR: --model requires a value (got '$2', which looks like an option)" >&2
			exit 2
		else
			model="${2:-}"
			shift 2
		fi
		;;
	--opencode-model)
		if [ $# -lt 2 ]; then
			echo "ERROR: --opencode-model requires a value" >&2
			exit 2
		elif [[ "${2:-}" == -* ]]; then
			echo "ERROR: --opencode-model requires a value (got '$2', which looks like an option)" >&2
			exit 2
		else
			opencode_model="${2:-}"
			shift 2
		fi
		;;
	--protocol)
		if [ $# -lt 2 ]; then
			echo "ERROR: --protocol requires a value" >&2
			exit 2
		elif [[ "${2:-}" == -* ]]; then
			echo "ERROR: --protocol requires a value (got '$2', which looks like an option)" >&2
			exit 2
		else
			protocol="${2:-}"
			protocol_set=true
			shift 2
		fi
		;;
	-*)
		echo "Unknown option: $1" >&2
		exit 2
		;;
	*)
		if [ -n "$profile_name" ]; then
			echo "ERROR: unexpected argument: $1" >&2
			exit 2
		fi
		profile_name="$1"
		shift
		;;
	esac
done

if [ -n "$profile_name" ]; then
	if ! jq -e --arg p "$profile_name" '.profiles[$p] != null' "$profiles_file" >/dev/null; then
		echo "ERROR: Profile '$profile_name' not found in $profiles_file" >&2
		exit 1
	fi
	provider="${provider:-$(jq -r --arg p "$profile_name" '.profiles[$p].provider // empty' "$profiles_file")}"
	base_url="${base_url:-$(jq -r --arg p "$profile_name" '.profiles[$p].base_url // empty' "$profiles_file")}"
	model="${model:-$(jq -r --arg p "$profile_name" '.profiles[$p].model // empty' "$profiles_file")}"
	opencode_model="${opencode_model:-$(jq -r --arg p "$profile_name" '.profiles[$p].opencode_model // empty' "$profiles_file")}"
	if [ "$protocol_set" = false ]; then
		protocol="$(jq -r --arg p "$profile_name" '.profiles[$p].protocol // empty' "$profiles_file")"
	fi
	key_secret="$(jq -r --arg p "$profile_name" '.profiles[$p].key_secret // empty' "$profiles_file")"
fi
protocol="${protocol:-openai}"
case "$protocol" in
	openai|anthropic) ;;
	*)
		echo "ERROR: Unsupported protocol '$protocol' (expected openai|anthropic)" >&2
		exit 2
		;;
esac

if [ -z "$provider" ] || [ -z "$base_url" ] || [ -z "$model" ]; then
	echo "usage: $0 [--dry-run] [--set-key-stdin] <profile-name>" >&2
	echo "   or: $0 [--dry-run] --provider <p> --base-url <u> --model <m> [--opencode-model <om>] [--protocol openai|anthropic]" >&2
	exit 2
fi

if [ -z "$opencode_model" ]; then
	opencode_model="${provider}/${model}"
fi

use_anthropic="false"
if [ "$protocol" = "anthropic" ]; then
	use_anthropic="true"
fi

echo "=== Heretek-AI LLM Profile Cutover (dry_run=$dry_run) ==="
echo "  profile:            ${profile_name:-custom}"
echo "  LLM_PROVIDER:       $provider"
echo "  LLM_BASE_URL:       $base_url"
echo "  LLM_MODEL:          $model"
echo "  LLM_OPENCODE_MODEL: $opencode_model"
echo "  LLM_PROTOCOL:       $protocol (OCR_LLM_USE_ANTHROPIC=$use_anthropic)"

# Fleet-selected scoping (mirrors harden-org.sh section 6): org variables and
# secrets use visibility selected restricted to .github plus managed repos with
# actions_enabled=true from fleet-manifest.json. Never broaden to all repos:
# that would undo the harden-org selected-repository scoping.
fleet_repos=(".github")
while IFS= read -r _rname; do
	[ -n "$_rname" ] && fleet_repos+=("$_rname")
done < <(jq -r '.repositories[] | select(.actions_enabled == true) | .name' "$manifest")
fleet_repos_csv="$(
	IFS=,
	printf '%s' "${fleet_repos[*]}"
)"

set_org_var() {
	local name="$1"
	local value="$2"
	if [ "$dry_run" = true ]; then
		echo "[dry-run] Would set org variable $name=$value (visibility=selected, repos=$fleet_repos_csv)"
	else
		gh variable set "$name" --org "$org" --visibility selected --repos "$fleet_repos_csv" --body "$value"
		echo "Set org variable $name=$value (visibility=selected)"
	fi
}

set_org_secret() {
	local name="$1"
	local value="$2"
	if [ "$dry_run" = true ]; then
		echo "[dry-run] Would set org secret $name (visibility=selected, repos=$fleet_repos_csv)"
	else
		printf '%s' "$value" | gh secret set "$name" --org "$org" --visibility selected --repos "$fleet_repos_csv"
		echo "Set org secret $name (visibility=selected)"
	fi
}

# Canonical LLM_* org variables
set_org_var "LLM_PROVIDER" "$provider"
set_org_var "LLM_BASE_URL" "$base_url"
set_org_var "LLM_MODEL" "$model"
set_org_var "LLM_OPENCODE_MODEL" "$opencode_model"
set_org_var "LLM_PROTOCOL" "$protocol"

# Backwards-compatible legacy mirrors
set_org_var "OCR_LLM_URL" "$base_url"
set_org_var "OCR_LLM_MODEL" "$model"
set_org_var "OCR_LLM_USE_ANTHROPIC" "$use_anthropic"
set_org_var "OPENCODE_MODEL" "$opencode_model"

if [ "$set_key_stdin" = true ]; then
	api_key=""
	IFS= read -r api_key || true
	if [ -z "$api_key" ]; then
		echo "ERROR: Empty API key read from stdin." >&2
		exit 1
	fi
	if [ "$dry_run" = true ]; then
		echo "[dry-run] Would update org secrets (visibility=selected, repos=$fleet_repos_csv): LLM_API_KEY, OCR_LLM_TOKEN${key_secret:+, $key_secret}"
	else
		set_org_secret "LLM_API_KEY" "$api_key"
		set_org_secret "OCR_LLM_TOKEN" "$api_key"
		if [ -n "$key_secret" ] && [ "$key_secret" != "LLM_API_KEY" ] && [ "$key_secret" != "OCR_LLM_TOKEN" ]; then
			set_org_secret "$key_secret" "$api_key"
		fi
		echo "Updated org secrets: LLM_API_KEY, OCR_LLM_TOKEN${key_secret:+, $key_secret} (visibility=selected)"
	fi
fi
