"""Run with: python3 -m unittest discover -s scripts/test -p 'test_*.py'"""

from __future__ import annotations

import base64
import contextlib
import copy
import http.server
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import github_watch as watch

BOT = "github-actions[bot]"


def release(author: str = BOT, published: str = "2026-01-01", **files: str) -> dict:
    return {"author": author, "published": published, "files": files}


def base_surfaces() -> dict:
    return {
        "repos": {"app": {"visibility": "public", "archived": False}},
        "members": {"owner": "admin"},
        "org_settings": {"two_factor_requirement_enabled": True},
        "deploy_keys/app": {},
        "rulesets/app": {"1": {"name": "main", "enforcement": "active", "updated": "a"}},
        "releases/app": {"v1": release(tar="sha256:1")},
    }


def diff(new: dict, old: dict | None = None, refused: list | None = None) -> list:
    state = {"surfaces": old or base_surfaces(), "refused": []}
    return watch.compare(state, new, refused or [], {BOT})


class CompareTest(unittest.TestCase):
    def one(self, events: list, title: str, severity: str) -> watch.Event:
        self.assertEqual([(e.title, e.severity) for e in events], [(title, severity)])
        return events[0]

    def test_no_change_is_silent(self) -> None:
        self.assertEqual(diff(base_surfaces()), [])

    def test_new_admin(self) -> None:
        new = base_surfaces()
        new["members"]["stranger"] = "admin"
        self.one(diff(new), "Organization member added: stranger", watch.CRITICAL)

    def test_member_becomes_admin(self) -> None:
        old = base_surfaces()
        old["members"]["friend"] = "member"
        new = copy.deepcopy(old)
        new["members"]["friend"] = "admin"
        event = self.one(diff(new, old), "Organization member changed: friend", watch.CRITICAL)
        self.assertEqual(event.detail, "member -> admin")

    def test_setting_weakened(self) -> None:
        new = base_surfaces()
        new["org_settings"]["two_factor_requirement_enabled"] = False
        title = "Organization setting changed: two_factor_requirement_enabled"
        self.one(diff(new), title, watch.CRITICAL)

    def test_deploy_key_is_named(self) -> None:
        new = base_surfaces()
        new["deploy_keys/app"]["7"] = {"title": "laptop", "read_only": False}
        event = self.one(diff(new), "Deploy key added: laptop", watch.CRITICAL)
        self.assertEqual(event.repo, "app")

    def test_ruleset_disabled_and_deleted(self) -> None:
        new = base_surfaces()
        new["rulesets/app"]["1"]["enforcement"] = "disabled"
        self.one(diff(new), "Branch or tag ruleset changed: main", watch.CRITICAL)
        new["rulesets/app"] = {}
        self.one(diff(new), "Branch or tag ruleset removed: main", watch.CRITICAL)

    def test_two_edits_of_one_item_are_two_alerts(self) -> None:
        prints = set()
        for updated in ("b", "c"):
            new = base_surfaces()
            new["rulesets/app"]["1"]["updated"] = updated
            prints.add(diff(new)[0].fingerprint)
        self.assertEqual(len(prints), 2)

    def test_private_repository_made_public(self) -> None:
        old = base_surfaces()
        old["repos"]["app"]["visibility"] = "private"
        self.one(diff(base_surfaces(), old), "Repository changed: app", watch.CRITICAL)

    def test_new_repository_reports_what_it_carries(self) -> None:
        new = base_surfaces()
        new["repos"]["extra"] = {"visibility": "private", "archived": False}
        new["deploy_keys/extra"] = {"9": {"title": "k", "read_only": True}}
        titles = [event.title for event in diff(new)]
        self.assertEqual(titles, ["Repository added: extra", "Deploy key added: k"])

    def test_surface_readable_for_the_first_time_is_a_baseline(self) -> None:
        new = base_surfaces()
        new["apps"] = {"some-app": {}}
        self.assertEqual(diff(new), [])

    def test_lost_access_is_reported_once_and_not_as_removal(self) -> None:
        new = base_surfaces()
        del new["members"]
        self.one(
            diff(new, refused=["members"]),
            "GitHub check can no longer read: members",
            watch.WARNING,
        )
        state = {"surfaces": base_surfaces(), "refused": ["members"]}
        self.assertEqual(watch.compare(state, new, ["members"], {BOT}), [])
        merged = watch.merge_state(state, new, ["members"])
        self.assertEqual(merged["surfaces"]["members"], {"owner": "admin"})


