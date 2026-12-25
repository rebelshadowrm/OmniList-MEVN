"""Offline, synthetic account failures against the real Desktop stream and SQLite."""
from argparse import ArgumentParser
from collections import Counter
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from secrets import token_urlsafe
import socket
import sqlite3
import subprocess
from tempfile import TemporaryDirectory, gettempdir
from threading import Event, Thread
import time
from urllib.parse import parse_qs, urlsplit

OWNER = "1" * 24
OTHER = "2" * 24
ENTITY = "3" * 24
TRACKING = "4" * 24
SCOPE = "companion.catalog companion.tracking"
CLIENT = "omnilist-desktop"


class Service:
    def __init__(self):
        self.owner = OWNER
        self.access = token_urlsafe(32)
        self.counters = Counter()
        self.requests = []
        self.committed = {}
        self.revision = 1
        self.tracking = dict(status="playing", progress=24, rating=None, notes="fixture",
                             installedVersion={"value": "1.0"}, lastPlayedVersion={"value": "0.9"},
                             following=True)
        self.mode = ""
        self.revised = True
        self.wake = True
        self.release = Event()
        self.read_error = ""
        self.interest_error = False
        self.failures = 0
        self.owner_conflict = False
        self.inventory = None
        self.wrong_receipt_owner = False
        self.enrollment = None

    def change(self, patch):
        self.tracking.update(patch)
        self.revision += 1

    def sync(self, query):
        after = int(query["after"][0])
        revised = "savedWorkRevision" in query
        if self.owner == OTHER:
            return dict(cursor=0, hasMore=False, changes=[])
        if revised:
            assert self.revised
            value = dict(tracking=self.tracking, mediaId=ENTITY,
                         trackingId=TRACKING, trackingRevision=self.revision)
        else:
            value = dict(self.tracking, media={"id": ENTITY, "kind": "GAME", "title": "Fixture",
                         "externalRefs": [{"provider": "F95", "domain": "GAME", "externalId": "99101"}]})
        rows = [dict(type="tracking", revision=self.revision, id=TRACKING, value=value)]
        return dict(cursor=self.revision, changes=rows if after < self.revision else [], hasMore=False)


