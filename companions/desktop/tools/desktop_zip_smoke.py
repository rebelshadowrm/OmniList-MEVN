"""Exercise only freshly generated packages, a fixture executable and isolated storage.

Every CLI operation starts a new process. --second-volume must name an existing
temporary parent on a different drive. No real download or profile is read.
"""
import argparse
from contextlib import ExitStack, contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import warnings
import zipfile


# The controlled binary runs only inside the supplied sandbox. It creates one
# slot and persistent file once, then requires both original contents on update.
FIXTURE = r'''
#![cfg_attr(windows, windows_subsystem = "windows")]
use std::{env, fs, path::PathBuf};
fn main() {
    let sandbox=PathBuf::from(env::var_os("OMNILIST_FIXTURE").unwrap()).canonicalize().unwrap();
    let current=env::current_dir().unwrap().canonicalize().unwrap();
    let allowed=PathBuf::from(env::var_os("OMNILIST_FIXTURE_GAMES").unwrap()).canonicalize().unwrap();
    assert!(current.starts_with(&allowed) && current!=allowed);
    assert!(env::current_exe().unwrap().canonicalize().unwrap().starts_with(&current));
    let root=PathBuf::from(env::var_os("RENPY_PATH_TO_SAVES").unwrap()).canonicalize().unwrap();
    assert_eq!(root,sandbox.join("external"));
    if env::var_os("OMNILIST_HOLD").is_some(){
        fs::write(sandbox.join("running"), b"fixture").unwrap();
        for _ in 0..400 {
            if sandbox.join("stop").exists() {return;}
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        return;
    }
    let name=fs::read_to_string(current.join("game/release.txt")).unwrap();
    let save=root.join("Pilot-99101");
    let first=!save.exists();
    if first {
        assert_eq!(name,"1.0");
        fs::create_dir(&save).unwrap();
        fs::write(save.join("1-LT1.save"),b"fixture-slot-v1").unwrap();
        fs::write(save.join("persistent"),b"fixture-persistent-v1").unwrap();
    }
    assert_eq!(fs::read(save.join("1-LT1.save")).unwrap(),b"fixture-slot-v1");
    assert_eq!(fs::read(save.join("persistent")).unwrap(),b"fixture-persistent-v1");
    assert!(matches!(&*name,"1.0"|"1.1"));
    let mark=if first {"first"} else if name=="1.1" {"update"}
        else if env::var_os("OMNILIST_RESTORED").is_some() {"restored"} else {"rollback"};
    fs::write(sandbox.join(mark),b"verified").unwrap();
}
'''


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def beneath(path, root):
    # Rust canonicalized Windows paths use the verbatim prefix. Compare the
    # resolved local drive paths in the same representation.
    def clean(p):
        resolved = p.resolve(strict=True)
        if os.name == "nt" and str(resolved).startswith("\\\\?\\") and str(resolved)[5:7] == ":\\":
            return Path(str(resolved)[4:])
        return resolved
    resolved, root = clean(path), clean(root)
    assert resolved != root and resolved.is_relative_to(root), "Fixture escaped its temporary root"
    return resolved


@contextmanager
def fixture(parent):
    parent = parent.resolve(strict=True)
    base = Path(tempfile.mkdtemp(prefix="omnilist-zip-", dir=parent)).resolve(strict=True)
    identity = (base.stat().st_dev, base.stat().st_ino)
    assert base.parent == parent
    try:
        yield base
    finally:
        assert base.resolve(strict=True).parent == parent and not base.is_symlink()
        assert (base.stat().st_dev, base.stat().st_ino) == identity
        assert all(not entry.is_symlink() and not getattr(entry, "is_junction", lambda: False)()
                   for entry in base.rglob("*")), "Unexpected link in disposable fixture"
        shutil.rmtree(base)


def rename_inside(path, new, root):
    assert beneath(path, root).parent == new.parent.resolve(strict=True) == root
    assert not new.exists() and new.name in {"library", "offline"}
    path.rename(new)
    assert beneath(new, root) == new


def build_package(archive, version, binary, wrong=False):
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("README.txt", "Disposable release")
        z.writestr("package/renpy/bootstrap.py", "# fixture")
        z.writestr("package/game/release.txt", version)
        z.writestr("package/game/options.rpy", (
            'define config.name = "Synthetic Release' + (" Two" if wrong else "") + '"\n'
            'define config.version = "' + version + '"\n'
            'define config.save_directory = "Pilot-99101"\n'))
        z.write(binary, "package/Pilot.exe" if os.name == "nt" else "package/Pilot.sh")


