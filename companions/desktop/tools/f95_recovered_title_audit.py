"""Check recovered package titles against the pinned local F95 thread archive."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import compact, digest, exact, write_json
from compiled_candidate_review import detect_archived_release
from compiled_options_audit import ARCHIVE_NAMES, archive_declarations, fallback_archive_names, supporting_namespace
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import EDITION, archive, bounded_text, indexes, ordinary
from package_reference_audit import about_creator, declared_creator
from release_badge_audit import release_key
from vetted_detection_replay import under


def exact_ids(title, entries, threads):
    return {entity for entity in entries
            if any(exact(label) == title for label, _, _ in threads[entity]["labels"])}


def compiled_creator(game, values):
    declared = {about_creator(body) for body in values["about"] if body}
    for name in ("options.rpy", "gui.rpy"):
        if source := bounded_text(game / name):
            declared.add(declared_creator(source))
    return declared - {None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "batch", "browser-export", "f95-baseline", "ledger", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--alternate-archives", action="store_true")
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    baseline = args.f95_baseline / "summary.json"
    matches = args.f95_baseline / "matches.private.json"
    frozen, config, batch, ledger, old = (
        json.loads(path.read_bytes()) for path in (queue, scope, args.batch, args.ledger, matches))
    hashes = {key: digest(path) for key, path in {
        "frozenSha256": queue, "packageScopeSha256": scope, "tabExportSha256": args.browser_export}.items()}
    pinned = json.loads(baseline.read_bytes())["inputs"]
    if any(pinned[key] != value for key, value in hashes.items()):
        raise ValueError("F95 archive, scope or cohort differs from the pinned baseline")
    if len(frozen) != len(ledger) or len(frozen) != len(old) or len({r["position"] for r in batch}) != len(batch):
        raise ValueError("Archived receipts do not match the frozen cohort")

    roots, excluded = [[lexical(path) for path in config[key]] for key in ("roots", "exclusions")]
    _, threads = archive(args.browser_export)
    weak, bounded = indexes(threads)
    owners = {row["confirmed"]["F95"] for row in ledger if "F95" in row["confirmed"]}
    names = defaultdict(set)
    for group in frozen:
        names[exact(group["titleKey"])].add(group["position"])
    for target in batch:
        names[exact(target["title"])].add(target["position"])

    results = []
    ready = Counter()
    binary = args.desktop_cli.resolve(strict=True)
    with TemporaryDirectory(prefix="omnilist-recovered-title-f95-") as temp:
        for target in batch:
            position, title = target["position"], exact(target["title"])
            group, prior, archived = frozen[position], ledger[position], old[position]
            if any(row["position"] != position for row in (group, prior, archived)) or len(group["installs"]) != 1:
                raise ValueError("Recovered title queue is out of sync")
            install, = group["installs"]
            candidates = exact_ids(title, bounded.get(compact(title), ()), threads)
            slug_candidates = weak.get(compact(title), set())
            decision = {"position": position, "status": "no_hit", "exactTitleIds": sorted(candidates),
                        "slugIds": sorted(slug_candidates), "priorF95Ids": prior["candidates"]["F95"]}
            results.append(decision)
            if len(candidates) != 1:
                decision["status"] = "collision" if candidates else "slug_only" if slug_candidates else "no_hit"
                continue
            entity, = candidates
            entry = threads[entity]
            if entity not in slug_candidates:
                decision["status"] = "no_slug_boundary"
                continue
            decision["status"] = "awaiting_package_corroboration"
            folder = Path(install["path"])
            key = lexical(folder)
            if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder)
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, path) for path in excluded)):
                decision["status"] = "path_unavailable"
                continue
            game = folder / "game"
            archive_names = fallback_archive_names(game) if args.alternate_archives else ARCHIVE_NAMES
            values = archive_declarations(game, extended=True, compare_source=True, wide_index=True, names=archive_names)
            if (not values or len(values["name"]) != 1 or exact(values["name"][0] or "") != title
                or not supporting_namespace(values, title)):
                decision["status"] = "package_metadata_changed_or_incomplete"
                continue
            profile = Path(temp)
            observed = cli(binary, profile, "detect", path=str(folder))
            if (not observed or observed["engine"] != "Ren'Py"
                or exact(observed["title"]) not in {title, group["titleKey"]}
                or Path(observed["launcher"] or "").suffix.casefold() != ".exe"):
                decision["status"] = "desktop_detection_disagrees"
                continue
            creator = compiled_creator(game, values)
            archive_creators = {exact(credit) for _, credit, _ in entry["labels"] if credit}
            archive_versions = {version for _, _, tags in entry["labels"] for tag in tags
                                if (version := release_key(tag))}
            version = release_key(values["version"][0]) if len(values["version"]) == 1 else None
            matching_creator = bool(creator and creator == archive_creators and len(creator) == 1)
            decision.update(creatorPresent=bool(creator), creatorAgreed=matching_creator, versionPresent=bool(version),
                            versionAgreed=bool(version and version in archive_versions))
            if (prior["editionReviewIds"] or (title != group["titleKey"] and EDITION.search(group["titleKey"]))
                or any(EDITION.search(tag) for label, _, tags in entry["labels"] for tag in tags)):
                decision["status"] = "edition_held"
            elif (entity in owners or set(archived["historicPathIds"]) - {entity} or names[title] != {position}
                  or any(exact(label) != title for label, _, _ in entry["labels"])):
                decision["status"] = "conflicting_title_or_owner"
            elif (matching_creator or (decision["versionAgreed"] and detect_archived_release(
                binary, profile, install, title, version
            ))):
                decision["status"] = "eligible"
                ready[entity] += 1

    for row in results:
        if row["status"] == "eligible":
            entity, = row["exactTitleIds"]
            if ready[entity] == 1:
                row.update(status="corroborated", work=entity)
            else:
                row["status"] = "conflicting_title_or_owner"
    report = {"titleGroups": len(results), "installs": len(results), "archivedThreads": len(threads),
              "status": dict(Counter(row["status"] for row in results)),
              "exactTitleCandidates": sum(bool(row["exactTitleIds"]) for row in results),
              "exactTitlesWithoutEarlierF95Candidate": sum(bool(row["exactTitleIds"]) and not row["priorF95Ids"]
                                                             for row in results),
              "creatorAgreement": sum(row.get("creatorAgreed", False) for row in results),
              "versionAgreement": sum(row.get("versionAgreed", False) for row in results),
              "sha256": {**hashes, "batch": digest(args.batch), "ledger": digest(args.ledger),
                         "priorMatches": digest(matches), "desktop": digest(binary)}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
