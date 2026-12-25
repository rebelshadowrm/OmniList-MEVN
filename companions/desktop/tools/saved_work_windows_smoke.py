"""Exercise Desktop saved work and publisher checks against a disposable Companion sandbox."""
import argparse
from functools import partial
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
from cleanup_window_checks import first_quarantine, restore_and_purge
from device_link_smoke import button, port, review_handoff, wait_text, window
from isolated_windows_desktop import desktop_process
from library_ui_smoke import temporary_profile
from window_fixture import window_with_pipes
from zip_window_checks import first_install_and_update


def website(origin, path, data=None, bearer=None, cookie=None):
    headers = {"Origin": origin, "Content-Type": "application/json", "Idempotency-Key": str(uuid4())}
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    if cookie:
        headers["Cookie"] = cookie
    request = Request(origin + path, None if data is None else json.dumps(data).encode(), headers)
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=20) as response:
            if response.status == 204:
                return None
            result = json.load(response)
            if path == "/api/login":
                result["cookie"] = "; ".join(c.split(";", 1)[0] for c in response.headers.get_all("Set-Cookie", []))
            return result
    except HTTPError as error:
        raise RuntimeError(f"Fixture request {path} failed with HTTP {error.code}") from None


def register(origin, label):
    credentials = {"email": f"saved-work-{label}-{uuid4().hex[:12]}@example.test", "password": uuid4().hex + "Aa9"}
    profile = website(origin, "/api/register", credentials)
    return credentials, profile["userName"], website(origin, "/api/login", credentials)["accessToken"]


