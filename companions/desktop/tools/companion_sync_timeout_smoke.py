"""Exercise Desktop Companion pagination against a disposable loopback account."""
import argparse
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from threading import Event, Thread
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from desktop_fixture_env import cli_environment


CURSOR = 1689
ACCOUNT = "a" * 24


def entity(revision):
    return f"{revision:024x}"


def page(cursor, has_more, changed=True):
    changes = []
    if changed:
        changes.append({
            "type": "tracking", "id": entity(cursor), "revision": cursor,
            "value": {"media": {"id": entity(cursor), "kind": "GAME", "title": f"Fixture {cursor}"},
                      "rating": 8},
        })
    return {"cursor": cursor, "hasMore": has_more, "changes": changes}


@contextmanager
def fixture(mode):
    calls = []
    release = Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def respond(self, status, payload):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            assert self.path == "/api/login"
            self.rfile.read(int(self.headers["Content-Length"]))
            self.respond(200, {"accessToken": "loopback-fixture", "refreshToken": "unused-fixture",
                               "user": {"_id": ACCOUNT, "userName": "fixture"}})

        def do_GET(self):
            url = urlsplit(self.path)
            assert url.path == "/api/companion/v1/sync"
            assert self.headers["Authorization"] == "Bearer loopback-fixture"
            query = parse_qs(url.query)
            assert query["limit"] == ["100"]
            after, = query["after"]
            after = int(after)
            calls.append((after, monotonic()))
            if after == CURSOR:
                if mode == "cursor-conflict":
                    self.respond(409, {"error": {"code": "cursor_reset"}})
                    return
                if mode == "persistent-timeout" or sum(cursor == after for cursor, _ in calls) == 1:
                    release.wait(60)
                    return
            replies = {
                0: page(CURSOR - 1, False),
                CURSOR - 1: page(CURSOR, True),
                CURSOR: page(CURSOR + 1, True),
                CURSOR + 1: page(CURSOR + 2, False),
                CURSOR + 2: page(CURSOR + 2, False, changed=False),
            }
            self.respond(200, replies[after])

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/", calls
        finally:
            release.set()
            server.shutdown()
            thread.join()


@contextmanager
def desktop(binary, home, origin):
    env = cli_environment(home.parent)
    with subprocess.Popen(
        [str(binary), "--stream", "--data", str(home), "--renpy-save-root", env["RENPY_PATH_TO_SAVES"]],
        cwd=home.parent, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    ) as process:
        def call(op, **fields):
            process.stdin.write(json.dumps({"op": op, **fields}) + "\n")
            process.stdin.flush()
            return json.loads(process.stdout.readline())

        try:
            assert "result" in call("connect", origin=origin, email="fixture@example.test", password="disposable")
            yield call
        finally:
            process.stdin.close()
            assert process.wait(timeout=10) == 0


def snapshot(home):
    with closing(sqlite3.connect((home / "library.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
        cursor, = db.execute("SELECT cursor FROM companion_cursor").fetchone()
        complete, = db.execute("SELECT complete FROM companion_coverage").fetchone()
        changes = [row[0] for row in db.execute("SELECT revision FROM companion_change ORDER BY revision")]
    return {"cursor": cursor, "coverageComplete": bool(complete), "cachedRevisions": changes}


def run(binary, mode):
    with tempfile.TemporaryDirectory(prefix="omnilist-sync-timeout-") as temp, fixture(mode) as (origin, calls):
        home = Path(temp) / "desktop"
        expected_cursor = CURSOR + 2 if mode == "recovered" else CURSOR
        expected_revisions = list(range(CURSOR - 1, expected_cursor + 1))
        with desktop(binary, home, origin) as call:
            initial = call("companion_preview", reset=False)["result"]
            assert initial["cursor"] == CURSOR - 1
            pulled = call("companion_apply", plan=initial["id"], entities=[entity(CURSOR - 1)],
                          direction="pull", publish_collections=False)
            assert pulled["result"]["rows"][0]["applied"]
            start = monotonic()
            result = call("companion_preview", reset=False)
            elapsed = monotonic() - start
            if mode == "recovered":
                assert result["result"]["cursor"] == expected_cursor
            elif mode == "cursor-conflict":
                assert "HTTP 409" in result["error"]
            else:
                assert "timed out" in result["error"]

        persisted = snapshot(home)
        assert persisted == {"cursor": expected_cursor, "coverageComplete": mode == "recovered",
                             "cachedRevisions": expected_revisions}, persisted
        with desktop(binary, home, origin) as call:
            library = call("library")["result"]["media"]
            assert any(row["title"] == f"Fixture {CURSOR - 1}" and row["rating"] == 8 for row in library)
            if mode == "recovered":
                reopened = call("companion_preview", reset=False)["result"]
                assert reopened["cursor"] == expected_cursor
                assert {row["entity"] for row in reopened["rows"]} == {
                    entity(revision) for revision in expected_revisions[1:]
                }
        expected_requests = [0, CURSOR - 1, CURSOR]
        if mode in {"recovered", "persistent-timeout"}:
            expected_requests.append(CURSOR)
        if mode == "recovered":
            expected_requests.extend([CURSOR + 1, CURSOR + 2])
        afters = [cursor for cursor, _ in calls]
        assert afters == expected_requests, afters
        retry_delay = round(calls[3][1] - calls[2][1], 2) if mode in {"recovered", "persistent-timeout"} else None
        return {"scenario": mode, "requestedCursors": afters, "elapsedSeconds": round(elapsed, 2),
                "secondsBetweenAttempts": retry_delay, "persisted": persisted, "cachedLibraryReadback": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("mode", choices=("baseline", "recovered", "persistent-timeout", "cursor-conflict"))
    args = parser.parse_args()
    print(json.dumps(run(args.binary.resolve(strict=True), args.mode), indent=2))
