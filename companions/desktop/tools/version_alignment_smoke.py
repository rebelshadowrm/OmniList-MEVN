"""Drive the version audit and local catalog contract through Desktop's JSON CLI."""
import argparse
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
from threading import Thread
from zipfile import ZipFile


@contextmanager
def resolver(fixture):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == "/api/companion/v1/capabilities":
                self.json({"linkHandoff": True})
                return
            assert self.path == "/api/companion/link/account"
            assert self.headers.get("Authorization") == "Bearer fixture-access-only"
            self.json({"id": "665000000000000000000099", "username": "Fixture",
                       "client_id": "omnilist-desktop", "scope": "companion.catalog companion.tracking"})

        def json(self, value):
            response = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, request, self.headers.get("Authorization"), self.headers.get("Cookie")))
            body = {"accessToken": "fixture-access-only", "refreshToken": "fixture-refresh-only",
                    "user": {"_id": "665000000000000000000099", "userName": "Fixture"}}
            public = fixture["response"]
            if self.path == fixture["path"] and len(request["items"]) == 1:
                public = {"items": [{**fixture["response"]["items"][0], "key": request["items"][0]["key"]}]}
            if self.path == "/api/companion/link/device":
                self.json({"device_code": "d"*43, "user_code": "BCD23-FGH45",
                           "verification_uri": f"http://127.0.0.1:{self.server.server_port}/link",
                           "expires_in": 600, "interval": 1})
            elif self.path == "/api/companion/link/token":
                self.json({"access_token": "fixture-access-only", "refresh_token": "r"*43,
                           "token_type": "Bearer", "scope": "companion.catalog companion.tracking"})
            else:
                self.json(body if self.path == "/api/login" else public)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            worker.join()


