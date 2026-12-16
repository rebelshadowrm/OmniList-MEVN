"""Replay authored titles that differ from a documented VNDB title by spacing."""

import argparse
from collections import Counter
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import catalog, digest, exact, index, write_json
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, bounded_text
from unity_publisher_audit import space_key
from vndb_engine_audit import current_windows_engine, windows_engines
from vndb_release_title_audit import namespace_agrees, read_prior


def spaced_work(title, hits):
    if len(hits) != 1:
        return None
    work, = hits
    official = {exact(label) for kind, label in hits[work] if kind == "official_title"}
    return work if official and title not in official else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cohort", "previous", "evidence-dir", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{kind}.private.json" for kind in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in config["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in config["exclusions"])
    previous = json.loads(args.previous.read_bytes())
    known, f95, candidates, receipts = read_prior(args.evidence_dir, previous)
    for pass_name in ("vndb-release-titles", "vndb-build-name"):
        path = receipts[pass_name] = args.evidence_dir / pass_name / "release-title-review.private.json"
        for result in json.loads(path.read_bytes()):
            if result["status"] == "confirmed":
                known[result["work"]].add(result["position"])
    vndb = {pos for positions in known.values() for pos in positions}
    _, labels, _ = catalog(args.vndb_dump)
    title_index = index(labels, space_key)
    occurrences = Counter(space_key(group["titleKey"]) for group in frozen)
    selected = []
    for group, old in zip(frozen, previous, strict=True):
        title = group["titleKey"]
        position = group["position"]
        installs = group["installs"]
        if position != old["position"] or len(installs) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position not in vndb and all(i["titleSource"] in DECLARED for i in installs):
            work = spaced_work(title, title_index.get(space_key(title), {}))
            if work and not known.get(work) and occurrences[space_key(title)] == 1:
                selected.append((group, work))
    engines = windows_engines(args.vndb_dump, {id_ for _, id_ in selected})
    binary = args.desktop_cli.resolve(strict=True)
    rows = []
    with TemporaryDirectory(prefix="omnilist-space-variants-") as temp:
        for group, work in selected:
            title = group["titleKey"]
            verified = engines[work] == {"renpy"} and all(
                current_windows_engine(binary, Path(temp), install, title, roots, exclusions) == "renpy"
                and namespace_agrees(install["namespace"], title,
                                     bounded_text(Path(install["path"]) / "game/options.rpy") or "")
                for install in group["installs"])
            rows.append({"position": group["position"], "work": work, "installs": len(group["installs"]),
                         "status": "confirmed" if verified else "needs_package_or_release_evidence"})
    promoted = {row["position"] for row in rows if row["status"] == "confirmed"}

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(previous[pos]["installations"] for pos in positions)}

    report = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in previous)},
        "statuses": dict(Counter(row["status"] for row in rows)),
        "candidates": count(candidates | promoted), "f95": count(f95),
        "vndbBefore": count(vndb), "vndbAfter": count(vndb | promoted),
        "anyBefore": count(vndb | f95), "anyAfter": count(vndb | f95 | promoted),
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "scope": scope, "previous": args.previous, "vndb": args.vndb_dump, "desktopCli": binary, **receipts,
        }.items()},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", rows)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