@contextmanager
def service():
    api = Service()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def respond(self, value, status=200, retry=None):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Content-Type", "application/json")
            if retry:
                self.send_header("Retry-After", str(retry))
            self.end_headers()
            if status != 204:
                self.wfile.write(data)

        def authorized(self):
            assert self.headers.get("Authorization") == "Bearer " + api.access

        def do_GET(self):
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            op = url.path.split("/")[-1]
            api.counters[op] += 1
            if op == "capabilities":
                if api.wake:
                    time.sleep(0.55)
                    api.wake = False
                return self.respond(dict(available=True, linkHandoff=True,
                    **({"savedWork": dict(revision=1, gameEnrollment=True, gameInterests={"revision": 1},
                       **({"desktopInventory": {"revision": 1}} if api.inventory is not None else {}),
                       gameTrackingStatuses=["playing", "caught-up"])} if api.revised else {})))
            if api.enrollment and url.path.startswith("/api/catalog/games/"):
                assert query == {"refresh":["false"]}
                return self.respond(api.enrollment.detail(op))
            self.authorized()
            if op == "account":
                return self.respond(dict(id=OTHER if api.owner_conflict else api.owner,
                    username="fixture", client_id=CLIENT, scope=SCOPE))
            if op == "game-interests":
                assert api.revised
                if api.owner == OTHER:
                    return self.respond(dict(ownerId=OTHER, rows=[], next=None))
                tail = "after" in query
                if tail and api.interest_error:
                    return self.respond(dict(ownerId=OTHER, rows=[], next=None))
                rows = [dict(id=f"{n:024x}", provider="F95", externalId=str(n), title="Fixture",
                             state="watchlist", revision=1, verified=n == 99101,
                             mediaId=ENTITY if n == 99101 else None,
                             trackingId=TRACKING if n == 99101 else None, conflict=False)
                        for n in ([99101] if tail else range(99102, 99152))]
                return self.respond(dict(ownerId=OWNER, rows=rows, next=None if tail else "second"))
            if op == "sync":
                if api.read_error:
                    status, api.read_error = api.read_error, ""
                    return self.respond({}, status, 1 if status == 429 else None)
                return self.respond(api.sync(query))
            if op == "history":
                assert api.revised
                return self.respond(dict(trackingId=TRACKING, events=[]))
            raise AssertionError("Unknown fixture endpoint")

        def do_PUT(self):
            assert self.path == "/api/companion/v1/desktop-inventory" and api.inventory is not None
            self.authorized()
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            api.inventory.append((api.owner, body))
            self.respond(dict(revision=1, ownerId=OTHER if api.wrong_receipt_owner else api.owner,
                              count=len(body["records"]), capturedAt=body["capturedAt"]))

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            op = urlsplit(self.path).path.split("/")[-1]
            api.counters[op] += 1
            if op == "device":
                return self.respond(dict(device_code=token_urlsafe(32), user_code="BCDFG-HJKLM",
                    verification_uri=api.origin + "/link", expires_in=120, interval=1))
            if op == "token":
                return self.respond(dict(access_token=api.access, refresh_token=token_urlsafe(32),
                    token_type="Bearer", scope=SCOPE))
            self.authorized()
            if op == "revoke":
                return self.respond({}, 204)
            if api.enrollment and op in ("resolve", "imports"):
                return self.respond(api.enrollment.post(op, body, self.headers.get("Idempotency-Key")))
            assert api.owner == OWNER and op == ("imports" if api.revised else "mutations")
            key = self.headers.get("Idempotency-Key")
            assert key and len(key) == 64
            if api.revised:
                row, = body["rows"]
                assert body["savedWorkRevision"] == 1 and body["existing"] == "update"
                assert row["trackingId"] == TRACKING and row["media"]["id"] == ENTITY
            else:
                row = body
                assert row["id"] == TRACKING and "savedWorkRevision" not in row
            api.requests.append((key, body, time.monotonic()))
            mode, api.mode = api.mode, ""
            if mode == "throttle":
                return self.respond({}, 429, 1)
            if mode == "defer":
                return self.respond({}, 429, 30)
            if mode == "server":
                return self.respond({}, 503)
            if mode == "staging":
                return self.respond({"staged": True}, 202)
            if mode == "stale":
                api.change({"rating": 9})
                return self.respond({}, 409)
            if key in api.committed:
                assert body == api.committed[key]
            else:
                assert row["baseRevision"] == api.revision
                api.change(row["patch"])
                api.committed[key] = body
            if mode == "disconnect":
                self.connection.shutdown(socket.SHUT_RDWR)
                return
            if mode == "timeout":
                api.release.wait(45)
                return
            if api.revised:
                return self.respond(dict(results=[dict(state="saved", row=0, acceptedEventKeys=[], skippedEventKeys=[],
                    outcome=dict(saved=dict(trackingId=TRACKING, mediaId=ENTITY, trackingRevision=api.revision)))]))
            return self.respond(dict(id=TRACKING, revision=api.revision))

    class Server(ThreadingHTTPServer):
        def handle_error(self, *_):
            api.failures += 1

    with Server(("127.0.0.1", 0), Handler) as server:
        api.origin = f"http://127.0.0.1:{server.server_port}"
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield api
        finally:
            api.release.set()
            server.shutdown()
            thread.join()
    assert not api.failures


@contextmanager
def scratch():
    temp = Path(gettempdir()).resolve(strict=True)
    with TemporaryDirectory(prefix="omnilist-pilot-", dir=temp) as created:
        folder = Path(created).resolve(strict=True)
        assert folder.parent == temp and folder.name.startswith("omnilist-pilot-")
        yield folder
        assert folder.resolve(strict=True).parent == temp


