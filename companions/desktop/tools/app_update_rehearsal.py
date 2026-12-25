"""Build and exercise a signed app upgrade entirely within Windows scratch directories."""
import argparse
from contextlib import closing
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import tempfile
from threading import Event, Thread
import time

from library_ui_smoke import Browser, temporary_profile

ROOT = Path(__file__).resolve().parents[1]
PREVIOUS, CANDIDATE, BROKEN = "0.4.3", "0.4.4", "0.4.5"


def run(command, env):
    completed = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NO_WINDOW)
    if completed.returncode != 0:
        # Signing commands can print key material. Only report build and NSIS output.
        if "signer" not in command:
            print(completed.stdout[-5000:] + completed.stderr[-5000:], flush=True)
        raise RuntimeError(f"Rehearsal command failed with exit {completed.returncode}")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for name in ("cli", "makensis", "target", "output"):
        ap.add_argument("--" + name, type=Path, required=True)
    args = ap.parse_args()
    if os.name != "nt":
        raise SystemExit("This rehearsal requires Windows.")
    app_cli = args.cli.resolve(strict=True)
    nsis = args.makensis.resolve(strict=True)
    target = args.target.resolve()
    tauri = ["node", str(ROOT / "node_modules/@tauri-apps/cli/tauri.js")]

    with temporary_profile("omnilist-app-build-", Path(tempfile.gettempdir()).resolve()) as temp:
        scratch = temp / "omnilist-updater-run"
        app, data, profile = [scratch / name for name in ("app", "data", "webview")]
        saves = data / "RenPy"
        for path in (app, data, profile, saves):
            path.mkdir(parents=True)
        env = dict(os.environ, TEMP=str(temp), TMP=str(temp), CARGO_TARGET_DIR=str(target),
                   WEBVIEW2_USER_DATA_FOLDER=str(profile), RENPY_PATH_TO_SAVES=str(saves))
        env.pop("TAURI_SIGNING_PRIVATE_KEY", None)
        env.pop("TAURI_SIGNING_PRIVATE_KEY_PATH", None)
        env.pop("OMNILIST_UPDATE_FEED", None)
        env["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = ""
        key = temp / "fixture.key"
        wrong_key = temp / "other.key"
        run([*tauri, "signer", "generate", "--ci", "--write-keys", str(key)], env)
        public_key = (temp / "fixture.key.pub").read_text(encoding="utf-8").strip()
        env["TAURI_SIGNING_PRIVATE_KEY"] = str(key)
        artifacts = {}
        outputs = []
        installers = {}

        def sign(path, version, signing_key):
            signer_env = {k: v for k, v in env.items() if k != "TAURI_SIGNING_PRIVATE_KEY"}
            run([*tauri, "signer", "sign", "--private-key-path", str(signing_key),
                 "--app-version", version, str(path)], signer_env)
            return path.read_bytes(), path.with_suffix(".exe.sig").read_text(encoding="utf-8").strip()

        def scratch_installer(version, binary):
            # This test-only installer touches just the already isolated app directory.
            # Keep the old binary until replacement succeeds so a failed copy can be reversed.
            installer = temp / f"pilot-{version}.exe"
            script = temp / f"pilot-{version}.nsi"
            script.write_text(rf'''
Unicode true
!include "FileFunc.nsh"
Name "OmniList update rehearsal"
OutFile "{installer}"
RequestExecutionLevel user
SilentInstall silent
Section
  SetOutPath "{app}"
  File /oname=omnilist-next.exe "{binary}"
  Delete "$OUTDIR\omnilist-before.exe"
  StrCpy $0 120
wait_for_exit:
  ClearErrors
  IfFileExists "$OUTDIR\omnilist-desktop.exe" 0 replace
  Rename "$OUTDIR\omnilist-desktop.exe" "$OUTDIR\omnilist-before.exe"
  IfErrors retry replace
retry:
  Sleep 100
  IntOp $0 $0 - 1
  IntCmp $0 0 failed wait_for_exit wait_for_exit
replace:
  ClearErrors
  Rename "$OUTDIR\omnilist-next.exe" "$OUTDIR\omnilist-desktop.exe"
  IfErrors restore done
restore:
  Rename "$OUTDIR\omnilist-before.exe" "$OUTDIR\omnilist-desktop.exe"
failed:
  SetErrorLevel 7
  Quit
done:
  FileOpen $1 "$OUTDIR\installer-receipt.txt" w
  FileWrite $1 "{version}"
  FileClose $1
  ClearErrors
  ${{GetOptions}} $CMDLINE "/R" $2
  IfErrors finish
  ${{GetOptions}} $CMDLINE "/ARGS" $2
  IfErrors failed
  ExecWait '"$OUTDIR\omnilist-desktop.exe" $2' $3
  IfErrors failed
  FileOpen $1 "$OUTDIR\launch-exit.txt" w
  FileWrite $1 "{version}:$3"
  FileClose $1
finish:
SectionEnd
''', encoding="utf-8")
            run([str(nsis), "/V2", str(script)], env)
            artifacts[version] = sign(installer, version, key)
            installers[version] = installer

        try:
            for version in (PREVIOUS, CANDIDATE):
                config = temp / f"tauri-{version}.json"
                config.write_text(json.dumps({
                    "version": version,
                    "app": {"windows": [{"title": "OmniList Desktop Fixture", "visible": False, "focus": False}]},
                    "bundle": {"createUpdaterArtifacts": True, "windows": {"webviewInstallMode": {"type":"skip"}}},
                    "plugins": {"updater": {"pubkey": public_key, "dangerousInsecureTransportProtocol": True,
                                            "windows": {"installMode": "quiet"}}},
                }), encoding="utf-8")
                run([*tauri, "build", "--config", str(config), "--bundles", "nsis", "--features", "updater-pilot",
                     "--", "--bin", "omnilist-desktop", "--locked"], env)
                official = next((target / "release/bundle/nsis").glob(f"*_{version}_*-setup.exe"))
                assert official.with_suffix(".exe.sig").stat().st_size > 0
                template = (target / "release/nsis/x64/installer.nsi").read_text(encoding="utf-8")
                assert '!define INSTALLMODE "currentUser"' in template
                assert '!define ALLOWDOWNGRADES "false"' in template
                assert 'RequestExecutionLevel user' in template and '"/UPDATE"' in template and '"/R"' in template
                binary = temp / f"omnilist-{version}.exe"
                shutil.copy2(target / "release/omnilist-desktop.exe", binary)
                scratch_installer(version, binary)
                outputs.append(version)
                print(f"Signed Tauri NSIS and scratch-only installer for {version}", flush=True)
            failure = temp / "fixture_failure.rs"
            failure.write_text('#![windows_subsystem = "windows"]\nfn main() { std::process::exit(43); }\n', encoding="utf-8")
            binary = temp / "fixture-failure.exe"
            run(["rustc", str(failure), "-o", str(binary)], env)
            artifacts["invalid-format"] = sign(binary, CANDIDATE, key)
            run([*tauri, "signer", "generate", "--ci", "--write-keys", str(wrong_key)], env)
            other = temp / "wrong-key.exe"
            shutil.copy2(installers[CANDIDATE], other)
            artifacts["wrong-key"] = sign(other, CANDIDATE, wrong_key)
            scratch_installer(BROKEN, binary)
        finally:
            key.unlink(missing_ok=True)
            wrong_key.unlink(missing_ok=True)
            env.pop("TAURI_SIGNING_PRIVATE_KEY", None)
            env.pop("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", None)

        live = app / "omnilist-desktop.exe"
        marker = app / "installer-receipt.txt"
        exit_marker = app / "launch-exit.txt"
        startup_marker = data / "desktop-update-startup.json"
        run([str(installers[PREVIOUS])], env)
        assert marker.read_text() == PREVIOUS
        assert live.read_bytes() == (temp / f"omnilist-{PREVIOUS}.exe").read_bytes()
        game = scratch / "sentinel-game"
        game.mkdir()
        sentinels = {game / "game.dat": b"untouched fixture game", game / "persistent": b"untouched fixture saves"}
        for path, content in sentinels.items():
            path.write_bytes(content)
        registered = subprocess.run([app_cli, "--data", data], input=json.dumps({"op": "register", "path": str(game)}),
                                    capture_output=True, encoding="utf-8", env=env, check=True)
        assert registered.stdout
        with closing(sqlite3.connect(data / "library.sqlite3")) as db:
            db.execute("INSERT INTO media(id,title) VALUES('pilot-media','Fixture record')")
            db.execute("INSERT INTO personal(media_id,rating,status) VALUES('pilot-media',8.0,'completed')")
            db.commit()

        def root_rows():
            with closing(sqlite3.connect((data / "library.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
                return (db.execute("SELECT path FROM root ORDER BY path").fetchall(),
                        db.execute("SELECT media_id,rating,status FROM personal ORDER BY media_id").fetchall())
        roots_before = root_rows()

        state = {"version": None, "artifact": CANDIDATE, "tampered": False, "redirect": False, "unsigned": False, "delay": False}
        download_started, release_download = Event(), Event()
        requests = []
        scope = "companion.catalog companion.tracking"

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def respond_json(self, payload):
                content = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                if self.path == "/api/companion/link/device":
                    self.respond_json({"verification_uri": origin + "/link", "device_code": "x" * 43,
                                       "user_code": "BCDFG-HJKLM", "expires_in": 60, "interval": 1})
                elif self.path == "/api/companion/link/token":
                    self.respond_json({"access_token": "fixture", "refresh_token": "y" * 43,
                                       "token_type": "Bearer", "scope": scope})
                else:
                    self.send_error(404)

            def do_GET(self):
                requests.append(self.path)
                if self.path == "/api/companion/v1/capabilities":
                    self.respond_json({"linkHandoff": True})
                    return
                if self.path == "/api/companion/link/account":
                    self.respond_json({"id": "665000000000000000000001", "username": "Update Fixture",
                                       "client_id": "omnilist-desktop", "scope": scope})
                    return
                if self.path.startswith("/api/companion/v1/sync"):
                    self.send_error(503)
                    return
                version = state["version"]
                body, signature = artifacts[state["artifact"]]
                if self.path == "/latest.json":
                    if version is None:
                        self.send_response(204)
                        self.end_headers()
                        return
                    if state["redirect"]:
                        self.send_response(302)
                        self.send_header("Location", "/unexpected")
                        self.end_headers()
                        return
                    body = json.dumps({"version": version, "platforms": {"windows-x86_64": {
                        "url": origin + "/pilot-setup.exe", "signature": "" if state["unsigned"] else signature
                    }}}).encode()
                elif self.path == "/pilot-setup.exe":
                    if state["delay"]:
                        download_started.set()
                        release_download.wait(15)
                    if state["tampered"]:
                        body = b"tampered" + body
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        def launch(pilot=True):
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
            options = ["--update-pilot", origin + "/latest.json"] if pilot else []
            child = subprocess.Popen([app / "omnilist-desktop.exe", "--data", data, *options],
                                     env=dict(env, OMNILIST_TEST_ORIGIN=origin,
                                              WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --disable-component-update --disable-background-networking"))
            try:
                return child, Browser(port), port
            except Exception:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=15)
                raise

        def text(browser, value):
            browser.wait(f"document.body.innerText.includes({json.dumps(value)})")

        def open_settings(browser):
            browser.wait("[...document.querySelectorAll('button')].some(b=>b.getAttribute('aria-label')==='Settings'||b.textContent.trim()==='Settings')")
            browser.button("Settings")

        def ready(browser):
            text(browser, "Verified and ready.")
            browser.wait("[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Restart and install'&&!b.disabled)")

        def wait_for(file, expected):
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if file.exists() and file.read_text(encoding="ascii") == expected:
                    return
                time.sleep(.1)
            raise AssertionError(f"No expected scratch installer receipt for {file.name}")

        def stop_relaunched():
            # Only a process with this exact temporary executable path is eligible.
            run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                 "Get-Process omnilist-desktop -ErrorAction SilentlyContinue | "
                 "Where-Object { $_.Path -eq $env:OMNILIST_SCRATCH_EXE } | Stop-Process -ErrorAction Stop"],
                dict(env, OMNILIST_SCRATCH_EXE=str(live)))

        def clone_closed(source, destination):
            for attempt in range(20):
                try:
                    shutil.copytree(source, destination, dirs_exist_ok=True)
                    return
                except OSError:
                    if attempt == 19:
                        raise
                    time.sleep(.3)

        def update_error(browser):
            return browser.wait("""(() => {
                const panel = [...document.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent==='Desktop app updates');
                const message = panel?.querySelector('[role=status]')?.textContent;
                return message && !/checking|downloading/.test(message.toLowerCase()) ? message : false;
            })()""")

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            child = browser = None
            try:
                child, browser, _ = launch(pilot=False)
                browser.wait("!!window.__TAURI_INTERNALS__?.invoke")
                assert browser.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status')") == {
                    "currentVersion": PREVIOUS, "enabled": False,
                }
                assert not requests
                browser.socket.close()
                child.terminate()
                child.wait(timeout=15)
                child, browser, port = launch()
                text(browser, "Sign in to OmniList")
                browser.button("Sign in to OmniList")
                open_settings(browser)
                text(browser, f"Current version {PREVIOUS}")
                browser.button("Check for updates")
                text(browser, "No newer app version is available.")
                state.update(version=CANDIDATE, redirect=True)
                browser.button("Check for updates")
                assert "valid release JSON" in update_error(browser)
                assert "/unexpected" not in requests
                state.update(redirect=False, unsigned=True)
                browser.button("Check for updates")
                text(browser, "has no signature")
                state.update(unsigned=False, tampered=True)
                browser.button("Check for updates")
                text(browser, f"App version {CANDIDATE} is available.")
                assert "/pilot-setup.exe" not in requests
                browser.button("Download update")
                assert "signature" in update_error(browser).lower()
                assert child.poll() is None and marker.read_text() == PREVIOUS
                for artifact, reason in [("wrong-key", "key"), ("invalid-format", "NSIS installer")]:
                    state.update(artifact=artifact, tampered=False)
                    browser.button("Check for updates")
                    text(browser, f"App version {CANDIDATE} is available.")
                    browser.button("Download update")
                    error = update_error(browser).lower()
                    assert reason.lower() in error or artifact == "wrong-key" and "signature" in error
                    assert child.poll() is None and marker.read_text() == PREVIOUS and not startup_marker.exists()
                state.update(artifact=PREVIOUS, tampered=False)
                browser.button("Check for updates")
                text(browser, f"App version {CANDIDATE} is available.")
                browser.button("Download update")
                text(browser, f"The update was signed for version {PREVIOUS}")
                assert child.poll() is None and marker.read_text() == PREVIOUS

                state.update(artifact=CANDIDATE, delay=True)
                rejected_token = browser.evaluate("window.__TAURI_INTERNALS__.invoke('check_app_update')")["token"]
                args_js = json.dumps({"token": rejected_token, "approved": True})
                rejected = browser.evaluate(f"window.__TAURI_INTERNALS__.invoke('install_app_update',{args_js}).catch(String)")
                assert "Download and verify" in rejected
                browser.button("Check for updates")
                text(browser, f"App version {CANDIDATE} is available.")
                browser.button("Download update")
                assert download_started.wait(10)
                browser.button("Light")
                assert browser.evaluate("localStorage.getItem('theme')==='light'")
                browser.button("Library")
                assert browser.evaluate("""(async () => {
                    const call = window.__TAURI_INTERNALS__.invoke;
                    const {generation} = await call('library_action',{request:{op:'device_restore'}});
                    const library = await call('library_action',{request:{op:'library'},generation});
                    return Array.isArray(library.entries);
                })()""")
                state["delay"] = False
                release_download.set()
                browser.wait("window.__TAURI_INTERNALS__.invoke('app_update_status').then(r=>r.offer?.downloaded===true)")
                open_settings(browser)
                ready(browser)
                assert marker.read_text() == PREVIOUS and child.poll() is None
                staged = browser.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status').then(r=>r.offer.token)")
                args_js = json.dumps({"token": staged, "approved": False})
                refused = browser.evaluate(f"window.__TAURI_INTERNALS__.invoke('install_app_update',{args_js}).catch(String)")
                assert "Confirm" in refused
                count = requests.count("/pilot-setup.exe")
                browser.button("Restart and install")
                assert child.wait(timeout=30) == 0
                browser.socket.close()
                browser = None
                wait_for(marker, CANDIDATE)
                assert live.read_bytes() == (temp / f"omnilist-{CANDIDATE}.exe").read_bytes()
                assert requests.count("/pilot-setup.exe") == count

                # The installer, independently of the old app, launches the candidate.
                browser = Browser(port)
                open_settings(browser)
                text(browser, f"Current version {CANDIDATE}")
                text(browser, f"Startup verified for version {CANDIDATE}.")
                assert json.loads(startup_marker.read_text(encoding="utf-8")) == {
                    "previousVersion": PREVIOUS, "expectedVersion": CANDIDATE, "state": "verified"}
                assert browser.evaluate("localStorage.getItem('theme')==='light'")
                assert root_rows() == roots_before
                state.update(version=PREVIOUS, artifact=PREVIOUS)
                browser.button("Check for updates")
                text(browser, "No newer app version is available.")
                assert requests.count("/pilot-setup.exe") == count
                browser.socket.close()
                browser = None
                stop_relaunched()
                deadline = time.monotonic() + 20
                while not exit_marker.is_file() and time.monotonic() < deadline:
                    time.sleep(.1)
                assert exit_marker.read_text().startswith(CANDIDATE + ":")
                exit_marker.unlink()

                recovery = temp / "last-good"
                clone_closed(data, recovery / "data")
                clone_closed(profile, recovery / "webview")
                last_good = installers[CANDIDATE]
                known_good_hash = sha256(last_good.read_bytes()).digest()
                child, browser, _ = launch()
                open_settings(browser)
                state.update(version=BROKEN, artifact=BROKEN)
                text(browser, f"Current version {CANDIDATE}")
                browser.button("Check for updates")
                text(browser, f"App version {BROKEN} is available.")
                browser.button("Download update")
                ready(browser)
                browser.button("Restart and install")
                assert child.wait(timeout=30) == 0
                browser.socket.close()
                browser = None
                wait_for(marker, BROKEN)
                wait_for(exit_marker, f"{BROKEN}:43")
                assert json.loads(startup_marker.read_text(encoding="utf-8")) == {
                    "previousVersion": CANDIDATE, "expectedVersion": BROKEN, "state": "pending"}

                # Simulate data damage from a bad migration, in the fixture only.
                with closing(sqlite3.connect(data / "library.sqlite3")) as db:
                    db.execute("UPDATE personal SET rating=1 WHERE media_id='pilot-media'")
                    db.commit()
                assert root_rows() != roots_before
                assert sha256(last_good.read_bytes()).digest() == known_good_hash
                run([str(last_good)], env)
                wait_for(marker, CANDIDATE)
                assert live.read_bytes() == (temp / f"omnilist-{CANDIDATE}.exe").read_bytes()
                for source in (data, profile):
                    source.rename(source.with_name(source.name + "-failed"))
                    clone_closed(recovery / source.name, source)
                child, browser, _ = launch()
                open_settings(browser)
                text(browser, f"Current version {CANDIDATE}")
                assert root_rows() == roots_before
                assert browser.evaluate("localStorage.getItem('theme')==='light'")
                assert all(path.read_bytes() == value for path, value in sentinels.items())
            finally:
                release_download.set()
                if browser:
                    browser.socket.close()
                if child and child.poll() is None:
                    child.terminate()
                    child.wait(timeout=15)
                stop_relaunched()
                server.shutdown()
                worker.join()

        receipt = {"signedStockWindowsBuilds": outputs, "stockInstallerCurrentUserAndDowngradeGateInspected": True,
                   "standardInstallerExecuted": False, "scratchFreshInstallAndInstallOver": True,
                   "disabledWithoutOptIn": True, "missingSignatureRejected": True, "tamperedPackageRejected": True,
                   "wrongSigningKeyRejected": True, "signedNonInstallerRejected": True,
                   "relabeledOlderSignatureRejected": True, "feedRedirectRejected": True, "versionDowngradeRejected": True,
                   "downloadAllowedLibraryAndThemeWork": True, "restartRequiredAfterDownload": True,
                   "restartDidNotRedownload": True, "candidateAutomaticallyRelaunchedAndVerified": True,
                   "durableStartupReceiptVerified": True, "brokenCandidateExitCode": 43,
                   "brokenStartupRemainedPending": True, "externalLastGoodInstallerUsed": True,
                   "offlineRecoveryRestoredSQLiteAndWebViewTheme": True, "gameAndSaveSentinelsPreserved": True}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(receipt))


if __name__ == "__main__":
    main()