class ReleaseTest(unittest.TestCase):
    def titles(self, old: dict, new: dict) -> list[str]:
        return [e.title for e in watch.compare_releases("app", old, new, {BOT})]

    def test_build_release_and_later_files_are_silent(self) -> None:
        old = {"v1": release(tar="1")}
        new = {"v1": release(tar="1", sums="2"), "v2": release()}
        self.assertEqual(self.titles(old, new), [])

    def test_release_by_hand(self) -> None:
        self.assertEqual(
            self.titles({}, {"v1": release("someone")}), ["Release published by hand: v1"]
        )

    def test_replaced_and_lost_files(self) -> None:
        events = watch.compare_releases(
            "app", {"v1": release(a="1", b="2")}, {"v1": release(a="9")}, {BOT}
        )
        self.assertEqual(events[0].detail, "Replaced files: a. Removed files: b")

    def test_deleted_release(self) -> None:
        self.assertEqual(self.titles({"v1": release()}, {}), ["Release removed: v1"])

    def test_full_window_drops_old_releases_silently(self) -> None:
        window = {
            f"v{n}": release(published=f"2026-02-{n:02}") for n in range(1, watch.RELEASE_WINDOW)
        }
        old = {"v0": release(published="2026-01-01"), **window}
        new = {**window, "new": release(published="2026-03-01")}
        self.assertEqual(self.titles(old, new), [])
        del new["v5"]
        new["newer"] = release(published="2026-03-02")
        self.assertEqual(self.titles(old, new), ["Release removed: v5"])


class LimitTest(unittest.TestCase):
    def test_flood_keeps_the_serious_ones(self) -> None:
        def event(number: int, severity: str) -> watch.Event:
            return watch.Event("secrets", "app", str(number), "t", severity, "")

        events = [event(n, watch.WARNING) for n in range(30)] + [event(99, watch.CRITICAL)]
        kept = watch.limit(events)
        self.assertEqual(len(kept), watch.MAX_ALERTS)
        self.assertEqual(kept[0].item, "99")
        self.assertEqual(kept[-1].title, "GitHub check: 12 more changes")


class GitHubTest(unittest.TestCase):
    def call(self, answers: list) -> tuple:
        sleeps: list = []
        with mock.patch.object(watch, "http", side_effect=answers) as fake:
            try:
                return watch.GitHub("t", sleeps.append).get("/x"), sleeps, fake
            except (watch.WatchError, watch.Unreadable) as error:
                return error, sleeps, fake

    def test_retries_then_succeeds(self) -> None:
        result, sleeps, _ = self.call([(502, None), watch.WatchError("no answer"), (200, {"a": 1})])
        self.assertEqual((result, sleeps), ({"a": 1}, [2, 10]))

    def test_trouble_fails_the_run(self) -> None:
        self.assertIsInstance(self.call([(500, None)] * 3)[0], watch.WatchError)
        for status in (401, 429):
            error, sleeps, _ = self.call([(status, None)])
            self.assertIsInstance(error, watch.WatchError)
            self.assertEqual(sleeps, [])

    def test_refusal_is_not_trouble(self) -> None:
        self.assertIsInstance(self.call([(403, None)])[0], watch.Unreadable)

    def test_all_pages_are_read(self) -> None:
        full = [{"n": n} for n in range(watch.PAGE_SIZE)]
        with mock.patch.object(watch, "http", side_effect=[(200, full), (200, [{"n": -1}])]):
            self.assertEqual(len(watch.GitHub("t").pages("/x")), watch.PAGE_SIZE + 1)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.posts.append((self.headers["Authorization"], json.loads(body)))
        self.send_response(self.server.status)
        self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/elsewhere")
        self.end_headers()

    def do_GET(self) -> None:
        self.server.beats += self.path == "/push/beat-token"
        self.send_response(200)
        self.end_headers()

    def log_message(self, *_args: object) -> None:
        """Keep the test output clean."""


