"""Verify Desktop handoff against the staged Website in isolated Windows profiles."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request

from device_link_smoke import ROOT, button, handoff, port, wait_text, window
from isolated_windows_desktop import desktop_process
from library_ui_smoke import temporary_profile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("app", "website", "edge", "mongo", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    website = args.website.resolve(strict=True)
    revision = subprocess.check_output(["git", "-C", website, "rev-parse", "HEAD"], text=True).strip()
    with temporary_profile("omnilist-handoff-", Path(tempfile.gettempdir())) as scratch:
        site = scratch / "site"
        client = website / "client"
        runner = scratch / "omnilist-updater-handoff"
        data, webview, bin_dir = [runner / name for name in ("data", "webview", "app")]
        for folder in (data / "RenPy", webview, bin_dir):
            folder.mkdir(parents=True)
        exe = Path(shutil.copy2(args.app.resolve(strict=True), bin_dir / "omnilist-desktop.exe"))
        env = dict(os.environ, TEMP=str(scratch), TMP=str(scratch), MONGOMS_RUNTIME_DOWNLOAD="false",
                   MONGOMS_SYSTEM_BINARY=str(args.mongo.resolve(strict=True)))
        config = scratch / "vite.config.mjs"
        plugin = (client / "node_modules/@vitejs/plugin-vue/dist/index.mjs").as_uri()
        config.write_text(f"import vue from {json.dumps(plugin)}; export default {{plugins:[vue()],resolve:{{alias:{{'@omni/shared':{json.dumps((client/'src').as_posix())}}}}}}};", encoding="utf-8")
        subprocess.run(["node", str(client / "node_modules/vite/bin/vite.js"), "build", "--config", str(config),
                        "--configLoader", "runner", "--outDir", str(site)], cwd=client, env=env,
                       check=True, stdout=subprocess.DEVNULL)
        with subprocess.Popen(["node", str(ROOT / "tools/device_link_fixture.cjs"), str(website), str(site), str(data)],
                              env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
                              creationflags=subprocess.CREATE_NO_WINDOW) as server:
            try:
                origin = server.stdout.readline().strip()
                assert origin.startswith("http://127.0.0.1:")

                def request(path, payload=None):
                    req = urllib.request.Request(origin + path,
                        data=json.dumps(payload).encode() if payload is not None else None,
                        headers={"Content-Type": "application/json"})
                    with urllib.request.urlopen(req, timeout=12) as response:
                        return json.load(response) if response.status != 204 else None

                email, password = "handoff@example.test", "disposable-" + scratch.name
                user = request("/api/register", {"email": email, "password": password})["userName"]

                def launch_desktop():
                    debug = port()
                    desktop_env = dict(env, WEBVIEW2_USER_DATA_FOLDER=str(webview), RENPY_PATH_TO_SAVES=str(data / "RenPy"),
                                       OMNILIST_TEST_ORIGIN=origin, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={debug} --disable-background-networking --disable-component-update")
                    return window([exe, "--data", data, "--update-pilot", origin + "/latest.json"], debug, desktop_env, desktop_process)

                def launch_browser(label):
                    debug = port()
                    return window([args.edge.resolve(strict=True), "--headless=new", "--disable-gpu", "--disable-extensions",
                                   "--no-first-run", "--disable-sync", "--disable-background-networking", "--disable-component-update",
                                   "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                                   f"--user-data-dir={scratch/label}", f"--remote-debugging-port={debug}", origin + "/link"], debug, env)

                def login(web):
                    web.wait("!!document.querySelector('input[type=email]')")
                    web.input("input[type=email]", email)
                    web.input("input[type=password]", password)
                    web.evaluate("document.querySelector('input[type=submit]').click()")
                    wait_text(web, "Signed in as")

                def consent(web, address):
                    web.wait("document.body.innerText.includes('Allow OmniList Desktop to connect?') && location.hash === ''")
                    assert not web.evaluate(f"(() => {{const code={json.dumps(address.split('=')[-1])}; return [document.body.innerText, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some(x => x.includes(code));}})()")
                    assert not web.evaluate("!!document.querySelector('#companion-code') || document.body.innerText.includes('Review connection')")

                with launch_desktop() as ui, launch_browser("logged-in") as web:
                    wait_text(ui, "Sign in to OmniList")
                    request("/__fixture", {"handoffOff": True})
                    before = request("/__fixture")["deviceStarts"]
                    button(ui, "Sign in to OmniList")
                    wait_text(ui, "Could not start sign-in")
                    assert request("/__fixture")["deviceStarts"] == before
                    request("/__fixture", {"badUri": True})
                    button(ui, "Sign in to OmniList")
                    wait_text(ui, "Could not start sign-in")
                    assert not ui.evaluate("document.body.innerText.includes('Cancel sign-in')")
                    request("/__fixture", {"shortExpiry": True})
                    button(ui, "Sign in to OmniList")
                    wait_text(ui, "This sign-in request expired")
                    request("/__fixture", {})
                    login(web)
                    canceled = handoff(ui, origin)
                    button(ui, "Cancel sign-in")
                    wait_text(ui, "Sign in to OmniList")
                    web.rpc("Page.navigate", url=canceled)
                    consent(web, canceled)
                    button(web, "Allow connection")
                    wait_text(web, "Connection approved.")
                    assert not (data / "companion-session.dpapi").exists()

                    denied = handoff(ui, origin)
                    web.rpc("Page.navigate", url=denied)
                    consent(web, denied)
                    button(web, "Deny connection")
                    wait_text(ui, "The website declined this sign-in")

                    address = handoff(ui, origin)
                    web.rpc("Page.navigate", url=address)
                    consent(web, address)
                    assert request("/__fixture")["active"] == 0
                    button(web, "Allow connection")
                    web.wait("/close (this|the) (tab|page|window)|safe to close/i.test(document.body.innerText)")
                    wait_text(ui, user)
                    assert request("/__fixture")["protected"] and request("/__fixture")["noTokensInSqlite"]
                    button(ui, "Settings")
                    button(ui, "Sign out")
                    wait_text(ui, "Sign in to OmniList")

                    with launch_browser("logged-out") as clean:
                        address = handoff(ui, origin)
                        clean.rpc("Page.navigate", url=address)
                        login(clean)
                        consent(clean, address)
                        button(clean, "Allow connection")
                        clean.wait("/close (this|the) (tab|page|window)|safe to close/i.test(document.body.innerText)")
                        wait_text(ui, user)
                with launch_desktop() as restarted:
                    wait_text(restarted, user)
                    button(restarted, "Settings")
                    button(restarted, "Sign out")
                    wait_text(restarted, "Sign in to OmniList")
                assert not (data / "companion-session.dpapi").exists()
                assert request("/__fixture")["active"] == 0
            finally:
                server.stdin.close()
                server.wait(timeout=30)
    receipt = {"website": revision, "desktopEntryPoint": "Sign in to OmniList", "installedPackage": False,
               "loopbackBrowserCaptured": True, "signedInAndSignedOut": True, "oneClickConsent": True,
               "safeToClose": True, "fragmentScrubbed": True, "disabledCapabilityFailsClosed": True,
               "malformedAddressRejected": True, "expiredCanceledAndDeniedDoNotConnect": True,
               "protectedSessionRestartedAndRevoked": True, "disposableProfiles": True}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
