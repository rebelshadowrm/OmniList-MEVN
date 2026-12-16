"""Verify ambiguous package titles with exact creator credits and release links."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import tempfile

from catalog_coverage import catalog, compact, digest, exact, index, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import EDITION, archive, bounded_text, ordinary
from launcher_scope_audit import public_store_release_links
from package_reference_audit import GUI_ABOUT, PATREON_HOME, URL, declared_creator


def creator_homes(text):
    return {match[1] for url in URL.finditer(text) if (match := PATREON_HOME.fullmatch(url[0]))}


def inspect(group, roots, exclusions):
    observations = []
    for ordinal, install in enumerate(group["installs"]):
        folder = Path(install["path"])
        key = lexical(folder) + "\\"
        if (not folder.is_absolute() or ".." in folder.parts or not key.startswith(roots)
            or key in roots or key.startswith(exclusions) or not ordinary(folder)):
            continue
        for source in ("game/options.rpy", "game/gui.rpy"):
            path = folder / source
            body = bounded_text(path) if path.is_file() else None
            if not body or not (homes := creator_homes(body)):
                continue
            block = GUI_ABOUT.search(body)
            about = creator_homes(block["about"]) if block else set()
            credit = declared_creator(body) if source == "game/options.rpy" else None
            observations.append({"ordinal": ordinal, "source": source, "homes": sorted(homes),
                                 "aboutHomes": sorted(about), "creator": credit})
    return observations


def f95_credit(old, compact_title, creator, threads):
    if len(old["candidates"]) != 1 or old["editionReviewIds"]:
        return None
    entity, = old["candidates"]
    if entity not in old["slugIds"] or not (labels := threads[entity]["labels"]):
        return None
    if all(compact(title) == compact_title and developer and exact(developer) == creator
           and not any(EDITION.search(tag) for tag in tags) for title, developer, tags in labels):
        return entity
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "archived-title-replay", "f95-credit", "browser-export",
                 "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configured = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configured["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in configured["exclusions"])
    before = json.loads(args.previous.read_bytes())
    archived = json.loads(args.archived_title_replay.read_bytes())
    credits = json.loads(args.f95_credit.read_bytes())
    vndb = {row["position"] for row in before if row["vndb"]["status"] == "confirmed"}
    vndb.update(row["position"] for row in archived)
    f95 = {row["position"] for row in before if row["confirmedProviderIds"]}
    f95.update(row["position"] for row in credits)
    initial_union = vndb | f95
    residual = {}
    for group, old in zip(frozen, before, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position not in initial_union:
            residual[position] = inspect(group, roots, exclusions)
    handles = {home for rows in residual.values() for row in rows for home in row["homes"]}
    home_works = public_store_release_links(args.vndb_dump, "patreon", handles)
    stamp, labels, developers = catalog(args.vndb_dump)
    names = index(labels, compact)
    _, threads = archive(args.browser_export)
    results = []
    confirmed = []
    binary = args.desktop_cli.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="omnilist-creator-home-") as temp:
        for position, observations in residual.items():
            if not observations:
                continue
            group = frozen[position]
            key = compact(group["titleKey"])
            rivals = names.get(key, {})
            supported = defaultdict(set)
            for row in observations:
                for handle in row["homes"]:
                    for work in home_works.get(handle, set()) & rivals.keys():
                        if not any(kind == "official_title" for kind, _ in rivals[work]):
                            continue
                        supported[work].add("title_plus_creator_home")
                        creator = row["creator"]
                        if (len(key) >= 8 and len(rivals) == 1 and row["aboutHomes"] == [handle]
                            and creator and compact(creator) == compact(handle)
                            and creator in {exact(name) for name in developers[work]}
                            and group["installs"][row["ordinal"]]["titleSource"] == "launcher stem"):
                            supported[work].add(f"verified_creator_{row['ordinal']}")
            result = {"position": position, "installs": len(group["installs"]), "observations": observations,
                      "candidateWorks": sorted(supported), "status": "review"}
            if len(supported) == 1:
                work, = supported
                all_copies = {f"verified_creator_{n}" for n in range(len(group["installs"]))}
                if all_copies <= supported[work]:
                    actual = [cli(binary, Path(temp), "detect", path=i["path"]) for i in group["installs"]]
                    if all(r and r["titleSource"] == "launcher stem" and exact(r["title"]) == group["titleKey"] for r in actual):
                        exact_creators = {r["creator"] for r in observations if r["creator"]}
                        result.update(status="confirmed", vndb=work, f95=None)
                        if len(exact_creators) == 1:
                            result["f95"] = f95_credit(before[position], key, next(iter(exact_creators)), threads)
                        confirmed.append(result)
            results.append(result)
    vndb.update(row["position"] for row in confirmed)
    f95.update(row["position"] for row in confirmed if row["f95"])
    counts = lambda positions: {"titleGroups": len(positions), "installs": sum(before[p]["installations"] for p in positions)}
    titles_with_homes = {row["position"] for row in results}
    receipt = {
        "cohortTitles": len(frozen), "cohortInstalls": sum(row["installations"] for row in before),
        "reviewedResidualTitles": len(residual), "residualTitlesWithHomes": counts(titles_with_homes),
        "reviewedCandidates": dict(Counter(row["status"] for row in results if row["candidateWorks"])),
        "beforeConfirmedUnion": counts(initial_union), "afterConfirmedUnion": counts(f95 | vndb),
        "f95Confirmed": counts(f95), "vndbConfirmed": counts(vndb), "sameTitleBothProviders": counts(f95 & vndb),
        "vndbDumpTimestamp": stamp,
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.archived_title_replay,
                                                      args.f95_credit, args.browser_export, args.vndb_dump, binary)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", receipt)
    write_json(args.output / "review.private.json", results)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