def check_desktop(app, base, db, fixture):
    from library_ui_smoke import Browser

    with resolver(fixture) as (origin, requests):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = dict(os.environ, WEBVIEW2_USER_DATA_FOLDER=str(base / "webview"),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port}")
        process = subprocess.Popen([app.resolve(), "--data", db], env=env)
        browser = None
        try:
            browser = Browser(port)
            browser.wait("!!document.querySelector('.game-title')")
            browser.button("Settings")
            browser.wait("!!document.querySelector('form input[type=url]')")
            browser.input("input[type=url]", origin)
            browser.wait("[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Sign in to OmniList'&&!b.disabled)")
            browser.button("Sign in to OmniList")
            browser.wait("document.body.innerText.includes('Connected as Fixture')")
            browser.button("Library")
            browser.wait("!!document.querySelector('.game-title')")
            browser.evaluate("document.querySelector('.game-title').click()")
            browser.wait("[...document.querySelectorAll('summary')].some(x=>x.textContent.trim()==='Resolve local catalog identity')")
            browser.evaluate("[...document.querySelectorAll('summary')].find(x=>x.textContent.trim()==='Resolve local catalog identity').click()")
            browser.button("Resolve identity")
            browser.wait("document.body.innerText.includes('Exact OmniList identity')")
            browser.button("Use for wrapper preview")
            browser.input('input[aria-label="Canonical wrapper title"]', "Fixture Harbor")
            browser.button("Preview wrapper and manifest")
            expected = json.dumps(fixture["portableManifest"])
            browser.wait(f"""(() => {{
              const preview = document.querySelector('pre');
              if (!preview) return false;
              const manifest = JSON.parse(preview.textContent), expected = {expected};
              return Object.keys(manifest).length === Object.keys(expected).length &&
                Object.entries(expected).every(([key, value]) => manifest[key] === value);
            }})()""")
            resolver_call = next(r for r in requests if r[0] == fixture["path"])
            assert resolver_call[2] == "Bearer fixture-access-only" and resolver_call[3] is None
        finally:
            if browser:
                browser.socket.close()
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=15)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--cli", type=Path, required=True)
    ap.add_argument("--output", type=Path, required=True)
    ap.add_argument("--app", type=Path, help="Optional standalone Tauri build with its window hidden")
    ap.add_argument("--rc", type=Path, help="Optional Windows SDK resource compiler")
    ap.add_argument("--link", type=Path, help="Optional MSVC linker for a resource-only PE fixture")
    args = ap.parse_args()
    if bool(args.rc) != bool(args.link):
        ap.error("Supply both --rc and --link")
    fixture = json.loads((Path(__file__).resolve().parents[1] / "fixtures/catalog-resolve-v1.json").read_bytes())
    with tempfile.TemporaryDirectory(prefix="omnilist-version-fixture-") as scratch:
        base = Path(scratch)
        db = base / "db"

        def call(op, success=True, **fields):
            result = subprocess.run([args.cli.resolve(), "--data", db], input=json.dumps(dict(op=op, **fields), default=str),
                                    capture_output=True, encoding="utf-8", timeout=30)
            if (result.returncode == 0) != success:
                raise AssertionError(f"{op}: {result.stderr or result.stdout}")
            return json.loads(result.stdout) if success else result.stderr

        root = base / "library"

        def game(name, options='define config.name = "Fixture Harbor"\n'):
            path = root / name
            (path / "game/saves").mkdir(parents=True)
            (path / "renpy").mkdir()
            (path / "renpy/bootstrap.py").touch()
            (path / "game/options.rpy").write_text(options, encoding="utf-8")
            return path

        explicit = game("current")
        (explicit / "game/gui").mkdir()
        (explicit / "game/gui/about.rpy").write_text(
            'define config.version = "1.5" # release\ninit python:\n    raise Exception("must never execute")\n',
            encoding="utf-8")
        hint = game("Fixture-Harbor-9.0-pc")
        labelled = game("about-only")
        (labelled / "game/gui.rpy").write_text('define gui.about = _("Version: 2.5")', encoding="utf-8")
        history = game("history-only")
        (history / "log.txt").write_text("Game version: 8.1\n", encoding="utf-8")
        with ZipFile(history / "game/saves/example.save", "w") as archive:
            archive.writestr("json", json.dumps({"_version": "7.9"}))
            archive.writestr("log", b"untrusted opaque payload")
        (history / "game/options.rpyc").write_bytes(b"opaque compiled marker")
        rpa = b"RPA-3.0 0000000000000040 00000000\n"
        (history / "game/scripts.rpa").write_bytes(rpa.ljust(64, b" ") + b"opaque index bytes")
        conflicting = game("Fixture-Other-8.0", 'define config.version = "1.0"\ndefine config.version = "2.0"')
        multiline = game("multiline-only", 'define gui.about = """\ndefine config.version = "99.0"\n"""\n')
        cases = [
            (explicit, "1.5", "verified"), (hint, "9.0", "probable"),
            (labelled, "2.5", "probable"), (history, None, "unresolved"),
            (conflicting, None, "unresolved"), (multiline, None, "unresolved"),
        ]
        if args.rc:
            launcher = game("launcher-only")
            resource = base / "fixture.rc"
            compiled = base / "fixture.res"
            resource.write_text(r'''
1 VERSIONINFO
FILEVERSION 3,2,1,0
PRODUCTVERSION 3,2,1,0
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "ProductName", "Fixture Harbor"
      VALUE "ProductVersion", "3.2.1"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1200
  END
END
''', encoding="ascii")
            subprocess.run([args.rc, "/nologo", "/fo", compiled, resource], check=True, capture_output=True)
            subprocess.run([args.link, "/nologo", "/dll", "/noentry", "/nodefaultlib", "/machine:x64",
                            "/out:" + str(launcher / "Fixture.exe"), compiled],
                           check=True, capture_output=True)
            cases.append((launcher, "3.2.1", "probable"))
        for path, expected, confidence in cases:
            detail = call("version_audit", path=path)
            assert detail["installed"] == expected and detail["confidence"] == confidence, detail
            if path == history:
                assert {v["version"] for v in detail["historical"]} == {"8.1"}
                assert detail["archiveHeaders"] == {"index_opaque": 1}
                assert detail["compiledOptions"]

        call("register", path=root)
        call("scan")
        entries = {Path(e["path"]).name: e for e in call("library")["entries"]}
        current = entries[explicit.name]
        incoming = entries[hint.name]
        call("link", installation=incoming["id"], media=current["media"])
        call("set_active", installation=current["id"])
        def media():
            return next(m for m in call("library")["media"] if m["id"] == current["media"])
        assert media()["update"] is None
        review = call("storage_review", current=current["id"], incoming=incoming["id"],
                      verify_duplicate=False, policy={"mode": "all"})
        assert review["classification"] == "incomparable_versions"
        with closing(sqlite3.connect(db / "library.sqlite3")) as state:
            state.execute("INSERT INTO published_release VALUES(?,?,?,?,?)", (current["media"], "F95", "90100", "2.0", 0))
            state.commit()
        assert media()["releaseState"] == "newer" and media()["version"] == "1.5"
        call("set_active", installation=incoming["id"])
        assert media()["releaseState"] == "uncertain" and media()["version"] == "9.0"
        with resolver(fixture) as (origin, requests):
            batch = [
                {"op": "catalog_resolve", "origin": origin, **fixture["request"]},
                {"op": "connect", "origin": origin, "email": "fixture@example.test", "password": "disposable-only"},
                {"op": "catalog_resolve", "origin": origin, **fixture["request"]},
                {"op": "catalog_resolve", "origin": origin, "items": [{"key": "unsafe", "title": "C:/fixture"}]},
                {"op": "catalog_resolve", "origin": "https://example.invalid", **fixture["request"]},
            ]
            response = subprocess.run([args.cli.resolve(), "--data", db, "--stream"],
                                      input="\n".join(map(json.dumps, batch)) + "\n", encoding="utf-8",
                                      capture_output=True, timeout=30, check=True)
            responses = list(map(json.loads, response.stdout.splitlines()))
            assert "error" in responses[0] and "result" in responses[1]
            assert all("error" in rejected for rejected in responses[3:])
            data = responses[2]["result"]
            assert data == fixture["response"]
            assert len(requests) == 2 and requests[0][0] == "/api/login"
            assert requests[1] == (fixture["path"], fixture["request"], "Bearer fixture-access-only", None)

        preview = call("wrapper_preview", canonical_title="Fixture Harbor",
                       omni_list_id=data["items"][0]["omniListId"])
        assert preview["manifest"] == fixture["portableManifest"] and not preview["changesApplied"]
        assert not (root / preview["wrapperName"]).exists()
        with_alias = call("wrapper_preview", canonical_title="Fixture Harbor",
                          omni_list_id=data["items"][0]["omniListId"],
                          provider_aliases=[{"provider":"itch","providerId":"fixture-studio/harbor"}])
        assert set(with_alias["manifest"]) == {"schemaVersion", "omniListId", "providerAliases"}
        # The only materialized wrapper is inside this disposable fixture.
        dest = base / with_alias["wrapperName"]
        dest.mkdir()
        manifest_path = dest / with_alias["manifestFile"]
        manifest_path.write_text(json.dumps(with_alias["manifest"]), encoding="utf-8")
        assert json.loads(manifest_path.read_bytes()) == with_alias["manifest"]
        assert explicit.is_dir() and hint.is_dir()
        if args.app:
            from library_ui_smoke import temporary_profile
            with temporary_profile("omnilist-version-webview-", base) as browser_data:
                check_desktop(args.app, browser_data, db, fixture)

    receipt = {"staticCases": len(cases), "savedAndRuntimeVersionsStayedHistorical": True, "opaqueArchiveHeaderOnly": True,
               "packageHintsBlockedFromUpdateDecisions": True, "resolverItems": len(fixture["request"]["items"]),
               "resolverStates": ["exact","candidates","unmatched"], "remoteAndPathInputRejected": True,
               "disposableBearerOnlyForResolve": True, "wrapperPreviewSideEffects": False, "fixtureManifestRoundTrip": True}
    if args.app:
        receipt["hiddenDesktopUi"] = True
    if args.rc:
        receipt["launcherProductResourceReadWithoutExecution"] = True
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
