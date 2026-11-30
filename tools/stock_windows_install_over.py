"""Exercise real OmniList NSIS packages in a fresh GitHub-hosted Windows VM."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import time
import winreg

from library_ui_smoke import Browser
from isolated_windows_desktop import choose_window_menu

PRODUCTION_BOOTSTRAP_SHA256 = "92b39126bd1a13dc80ab6325163fa80cb2e7f3f5f8fd08c474c09d971630faf1"


def wait_for(check, message, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.25)
    raise TimeoutError(message)


def registered():
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    try:
        parent = winreg.OpenKey(winreg.HKEY_CURRENT_USER, key)
    except FileNotFoundError:
        return None
    with parent:
        for index in range(winreg.QueryInfoKey(parent)[0]):
            with winreg.OpenKey(parent, winreg.EnumKey(parent, index)) as row:
                try:
                    name = winreg.QueryValueEx(row, "DisplayName")[0]
                    if name != "OmniList Desktop":
                        continue
                    return {field: winreg.QueryValueEx(row, field)[0].strip('"')
                            for field in ("DisplayVersion", "DisplayIcon", "UninstallString", "InstallLocation")}
                except FileNotFoundError:
                    continue
    return None


def install(path):
    subprocess.run([path.resolve(strict=True), "/S"], check=True, timeout=180,
                   creationflags=subprocess.CREATE_NO_WINDOW)


def close_app(exe):
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                    "Get-Process omnilist-desktop -ErrorAction SilentlyContinue | "
                    "Where-Object { $_.Path -eq $env:OMNILIST_VERIFICATION_EXE } | Stop-Process -ErrorAction Stop"],
                   check=True, env=dict(os.environ, OMNILIST_VERIFICATION_EXE=str(exe)),
                   creationflags=subprocess.CREATE_NO_WINDOW)


def start(exe):
    port = int(os.environ["OMNILIST_CI_WEBVIEW_PORT"])
    child = subprocess.Popen([exe], env=dict(os.environ, RUST_BACKTRACE="1"),
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    try:
        browser = Browser(port)
        browser.wait("document.body.innerText.includes('Sign in to OmniList')")
        return child, browser
    except Exception as error:
        exit_code = child.poll()
        subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                        "Get-Process omnilist-desktop,msedgewebview2 -ErrorAction SilentlyContinue | "
                        "Select-Object ProcessName,SessionId,MainWindowHandle,MainWindowTitle"], check=False)
        if exit_code is None:
            child.terminate()
        child.wait(timeout=20)
        print(f"Installed Desktop debug startup exit before cleanup: {exit_code}", flush=True)
        if child.stderr:
            print(child.stderr.read()[-3500:], flush=True)
        raise error


def ipc(browser, command, payload=None):
    return browser.evaluate(f"window.__TAURI_INTERNALS__.invoke({json.dumps(command)},{json.dumps(payload or {})})")


def state(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, PermissionError, json.JSONDecodeError):
        return {}


def verify_without_debugger(args, exe, old, data, webview):
    db = data / "profiles/guest/library.sqlite3"
    child = subprocess.Popen([exe])
    try:
        def opened_library():
            if child.poll() is not None:
                raise RuntimeError(f"Pinned Desktop exited during startup with code {child.returncode}")
            try:
                with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as con:
                    return con.execute("SELECT 1 FROM sqlite_master WHERE name='media'").fetchone()
            except sqlite3.OperationalError:
                return None
        wait_for(opened_library, "Pinned Desktop did not open its normal user library")
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=20)
    with sqlite3.connect(db) as con:
        con.execute("INSERT INTO media(id,title) VALUES('fixture','Stock fixture library')")
        if args.expect_localgen:
            con.execute("INSERT INTO root VALUES('fixture-root')")
            con.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('fixture-installation','fixture','fixture-root/game','fixture-root','Stock fixture library',1)")
            con.execute("INSERT INTO personal(media_id,rating,status) VALUES('fixture',7.5,'in_progress')")
    save = Path(os.environ["RUNNER_TEMP"]) / "omnilist-opaque-save-fixture"
    settings = webview / "fixture-settings"
    webview.mkdir(exist_ok=True)
    for path in [save, settings]:
        path.write_bytes(b"independent synthetic state")
    install(args.bootstrap)
    now = registered()
    assert now["DisplayVersion"] == args.bootstrap_version and now["InstallLocation"] == old["InstallLocation"]
    receipt_path = data / "desktop-update-startup.json"
    pending = {"previousVersion": args.old_version, "expectedVersion": args.bootstrap_version, "state": "pending"}
    receipt_path.write_text(json.dumps(pending), encoding="utf-8")
    child = subprocess.Popen([exe])
    try:
        wait_for(lambda: state(receipt_path).get("state") == "verified", "Normal new Desktop did not open its preserved library")
        with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as con:
            assert con.execute("SELECT title FROM media WHERE id='fixture'").fetchone() == ("Stock fixture library",)
            if args.expect_localgen:
                assert con.execute("SELECT 1 FROM sqlite_master WHERE name='localgen_catalog_link'").fetchone() == (1,)
                assert con.execute("SELECT id,media_id FROM installation").fetchall() == [("fixture-installation", "fixture")]
                assert con.execute("SELECT rating,status FROM personal").fetchall() == [(7.5, "in_progress")]
        assert all(path.read_bytes() == b"independent synthetic state" for path in [save, settings])
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=20)
    receipt = {"productionBootstrapInstallOver": args.bootstrap_version, "pinnedPrevious": args.old_version,
               "currentUserRegistrationPreserved": True, "syntheticStatePreserved": True,
               "normalLibraryStartupVerifiedFromSeededReceipt": True, "updaterInvoked": False,
               "localgenMigrationVerified": args.expect_localgen}
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("old", "bootstrap", "output"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--bootstrap-version", required=True)
    parser.add_argument("--candidate-version", required=True)
    parser.add_argument("--old-version", default="0.4.3")
    parser.add_argument("--old-sha256", default="72d3f775c9dc4e80a17f503cacfae57c6d320537aa1c008dedfe0afc1c0d9188")
    parser.add_argument("--bootstrap-sha256", default=PRODUCTION_BOOTSTRAP_SHA256)
    parser.add_argument("--expect-localgen", action="store_true")
    parser.add_argument("--stock-only", action="store_true")
    parser.add_argument("--native-menu", action="store_true")
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows":
        raise SystemExit("Run this verification on a disposable GitHub-hosted Windows VM.")
    local = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    data = local / "OmniListDesktop"
    webview = local / "app.omnilist.desktop"
    os.environ["NO_PROXY"] = "localhost,127.0.0.1"
    if registered() or data.exists() or webview.exists():
        raise RuntimeError("The disposable VM already contains this application or profile")
    assert hashlib.sha256(args.old.read_bytes()).hexdigest() == args.old_sha256
    if args.stock_only or args.native_menu:
        assert hashlib.sha256(args.bootstrap.read_bytes()).hexdigest() == args.bootstrap_sha256
    install(args.old)
    old = registered()
    assert old and old["DisplayVersion"] == args.old_version
    exe = Path(old["DisplayIcon"]).resolve(strict=True)
    assert exe.is_relative_to(local) and exe.name == "omnilist-desktop.exe"
    print(f"Pinned normal {args.old_version} installed and registered under the disposable Windows user.", flush=True)
    if args.stock_only:
        verify_without_debugger(args, exe, old, data, webview)
        return
    child, browser = start(exe)
    try:
        if args.old_version == "0.4.3":
            assert ipc(browser, "app_update_status")["enabled"] is False
        assert ipc(browser, "website_origin") == "https://omnilist-mevn.herokuapp.com"
        ipc(browser, "library_action", {"request": {"op": "library"}})
        browser.evaluate("localStorage.setItem('theme','light')")
    finally:
        browser.socket.close()
        child.terminate()
        child.wait(timeout=20)
    db = data / "profiles/guest/library.sqlite3"
    with sqlite3.connect(db) as connection:
        connection.execute("INSERT INTO media(id,title) VALUES('fixture','Install-over marker')")
    save = Path(os.environ["RUNNER_TEMP"]) / "omnilist-verification-save"
    save.write_bytes(b"opaque synthetic Ren'Py persistent sentinel")

    def verify_data(browser):
        with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as connection:
            assert connection.execute("SELECT title FROM media WHERE id='fixture'").fetchone() == ("Install-over marker",)
        assert browser.evaluate("localStorage.getItem('theme') === 'light'")
        assert save.read_bytes() == b"opaque synthetic Ren'Py persistent sentinel"

    install(args.bootstrap)
    current = registered()
    assert current and current["DisplayVersion"] == args.bootstrap_version and current["InstallLocation"] == old["InstallLocation"]
    child, browser = start(exe)
    try:
        verify_data(browser)
        assert ipc(browser, "website_origin") == "https://omnilist-mevn.herokuapp.com"
        assert ipc(browser, "app_update_status")["enabled"] is True
        if args.native_menu:
            choose_window_menu(child.pid, "Help", "Desktop updates")
            browser.wait("[...document.querySelectorAll('dialog[open] button')].some(button => "
                         "button.textContent.trim() === 'Check for updates' && !button.disabled)")
            browser.button("Check for updates")
            try:
                browser.wait(f"document.body.innerText.includes('App version {args.candidate_version} is available.')")
            except TimeoutError as error:
                message = browser.evaluate("document.querySelector('dialog [role=status]')?.textContent")
                raise RuntimeError(f"The update window did not show the expected release: {message}") from error
            browser.button("Download update")
            offer = wait_for(lambda: ipc(browser, "app_update_status").get("offer"), "The signed update did not stage")
            browser.wait("document.body.innerText.includes('Verified and ready.')")
        else:
            offer = wait_for(lambda: ipc(browser, "check_app_update"), "The hosted update was not offered")
            offer = ipc(browser, "download_app_update", {"token": offer["token"]})
        assert offer["version"] == args.candidate_version and offer["downloaded"]
        print("The stock app staged and verified the signed candidate while remaining open.", flush=True)
        assert child.poll() is None and registered()["DisplayVersion"] == args.bootstrap_version
        verify_data(browser)
        gate = browser.evaluate("window.__TAURI_INTERNALS__.invoke('install_app_update', "
                                + json.dumps({"token": offer["token"], "approved": False})
                                + ").then(() => '', error => String(error))")
        assert "Confirm that OmniList Desktop may close" in gate
        if args.native_menu:
            browser.button("Restart and install")
        else:
            try:
                ipc(browser, "install_app_update", {"token": offer["token"], "approved": True})
            except Exception:
                if child.wait(timeout=45) != 0:
                    raise
        assert child.wait(timeout=45) == 0
    finally:
        browser.socket.close()
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=20)

    candidate = wait_for(lambda: registered() if (registered() or {}).get("DisplayVersion") == args.candidate_version else None,
                         "Stock update did not register the candidate", 120)
    assert candidate["InstallLocation"] == old["InstallLocation"]
    startup = data / "desktop-update-startup.json"
    expected = {"previousVersion": args.bootstrap_version, "expectedVersion": args.candidate_version, "state": "verified"}
    wait_for(lambda: state(startup) == expected, "Stock installer did not relaunch a verified app", 120)
    print("Stock installer registered the candidate and the restarted app verified startup.", flush=True)
    close_app(exe)
    child, browser = start(exe)
    try:
        verify_data(browser)
        assert ipc(browser, "app_update_status")["lastStartup"] == expected
        if args.expect_localgen:
            result = ipc(browser, "library_action", {"request": {"op": "localgen_preview"}})
            assert result["ready"] == 0 and result["review"] == []
    finally:
        browser.socket.close()
        child.terminate()
        child.wait(timeout=20)
    downgrade = subprocess.run([args.bootstrap.resolve(strict=True), "/S"], timeout=180,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    assert downgrade.returncode != 0 and registered()["DisplayVersion"] == args.candidate_version
    uninstaller = Path(candidate["UninstallString"]).resolve(strict=True)
    assert uninstaller.parent == exe.parent and uninstaller.name == "uninstall.exe"
    # Exercise the supported external recovery route with an unavailable app binary.
    failed_copy = Path(os.environ["RUNNER_TEMP"]) / "omnilist-unavailable-candidate.exe"
    shutil.move(exe, failed_copy)
    assert not exe.exists()
    install(uninstaller)
    wait_for(lambda: registered() is None and not uninstaller.exists(),
             "Windows did not finish deregistering the uninstalled candidate")
    assert db.is_file()
    install(args.bootstrap)
    assert registered()["DisplayVersion"] == args.bootstrap_version
    child, browser = start(exe)
    try:
        verify_data(browser)
    finally:
        browser.socket.close()
        child.terminate()
        child.wait(timeout=20)
    receipt = {"pinnedOldInstaller": args.old_version, "stockBootstrapInstallOver": args.bootstrap_version,
               "stockSignedUpdaterInstalled": args.candidate_version, "isolatedWindowsRunner": True,
               "sameCurrentUserRegistration": True, "startupVerified": True, "sqliteThemeAndSavePreserved": True,
               "externalRecoveryWithUnavailableExe": True, "stockDowngradeBlocked": True, "nativeUpdateMenu": args.native_menu,
               "productionWebsiteOriginVerified": True, "localgenMigrationVerified": args.expect_localgen}
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
