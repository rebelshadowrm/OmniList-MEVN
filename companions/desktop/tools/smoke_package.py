"""Extract one Tauri package and wait for the bundled Vue-to-SQLite smoke request."""
import argparse
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--isolated-desktop", action="store_true")
    parser.add_argument("--expect-updater-disabled", action="store_true")
    parser.add_argument("--check-updates-menu", action="store_true")
    parser.add_argument("--expect-offer")
    parser.add_argument("--expect-no-update", action="store_true")
    args = parser.parse_args()
    if args.expect_offer or args.expect_no_update:
        args.check_updates_menu = True
    if (args.expect_updater_disabled or args.check_updates_menu) and (platform.system() != "Windows" or not args.isolated_desktop):
        parser.error("Checking the updater gate requires an isolated Windows desktop")
    scratch = tempfile.TemporaryDirectory()
    try:
        working = scratch.name
        directory = Path(working)
        bundle = args.bundle.resolve()
        if platform.system() == "Windows":
            seven_zip = shutil.which("7z") or r"C:\Program Files\7-Zip\7z.exe"
            subprocess.run([seven_zip, "x", str(bundle), "-o" + working, "-y"],
                           check=True, stdout=subprocess.DEVNULL)
            executables = list(directory.rglob("omnilist-desktop.exe"))
        elif platform.system() == "Darwin":
            executables = list(bundle.glob("Contents/MacOS/omnilist-desktop"))
        else:
            subprocess.run(["dpkg-deb", "-x", str(bundle), working], check=True)
            executables = list(directory.glob("usr/bin/omnilist-desktop"))
        if len(executables) != 1:
            raise RuntimeError("Expected one desktop executable in the package")
        command = [executables[0], "--smoke-test"]
        if args.isolated_desktop and platform.system() == "Windows":
            from isolated_windows_desktop import desktop_process

            env = dict(os.environ, TEMP=working, TMP=working,
                       WEBVIEW2_USER_DATA_FOLDER=str(directory / "webview"))
            with desktop_process(command, env) as process:
                result = process.wait(45)
            if result != 0:
                raise subprocess.CalledProcessError(result, command)
            if args.expect_updater_disabled:
                check_updater(executables[0], directory, env, desktop_process, args)
            elif args.check_updates_menu:
                check_updater(executables[0], directory, env, desktop_process, args)
        else:
            subprocess.run(command, check=True, timeout=45)
        print("Packaged frontend loaded the temporary SQLite library.")
    finally:
        for attempt in range(20):
            try:
                scratch.cleanup()
                break
            except OSError:
                if attempt == 19:
                    raise
                time.sleep(0.25)


def check_updater(exe, working, env, launch, args):
    import socket
    from library_ui_smoke import Browser

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    isolated_env = dict(env, WEBVIEW2_USER_DATA_FOLDER=str(working / "updater-check-webview"),
                        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --disable-background-networking --disable-component-update")
    with launch([exe, "--data", working / "updater-check-data"], isolated_env) as child:
        browser = Browser(port)
        try:
            browser.wait("!!window.__TAURI_INTERNALS__?.invoke")
            status = browser.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status')")
            if args.expect_updater_disabled and (status.get("enabled") is not False or status.get("offer") is not None):
                raise AssertionError("The package started with an active updater")
            if args.check_updates_menu:
                assert status["enabled"]
                browser.wait("document.body.innerText.includes('Sign in to OmniList')")
                child.choose_menu("Help", "Desktop updates")
                browser.wait("[...document.querySelectorAll('dialog[open] button')].some(button => "
                             "button.textContent.trim() === 'Check for updates' && !button.disabled)")
                if args.expect_offer:
                    browser.button("Check for updates")
                    browser.wait(f"document.body.innerText.includes('App version {args.expect_offer} is available.')")
                    browser.button("Download update")
                    browser.wait("document.body.innerText.includes('Verified and ready.')")
                    print(f"The normal Windows menu staged signed version {args.expect_offer}.")
                elif args.expect_no_update:
                    browser.button("Check for updates")
                    browser.wait("document.body.innerText.includes('No newer app version is available.')")
                    print(f"The normal Windows menu checked the live feed from version {status['currentVersion']}.")
                else:
                    print(f"Version {status['currentVersion']} opens Desktop updates before sign-in.")
            else:
                print(f"Version {status['currentVersion']} starts with the updater disabled.")
        finally:
            browser.socket.close()


if __name__ == "__main__":
    main()
