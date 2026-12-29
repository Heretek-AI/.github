#!/usr/bin/env python3
"""Report security-relevant changes in the GitHub organization.

Takes a read-only snapshot of members, apps, keys, webhooks, runners, secret
names, settings, rulesets, releases and leaked-secret alerts, compares it with
the previous one and sends an alert for each difference. `audit_org.py` answers
"is the organization set up correctly?"; this answers "what just changed?".

- The first run only records a baseline.
- State is saved after every alert was accepted, so a failed delivery is
  repeated on the next run instead of being lost.
- The heartbeat is sent last. If the run fails for any reason, it stays silent
  and the outside check raises the alarm.
- Secret values are never requested, stored or logged.

Configuration is documented in docs/github-watch.md. Standard library only,
plus `openssl` when signing in as a GitHub App.
"""

from __future__ import annotations

import argparse
import base64
import fnmatch
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

API = "https://api.github.com"
PAGE_SIZE = 100
MAX_PAGES = 50
MAX_ALERTS = 20
RELEASE_WINDOW = 30
RETRY_DELAYS = (2, 10)
STATE_VERSION = 1
CRITICAL = "critical"
WARNING = "warning"

Items = dict[str, Any]


class WatchError(RuntimeError):
    """The run cannot be trusted; nothing is saved and no heartbeat is sent."""


class Unreadable(Exception):
    """GitHub refuses this surface (missing permission or feature)."""


@dataclass(frozen=True)
class Rule:
    """How to report one kind of item. None means: do not report."""

    label: str
    added: str | None
    removed: str | None
    changed: str | None


@dataclass(frozen=True)
class Event:
    kind: str
    repo: str
    item: str
    title: str
    severity: str
    detail: str
    version: str = ""  # Tells two edits of the same item apart.

    @property
    def fingerprint(self) -> str:
        parts = (self.kind, self.repo, self.item, self.title, self.detail, self.version)
        text = "\0".join(parts)
        return "github-watch-" + hashlib.sha256(text.encode()).hexdigest()[:32]


RULES = {
    "members": Rule("Organization member", CRITICAL, WARNING, CRITICAL),
    "outside_collaborators": Rule("Outside collaborator", CRITICAL, None, None),
    "invitations": Rule("Invitation to the organization", CRITICAL, None, CRITICAL),
    "apps": Rule("Installed app", CRITICAL, WARNING, CRITICAL),
    "org_webhooks": Rule("Organization webhook", CRITICAL, WARNING, CRITICAL),
    "org_runners": Rule("Organization runner", CRITICAL, WARNING, WARNING),
    "org_secrets": Rule("Organization secret", WARNING, WARNING, WARNING),
    "org_settings": Rule("Organization setting", WARNING, CRITICAL, CRITICAL),
    "actions_settings": Rule("Actions setting", WARNING, CRITICAL, CRITICAL),
    "secret_alerts": Rule("Leaked secret", CRITICAL, None, None),
    "repos": Rule("Repository", WARNING, CRITICAL, WARNING),
    "deploy_keys": Rule("Deploy key", CRITICAL, WARNING, CRITICAL),
    "webhooks": Rule("Webhook", CRITICAL, WARNING, CRITICAL),
    "runners": Rule("Runner", CRITICAL, WARNING, WARNING),
    "secrets": Rule("Repository secret", WARNING, WARNING, WARNING),
    "rulesets": Rule("Branch or tag ruleset", WARNING, CRITICAL, CRITICAL),
    "releases": Rule("Release", None, CRITICAL, CRITICAL),
}