class Desktop:
    def __init__(self, exe, folder, api):
        data, saves = folder / "desktop", folder / "saves"
        env = {k:v for k,v in os.environ.items() if k.upper() in
               {"PATH", "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC"}}
        for location in [data, saves, folder/"home", folder/"roaming", folder/"local"]:
            location.mkdir(exist_ok=True)
        env.update(TEMP=str(folder.parent), TMP=str(folder.parent), RENPY_PATH_TO_SAVES=str(saves),
                   APPDATA=str(folder/"roaming"), LOCALAPPDATA=str(folder/"local"),
                   USERPROFILE=str(folder/"home"), HOME=str(folder/"home"))
        self.process = subprocess.Popen([str(exe), "--data", str(data), "--renpy-save-root", str(saves),
            "--stream", "--pilot-origin", api.origin], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding="utf-8", env=env, cwd=folder)
        self.api = api
        self.generation = ""

    def call(self, op, reject=False, **fields):
        if op == "desktop_sync":
            fields.update(generation=self.generation, scan=False)
            fields.setdefault("enroll", False)
        self.process.stdin.write(json.dumps(dict(request=dict(op=op, **fields), generation=self.generation))+"\n")
        self.process.stdin.flush()
        reply = json.loads(self.process.stdout.readline())
        if reject:
            assert "error" in reply, f"{op} should have been refused"
            return
        if "error" in reply:
            raise AssertionError(f"Unexpected failure at {op}")
        result = reply["result"]
        if isinstance(result, dict) and result.get("state") == "connected":
            assert result["accountId"] == self.api.owner
            self.generation = result["generation"]
        return result

    def login(self):
        response = self.call("device_start", origin=self.api.origin)
        attempt = response["attempt"]
        for _ in range(3):
            time.sleep(response["retryAfterMs"]/1000+0.05)
            response = self.call("device_poll", attempt=attempt)
            if self.generation:
                return
        raise AssertionError("Consent failed")

    def game(self):
        row, = self.call("library")["media"]
        return row

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.process.stdin.close()
        try:
            assert self.process.wait(10) == 0
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            raise


