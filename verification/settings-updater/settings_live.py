"""Exercise the live, signed Settings updater in a disposable Windows VM."""
import argparse
from contextlib import closing, contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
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


def action(ui, session, op, **fields):
    return ipc(ui, "library_action", {"request": {"op": op, **fields}, "generation": session["generation"]})


def local_library(ui, session, extended):
    rows = action(ui, session, "library")["entries"]
    assert len(rows) == (2 if extended else 1) and all(row["title"] == "Settings update fixture" for row in rows)
    return sorted(({key: row[key] for key in ("id", "media", "path", "launcher", "version", "canUnlink", "snapshots")}
                   for row in rows), key=lambda row: row["path"])


@contextmanager
def fixture_feed(manifest, package, scratch):
    if not manifest:
        yield []
        return
    # Keep the shipped predecessor, production URL, TLS verification and pinned
    # updater key intact. Only the disposable VM's raw GitHub endpoint is local.
    from urllib.parse import urlsplit

    host = "raw.githubusercontent.com"
    hosts = Path(os.environ["SystemRoot"]) / "System32/drivers/etc/hosts"
    original = hosts.read_bytes()
    assert host.encode() not in original.lower()
    pem, key = scratch / "fixture.pem", scratch / "fixture.key"
    openssl = Path(os.environ["ProgramFiles"]) / "Git/usr/bin/openssl.exe"
    subprocess.run([openssl, "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                    "-subj", "/CN=" + host, "-addext", "subjectAltName=DNS:" + host,
                    "-keyout", key, "-out", pem], check=True, capture_output=True)
    stable = "/rebelshadowrm/OmniList-MEVN/omnilist-desktop-updates/windows/x86_64/latest.json"
    artifact = urlsplit(json.loads(manifest.read_bytes())["platforms"]["windows-x86_64"]["url"])
    assert artifact.hostname == host
    responses = {stable: (manifest.read_bytes(), "application/json"),
                 artifact.path: (package.read_bytes(), "application/octet-stream")}
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in responses:
                self.send_error(404)
                return
            requests.append(self.path)
            data, content_type = responses[self.path]
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(pem, key)
    shell = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"]
    env = dict(os.environ, OMNILIST_VM_CERT=str(pem))
    with ThreadingHTTPServer(("127.0.0.1", 443), Handler) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thumb = subprocess.check_output(shell + [r"$ErrorActionPreference='Stop'; (Import-Certificate -FilePath $env:OMNILIST_VM_CERT -CertStoreLocation Cert:\LocalMachine\Root).Thumbprint"], env=env, text=True).strip()
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            hosts.write_bytes(original + f"\r\n127.0.0.1 {host}\r\n".encode("ascii"))
            subprocess.run(["ipconfig", "/flushdns"], check=True, capture_output=True)
            yield requests
            assert requests.count(stable) >= 2 and requests.count(artifact.path) == 1
        finally:
            hosts.write_bytes(original)
            subprocess.run(["ipconfig", "/flushdns"], check=True, capture_output=True)
            subprocess.run(shell + [r"$ErrorActionPreference='Stop'; Remove-Item -LiteralPath ('Cert:\LocalMachine\Root\' + $env:OMNILIST_VM_THUMBPRINT)"],
                           env=dict(env, OMNILIST_VM_THUMBPRINT=thumb), check=True, capture_output=True)
            server.shutdown()
            worker.join()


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
    parser.add_argument("--fixture-manifest", type=Path)
    parser.add_argument("--fixture-package", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Windows":
        raise SystemExit("Run only in a disposable GitHub-hosted Windows VM.")
    if bool(args.fixture_manifest) != bool(args.fixture_package):
        parser.error("Supply both the fixture manifest and signed installer.")
    extended = args.old_version == "0.4.11"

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

    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"], ignore_cleanup_errors=True) as temp, \
            fixture_feed(args.fixture_manifest, args.fixture_package, Path(temp)):
        root = Path(temp)
        games = root / "library"
        game = games / "fixture"
        save = game / "game/saves/persistent"
        save.parent.mkdir(parents=True)
        save.write_bytes(b"opaque saved progress for the disposable updater test")
        (game / "game/options.rpy").write_text('define config.name = "Settings update fixture"\ndefine config.version = "2.6"\n', encoding="utf-8")
        (game / "renpy").mkdir()
        (game / "renpy/bootstrap.py").write_bytes(b"fixture bytes, never executed")
        if extended:
            (game / "Fixture.exe").touch()
            (game / "game/saves/1-1-LT1.save").write_bytes(b"opaque fixture slot")
            second = games / "later"
            (second / "renpy").mkdir(parents=True)
            (second / "renpy/bootstrap.py").touch()
            (second / "Fixture.exe").touch()
            (second / "game").mkdir()
            (second / "game/options.rpy").write_text('define config.name = "Settings update fixture"\ndefine config.version = "Chapters1-12"\n', encoding="utf-8")
        protected = data / "companion-session.dpapi"
        startup = data / "desktop-update-startup.json"
        expected_startup = {"previousVersion": args.old_version, "expectedVersion": args.target_version, "state": "verified"}

        with browser_profile(root / "legacy-website") as debug, desktop(executable) as ui:
            if extended:
                candidate_sign_in(ui, debug, user, email, password, False, False)
            else:
                legacy_sign_in(ui, debug, user, email, password)
            old_session = get_session(ui)
            add_storage(ui, games)
            if extended:
                first, second = local_library(ui, old_session, True)
                assert first["media"] != second["media"]
                assert first["launcher"] and second["launcher"] and first["launcher"] != second["launcher"]
                action(ui, old_session, "configure", installation=first["id"], version="2.6 manual")
                action(ui, old_session, "link", installation=second["id"], media=first["media"])
                snapshot = action(ui, old_session, "backup", installation=first["id"])["snapshot"]
                assert action(ui, old_session, "verify", snapshot=snapshot)["count"] == 2
            old_library = local_library(ui, old_session, extended)
            if extended:
                assert old_library[0]["version"] == "2.6 manual" and old_library[1]["canUnlink"]
                assert old_library[0]["media"] == old_library[1]["media"]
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
            assert local_library(ui, old_session, extended) == old_library
            button(ui, "Restart and install")
            wait_for(lambda: state(startup) == expected_startup, "The upgraded app did not verify its automatic restart", 135)
        new = registered()
        assert new["DisplayVersion"] == args.target_version and new["InstallLocation"] == old["InstallLocation"]
        close_app(executable)

        with browser_profile(root / "fresh-website") as debug, desktop(executable) as ui:
            wait_text(ui, user)
            new_session = get_session(ui)
            assert new_session["accountId"] == old_session["accountId"]
            assert local_library(ui, new_session, extended) == old_library
            assert ui.evaluate("localStorage.getItem('theme') === 'light'")
            assert hashlib.sha256(save.read_bytes()).digest() == save_hash
            button(ui, "Settings")
            wait_text(ui, f"Startup verified for version {args.target_version}.")
            if extended:
                button(ui, "Scan all")
                wait_text(ui, "Scan complete. 2 installations seen.")
                assert local_library(ui, new_session, True) == old_library
                assert action(ui, new_session, "verify", snapshot=snapshot)["verified"]
                assert hashlib.sha256(save.read_bytes()).digest() == save_hash
                evidence, = action(ui, new_session, "play_preview", suggest=True)["rows"]
                assert evidence["media"] == first["media"] and evidence["slots"] == 1 and evidence["suggestedStatus"] == "playing"
                match = action(ui, new_session, "localgen_match", media=[first["media"]])
                assert match["saved"] == 0 and match["rows"][0]["state"] == "no_hint"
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
              "updateFeed": "isolated TLS fixture" if args.fixture_manifest else "public stable channel",
              "navigation": ["Settings", "Desktop app updates", "Check for updates", "Download update", "Restart and install"],
              "signedDownloadBeforeRestart": True, "automaticRestartVerified": True,
              "sameCurrentUserInstallPath": True, "linkedSessionPreserved": True,
              "localLibraryThemeAndSavePreserved": True, "checkAfterUpdateFoundNoNewerRelease": True,
              "loggedOutBrowserReconnectionWithoutTypingCode": True, "testSessionRevoked": True}
    if extended:
        report.update({"rescanPreservedIdsExplicitGroupingAndManualVersion": True,
                       "verifiedExistingBackupAfterRescan": True, "playEvidenceAndLocalgenReviewAvailable": True})
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
