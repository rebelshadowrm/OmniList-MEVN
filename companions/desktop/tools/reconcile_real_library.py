"""Produce a private reconciliation report from a read-only SQLite copy."""
import argparse
from collections import Counter
from contextlib import closing
import json
import os
import re
import sqlite3
import stat
import subprocess
import tempfile
from pathlib import Path


def key(value):
    return value.replace("/", "\\").removeprefix("\\\\?\\").rstrip("\\").casefold()


def clean(value):
    return str(value or "—").replace("|", r"\|").replace("\n", " ").replace("\r", "")


def gib(value):
    return f"{value / (1024 ** 3):,.2f} GiB"


def order(value):
    if not value or not re.fullmatch(r"v?[0-9]+(?:\.[0-9]+)+[a-z]?", value):
        return None
    number, *suffix = re.split("([a-z])$", value.removeprefix("v"))
    parts = [int(s) for s in number.split(".")]
    while len(parts) > 2 and parts[-1] == 0:
        parts.pop()
    return tuple(parts), suffix[0] if suffix else ""


def compare(old, new):
    a, b = order(old), order(new)
    return a is not None and b is not None and bool(a[1]) == bool(b[1]) and a < b


def logical_size(path):
    def linked(meta):
        return (stat.S_ISLNK(meta.st_mode) or
                getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)

    def measure(parent):
        with os.scandir(parent) as entries:
            size = 0
            for entry in entries:
                meta = entry.stat(follow_symlinks=False)
                if linked(meta):
                    raise OSError("Linked entry left unmeasured")
                if stat.S_ISDIR(meta.st_mode):
                    size += measure(entry.path)
                elif stat.S_ISREG(meta.st_mode):
                    size += meta.st_size
                else:
                    raise OSError("Special file left unmeasured")
            return size

    try:
        folder = Path(path)
        if any(linked(parent.lstat()) for parent in (folder, *folder.parents)):
            return None
        return measure(path)
    except OSError:
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("cli", "database", "export-dir", "output"):
        parser.add_argument("--" + argument, type=Path, required=True)
    args = parser.parse_args()

    def read(name):
        return json.loads((args.export_dir / name).read_text(encoding="utf-8-sig"))

    with tempfile.TemporaryDirectory(prefix="omnilist-report-") as scratch:
        original = args.database.resolve()
        with closing(sqlite3.connect(original.as_uri() + "?mode=ro", uri=True)) as source:
            with closing(sqlite3.connect(Path(scratch) / original.name)) as copy:
                source.backup(copy)

        def call(op, **fields):
            result = subprocess.run([args.cli.resolve(), "--data", scratch],
                                    input=json.dumps(dict(op=op, **fields)), capture_output=True,
                                    encoding="utf-8", check=True, timeout=900)
            return json.loads(result.stdout)

        scan = call("scan")
        print("Completed disposable rescan", scan["detected"], flush=True)
        report = call("library")
        audit = call("save_inventory")
        print("Inventoried saves", audit["matched"], audit["unmatched"], flush=True)
        organization = call("inspect_import", path=str(args.export_dir / "omnilist-avn-import.latest.json"), rules=[])
        matches = call("match_groups")
        storage = call("storage")

    recorded = {key(row["path"]): row for row in read("game-sizes.latest.json")}
    available = [e for e in report["entries"] if not e["embeddedIn"] and e["available"]]
    paths = {key(e["path"]): e for e in available}
    unknown = [e for e in available if not e["version"]]
    seen, suggestions = set(), []
    skipped = 0

    def suggest(old, new, reason):
        if old and new and old["path"] not in seen and compare(old["version"], new["version"]):
            seen.add(old["path"])
            suggestions.append((old, new, reason))
            return True
        return False

    for row in read("potential-updates.latest.json")["matches"]:
        old = paths.get(key(row.get("storedPath") or ""))
        new = paths.get(key(row.get("incomingPath") or ""))
        if not suggest(old, new, "Existing update report"):
            skipped += 1
    for group in matches:
        copies = [paths.get(key(c["path"])) for c in group["copies"]]
        ordered = sorted((e for e in copies if e and order(e["version"])),
                         key=lambda e: order(e["version"]), reverse=True)
        for old in copies:
            for new in ordered:
                suggest(old, new, group["reason"])
    sizes = {e["path"]: recorded[key(e["path"])]["bytes"] for e in available
             if key(e["path"]) in recorded and not recorded[key(e["path"])].get("errors")}
    candidate_sizes = {old["path"]: logical_size(old["path"]) for old, _, _ in suggestions}
    estimates = sum(size for size in candidate_sizes.values() if size is not None)
    measured = sum(size is not None for size in candidate_sizes.values())
    counts = Counter(Path(e["path"]).parent.name for e in unknown)
    slots = sum(r["slots"] for r in audit["locations"])
    persistent = sum(bool(r["persistent"]) for r in audit["locations"])
    backups = sum(r["snapshotRecorded"] for r in audit["locations"])
    partial = sum(r["partial"] for r in audit["locations"])
    ambiguous = sum(len(r["owners"]) > 1 for r in audit["locations"])
    rating_count = sum(m["rating"] is not None for m in report["media"])
    lines = [
        "# Personal library reconciliation", "",
        "This report used a disposable database copy and read-only game scanning.",
        "", "## Summary", "",
        f"- {len(report['roots'])} roots, {len(report['entries'])} installation records, {len(available)} available independent copies and {len(report['media'])} library entries.",
        f"- {len(unknown)} available copies have unknown versions. The scan reported {len(scan['warnings'])} traversal warnings.",
        f"- {organization['matched']} exact import matches and {organization['unmatched']} unmatched rows. {rating_count} library entries have local ratings. The preview used no grade conversion.",
        f"- Prior error-free size reports cover {len(sizes)} current paths and {gib(sum(sizes.values()))} of logical game files.",
        f"- {len(suggestions)} replacements need identity and save review. The read-only measurements cover {measured} of the older copies and total {gib(estimates)} in logical bytes.",
        "- Approved reclaimable space is zero. Recheck size, ownership and save coverage in Cleanup before approving removal.",
        "", "## Next decisions", "",
        "1. Review unmatched import rows and optionally map original folder grades to ratings in Reconcile.",
        "2. Confirm each identity, then activate the newer local copy. Keep any intentionally parallel release.",
        "3. Review unknown versions and unmatched save locations before selecting older copies.",
        "4. Verify the independent backup destination. Quarantine keeps the files recoverable. Permanent deletion reclaims space after separate approval.",
        "", "## Suggested replacements", "",
        "| Title | Existing | Newer local | Older copy size | Evidence |", "| --- | --- | --- | --- | --- |",
    ]
    for old, new, reason in sorted(suggestions, key=lambda r: (-(candidate_sizes[r[0]["path"]] or 0), r[0]["title"])):
        measured_size = candidate_sizes[old["path"]]
        size = gib(measured_size) if measured_size is not None else "Unmeasured"
        lines.append(f"| {clean(old['title'])} | {clean(old['version'])} | {clean(new['version'])} | {size} | {clean(reason)} |")
    lines += ["", f"{skipped} prior update-report matches lacked two current paths or comparable versions.", "", "### Paths for review", ""]
    marker = chr(96)
    for old, new, _ in suggestions:
        lines += [f"- **{clean(old['title'])}**", f"  - Existing {marker}{old['path']}{marker}", f"  - Newer local {marker}{new['path']}{marker}"]
    lines += ["", "## Save coverage", "",
              f"- {gib(audit['bytes'])} across {audit['matched']} matched and {audit['unmatched']} unmatched namespaces.",
              f"- {slots} ordinary save files. {persistent} locations contain persistent data.",
              f"- {audit['unresolved']} available installations have unresolved saves. {ambiguous} locations have multiple media owners. {partial} locations were partial or unavailable.",
              f"- {backups} locations have a recorded snapshot. Verification of snapshot objects is a separate step.",
              "", "## Drive capacity", "",
              "| Volume | Capacity | Free |", "| --- | --- | --- |"]
    for v in storage["volumes"]:
        capacity = gib(v["capacity"]) if v["capacity"] is not None else "Unknown"
        free = gib(v["free"]) if v["free"] is not None else "Unknown"
        lines.append(f"| {clean(v['label'])} | {capacity} | {free} |")
    lines += ["", "## Unknown versions by parent", "", "| Parent folder | Copies |", "| --- | --- |"]
    lines += [f"| {clean(folder)} | {n} |" for folder, n in counts.most_common()]
    lines += ["", "## Copies with unknown versions", "", "| Game | Path |", "| --- | --- |"]
    lines += [f"| {clean(e['title'])} | {marker}{e['path']}{marker} |"
              for e in sorted(unknown, key=lambda e: e["title"].casefold())]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Report saved. {len(unknown)} unknown versions, {len(suggestions)} possible replacements, {gib(estimates)} estimated.")


if __name__ == "__main__":
    main()
