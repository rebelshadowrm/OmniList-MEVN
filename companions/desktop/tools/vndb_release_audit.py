"""Corroborate frozen work identities using exact official Windows release records."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import tarfile
import tempfile

import zstandard

from catalog_coverage import compact, copy_value, digest, exact, write_json
from discovery_receipt import lexical
from release_badge_audit import RELEASE, frozen_versions, package_version, release_key, validate_copy


VERSION_LABEL = re.compile(r"(?P<title>.+?)\s+(?P<version>" + RELEASE.pattern + r")", re.I)
TABLES = {"releases", "releases_titles", "releases_vn", "releases_platforms", "engines",
          "releases_producers", "producers"}


def release_label(label):
    if label.endswith(("]", ")")):
        opening = "[" if label.endswith("]") else "("
        title, separator, version = label[:-1].rpartition(opening)
        if not separator:
            return None
    elif match := VERSION_LABEL.fullmatch(label):
        title, version = match["title"], match["version"]
    else:
        return None
    return (exact(title), key) if title.strip() and (key := release_key(version)) else None


def release_rows(path, tables):
    required = set(tables)
    with path.open("rb") as raw, zstandard.ZstdDecompressor().stream_reader(raw) as decoded, \
            tarfile.open(fileobj=decoded, mode="r|") as stream:
        for member in stream:
            table = member.name.removeprefix("db/")
            if not member.name.startswith("db/") or table not in required:
                continue
            required.remove(table)
            for line in stream.extractfile(member):
                yield table, line.decode().rstrip("\n").split("\t")
    if required:
        raise ValueError("Missing VNDB release tables")


def read_releases(path, lookup, label_key=release_label):
    matched, works, credits = (defaultdict(set) for _ in range(3))
    release_info, engines, creators, windows = {}, {}, {}, set()
    for table, fields in release_rows(path, TABLES):
        key = fields[0]
        if table == "releases_titles" and fields[2] == "f":
            for label in fields[3:5]:
                if title := label_key(copy_value(label)):
                    matched[key].update(lookup.get(title, ()))
        elif table == "releases":
            release_info[key] = (fields[21] == "t", fields[18] == "t", fields[24])
        elif table == "engines":
            engines[key] = compact(copy_value(fields[1]))
        elif table == "releases_vn":
            works[key].add((fields[1], fields[2]))
        elif table == "releases_platforms" and fields[1] == "win":
            windows.add(key)
        elif table == "releases_producers" and fields[2] == "t":
            credits[key].add(fields[1])
        elif table == "producers":
            creators[key] = {exact(copy_value(name)) for name in fields[3:5]} - {""}
    by_copy = defaultdict(list)
    for release, positions in matched.items():
        if not positions:
            continue
        official, patch, engine = release_info[release]
        record = {"release": release, "official": official, "patch": patch, "windows": release in windows,
                  "engine": engines.get(engine), "works": sorted(works[release]),
                  "developers": sorted({name for key in credits[release] for name in creators.get(key, ())})}
        for position in sorted(positions):
            by_copy[position].append(record)
    return by_copy


def unique_release(candidates, prior_works):
    compatible = [record for record in candidates
                  if record["official"] and not record["patch"] and record["windows"] and record["engine"] == "renpy"]
    if len(compatible) != 1 or len(compatible[0]["works"]) != 1:
        return None
    record, = compatible
    (work, kind), = record["works"]
    if kind in {"complete", "partial"} and work in prior_works:
        return record, work
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "archived-title-replay", "creator-homes", "canonical-pilot",
                 "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configuration = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configuration["roots"])
    exclusions = tuple(lexical(path) + "\\" for path in configuration["exclusions"])
    before = json.loads(args.previous.read_bytes())
    archived = json.loads(args.archived_title_replay.read_bytes())
    home_rows = json.loads(args.creator_homes.read_bytes())
    f95 = {row["position"] for row in json.loads(args.canonical_pilot.read_bytes())["targets"]}
    vndb = {row["position"] for row in before if row["vndb"]["status"] == "confirmed"}
    vndb.update(row["position"] for row in archived)
    vndb.update(row["position"] for row in home_rows if row["status"] == "confirmed" and row.get("vndb"))
    candidate_groups = {row["position"] for row in before if row["vndb"]["ids"] or row["candidates"]}
    candidate_groups.update(row["position"] for row in archived)
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    snapshot = frozen_versions(db)
    known = {}
    lookup = defaultdict(set)
    for group, old in zip(frozen, before, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if position not in vndb:
            for ordinal, install in enumerate(group["installs"]):
                _, version, details = snapshot[install["installation"]]
                if details["engine"] == "Ren'Py" and (key := release_key(version)):
                    if evidence := package_version(install, snapshot, {key}):
                        known[position, ordinal] = evidence
                        lookup[group["titleKey"], key].add((position, ordinal))
    matches = read_releases(args.vndb_dump, lookup)
    binary = args.desktop_cli.resolve(strict=True)
    statuses = Counter()
    reviewed = []
    confirmed = set()
    with tempfile.TemporaryDirectory(prefix="omnilist-official-release-") as temp:
        for position in sorted({p for p, _ in matches}):
            group, old = frozen[position], before[position]
            copies = []
            for ordinal, install in enumerate(group["installs"]):
                candidates = matches.get((position, ordinal), [])
                copy = {"ordinal": ordinal, "candidates": candidates}
                if accepted := unique_release(candidates, old["vndb"]["ids"]):
                    record, work = accepted
                    evidence = known[position, ordinal]
                    if validate_copy(binary, Path(temp), group, install, evidence, roots, exclusions,
                                     set(record["developers"]) or None, windows_only=True):
                        copy.update(vndbWork=work, vndbRelease=record["release"], versionSource=evidence[1])
                copies.append(copy)
            works = {copy.get("vndbWork") for copy in copies}
            status = "confirmed" if len(works) == 1 and None not in works else "review"
            statuses[status] += 1
            reviewed.append({"position": position, "status": status, "previousVndbWorkCount": len(old["vndb"]["ids"]),
                             "alreadyF95Confirmed": position in f95, "installs": copies})
            if status == "confirmed":
                confirmed.add(position)

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(before[pos]["installations"] for pos in positions)}

    report = {
        "frozen": {"titleGroups": len(frozen), "installs": sum(row["installations"] for row in before)},
        "titlesWithUsableLocalVersion": len({p for p, _ in known}),
        "releaseMatches": dict(statuses), "resolvedCompetingWorks": sum(
            row["status"] == "confirmed" and row["previousVndbWorkCount"] > 1 for row in reviewed),
        "candidates": count(candidate_groups), "vndbBefore": count(vndb), "vndbAfter": count(vndb | confirmed),
        "f95": count(f95), "bothAfter": count((vndb | confirmed) & f95),
        "anyBefore": count(vndb | f95), "anyAfter": count(vndb | f95 | confirmed),
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.archived_title_replay,
            args.creator_homes, args.canonical_pilot, args.vndb_dump, db, binary)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "release-review.private.json", reviewed)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