ORG_SETTINGS = (
    "default_repository_permission",
    "two_factor_requirement_enabled",
    "members_can_create_public_repositories",
    "members_can_change_repo_visibility",
    "members_can_delete_repositories",
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A followed redirect would carry the token to another host."""

    def redirect_request(self, *_args: Any, **_kwargs: Any) -> None:
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def parse(raw: bytes) -> Any:
    try:
        return json.loads(raw)
    except ValueError:
        return None


def http(url: str, headers: dict[str, str] | None = None, body: Any = None) -> tuple[int, Any]:
    """Return (status, parsed JSON or None). Raises WatchError without an answer."""
    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
        raise WatchError("only http and https addresses are allowed")
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, headers=headers or {})
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with OPENER.open(request, timeout=30) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        limited = error.headers.get("x-ratelimit-remaining") == "0"
        return (429 if limited else error.code), None
    except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
        raise WatchError(f"no answer: {type(error).__name__}") from error
    return status, parse(raw)


class GitHub:
    def __init__(self, token: str, sleep: Callable[[float], None] = time.sleep) -> None:
        self._sleep = sleep
        self._headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "github-watch",
        }

    def get(self, path: str) -> Any:
        """GET one path. Refusals raise Unreadable; trouble raises WatchError."""
        problem = ""
        for delay in (*RETRY_DELAYS, None):
            try:
                status, data = http(API + path, self._headers)
            except WatchError as error:
                problem = str(error)
            else:
                if status == 200 and data is not None:
                    return data
                if status in (403, 404):
                    raise Unreadable(f"HTTP {status}")
                problem = f"HTTP {status}"
                if status in (401, 429):
                    break
            if delay is not None:
                self._sleep(delay)
        raise WatchError(f"GitHub request failed for {path.split('?')[0]}: {problem}")

    def pages(self, path: str, field: str | None = None) -> list[dict[str, Any]]:
        """GET every page of a list, which may sit under `field`."""
        joiner = "&" if "?" in path else "?"
        items: list[dict[str, Any]] = []
        for page in range(1, MAX_PAGES + 1):
            data = self.get(f"{path}{joiner}per_page={PAGE_SIZE}&page={page}")
            batch = data.get(field) if field and isinstance(data, dict) else data
            if not isinstance(batch, list):
                raise WatchError(f"unexpected answer for {path.split('?')[0]}")
            items.extend(batch)
            if len(batch) < PAGE_SIZE:
                return items
        raise WatchError(f"too many pages for {path.split('?')[0]}")


# --- Snapshot -----------------------------------------------------------------


def read_members(gh: GitHub, base: str) -> Items:
    return {
        user["login"]: role
        for role in ("member", "admin")
        for user in gh.pages(f"{base}/members?role={role}")
    }


def read_invitations(gh: GitHub, base: str) -> Items:
    return {
        str(item["id"]): {"to": item.get("login") or "an email address", "role": item.get("role")}
        for item in gh.pages(f"{base}/invitations")
    }


def read_apps(gh: GitHub, base: str) -> Items:
    return {
        item["app_slug"]: {
            "repositories": item.get("repository_selection"),
            "permissions": item.get("permissions"),
            "events": sorted(item.get("events") or []),
        }
        for item in gh.pages(f"{base}/installations", "installations")
    }


def read_webhooks(gh: GitHub, base: str) -> Items:
    # The address can hold a token, so only its host is kept.
    return {
        str(item["id"]): {
            "host": urllib.parse.urlsplit((item.get("config") or {}).get("url", "")).hostname,
            "events": sorted(item.get("events") or []),
            "active": item.get("active"),
            "insecure_ssl": (item.get("config") or {}).get("insecure_ssl"),
        }
        for item in gh.pages(f"{base}/hooks")
    }


def read_runners(gh: GitHub, base: str) -> Items:
    return {
        item["name"]: sorted(label["name"] for label in item.get("labels", []))
        for item in gh.pages(f"{base}/actions/runners", "runners")
    }


def read_secrets(gh: GitHub, base: str) -> Items:
    return {
        item["name"]: {"updated": item.get("updated_at"), "visibility": item.get("visibility")}
        for item in gh.pages(f"{base}/actions/secrets", "secrets")
    }


def read_org_settings(gh: GitHub, base: str) -> Items:
    data = gh.get(base)
    settings = {key: data[key] for key in ORG_SETTINGS if data.get(key) is not None}
    if not settings:
        raise Unreadable("settings hidden from this token")
    return settings


def read_actions_settings(gh: GitHub, base: str) -> Items:
    data = gh.get(f"{base}/actions/permissions")
    approval = gh.get(f"{base}/actions/permissions/fork-pr-contributor-approval")
    return {
        "enabled_repositories": data.get("enabled_repositories"),
        "allowed_actions": data.get("allowed_actions"),
        "sha_pinning_required": data.get("sha_pinning_required"),
        "fork_approval": approval.get("approval_policy"),
    }


def read_secret_alerts(gh: GitHub, base: str) -> Items:
    path = f"{base}/secret-scanning/alerts?state=open&hide_secret=true"
    return {
        f"{item['repository']['name']}#{item['number']}": item.get("secret_type_display_name")
        for item in gh.pages(path)
    }


def read_deploy_keys(gh: GitHub, base: str) -> Items:
    return {
        str(item["id"]): {"title": item.get("title"), "read_only": item.get("read_only")}
        for item in gh.pages(f"{base}/keys")
    }


def read_rulesets(gh: GitHub, base: str) -> Items:
    return {
        str(item["id"]): {
            "name": item.get("name"),
            "enforcement": item.get("enforcement"),
            "updated": item.get("updated_at"),
        }
        for item in gh.pages(f"{base}/rulesets")
    }


def read_releases(gh: GitHub, base: str) -> Items:
    """The newest releases only; older ones leave the window without an alert."""
    return {
        item["tag_name"]: {
            "author": (item.get("author") or {}).get("login"),
            "published": item.get("published_at"),
            "files": {asset["name"]: asset.get("digest") for asset in item.get("assets", [])},
        }
        for item in gh.get(f"{base}/releases?per_page={RELEASE_WINDOW}")
        if not item.get("draft")
    }


Reader = Callable[[GitHub, str], Items]

ORG_READERS: dict[str, Reader] = {
    "members": read_members,
    "outside_collaborators": lambda gh, base: {
        user["login"]: True for user in gh.pages(f"{base}/outside_collaborators")
    },
    "invitations": read_invitations,
    "apps": read_apps,
    "org_webhooks": read_webhooks,
    "org_runners": read_runners,
    "org_secrets": read_secrets,
    "org_settings": read_org_settings,
    "actions_settings": read_actions_settings,
    "secret_alerts": read_secret_alerts,
}

REPO_READERS: dict[str, Reader] = {
    "deploy_keys": read_deploy_keys,
    "webhooks": read_webhooks,
    "runners": read_runners,
    "secrets": read_secrets,
    "rulesets": read_rulesets,
    "releases": read_releases,
}


def take_snapshot(gh: GitHub, org: str) -> tuple[dict[str, Items], list[str]]:
    """Return (surfaces by name, names of surfaces GitHub refused)."""
    org_base = f"/orgs/{urllib.parse.quote(org, safe='')}"
    try:
        listing = gh.pages(f"{org_base}/repos?type=all")
    except Unreadable as error:
        raise WatchError(f"cannot list repositories: {error}") from error
    if not listing:
        raise WatchError("GitHub returned no repositories")

    surfaces: dict[str, Items] = {
        "repos": {
            repo["name"]: {"visibility": repo.get("visibility"), "archived": repo.get("archived")}
            for repo in listing
        }
    }
    refused: list[str] = []

    def read(name: str, reader: Reader, base: str) -> None:
        try:
            surfaces[name] = reader(gh, base)
        except Unreadable:
            refused.append(name)

    for kind, reader in ORG_READERS.items():
        read(kind, reader, org_base)
    for repo in listing:
        if repo.get("archived"):
            continue
        quoted = urllib.parse.quote(repo["name"], safe="")
        repo_base = f"/repos/{org_base.removeprefix('/orgs/')}/{quoted}"
        for kind, reader in REPO_READERS.items():
            read(f"{kind}/{repo['name']}", reader, repo_base)
    return surfaces, sorted(refused)


# --- Comparison ---------------------------------------------------------------


def describe(item: str, value: Any) -> str:
    """A readable name for an item whose key is only a number."""
    if isinstance(value, dict):
        for field in ("title", "name", "host", "to"):
            if value.get(field):
                return str(value[field])
    return item


def changed_fields(old: Any, new: Any) -> str:
    if isinstance(old, dict) and isinstance(new, dict):
        names = sorted(key for key in old.keys() | new.keys() if old.get(key) != new.get(key))
        return "Changed: " + ", ".join(names)
    return f"{old} -> {new}"


def release_problem(old: dict[str, Any], new: dict[str, Any]) -> str | None:
    """Files added later are normal for a build; replaced or lost files are not."""
    before, after = old["files"], new["files"]
    lost = sorted(name for name in before if name not in after)
    replaced = sorted(name for name in before if name in after and before[name] != after[name])
    parts = []
    if replaced:
        parts.append("Replaced files: " + ", ".join(replaced))
    if lost:
        parts.append("Removed files: " + ", ".join(lost))
    return ". ".join(parts) or None


def compare_releases(repo: str, old: Items, new: Items, publishers: set[str]) -> list[Event]:
    events = []

    def add(tag: str, title: str, detail: str) -> None:
        events.append(Event("releases", repo, tag, title, CRITICAL, detail))

    for tag, value in new.items():
        if tag not in old:
            if value["author"] not in publishers:
                add(tag, f"Release published by hand: {tag}", f"Published by {value['author']}")
            continue
        problem = release_problem(old[tag], value)
        if problem:
            add(tag, f"Release files changed: {tag}", problem)

    full = len(new) >= RELEASE_WINDOW
    oldest = min((value["published"] or "" for value in new.values()), default="")
    for tag, value in old.items():
        # In a full window, anything older than its last entry simply moved out.
        if tag not in new and not (full and (value["published"] or "") <= oldest):
            add(tag, f"Release removed: {tag}", f"Was published by {value['author']}")
    return events


def severity_of_change(kind: str, rule: Rule, old: Any, new: Any) -> str | None:
    if kind == "repos" and old["visibility"] != "public" and new["visibility"] == "public":
        return CRITICAL
    return rule.changed


def compare_surface(surface: str, old: Items, new: Items, publishers: set[str]) -> list[Event]:
    kind, _, repo = surface.partition("/")
    if kind == "releases":
        return compare_releases(repo, old, new, publishers)
    rule = RULES[kind]
    events = []

    def add(item: str, value: Any, verb: str, severity: str | None, detail: str) -> None:
        if severity:
            title = f"{rule.label} {verb}: {describe(item, value)}"
            version = json.dumps(value, sort_keys=True)
            events.append(Event(kind, repo, item, title, severity, detail, version))

    for item, value in new.items():
        if item not in old:
            add(item, value, "added", rule.added, "")
        elif old[item] != value:
            severity = severity_of_change(kind, rule, old[item], value)
            add(item, value, "changed", severity, changed_fields(old[item], value))
    for item, value in old.items():
        if item not in new:
            add(item, value, "removed", rule.removed, "")
    return events


def compare(
    state: dict[str, Any], surfaces: dict[str, Items], refused: list[str], publishers: set[str]
) -> list[Event]:
    previous = state["surfaces"]
    events: list[Event] = []
    for surface, items in surfaces.items():
        repo = surface.partition("/")[2]
        if surface in previous:
            old = previous[surface]
        elif repo and repo not in previous["repos"]:
            old = {}  # A new repository: report what it already carries.
        else:
            continue  # Readable for the first time: this is its baseline.
        events.extend(compare_surface(surface, old, items, publishers))
    for surface in refused:
        if surface not in state["refused"]:
            kind, _, repo = surface.partition("/")
            title = f"GitHub check can no longer read: {surface}"
            events.append(
                Event(kind, repo, "unreadable", title, WARNING, "This part is not watched")
            )
    return events


def merge_state(
    state: dict[str, Any] | None, surfaces: dict[str, Items], refused: list[str]
) -> dict[str, Any]:
    """Keep the last known value of parts not read now, except deleted repositories."""
    previous = state["surfaces"] if state else {}
    kept = {
        name: items
        for name, items in previous.items()
        if "/" not in name or name.partition("/")[2] in surfaces["repos"]
    }
    return {"version": STATE_VERSION, "surfaces": {**kept, **surfaces}, "refused": refused}


# --- State and delivery -------------------------------------------------------


def load_state(path: pathlib.Path) -> dict[str, Any] | None:
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except ValueError as error:
        raise WatchError("the state file is damaged") from error
    if not isinstance(state, dict) or state.get("version") != STATE_VERSION:
        raise WatchError("the state file has an unknown version")
    return state


def save_state(path: pathlib.Path, state: dict[str, Any]) -> None:
    handle, name = tempfile.mkstemp(dir=path.parent, prefix=path.name)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(state, stream, sort_keys=True)
        os.replace(name, path)
    except BaseException:
        pathlib.Path(name).unlink(missing_ok=True)
        raise


def limit(events: list[Event]) -> list[Event]:
    """Most serious first; a flood becomes one closing alert."""
    ordered = sorted(events, key=lambda event: event.severity != CRITICAL)
    if len(ordered) <= MAX_ALERTS:
        return ordered
    rest = ordered[MAX_ALERTS - 1 :]
    title = f"GitHub check: {len(rest)} more changes"
    detail = "See the github-watch log for all of them"
    worst = CRITICAL if any(event.severity == CRITICAL for event in rest) else WARNING
    digest = hashlib.sha256("".join(e.fingerprint for e in rest).encode()).hexdigest()
    return [*ordered[: MAX_ALERTS - 1], Event("overflow", "", digest, title, worst, detail)]


def deliver(event: Event, org: str, url: str, token: str) -> None:
    where = f"{org}/{event.repo}" if event.repo else org
    status, _ = http(
        url,
        {"Authorization": f"Bearer {token}"},
        {
            "status": "firing",
            "fingerprint": event.fingerprint,
            "title": f"{event.title} ({where})",
            "message": event.detail or event.title,
            "severity": event.severity,
            "event_link": f"https://github.com/{where}",
            "labels": {
                "source": "github-watch",
                "kind": event.kind,
                "repository": event.repo or org,
            },
        },
    )
    if not 200 <= status < 300:
        raise WatchError(f"the alert was refused: HTTP {status}")


def log(record: dict[str, Any]) -> None:
    print(json.dumps(record, sort_keys=True), flush=True)


# --- Sign-in and command line -------------------------------------------------


def encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def app_token(app_id: str, installation: str, key_file: str) -> str:
    """Trade the app's private key for a token that lasts one hour."""
    if not installation.isdigit():
        raise WatchError("GITHUB_WATCH_INSTALLATION_ID must be a number")
    now = int(time.time())
    claims = {"iat": now - 60, "exp": now + 540, "iss": app_id}
    unsigned = ".".join(
        encode(json.dumps(part).encode()) for part in ({"alg": "RS256", "typ": "JWT"}, claims)
    )
    signed = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", key_file],
        input=unsigned.encode(),
        capture_output=True,
        check=False,
    )
    if signed.returncode != 0:
        raise WatchError("openssl could not sign with the app's private key")
    status, data = http(
        f"{API}/app/installations/{installation}/access_tokens",
        {
            "Authorization": f"Bearer {unsigned}.{encode(signed.stdout)}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "github-watch",
        },
        {},
    )
    if status != 201 or not data:
        raise WatchError(f"GitHub refused the app sign-in: HTTP {status}")
    return data["token"]


