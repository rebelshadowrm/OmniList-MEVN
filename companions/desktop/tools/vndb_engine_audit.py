"""Resolve frozen same-title VNDB candidates with documented Windows release engines."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import tempfile

from catalog_coverage import catalog, compact, copy_value, digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, ordinary
from release_badge_audit import frozen_versions
from vndb_release_audit import release_rows


ENGINE_NAMES = {"renpy": "renpy", "unity": "unity", "rpgmaker": "rpgmaker", "tyranoscript": "tyranoscript"}


def windows_engines(dump, candidates):
    engine_ids, official, linked, windows = {}, {}, defaultdict(set), set()
    tables = {"releases", "engines", "releases_vn", "releases_platforms"}
    for table, fields in release_rows(dump, tables):
        entity = fields[0]
        if table == "engines":
            engine_ids[entity] = ENGINE_NAMES.get(compact(copy_value(fields[1])))
        elif table == "releases" and fields[21] == "t" and fields[18] == "f":
            official[entity] = fields[24]
        elif table == "releases_vn" and fields[1] in candidates and fields[2] in {"complete", "partial"}:
            linked[fields[1]].add(entity)
        elif table == "releases_platforms" and fields[1] == "win":
            windows.add(entity)
    return {work: {engine_ids.get(official[release]) for release in linked[work] & windows if release in official}
            for work in candidates}


def unique_engine_work(profiles, local):
    if not local or any(not engines or None in engines for engines in profiles.values()):
        return None
    compatible = [work for work, engines in profiles.items() if local in engines]
    return compatible[0] if len(compatible) == 1 else None


def current_windows_engine(binary, profile, install, title, roots, exclusions):
    path = Path(install["path"])
    key = lexical(path) + "\\"
    if (not path.is_absolute() or ".." in path.parts or not key.startswith(roots) or key in roots
        or key.startswith(exclusions) or not ordinary(path)):
        return None
    observed = cli(binary, profile, "detect", path=str(path))
    if (not observed or exact(observed["title"]) != title or observed["titleSource"] != install["titleSource"]
        or Path(observed["launcher"] or "").suffix.casefold() != ".exe"):
        return None
    return ENGINE_NAMES.get(compact(observed["engine"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "archived-title-replay", "creator-homes", "official-releases",
                 "unity-publishers", "canonical-pilot", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configured = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configured["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in configured["exclusions"])
    prior = json.loads(args.previous.read_bytes())
    archived = json.loads(args.archived_title_replay.read_bytes())
    unity = {row["position"] for row in json.loads(args.unity_publishers.read_bytes()) if row["outcome"] == "confirmed"}
    vndb = {row["position"] for row in prior if row["vndb"]["status"] == "confirmed"} | unity
    vndb.update(row["position"] for row in archived)
    for source in (args.creator_homes, args.official_releases):
        vndb.update(row["position"] for row in json.loads(source.read_bytes()) if row["status"] == "confirmed")
    f95 = {row["position"] for row in json.loads(args.canonical_pilot.read_bytes())["targets"]}
    candidates = {row["position"] for row in prior if row["candidates"] or row["vndb"]["ids"]} | unity
    candidates.update(row["position"] for row in archived)
    selected = []
    for group, old in zip(frozen, prior, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position not in vndb and len(old["vndb"]["ids"]) > 1:
            selected.append((group, old["vndb"]["ids"]))
    profiles = windows_engines(args.vndb_dump, {work for _, works in selected for work in works})
    _, labels, _ = catalog(args.vndb_dump)
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    snapshot = frozen_versions(db)
    binary = args.desktop_cli.resolve(strict=True)
    reviewed, added = [], set()
    with tempfile.TemporaryDirectory(prefix="omnilist-vndb-engines-") as tmp:
        for group, ids in selected:
            position = group["position"]
            installs = group["installs"]
            local = {ENGINE_NAMES.get(compact(snapshot[i["installation"]][2]["engine"])) for i in installs}
            local_engine = next(iter(local)) if len(local) == 1 else None
            work_engines = {work: profiles[work] for work in ids}
            work = unique_engine_work(work_engines, local_engine)
            verdict = "incomplete_or_competing_engines"
            if work and not all(i["titleSource"] in DECLARED for i in installs):
                verdict = "title_needs_corroboration"
            elif work and all(any(kind == "official_title" and exact(label) == group["titleKey"]
                                  for kind, label in labels.get(entity, ())) for entity in ids):
                # A compatible engine cannot settle which work has the local title when title evidence conflicts.
                if all(current_windows_engine(binary, Path(tmp), install, group["titleKey"], roots, exclusions)
                       == local_engine for install in installs):
                    verdict = "confirmed"
                    added.add(position)
                else:
                    verdict = "current_desktop_disagrees"
            elif work:
                verdict = "title_needs_corroboration"
            reviewed.append({"position": position, "installs": len(installs), "status": verdict,
                             "workEngines": {w: sorted(e or "unrecorded" for e in es) for w, es in work_engines.items()},
                             "work": work if verdict == "confirmed" else None})

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(prior[pos]["installations"] for pos in positions)}

    report = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in prior)},
        "ambiguousTitleGroupsChecked": len(selected), "statuses": dict(Counter(row["status"] for row in reviewed)),
        "candidates": count(candidates), "vndbBefore": count(vndb), "vndbAfter": count(vndb | added),
        "f95": count(f95), "bothAfter": count((vndb | added) & f95),
        "anyBefore": count(vndb | f95), "anyAfter": count(vndb | f95 | added),
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.archived_title_replay,
            args.creator_homes, args.official_releases, args.unity_publishers, args.canonical_pilot, args.vndb_dump, db, binary)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "engine-review.private.json", reviewed)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
