"""Exercise the live, signed Settings updater in a disposable Windows VM."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import urllib.request

# The verification branch places this runner beside its fixtures.
repository = next(parent for parent in Path(__file__).resolve().parents
                  if (parent / "tools/stock_windows_install_over.py").is_file())
sys.path.insert(0, str(repository / "tools"))
from device_link_smoke import button, wait_text
from library_ui_smoke import Browser
from stock_windows_browser_sign_in import SITE, browser_profile, candidate_sign_in, desktop, login, on_website
from stock_windows_install_over import close_app, install, ipc, registered, state, wait_for


def register_account():
    email = f"omnilist-settings-{secrets.token_hex(12)}@example.test"
    password = secrets.token_urlsafe(35)
    request = urllib.request.Request(SITE + "/api/register", data=json.dumps({"email": email, "password": password}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=25) as response:
        user = json.load(response)["userName"]
    return email, password, user


def legacy_sign_in(ui, debug, user, email, password):
    button(ui, "Sign in to OmniList")
    code = ui.wait("document.querySelector('[data-device-user-code]')?.textContent")
    page = Browser(debug, on_website)
    with closing(page.socket):
        login(page, email, password)
        page.wait("!!document.querySelector('#companion-code')")
        page.input("#companion-code", code)
        button(page, "Review connection")
        wait_text(page, "Allow OmniList Desktop to connect?")
        button(page, "Allow connection")
        wait_text(page, "Connection approved.")
    wait_text(ui, user)


def get_session(ui):
    result = ipc(ui, "library_action", {"request": {"op": "device_restore"}})
    assert result["state"] == "connected"
    return result


def local_library(ui, session):
    state = ipc(ui, "library_action", {"request": {"op": "library"}, "generation": session["generation"]})
    rows = state["entries"]
    assert len(rows) == 1 and rows[0]["title"] == "Settings update fixture"
    return {key: rows[0][key] for key in ("id", "media", "path", "version")}


def add_storage(ui, games):
    ui.evaluate(f"""(() => {{const original = window.fetch;
      window.fetch = (url, options) => decodeURIComponent(String(url)).endsWith('/plugin:dialog|open')
       ? Promise.resolve(new Response(JSON.stringify({json.dumps(str(games))}),
         {{headers:{{'Tauri-Response':'ok','Content-Type':'application/json'}}}})) : original(url, options);
    }})()""")
    button(ui, "Library")
    button(ui, "Set up storage")
    wait_text(ui, "Storage folder added.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--old", type=Path, required=True)
    parser.add_argument("--old-sha256", required=True)
    parser.add_argument("--old-version", required=True)
    parser.add_argument("--target-version", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows":
        raise SystemExit("Run only in a disposable GitHub-hosted Windows VM.")

    local = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    data = local / "OmniListDesktop"
    assert not registered() and not data.exists() and not (local / "app.omnilist.desktop").exists()
    assert hashlib.sha256(args.old.read_bytes()).hexdigest() == args.old_sha256
    install(args.old)
    old = registered()
    assert old["DisplayVersion"] == args.old_version
    executable = Path(old["DisplayIcon"]).resolve(strict=True)
    assert executable.is_relative_to(local) and executable.name == "omnilist-desktop.exe"
    email, password, user = register_account()

    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"], ignore_cleanup_errors=True) as temp:
        root = Path(temp)
        games = root / "library"
        game = games / "fixture"
        save = game / "game/saves/persistent"
        save.parent.mkdir(parents=True)
        save.write_bytes(b"opaque saved progress for the disposable updater test")
        (game / "game/options.rpy").write_text('define config.name = "Settings update fixture"\ndefine config.version = "2.6"\n', encoding="utf-8")
        (game / "renpy").mkdir()
        (game / "renpy/bootstrap.py").write_bytes(b"fixture bytes, never executed")
        protected = data / "companion-session.dpapi"
        startup = data / "desktop-update-startup.json"
        expected_startup = {"previousVersion": args.old_version, "expectedVersion": args.target_version, "state": "verified"}

        with browser_profile(root / "legacy-website") as debug, desktop(executable) as ui:
            legacy_sign_in(ui, debug, user, email, password)
            old_session = get_session(ui)
            add_storage(ui, games)
            old_library = local_library(ui, old_session)
            save_hash = hashlib.sha256(save.read_bytes()).digest()
            assert protected.is_file()
            button(ui, "Settings")
            button(ui, "Light")
            wait_text(ui, "Desktop app updates")
            wait_text(ui, f"Current version {args.old_version}")
            assert not ui.evaluate("!!document.querySelector('dialog[open]')")
            button(ui, "Check for updates")
            wait_text(ui, f"App version {args.target_version} is available.")
            button(ui, "Download update")
            wait_text(ui, "Verified and ready.")
            offer = ipc(ui, "app_update_status")["offer"]
            assert offer["version"] == args.target_version and offer["downloaded"] is True
            assert registered()["DisplayVersion"] == args.old_version
            assert local_library(ui, old_session) == old_library
            button(ui, "Restart and install")
            wait_for(lambda: state(startup) == expected_startup, "The upgraded app did not verify its automatic restart", 135)
        new = registered()
        assert new["DisplayVersion"] == args.target_version and new["InstallLocation"] == old["InstallLocation"]
        close_app(executable)

        with browser_profile(root / "fresh-website") as debug, desktop(executable) as ui:
            wait_text(ui, user)
            new_session = get_session(ui)
            assert new_session["accountId"] == old_session["accountId"]
            assert local_library(ui, new_session) == old_library
            assert ui.evaluate("localStorage.getItem('theme') === 'light'")
            assert hashlib.sha256(save.read_bytes()).digest() == save_hash
            button(ui, "Settings")
            wait_text(ui, f"Startup verified for version {args.target_version}.")
            button(ui, "Check for updates")
            wait_text(ui, "No newer app version is available.")
            button(ui, "Sign out")
            wait_text(ui, "Sign in to OmniList")
            candidate_sign_in(ui, debug, user, email, password, False, False)
            button(ui, "Settings")
            button(ui, "Sign out")
            wait_text(ui, "Sign in to OmniList")
        assert not protected.exists()

    report = {"previousVersion": args.old_version, "liveVersion": args.target_version,
              "navigation": ["Settings", "Desktop app updates", "Check for updates", "Download update", "Restart and install"],
              "signedDownloadBeforeRestart": True, "automaticRestartVerified": True,
              "sameCurrentUserInstallPath": True, "linkedSessionPreserved": True,
              "localLibraryThemeAndSavePreserved": True, "checkAfterUpdateFoundNoNewerRelease": True,
              "loggedOutBrowserReconnectionWithoutTypingCode": True, "testSessionRevoked": True}
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