def setting(name: str, default: str | None = None) -> str:
    value = os.environ.get(f"GITHUB_WATCH_{name}", default)
    if value is None:
        raise WatchError(f"GITHUB_WATCH_{name} is not set")
    return value


def secret(name: str) -> str:
    path = pathlib.Path(setting(f"{name}_FILE"))
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError as error:
        raise WatchError(f"cannot read the file in GITHUB_WATCH_{name}_FILE") from error


def heartbeat_address() -> str:
    """Join the address and its token. The file must not be able to pick the host."""
    base, token = setting("HEARTBEAT_URL"), secret("HEARTBEAT_TOKEN")
    if not base.endswith("/"):
        raise WatchError("GITHUB_WATCH_HEARTBEAT_URL must end with /")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", token):
        raise WatchError("the heartbeat token may hold only letters, digits, - and _")
    return base + token


def sign_in() -> str:
    if os.environ.get("GITHUB_WATCH_TOKEN_FILE"):
        return secret("TOKEN")
    return app_token(setting("APP_ID"), setting("INSTALLATION_ID"), setting("APP_KEY_FILE"))


def words(name: str, default: str) -> set[str]:
    return {word.strip() for word in setting(name, default).split(",") if word.strip()}


def run(dry_run: bool) -> None:
    org = setting("ORG")
    state_path = pathlib.Path(setting("STATE_FILE"))
    state = load_state(state_path)
    surfaces, refused = take_snapshot(GitHub(sign_in()), org)

    if state is None:
        detail = "Not readable: " + ", ".join(refused) if refused else "Everything is readable"
        title = f"GitHub check started: watching {len(surfaces['repos'])} repositories"
        events = [Event("baseline", "", "baseline", title, WARNING, detail)]
    else:
        events = compare(state, surfaces, refused, words("PUBLISHERS", "github-actions[bot]"))
        ignored = words("IGNORE", "")
        events = [
            event
            for event in events
            if not any(
                fnmatch.fnmatchcase(f"{event.kind}/{event.repo}/{event.item}", pattern)
                for pattern in ignored
            )
        ]

    for event in events:
        log({"event": "change", "fingerprint": event.fingerprint, **vars(event)})
    if dry_run:
        log({"event": "dry-run", "changes": len(events), "refused": refused})
        return

    if events:
        url, token = setting("WEBHOOK_URL"), secret("WEBHOOK_TOKEN")
        for event in limit(events):
            deliver(event, org, url, token)
    save_state(state_path, merge_state(state, surfaces, refused))
    if os.environ.get("GITHUB_WATCH_HEARTBEAT_URL"):
        status, _ = http(heartbeat_address())
        if not 200 <= status < 300:
            raise WatchError(f"the heartbeat was refused: HTTP {status}")
    log({"event": "done", "changes": len(events), "refused": refused})


def main() -> int:
    parser = argparse.ArgumentParser(description="Report changes in the GitHub organization.")
    parser.add_argument(
        "--dry-run", action="store_true", help="print the changes; send and save nothing"
    )
    args = parser.parse_args()
    try:
        run(args.dry_run)
    except WatchError as error:
        log({"event": "failed", "reason": str(error)})
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