class RunTest(unittest.TestCase):
    """The whole run against a real local web server; only GitHub is faked."""

    def setUp(self) -> None:
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.posts, self.server.beats, self.server.status = [], 0, 202
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        address = f"http://127.0.0.1:{self.server.server_port}"
        for name, text in {"gh": "gh-token", "hook": "hook-token", "beat": "beat-token"}.items():
            (root / name).write_text(text + "\n", encoding="utf-8")
        self.state = root / "state.json"
        self.beat = root / "beat"
        env = {
            "ORG": "Example",
            "STATE_FILE": str(self.state),
            "TOKEN_FILE": str(root / "gh"),
            "WEBHOOK_URL": address,
            "WEBHOOK_TOKEN_FILE": str(root / "hook"),
            "HEARTBEAT_URL": address + "/push/",
            "HEARTBEAT_TOKEN_FILE": str(root / "beat"),
        }
        patch = mock.patch.dict(os.environ, {f"GITHUB_WATCH_{k}": v for k, v in env.items()})
        patch.start()
        self.addCleanup(patch.stop)
        self.surfaces = base_surfaces()

    def go(self, *args: str) -> int:
        answer = (copy.deepcopy(self.surfaces), [])
        with (
            mock.patch.object(watch, "take_snapshot", return_value=answer),
            mock.patch.object(sys, "argv", ["github_watch.py", *args]),
            contextlib.redirect_stdout(io.StringIO()) as self.output,
        ):
            return watch.main()

    def test_baseline_change_and_quiet_run(self) -> None:
        self.assertEqual(self.go(), 0)
        self.assertIn("GitHub check started", self.server.posts[0][1]["title"])
        self.surfaces["members"]["stranger"] = "admin"
        self.assertEqual(self.go(), 0)
        token, alert = self.server.posts[1]
        self.assertEqual(token, "Bearer hook-token")
        self.assertEqual(alert["title"], "Organization member added: stranger (Example)")
        self.assertEqual(alert["severity"], "critical")
        self.assertEqual(self.go(), 0)
        self.assertEqual((len(self.server.posts), self.server.beats), (2, 3))
        self.assertEqual(self.state.stat().st_mode & 0o077, 0)

    def test_failed_delivery_is_repeated_and_stops_the_heartbeat(self) -> None:
        self.go()
        self.surfaces["members"]["stranger"] = "admin"
        for status in (500, 302):
            self.server.status = status
            self.assertEqual(self.go(), 1)
        self.assertEqual(self.server.beats, 1)
        self.server.status = 202
        self.assertEqual(self.go(), 0)
        self.assertIn("stranger", self.server.posts[-1][1]["title"])

    def test_dry_run_sends_and_saves_nothing(self) -> None:
        self.assertEqual(self.go("--dry-run"), 0)
        self.assertEqual((self.server.posts, self.server.beats), ([], 0))
        self.assertFalse(self.state.exists())

    def test_heartbeat_file_cannot_pick_the_host(self) -> None:
        for text in ("@example.com/", "http://example.com/", "../other", ""):
            self.beat.write_text(text, encoding="utf-8")
            self.assertEqual(self.go(), 1)
            self.assertIn("heartbeat token", self.output.getvalue())
        self.beat.write_text("beat-token", encoding="utf-8")
        with mock.patch.dict(os.environ, {"GITHUB_WATCH_HEARTBEAT_URL": "http://127.0.0.1"}):
            self.assertEqual(self.go(), 1)
        self.assertEqual(self.server.beats, 0)

    def test_ignore_list(self) -> None:
        self.go()
        self.surfaces["deploy_keys/app"]["7"] = {"title": "laptop", "read_only": True}
        with mock.patch.dict(os.environ, {"GITHUB_WATCH_IGNORE": "deploy_keys/app/*"}):
            self.assertEqual(self.go(), 0)
        self.assertEqual(len(self.server.posts), 1)

    def test_damaged_state_fails_instead_of_starting_over(self) -> None:
        self.state.write_text("{", encoding="utf-8")
        self.assertEqual(self.go(), 1)
        self.assertIn("damaged", self.output.getvalue())
        self.assertEqual(self.server.beats, 0)


