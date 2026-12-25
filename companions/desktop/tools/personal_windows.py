"""Regular Desktop on a private Windows desktop and a disposable consent profile."""
from contextlib import contextmanager
import json
import hashlib
import zipfile
import os
from pathlib import Path
import re
import sys
import tempfile
import subprocess
import shutil
import time
from urllib.parse import urlsplit

from device_link_smoke import button, port, review_handoff, wait_text, window
from isolated_desktop_ui import accessible_window
from library_ui_smoke import temporary_profile

STAGE = "input"
ORIGIN = "http://127.0.0.1:5198"


def stage(name):
    global STAGE
    STAGE = name


def environment(root):
    safe = {key: val for key, val in os.environ.items() if key.upper() in
            {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE",
             "PROGRAMFILES", "PROGRAMFILES(X86)", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"}}
    for variable in ("APPDATA", "LOCALAPPDATA", "HOME", "USERPROFILE"):
        folder = root / variable
        folder.mkdir(exist_ok=True)
        safe[variable] = str(folder)
    safe.update(TEMP=str(root), TMP=str(root), NO_PROXY="127.0.0.1,localhost")
    return safe


@contextmanager
def launch(root, *, hosted=False, prepared=False):
    stage("isolated regular app")
    env = environment(root)
    names = ("desktop", "test-saves", "webview") if prepared else ("data", "saves", "webview")
    data, saves, view = (root / name for name in names)
    for path in (data, saves, view):
        path.mkdir(exist_ok=True)
    app = Path(os.environ["OMNILIST_REGULAR_EXE"]).resolve(strict=True)
    assert app.name == ("OmniList-Hosted.exe" if hosted else "OmniList-Local.exe")
    if hosted:
        env.update(HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1", ALL_PROXY="http://127.0.0.1:1")
    args = [app, "--data", data, "--renpy-save-root", saves]
    env.update(WEBVIEW2_USER_DATA_FOLDER=str(view), RENPY_PATH_TO_SAVES=str(saves),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                   "--force-renderer-accessibility "
                   "--disable-background-networking --disable-component-update --disable-sync "
                   "--disable-gpu --disable-quic --proxy-server=http://127.0.0.1:1 "
                   '--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'))
    with accessible_window(args, env, hosted=hosted) as app_ui:
        yield app_ui


@contextmanager
def consent_browser(root):
    stage("fresh consent profile")
    debug = port()
    cmd = [Path(os.environ["VIVALDI_EXE"]).resolve(strict=True), "--headless=new",
           "--disable-extensions", "--disable-gpu", "--disable-sync", "--no-first-run",
           "--disable-default-apps", "--disable-background-networking", "--disable-component-update",
           "--enable-automation", "--disable-quic", "--proxy-server=http://127.0.0.1:1",
           "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
           f"--user-data-dir={root / 'consent'}", f"--remote-debugging-port={debug}",
           "--remote-debugging-address=127.0.0.1", "about:blank"]
    with window(cmd, debug, environment(root), matches=lambda p: p["url"] == "about:blank") as web:
        yield web


def sign_in(ui, root, owner):
    stage("this PC target")
    ui.expect(ORIGIN, "This PC")
    stage("compatibility")
    ui.button("Check Website compatibility")
    ui.expect("Website ready for account and game sync.")
    stage("another browser button")
    ui.button("Use another browser")
    approval = ui.wait(lambda: ui.request("value", "Website approval link").get("value"))
    url = urlsplit(approval)
    assert url.scheme + "://" + url.netloc == ORIGIN and url.path == "/link" and not url.query
    assert re.fullmatch(r"omnilist-code=[A-Z2-9]{5}-[A-Z2-9]{5}", url.fragment)
    with consent_browser(root) as web:
        stage("Website login")
        web.rpc("Page.navigate", url=approval)
        web.wait("!!document.querySelector('input[type=email]')")
        assert web.evaluate("location.origin") == ORIGIN
        web.input("input[type=email]", owner["email"])
        web.input("input[type=password]", owner["password"])
        web.evaluate("document.querySelector('input[type=submit]').click()")
        stage("Website review")
        review_handoff(web)
        stage("Website approval")
        button(web, "Allow connection")
        wait_text(web, "Connection approved.")
        stage("connected owner")
        ui.expect("This PC", "Synced")
    stage("hidden handoff")
    assert "Website approval link" not in ui.text()


def inbox(ui):
    stage("open game inbox")
    ui.button("Game inbox")
    ui.expect("F95 99101", "F95 99102", "2 of 2 unique source IDs")


def paginate(ui):
    stage("one game per page")
    ui.select("Games per page", "1 per page")
    ui.expect("Page 1 of 2", "F95 99101")
    assert "F95 99102" not in ui.text()
    stage("next and previous")
    ui.button("Next")
    ui.expect("Page 2 of 2", "F95 99102")
    assert "F95 99101" not in ui.text()
    ui.button("Previous")
    ui.expect("Page 1 of 2", "F95 99101")
    ui.button("Reset filters")
    ui.expect("F95 99102")


def page(ui, mode="empty"):
    stage("search stored description")
    ui.input("Search Browser discoveries", "synthetic expedition")
    ui.expect("1 of 2 unique source IDs", "F95 99102")
    assert "F95 99101" not in ui.text()
    stage("private game page")
    ui.button("Open saved page")
    stage("private game content " + mode)
    ui.expect("A private description of a synthetic expedition.", "Synthetic Developer",
              "Plan to play", "Open saved post", "adventure")
    links = ["https://f95zone.to/threads/99102/",
             "https://f95zone.to/threads/synthetic-patch.99102/page-3#post-9123456"]
    ui.expect(*links)
    stage("private download " + mode)
    if mode == "record":
        ui.button("Record a download already in progress")
    if mode in ("record", "restored"):
        ui.expect("Attach ZIP", "pending", "0.7", "Cancel download review")
    else:
        ui.expect("Record a download already in progress")
        assert "Cancel download review" not in ui.text()
    ui.button("Back to game inbox")
    ui.button("Reset filters")
    ui.expect("F95 99101")
    return links


def filters(ui):
    stage("open combined filters")
    ui.button("Combine filters")
    ui.expect("Minimum rating")
    for label, value in [("Minimum rating", "5"), ("Maximum rating", "7"),
                         ("Include all tags", "strategy"), ("Exclude any tags", "horror")]:
        stage("set " + label)
        ui.input(label, value)
    stage("choose Has update")
    ui.select("Release", "Has update")
    stage("sort by play")
    ui.select("Sort games", "Least recently played")
    stage("filter readback")
    ui.expect("1 of 2 unique source IDs", "F95 99101", "New release available")
    stage("save filter")
    ui.input("Filter name", "Strategy updates")
    ui.button("Save filters")
    ui.expect("Filter combination saved on this PC.")
    ui.button("Reset filters")
    ui.expect("F95 99102")


def saved_view(ui):
    stage("restore saved filters")
    ui.button("Strategy updates")
    ui.expect("1 of 2 unique source IDs", "F95 99101")
    ui.button("Open saved page")
    ui.expect("0.10")
    assert ui.text().count("0.9") >= 2
    ui.button("Back to game inbox")
    ui.button("Reset filters")


def install_release(ui, profile):
    stage("new storage folder")
    storage = profile / "games"
    storage.mkdir()
    ui.button("Settings")
    ui.expect("Library directories")
    ui.button("Enter a folder path")
    ui.input("Local game folder", str(storage))
    ui.button("Add and scan this folder")
    ui.expect("Storage folder added.")
    assert not list(storage.iterdir())
    inbox(ui)
    stage("resume download review")
    ui.button("Pending downloads · 1")
    ui.button("Resume download review")
    ui.expect("Release download · F95 99102", "Finished ZIP", "0.7")
    mirrors = profile / "mirrors"
    mirrors.mkdir()

    def archive(filename, thread):
        path = mirrors / filename
        with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as writer:
            writer.writestr("SPG/renpy/bootstrap.py", "# isolated fixture")
            writer.writestr("SPG/game/options.rpy",
                            'define config.name = "Synthetic Patch Game"\n'
                            'define config.version = "0.7"\n'
                            'define config.save_directory = "SyntheticPatch"\n'
                            f'# https://f95zone.to/threads/example.{thread}/\n')
            writer.writestr("SPG/SPG.exe", b"inert synthetic launcher; never executed")
        return path

    stage("block wrong thread preflight")
    mismatch = archive("redirect-other.zip", "99104")
    ui.input("Finished ZIP", str(mismatch))
    ui.button("Attach ZIP")
    ui.expect("The package points to a different F95 thread.")
    assert not list(storage.iterdir())
    stage("attach renamed ZIP")
    chosen = archive("download-73.zip", "99102")
    checksum = hashlib.sha256(chosen.read_bytes()).hexdigest()
    ui.input("Finished ZIP", str(chosen))
    ui.button("Attach ZIP")
    ui.expect("Exact thread declared in ZIP", "SPG.exe", "SyntheticPatch", checksum)
    assert not list(storage.iterdir())
    stage("extract for review")
    ui.button("Extract for review")
    ui.expect("I verified this thread, game, version and save locations.")
    assert any(control["name"] == "Install this release" and not control["enabled"]
               for control in ui.items())
    stage("explicit installation")
    ui.toggle("I verified this thread, game, version and save locations.")
    ui.button("Install this release")
    ui.expect("Installed on this PC", "Download history · 1")
    ui.button("Download history · 1")
    ui.expect(checksum, "SPG.exe", "SyntheticPatch", "Installation ")
    [launcher] = storage.rglob("SPG.exe")
    assert launcher.resolve(strict=True).is_relative_to(storage.resolve(strict=True))
    assert launcher.read_bytes() == b"inert synthetic launcher; never executed"
    assert chosen.exists() and mismatch.exists()
    assert hashlib.sha256(chosen.read_bytes()).hexdigest() == checksum


def migrate_closed_backup(ui, profile):
    stage("synthetic closed backup")
    work = profile / "offline-transfer"
    work.mkdir()
    root = work / "early-games"
    package = root / "early-copy"
    (package / "game").mkdir(parents=True)
    (package / "renpy").mkdir()
    (package / "renpy/bootstrap.py").write_text("# synthetic", encoding="utf-8")
    (package / "game/options.rpy").write_text(
        'define config.name = "Synthetic Transfer"\ndefine config.version = "0.9"\n'
        'define config.save_directory = None\n', encoding="utf-8")
    app = Path(os.environ["OMNILIST_DESKTOP_EXE"]).resolve(strict=True)
    data, saves, backup = work / "old-profile", work / "saves", work / "closed"
    saves.mkdir()
    backup.mkdir()
    env = environment(work)
    env.update(RENPY_PATH_TO_SAVES=str(saves))

    def native(op, **kwargs):
        response = subprocess.run([app, "--data", data, "--renpy-save-root", saves],
                                  input=json.dumps({"op": op, **kwargs}), encoding="utf-8",
                                  env=env, capture_output=True, timeout=30, check=True, cwd=work,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
        return json.loads(response.stdout)

    native("register", path=str(root))
    native("scan")
    [item] = native("library")["media"]
    native("rate_local", media=item["id"], rating=5)
    native("progress", media=item["id"], state="in_progress", played_version="0.9", followed=False)
    source = backup / "library.sqlite3"
    shutil.copyfile(data / source.name, source)
    checksum = hashlib.sha256(source.read_bytes()).hexdigest()
    stage("backup preview")
    ui.button("Settings")
    ui.button("Import local history from a Desktop backup")
    ui.input("Closed Desktop backup", str(source))
    ui.button("Preview local history")
    ui.expect("Review local history", "The backup has no recorded account owner.")
    stage("independent owner confirmation")
    who = re.search(r"Owner\s+([0-9a-f]{24})", ui.text())
    assert who
    ui.toggle("I own this backup and want its local history in this account.")
    ui.input("Type the destination account ID", "another owner")
    assert any(control["name"] == "Import reviewed local history" and not control["enabled"]
               for control in ui.items())
    ui.input("Type the destination account ID", who.group(1))
    ui.button("Import reviewed local history")
    stage("read only local import")
    ui.expect("No storage folders were registered.", "Copies remain unavailable")
    assert hashlib.sha256(source.read_bytes()).hexdigest() == checksum
    assert list(backup.iterdir()) == [source]
    assert not (package / "game/saves").exists()


def run(owner):
    assert owner["origin"] == ORIGIN and owner["email"].endswith("@example.test")
    assert owner["expectedInterests"] == ["99101", "99102"]
    with temporary_profile("omnilist-ui-", Path(tempfile.gettempdir())) as scratch:
        first, second = scratch / "first", scratch / "second"
        first.mkdir()
        second.mkdir()
        with launch(first) as ui:
            sign_in(ui, first, owner)
            inbox(ui)
            paginate(ui)
            links = page(ui, "record")
            filters(ui)
        with launch(first) as ui:
            stage("restore regular window")
            ui.expect("Synced")
            inbox(ui)
            saved_view(ui)
            assert page(ui, "restored") == links
            install_release(ui, first)
        with launch(second) as ui:
            sign_in(ui, second, owner)
            inbox(ui)
            paginate(ui)
            assert page(ui) == links
            assert "Strategy updates" not in ui.text()
            migrate_closed_backup(ui, second)
            stage("sign out")
            ui.button("Sign out")
            ui.expect("Sign in to OmniList")
            assert "Synthetic" not in ui.text()
    return {"ok": True, "regularBuild": True, "visibleSignIn": True, "profiles": 2, "restart": True,
            "privateDetails": True, "meaningfulPost": True, "combinedFilters": True, "savedViewRestored": True,
            "noPhantomVersions": True, "signedOut": True, "paginated": True, "pendingDownloadRestored": True,
            "wrongThreadBlockedBeforeExtraction": True, "renamedZipInstalled": True, "acronymLauncher": True,
            "localFingerprintVerified": True, "localSaveNamespace": True, "launches": 0,
            "closedBackupImported": True, "ownerConfirmed": True, "sourceUnchanged": True, "adoptedFolders": 0}


def hosted_welcome():
    # Render the initial screen only. The live availability check is separate.
    with temporary_profile("omnilist-hosted-", Path(tempfile.gettempdir())) as scratch:
        with launch(scratch, hosted=True) as ui:
            stage("hosted welcome")
            ui.expect("Hosted", "https://omnilist-mevn.herokuapp.com", "Check Website compatibility",
                      "Sign in to OmniList", "Use another browser")
            assert ORIGIN not in ui.text()
    return {"ok": True, "hostedStart": True, "distinctOrigin": True, "signInAttempts": 0}


if __name__ == "__main__":
    try:
        result = hosted_welcome() if sys.argv[1:] == ["--hosted-welcome"] else run(json.loads(sys.stdin.read(65536)))
        print(json.dumps(result))
    except Exception as error:
        # UI exceptions may contain a URL, cookies or test account information.
        reason = str(error) if isinstance(error, RuntimeError) and re.fullmatch(
            r"not unique|control missing|inactive|option unavailable|\w+Exception", str(error)) else type(error).__name__
        print(json.dumps({"ok": False, "stage": (STAGE + " " + reason)[:49]}))
        sys.exit(1)
