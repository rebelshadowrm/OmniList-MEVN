"""Replay locally declared Ren'Py versions against exact archived F95 release labels."""

import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import tempfile

from catalog_coverage import compact, digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, EDITION, archive, bounded_text, ordinary, packaged_publisher
from package_reference_audit import declared_creator


RELEASE = re.compile(r"(?:v(?:ersion)?\.?\s*)?([0-9]{1,4}(?:\.[0-9]{1,4}){1,5})([a-z]?)", re.I)
PACKAGE_SOURCES = {"literal config.version", "RPA options.rpy config.version", "Ren'Py packaged build manifest"}


def release_key(value):
    match = RELEASE.fullmatch(value.strip()) if isinstance(value, str) else None
    if not match:
        return None
    number, suffix = match.groups()
    parts = tuple(map(int, number.split(".")))
    if not suffix and parts[:2] in {(0, 0), (0, 1), (1, 0)} and not any(parts[2:]):
        return None
    return number + suffix.casefold()


def archived_release(group, row, threads):
    if len(row["candidates"]) != 1 or row["editionReviewIds"] or len(compact(group["titleKey"])) < 8:
        return None
    entity, = row["candidates"]
    if entity not in row["literalTitleIds"] or entity not in row["slugIds"]:
        return None
    if row["historicPathIds"] and set(row["historicPathIds"]) != {entity}:
        return None
    labels = threads[entity]["labels"]
    if not labels or any(exact(title) != group["titleKey"] or any(EDITION.search(tag) for tag in tags)
                         for title, _, tags in labels):
        return None
    versions = {key for _, _, tags in labels for tag in tags if (key := release_key(tag))}
    publishers = {exact(name) for _, name, _ in labels if name}
    if versions and len(publishers) == 1:
        return entity, versions, publishers
    return None


def package_version(install, snapshot, versions):
    path, version, metadata = snapshot[install["installation"]]
    source = metadata["versionSource"]
    key = release_key(version)
    if (lexical(path) != lexical(install["path"]) or install["titleSource"] not in DECLARED
        or metadata["titleSource"] != install["titleSource"] or metadata["versionConfidence"] != "verified"
        or source not in PACKAGE_SOURCES or key not in versions):
        return None
    return key, source


def validate_copy(binary, temp, group, install, evidence, roots, exclusions, publishers, *, windows_only=False):
    folder = Path(install["path"])
    key = lexical(folder) + "\\"
    if (not folder.is_absolute() or ".." in folder.parts or not key.startswith(roots) or key in roots
        or key.startswith(exclusions) or not ordinary(folder) or not folder.is_dir()):
        return False
    if publishers is not None:
        known = {exact(publisher) for title, publisher, _ in packaged_publisher(install, [r[:-1] for r in roots])
                 if exact(title) == group["titleKey"]}
        options = bounded_text(folder / "game/options.rpy")
        if options and (creator := declared_creator(options)):
            known.add(creator)
        if known and known != publishers:
            return False
    row = cli(binary, temp, "detect", path=str(folder))
    if (not row or row["engine"] != "Ren'Py" or exact(row["title"]) != group["titleKey"]
        or row["titleSource"] != install["titleSource"] or release_key(row["version"]) != evidence[0]
        or (windows_only and Path(row["launcher"] or "").suffix.casefold() != ".exe")):
        return False
    provenance = cli(binary, temp, "compatibility", path=str(folder))
    return provenance["versionSource"] == evidence[1]


def frozen_versions(db):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as conn:
        return {i: (path, version, json.loads(details)) for i, path, version, details in conn.execute(
            "SELECT i.id, i.path, i.version, o.details FROM installation i JOIN observation o ON o.installation=i.id")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "archived-title-replay", "creator-homes",
                 "canonical-pilot", "browser-export", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configuration = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configuration["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in configuration["exclusions"])
    previous = json.loads(args.previous.read_bytes())
    archive_delta = json.loads(args.archived_title_replay.read_bytes())
    home_rows = json.loads(args.creator_homes.read_bytes())
    pilot = json.loads(args.canonical_pilot.read_bytes())["targets"]
    previous_f95 = {item["position"] for item in pilot}
    previous_f95_ids = {item["externalId"] for item in pilot}
    vndb = {row["position"] for row in previous if row["vndb"]["status"] == "confirmed"}
    vndb.update(row["position"] for row in archive_delta)
    vndb.update(row["position"] for row in home_rows if row["status"] == "confirmed" and row.get("vndb"))
    candidate_titles = {row["position"] for row in previous if row["candidates"] or row["vndb"]["ids"]}
    candidate_titles.update(row["position"] for row in archive_delta)
    labels = Counter(compact(row["titleKey"]) for row in frozen)
    _, threads = archive(args.browser_export)
    binary = args.desktop_cli.resolve(strict=True)
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    snapshot = frozen_versions(db)
    reviewed = []
    potentially_exact = 0
    with tempfile.TemporaryDirectory(prefix="omnilist-release-label-") as temp:
        for group, saved in zip(frozen, previous, strict=True):
            position = group["position"]
            if position != saved["position"] or len(group["installs"]) != saved["installations"]:
                raise ValueError("Provider receipt does not match the frozen cohort")
            if position in previous_f95 or not (match := archived_release(group, saved, threads)):
                continue
            potentially_exact += 1
            entity, versions, publishers = match
            installs = group["installs"]
            evidence = [package_version(install, snapshot, versions) for install in installs]
            if not all(evidence):
                continue
            if labels[compact(group["titleKey"])] != 1 or entity in previous_f95_ids:
                status = "collision"
            elif saved.get("publisherEvidenceConflict"):
                status = "publisher_conflict"
            elif all(validate_copy(binary, Path(temp), group, install, version, roots, exclusions, publishers)
                     for install, version in zip(installs, evidence, strict=True)):
                status = "corroborated"
            else:
                status = "local_evidence_disagrees"
            reviewed.append({"position": position, "id": entity, "installs": len(installs),
                             "status": status, "alreadyVndbConfirmed": position in vndb,
                             "releaseEvidence": [{"label": key, "source": source} for key, source in evidence]})
    added = [row for row in reviewed if row["status"] == "corroborated"]
    f95 = previous_f95 | {row["position"] for row in added}
    combined_pilot = sorted(pilot + [{"position": row["position"], "provider": "F95", "externalId": row["id"],
                                     "installCount": row["installs"]} for row in added],
                            key=lambda row: row["position"])
    if len({row["externalId"] for row in combined_pilot}) != len(combined_pilot):
        raise ValueError("Exact F95 pilot contains competing title groups")

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(previous[pos]["installations"] for pos in positions)}

    summary = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in previous)},
        "eligibleArchiveTitles": potentially_exact, "verifiedReleaseMatches": dict(Counter(r["status"] for r in reviewed)),
        "candidates": count(candidate_titles), "f95Before": count(previous_f95), "f95After": count(f95), "vndb": count(vndb),
        "bothProviders": count(f95 & vndb), "confirmedBefore": count(previous_f95 | vndb), "confirmedAfter": count(f95 | vndb),
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.archived_title_replay,
                                                      args.creator_homes, args.canonical_pilot, args.browser_export, db, binary)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", summary)
    write_json(args.output / "review.private.json", reviewed)
    write_json(args.output / "canonical-pilot.private.json", {"format": "exact-shared-provider-reference-review",
                                                            "targets": combined_pilot})
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
