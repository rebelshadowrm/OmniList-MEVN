"""Build and inspect disposable Ren'Py, Unity and Godot packages without launching games."""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import struct
import subprocess
import tempfile
import zlib


def write(root, name, content):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode() if isinstance(content, str) else content)
    return path


def resource_binary(rc, link, scratch, path, product, version, description="Fixture application"):
    source = scratch / "fixture.rc"
    resource = scratch / "fixture.res"
    source.write_text(f'''
1 VERSIONINFO
FILEVERSION 1,0,0,0
PRODUCTVERSION 1,0,0,0
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "ProductName", "{product}"
      VALUE "ProductVersion", "{version}"
      VALUE "FileDescription", "{description}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1200
  END
END
''', encoding="ascii")
    subprocess.run([rc, "/nologo", "/fo", resource, source], check=True, capture_output=True)
    subprocess.run([link, "/nologo", "/dll", "/noentry", "/nodefaultlib", "/machine:x64",
                    "/out:" + str(path), resource], check=True, capture_output=True)


def make_cases(root, scratch, rc, link):
    cases = {}

    def renpy(key, folder, name, version=None, manifest=None, launcher="Fixture.exe"):
        base = root / folder
        write(base, "renpy/bootstrap.py", "raise AssertionError('fixture must never execute')\n")
        write(base, "game/options.rpyc", b"RENPY RPC2" + bytes(24))
        write(base, launcher, b"non-executable placeholder")
        declarations = [f'define config.name = "{name}"']
        if version:
            declarations += [f'define config.version = "{version}"', 'define build.version = "98.2"']
        write(base, "game/options.rpy", "\n".join(declarations) + "\n")
        if manifest:
            write(base, "game/cache/build_info.json", json.dumps({
                "name": name, "version": manifest, "time": 1712345678.50,
                "info": {"version": "99.0", "patcher_version": "52.0", "renpy_version": "8.3.2"}}))
        cases[key] = base
        return base

    renpy("literal", "literal", "Literal Fixture", version="1.4.2")
    release = renpy("release_a", "release-a", "Packaged Fixture", manifest="2.4b")
    (release / "game/options.rpy").unlink()
    renpy("release_b", "release-b", "Packaged Fixture", manifest="Chapter 9 public")
    renamed = renpy("renamed", "arbitrary-package-label", "Renamed Package Fixture", manifest="6.2c")
    (renamed / "game/options.rpy").unlink()
    renpy("conflict", "conflict", "Conflict Fixture", version="1.1", manifest="1.2")
    renpy("equivalent", "equivalent", "Comparable Fixture", version="3.2.0", manifest="3.2")
    archive = renpy("archive_only", "archive-only", "Archive Fixture")
    header = b"RPA-3.0 0000000000000040 42424242\n"
    write(archive, "game/scripts.rpa", header.ljust(64, b" ") + zlib.compress(b"\x80\x02}."))
    write(archive, "log.txt", "Game version: 5.3\n")
    renpy("folder", "Folder-Fixture-3.4-pc", "Folder Fixture")
    renpy("exe_label", "exe-label", "Named Fixture", launcher="Named-Fixture-2.7.EXE")
    renpy("folder_exe_conflict", "Other-Fixture-3.4-pc", "Other Fixture", launcher="Other-Fixture-3.8.exe")
    patcher = renpy("patcher", "patcher", "Patcher Fixture", launcher="Game-Patcher-7.0.exe")
    resource_binary(rc, link, scratch, patcher / "Game-Patcher-7.0.exe", "Patcher Fixture", "7.0", "Game Patcher")
    oversized = renpy("oversized", "oversized", "Oversized Fixture")
    write(oversized, "game/cache/build_info.json", b" " * 65537)

    for key, product, runtime, candidate in [
        ("unity_product", "Unity Product Fixture", "2022.3.32f1", "7.2"),
        ("unity_engine_only", "Unity Engine Fixture", "2022.3.32f1", "2022.3.32"),
    ]:
        game = root / key
        write(game, "Game_Data/app.info", f"Fixture Studio\n{product}\n")
        write(game, "Game_Data/globalgamemanagers", b"opaque fixture")
        resource_binary(rc, link, scratch, game / "UnityPlayer.dll", "Unity", runtime)
        resource_binary(rc, link, scratch, game / "Game.exe", product, candidate)
        cases[key] = game

    for key, product, config, resource in [
        ("godot_project", "Godot Project Fixture", 'config/version="4.9"', None),
        ("godot_engine_only", "Godot Engine Fixture", 'config/features=PackedStringArray("4.3")', "4.3.1.0"),
        ("godot_conflict", "Godot Conflict Fixture", 'config/version="2.5"', "2.8"),
    ]:
        game = root / key
        write(game, "project.godot", f'[application]\nconfig/name="{product}"\n{config}\n')
        write(game, "Game.pck", b"GDPC" + struct.pack("<4I", 2, 4, 3, 1))
        write(game, "Game.exe", b"MZ non-executable fixture header")
        if resource:
            resource_binary(rc, link, scratch, game / "Game.exe", product, resource)
        cases[key] = game
    return cases


