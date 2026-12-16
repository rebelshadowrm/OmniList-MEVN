"""Compare a fresh Desktop scan with saved LocalGen evidence without exporting private rows."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time


def lexical(path):
    return str(path).replace("/", "\\").removeprefix("\\\\?\\").rstrip("\\").casefold()


def title(text):
    return "".join(c for c in str(text or "").casefold() if c.isalnum())


def version(text):
    if not isinstance(text, str):
        return None
    match = re.fullmatch(r"v?([0-9]+(?:\.[0-9]+)+)([a-z]?)", text.strip())
    if not match:
        return None
    components = [int(i) for i in match[1].split(".")]
    while len(components) > 2 and components[-1] == 0:
        components.pop()
    return tuple(components), match[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cli", "desktop-db", "localgen", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--everything", type=Path)
    args = parser.parse_args()
    receipt = {}
    with closing(sqlite3.connect(args.desktop_db.resolve().as_uri() + "?mode=ro", uri=True)) as saved:
        roots = [r for r, in saved.execute("SELECT path FROM root") if len(Path(r).parts) > 1]
        root_count = saved.execute("SELECT count(*) FROM root").fetchone()[0]
        cached = saved.execute("SELECT count(*) FROM provider_ref").fetchone()[0]
        previous = [Path(p) for p, in saved.execute("SELECT path FROM installation")]
        legacy_nested = sum(p.parts[-3:] == ("Contents", "Resources", "autorun")
                            and p.parents[2].suffix.casefold() == ".app" for p in previous)
        exclusions = [r for r, in saved.execute("SELECT path FROM excluded_path")] if saved.execute(
            "SELECT 1 FROM sqlite_master WHERE name='excluded_path'").fetchone() else []
    config = json.loads((args.localgen / "config/defaults.json").read_bytes())
    items = json.loads((args.localgen / "output/omnilist-avn-import.latest.json").read_bytes())["items"]
    with tempfile.TemporaryDirectory(prefix="omnilist-fresh-") as data:
        def call(op, **fields):
            result = subprocess.run([args.cli.resolve(), "--data", data],
                                    input=json.dumps(dict(op=op, **fields)), capture_output=True,
                                    encoding="utf-8", timeout=1800)
            if result.returncode:
                raise RuntimeError(f"{op} failed in the disposable DB")
            return json.loads(result.stdout)

        for root in roots:
            call("register", path=root)
        for path in exclusions:
            call("set_excluded", path=path, excluded=True)
        start = time.monotonic()
        scan = call("scan")
        receipt["nativeScan"] = {**{k: scan[k] for k in ("detected", "visited", "cancelled")},
                                 "seconds": round(time.monotonic() - start, 2),
                                 "warnings": len(scan["warnings"]), "roots": len(roots),
                                 "skippedDriveRoots": root_count-len(roots)}
        print("Fresh scoped scan complete", receipt["nativeScan"], flush=True)
        records = call("library")
        saves = call("save_inventory")
        groups = call("match_groups")
        rules = [{"folder": key, "rating": score / 10, "category": None, "collection": None}
                 for key, score in config["scoreMap"].items() if 0 <= score <= 100]
        import_preview = call("inspect_import",
                              path=str((args.localgen / "output/omnilist-avn-import.latest.json").resolve()),
                              rules=rules)
    available = [e for e in records["entries"] if e["available"] and not e["embeddedIn"]]
    index = {lexical(e["path"]): e for e in available}
    counts = Counter()
    for item in items:
        p = str(item.get("path") or "")
        if not any(lexical(p).startswith(lexical(root) + "\\") or lexical(p) == lexical(root) for root in roots):
            counts["saved_row_outside_scope"] += 1
            continue
        match = index.get(lexical(p))
        if not match:
            if Path(p).is_dir():
                counts["existing_saved_folder_without_verified_installation"] += 1
                source_engine = title(item.get("technical", {}).get("engine"))
                if source_engine and source_engine != "renpy":
                    counts["saved_engine_unknown" if source_engine == "unknown"
                           else "saved_engine_other_than_renpy"] += 1
            else:
                counts["saved_folder_absent_at_recorded_path"] += 1
            continue
        counts["same_installation_path"] += 1
        if title(match["detectedTitle"]) in {title(item.get("title")), title(item.get("parsedTitle"))}:
            counts["same_path_and_title_evidence"] += 1
        else:
            counts["same_path_title_conflict"] += 1
        old = item.get("versions", {}).get("owned")
        latest = match["version"]
        if old and latest and old == latest:
            counts["exact_version_text"] += 1
        elif (a := version(old)) and (b := version(latest)) and bool(a[1]) == bool(b[1]):
            counts["equivalent_version_text" if a == b else
                   "saved_version_older_than_filesystem" if a < b else
                   "saved_version_newer_than_filesystem"] += 1
        else:
            counts["missing_or_incomparable_version"] += 1
    receipt["savedComparison"] = dict(sorted(counts.items()))
    receipt["filesystemEvidence"] = {
        "verifiedInstallations": len(available),
        "withoutExactSavedPath": len(index) - counts["same_installation_path"],
        "missingLauncher": sum(not e["launcher"] for e in available),
        "multipleInstallationCandidateGroups": dict(Counter(g["reason"] for g in groups)),
        "legacyEmbeddedLayoutRows": legacy_nested,
        "freshEmbeddedEntries": sum(bool(e["embeddedIn"]) for e in records["entries"]),
    }
    receipt["versionEvidence"] = dict(Counter((e["details"].get("versionSource") or "unknown")
                                              for e in available))
    receipt["catalogConfidence"] = {
        "cachedExactProviderReferences": cached,
        "localgenRowsWithProviderId": sum(bool(i.get("lookup", {}).get("externalId")) for i in items),
        "onlineLookup": "disabled",
        "coverage": "No approved ID-keyed metadata source established for live enrichment.",
    }
    receipt["saveEvidence"] = {k: saves[k] for k in ("bytes", "matched", "unmatched", "unresolved")}
    receipt["saveEvidence"]["unmatchedNamespacesAreSaveOnlyEvidence"] = True
    receipt["saveEvidence"]["namespaceDoesNotProveUninstalled"] = True
    receipt["ratingPreview"] = {"matched": import_preview["matched"], "unmatched": import_preview["unmatched"],
                                "proposedWithoutAssignment": sum(r["newRating"] is not None for r in import_preview["rows"])}
    if args.everything:
        version_result = subprocess.run([args.everything.resolve(), "-version"], capture_output=True, timeout=10)
        ipc = subprocess.run([args.everything.resolve(), "-get-everything-version"], capture_output=True, timeout=10)
        receipt["everything"] = {"helper": version_result.stdout.decode().strip(), "ipcExit": ipc.returncode}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
