"""Corroborate a unique VNDB work via its official Windows release title."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import tempfile

from catalog_coverage import compact, digest, exact, write_json
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, bounded_text
from release_badge_audit import frozen_versions
from vndb_engine_audit import current_windows_engine
from vndb_release_audit import read_releases


SAVE_NAMESPACE = re.compile(r"""(?m)^[ \t]*define[ \t]+config\.save_directory[ \t]*=[ \t]*(["'])([^"'\r\n\\]+)\1[ \t]*\r?$""")
BUILD_NAME = re.compile(r"""(?m)^[ \t]*define[ \t]+build\.name[ \t]*=[ \t]*(["'])([^"'\r\n\\]+)\1[ \t]*\r?$""")


def namespace_agrees(namespace, title, options):
    if not namespace or [name for _, name in SAVE_NAMESPACE.findall(options)] != [namespace]:
        return False
    base = re.sub(r"-[0-9]{10}$", "", namespace)
    return compact(base) == compact(title)


def declared_build_agrees(install, title, roots, exclusions):
    folder = Path(install["path"])
    key = lexical(folder) + "\\"
    if (not folder.is_absolute() or ".." in folder.parts or not key.startswith(roots)
        or key in roots or key.startswith(exclusions)):
        return False
    options = bounded_text(folder / "game/options.rpy") or ""
    names = [exact(value) for _, value in BUILD_NAME.findall(options)]
    return names == [title] and namespace_agrees(install["namespace"], title, options)


def release_title_work(candidates, previous, engine):
    if len(previous) != 1:
        return None
    work, = previous
    releases = [row for row in candidates if row["official"] and row["windows"] and not row["patch"]
                and any(kind in {"complete", "partial"} for _, kind in row["works"])]
    if not releases or any(not row["engine"] or len(row["works"]) != 1 or row["works"][0][0] != work
                           for row in releases):
        return None
    matching = sorted(row["release"] for row in releases if row["engine"] == engine)
    return (work, matching) if matching else None


def read_prior(audit, previous):
    work_positions = defaultdict(set)
    for row in previous:
        if row["vndb"]["status"] == "confirmed":
            for work in row["vndb"]["ids"]:
                work_positions[work].add(row["position"])

    files = {
        "archived": audit / "archived-title-verified/vndb-changes.private.json",
        "creator": audit / "creator-homes/review.private.json",
        "release": audit / "vndb-official-releases-verified/release-review.private.json",
        "unity": audit / "unity-publishers-verified/review.private.json",
        "engine": audit / "vndb-engine-collisions/engine-review.private.json",
        "canonicalPilot": audit / "unity-publishers-verified/canonical-pilot.private.json",
    }
    data = {key: json.loads(path.read_bytes()) for key, path in files.items()}
    for row in data["archived"]:
        for work in row["after"]["ids"]:
            work_positions[work].add(row["position"])
    for row in data["creator"]:
        if row["status"] == "confirmed":
            work_positions[row["vndb"]].add(row["position"])
    for row in data["release"]:
        if row["status"] == "confirmed":
            for install in row["installs"]:
                work_positions[install["vndbWork"]].add(row["position"])
    unity = set()
    for row in data["unity"]:
        if row["outcome"] == "confirmed":
            unity.add(row["position"])
            for work in row["publisherCorroboratedWorks"]:
                work_positions[work].add(row["position"])
    for row in data["engine"]:
        if row["status"] == "confirmed":
            work_positions[row["work"]].add(row["position"])
    f95 = {row["position"] for row in data["canonicalPilot"]["targets"]}
    candidates = {row["position"] for row in previous if row["candidates"] or row["vndb"]["ids"]} | unity
    candidates.update(row["position"] for row in data["archived"])
    return work_positions, f95, candidates, files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "evidence-dir", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--prior-release-title-review", type=Path,
                        help="Follow a declaration replay with a separate check of launcher-derived titles")
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in config["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in config["exclusions"])
    previous = json.loads(args.previous.read_bytes())
    work_positions, f95, candidates, inputs = read_prior(args.evidence_dir, previous)
    build_pass = args.prior_release_title_review is not None
    if build_pass:
        inputs["priorReleaseTitles"] = args.prior_release_title_review
        for row in json.loads(args.prior_release_title_review.read_bytes()):
            if row["status"] == "confirmed":
                work_positions[row["work"]].add(row["position"])
    vndb = {pos for positions in work_positions.values() for pos in positions}
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    snapshot = frozen_versions(db)
    binary = args.desktop_cli.resolve(strict=True)
    lookup = defaultdict(set)
    launcher_groups_checked = 0
    for group, old in zip(frozen, previous, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position in vndb:
            continue
        installs = group["installs"]
        if build_pass:
            if not all(i["titleSource"] == "launcher stem" for i in installs):
                continue
            launcher_groups_checked += 1
            if not all(declared_build_agrees(i, group["titleKey"], roots, exclusions) for i in installs):
                continue
        elif not all(i["titleSource"] in DECLARED for i in installs):
            continue
        if installs:
            lookup[group["titleKey"]].add(position)
    matches = read_releases(args.vndb_dump, lookup, exact)
    result = []
    with tempfile.TemporaryDirectory(prefix="omnilist-release-title-") as tmp:
        for position, releases in sorted(matches.items()):
            group, old = frozen[position], previous[position]
            title = group["titleKey"]
            installs = group["installs"]
            row = {"position": position, "installs": len(installs), "status": "catalog_review",
                   "previousWorks": old["vndb"]["ids"], "releaseCandidates": sorted(r["release"] for r in releases)}
            local = {compact(snapshot[i["installation"]][2]["engine"]) for i in installs}
            if local == {"renpy"} and (match := release_title_work(releases, old["vndb"]["ids"], "renpy")):
                work, release_ids = match
                row.update(work=work, compatibleReleases=release_ids)
                if work_positions.get(work):
                    row["status"] = "work_already_used"
                elif not all(current_windows_engine(binary, Path(tmp), install, title, roots, exclusions) == "renpy"
                             for install in installs):
                    row["status"] = "desktop_disagrees"
                elif not build_pass and len(compact(title)) < 8 and not all(
                    namespace_agrees(i["namespace"], title, bounded_text(Path(i["path"]) / "game/options.rpy") or "")
                    for i in installs
                ):
                    row["status"] = "short_title_needs_corroboration"
                else:
                    row["status"] = "confirmed"
            result.append(row)
    repeated = Counter(row["work"] for row in result if row["status"] == "confirmed")
    for row in result:
        if row["status"] == "confirmed" and repeated[row["work"]] > 1:
            row["status"] = "competing_frozen_groups"
    added = {row["position"] for row in result if row["status"] == "confirmed"}

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(previous[pos]["installations"] for pos in positions)}

    report = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in previous)},
        "declaredTitlesChecked": sum(len(positions) for positions in lookup.values()),
        "statuses": dict(Counter(row["status"] for row in result)),
        "candidates": count(candidates), "vndbBefore": count(vndb), "vndbAfter": count(vndb | added),
        "f95": count(f95), "bothAfter": count(f95 & (vndb | added)),
        "anyBefore": count(vndb | f95), "anyAfter": count(vndb | f95 | added),
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "scope": scope, "previous": args.previous, "vndbDump": args.vndb_dump,
            "desktopProfile": db, "desktopCli": binary, **inputs,
        }.items()},
    }
    if build_pass:
        report["launcherDerivedTitleGroupsChecked"] = launcher_groups_checked
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "release-title-review.private.json", result)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