EXPECTED = {
    "literal": ("1.4.2", "verified"), "release_a": ("2.4b", "verified"),
    "release_b": ("Chapter 9 public", "verified"), "equivalent": ("3.2.0", "verified"),
    "renamed": ("6.2c", "verified"),
    "folder": ("3.4", "probable"), "exe_label": ("2.7", "probable"),
    "unity_product": ("7.2", "probable"), "godot_project": ("4.9", "probable"),
}


def make_targeted_cases(root):
    for folder, launcher, title, version in [
        ("A Bright Road-Ch5.5-pc/ABR-Ch5.5-pc", "ABR.exe", "", ""),
        ("Orchard-B", "Fixture.exe", "_Orchard Fixture B", "1.2"),
        ("Orchard-A", "Fixture.exe", "-Orchard Fixture A-", "1.2"),
        ("A New Story v1.0.2 Extras+Walkthrough", "ANewStory.exe", "", ""),
        ("Stock", "Fixture.exe", "Stock Fixture", "1.0"),
    ]:
        base = root / folder
        write(base, "renpy/bootstrap.py", b"fixture marker only")
        write(base, "game/opaque.rpa", b"fixture marker only")
        write(base, launcher, b"fixture marker only")
        if title:
            marker = "## The version of the game.\n\n" if folder == "Stock" else ""
            write(base, "game/options.rpy", f'define config.name = "{title}"\n{marker}define config.version = "{version}"\n')


def path_key(path):
    return str(Path(path)).removeprefix("\\\\?\\").casefold()


def evaluate(cli, data, root, cases, candidate):
    def call(op, **fields):
        result = subprocess.run([cli, "--data", data, "--renpy-save-root", data / "empty"],
                                input=json.dumps({"op": op, **fields}, default=str), encoding="utf-8",
                                capture_output=True, check=True, timeout=20)
        return json.loads(result.stdout)

    def entries():
        rows = {path_key(row["path"]): row for row in call("library")["entries"]}
        return {key: rows.get(path_key(path)) for key, path in cases.items()}

    call("register", path=root)
    assert call("scan")["detected"] == len(cases)
    first = entries()
    assert first["release_a"]["id"] != first["release_b"]["id"]
    if candidate:
        for key, row in first.items():
            assert (row["version"], row["details"]["versionConfidence"]) == EXPECTED.get(key, (None, "unresolved")), key
        for key in ("conflict", "folder_exe_conflict", "godot_conflict"):
            assert first[key]["details"]["versionSource"] == "conflicting installed metadata", key
        assert {e["confidence"] for e in first["unity_engine_only"]["details"]["versionEvidence"]} == {"engine"}
        assert {e["confidence"] for e in first["godot_engine_only"]["details"]["versionEvidence"]} == {"engine"}
        with closing(sqlite3.connect(data / "library.sqlite3")) as db, db:
            db.execute("INSERT INTO published_release VALUES(?,?,?,?,?)",
                       (first["archive_only"]["media"], "F95", "92850", "19.9", 0))
        call("configure", installation=first["release_b"]["id"], version="Manual fixture 6.5")
    call("scan")
    second = entries()
    assert all(first[k]["id"] == second[k]["id"] for k in first)
    if candidate:
        assert second["release_b"]["version"] == "Manual fixture 6.5"
        assert second["release_b"]["details"]["versionConfidence"] == "manual"
        assert second["archive_only"]["version"] is None
    return {key: {"version": row["version"], "source": row["details"]["versionSource"],
                  "confidence": row["details"]["versionConfidence"]} for key, row in first.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("cli", "baseline", "rc", "link", "output"):
        parser.add_argument("--" + key, required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="omnilist-installed-version-") as tmp:
        scratch = Path(tmp)
        root = scratch / "library"
        cases = make_cases(root, scratch, args.rc, args.link)
        before = {p: hashlib.sha256(p.read_bytes()).digest() for p in root.rglob("*") if p.is_file()}
        baseline = evaluate(args.baseline.resolve(strict=True), scratch / "baseline", root, cases, False)
        candidate = evaluate(args.cli.resolve(strict=True), scratch / "candidate", root, cases, True)
        assert before == {p: hashlib.sha256(p.read_bytes()).digest() for p in root.rglob("*") if p.is_file()}
    report = {"syntheticInstallations": len(cases), "oldRecognized": sum(bool(r["version"]) for r in baseline.values()),
              "newRecognized": sum(bool(r["version"]) for r in candidate.values()), "baseline": baseline,
              "candidate": candidate, "fileHashesUnchanged": True, "installationsStableAfterRescan": True,
              "manualOverridePreserved": True, "publishedReleaseUnableToSetInstalledVersion": True}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
