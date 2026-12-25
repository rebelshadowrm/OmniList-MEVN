"""Exercise Desktop Settings and the Website verification page in isolated Windows WebViews."""
import argparse
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit

from library_ui_smoke import Browser, temporary_profile


ROOT = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@contextmanager
def window(command, debug, env, launch=None, matches=lambda _: True):
    child = launch(command, env) if launch else subprocess.Popen(
        command, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with child as process:
        browser = None
        try:
            browser = Browser(debug, matches=matches)
            yield browser
        finally:
            if browser:
                browser.socket.close()
            if not launch and process.poll() is None:
                process.terminate()
                process.wait(timeout=15)


def wait_text(browser, value):
    browser.wait(f"document.body.innerText.includes({json.dumps(value)})")


def button(browser, value):
    label = json.dumps(value)
    browser.wait(f"[...document.querySelectorAll('button')].some(b=>!b.disabled && (b.textContent.trim() === {label} || b.getAttribute('aria-label') === {label}))")
    browser.button(value)


def command(browser, op, **fields):
    req = json.dumps({"op": op, **fields})
    return browser.evaluate(f"window.__TAURI_INTERNALS__.invoke('library_action',{{request:{req}}}).then(result=>({{result}}),error=>({{error:String(error)}}))")


def handoff(desktop, origin):
    """Capture the URL returned exclusively by the isolated loopback pilot."""
    desktop.evaluate("""(() => {
      if (!window.__fixtureHandoffInstalled) {
        const original = window.fetch;
        window.fetch = async (...args) => {
          const response = await original(...args);
          if (String(args[0]).endsWith('/open_device_verification') && response.ok)
            window.__fixtureHandoff = await response.clone().json();
          return response;
        };
        window.__fixtureHandoffInstalled = true;
      }
      window.__fixtureHandoff = undefined;
    })()""")
    button(desktop, "Sign in to OmniList")
    address = desktop.wait("window.__fixtureHandoff")
    parsed = urlsplit(address)
    assert (parsed.scheme + "://" + parsed.netloc, parsed.path, parsed.query) == (origin, "/link", "")
    assert len(parsed.fragment) == len("omnilist-code=BCDFG-23456") and parsed.fragment.startswith("omnilist-code=")
    assert not desktop.evaluate("!!document.querySelector('[data-device-user-code]') || document.body.innerText.includes('Show what to enter')")
    return address


def review_handoff(site_browser):
    # The older compatible Website requires a review click after it prefills.
    site_browser.wait("document.body.innerText.includes('Allow OmniList Desktop to connect?') || !!document.querySelector('#companion-code')?.value")
    if site_browser.evaluate("!!document.querySelector('#companion-code')?.value"):
        button(site_browser, "Review connection")
    wait_text(site_browser, "Allow OmniList Desktop to connect?")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for option in ("website", "app", "cli", "edge", "mongo", "output"):
        ap.add_argument("--" + option, type=Path, required=True)
    ap.add_argument("--review-only", action="store_true", help="Stop after reviewing local evidence. Do not publish tracking.")
    args = ap.parse_args()
    if os.name != "nt":
        raise SystemExit("The protected credential rehearsal requires Windows.")
    website, app, cli, edge, mongo = (getattr(args, name).resolve(strict=True)
                                       for name in ("website", "app", "cli", "edge", "mongo"))

    def save_receipt(receipt):
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(receipt))

    with temporary_profile("omnilist-device-link-", Path(tempfile.gettempdir())) as scratch:
        site = scratch / "site"
        client = website / "client"
        instance = scratch / "omnilist-updater-run"
        executable_dir = instance / "app"
        data = instance / "data"
        webview = instance / "webview"
        save_base = data / "RenPy"
        for directory in (executable_dir, webview, save_base):
            directory.mkdir(parents=True)
        env = dict(os.environ, TEMP=str(scratch), TMP=str(scratch),
                   MONGOMS_SYSTEM_BINARY=str(mongo), MONGOMS_RUNTIME_DOWNLOAD="false",
                   RENPY_PATH_TO_SAVES=str(save_base))
        config = scratch / "vite.config.mjs"
        plugin = (client / "node_modules/@vitejs/plugin-vue/dist/index.mjs").as_uri()
        config.write_text(f"import vue from {json.dumps(plugin)}; "
                          'export default { plugins: [vue()], resolve: { alias: '
                          '{"@omni/shared": ' + json.dumps((client / "src").as_posix()) + '} } };',
                          encoding="utf-8")
        build = subprocess.run(["node", str(client / "node_modules/vite/bin/vite.js"), "build",
                                "--config", str(config), "--configLoader", "runner", "--outDir", str(site)],
                               cwd=client, env=env, capture_output=True, encoding="utf-8", errors="replace")
        if build.returncode:
            raise RuntimeError(build.stdout[-1500:] + build.stderr[-2000:])
        app = Path(shutil.copy2(app, executable_dir / "omnilist-desktop.exe"))
        games = scratch / "private-sentinel-library"
        game = games / "Harbor Lights"
        saves = game / "game/saves"
        saves.mkdir(parents=True)
        (game / "renpy").mkdir()
        (game / "renpy/bootstrap.py").touch()
        (game / "game/options.rpy").write_text('define config.name = "Harbor Lights"\n')
        persistent = saves / "persistent"
        persistent.write_bytes(b"private-sentinel-save")
        export_path = website / "shared/companion/v1/fixtures/browser-discovery.mixed.v1.json"

        def local(op, **fields):
            run = subprocess.run([str(cli), "--data", str(data)],
                                 input=json.dumps({"op": op, **fields}), encoding="utf-8",
                                 capture_output=True, env=env, check=True)
            return json.loads(run.stdout)

        local("register", path=str(games))
        local("scan")
        initial = local("library")
        assert len(initial["entries"]) == 1 and initial["entries"][0]["version"] is None
        media = initial["media"][0]["id"]
        local("organize", media=media, collection="Fixture collection", rating=8,
              tags=[], aliases=[], category="Fixture")

        with subprocess.Popen(["node", str(ROOT / "tools/device_link_fixture.cjs"),
                               str(website), str(site), str(data)], env=env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW) as server:
            try:
                origin = server.stdout.readline().strip()
                assert origin.startswith("http://127.0.0.1:"), "Disposable website did not start"

                def website_request(path, body=None):
                    request = urllib.request.Request(origin + path,
                        data=json.dumps(body).encode() if body is not None else None,
                        headers={"Content-Type": "application/json"})
                    with urllib.request.urlopen(request, timeout=8) as response:
                        return json.load(response) if response.status != 204 else None

                names = []
                password = "fixture-only-" + scratch.name
                for key in ("first", "second"):
                    email = "device." + key + "@example.test"
                    user = website_request("/api/register", {"email": email, "password": password})
                    names.append((email, user["userName"]))
                    if args.review_only and key == "first":
                        website_request("/__fixture", {"seedOwner": user["_id"]})
                        with closing(sqlite3.connect(data / "library.sqlite3")) as db:
                            db.execute("INSERT INTO companion_cursor VALUES(?,?,?)", (origin + "/", user["_id"], 999))
                            db.commit()

                def launch_desktop():
                    debug = port()
                    return window([str(app), "--data", str(data), "--update-pilot", origin + "/latest.json"], debug,
                                  dict(env, WEBVIEW2_USER_DATA_FOLDER=str(webview),
                                       WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={debug}"))

                def launch_site(key):
                    debug = port()
                    return window([str(edge), "--headless=new", "--disable-gpu", "--disable-extensions",
                                   "--disable-background-networking", "--disable-sync", "--no-first-run",
                                   "--disable-component-update", "--disable-breakpad",
                                   "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                                   f"--user-data-dir={scratch / ('site-' + key)}",
                                   f"--remote-debugging-port={debug}", origin + "/link"], debug, env)

                def start(desktop):
                    wait_text(desktop, "OmniList account")
                    return handoff(desktop, origin)

                def decide(site_browser, user, address, approve):
                    email, name = user
                    site_browser.rpc("Page.navigate", url=address)
                    site_browser.wait("!!document.querySelector('input[type=email]')")
                    site_browser.input("input[type=email]", email)
                    site_browser.input("input[type=password]", password)
                    site_browser.evaluate("document.querySelector('input[type=submit]').click()")
                    wait_text(site_browser, "Signed in as " + name)
                    review_handoff(site_browser)
                    button(site_browser, "Allow connection" if approve else "Deny connection")
                    wait_text(site_browser, "Connection approved." if approve else "Connection denied.")

                def settings(browser):
                    button(browser, "Settings")
                    wait_text(browser, "OmniList account")
                    assert not browser.evaluate("!!document.querySelector('input[type=password]')")

                def wait_for_poll(number):
                    end = time.monotonic() + 15
                    while website_request("/__fixture")["tokenPolls"] < number:
                        assert time.monotonic() < end, "Desktop did not retry a sign-in poll"
                        time.sleep(.05)

                plan = None
                with launch_desktop() as desktop:
                    settings(desktop)
                    website_request("/__fixture", {"badUri": True})
                    invalid = command(desktop, "device_start", origin=origin)
                    assert "verification address" in invalid["error"]
                    previous = command(desktop, "device_start", origin=origin)["result"]["attempt"]
                    early = command(desktop, "device_poll", attempt=previous)["result"]
                    assert early["state"] == "pending" and website_request("/__fixture")["tokenPolls"] == 0
                    code = start(desktop)
                    assert "Start a new OmniList sign-in" in command(desktop, "device_poll", attempt=previous)["error"]
                    website_request("/__fixture", {"pollWait": "rate"})
                    wait_for_poll(1)
                    website_request("/__fixture", {"pollWait": "slow"})
                    time.sleep(5.2)
                    assert website_request("/__fixture")["tokenPolls"] == 1
                    wait_for_poll(2)
                    time.sleep(6)
                    assert website_request("/__fixture")["tokenPolls"] == 2
                    with launch_site("first") as site_browser:
                        decide(site_browser, names[0], code, True)
                        wait_text(desktop, "Connected as " + names[0][1])
                    assert website_request("/__fixture")["protected"]
                    assert website_request("/__fixture")["noTokensInSqlite"]
                    link = command(desktop, "catalog_resolve", origin=origin,
                                   items=[{"key":"fixture","provider":"f95","providerId":"932401"}])["result"]["items"][0]
                    assert link["state"] == "exact"
                    rejected = command(desktop, "catalog_resolve", origin="http://127.0.0.1:9",
                                       items=[{"key":"fixture","provider":"f95","providerId":"932401"}])
                    assert "Connect to this local OmniList origin" in rejected["error"]

                    # Seed the inbox through the local CLI. The native picker is left unrun.
                    assert local("import_browser", path=str(export_path), preview=True)["added"] == 2
                    assert local("import_browser", path=str(export_path), preview=False)["added"] == 2
                    button(desktop, "Reconcile")
                    wait_text(desktop, "2 inbox IDs")
                    button(desktop, "Refresh account evidence")
                    wait_text(desktop, "Account evidence refreshed.")
                    wait_text(desktop, "Unknown installed version")
                    button(desktop, "Add note")
                    desktop.input("textarea", "Resume at the lighthouse")
                    button(desktop, "Save progress note")
                    wait_text(desktop, "Resume at the lighthouse")
                    assert command(desktop, "library_review", localgen=None, grade_seeds=False)["result"]["accountSnapshotComplete"]
                    if args.review_only:
                        wait_text(desktop, "1 account records")
                        account_rows = command(desktop, "library_review", localgen=None, grade_seeds=False)["result"]["rows"]
                        assert any(row["source"] == "OmniList account" and row["inAccount"] and not row["installed"]
                                   and row["class"] == "already_tracked_or_played" for row in account_rows)
                    button(desktop, "Browser inbox")
                    wait_text(desktop, "Title or alias candidates")
                    desktop.evaluate("""[...document.querySelectorAll('.line')].find(r=>r.textContent.includes('F95 932401'))
                        .querySelector('button').click()""")
                    button(desktop, "Confirm link")
                    wait_text(desktop, "Review decision saved.")
                    assert local("browser_inbox")[0]["decision"] == "linked"
                    assert local("import_browser", path=str(export_path), preview=False)["added"] == 0
                    if args.review_only:
                        button(desktop, "Library review")
                        wait_text(desktop, "2 inbox IDs")
                        desktop.input("input[aria-label='Search review titles']", "Harbor")
                        wait_text(desktop, "Unknown installed version")
                        assert local("library")["entries"][0]["version"] is None
                        assert persistent.read_bytes() == b"private-sentinel-save"
                        settings(desktop)
                        button(desktop, "Sign out")
                        wait_text(desktop, "Signed out of OmniList Desktop.")
                        counters = website_request("/__fixture")
                        assert counters["trackingWrites"] == 0 and counters["privacyViolations"] == 0
                        assert counters["active"] == 0
                        save_receipt({"desktopSettings": True, "websiteVerificationPage": True,
                                      "accountEvidenceRefresh": True, "legacyAccountCacheRefreshed": True,
                                      "trackedUninstalled": True, "mixedBrowserReview": 2,
                                      "existingLaunchAndSaveEvidenceUntouched": True,
                                      "unknownInstalledVersionNonblocking": True,
                                      "localProgressNote": True, "trackingWrites": 0,
                                      "privatePayloadViolations": 0, "nativePickersExecuted": False})
                        return
                    local("catalog_link", origin=origin, media=media, entity=link["omniListId"])
                    settings(desktop)
                    button(desktop, "Preview account changes")
                    wait_text(desktop, "1 changes or unreviewed entries")
                    with closing(sqlite3.connect((data / "library.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
                        plan = db.execute("SELECT id FROM companion_plan").fetchone()[0]
                    assert website_request("/__fixture")["trackingWrites"] == 0

                website_request("/__fixture", {"wrongAccount": True})
                with launch_desktop() as desktop:
                    settings(desktop)
                    wait_text(desktop, "OmniList returned a different account")
                    assert not desktop.evaluate("document.body.innerText.includes('Connected as ')")
                    saved = (data / "companion-session.dpapi").read_bytes()
                website_request("/__fixture", {"refreshOnRestore": True})
                with launch_desktop() as desktop:
                    settings(desktop)
                    wait_text(desktop, "Connected as " + names[0][1])
                    assert website_request("/__fixture")["rotations"] == 1
                    assert (data / "companion-session.dpapi").read_bytes() != saved
                    stale = command(desktop, "companion_apply", plan=plan, entities=[link["omniListId"]],
                                    direction="publish", publish_collections=False)
                    assert "new preview" in stale["error"]
                    button(desktop, "Sign out")
                    wait_text(desktop, "Signed out of OmniList Desktop.")
                    assert not (data / "companion-session.dpapi").exists()
                    assert website_request("/__fixture")["active"] == 0
                    code = start(desktop)
                    with launch_site("second") as site_browser:
                        decide(site_browser, names[1], code, True)
                        wait_text(desktop, "Connected as " + names[1][1])
                    stale = command(desktop, "companion_apply", plan=plan, entities=[link["omniListId"]],
                                    direction="publish", publish_collections=False)
                    assert "new preview" in stale["error"]
                    assert website_request("/__fixture")["trackingWrites"] == 0
                    button(desktop, "Preview account changes")
                    wait_text(desktop, "1 changes or unreviewed entries")
                    desktop.evaluate("document.querySelector(\"input[aria-label='Select Harbor Lights']\").click()")
                    desktop.input("select[aria-label='Sync direction']", "publish")
                    desktop.evaluate("[...document.querySelectorAll('label')].find(r=>r.textContent.includes('Apply the chosen values')).querySelector('input').click()")
                    button(desktop, "Apply selected changes")
                    wait_text(desktop, "1 account records synchronized.")
                    button(desktop, "Reconcile")
                    button(desktop, "Refresh account evidence")
                    wait_text(desktop, "1 account records")
                    wait_text(desktop, "In account")
                    settings(desktop)
                    button(desktop, "Sign out")
                    wait_text(desktop, "Signed out of OmniList Desktop.")
                counters = website_request("/__fixture")
                assert counters["active"] == 0 and counters["revoked"] == 2 and counters["trackingWrites"] == 1
                assert counters["privacyViolations"] == 0 and counters["noTokensInSqlite"]
                assert local("library")["entries"][0]["version"] is None
                assert persistent.read_bytes() == b"private-sentinel-save"
            finally:
                server.stdin.close()
                server.wait(timeout=30)

    receipt = {"actualDesktopSettings": True, "actualWebsiteVerificationPage": True,
               "disposableAccounts": 2, "verifiedOriginAndAccount": True, "protectedCredentialRestartAndRotation": True,
               "earlyPollAndStaleAttemptRejected": True, "retryAfterAndSlowDownHonored": True,
               "revokedSessions": 2, "previousPreviewRejectedAfterRestartAndSwitch": True,
               "browserDiscoveryIds": 2, "browserReviewWithUnknownInstalledVersion": True,
               "unifiedReviewAccountRefreshAndLocalProgressNote": True,
               "fixtureWebsitePublishAfterFreshPreview": 1, "privatePayloadViolations": 0,
               "nativeBrowserOpenerAndFilePickerExecuted": False}
    save_receipt(receipt)


if __name__ == "__main__":
    main()
