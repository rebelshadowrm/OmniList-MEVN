"""Review pinned compiled Ren'Py title candidates for creator and release evidence."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from catalog_coverage import catalog, compact, copy_value, digest, exact, index, write_json
from compiled_options_audit import archive_declarations, read_options
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import EDITION, bounded_text, ordinary
from package_reference_audit import about_creator, declared_creator
from release_badge_audit import release_key
from unity_publisher_audit import official_developers
from vetted_detection_replay import under
from vndb_release_audit import TABLES, read_releases, release_rows, unique_release


def official_windows_renpy_credits(dump, targets):
    creators, credits, links = {}, defaultdict(set), defaultdict(set)
    engines, releases, windows = set(), {}, set()
    for table, fields in release_rows(dump, TABLES - {"releases_titles"}):
        key = fields[0]
        if table == "releases" and fields[21] == "t" and fields[18] == "f":
            releases[key] = fields[24]
        elif table == "engines" and compact(copy_value(fields[1])) == "renpy":
            engines.add(key)
        elif table == "releases_platforms" and fields[1] == "win":
            windows.add(key)
        elif table == "releases_vn" and fields[1] in targets and fields[2] in {"complete", "partial"}:
            links[fields[1]].add(key)
        elif table == "releases_producers" and fields[2] == "t":
            credits[key].add(fields[1])
        elif table == "producers":
            creators[key] = {exact(copy_value(name)) for name in fields[3:5]} - {""}
    return {work: sorted(release for release in links[work] & windows
                         if releases.get(release) in engines
                         and any(name in creators.get(key, ()) for key in credits[release]))
            for work, name in targets.items()}


def work_eligible(row, work, prior, title, namespace, frozen_names, official_titles, compact_titles, owners):
    namespace_key = compact(re.sub(r"-[0-9]{10}$", "", namespace))
    return (row["vndbCandidates"] == [work] and len(compact(title)) >= 8
            and work not in owners and not prior["confirmed"]
            and not any(char in namespace for char in "/\\:\0\r\n")
            and not prior["editionReviewIds"] and not EDITION.search(namespace)
            and namespace_key and not (compact_titles.get(namespace_key, {}).keys() - {work})
            and frozen_names.get(namespace_key, {row["position"]}) == {row["position"]}
            and frozen_names.get(compact(title), {row["position"]}) == {row["position"]}
            and not set(prior["candidates"]["VNDB"]) - {work}
            and any(kind == "official_title" for kind, _ in official_titles.get(title, {}).get(work, ())))


def detect_archived_release(binary, profile, install, title, version):
    observed = cli(binary, profile, "detect", path=install["path"])
    if (not observed or observed["engine"] != "Ren'Py" or exact(observed["title"]) != title
        or observed["titleSource"] != "RPA options.rpy config.name"
        or release_key(observed["version"]) != version or Path(observed["launcher"] or "").suffix.casefold() != ".exe"):
        return False
    details = cli(binary, profile, "compatibility", path=install["path"])
    return details["versionSource"] == "RPA options.rpy config.version"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "compiled-run", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--compare-archived-source", action="store_true")
    parser.add_argument("--ledger", type=Path)
    parser.add_argument("--review", type=Path)
    parser.add_argument("--wide-index-batch", type=Path)
    parser.add_argument("--previous-creator-review", type=Path)
    parser.add_argument("--verified-desktop-cli", type=Path)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    review = args.review or args.compiled_run / "next-compiled-evidence.private.json"
    frozen, config, pending = (json.loads(path.read_bytes()) for path in (queue, scope, review))
    recorded = json.loads((args.compiled_run / "summary.json").read_bytes())
    binary = args.desktop_cli.resolve(strict=True)
    pinned = {"queue": queue, "scope": scope, "desktop": binary, "vndb": args.vndb_dump}
    hashes = {name: digest(path) for name, path in pinned.items()}
    wide = set()
    if args.wide_index_batch:
        hashes["wideIndexBatch"] = digest(args.wide_index_batch)
        wide = {row["position"] for row in json.loads(args.wide_index_batch.read_bytes())}
    if any(recorded["sha256"][name] != sha for name, sha in hashes.items()):
        raise ValueError("Input differs from the compiled evidence replay")
    roots, exclusions = [[lexical(path) for path in config[name]] for name in ("roots", "exclusions")]
    developer_names = official_developers(
        args.vndb_dump, {work for row in pending for work in row["vndbCandidates"]})
    versions = defaultdict(set)
    results = []
    about_evidence = {}
    paired_metadata = {}
    with TemporaryDirectory(prefix="omnilist-compiled-candidate-") as temp:
        for candidate in pending:
            position = candidate["position"]
            group = frozen[position]
            row = {"position": position, "vndbCandidates": candidate["vndbCandidates"], "status": "unavailable"}
            results.append(row)
            if position != group["position"] or len(group["installs"]) != 1 or candidate["installs"] != 1:
                raise ValueError("Review does not match the frozen cohort")
            install, = group["installs"]
            folder = Path(install["path"])
            key = lexical(folder)
            if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder)
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, path) for path in exclusions)):
                continue
            game = folder / "game"
            if candidate["source"] == "loose":
                values = read_options(game / "options.rpyc", extended=True)
            elif candidate["source"] == "RPA":
                values = archive_declarations(game, extended=True, compare_source=args.compare_archived_source,
                                              wide_index=position in wide)
            else:
                raise ValueError("Unexpected compiled evidence source")
            if not values or len(values["name"]) != 1 or exact(values["name"][0] or "") != candidate["declaredTitle"]:
                continue
            detected = cli(binary, Path(temp), "detect", path=str(folder))
            if (not detected or detected["engine"] != "Ren'Py" or detected["titleSource"] != "launcher stem"
                or exact(detected["title"]) != group["titleKey"]
                or Path(detected["launcher"] or "").suffix.casefold() != ".exe"):
                continue
            creator_names = {about_creator(body) for body in values["about"] if body}
            for path in (game / "options.rpy", game / "gui.rpy"):
                if body := bounded_text(path):
                    creator_names.add(declared_creator(body))
            creator_names.discard(None)
            if len(values["version"]) == 1 and (version := release_key(values["version"][0])):
                versions[candidate["declaredTitle"], version].add(position)
                row["version"] = version
            creator_works = sorted(work for work in row["vndbCandidates"]
                                   if len(creator_names) == 1 and creator_names <= developer_names.get(work, set()))
            row.update(status="review", creators=sorted(creator_names), creatorWorks=creator_works)
            if args.ledger and values.get("agreedWithSource"):
                paired_metadata[position] = (values["save_directory"][0], candidate["declaredTitle"])
                if (len(values["about"]) == 1 and values["about"][0]
                    and (creator := about_creator(values["about"][0])) and creator_names == {creator}):
                    about_evidence[position] = creator
    releases = read_releases(args.vndb_dump, versions) if versions else {}
    for row in results:
        row["releaseCandidates"] = releases.get(row["position"], [])
        row["exactOfficialRelease"] = unique_release(row["releaseCandidates"], row["vndbCandidates"])
    if args.ledger and (about_evidence or args.verified_desktop_cli):
        old = json.loads(args.ledger.read_bytes())
        compiled = json.loads((args.compiled_run / "review.private.json").read_bytes())
        owners = {item["confirmed"]["VNDB"] for item in old if "VNDB" in item["confirmed"]}
        owners.update(item["vndbCandidates"][0] for item in compiled if item["status"] == "corroborated")
        if args.previous_creator_review:
            for item in json.loads(args.previous_creator_review.read_bytes()):
                if item["status"] == "corroborated":
                    owners.add(item["work"])
        frozen_names = defaultdict(set)
        for group in frozen:
            frozen_names[compact(group["titleKey"])].add(group["position"])
        _, labels, _ = catalog(args.vndb_dump)
        official_titles, compact_titles = index(labels, exact), index(labels, compact)
        qualified, release_claims = [], []
        for row in results:
            position = row["position"]
            if position not in paired_metadata:
                continue
            namespace, title = paired_metadata[position]
            original = frozen[position]["titleKey"]
            if EDITION.search(original) and original != title:
                continue
            for work in row["vndbCandidates"]:
                if not work_eligible(row, work, old[position], title, namespace, frozen_names,
                                     official_titles, compact_titles, owners):
                    continue
                if position in about_evidence and row["creatorWorks"] == [work]:
                    qualified.append((row, work, about_evidence[position]))
                accepted = row["exactOfficialRelease"]
                if args.verified_desktop_cli and accepted and accepted[1] == work:
                    release_claims.append((row, work, accepted[0]["release"], title))
        claims = defaultdict(set)
        for row, work, *_ in (*qualified, *release_claims):
            claims[work].add(row["position"])
        credits = official_windows_renpy_credits(args.vndb_dump, {work: name for _, work, name in qualified
                                                               if len(claims[work]) == 1}) if qualified else {}
        for row, work, _ in qualified:
            if credits.get(work):
                row.update(status="corroborated", work=work, windowsRenpyCreatorReleases=credits[work])
        if release_claims:
            with TemporaryDirectory(prefix="omnilist-archived-release-") as temp:
                for row, work, release, title in release_claims:
                    if len(claims[work]) != 1:
                        continue
                    install, = frozen[row["position"]]["installs"]
                    if detect_archived_release(args.verified_desktop_cli.resolve(strict=True), Path(temp),
                                               install, title, row["version"]):
                        row.update(status="corroborated", work=work, vndbRelease=release)
    report = {"reviewTitles": len(results), "reviewInstalls": len(results),
              "status": dict(Counter(row["status"] for row in results)),
              "withLocalCreator": sum(bool(row.get("creators")) for row in results),
              "withLocalVersion": sum("version" in row for row in results),
              "creatorAgreement": sum(bool(row.get("creatorWorks")) for row in results),
              "anyExactTitleAndVersion": sum(bool(row["releaseCandidates"]) for row in results),
              "uniqueOfficialReleaseAgreement": sum(bool(row["exactOfficialRelease"]) for row in results),
              "sha256": {**hashes, "review": digest(review)}}
    if args.ledger:
        report["sha256"]["ledger"] = digest(args.ledger)
        if report["sha256"]["ledger"] != recorded["sha256"]["ledger"]:
            raise ValueError("Ledger differs from the compiled evidence replay")
    if args.previous_creator_review:
        report["sha256"]["previousCreatorReview"] = digest(args.previous_creator_review)
    if args.verified_desktop_cli:
        report["sha256"]["verifiedDesktop"] = digest(args.verified_desktop_cli)
        report["confirmedRelease"] = sum("vndbRelease" in row for row in results)
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