def run(exe):
    started = time.monotonic()
    report = {}
    with service() as api, scratch() as folder:
        with Desktop(exe, folder, api) as desktop:
            desktop.login()
            desktop.call("desktop_sync")
            row = desktop.game()
            media = row["id"]
            inbox = desktop.call("browser_inbox")
            assert len(inbox) == 51 and sum(r["accountMedia"] == media for r in inbox) == 1
            assert desktop.call("library")["interestCoverage"] == {"complete": True, "cached": 51}
            assert api.counters["capabilities"] == 1
            report.update(sharedWake=1, interestPages=2, uniqueInterests=len(inbox))
            api.interest_error = True
            desktop.call("desktop_sync", reject=True)
            assert not desktop.call("browser_inbox")
            assert desktop.call("library")["interestCoverage"] == {"complete": False, "cached": 51}
            api.interest_error = False
            report["wrongOwnerPageRejected"] = True
            report["lastCompleteInterestsRetained"] = 51
            for code in [503, 429]:
                api.read_error = code
                desktop.call("desktop_sync")
            before = api.counters.copy()
            queued = desktop.call("desktop_tracking", media=media, rating=5, queue_only=True)
            assert before == api.counters and desktop.game()["pendingEdits"][0]["patch"]["rating"] == 5
            key = queued["key"]
            database, = (folder / "desktop" / "profiles").glob("*/library.sqlite3")
            with sqlite3.connect(database.as_uri()+"?mode=ro", uri=True) as db:
                assert db.execute("SELECT COUNT(*) FROM desktop_write_state").fetchone()[0] == 1
            db.close()
        with Desktop(exe, folder, api) as desktop:
            desktop.call("device_restore")
            assert desktop.game()["pendingEdits"][0]["key"] == key
            api.owner_conflict = True
            desktop.call("desktop_pending_write", media=media, key=key, discard=False, reject=True)
            api.owner_conflict = False
            desktop.call("device_disconnect")
            api.owner = OTHER
            desktop.login()
            desktop.call("desktop_sync")
            assert not desktop.call("library")["media"]
            desktop.call("desktop_pending_write", media=media, key=key, discard=False, reject=True)
            assert not api.requests
            desktop.call("device_disconnect")
            api.owner = OWNER
            desktop.login()
            desktop.call("desktop_pending_write", media=media, key=key, discard=False)
            assert not desktop.game().get("pendingEdits") and len(api.requests) == 1
            report.update(localBeforeNetwork=True, restart=True, wrongOwnerWrites=0)
            for mode, desired, count in [("throttle",6,2),("server",7,2),("disconnect",8,1),
                                         ("staging",6,2),("timeout",5,1)]:
                api.mode = mode
                initial = len(api.requests)
                start = time.monotonic()
                desktop.call("desktop_tracking", media=media, rating=desired, reject=mode=="staging")
                if mode == "staging":
                    pending, = desktop.game()["pendingEdits"]
                    assert pending["patch"]["rating"] == desired
                    desktop.call("desktop_pending_write", media=media, key=pending["key"], discard=False)
                requests = api.requests[initial:]
                assert len(requests) == count and len({r[0] for r in requests}) == 1
                assert all(request[1] == requests[0][1] for request in requests)
                if mode == "throttle":
                    assert requests[-1][2] - requests[0][2] >= 1
                if mode == "timeout":
                    assert time.monotonic()-start >= 19.5
                    api.release.set()
                row = desktop.game()
                assert row["rating"] == desired and row["accountProgress"] == 24 and not row.get("pendingEdits")
                report[mode] = dict(attempts=count, elapsedMs=round((time.monotonic()-start)*1000))
            api.mode = "stale"
            desktop.call("desktop_tracking", media=media, rating=6, reject=True)
            pending, = desktop.game()["pendingEdits"]
            assert pending["state"] == "conflict" and api.tracking["rating"] == 9
            writes = len(api.requests)
            desktop.call("desktop_pending_write", media=media, key=pending["key"], discard=False, reject=True)
            assert len(api.requests) == writes and api.tracking["rating"] == 9
            desktop.call("desktop_pending_write", media=media, key=pending["key"], discard=True)
            report.update(staleRevisionBlocked=True, successfulCommands=len(api.committed))
            api.mode = "defer"
            desktop.call("desktop_tracking", media=media, rating=7, reject=True)
            deferred, = desktop.game()["pendingEdits"]
            assert deferred["state"] == "waiting"
        with Desktop(exe, folder, api) as desktop:
            desktop.call("device_restore")
            before = api.counters.copy()
            desktop.call("desktop_pending_write", media=media, key=deferred["key"], discard=False, reject=True)
            assert before == api.counters
            desktop.call("desktop_pending_write", media=media, key=deferred["key"], discard=True)
            report["deferredAcrossRestart"] = True
            api.revised = False
            writes = len(api.requests)
            desktop.call("desktop_tracking", media=media, rating=7, reject=True)
            desktop.call("desktop_archive_record", media=media, reject=True)
            assert len(api.requests) == writes
            report["noDowngrade"] = True
        with scratch() as legacy, Desktop(exe, legacy, api) as desktop:
            desktop.login()
            desktop.call("desktop_sync")
            old = desktop.game()
            assert not desktop.call("browser_inbox")
            desktop.call("desktop_tracking", media=old["id"], rating=6)
            desktop.call("desktop_tracking", media=old["id"], status="caught_up", reject=True)
            assert api.counters["mutations"] == 1 and desktop.game()["rating"] == 6
            report["legacyRatingReadback"] = True
    report.update(elapsedMs=round((time.monotonic()-started)*1000), ok=True)
    return report


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    print(json.dumps(run(parser.parse_args().binary.resolve(strict=True))))
