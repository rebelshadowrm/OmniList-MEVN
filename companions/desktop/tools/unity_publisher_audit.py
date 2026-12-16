"""Corroborate frozen Unity identities with product and official developer names."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import tarfile
import tempfile

import zstandard

from catalog_coverage import catalog, compact, copy_value, digest, exact, index, write_json
from creator_home_audit import f95_credit
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, archive, bounded_text, ordinary
from release_badge_audit import frozen_versions, release_key


def space_key(value):
    return exact(value).replace(" ", "")


def official_developers(dump, relevant):
    developers, releases = defaultdict(set), defaultdict(set)
    creators, official = {}, set()
    required = {"db/releases", "db/releases_producers", "db/releases_vn", "db/producers"}
    with dump.open("rb") as raw, zstandard.ZstdDecompressor().stream_reader(raw) as decoded, \
            tarfile.open(fileobj=decoded, mode="r|") as archive:
        for member in archive:
            table = member.name
            if table not in required:
                continue
            required.remove(table)
            for line in archive.extractfile(member):
                row = line.decode().rstrip("\n").split("\t")
                entity = row[0]
                if table == "db/releases" and row[21] == "t" and row[18] == "f":
                    official.add(entity)
                elif table == "db/releases_producers" and row[2] == "t":
                    developers[entity].add(row[1])
                elif table == "db/releases_vn" and row[1] in relevant and row[2] in {"complete", "partial"}:
                    releases[row[1]].add(entity)
                elif table == "db/producers":
                    creators[entity] = {exact(copy_value(name)) for name in row[3:5]} - {""}
    if required:
        raise ValueError("Missing VNDB release provenance tables")
    return {work: {name for release in linked & official for creator in developers[release]
                   for name in creators.get(creator, ())} for work, linked in releases.items()}


def read_unity_publisher(binary, tmp, install, title, roots, exclusions):
    folder = Path(install["path"])
    key = lexical(folder) + "\\"
    if (not folder.is_absolute() or ".." in folder.parts or not key.startswith(roots) or key in roots
        or key.startswith(exclusions) or not ordinary(folder) or not folder.is_dir()):
        return None
    detected = cli(binary, tmp, "detect", path=str(folder))
    if (not detected or detected["engine"] != "Unity" or detected["titleSource"] != "Unity app.info"
        or exact(detected["title"]) != title):
        return None
    launcher = Path(detected["launcher"] or "")
    if launcher.suffix.casefold() != ".exe" or lexical(launcher.parent) != lexical(folder):
        return None
    manifest = folder / (launcher.stem + "_Data") / "app.info"
    text = bounded_text(manifest)
    if not text or len(fields := text.splitlines()) < 2 or exact(fields[1]) != title:
        return None
    publisher = exact(fields[0])
    if not publisher or space_key(publisher) in {"defaultcompany", "defaultstudio", "unknown", "unity", "unitytechnologies"}:
        return None
    return publisher


def publisher_works(candidates, developers, publisher):
    if not publisher:
        return set()
    return {entity for entity, labels in candidates.items()
            if any(kind == "official_title" for kind, _ in labels) and publisher in developers.get(entity, ())}


def alternate_counts(source, frozen, unresolved, versions):
    public = json.loads(source.read_bytes())
    rows = defaultdict(list)
    for row in public["rows"]:
        rows[exact(row["title"])].append(row)
    counts = Counter()
    for group in frozen:
        if not (candidates := rows.get(group["titleKey"])):
            continue
        installs = group["installs"]
        counts["exactTitles"] += 1
        counts["exactInstalls"] += len(installs)
        counts["previouslyUnresolved"] += group["position"] in unresolved
        for entry in candidates:
            key = release_key(entry["version"])
            if key and all(
                release_key(version) == key and metadata["versionConfidence"] == "verified"
                and exact(metadata["engine"]) == exact(entry["engine"])
                and install["titleSource"] in DECLARED
                for install in installs for _, version, metadata in [versions[install["installation"]]]
            ):
                counts["declaredTitleVersionEngineAgreements"] += 1
    return {"rows": len(public["rows"]), "source": public["source"], "sourceSha256": public["sourceSha256"],
            "declaredTitleVersionEngineAgreements": 0, **counts}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "archived-title-replay", "creator-homes", "canonical-pilot",
                 "official-vndb-releases", "alternate-snapshot", "browser-export", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configured = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configured["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in configured["exclusions"])
    before = json.loads(args.previous.read_bytes())
    archived = json.loads(args.archived_title_replay.read_bytes())
    pilot = json.loads(args.canonical_pilot.read_bytes())["targets"]
    f95 = {row["position"] for row in pilot}
    existing_f95_ids = {row["externalId"] for row in pilot}
    vndb = {row["position"] for row in before if row["vndb"]["status"] == "confirmed"}
    vndb.update(row["position"] for row in archived)
    for evidence in (args.creator_homes, args.official_vndb_releases):
        vndb.update(row["position"] for row in json.loads(evidence.read_bytes()) if row["status"] == "confirmed")
    candidates = {row["position"] for row in before if row["candidates"] or row["vndb"]["ids"]}
    candidates.update(row["position"] for row in archived)
    before_union = f95 | vndb
    _, labels, _ = catalog(args.vndb_dump)
    by_title = index(labels, space_key)
    _, threads = archive(args.browser_export)
    local_title_counts = Counter(space_key(row["titleKey"]) for row in frozen)
    checked = []
    for group, old in zip(frozen, before, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position not in vndb and all(i["titleSource"] == "Unity app.info" for i in group["installs"]):
            works = by_title.get(space_key(group["titleKey"]), {})
            if works:
                checked.append((group, works))
    developers = official_developers(args.vndb_dump, {work for _, works in checked for work in works})
    binary = args.desktop_cli.resolve(strict=True)
    output = []
    added = set()
    new_f95 = []
    with tempfile.TemporaryDirectory(prefix="omnilist-unity-publisher-") as tmp:
        for group, works in checked:
            key = group["titleKey"]
            publishers = {read_unity_publisher(binary, Path(tmp), install, key, roots, exclusions)
                          for install in group["installs"]}
            publisher = next(iter(publishers)) if len(publishers) == 1 else None
            matched = publisher_works(works, developers, publisher)
            outcome = "confirmed" if len(matched) == 1 else "review"
            corroborated = None
            if outcome == "confirmed":
                added.add(group["position"])
                position = group["position"]
                if position not in f95 and local_title_counts[space_key(key)] == 1:
                    candidate = f95_credit(before[position], compact_title=compact(key),
                                           creator=publisher, threads=threads)
                    if (candidate and candidate not in existing_f95_ids
                        and all(space_key(title) == space_key(key) for title, _, _ in threads[candidate]["labels"])):
                        corroborated = candidate
                        new_f95.append({"position": position, "provider": "F95", "externalId": candidate,
                                        "installCount": len(group["installs"])})
            output.append({"position": group["position"], "installs": len(group["installs"]),
                           "outcome": outcome, "titleCandidates": sorted(works),
                           "publisherCorroboratedWorks": sorted(matched), "f95": corroborated})

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(before[pos]["installations"] for pos in positions)}

    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    f95_after = f95 | {row["position"] for row in new_f95}
    next_pilot = sorted(pilot + new_f95, key=lambda row: row["position"])
    if len({row["externalId"] for row in next_pilot}) != len(next_pilot):
        raise ValueError("An F95 reference connects to competing frozen title groups")
    report = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in before)},
        "unityTitlesChecked": len(checked), "unityOutcomes": dict(Counter(r["outcome"] for r in output)),
        "resolvedCompetingWorks": sum(r["outcome"] == "confirmed" and len(r["titleCandidates"]) > 1 for r in output),
        "beforeCandidates": count(candidates), "afterCandidates": count(candidates | added),
        "f95Before": count(f95), "f95After": count(f95_after),
        "vndbBefore": count(vndb), "vndbAfter": count(vndb | added),
        "bothAfter": count(f95_after & (vndb | added)),
        "anyBefore": count(before_union), "anyAfter": count(before_union | added),
        "alternatePublicCatalog": alternate_counts(args.alternate_snapshot, frozen,
            {row["position"] for row in frozen} - before_union, frozen_versions(db)),
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.archived_title_replay,
            args.creator_homes, args.canonical_pilot, args.official_vndb_releases, args.alternate_snapshot, args.browser_export,
            args.vndb_dump, db, binary)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", output)
    write_json(args.output / "canonical-pilot.private.json", {"format": "exact-shared-provider-reference-review",
                                                            "targets": next_pilot})
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