def malformed(downloads):
    specimens = {
        "traversal": ["../outside.dat"], "drive": ["Q:/outside.dat"],
        "reserved": ["folder/CON.txt"], "alternate-stream": ["game/item:stream"],
        "case-collision": ["game/a", "game/A"], "duplicate": ["game/a", "game/a"],
        "invalid-absolute": ["/game/release"], "backslash": [r"folder\..\outside.dat"],
    }
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        for name, entries in specimens.items():
            bad = downloads / (name + ".zip")
            with zipfile.ZipFile(bad, "x") as z:
                for entry in entries:
                    z.writestr(entry, "invalid")
            yield name, bad
    bad = downloads / "symlink.zip"
    with zipfile.ZipFile(bad, "x") as z:
        link = zipfile.ZipInfo("release/link")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        z.writestr(link, "../outside")
    yield "symlink", bad
    bad = downloads / "truncated.zip"
    bad.write_bytes(b"PK\x03\x04")
    yield "truncated", bad


def exercise(cli, base, second):
    downloads, games, external, data, backups, recovery = [
        base / name for name in ["Downloads", "library", "external", "data", "backups", "recovered"]]
    for path in (downloads, games, external, data, backups, recovery):
        path.mkdir()
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "WINDIR", "SYSTEMROOT", "SYSTEMDRIVE", "PATHEXT", "COMSPEC", "PROGRAMFILES", "PROGRAMFILES(X86)"}}
    for name in ("HOME", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"):
        (base / name).mkdir()
        env[name] = str(base / name)
    env.update(RENPY_PATH_TO_SAVES=str(external), OMNILIST_FIXTURE=str(base),
               OMNILIST_FIXTURE_GAMES=str(games))
    fixture_src = base / "fixture.rs"
    fixture_src.write_text(FIXTURE, encoding="utf-8")
    launcher = base / ("fixture.exe" if os.name == "nt" else "fixture")
    build = subprocess.run(["rustc", "--edition=2021", str(fixture_src), "-o", str(launcher)],
                           cwd=base, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
    assert build.returncode == 0 and launcher.is_file(), "Could not build the isolated test executable"
    starting, update, wrong = [downloads / name for name in ["Pilot-1.zip", "Pilot-2.zip", "Pilot-2-copy.zip"]]
    build_package(starting, "1.0", launcher)
    build_package(update, "1.1", launcher)
    build_package(wrong, "1.1", launcher, wrong=True)
    originals = {archive: digest(archive) for archive in (starting, update, wrong)}
    results = {"processes": 0, "malformedBlocked": 0, "crossDrive": "skipped"}
    command = [cli, "--data", data, "--renpy-save-root", external, "--stream"]

    def call(op, reject=False, **fields):
        results["processes"] += 1
        request = json.dumps(dict(op=op, **fields), default=str) + "\n"
        process = subprocess.run(command, cwd=base, env=env, input=request, timeout=90,
                                 encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert process.returncode == 0, op + " process failed"
        response = json.loads(process.stdout)
        if reject:
            assert response.get("error"), op + " incorrectly accepted an unsafe request"
            return response["error"]
        assert "result" in response, op + " rejected a fixture"
        return response["result"]

    def single():
        copy, = call("library")["entries"]
        assert copy["available"]
        return copy

    call("register", path=games)
    call("save_backup_root", path=backups)
    assert not call("library")["entries"]
    for name, bad in malformed(downloads):
        before = digest(bad)
        call("preview_zip", source=bad, root=games, reject=True)
        assert digest(bad) == before and not any(games.iterdir()), name
        results["malformedBlocked"] += 1
    crc = downloads / "bad-crc.zip"
    with zipfile.ZipFile(crc, "x", compression=zipfile.ZIP_STORED) as z:
        z.writestr("package/game/fixture.bin", b"content-before-crc")
    crc.write_bytes(crc.read_bytes().replace(b"content-before-crc", b"content-after--crc", 1))
    before = digest(crc)
    invalid = call("preview_zip", source=crc, root=games)
    error = call("stage_zip", source=crc, root=games, expected=invalid["reviewDigest"], reject=True)
    assert "crc" in error.lower() or "checksum" in error.lower(), "Expected a corrupt payload"
    assert digest(crc) == before and not any(games.iterdir())
    failed, = call("zip_installations")
    call("abandon_zip", operation=failed["operation"])
    results["malformedBlocked"] += 1
    plan = call("preview_zip", root=games, source=starting)
    assert plan["canStage"] and plan["stagingBytes"] >= launcher.stat().st_size
    staged = call("stage_zip", root=games, source=starting, expected=plan["reviewDigest"])
    op = staged["operation"]
    assert call("scan")["detected"] == 0 and not call("library")["entries"]
    assert call("zip_installations")[0]["operation"] == op
    choose = call("review_zip", operation=op)
    assert choose["title"] == "Synthetic Release" and choose["version"] == "1.0"
    assert not choose["saves"] and not (base / "first").exists()
    call("install_zip", operation=op, approved=False, review=choose["reviewDigest"], reject=True)
    accepted = call("install_zip", operation=op, approved=True, review=choose["reviewDigest"])
    call("install_zip", operation=op, approved=True, review=choose["reviewDigest"], reject=True)
    call("stage_zip", root=games, source=starting, expected=plan["reviewDigest"], reject=True)
    assert call("scan")["detected"] == 1
    original = single()
    install = original["id"]
    assert install == accepted["installation"] and not original["sessions"]
    assert not (base / "first").exists()
    results.update(firstInstall=True, approvedAfterRestart=True, duplicateInstallBlocked=True,
                   previewLaunches=0, unstarted=True)

    def verify_launcher(copy, root=games):
        path = beneath(Path(copy["path"]), root)
        exe = beneath(Path(copy["launcher"]), path)
        assert digest(exe) == digest(launcher)
        return path, exe

    def launch(mark, sandbox=base, root=games, selected=install):
        verify_launcher(single(), root)
        assert not (sandbox / mark).exists()
        outcome = call("launch", installation=selected, wait=True)
        assert (sandbox / mark).read_bytes() == b"verified"
        session = single()["sessions"][0]
        assert session["id"] == outcome["session"]
        if session["state"] == "launcher ended; game exit unknown":
            # This executable is an ordinary program without a Ren'Py runtime.
            # Our process wrote its proof and the native waiting call completed.
            call("acknowledge_exit", session=outcome["session"])
            results["explicitExitAcknowledgements"] = results.get("explicitExitAcknowledgements", 0) + 1
        else:
            assert session["state"] == "process tree exited"
        assert call("scan")["detected"] == 1

    launch("first")
    path, exe = verify_launcher(single())
    saves = external / "Pilot-99101"
    witness = {p.name: digest(p) for p in saves.iterdir()}
    assert len(witness) == 2
    backup = call("backup", installation=install)
    preview = call("recover_files", snapshot=backup["snapshot"], mode="all", preview=True, target=recovery)
    assert preview["verified"] and preview["count"] == 2 and not any(recovery.iterdir())
    recovered = call("recover_files", snapshot=backup["snapshot"], mode="all", preview=False, target=recovery)
    recovered_dir = beneath(Path(recovered["recovery"]), recovery)
    assert {p.name: digest(p) for p in recovered_dir.rglob("*") if p.is_file()} == witness
    results["independentSaveFilesRestored"] = len(witness)
    with subprocess.Popen([exe], cwd=path, env=dict(env, OMNILIST_HOLD="1"),
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as held:
        try:
            wait = time.monotonic() + 10
            while not (base / "running").exists() and time.monotonic() < wait and held.poll() is None:
                time.sleep(0.02)
            assert (base / "running").exists()
            check = call("removal_preview", selections=[{"installation": install, "path": original["path"]}])
            assert "process" in check["rows"][0].get("error", "").lower()
            results["independentRunningProcessBlocked"] = True
        finally:
            (base / "stop").write_bytes(b"stop")
            held.wait(timeout=25)
    bad = call("plan", installation=install, root=games, source=wrong)
    error = call("stage", installation=install, root=games, source=wrong,
                 expected=bad["reviewDigest"], reject=True)
    assert "title or edition" in error and single()["path"] == original["path"]
    results["wrongGameBlocked"] = True
    if second:
        alternate = second / "library"
        alternate.mkdir()
        call("register", path=alternate)
        cross = call("plan", installation=install, root=alternate, source=update)
        assert len(cross["storage"]) >= 2
        offline = second / "offline"
        rename_inside(alternate, offline, second)
        try:
            call("stage", installation=install, root=alternate, source=update, expected=cross["reviewDigest"], reject=True)
            assert single()["path"] == original["path"] and not any(offline.iterdir())
        finally:
            rename_inside(offline, alternate, second)
        far = call("stage", installation=install, root=alternate, source=update, expected=cross["reviewDigest"])
        assert beneath(Path(far["destination"]), alternate).is_dir()
        rename_inside(alternate, offline, second)
        try:
            call("activate", operation=far["operation"], reject=True)
            assert single()["path"] == original["path"]
        finally:
            rename_inside(offline, alternate, second)
        call("abandon", operation=far["operation"])
        assert Path(far["destination"]).is_dir()
        results["crossDrive"] = "actual second volume, missing directory at stage and activation"
    next_plan = call("plan", installation=install, root=games, source=update)
    next_stage = call("stage", installation=install, root=games, source=update, expected=next_plan["reviewDigest"])
    op = next_stage["operation"]
    review = call("review", operation=op)
    assert review["canActivate"] and review["version"] == "1.1" and review["mapping"]
    assert all(mapping["shared"] for mapping in review["mapping"])
    assert single()["path"] == original["path"] and path.is_dir()
    call("activate", operation=op, discard_previous="DISCARD", reviewed_previous=review["previousDigest"], reject=True)
    activated = call("activate", operation=op)
    assert activated["backup"]["snapshot"] and path.is_dir()
    replacement = single()
    assert replacement["id"] == install and replacement["version"] == "1.1" and replacement["path"] != original["path"]
    launch("update")
    assert {p.name: digest(p) for p in saves.iterdir()} == witness
    assert path.is_dir() and Path(replacement["path"]).is_dir()
    call("rollback", operation=op)
    assert single()["path"] == original["path"] and single()["version"] == "1.0"
    launch("rollback")
    current = single()
    assert len(current["sessions"]) == 3 and set(current["versions"]) == {"1.0", "1.1"}
    assert {p.name: digest(p) for p in saves.iterdir()} == witness
    assert all(archive.is_file() and digest(archive) == checksum for archive, checksum in originals.items())
    assert path.is_dir() and Path(replacement["path"]).is_dir()

    # Independent empty profile. Only the original selected ZIP and a verified
    # snapshot folder cross this boundary. Never restore over an existing slot.
    fresh = base / "second-profile"
    fresh.mkdir()
    new_games, new_external, new_data, new_recovery = (
        fresh / name for name in ("library", "external", "data", "recovery"))
    for directory in (new_games, new_external, new_data, new_recovery):
        directory.mkdir()
    for name in ("HOME", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"):
        (fresh / name).mkdir()
        env[name] = str(fresh / name)
    env.update(RENPY_PATH_TO_SAVES=str(new_external), OMNILIST_FIXTURE=str(fresh),
               OMNILIST_FIXTURE_GAMES=str(new_games), OMNILIST_RESTORED="1")
    command = [cli, "--data", new_data, "--renpy-save-root", new_external, "--stream"]
    assert not call("library")["entries"]
    call("register", path=new_games)
    plan = call("preview_zip", root=new_games, source=starting)
    stage = call("stage_zip", root=new_games, source=starting, expected=plan["reviewDigest"])
    checked = call("review_zip", operation=stage["operation"])
    target = call("install_zip", operation=stage["operation"], approved=True, review=checked["reviewDigest"])
    assert target["installation"] != install and not any(new_external.iterdir())
    sid = backup["snapshot"]
    source = beneath(backups / "snapshots" / sid, backups)
    call("import_snapshot", path=source, media=target["media"])
    restored = call("recover_files", snapshot=sid, mode="all", preview=False, target=new_recovery)
    candidate = beneath(Path(restored["recovery"]), new_recovery)
    index, = [i for i, recorded in enumerate(restored["manifest"]["locations"])
              if Path(recorded).name == "Pilot-99101"]
    restored_save = beneath(candidate / str(index), candidate)
    assert {p.name: digest(p) for p in restored_save.iterdir()} == witness
    new_save = new_external / "Pilot-99101"
    assert not new_save.exists()
    shutil.copytree(restored_save, new_save)
    call("scan")
    launch("restored", sandbox=fresh, root=new_games, selected=target["installation"])
    assert {p.name: digest(p) for p in new_save.iterdir()} == witness
    assert len(single()["sessions"]) == 1
    assert all(digest(archive) == checksum for archive, checksum in originals.items())
    return dict(results, launches=4, update=True, saveContinuity=True, rollback=True, retainedCopies=2,
                emptyProfileSaveHashes=len(witness), verifiedLaunchAfterFreshRecovery=True,
                downloadsUnchanged=len(originals), sessions=len(current["sessions"]), versions=len(current["versions"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("--second-volume", type=Path)
    args = parser.parse_args()
    start = time.monotonic()
    cli = args.cli.resolve(strict=True)
    assert cli.is_file() and cli.stem == "omnilist"
    with ExitStack() as stack:
        scratch = stack.enter_context(fixture(Path(tempfile.gettempdir())))
        secondary = None
        if args.second_volume:
            assert args.second_volume.is_absolute() and args.second_volume.is_dir()
            assert args.second_volume.resolve(strict=True).stat().st_dev != scratch.stat().st_dev
            secondary = stack.enter_context(fixture(args.second_volume))
        report = exercise(cli, scratch, secondary)
    report["seconds"] = round(time.monotonic() - start, 2)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Do not echo any file path, title, command payload or native error.
        kind, _, trace = sys.exc_info()
        stack = []
        while trace.tb_next:
            stack.append(trace.tb_lineno)
            trace = trace.tb_next
        print(json.dumps({"passed": False, "type": kind.__name__, "lines": stack + [trace.tb_lineno]}), file=sys.stderr)
        raise SystemExit(1)
