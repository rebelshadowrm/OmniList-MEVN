"""Test installed Desktop sign-in via the Windows HTTPS handler in a disposable VM."""
import argparse
from contextlib import closing, contextmanager
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import tempfile
import urllib.request
from urllib.parse import urlsplit
import winreg

from device_link_smoke import button, port, review_handoff, wait_text
from library_ui_smoke import Browser
from stock_windows_install_over import install, ipc, registered


SITE = "https://omnilist-mevn.herokuapp.com"


def https_handler():
    query = ctypes.WinDLL("shlwapi").AssocQueryStringW
    query.argtypes = (wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR,
                      wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
    result = ctypes.create_unicode_buffer(32768)
    length = wintypes.DWORD(len(result))
    assert query(0, 2, "https", None, result, ctypes.byref(length)) == 0
    return Path(result.value).resolve(strict=True)


@contextmanager
def browser_profile(root):
    executable = https_handler()
    policies = {"msedge.exe": r"SOFTWARE\Policies\Microsoft\Edge",
                "chrome.exe": r"SOFTWARE\Policies\Google\Chrome"}
    policy = policies.get(executable.name.lower())
    if not policy:
        raise RuntimeError("The disposable VM has no supported HTTPS browser handler")
    debug = port()
    with winreg.CreateKey(winreg.HKEY_LOCAL_MACHINE, policy) as key:
        try:
            winreg.QueryValueEx(key, "UserDataDir")
        except FileNotFoundError:
            pass
        else:
            raise RuntimeError("Unexpected existing browser profile policy")
        winreg.SetValueEx(key, "UserDataDir", 0, winreg.REG_SZ, str(root))
        try:
            # The Windows handler launches this same default browser profile.
            command = [executable, f"--user-data-dir={root}", f"--remote-debugging-port={debug}",
                       "--no-first-run", "--disable-extensions", "--disable-background-networking",
                       "--disable-component-update", "--disable-sync", "--disable-gpu", "about:blank"]
            with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child:
                try:
                    yield debug
                finally:
                    if child.poll() is None:
                        child.terminate()
                    child.wait(timeout=25)
        finally:
            winreg.DeleteValue(key, "UserDataDir")


@contextmanager
def desktop(executable):
    child = subprocess.Popen([executable], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        view = Browser(int(os.environ["OMNILIST_CI_WEBVIEW_PORT"]),
                       lambda tab: (urlsplit(tab["url"]).hostname in {"tauri.localhost", "localhost"}
                                    or urlsplit(tab["url"]).scheme == "tauri"))
        with closing(view.socket):
            view.wait("typeof window.__TAURI_INTERNALS__?.invoke === 'function' && document.readyState === 'complete'")
            yield view
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=25)


def on_website(tab):
    url = urlsplit(tab["url"])
    return (url.scheme, url.netloc, url.path) == ("https", urlsplit(SITE).netloc, "/link")


def login(web, email, password):
    web.wait("!!document.querySelector('input[type=email]')")
    web.input("input[type=email]", email)
    web.input("input[type=password]", password)
    web.evaluate("document.querySelector('input[type=submit]').click()")
    wait_text(web, "Signed in as")


def candidate_sign_in(desktop_ui, browser_port, user, email, password, logged_in, require_one_click):
    Browser(browser_port).socket.close()
    assert not any(on_website(tab) for tab in tabs(browser_port))
    button(desktop_ui, "Sign in to OmniList")
    site = Browser(browser_port, on_website)
    try:
        if not logged_in:
            login(site, email, password)
        if require_one_click:
            wait_text(site, "Allow OmniList Desktop to connect?")
            assert not site.evaluate("!!document.querySelector('#companion-code') || document.body.innerText.includes('Review connection')")
        else:
            review_handoff(site)
        assert site.evaluate("location.search === '' && location.hash === ''")
        assert not site.evaluate("JSON.stringify([localStorage,sessionStorage]).includes('omnilist-code')")
        assert not desktop_ui.evaluate("!!document.querySelector('[data-device-user-code], input[type=url], input[type=password]') || document.body.innerText.includes('Show what to enter')")
        assert not desktop_ui.evaluate(f"document.body.innerText.includes({json.dumps(user)})")
        button(site, "Allow connection")
        wait_text(site, "Connection approved.")
        if require_one_click:
            site.wait("/close (this|the) (tab|page|window)|safe to close/i.test(document.body.innerText)")
        wait_text(desktop_ui, user)
    finally:
        site.socket.close()


def tabs(port):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=4) as response:
        return json.load(response)


