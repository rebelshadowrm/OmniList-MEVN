"""Compare launcher-scoped evidence and cached Steam catalog metadata with a frozen Desktop cohort."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path, PureWindowsPath
import re
import struct
import tarfile

import zstandard

from catalog_coverage import compact, digest, exact, write_json
from f95_archive_evidence import ordinary


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def local_path(value):
    path = PureWindowsPath(value.removeprefix("\\\\?\\"))
    return path if re.fullmatch(r"[A-Za-z]:", path.drive) and path.is_absolute() and ".." not in path.parts else None


def manifest_text(path, limit=256_000):
    if not ordinary(path) or not path.is_file():
        return ""
    with path.open("rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Launcher manifest exceeds the read bound")
    return data.decode("utf-8-sig")


def steam_appinfo(path):
    if not ordinary(path):
        raise ValueError("Use an ordinary local Steam appinfo file")
    with path.open("rb") as file:
        data = file.read(32_000_001)
    if len(data) > 32_000_000:
        raise ValueError("Steam appinfo file exceeds the read bound")
    magic, universe, table_start = struct.unpack_from("<IIq", data)
    if magic != 0x07564429 or universe != 1 or not 20 <= table_start <= len(data) - 4:
        raise ValueError("Expected public-universe Steam appinfo v41")

    def cstring(position, limit):
        end = data.index(0, position, limit)
        return data[position:end].decode("utf-8"), end + 1

    table_count, = struct.unpack_from("<I", data, table_start)
    if table_count > 100_000:
        raise ValueError("Steam appinfo key table exceeds the read bound")
    keys = []
    cursor = table_start + 4
    for _ in range(table_count):
        key, cursor = cstring(cursor, len(data))
        keys.append(key)

    fixed_width = {2: 4, 3: 4, 4: 4, 6: 4, 7: 8, 10: 8}
    wanted = {("appinfo", "common", "name"), ("appinfo", "common", "type"),
              ("appinfo", "extended", "developer"), ("appinfo", "extended", "publisher")}

    def keyvalues(cursor, limit, prefix, fields):
        if len(prefix) > 32:
            raise ValueError("Steam appinfo exceeds the object nesting bound")
        while cursor < limit:
            tag = data[cursor]
            cursor += 1
            if tag == 8:
                return cursor
            if cursor + 4 > limit:
                raise ValueError("Truncated Steam appinfo key")
            key, = struct.unpack_from("<I", data, cursor)
            cursor += 4
            field = (*prefix, keys[key])
            if tag == 0:
                cursor = keyvalues(cursor, limit, field, fields)
            elif tag == 1:
                end = data.index(0, cursor, limit)
                if field in wanted:
                    fields[field[-1]] = data[cursor:end].decode("utf-8")
                cursor = end + 1
            else:
                cursor += fixed_width[tag]
        raise ValueError("Unterminated Steam appinfo object")

    rows = {}
    failed = 0
    total = 0
    cursor = 16
    while cursor + 4 <= table_start:
        app, = struct.unpack_from("<I", data, cursor)
        if app == 0:
            if cursor + 4 != table_start:
                raise ValueError("Steam appinfo footer does not align")
            return rows, {"framedRecords": total, "failedRecords": failed}
        if cursor + 8 > table_start:
            break
        size, = struct.unpack_from("<I", data, cursor + 4)
        end = cursor + 8 + size
        if not cursor + 68 <= end <= table_start:
            raise ValueError("Invalid Steam appinfo record frame")
        total += 1
        fields = {}
        try:
            # Per-record header (including the private token) is deliberately skipped.
            keyvalues(cursor + 68, end, (), fields)
            if fields:
                rows[app] = fields
        except (IndexError, KeyError, ValueError):
            failed += 1
        cursor = end
    raise ValueError("Missing Steam appinfo footer")


def steam_inventory(config, apps):
    libraries = sorted({path for entry in re.findall(r'^\s*"path"\s*"([^"\r\n]+)"', manifest_text(config), re.M)
                        if (path := local_path(entry.replace("\\\\", "\\")))})
    counts = Counter(libraries=len(libraries))
    records = set()
    for library in libraries:
        folder = Path(library) / "steamapps"
        if not ordinary(folder):
            counts["unavailableLibraries"] += 1
            continue
        files = sorted(folder.glob("appmanifest_*.acf"))
        if len(files) > 10_000:
            raise ValueError("Steam manifest count exceeds the read bound")
        for file in files:
            counts["manifests"] += 1
            fields = {key.lower(): value for key, value in re.findall(
                r'^\s*"(appid|name|stateflags|installdir)"\s*"([^"\r\n]*)"', manifest_text(file), re.M | re.I)}
            app, state, name = (fields.get(k, "") for k in ("appid", "stateflags", "installdir"))
            if not (app.isascii() and app.isdigit() and state.isascii() and state.isdigit()
                    and file.stem == "appmanifest_" + app and name and name not in {".", ".."}
                    and not any(ch in name for ch in "\\/:")):
                counts["invalidManifests"] += 1
                continue
            package = library / "steamapps" / "common" / name
            if int(state) & 4 == 0 or not ordinary(Path(package)) or not Path(package).is_dir():
                counts["withoutInstalledDirectoryEvidence"] += 1
                continue
            app_type = apps.get(int(app), {}).get("type", "").casefold()
            counts["installedRecordByType_" + (app_type or "unknown")] += 1
            records.add((app, package, app_type))
    return counts, records


def epic_inventory(folder):
    counts = Counter()
    records = set()
    if not ordinary(folder):
        return counts, records
    files = sorted(folder.glob("*.item"))
    if len(files) > 10_000:
        raise ValueError("Epic manifest count exceeds the read bound")
    for file in files:
        counts["manifests"] += 1
        try:
            item = json.loads(manifest_text(file))
        except ValueError:
            counts["invalidManifests"] += 1
            continue
        name = item.get("AppName")
        complete = item.get("bIsIncompleteInstall") is False
        if not complete or not name or not item.get("bIsApplication") or not item.get("bIsExecutable"):
            counts["unverifiedApplication"] += 1
            continue
        if item.get("MainGameAppName") not in (None, "", name):
            counts["separateAddOnRecord"] += 1
            continue
        package = local_path(item.get("InstallLocation", ""))
        exe = PureWindowsPath(item.get("LaunchExecutable", ""))
        if (not package or not exe.name or exe.is_absolute() or exe.drive or exe.root or ".." in exe.parts
                or not ordinary(Path(package / exe)) or not Path(package / exe).is_file()):
            counts["withoutBaseExecutableEvidence"] += 1
            continue
        records.add((name, package, "base_application"))
    return counts, records


def scope_counts(records, paths, roots):
    eligible = {package for _, package, _ in records}
    scoped = {package for package in eligible if any(package.is_relative_to(root) for root in roots)}
    return {"eligibleInstallPaths": len(eligible), "eligibleIds": len({app for app, _, _ in records}),
            "withinFrozenRoots": len(scoped), "exactFrozenPaths": len(eligible & paths),
            "insideScopeWithoutFrozenPath": len(scoped - paths), "outsideFrozenRoots": len(eligible - scoped)}


def public_store_release_links(dump, site_key, store_ids):
    """Read exact public storefront links from the already pinned catalog dump."""
    links = {}
    releases = defaultdict(set)
    works = defaultdict(set)
    required = {"db/extlinks", "db/releases_extlinks", "db/releases_vn"}
    with dump.open("rb") as raw, zstandard.ZstdDecompressor().stream_reader(raw) as stream, \
            tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            if member.name not in required:
                continue
            required.remove(member.name)
            for line in archive.extractfile(member):
                fields = line.decode().rstrip("\n").split("\t", 2)
                if member.name == "db/extlinks":
                    link, site, store_id = fields
                    if site == site_key and store_id in store_ids:
                        links[link] = store_id
                elif member.name == "db/releases_extlinks":
                    release, link = fields
                    if link in links:
                        releases[release].add(links[link])
                else:
                    release, work, _ = fields
                    for store_id in releases.get(release, ()):
                        works[store_id].add(work)
    if required:
        raise ValueError("Missing public storefront link tables")
    return works


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "f95-evidence", "vndb-dump", "steam-config", "steam-appinfo", "epic-dir", "output"):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    artifacts = (Path(__file__).resolve().parents[1] / "artifacts").resolve()
    output = args.output.resolve()
    if output == artifacts or not output.is_relative_to(artifacts):
        parser.error("use a new directory under ignored artifacts/")
    queue_file, scope_file = (args.cohort / f"{name}.private.json" for name in ("queue", "scope"))
    queue, scope = read_json(queue_file), read_json(scope_file)
    evidence_file = args.f95_evidence / "matches.private.json"
    prior_evidence = read_json(evidence_file)
    assert len(queue) == len(prior_evidence) == 735
    evidence_summary = read_json(args.f95_evidence / "summary.json")
    assert evidence_summary["inputs"]["frozenSha256"] == digest(queue_file)
    assert evidence_summary["vndb"]["dumpSha256"] == digest(args.vndb_dump)
    assert all(row["position"] == saved["position"] for row, saved in zip(queue, prior_evidence, strict=True))
    covered_vndb = {row["position"] for row in prior_evidence if row["vndb"]["status"] == "confirmed"}
    covered_f95 = {row["position"] for row in prior_evidence if row["confirmedProviderIds"]}
    assert len(covered_vndb) == 167 and len(covered_f95) == 3 and not covered_vndb & covered_f95
    paths = {local_path(install["path"]) for row in queue for install in row["installs"]}
    roots = {local_path(p) for p in scope["roots"]}
    assert None not in paths and None not in roots and len(paths) == 764 and len(roots) == 9
    apps, appinfo_counts = steam_appinfo(args.steam_appinfo)
    steam_counts, steam = steam_inventory(args.steam_config, apps)
    epic_counts, epic = epic_inventory(args.epic_dir)
    names = defaultdict(set)
    for app, fields in apps.items():
        if fields.get("type", "").casefold() == "game" and fields.get("name"):
            names[exact(fields["name"])].add(app)
    residual = [row for row in queue if row["position"] not in covered_vndb | covered_f95]
    hits = {row["position"]: sorted(names[row["titleKey"]]) for row in residual if row["titleKey"] in names}
    all_hits = sum(row["titleKey"] in names for row in queue)
    public_links = public_store_release_links(args.vndb_dump, "steam", {str(app) for ids in hits.values() for app in ids}) if hits else {}
    archive = read_json(args.f95_evidence / "f95-seed.private.json")
    saved = {row["position"]: row for row in prior_evidence}
    reviews = []
    for group in residual:
        position = group["position"]
        if position not in hits:
            continue
        match = saved[position]
        for app in hits[position]:
            official = apps[app]
            developer = compact(official.get("developer", ""))
            archive_agrees = bool(developer) and len(match["strictTitleIds"]) == 1 and any(
                exact(title) == group["titleKey"] and compact(author or "") == developer
                for title, author, _ in archive[match["strictTitleIds"][0]]["labels"])
            linked = public_links.get(str(app), set())
            narrowed = (match["vndb"]["status"] == "ambiguous" and len(linked) == 1
                        and linked <= set(match["vndb"]["ids"]))
            reviews.append({"position": position, "steamAppId": app, "priorVndbIds": match["vndb"]["ids"],
                            "vndbWorksLinkedByExactStoreId": sorted(linked), "catalogCollisionNarrowed": narrowed,
                            "archivePublisherAgrees": archive_agrees, "localProviderIdentityConfirmed": False})
    delta = read_json(args.cohort.parent / "scan-delta.json")
    nested = read_json(args.cohort.parent / "nested-deep-bounded-iteration.json")
    prior = Counter(v["available"] for v in scope["prior"])
    assert len(residual) == 565 and delta["retainedPaths"] == 755 and prior[True] == 755
    summary = {"frozen": {"titles": 735, "installations": 764, "roots": len(roots), "vndbEvidence": len(covered_vndb),
                          "disjointF95Evidence": len(covered_f95), "residualTitles": len(residual)},
               "priorReplay": {"historicalActivePaths": prior[True], "historicalActivePathsRetained": delta["retainedPaths"],
                               "independentlyVettedNestedPositives": nested["independentlyCorroborated"],
                               "nestedPositivesDetected": nested["after"]["installations"],
                               "unverifiedHistoricalPaths": delta["unverifiedHistoricalPaths"]},
               "steamInstallation": {**steam_counts, **scope_counts({r for r in steam if r[2] == "game"}, paths, roots)},
               "epicBaseApplication": {**epic_counts, **scope_counts(epic, paths, roots)},
               "steamCatalog": {**appinfo_counts, "recordsWithMetadata": len(apps), "typedGameRecords": sum(map(len, names.values())),
                                "exactTitleHitsAcrossCohort": all_hits, "residualExactTitleHits": len(hits),
                                "residualUniqueTitleHits": sum(len(v) == 1 for v in hits.values()),
                                "exactStoreReferenceNarrowedVndbGroups": len({r["position"] for r in reviews if r["catalogCollisionNarrowed"]}),
                                "residualGroupsWithArchivedPublisherAgreement": len({r["position"] for r in reviews if r["archivePublisherAgrees"]}),
                                "residualConfirmedProviderIds": 0},
               "inputs": {"frozenSha256": digest(queue_file), "priorEvidenceSha256": digest(evidence_file),
                          "vndbDumpSha256": evidence_summary["vndb"]["dumpSha256"],
                          "steamConfigSha256": digest(args.steam_config), "steamAppinfoSha256": digest(args.steam_appinfo)}}
    output.mkdir(parents=True, exist_ok=False)
    write_json(output / "summary.json", summary)
    write_json(output / "residual-title-review.private.json", reviews)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