def save_fixture_interests(origin, user, web_token):
    # The Website only accepts this mutation from a consented Browser device.
    before = tracked(origin, web_token)
    link = "/api/companion/link"
    login = website(origin, "/api/login", user)
    assert login["cookie"]
    client = "omnilist-browser"
    grant = website(origin, link + "/device", {"client_id": client})
    approval = {"user_code": grant["user_code"]}
    review = website(origin, link + "/verification/inspect", approval, cookie=login["cookie"])
    assert review["client_id"] == client
    website(origin, link + "/verification/decision", dict(approval, client_id=client, decision="approve"),
            cookie=login["cookie"])
    time.sleep(grant["interval"] + 0.05)
    token = website(origin, link + "/token", {
        "client_id": client, "device_code": grant["device_code"],
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code"})["access_token"]
    assert website(origin, link + "/account", bearer=token)["id"] == login["user"]["_id"]
    date = "2026-02-01T00:00:00.000Z"
    discovery = {"format": "omnilist.game-discovery", "version": 1, "exportedAt": date,
                 "records": [{"id": str(uuid4()), "aliases": [], "discoveredAt": date,
                              "title": title, "sources": [{"provider": "F95", "externalId": external}]}
                             for external, title in (("99102", "Synthetic Patch Game"), ("99108", "Unseen Fixture"))]}
    endpoint = "/api/companion/v1/game-interests"
    saved = website(origin, endpoint, {"confirmed": True, "content": discovery}, token)
    latest = website(origin, endpoint, bearer=web_token)
    assert saved["ownerId"] == latest["ownerId"] == login["user"]["_id"]
    assert not latest.get("next") and len(latest["rows"]) == 2
    assert {r["externalId"] for r in latest["rows"]} == {"99102", "99108"}
    assert tracked(origin, web_token) == before


def enroll(origin, bearer, rows, existing="skip"):
    return website(origin, "/api/companion/v1/imports", {
        "savedWorkRevision": 1, "existing": existing, "rows": rows,
    }, bearer)["results"]


def tracked(origin, bearer):
    after, rows = 0, {}
    while True:
        page = website(origin, f"/api/companion/v1/sync?savedWorkRevision=1&limit=10&after={after}", bearer=bearer)
        for row in page["changes"]:
            if row["type"] == "tracking":
                if row.get("deleted"):
                    rows.pop(row["id"], None)
                else:
                    rows[row["id"]] = row["value"]
        if not page["hasMore"]:
            return {value["mediaId"]: value for value in rows.values()}
        assert page["cursor"] > after
        after = page["cursor"]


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
        env = {key: value for key, value in os.environ.items() if key.upper() in
               {"PATH", "SYSTEMROOT", "COMSPEC", "SYSTEMDRIVE", "WINDIR", "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)"}}
        for name in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"):
            (scratch / name).mkdir()
            env[name] = str(scratch / name)
        env.update(TEMP=str(scratch), TMP=str(scratch), NO_PROXY="127.0.0.1,localhost")
        pipes = args.app.name == "pilot-window.exe"
        desktop_debug = port()
        debug_option = "" if pipes else f"--remote-debugging-port={desktop_debug} "
        desktop_env = dict(env, WEBVIEW2_USER_DATA_FOLDER=str(view), RENPY_PATH_TO_SAVES=str(data / "RenPy"),
                           OMNILIST_TEST_ORIGIN=args.origin, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                               debug_option + "--disable-background-networking --disable-component-update "
                               '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'))
        command = [exe, "--data", data, "--update-pilot", args.origin + "/latest.json"]
        desktop = (partial(window_with_pipes, command, desktop_env) if pipes
                   else partial(window, command, desktop_debug, desktop_env, desktop_process))
        report["webviewDriver"] = "private test pipes" if pipes else "loopback debugging"
        with desktop() as ui:
            address = fixture_handoff(ui, args.origin)
            web_debug = port()
            browser = [args.edge, "--headless=new", "--disable-gpu", "--disable-extensions", "--disable-sync",
                       "--disable-background-networking", "--disable-component-update", "--no-first-run",
                       "--enable-automation", "--disable-quic", "--proxy-server=http://127.0.0.1:1",
                       "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                       f"--user-data-dir={scratch / 'site'}", f"--remote-debugging-port={web_debug}", "about:blank"]
            with window(browser, web_debug, env, matches=lambda p: p["url"] == "about:blank") as web:
                web.rpc("Page.navigate", url=address)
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
            native("desktop_adopt", path=str(folder), legacy=False, enroll=False, provisional=False)
            native("desktop_sync", generation=generation, scan=True, enroll=False)
            assert not tracked(args.origin, web_token), "Scanning alone enrolled an unlinked fixture"
            if args.storage_only:
                first_install_and_update(ui, native, folder, report)
                assert not tracked(args.origin, web_token)
                report.pop("exactIdentityEnrollment", None)
                save()
                print(json.dumps(report))
                return
            library = native("library")
            assert len(library["entries"]) == 2
            entry = next(row for row in library["entries"] if row["title"] == "Independent local display name")
            media = entry["media"]
            source_file = scratch / "synthetic.json"
            export = json.loads((Path(__file__).resolve().parents[1] / "fixtures/browser-review.mixed.v1.json").read_bytes())
            export["records"][0].update(title="Synthetic Patch Game", sources=[{"provider":"F95","domain":"GAME","externalId":"99102"}])
            source_file.write_text(json.dumps(export), encoding="utf-8")
            assert native("import_browser", path=str(source_file), preview=False)["added"] == 6
            native("catalog_link", origin=args.origin, media=media, entity=entity)
            native("browser_decision", provider="F95", external_id="99102", decision="linked", media=media)
            native("browser_decision", provider="F95", external_id="99107", decision="dismissed")
            native("rate_local", media=media, rating=8.5)
            native("progress", media=media, state="caught_up", played_version="0.9", followed=False)
            for title in library["media"]:
                native("organize", media=title["id"], aliases=[], category="", collection="",
                       tags=["Synthetic tag", "Second tag"], preserve_rating=True)
            button(ui, "Reconcile")
            button(ui, "F95 discovery")
            button(ui, "Link thread by URL or ID")
            ui.input(".f95-review form input", "https://f95zone.to/threads/synthetic.987654/page-2")
            button(ui, "Preview thread")
            wait_text(ui, "Open F95 #987654")
            assert not any(e["f95Work"] for e in native("library")["entries"])
            button(ui, "Confirm work link")
            wait_text(ui, "F95 work linked to this copy")
            ui.input(".f95-review > .discovery-controls:nth-of-type(2) select", "confirmed")
            button(ui, "Undo confirmation")
            wait_text(ui, "Restored the earlier lookup.")
            assert not any(e["f95Work"] for e in native("library")["entries"])
            report["manualThreadPreviewAndUndo"] = True
            button(ui, "Library review")
            button(ui, "Refresh account evidence")
            wait_text(ui, "Account evidence refreshed.")
            button(ui, "Check F95 IDs in OmniList")
            wait_text(ui, "Catalog check complete.")
            wait_text(ui, "1 exact matches")
            assert not tracked(args.origin, web_token)
            report["readOnlyF95CatalogCheck"] = True
            assert not native("desktop_game_refresh", mode="view")["automatic"]
            assert native("desktop_game_refresh", mode="enable")["automatic"]
            assert not native("desktop_game_refresh", mode="disable")["automatic"]
            report["automaticReleaseOptIn"] = True
            button(ui, "Preview account link")
            wait_text(ui, "Add selected game")
            assert not tracked(args.origin, web_token)
            button(ui, "Add selected game")
            wait_text(ui, "Account link verified at revision")
            binding, = tracked(args.origin, web_token).values()
            assert binding["mediaId"] == entity and binding["tracking"]["status"] == "planning"
            assert binding["tracking"]["rating"] is None and binding["tracking"]["lastPlayedVersion"] is None
            report.update(siteConsentCompleted=True, exactIdentityEnrollment=True, unresolvedStayedLocal=True,
                          localFieldsNotSubmittedWithEnrollment=True)
            save()

            first_tracking = binding["trackingId"]
            assert next(r for r in native("library")["entries"] if r["media"] == media)["id"] == entry["id"]
            linked = next(g for g in native("library")["media"] if g["id"] == media)
            assert linked["localRating"] == 8.5 and linked["accountRating"] is None
            assert linked["localPlayedVersion"] == "0.9" and linked["accountPlayedVersion"] is None
            bound = "[...document.querySelectorAll('tr')].find(r => r.innerText.includes('Preview history'))"
            ui.wait(f"!!({bound})")
            ui.evaluate(f"[...({bound}).querySelectorAll('button')].find(b => b.innerText.trim() === 'Open game').click()")
            wait_text(ui, "OmniList account rating")
            wait_text(ui, "Local rating 8.5/10")
            assert ui.evaluate("""(() => {
                const rating = document.querySelector('input[max="10"]')
                const progress = [...document.querySelectorAll('form')].find(f => f.innerText.includes('Save progress'))
                return rating.value === '' && progress.querySelector('select').value === 'unstarted' &&
                       progress.querySelector('input[maxlength="120"]').value === ''
            })()""")
            report["emptyAccountFormKeptLocalDraftSeparate"] = True
            button(ui, "Back")
            button(ui, "Preview history")
            button(ui, "Review local history")
            wait_text(ui, "Copy selected history")
            assert not ui.evaluate("!!document.querySelector('.settings-form input:checked')")
            ui.evaluate("document.querySelector('.settings-form input[value=rating]').click()")
            changed, = enroll(args.origin, web_token, [{"media": {"id": entity}, "trackingId": first_tracking,
                "baseRevision": binding["trackingRevision"], "patch": {"rating": 6}}], existing="update")
            assert changed["state"] == "saved"
            button(ui, "Copy selected history")
            wait_text(ui, "Current account values loaded")
            wait_text(ui, "Rating 6")
            assert not ui.evaluate("!!document.querySelector('.settings-form input:checked')")
            report.update(staleRevisionReadback=True, explicitSelections=True)
            review = native("desktop_history_review", media=media)["review"]
            approved = ["status", "rating", "lastPlayedVersion", "history"]
            for field in approved:
                checkbox = f".settings-form input[type=checkbox][value='{field}']"
                ui.evaluate(f"document.querySelector({json.dumps(checkbox)}).click()")
                ui.wait(f"document.querySelector({json.dumps(checkbox)})?.checked")
            sent = time.monotonic()
            button(ui, "Copy selected history")
            if args.delayed_history:
                deadline = time.monotonic() + 38
                while not ui.evaluate("document.body.innerText.includes('Selected history verified in your OmniList account.')"):
                    assert time.monotonic() < deadline, "Expected a lost history acknowledgement"
                    time.sleep(0.2)
                assert time.monotonic() - sent >= 19.5, "Expected an actual acknowledgement timeout"
                assert native("desktop_history_apply", media=media, review=review, fields=approved)["verifiedRevision"]
                report["timeoutAfterCommitRecovered"] = True
            else:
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
            padding[0]["media"]["externalRefs"] = [{"provider": "ITCHIO", "domain": "GAME",
                                                    "externalId": "fixture-studio/harbor-light"}]
            assert len(enroll(args.origin, web_token, padding)) == 20
            expected = sorted(tracked(args.origin, web_token))
            assert len(expected) == 21
            button(ui, "Library")
            button(ui, "Refresh account library")
            wait_text(ui, "21 in OmniList")
            ui.input("input[aria-label='Search titles and aliases']", "Synthetic Patch Game")
            ui.wait("[...document.querySelectorAll('.game-title')].some(b=>b.innerText.includes('Synthetic Patch Game'))")
            ui.evaluate("[...document.querySelectorAll('.game-title')].find(b=>b.innerText.includes('Synthetic Patch Game')).click()")
            wait_text(ui, "Similar games in your library")
            ui.evaluate("[...document.querySelectorAll('summary')].find(s=>s.innerText.includes('Add local details')).click()")
            ui.input("input[aria-label='Local creator']", "Local fixture author")
            ui.input("textarea[aria-label='Local description']", "Private fixture description")
            button(ui, "Save local details")
            wait_text(ui, "Edit local details")
            assert any(m.get("localDraft", {}).get("description") == "Private fixture description"
                       for m in native("library")["media"])
            report["localDraft"] = True
            ui.evaluate("[...document.querySelectorAll('summary')].find(s=>s.innerText.includes('Similar games')).click()")
            wait_text(ui, "synthetic tag")
            wait_text(ui, "second tag")
            wait_text(ui, "Open F95 thread #99102")
            report["similarGamesAndWorkThread"] = True
            button(ui, "Back")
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
            failed_game = next(g for g in native("library")["media"] if g["id"] == media)
            assert failed_game["updateEvidence"]["publishedVersion"] == "1.0"
            assert failed_game["published"][0]["stale"] and failed_game["releaseState"] == "uncertain"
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
            button(ui, "Skip 1.1")
            wait_text(ui, "Skipped and snoozed releases (1)")
            ui.evaluate("[...document.querySelectorAll('summary')].find(s=>s.innerText.includes('Skipped and snoozed')).click()")
            button(ui, "Show in Updates")
            wait_text(ui, "Release restored to Updates.")
            ui.input("select[aria-label='Remind me later']", "week")
            wait_text(ui, "Skipped and snoozed releases (1)")
            report["skipRestoreAndSnooze"] = True
            current = native("library")
            item = next(g for g in current["media"] if g["id"] == media)
            assert item["accountStatus"] == "caught-up" and item["accountPlayedVersion"] == "0.9" and item["rating"] == 8.5
            assert next(r for r in current["entries"] if r["id"] == entry["id"])["version"] == "1.0"
            if not pipes:
                ui.screenshot(args.output.parent, "publisher-refresh.png", 1280, 820)
            report.update(sourceCooldownEnforced=True, retryUsedNewBatch=True, visiblePublisherVersion="1.1",
                          installedVersion="1.0", playedVersion="0.9", rating=8.5, unchangedTrackingAfterRefresh=True)
            save()
        with desktop() as ui:
            wait_text(ui, username)
            generation = invoke(ui, "device_restore")["result"]["generation"]
            native("refresh_review_account")
            saved_game = next(g for g in native("library")["media"] if g["id"] == media)
            assert saved_game["releaseReminder"]["version"] == "1.1"
            assert saved_game["releaseReminder"]["resumeAt"] > time.time()
            assert saved_game["playedVersion"] == "0.9"
            snapshot = native("library_review", grade_seeds=False)
            assert snapshot["accountSnapshotComplete"] and snapshot["accountEntries"] == 21
            assert native("import_browser", path=str(source_file), preview=False)["added"] == 0
            decisions = {row["externalId"]: row["decision"] for row in native("browser_inbox")}
            assert decisions["99102"] == "linked" and decisions["99107"] == "dismissed"
            assert snapshot["browserRows"] == 5
            assert any(r["source"] == "Browser inbox" and r["externalId"] == "99102" and r["accountBound"]
                       for r in snapshot["rows"])
            if capability["savedWork"].get("gameSourceClaims"):
                assert any(c["verification"] == "unverified" and c["provider"] == "ITCHIO"
                           for r in snapshot["rows"] for c in r["claims"] or [])
                assert any(r["source"] == "Browser inbox" and r["provider"] == "ITCHIO" and
                           r["class"] == "ambiguous" and not r["accountBound"] for r in snapshot["rows"])
                report["unverifiedClaimKeptSeparate"] = True
            report.update(reviewRows=len(snapshot["rows"]), works=snapshot["works"], installations=snapshot["physicalInstallations"],
                          accountWorks=snapshot["accountWorks"], unboundWorks=snapshot["unboundWorks"],
                          unresolved=snapshot["unresolved"], decisionsSurvivedRestart=True)
            verified = next(r for r in snapshot["rows"] if r["media"] == media)
            assert verified["accountBound"] and verified["accountId"] == entity and verified["trackingId"] == first_tracking
            assert verified["playedVersion"] == "0.9"
            assert native("desktop_history_apply", media=media, review=review, fields=approved)["verifiedRevision"]
            assert len(website(args.origin, f"/api/companion/v1/tracking/{first_tracking}/history", bearer=web_token)["events"]) == 1
            assert "error" in invoke(ui, "library", generation + "-stale")
            button(ui, "Reconcile")
            button(ui, "Refresh account evidence")
            wait_text(ui, "Account evidence refreshed.")
            wait_text(ui, "22 library games")
            wait_text(ui, "27 review rows")
            wait_text(ui, "unverified claim")
            report.update(restartReadback=True, repeatedApprovalDidNotDuplicate=True, staleSessionBlocked=True)
            save()
            save_fixture_interests(args.origin, user, web_token)
            first_quarantine(ui, native, folder, media, report)
            save()
        with desktop() as ui:
            wait_text(ui, username)
            generation = invoke(ui, "device_restore")["result"]["generation"]
            restore_and_purge(ui, native, folder, media, report)
            assert tracked(args.origin, web_token)[entity]["tracking"]["rating"] == 6
            save()
            account_before_zip = tracked(args.origin, web_token)
            first_install_and_update(ui, native, folder, report)
            assert tracked(args.origin, web_token) == account_before_zip
            save()
            button(ui, "Settings")
            button(ui, "Sign out")
            ui.wait("!!document.querySelector('main button')")
            second, second_name, second_token = register(args.origin, "other")
            address = fixture_handoff(ui, args.origin)
            browser[-3] = f"--user-data-dir={scratch / 'other-site'}"
            with window(browser, web_debug, env, matches=lambda p: p["url"] == "about:blank") as web:
                web.rpc("Page.navigate", url=address)
                web.wait("!!document.querySelector('input[type=email]')")
                web.input("input[type=email]", second["email"])
                web.input("input[type=password]", second["password"])
                web.evaluate("document.querySelector('input[type=submit]').click()")
                review_handoff(web)
                button(web, "Allow connection")
                wait_text(web, "Connection approved.")
                wait_text(ui, second_name)
            assert "error" in invoke(ui, "desktop_history_apply", generation, media=media, review=review, fields=approved)
            generation = invoke(ui, "device_restore")["result"]["generation"]
            native("refresh_review_account")
            other = native("library_review", grade_seeds=False)
            assert not other["rows"] and not native("library")["entries"] and not tracked(args.origin, second_token)
            report["secondOwnerIsolated"] = True
            save()
            # Exercise both ordinary and revised cursor paths over a real page boundary.
            for start in range(0, 101, 20):
                batch = [{"media": {"kind": "GAME", "title": f"Second owner page {i:03}",
                                    "allowPublicPlaceholder": True, "localKey": f"desktop:{uuid4().hex}"},
                          "baseRevision": 0, "patch": {}} for i in range(start, min(start + 20, 101))]
                assert len(enroll(args.origin, second_token, batch)) == len(batch)
            native("desktop_sync", generation=generation, scan=False, enroll=False)
            pending = native("library_review", grade_seeds=False)
            assert pending["accountEntries"] == 101 and pending["counts"]["new_to_library"] == 0
            if capability["savedWork"].get("gameSourceClaims"):
                assert not pending["accountSnapshotComplete"]
            native("refresh_review_account")
            complete = native("library_review", grade_seeds=False)
            assert complete["accountEntries"] == 101 and complete["accountSnapshotComplete"]
            assert {row["accountId"] for row in complete["rows"]} == set(tracked(args.origin, second_token))
            report["pagedOwnerReadback"] = 101
            save()
    print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", required=True)
    for option in ("app", "edge", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    parser.add_argument("--delayed-history", action="store_true")
    parser.add_argument("--storage-only", action="store_true")
    parsed = parser.parse_args()
    url = urlsplit(parsed.origin)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or parsed.origin != f"http://127.0.0.1:{url.port}":
        parser.error("Use a loopback Companion sandbox origin")
    run(parsed)
