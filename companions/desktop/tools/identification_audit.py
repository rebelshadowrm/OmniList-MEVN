"""Replay game identification and provider evidence against an isolated Desktop CLI."""

import argparse
from collections import Counter
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile

from engine_discovery_audit import fingerprint, path_key, write


ORIGIN = "https://omnilist-mevn.herokuapp.com/"


def run_cli(cli, scratch, home, op, **fields):
    external = scratch / "external-saves"
    external.mkdir(exist_ok=True)
    env = os.environ.copy()
    env.pop("RENPY_PATH_TO_SAVES", None)
    result = subprocess.run(
        [cli, "--data", home, "--renpy-save-root", external],
        input=json.dumps({"op": op, **fields}), encoding="utf-8", capture_output=True,
        check=True, timeout=60, env=env,
    )
    return json.loads(result.stdout)


def preview_counts(preview):
    counts = {key: preview[key] for key in (
        "installations", "localGroups", "ready", "duplicates", "reusedExact", "accountTracked",
    )}
    counts["reviewReasons"] = dict(Counter(row["reason"] for row in preview["review"]))
    return counts


def fixture_audit(cli, scratch):
    root, home, legacy = (scratch / name for name in ("games", "desktop", "exports"))
    legacy.mkdir()

    def call(op, **fields):
        return run_cli(cli, scratch, home, op, **fields)

    games = {
        "anchor": ("Harbor-1.0-pc", "Harbor", "Harbor"),
        "renamed_copy": ("Wharf-2.0-pc", "Wharf", "Harbor"),
        "conflicting_ids": ("Beacon-1.0-pc", "Beacon", "Beacon"),
        "numeric_legacy_id": ("Wrap/Observatory-1.0-pc", "Observatory", "Observatory"),
        "title_collision_a": ("First/Lookout-1.0-pc", "Lookout", "First-Lookout"),
        "title_collision_b": ("Second/Lookout-1.0-pc", "Lookout", "Second-Lookout"),
    }
    for folder, title, namespace in games.values():
        game = root / folder
        write(game, "renpy/bootstrap.py")
        write(game, title + (".exe" if os.name == "nt" else ".sh"))
        write(game, "game/options.rpy", (
            f'define config.name = "{title}"\ndefine config.save_directory = "{namespace}"\n'
        ).encode())
    write(root / "Utility", "setup.exe")
    before = fingerprint(root)
    call("register", path=str(root))
    call("scan")
    entries = {path_key(row["path"]): row for row in call("library")["entries"]}
    assert set(entries) == {path_key(root / folder) for folder, _, _ in games.values()}
    installs = {key: entries[path_key(root / folder)] for key, (folder, _, _) in games.items()}
    assert len({row["media"] for row in installs.values()}) == len(games)
    assert all(installs[key]["detectedTitle"] == title for key, (_, title, _) in games.items())
    media = {key: row["media"] for key, row in installs.items()}
    labels = {value: key for key, value in media.items()}

    # Seed the saved catalog response shape without contacting an account or provider.
    db_path = home / "library.sqlite3"
    with closing(sqlite3.connect(db_path)) as db, db:
        for key, entity, refs in (
            ("anchor", "000000000000000000000001", [("F95", "4101"), ("VNDB", "v4101")]),
            ("conflicting_ids", "000000000000000000000002", [("F95", "4102")]),
        ):
            metadata = {"id": entity, "mediaType": "GAME", "title": {"userPreferred": games[key][1]},
                        "externalRefs": [{"domain": "GAME", "provider": p, "externalId": i} for p, i in refs]}
            db.execute("INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES(?,?,?,?)",
                       (media[key], ORIGIN, entity, json.dumps(metadata)))
        db.execute("INSERT INTO provider_ref VALUES('GAME','VNDB','v4101',?)", (media["conflicting_ids"],))

    browser = scratch / "browser.json"
    browser.write_text(json.dumps({"format": "omnilist.game-discovery", "version": 1, "records": [{
        "id": "00000000-0000-0000-0000-000000000001", "title": "Harbor", "aliases": [],
        "sources": [{"provider": "F95", "externalId": "4101"}],
    }]}), encoding="utf-8")
    assert call("import_browser", path=str(browser), preview=False)["added"] == 1
    pending = call("localgen_preview")["ready"]
    call("browser_decision", provider="F95", external_id="4101", decision="linked", media=media["renamed_copy"])
    legacy_row = {"path": installs["numeric_legacy_id"]["path"], "title": "Observatory",
                  "lookup": {"provider": "F95", "externalId": 4103}}
    export = legacy / "omnilist-avn-import.fixture.json"
    export.write_text(json.dumps({"format": "omnilist.avn-local-import.v1", "items": [legacy_row]}), encoding="utf-8")

    db_before = db_path.read_bytes()
    preview = call("localgen_preview")
    hints = {labels[row["media"]]: {"confirmed": row["confirmed"], "sources": row["sources"]}
             for row in call("localgen_evidence", legacy_dir=str(legacy))["rows"]}
    groups = [{"reason": group["reason"], "confirmed": group["confirmed"],
               "games": sorted(labels[copy["media"]] for copy in group["copies"])}
              for group in call("match_groups")]
    assert pending == 1 and preview["ready"] == preview["reusedExact"] == preview["duplicates"] == 1
    conflict = next(row for row in preview["review"] if row["media"] == media["conflicting_ids"])
    assert conflict["reason"] == "Conflicting catalog links" and not conflict["canLink"]
    assert groups == [
        {"reason": "Confirmed OmniList game", "confirmed": True, "games": ["anchor", "renamed_copy"]},
        {"reason": "Title or alias needs identity review", "confirmed": False,
         "games": ["title_collision_a", "title_collision_b"]},
    ]
    assert db_path.read_bytes() == db_before and fingerprint(root) == before
    return {"scope": "synthetic", "preview": preview_counts(preview), "readyWithBrowserPending": pending,
            "groups": groups, "reviewHints": hints, "previewDatabaseAndFixtureFilesUnchanged": True}


