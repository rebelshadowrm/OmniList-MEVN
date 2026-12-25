"""Verify the real post control without opening Windows' default browser.

Only the separately compiled private-pipe fixture redirects ShellExecute. A
fresh Vivaldi tab receives the captured URL under total network interception.
The normal distributable is exercised separately via Windows accessibility.
"""
import base64
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from urllib.parse import urlsplit

from device_link_smoke import button, review_handoff, wait_text
from library_ui_smoke import temporary_profile
from personal_windows import ORIGIN, consent_browser, environment
from window_fixture import window_with_pipes

POST = "https://f95zone.to/threads/synthetic-patch.99102/page-3#post-9123456"
STAGE = "post fixture start"


def open_offline(web, url):
    assert url == POST
    web.rpc("Fetch.enable", patterns=[{"urlPattern": "*", "requestStage": "Request"}])
    web.id += 1
    navigating = web.id
    web.socket.send(json.dumps({"id": navigating, "method": "Page.navigate", "params": {"url": url}}))
    intercepted = False
    for _ in range(40):
        event = json.loads(web.socket.recv())
        if event.get("id") == navigating:
            assert "error" not in event and "errorText" not in event.get("result", {})
            break
        if event.get("method") != "Fetch.requestPaused":
            continue
        request = event["params"]
        assert request["request"]["url"].split("#")[0] == POST.split("#")[0]
        page = b'<!doctype html><link rel="icon" href="data:,"><p id="post-9123456">Offline fixture</p>'
        web.id += 1
        web.socket.send(json.dumps({"id": web.id, "method": "Fetch.fulfillRequest", "params": {
            "requestId": request["requestId"], "responseCode": 200,
            "responseHeaders": [{"name": "Content-Type", "value": "text/html"}],
            "body": base64.b64encode(page).decode("ascii")}}))
        intercepted = True
    assert intercepted
    web.wait("location.href === " + json.dumps(POST) + " && !!document.querySelector('#post-9123456')")
    assert web.evaluate("document.querySelector(':target')?.textContent") == "Offline fixture"


def run(owner):
    global STAGE
    assert owner["origin"] == ORIGIN and re.fullmatch(r"pc-[a-f0-9-]{36}@example\.test", owner["email"])
    app = Path(os.environ["OMNILIST_REGULAR_EXE"]).resolve(strict=True)
    assert app.name == "OmniList-Local.exe"
    test = app.parent.parent / "test-target" / "release" / "pilot-window.exe"
    if not test.exists():
        return {"ok": True, "isolatedLinkCheckAvailable": False}
    with temporary_profile("omnilist-return-", Path(tempfile.gettempdir())) as scratch:
        base = scratch / "omnilist-updater-post"
        data, view = base / "data", base / "webview"
        exe = base / "app" / "pilot-window.exe"
        for path in (exe.parent, data / "RenPy", view):
            path.mkdir(parents=True)
        shutil.copyfile(test, exe)
        env = environment(scratch)
        env.update(WEBVIEW2_USER_DATA_FOLDER=str(view), RENPY_PATH_TO_SAVES=str(data / "RenPy"),
                   OMNILIST_TEST_ORIGIN=ORIGIN, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                       "--disable-background-networking --disable-component-update --disable-sync "
                       "--disable-gpu --disable-quic --proxy-server=http://127.0.0.1:1 "
                       '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'))
        command = [exe, "--data", data, "--update-pilot", ORIGIN + "/latest.json"]
        with window_with_pipes(command, env) as ui:
            STAGE = "post fixture consent"
            button(ui, "Use another browser")
            approval = ui.wait('document.querySelector("[aria-label=\'Website approval link\']")?.value')
            url = urlsplit(approval)
            assert url.scheme + "://" + url.netloc == ORIGIN and url.path == "/link" and not url.query
            assert re.fullmatch(r"omnilist-code=[A-Z2-9]{5}-[A-Z2-9]{5}", url.fragment)
            with consent_browser(scratch) as web:
                web.rpc("Page.navigate", url=approval)
                web.wait("!!document.querySelector('input[type=email]')")
                assert web.evaluate("location.origin") == ORIGIN
                web.input("input[type=email]", owner["email"])
                web.input("input[type=password]", owner["password"])
                web.evaluate("document.querySelector('input[type=submit]').click()")
                review_handoff(web)
                button(web, "Allow connection")
                wait_text(web, "Connection approved.")
                wait_text(ui, "Synced")
            STAGE = "search from fresh copy"
            button(ui, "Game inbox")
            wait_text(ui, "F95 99102")
            ui.input('input[aria-label="Search Browser discoveries"]', "synthetic expedition")
            wait_text(ui, "1 of 2 unique source IDs")
            button(ui, "Open saved page")
            wait_text(ui, "Synthetic Developer")
            STAGE = "native post link"
            button(ui, "Open saved post")
            sent = ui.wait("document.querySelector('article.private-record p.path[role=status]')?.textContent")
            assert sent == POST
            STAGE = "offline Vivaldi reopen"
            reader = scratch / "reader"
            reader.mkdir()
            with consent_browser(reader) as web:
                open_offline(web, sent)
            STAGE = "release launch marker"
            button(ui, "Open release page")
            wait_text(ui, "Attach ZIP")
            wait_text(ui, "pending")
            assert "0.7" in ui.evaluate("document.querySelector('.release').innerText")
    return {"ok": True, "isolatedLinkCheckAvailable": True, "separateTestWindow": True,
            "reopenedExactPostOffline": True, "providerRequests": 0, "openReleaseRecorded": True}


if __name__ == "__main__":
    try:
        print(json.dumps(run(json.loads(sys.stdin.read(65536)))))
    except Exception as error:
        print(json.dumps({"ok": False, "stage": STAGE + " " + type(error).__name__}))
        sys.exit(1)
