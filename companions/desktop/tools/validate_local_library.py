"""Rescan a disposable copy of a desktop database and emit anonymous counts."""
import argparse
from contextlib import closing
import json
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--database", type=Path, required=True)
    args = parser.parse_args()
    source = args.database.resolve()
    with tempfile.TemporaryDirectory(prefix="omnilist-readonly-") as scratch:
        destination = Path(scratch) / "library.sqlite3"
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as initial:
            with closing(sqlite3.connect(destination)) as copy:
                initial.backup(copy)

        def inventory():
            with closing(sqlite3.connect(destination)) as database:
                ids = set(database.execute("SELECT id FROM installation"))
                state = {table: database.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                         for table in ("root", "preference", "manual_save", "session", "snapshot")}
                return ids, state

        def call(op):
            process = subprocess.run([args.cli.resolve(), "--data", scratch],
                                     input=json.dumps({"op": op}), encoding="utf-8",
                                     capture_output=True, check=True, timeout=900)
            return json.loads(process.stdout)

        ids_before, state = inventory()
        clock = time.perf_counter()
        scan = call("scan")
        seconds = round(time.perf_counter() - clock, 2)
        clock = time.perf_counter()
        library = call("library")
        library_seconds = round(time.perf_counter() - clock, 2)
        ids_after, after = inventory()
        assert ids_before <= ids_after
        # A disconnection can affect availability, while source data and user choices stay intact.
        assert state == after
        print(json.dumps({
            "roots": len(library["roots"]), "recordsBefore": len(ids_before),
            "recordsAfter": len(ids_after), "embeddedRecords": sum(bool(e["embeddedIn"]) for e in library["entries"]),
            "detected": scan["detected"], "media": len(library["media"]),
            "warnings": len(scan["warnings"]), "scanSeconds": seconds, "librarySeconds": library_seconds,
        }, indent=2))


if __name__ == "__main__":
    main()
