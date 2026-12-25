"""Generate a disposable discovery matrix and observe the OmniList CLI without launching games."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from time import perf_counter


def write(folder, name, data=b"fixture only, not executable"):
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def fixtures(root):
    root.mkdir()
    other = root / "Other"
    write(other, "renpy/bootstrap.py")
    (other / "game/saves").mkdir(parents=True)
    cases = {"organizing_parent": other}
    for key, folder, config in [
        ("renpy_literal", "Other/Wrapper/Harbor-1.0-pc", b'define config.name = "Harbor"\ndefine config.version = "1.0"'),
        ("renpy_package", "Other/Harbor-2.0-pc", b'define config.name = "Harbor"'),
        ("renpy_opaque", "Other/AQZ", None),
    ]:
        game = root / folder
        write(game, "renpy/bootstrap.py")
        if config:
            write(game, "game/options.rpy", config + b"\ndefine config.save_directory = None\n")
        else:
            write(game, "game/options.rpyc")
        launcher = "AQZ" if config is None else "Harbor"
        write(game, launcher + (".exe" if os.name == "nt" else ".sh"))
        if key == "renpy_literal":
            write(game, "game/saves/1-1-LT1.save", b"opaque synthetic slot")
        if key == "renpy_package":
            write(game, "game/saves/persistent", b"opaque synthetic persistent")
        cases[key] = game
    unity = root / "Unity-Example"
    for marker in ("UnityPlayer.dll", "Example.exe", "UnityCrashHandler64.exe", "Example_Data/globalgamemanagers"):
        write(unity, marker)
    write(unity, "Example.exe", b"MZ fixture marker only")
    write(unity, "Example_Data/app.info", b"Fixture Studio\nUnity Example\n")
    cases["unity_player"] = unity
    godot = root / "Godot-Example"
    write(godot, "Example.exe", b"MZ fixture marker only")
    write(godot, "Example.pck", b"GDPC\x02\x00\x00\x00\x04\x00\x00\x00\x00\x00\x00\x00")
    write(godot, "project.godot", b'[application]\nconfig/name="Godot Example"\n')
    cases["godot_sidecar"] = godot
    unknown = root / "Unverified"
    write(unknown, "Unverified.exe", b"MZ fixture marker only")
    write(unknown, "Unverified.pck", b"GDPC\0fixture header marker only")
    cases["invalid_godot_header"] = unknown
    for kind in ("unpacked", "asar_shape"):
        game = root / f"Electron-{kind}"
        for marker in ("chrome_100_percent.pak", "icudtl.dat"):
            write(game, marker)
        write(game, "Example.exe" if os.name == "nt" else "Example").chmod(0o755)
        if kind == "unpacked":
            write(game, "resources/app/package.json", b'{"productName":"Example","name":"example","version":"3.0"}')
        else:
            write(game, "resources/app.asar")
        cases[f"electron_{kind}"] = game
    generic = root / "Utility"
    write(generic, "setup.exe")
    cases["generic_executable"] = generic
    return cases


def fingerprint(root):
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in root.rglob("*") if path.is_file()}


def path_key(path):
    resolved = str(Path(path).resolve())
    if os.name == "nt":
        if resolved.startswith("\\\\?\\UNC\\"):
            resolved = "\\\\" + resolved[8:]
        else:
            resolved = resolved.removeprefix("\\\\?\\")
    return os.path.normcase(resolved)


def audit(cli, scratch, root, cases):
    external = scratch / "AppData/Roaming/RenPy"
    external.mkdir(parents=True)
    env = os.environ.copy()
    env.pop("RENPY_PATH_TO_SAVES", None)

    def call(op, **fields):
        command = subprocess.run([cli, "--data", scratch / "desktop", "--renpy-save-root", external],
                                 input=json.dumps({"op": op, **fields}), text=True,
                                 encoding="utf-8", capture_output=True, check=True, timeout=60, env=env)
        return json.loads(command.stdout)

    original = fingerprint(root)
    start = perf_counter()
    preview = call("discover", path=str(root))
    preview_ms = round((perf_counter()-start)*1000)
    assert not call("library")["entries"]
    call("register", path=str(root))
    start = perf_counter()
    scan = call("scan")
    scan_ms = round((perf_counter()-start)*1000)
    library = call("library")
    entries = {path_key(entry["path"]): entry for entry in library["entries"]}
    media = {row["id"]: row for row in library["media"]}
    preview_paths = {path_key(entry["path"]) for entry in preview["entries"]}
    if os.name == "nt":
        manual = scratch / "confirmed-unity-save-folder"
        write(manual, "state.dat", b"unknown opaque format")
        call("add_save", installation=entries[path_key(cases["unity_player"])]["id"], path=str(manual))
    start = perf_counter()
    play = {row["media"]: row for row in call("play_preview",suggest=True)["rows"]}
    play_ms = round((perf_counter()-start)*1000)
    rows = []
    for key, path in cases.items():
        entry = entries.get(path_key(path), {})
        detail = entry.get("details", {})
        account = media.get(entry.get("media"), {})
        evidence = play.get(entry.get("media"), {})
        rows.append({"fixture": key, "discoveryCandidate": path_key(path) in preview_paths,
                     "installationRecorded": bool(entry), "engine": detail.get("engine"),
                     "engineConfidenceReported": detail.get("engineConfidence"),
                     "localTitle": entry.get("detectedTitle"), "titleSource": detail.get("titleSource"),
                     "localVersion": entry.get("version"), "versionSource": detail.get("versionSource"),
                     "versionConfidence": detail.get("versionConfidence"),
                     "catalogIdentityLinked": bool(account.get("catalog")),
                     "artworkCached": bool(account.get("artwork")),
                     "saveEvidence": evidence.get("saveEvidence"), "statusPreview": evidence.get("suggestedStatus")})
    case_results = {row["fixture"]: row for row in rows}
    assert case_results["renpy_literal"]["installationRecorded"]
    assert case_results["renpy_package"]["installationRecorded"]
    assert entries[path_key(cases["renpy_literal"])]["id"] != entries[path_key(cases["renpy_package"])]["id"]
    assert not case_results["organizing_parent"]["installationRecorded"]
    assert not case_results["generic_executable"]["installationRecorded"]
    assert not case_results["invalid_godot_header"]["installationRecorded"]
    assert case_results["renpy_literal"]["statusPreview"] == "playing"
    assert case_results["renpy_package"]["saveEvidence"] == "persistent_only"
    assert case_results["renpy_package"]["statusPreview"] is None
    if os.name == "nt":
        assert case_results["unity_player"]["engine"] == "Unity"
        assert case_results["unity_player"]["saveEvidence"] == "unverified_files"
        assert case_results["unity_player"]["statusPreview"] is None
        assert case_results["godot_sidecar"]["engine"] == "Godot"
        assert case_results["godot_sidecar"]["saveEvidence"] == "none_found"
    assert original == fingerprint(root)
    return {"fixtureCases": len(rows), "storageUnchanged": True, "installations": scan["detected"],
            "previewCandidates": len(preview_paths), "engineLabeled": sum(row["engine"] is not None for row in rows),
            "verifiedInstalledVersions": sum(row["versionConfidence"] == "verified" for row in rows),
            "cliElapsedMs": {"preview":preview_ms,"scan":scan_ms,"playPreview":play_ms},
            "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fixture-root", type=Path, help="Retain a new fixture folder for an isolated UI comparison")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="omnilist-engines-") as tmp:
        scratch = Path(tmp).resolve()
        root = args.fixture_root.resolve() if args.fixture_root else scratch / "library"
        report = audit(args.cli.resolve(strict=True), scratch, root, fixtures(root))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