def snapshot_audit(cli, scratch, source, legacy):
    home = scratch / "snapshot"
    home.mkdir()
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original, \
            closing(sqlite3.connect(home / "library.sqlite3")) as copy:
        original.backup(copy)
    preview = run_cli(cli, scratch, home, "localgen_preview")
    evidence = run_cli(cli, scratch, home, "localgen_evidence", legacy_dir=str(legacy) if legacy else None)
    with closing(sqlite3.connect(home / "library.sqlite3")) as copy:
        durable = dict(copy.execute("SELECT provider,count(*) FROM provider_ref WHERE domain='GAME' "
                                    "AND media_id IS NOT NULL GROUP BY provider ORDER BY provider"))
    return {"scope": "one supplied SQLite snapshot", "preview": preview_counts(preview),
            "durableGameReferencesByProvider": durable, "legacyFilesRead": evidence["files"],
            "reviewRowsWithHints": len(evidence["rows"]),
            "reviewRowsWithConfirmedHint": sum(row["confirmed"] for row in evidence["rows"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--snapshot", type=Path, help="Optional SQLite input, opened read-only and copied")
    parser.add_argument("--legacy-dir", type=Path, help="Optional historical LocalGen exports for the snapshot")
    args = parser.parse_args()
    if args.legacy_dir and not args.snapshot:
        parser.error("--legacy-dir requires --snapshot")
    cli = args.cli.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="omnilist-identification-audit-") as scratch:
        scratch = Path(scratch)
        report = {"fixture": fixture_audit(cli, scratch)}
        if args.snapshot:
            report["snapshot"] = snapshot_audit(cli, scratch, args.snapshot.resolve(strict=True), args.legacy_dir)
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
