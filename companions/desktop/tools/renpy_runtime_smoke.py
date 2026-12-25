"""Exercise two controlled Windows releases with the official Ren'Py 8.3.7 SDK ZIP."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid
import zipfile

SDK_SHA256 = "7722e17aed8c174307c1e69d087d74ef009bc164a4de4830149794f8da3f7ecf"
GAME = '''
init python:
    def record_line(event, **kwargs):
        if event == "begin":
            store.seen_before = bool(renpy.is_seen())
define guide = Character(None, callback=record_line)
default seen_before = False

label splashscreen:
    guide "The same line in both releases.{nw=0.2}" id omnilist_read_line
    python:
        import json
        import os
        slot_before = renpy.can_load("1-1-LT1")
        if config.version == "1.0":
            renpy.save("1-1-LT1")
        renpy.save_persistent()
        with open(os.path.join(config.basedir, "runtime-receipt.json"), "w") as receipt:
            json.dump({"seen": seen_before, "slot_before": slot_before}, receipt)
    $ renpy.quit()
label start:
    return
'''


def runtime_environment(profile):
    env = {name: value for name, value in os.environ.items() if name.upper() in {
        "PATH", "SYSTEMROOT", "COMSPEC", "SYSTEMDRIVE", "WINDIR", "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)"}}
    for name in ("HOME", "USERPROFILE", "LOCALAPPDATA", "TEMP", "TMP"):
        (profile / name).mkdir()
        env[name] = str(profile / name)
    env.update(APPDATA=str(profile), RENPY_PATH_TO_SAVES=str(profile / "saves"),
               SDL_AUDIODRIVER="dummy", RENPY_DISABLE_JOYSTICK="1",
               RENPY_REPORT_EXCEPTIONS="0", RENPY_SIMPLE_EXCEPTIONS="1")
    return env


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--sdk", type=Path, required=True)
    parser.add_argument("--fresh-recovery", action="store_true")
    args = parser.parse_args()
    cli = args.cli.resolve()
    if os.name != "nt":
        raise SystemExit("This smoke uses the Windows SDK runtime.")
    with args.sdk.open("rb") as archive:
        if hashlib.file_digest(archive, "sha256").hexdigest() != SDK_SHA256:
            raise ValueError("Expected the original 8.3.7 SDK ZIP")
    with tempfile.TemporaryDirectory(prefix="omnilist-runtime-") as temp:
        base = Path(temp).resolve(strict=True)
        assert base.parent == Path(tempfile.gettempdir()).resolve(strict=True)
        profile = base / "profile"
        profile.mkdir()
        env = runtime_environment(profile)
        namespace = "OmniListFixture-" + uuid.uuid4().hex
        first = base / "library" / "First"
        second = base / "download"
        other = base / "other library"
        other.mkdir()
        (first / "game").mkdir(parents=True)
        with zipfile.ZipFile(args.sdk) as sdk:
            for member in sdk.infolist():
                rel = Path(member.filename).relative_to("renpy-8.3.7-sdk")
                if member.is_dir() or not (
                    rel.as_posix() in {"renpy.py", "renpy.exe"}
                    or rel.as_posix().startswith(("renpy/", "lib/python3.9/", "lib/py3-windows-x86_64/"))
                ):
                    continue
                out = first / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                with sdk.open(member) as src, out.open("xb") as dst:
                    shutil.copyfileobj(src, dst)

        def options(path, version):
            (path / "game/options.rpy").write_text(
                f'define config.name = "Runtime fixture"\ndefine config.version = "{version}"\n'
                f'define config.save_directory = "{namespace}"\n', encoding="utf-8")

        def call(op, *, data=None, environment=None, **fields):
            selected = environment or env
            result = subprocess.run([cli, "--data", data or base / "database",
                                     "--renpy-save-root", selected["RENPY_PATH_TO_SAVES"]],
                                    cwd=base, env=selected, text=True,
                                    input=json.dumps(dict(op=op, **fields)), capture_output=True,
                                    check=True, timeout=150)
            return json.loads(result.stdout)

        options(first, "1.0")
        (first / "game/script.rpy").write_text(GAME, encoding="utf-8")
        for root in (first.parent, other):
            call("register", path=str(root))
        call("scan")
        installation = call("library")["entries"][0]["id"]
        if args.fresh_recovery:
            backup_store = base / "portable-store"
            backup_store.mkdir()
            call("save_backup_root", path=str(backup_store))
        call("configure", installation=installation, post_backup=True)
        call("launch", installation=installation, wait=True)
        receipt = json.loads((first / "runtime-receipt.json").read_text())
        assert not receipt["seen"] and not receipt["slot_before"], receipt
        entry = call("library")["entries"][0]
        assert entry["sessions"][0]["state"] == "process tree exited"
        original_sid = entry["snapshots"][0]["id"]
        saved = call("preview", snapshot=original_sid)
        assert any(item["relative"] == "persistent" for item in saved["manifest"]["files"])
        assert any(item["relative"].endswith(".save") for item in saved["manifest"]["files"])

        # Preserve the compiled identifiers of unchanged story statements across releases.
        shutil.copytree(first, second, ignore=shutil.ignore_patterns("saves", "runtime-receipt.json",
                        "log.txt", "cache", "options.rpyc"))
        options(second, "2.0")
        stage = call("stage", installation=installation, root=str(other), source=str(second))
        call("activate", operation=stage["operation"])
        call("launch", installation=installation, wait=True)
        receipt = json.loads((Path(stage["destination"]) / "runtime-receipt.json").read_text())
        assert receipt["seen"] and receipt["slot_before"], receipt
        call("rollback", operation=stage["operation"])
        call("scan")
        entry = call("library")["entries"][0]
        assert entry["id"] == installation and entry["version"] == "1.0"
        if args.fresh_recovery:
            fresh = base / "fresh-appdata"
            fresh.mkdir()
            fresh_env = runtime_environment(fresh)
            fresh_game = base / "fresh-library" / "Same edition"
            shutil.copytree(first, fresh_game,
                            ignore=shutil.ignore_patterns("saves", "runtime-receipt.json", "log.txt"))
            fresh_data = base / "fresh-database"

            def fresh_call(op, **fields):
                return call(op, data=fresh_data, environment=fresh_env, **fields)

            fresh_call("register", path=str(fresh_game.parent))
            fresh_call("scan")
            entry = fresh_call("library")["entries"][0]
            fresh_call("import_snapshot", path=str(backup_store / "snapshots" / original_sid), media=entry["media"])
            recovery = fresh_call("recover_files", snapshot=original_sid, mode="all", preview=False)
            roots = recovery["manifest"]["locations"]
            chosen = next(index for index, root in enumerate(roots) if Path(root).name == namespace)
            (fresh / "saves").mkdir()
            shutil.copytree(Path(recovery["recovery"]) / str(chosen), fresh / "saves" / namespace)
            fresh_call("scan")
            fresh_call("launch", installation=entry["id"], wait=True)
            receipt = json.loads((fresh_game / "runtime-receipt.json").read_text())
            assert receipt["seen"] and receipt["slot_before"], receipt
            print("A fresh Ren'Py profile found the restored slot and retained previously read dialogue.")
        print("Ren'Py 8.3.7 confirmed the previously read line and loadable slot in release 2.0.")
        print("Both controlled sessions exited normally. Rollback restored release 1.0.")


if __name__ == "__main__":
    main()
