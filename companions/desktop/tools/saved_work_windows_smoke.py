"""Exercise Desktop saved work and publisher checks against a disposable Companion sandbox."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

from desktop_v1_smoke import invoke
from device_link_smoke import button, port, review_handoff, wait_text, window
from isolated_windows_desktop import desktop_process
from library_ui_smoke import temporary_profile


def website(origin, path, data=None, bearer=None):
    headers = {"Content-Type": "application/json", "Idempotency-Key": str(uuid4())}
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    request = Request(origin + path, None if data is None else json.dumps(data).encode(), headers)
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=20) as response:
            return json.load(response)
    except HTTPError as error:
        raise RuntimeError(f"Fixture request {path} failed with HTTP {error.code}") from None


def register(origin, label):
    credentials = {"email": f"saved-work-{label}-{uuid4().hex[:12]}@example.test", "password": uuid4().hex + "Aa9"}
    profile = website(origin, "/api/register", credentials)
    return credentials, profile["userName"], website(origin, "/api/login", credentials)["accessToken"]


def enroll(origin, bearer, rows, existing="skip"):
    return website(origin, "/api/companion/v1/imports", {
        "savedWorkRevision": 1, "existing": existing, "rows": rows,
    }, bearer)["results"]


def tracked(origin, bearer):
    changes = website(origin, "/api/companion/v1/sync?savedWorkRevision=1&limit=100", bearer=bearer)["changes"]
    return {row["value"]["mediaId"]: row["value"] for row in changes if row["type"] == "tracking" and row["value"]}


def game(root, folder, title):
    package = root / folder
    (package / "renpy").mkdir(parents=True)
    (package / "renpy/bootstrap.py").touch()
    (package / "game").mkdir()
    (package / "game/options.rpy").write_text(
        f'define config.name = "{title}"\ndefine config.version = "1.0"\ndefine config.save_directory = None\n',
        encoding="utf-8")


def fixture_handoff(ui, origin):
    # Capture the fixture's native return value even if WebView2 transports IPC
    # via postMessage. Production opens the same address in the default browser.
    ui.wait("!!window.__TAURI_INTERNALS__?.callbacks && !!document.querySelector('main button')")
    prefix = json.dumps(origin + "/link#omnilist-code=")
    ui.evaluate(f"""(() => {{
      const callbacks = window.__TAURI_INTERNALS__.callbacks;
      const original = callbacks.set;
      callbacks.set = function(key, callback) {{
        return original.call(this, key, value => {{
          if (typeof value === 'string' && value.startsWith({prefix})) {{
            window.__fixtureHandoff = value;
            delete callbacks.set;
          }}
          return callback(value);
        }});
      }};
    }})()""")
    button(ui, "Sign in to OmniList")
    return ui.wait("window.__fixtureHandoff")


def run(args):
    capability = website(args.origin, "/api/companion/v1/capabilities")
    assert capability["available"] and capability["savedWork"]["gameEnrollment"]
    assert "caught-up" in capability["savedWork"]["gameTrackingStatuses"]
    assert capability["savedWork"]["gameRefresh"]["revision"] == 1
    _, _, seed_token = register(args.origin, "seed")
    user, username, web_token = register(args.origin, "desktop")
    source_row, = enroll(args.origin, seed_token, [{"baseRevision": 0, "patch": {}, "media": {
        "kind": "GAME", "title": "Synthetic Patch Game", "allowPublicPlaceholder": True,
        "externalRefs": [{"provider": "F95", "domain": "GAME", "externalId": "99102"}],
    }}])
    assert source_row["outcome"]["resolution"] == "identified", "Fixture provider did not seed an exact game"
    entity = source_row["outcome"]["saved"]["mediaId"]
    report = {"exactIdentityEnrollment": False}

    def save():
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    with temporary_profile("omnilist-saved-work-ui-", Path(tempfile.gettempdir())) as scratch:
        base = scratch / "omnilist-updater-saved-work"
        app, data, view = base / "app", base / "data", base / "webview"
        for path in (app, data / "RenPy", view):
            path.mkdir(parents=True)
        exe = app / "omnilist-desktop.exe"
        shutil.copyfile(args.app, exe)
        folder = scratch / "fixture library"
        game(folder, "Verified package", "Independent local display name")
        game(folder, "Unmatched package", "Unmatched synthetic package")
        env = dict(os.environ, TEMP=str(scratch), TMP=str(scratch))
        desktop_debug = port()
        desktop_env = dict(env, WEBVIEW2_USER_DATA_FOLDER=str(view), RENPY_PATH_TO_SAVES=str(data / "RenPy"),
                           OMNILIST_TEST_ORIGIN=args.origin, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                               f"--remote-debugging-port={desktop_debug} --disable-background-networking --disable-component-update"))
        command = [exe, "--data", data, "--update-pilot", args.origin + "/latest.json"]
        with window(command, desktop_debug, desktop_env, desktop_process) as ui:
            address = fixture_handoff(ui, args.origin)
            web_debug = port()
            browser = [args.edge, "--headless=new", "--disable-gpu", "--disable-extensions", "--disable-sync",
                       "--disable-background-networking", "--disable-component-update", "--no-first-run",
                       "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                       f"--user-data-dir={scratch / 'site'}", f"--remote-debugging-port={web_debug}", address]
            with window(browser, web_debug, env) as web:
                web.wait("!!document.querySelector('input[type=email]')")
                web.input("input[type=email]", user["email"])
                web.input("input[type=password]", user["password"])
                web.evaluate("document.querySelector('input[type=submit]').click()")
                review_handoff(web)
                button(web, "Allow connection")
                wait_text(web, "Connection approved.")
                wait_text(ui, username)
            generation = invoke(ui, "device_restore")["result"]["generation"]

            def native(op, **kwargs):
                result = invoke(ui, op, generation, **kwargs)
                if "error" in result:
                    raise RuntimeError(op + ": " + result["error"])
                return result["result"]

            assert not tracked(args.origin, web_token)
            native("desktop_adopt", path=str(folder), legacy=False, enroll=True, provisional=False)
            native("desktop_sync", generation=generation, scan=True, enroll=True)
            assert not tracked(args.origin, web_token), "Scanning alone enrolled an unlinked fixture"
            library = native("library")
            assert len(library["entries"]) == 2
            entry = next(row for row in library["entries"] if row["title"] == "Independent local display name")
            media = entry["media"]
            native("catalog_link", origin=args.origin, media=media, entity=entity)
            native("rate_local", media=media, rating=8.5)
            native("progress", media=media, state="caught_up", played_version="0.9", followed=False)
            button(ui, "Library")
            button(ui, "Refresh account library")
            wait_text(ui, "1 in OmniList")
            binding, = tracked(args.origin, web_token).values()
            assert binding["mediaId"] == entity and binding["tracking"]["status"] == "planning"
            assert binding["tracking"]["rating"] is None and binding["tracking"]["lastPlayedVersion"] is None
            report.update(siteConsentCompleted=True, exactIdentityEnrollment=True, unresolvedStayedLocal=True,
                          localFieldsNotSubmittedWithEnrollment=True)
            save()

            first_tracking = binding["trackingId"]
            assert next(r for r in native("library")["entries"] if r["media"] == media)["id"] == entry["id"]
            ui.wait("[...document.querySelectorAll('.game-title')].some(b=>b.innerText.includes('Synthetic Patch Game'))")
            ui.evaluate("[...document.querySelectorAll('.game-title')].find(b=>b.innerText.includes('Synthetic Patch Game')).click()")
            button(ui, "Review local history")
            wait_text(ui, "Copy selected history")
            for field in ("status", "rating", "lastPlayedVersion", "history"):
                checkbox = f".media-page input[type=checkbox][value='{field}']"
                ui.evaluate(f"document.querySelector({json.dumps(checkbox)}).click()")
                ui.wait(f"document.querySelector({json.dumps(checkbox)})?.checked")
            button(ui, "Copy selected history")
            wait_text(ui, "Selected history verified in your OmniList account.")
            binding = tracked(args.origin, web_token)[entity]
            fields = binding["tracking"]
            assert binding["trackingId"] == first_tracking and fields["status"] == "caught-up"
            assert fields["rating"] == 8.5 and fields["lastPlayedVersion"]["value"] == "0.9"
            history = website(args.origin, f"/api/companion/v1/tracking/{first_tracking}/history", bearer=web_token)["events"]
            assert len(history) == 1 and history[0]["kind"] == "played" and history[0]["version"]["value"] == "0.9"
            report.update(caughtUpReadback=True, approvedHistoryEvents=len(history), sameTrackingId=True)
            save()

            padding = [{"media": {"kind": "GAME", "title": f"Synthetic chunk fixture {number:02}",
                                   "allowPublicPlaceholder": True, "localKey": f"desktop:{uuid4().hex}"},
                        "baseRevision": 0, "patch": {}} for number in range(20)]
            assert len(enroll(args.origin, web_token, padding)) == 20
            expected = sorted(tracked(args.origin, web_token))
            assert len(expected) == 21
            button(ui, "Back")
            button(ui, "Refresh account library")
            wait_text(ui, "21 in OmniList")
            button(ui, "Updates")
            button(ui, "Check updates")
            wait_text(ui, "Release check pending")
            seen = set()
            first_receipts = {}
            deadline = time.monotonic() + 90
            while True:
                check = native("desktop_game_refresh", mode="view")
                jobs = check["jobs"]
                assert [job["gameIds"] for job in jobs] == [expected[:20], expected[20:]]
                for job in jobs:
                    if not job["receipt"]:
                        continue
                    first_receipts[job["receipt"]["batchId"]] = [r["gameId"] for r in job["receipt"]["rows"]]
                    seen.update(source["state"] for row in job["receipt"]["rows"] for source in row["sources"])
                if not check["pending"]:
                    break
                assert time.monotonic() < deadline, "Publisher check did not finish"
                time.sleep(0.4)
            assert sorted(first_receipts.values()) == sorted([expected[:20], expected[20:]])
            assert {"quota-wait", "provider-failed"}.issubset(seen), f"Unexpected fixture sequence: {sorted(seen)}"
            failed, = [source for job in jobs for row in job["receipt"]["rows"] for source in row["sources"]
                       if source["state"] == "provider-failed"]
            assert failed["terminal"] and failed["lastGood"]["currentVersion"] == "1.0"
            ui.evaluate("document.querySelector('[aria-label=\"Publisher release check\"] details').open = true")
            wait_text(ui, "Provider failed")
            assert next(g for g in native("library")["media"] if g["id"] == media)["updateEvidence"]["publishedVersion"] == "1.0"
            report.update(orderedRefreshChunkSizes=[20, 1], publisherStatesObserved=sorted(seen),
                          terminalFailurePreservedVersion="1.0")
            save()
            retry_at = datetime.fromisoformat(failed["retryAt"])
            # The fixture exercises the real worker's source cooldown.
            remaining = (retry_at - datetime.now(timezone.utc)).total_seconds()
            assert 0 < remaining <= 65, "Missing expected source cooldown"
            early = invoke(ui, "desktop_game_refresh", generation, mode="retry")
            assert "No tracked games eligible" in early.get("error", ""), "Early retry did not respect the cooldown"
            time.sleep(remaining + 1)
            button(ui, "Retry failed checks")
            deadline = time.monotonic() + 90
            while True:
                retry = native("desktop_game_refresh", mode="view")
                active = retry["jobs"]
                if (not retry["pending"] and len(active) == 1 and active[0]["receipt"]
                        and active[0]["receipt"]["batchId"] not in first_receipts):
                    break
                assert time.monotonic() < deadline, "Explicit publisher retry did not finish"
                time.sleep(0.4)
            job, = retry["jobs"]
            assert job["gameIds"] == [entity] and job["receipt"]["batchId"] not in first_receipts
            source, = job["receipt"]["rows"][0]["sources"]
            assert source["state"] == "refreshed" and source["lastGood"]["currentVersion"] == "1.1"
            wait_text(ui, "Published 1.1")
            current = native("library")
            item = next(g for g in current["media"] if g["id"] == media)
            assert item["accountStatus"] == "caught-up" and item["accountPlayedVersion"] == "0.9" and item["rating"] == 8.5
            assert next(r for r in current["entries"] if r["id"] == entry["id"])["version"] == "1.0"
            ui.screenshot(args.output.parent, "publisher-refresh.png", 1280, 820)
            report.update(sourceCooldownEnforced=True, retryUsedNewBatch=True, visiblePublisherVersion="1.1",
                          installedVersion="1.0", playedVersion="0.9", rating=8.5, unchangedTrackingAfterRefresh=True)
            save()
    print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", required=True)
    for option in ("app", "edge", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    parsed = parser.parse_args()
    url = urlsplit(parsed.origin)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or parsed.origin != f"http://127.0.0.1:{url.port}":
        parser.error("Use a loopback Companion sandbox origin")
    run(parsed)