def verify_update_settings(ui, version, newer=None):
    button(ui, "Settings")
    wait_text(ui, f"Current version {version}")
    assert not ui.evaluate("!!document.querySelector('dialog[open]')")
    button(ui, "Check for updates")
    wait_text(ui, f"App version {newer} is available." if newer else "No newer app version is available.")
    print(f"Verified Settings > Check for updates in {version}.", flush=True)


def verify_installed_versions(ui, scratch, targeted=False):
    from installed_version_matrix import make_cases, make_targeted_cases

    program_files = Path(os.environ["ProgramFiles(x86)"])
    kits = program_files / "Windows Kits/10/bin"
    vswhere = program_files / "Microsoft Visual Studio/Installer/vswhere.exe"
    installation = subprocess.check_output([vswhere, "-latest", "-products", "*", "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], text=True).strip()
    assert installation, "The disposable runner has no native MSVC toolset"
    rc = sorted(kits.glob("*/x64/rc.exe"))[-1]
    link = sorted(Path(installation).glob("VC/Tools/MSVC/*/bin/Hostx64/x64/link.exe"))[-1]
    root = scratch / "synthetic-game-library"
    make_cases(root, scratch, rc, link)
    if targeted:
        make_targeted_cases(root)
    ui.evaluate(f"""(() => {{const original = window.fetch;
      window.fetch = (url, options) => decodeURIComponent(String(url)).endsWith('/plugin:dialog|open')
       ? Promise.resolve(new Response(JSON.stringify({json.dumps(str(root))}),
         {{headers:{{'Tauri-Response':'ok','Content-Type':'application/json'}}}})) : original(url, options);
    }})()""")
    button(ui, "Library")
    button(ui, "Set up storage")
    wait_text(ui, "Storage folder added.")

    cases = [
        ("Renamed Package Fixture", "Renamed Package Fixture", "6.2c", "Ren'Py packaged build manifest"),
        ("Archive Fixture", "Archive Fixture", "Unknown version", "Historical version"),
        ("Conflict Fixture", "Conflict Fixture", "Unknown version", "conflicting installed metadata"),
        ("Unity Product Fixture", "Unity Product Fixture", "7.2", "Engine version"),
        ("Godot Project Fixture", "Godot Project Fixture", "4.9", "Godot project.godot application version"),
    ]
    if targeted:
        cases.extend([
            ("Bright Road", "ABR", "Ch5.5", "package folder (probable)"),
            ("A New Story", "ANewStory", "1.0.2", "package folder (probable)"),
            ("Stock Fixture", "Stock Fixture", "Unknown version", "Template value"),
        ])
    for term, name, version, source in cases:
        ui.wait("!!document.querySelector('[aria-label=\"Search titles and aliases\"]')")
        ui.input('[aria-label="Search titles and aliases"]', term)
        heading = json.dumps(name)
        ui.wait(f"[...document.querySelectorAll('.game-title strong')].some(x=>x.textContent.trim()==={heading})")
        ui.evaluate(f"[...document.querySelectorAll('.game-title strong')].find(x=>x.textContent.trim()==={heading}).closest('button').click()")
        button(ui, "Installations")
        ui.wait(f"[...document.querySelectorAll('.panel h2')].some(h=>h.textContent.trim()==={json.dumps(version)})")
        wait_text(ui, source)
        button(ui, "Library")
    if targeted:
        ui.input('[aria-label="Search titles and aliases"]', "orchard fixture")
        ui.wait("JSON.stringify([...document.querySelectorAll('.game-title strong')].map(x=>x.textContent.trim())) === '[\"-Orchard Fixture A-\",\"_Orchard Fixture B\"]'")
    print("Verified installed-version evidence in the native game details.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("old", "candidate", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--candidate-sha256", required=True)
    parser.add_argument("--candidate-version", default="0.4.11")
    parser.add_argument("--test-installed-versions", action="store_true")
    parser.add_argument("--test-targeted-layouts", action="store_true")
    parser.add_argument("--old-offer", default="0.4.10")
    parser.add_argument("--require-one-click", action="store_true")
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows":
        raise SystemExit("Run only in a disposable GitHub-hosted Windows VM.")
    local = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    data = local / "OmniListDesktop"
    assert not registered() and not data.exists()
    assert hashlib.sha256(args.old.read_bytes()).hexdigest() == "1dc9ec08865f943d91585573960e508442846507a7320afd1ad506719201f53e"
    assert hashlib.sha256(args.candidate.read_bytes()).hexdigest() == args.candidate_sha256
    install(args.old)
    old = registered()
    assert old["DisplayVersion"] == "0.4.8"
    exe = Path(old["DisplayIcon"]).resolve(strict=True)
    assert exe.is_relative_to(local) and exe.name == "omnilist-desktop.exe"

    nonce = secrets.token_hex(12)
    email = f"omnilist-desktop-test-{nonce}@example.test"
    password = secrets.token_urlsafe(35)
    request = urllib.request.Request(SITE + "/api/register", data=json.dumps({"email": email, "password": password}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=25) as response:
        user = json.load(response)["userName"]

    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"], ignore_cleanup_errors=True) as temp:
        root = Path(temp)
        with browser_profile(root / "website-signed-in") as debug:
            web = Browser(debug)
            web.rpc("Page.navigate", url=SITE + "/link")
            login(web, email, password)
            web.rpc("Page.navigate", url="about:blank")
            web.wait("location.href === 'about:blank'")
            web.socket.close()
            with desktop(exe) as ui:
                assert ipc(ui, "website_origin") == SITE
                ipc(ui, "library_action", {"request": {"op": "library"}})
                button(ui, "Sign in to OmniList")
                old_code = ui.wait("document.querySelector('[data-device-user-code]')?.textContent")
                page = Browser(debug, on_website)
                with closing(page.socket):
                    page.wait("!!document.querySelector('#companion-code')")
                    assert page.evaluate("!document.querySelector('#companion-code').value && !location.hash")
                    page.input("#companion-code", old_code)
                    review_handoff(page)
                    button(page, "Allow connection")
                wait_text(ui, user)
                ui.evaluate("localStorage.setItem('theme','light')")
                if args.test_installed_versions:
                    verify_update_settings(ui, "0.4.8", args.old_offer)
            guest = data / "profiles/guest/library.sqlite3"
            protected = data / "companion-session.dpapi"
            assert protected.is_file() and email.encode() not in protected.read_bytes()
            assert guest.is_file()
            with sqlite3.connect(guest) as db:
                db.execute("INSERT INTO media(id,title) VALUES('upgrade-fixture','Preserve fixture')")

            install(args.candidate)
            now = registered()
            assert now["DisplayVersion"] == args.candidate_version and now["InstallLocation"] == old["InstallLocation"]
            with desktop(exe) as ui:
                wait_text(ui, user)
                assert ipc(ui, "app_update_status")["currentVersion"] == args.candidate_version
                assert ui.evaluate("localStorage.getItem('theme') === 'light'")
                with sqlite3.connect(guest.as_uri() + "?mode=ro", uri=True) as db:
                    assert db.execute("SELECT title FROM media WHERE id='upgrade-fixture'").fetchone() == ("Preserve fixture",)
                button(ui, "Settings")
                button(ui, "Sign out")
                wait_text(ui, "Sign in to OmniList")
                # Leave the first profile logged in, with no open verification page.
                old_link = Browser(debug, on_website)
                old_link.rpc("Page.navigate", url="about:blank")
                old_link.wait("location.href === 'about:blank'")
                old_link.socket.close()
                candidate_sign_in(ui, debug, user, email, password, True, args.require_one_click)
                button(ui, "Settings")
                button(ui, "Sign out")
                wait_text(ui, "Sign in to OmniList")
        with browser_profile(root / "website-signed-out") as debug, desktop(exe) as ui:
            candidate_sign_in(ui, debug, user, email, password, False, args.require_one_click)
        with desktop(exe) as ui:
            wait_text(ui, user)
            if args.test_installed_versions:
                verify_installed_versions(ui, root, args.test_targeted_layouts)
                verify_update_settings(ui, args.candidate_version)
            button(ui, "Settings")
            button(ui, "Sign out")
            wait_text(ui, "Sign in to OmniList")
        assert not protected.exists()

    report = {"old": "0.4.8", "installed": args.candidate_version, "sha256": args.candidate_sha256,
              "defaultBrowserOpened": True, "oldManualEntryReproduced": True,
              "signedInBrowserApproved": True, "signedOutBrowserApprovedAfterLogin": True,
              "oneClickConsentAndCloseCopy": args.require_one_click,
              "installedLinkedSessionSqliteAndThemePreserved": True, "disposableWindowsAndWebsiteProfiles": True}
    if args.test_installed_versions:
        report.update({"nativeInstalledVersionDisplay": True,
                       "settingsCheckForUpdates": {"0.4.8": args.old_offer, args.candidate_version: "no newer release"}})
    if args.test_targeted_layouts:
        report["normalizedTitleSortAndWrapperSearch"] = True
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
