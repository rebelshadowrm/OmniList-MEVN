"""Audit the unresolved installed versions from an existing disposable Desktop scan."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time

from discovery_receipt import lexical, title


def query(db, sql):
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        return conn.execute(sql).fetchall()


def abbreviated(path, detected):
    leaf = re.split(r"[- _]+", Path(path).name, maxsplit=1)[0]
    words = re.findall(r"\w+", detected)
    return (bool(re.fullmatch(r"[A-Z][A-Z0-9]{1,8}", leaf)) or
            (len(words) >= 2 and leaf.casefold() == "".join(w[0] for w in words).casefold()))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "legacy-db", "localgen", "cli", "output"):
        ap.add_argument("--" + name, type=Path, required=True)
    args = ap.parse_args()
    roots = [lexical(row[0]) for row in query(args.baseline, "SELECT path FROM root")]
    legacy = {lexical(path): version for path, version in query(args.legacy_db, "SELECT path, version FROM installation")}
    linked = {lexical(row[0]) for row in query(args.legacy_db, """SELECT DISTINCT i.path
        FROM installation i JOIN provider_ref p ON p.media_id=i.media_id
        WHERE p.domain='GAME' AND p.external_id IS NOT NULL""")}
    export = {lexical(item["path"]): item for item in json.loads(
        (args.localgen / "output/omnilist-avn-import.latest.json").read_bytes())["items"] if item.get("path")}
    rows = query(args.baseline, """SELECT i.path,i.title,i.version,o.details
        FROM installation i JOIN observation o ON o.installation=i.id
        WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)
        ORDER BY i.path""")
    unresolved = [row for row in rows if row[2] is None]
    if len(roots) != 9 or len(rows) != 728 or len(unresolved) != 154:
        raise SystemExit(f"Baseline drift: {len(roots)} roots, {len(rows)} installations, {len(unresolved)} unresolved")
    grades = set(json.loads((args.localgen / "config/defaults.json").read_bytes())["scoreMap"])
    groups = defaultdict(Counter)
    reasons = Counter()
    by_location = defaultdict(Counter)
    start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="omnilist-version-pass-") as scratch:
        cli = args.cli.resolve()

        def audit(row):
            path, detected, _, details = row
            if not any(lexical(path).startswith(root + "\\") or lexical(path) == root for root in roots):
                raise RuntimeError("Baseline candidate falls outside configured roots")
            result = subprocess.run([cli, "--data", scratch],
                                    input=json.dumps({"op": "version_audit", "path": path}),
                                    capture_output=True, encoding="utf-8", timeout=90)
            if result.returncode:
                return row, {"confidence": "unresolved", "source": "audit_error"}
            return row, json.loads(result.stdout)

        # Initialize the disposable DB before concurrent read-only requests.
        subprocess.run([cli, "--data", scratch], input='{"op":"diagnostics"}',
                       capture_output=True, text=True, check=True, timeout=20)
        with ThreadPoolExecutor(max_workers=3) as workers:
            for (path, detected, _, details), result in workers.map(audit, unresolved):
                key = lexical(path)
                item = export.get(key, {})
                parts = [part.casefold() for part in Path(path).parts[1:]]
                sorted_by_export = item.get("local", {}).get("sorted")
                if any(p in {"unsorted", "downloads", "potential updates", "vn - unsorted"}
                       for p in parts) or sorted_by_export is False:
                    location = "unsorted_or_downloads"
                elif sorted_by_export is True or any(p in {g.casefold() for g in grades} for p in parts[:-1]):
                    location = "sorted"
                else:
                    location = "unknown"
                groups["location"][location] += 1
                groups["folderForm"]["abbreviated_heuristic" if abbreviated(path, detected) else "not_flagged"] += 1
                groups["catalog"]["legacy_provider_linked" if key in linked else "provider_unlinked"] += 1
                clear = (result.get("titleSource") == "literal config.name" or
                         (item and title(detected) in {title(item.get("title")), title(item.get("parsedTitle"))}))
                groups["titleEvidence"]["explicit_or_corroborated" if clear else "ambiguous_or_uncorroborated"] += 1
                groups["legacy"]["desktop_path_absent" if key not in legacy else
                                 "desktop_had_version" if legacy[key] else "desktop_unresolved"] += 1
                groups["legacyExport"]["no_exact_snapshot" if not item else
                                       "owned_version_recorded" if item.get("versions", {}).get("owned") else
                                       "owned_version_unresolved"] += 1
                confidence = result["confidence"]
                groups["afterConfidence"][confidence] += 1
                by_location[location][confidence] += 1
                groups["afterSource"][result["source"]] += 1
                notes = result.get("historical", [])
                if any(v["source"] == "Ren'Py save JSON" for v in notes):
                    groups["separateHistory"]["saved_json_version"] += 1
                if any(v["source"] == "existing runtime log" for v in notes):
                    groups["separateHistory"]["runtime_log_version"] += 1
                if confidence != "unresolved":
                    for source, previous in [("desktop", legacy.get(key)),
                                             ("localgen", item.get("versions", {}).get("owned"))]:
                        status = "no_version" if not previous else "agrees" if previous == result["installed"] else "differs"
                        groups[f"recoveredAgainst_{source}"][status] += 1
                    continue
                if result["source"] == "audit_error":
                    reason = "read_failed"
                elif result.get("conflictingDeclarations") or result["source"] == "conflicting installed metadata":
                    reason = "conflicting_installed_metadata"
                elif result.get("dynamicDeclaration"):
                    reason = "dynamic_config_version"
                elif result.get("compiledOptions") or result.get("archiveHeaders", {}).get("index_opaque"):
                    reason = "compiled_options_or_opaque_archive"
                elif result.get("looseOptions"):
                    reason = "loose_options_without_supported_literal"
                elif notes:
                    reason = "historical_version_only"
                else:
                    reason = "no_usable_static_or_package_version"
                reasons[reason] += 1
                by_location[location][reason] += 1
    before = Counter("unresolved" if not v else "verified" if json.loads(d)["versionSource"] ==
                     "literal config.version" else "probable" for _, _, v, d in rows)
    after = before.copy()
    after.subtract({"unresolved": len(unresolved)})
    after.update(groups["afterConfidence"])
    receipt = {"installations": len(rows), "targeted": len(unresolved), "before": dict(before),
               "afterTargetedPass": dict(after), "secondPassSeconds": round(time.monotonic() - start, 2),
               **{key: dict(value) for key, value in groups.items()},
               "locationBreakdown": {key: dict(value) for key, value in by_location.items()},
               "remainingReasons": dict(reasons)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
