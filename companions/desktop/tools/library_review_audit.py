"""Report aggregate reconciliation results from a disposable SQLite backup."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from uuid import UUID

from discovery_receipt import lexical, title


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cli", "desktop-db", "localgen", "browser", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--browser-fixture", action="store_true")
    args = parser.parse_args()
    localgen = json.loads(args.localgen.read_bytes())["items"]

    with tempfile.TemporaryDirectory(prefix="omnilist-library-review-") as scratch:
        home = Path(scratch)
        source = args.desktop_db.resolve(strict=True).as_uri() + "?mode=ro"
        with closing(sqlite3.connect(source, uri=True)) as db, closing(sqlite3.connect(home / "library.sqlite3")) as copy:
            db.backup(copy)
            installs = copy.execute("SELECT path,title,version FROM installation WHERE available=1").fetchall()
            coverage = {name: copy.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
                        for name in ("installation", "root", "save_location", "historical_save", "provider_ref", "companion_change", "personal")}
        index = {lexical(path): (name, version) for path, name, version in installs}
        comparison = Counter()
        for item in localgen:
            exact = index.get(lexical(item.get("path")))
            if not exact:
                comparison["withoutExactPath"] += 1
                continue
            comparison["exactPath"] += 1
            name, version = exact
            comparison["titleAgrees" if title(name) in {title(item.get("title")), title(item.get("parsedTitle"))} else "titleDiffers"] += 1
            saved = item.get("versions", {}).get("owned")
            comparison["versionUnavailable" if not saved or not version else "versionAgrees" if saved == version else "versionDiffers"] += 1

        def call(data, op, **fields):
            p = subprocess.run([args.cli.resolve(strict=True), "--data", data, "--renpy-save-root", data / "RenPy"],
                               input=json.dumps({"op":op, **fields}), encoding="utf-8", capture_output=True, timeout=90)
            if p.returncode:
                raise RuntimeError(f"{op} failed against the disposable database")
            return json.loads(p.stdout)

        browser = {"path":str(args.browser.resolve(strict=True))}
        first = call(home, "import_browser", preview=True, **browser)
        added = call(home, "import_browser", preview=False, **browser)
        replay = call(home, "import_browser", preview=False, **browser)
        assert added["added"] == first["added"] and replay["added"] == 0
        review = call(home, "library_review", localgen=str(args.localgen.resolve(strict=True)), grade_seeds=True)
        rows = review["rows"]
        assert review["representedInstallations"] == review["physicalInstallations"]
        assert sum(review["counts"].values()) == len(rows)

        scaled = home / "synthetic-mixed.json"
        records = [{"id":str(UUID(int=i+1)), "title":f"Fixture {i}", "aliases":[],
                    "sources":[{"provider":"F95","externalId":str(20000+i)} if i < 300 else
                                {"provider":"ITCHIO","externalId":f"fixture-studio/fixture-{i}"}],
                    "discoveredAt":"2026-11-24T19:55:00.000Z"} for i in range(550)]
        scaled.write_text(json.dumps({"format":"omnilist.game-discovery","version":1,
                                     "exportedAt":"2026-11-24T20:00:00.000Z","records":records}), encoding="utf-8")
        corpus = home / "scaled"
        counts = [call(corpus,"import_browser",path=str(scaled),preview=flag) for flag in (True,False,False)]
        assert [c["added"] for c in counts] == [550,550,0] and counts[-1]["existing"] == 550

        receipt = {"scope":coverage,"localgenComparison":dict(comparison),"browserInput":"shared fixture" if args.browser_fixture else "authorized export",
                   "browserPreview":first,"browserReplay":replay,"scaledMixedReplay":{"F95":300,"ITCHIO":250,"duplicateRowsAdded":0},
                   **{k:v for k,v in review.items() if k!="rows"},
                   "previewRows":len(rows),"sourceCounts":dict(Counter(r["source"] for r in rows)),
                   "playEvidence":dict(Counter(r["playEvidence"] for r in rows)),
                   "saveEvidence":dict(Counter(r["saveEvidence"] for r in rows)),
                   "unknownVersionRows":sum(r["unknownInstalledVersion"] for r in rows),
                   "gradeSuggestions":sum(r["ratingSeed"] is not None for r in rows)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt,indent=2)+"\n",encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
