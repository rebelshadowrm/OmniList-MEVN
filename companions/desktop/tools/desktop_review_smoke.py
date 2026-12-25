"""Replay a mixed Browser export against disposable installations and saves."""
import argparse
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

from desktop_fixture_env import cli_environment


def exercise(cli, scratch, browser_fixture):
    env = cli_environment(scratch)
    data = scratch / "profile"
    root = scratch / "games"
    fixture = Path(__file__).resolve().parents[1] / "fixtures/browser-review.mixed.v1.json"

    def call(op, **fields):
        result = subprocess.run(
            [cli, "--data", data, "--renpy-save-root", env["RENPY_PATH_TO_SAVES"]],
            input=json.dumps({"op": op, **fields}), encoding="utf-8", capture_output=True,
            timeout=30, check=True, env=env, cwd=scratch,
        )
        return json.loads(result.stdout)

    peer = None
    if browser_fixture:
        first, second = [call("import_browser", path=str(browser_fixture.resolve(strict=True)), preview=False)
                         for _ in range(2)]
        assert first["records"] == first["added"] == second["existing"] == 4 and second["added"] == 0
        review = call("library_review", grade_seeds=False)
        assert len(review["rows"]) == 4 and review["physicalInstallations"] == 0
        assert review["counts"]["new_to_library"] == 0
        peer = {"records": 4, "addedOnReplay": 0, "reviewRows": 4, "installations": 0}
        data = scratch / "scan-profile"

    for folder, title, version in (
        ("first", "Harbor Light", "0.9"), ("second", "Harbor Light", "0.10"),
        ("sequel", "Harbor Light", "1.0"), ("one", "Voyage Season 1", "1.0"),
        ("two", "Voyage Season 2", "2.0"), ("east", "East", "1.0"), ("west", "West", "1.0"),
    ):
        package = root / folder
        (package / "game/saves").mkdir(parents=True)
        (package / "renpy").mkdir()
        (package / "renpy/bootstrap.py").touch()
        (package / "game/options.rpy").write_text(
            f'define config.name = "{title}"\ndefine config.version = "{version}"\n'
            'define config.save_directory = None\n', encoding="utf-8")
        (package / "game/saves/1-1-LT1.save").write_bytes(folder.encode())

    call("register", path=str(root))
    assert call("scan")["detected"] == 7
    entries = {Path(row["path"]).name: row for row in call("library")["entries"]}
    work = entries["first"]["media"]
    call("link", installation=entries["second"]["id"], media=work)
    call("progress", media=work, state="caught_up", played_version="0.9", followed=False)
    call("review_note", media=work, note="Keep the local note")
    db_path = data / "library.sqlite3"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("INSERT INTO media VALUES('history','Archive')")
        db.execute("INSERT INTO historical_save VALUES(?,?,?,?)",
                   (str(scratch / "historical"), "Archive", "history", '{"recognizedSlots":1}'))
        for folder in ("east", "west"):
            db.execute("INSERT INTO media_details VALUES(?,?,?,?,?)",
                       (entries[folder]["media"], '["Wanderer"]', '[]', '', ''))
        for folder, provider, key in (
            ("first", "F95", "99101"), ("first", "ITCHIO", "fixture-studio/harbor-light"),
            ("sequel", "F95", "99104"), ("one", "F95", "99105"), ("two", "F95", "99106"),
        ):
            db.execute("INSERT INTO provider_ref VALUES('GAME',?,?,?)",
                       (provider, key, entries[folder]["media"]))

    def preserved():
        with closing(sqlite3.connect(db_path)) as db:
            return [db.execute(f"SELECT {fields} FROM {table} ORDER BY 1,2").fetchall()
                    for table, fields in (("installation", "id,media_id,path"), ("save_location", "*"),
                                          ("progress_record", "*"), ("review_note", "*"),
                                          ("historical_save", "*"))]

    before = preserved()
    localgen = scratch / "localgen.json"
    localgen.write_text('{"items":[]}', encoding="utf-8")
    output = scratch / "audit.json"
    subprocess.run([sys.executable, Path(__file__).with_name("library_review_audit.py"),
                    "--cli", cli, "--desktop-db", db_path, "--localgen", localgen,
                    "--browser", fixture, "--browser-fixture", "--output", output],
                   check=True, stdout=subprocess.DEVNULL, timeout=90, env=env, cwd=scratch)
    audit = json.loads(output.read_bytes())
    first = call("import_browser", path=str(fixture), preview=False)
    assert first["added"] == first["uniqueSources"] == 6
    inbox = {row["externalId"]: row for row in call("browser_inbox")}
    assert inbox["99101"]["exactMedia"] == inbox["fixture-studio/harbor-light"]["exactMedia"] == work
    assert inbox["99104"]["exactMedia"] != work
    assert inbox["99105"]["exactMedia"] != inbox["99106"]["exactMedia"]
    assert len(inbox["99107"]["candidates"]) == 2 and not inbox["99107"]["exactMedia"]
    call("browser_decision", provider="F95", external_id="99101", decision="linked", media=work)
    call("browser_decision", provider="F95", external_id="99107", decision="dismissed")
    call("scan")
    replay = call("import_browser", path=str(fixture), preview=False)
    assert replay["added"] == 0 and replay["existing"] == 6
    decisions = {row["externalId"]: row["decision"] for row in call("browser_inbox")}
    assert decisions["99101"] == "linked" and decisions["99107"] == "dismissed"
    assert preserved() == before
    snapshot = call("backup", installation=entries["first"]["id"])["snapshot"]
    restored = call("restore", snapshot=snapshot)
    saved = root / "first/game/saves/1-1-LT1.save"
    recovered, = Path(restored["recovery"]).rglob(saved.name)
    assert sha256(saved.read_bytes()).digest() == sha256(recovered.read_bytes()).digest()
    assert preserved() == before
    library = call("library")
    review = call("library_review", grade_seeds=False)
    assert len(library["media"]) == 7 and len(library["entries"]) == 7
    assert len(review["rows"]) == audit["previewRows"] - 1
    if "unresolved" in review:
        assert review["works"] == review["unboundWorks"] == 7 and review["unlinkedF95"] == 3
        assert review["accountWorks"] == 0 and review["inboxTotal"] == 6 and review["dismissed"] == 1
        assert all(row["unresolvedReason"] and row["nextAction"] for row in review["rows"])
    return {"browserPeer": peer, "withoutF95": review.get("unlinkedF95"),
            "withoutAccountBinding": review.get("unboundWorks"), "works": len(library["media"]), "installedWorks": sum(m["installed"] for m in library["media"]),
            "installations": len(library["entries"]), "saveOnly": 1, "discoveries": len(inbox),
            "addedOnReplay": replay["added"], "beforeDismissal": audit["previewRows"],
            "afterDismissal": len(review["rows"]), "beforeSources": audit["sourceCounts"],
            "beforeReasons": audit.get("unresolved", []), "afterReasons": review.get("unresolved", []),
            "scaledReplay": audit["scaledMixedReplay"], "preservedDecisionsPathsSavesAndHistory": True,
            "restoredHashMatches": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=Path)
    parser.add_argument("--browser-fixture", type=Path, help="Four-record Browser mixed v1 fixture")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="desktop-review-") as directory:
        print(json.dumps(exercise(args.cli.resolve(strict=True), Path(directory), args.browser_fixture), indent=2))