class SignInTest(unittest.TestCase):
    def test_app_key_signs_a_valid_request(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            key, public = root / "key.pem", root / "public.pem"

            def openssl(*args: str) -> None:
                subprocess.run(["openssl", *args], check=True, capture_output=True)

            openssl("genrsa", "-out", str(key), "2048")
            openssl("rsa", "-in", str(key), "-pubout", "-out", str(public))
            with mock.patch.object(watch, "http", return_value=(201, {"token": "short"})) as fake:
                self.assertEqual(watch.app_token("12", "34", str(key)), "short")
            signed = fake.call_args.args[1]["Authorization"].removeprefix("Bearer ")
            unsigned, _, signature = signed.rpartition(".")
            (root / "text").write_text(unsigned, encoding="utf-8")
            padded = signature + "=" * (-len(signature) % 4)
            (root / "sig").write_bytes(base64.urlsafe_b64decode(padded))
            files = ("-signature", str(root / "sig"), str(root / "text"))
            openssl("dgst", "-sha256", "-verify", str(public), *files)

    def test_wrong_key_fails(self) -> None:
        with self.assertRaises(watch.WatchError):
            watch.app_token("12", "34", os.devnull)


class SnapshotTest(unittest.TestCase):
    def test_reads_fields_and_never_keeps_secrets(self) -> None:
        def answer(url: str, *_args: object) -> tuple:
            path = url.removeprefix(watch.API).split("?")[0]
            if path == "/orgs/Example/repos":
                return 200, [
                    {"name": "app", "visibility": "public", "archived": False},
                    {"name": "old", "visibility": "public", "archived": True},
                ]
            if path == "/orgs/Example/hooks":
                config = {"url": "https://hooks.example.com/TOP-SECRET", "secret": "TOP-SECRET"}
                return 200, [{"id": 1, "config": config, "events": ["push"], "active": True}]
            if path == "/orgs/Example/secret-scanning/alerts":
                return 200, [
                    {
                        "number": 3,
                        "secret": "TOP-SECRET",
                        "secret_type_display_name": "A Token",
                        "repository": {"name": "app"},
                    }
                ]
            if path == "/repos/Example/app/releases":
                files = [{"name": "tar", "digest": "sha256:1"}]
                return 200, [
                    {
                        "tag_name": "v1",
                        "author": {"login": BOT},
                        "published_at": "x",
                        "assets": files,
                    },
                    {"tag_name": "v2", "draft": True},
                ]
            return 403, None

        with mock.patch.object(watch, "http", side_effect=answer):
            surfaces, refused = watch.take_snapshot(watch.GitHub("t"), "Example")
        self.assertNotIn("TOP-SECRET", json.dumps(surfaces))
        self.assertEqual(surfaces["org_webhooks"]["1"]["host"], "hooks.example.com")
        self.assertEqual(surfaces["secret_alerts"], {"app#3": "A Token"})
        self.assertEqual(list(surfaces["releases/app"]), ["v1"])
        self.assertIn("members", refused)
        self.assertFalse([name for name in refused if name.endswith("/old")])


if __name__ == "__main__":
    unittest.main()
