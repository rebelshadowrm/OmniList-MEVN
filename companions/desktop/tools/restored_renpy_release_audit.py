"""Check restored archived titles against exact provider release evidence."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from catalog_coverage import digest, exact, write_json
from desktop_scan_baseline import cli
from f95_archive_evidence import archive
from launcher_scope_audit import local_path
from rawg_package_reference_review import package_documents
from rawg_snapshot_audit import package_credit, package_location
from release_badge_audit import archived_release, release_key
from vndb_release_audit import read_releases, unique_release


ARCHIVE_TITLE = "RPA options.rpy config.name"
ARCHIVE_VERSION = "RPA options.rpy config.version"


def observe(group, install, binary, home, roots, exclusions):
    if not (folder := package_location(install, roots, exclusions)):
        return {"status": "package_unavailable"}
    try:
        detected = cli(binary, home, "detect", path=str(folder), timeout=40)
        if not (detected and detected["titleSource"] == ARCHIVE_TITLE
                and exact(detected["title"]) == group["titleKey"] and detected["engine"] == "Ren'Py"
                and Path(detected["launcher"] or "").suffix.casefold() == ".exe"):
            return {"status": "restored_title_or_launcher_unverified"}
        observed_version = cli(binary, home, "compatibility", path=str(folder), timeout=40)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        return {"status": "desktop_probe_incomplete"}
    credits = package_credit(install, group["titleKey"], roots, exclusions, archived=True)
    _, refs, documents = package_documents(folder)
    version_source = observed_version.get("versionSource")
    version = release_key(detected["version"]) if version_source == ARCHIVE_VERSION else None
    return {"status": "restored_title_and_launcher_agree", "versionSource": version_source,
            "exactDeclaredVersion": version, "creatorCredits": sorted(credits),
            "packageReferences": sorted(refs), "documentsRead": documents}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "batch", "audit", "browser-export", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    load = lambda path: json.loads(path.read_bytes())
    cohort = args.cohort
    queue, scope = (cohort / f"{part}.private.json" for part in ("queue", "scope"))
    groups, cfg, request = map(load, (queue, scope, args.batch))
    roots, exclusions = [[local_path(path) for path in cfg[key]] for key in ("roots", "exclusions")]
    if not 0 < len(request) <= 16 or len({r["position"] for r in request}) != len(request):
        raise ValueError("Expected the bounded restored-title queue")
    if None in roots or None in exclusions:
        raise ValueError("Expected a local Windows scope")
    baseline = load(args.audit / "bangumi-alias-memo-replayed/summary.json")
    for key, path in (("queue", queue), ("scope", scope), ("desktop", args.desktop_cli)):
        if baseline["sha256"][key] != digest(path):
            raise ValueError("Restored-title batch differs from the measured detector or cohort")
    browser = args.audit.parent / "f95-archive-evidence/verified"
    archive_inputs = load(browser / "summary.json")
    if digest(args.browser_export) != archive_inputs["inputs"]["tabExportSha256"]:
        raise ValueError("Expected the pinned November 30 export")
    if digest(args.vndb_dump) != archive_inputs["vndb"]["dumpSha256"]:
        raise ValueError("Expected the pinned VNDB dump")
    _, threads = archive(args.browser_export)
    f95 = load(browser / "matches.private.json")
    ledger = load(args.audit / "cohort-ledger/ledger.private.json")
    results = []
    lookup = defaultdict(set)
    with TemporaryDirectory(prefix="omnilist-restored-release-") as home:
        for row in request:
            pos, ordinal = row["position"], row["ordinal"]
            if type(pos) is not int or not 0 <= pos < len(groups) or type(ordinal) is not int or ordinal != 0:
                raise ValueError("Invalid frozen position or install ordinal")
            group = groups[pos]
            if len(group["installs"]) != 1 or f95[pos]["position"] != pos or group["position"] != pos:
                raise ValueError("Expected one frozen installation and aligned provider evidence")
            observed = observe(group, group["installs"][ordinal], args.desktop_cli, Path(home), roots, exclusions)
            version = observed.get("exactDeclaredVersion")
            title = group["titleKey"]
            if version:
                lookup[title, version].add(pos)
            candidate = archived_release(group, f95[pos], threads)
            exact_f95 = None
            if candidate:
                entity, versions, developers = candidate
                credits = set(observed.get("creatorCredits", ()))
                exact_f95 = {"thread": entity, "sameDeclaredVersion": version in versions,
                             "developerAgrees": bool(credits and credits == developers),
                             "developerConflict": bool(credits and credits != developers)}
            results.append({"position": pos, "priorState": row["state"], "local": observed,
                            "f95ReleaseCheck": exact_f95, "priorVndb": ledger[pos]["candidates"]["VNDB"]})
    releases = read_releases(args.vndb_dump, lookup) if lookup else {}
    for row in results:
        pos = row["position"]
        records = releases.get(pos, ())
        row["vndbReleaseChecks"] = records
        matched = unique_release(records, row["priorVndb"])
        row["vndbExactPriorWorkAndRelease"] = (
            {"work": matched[1], "release": matched[0]["release"]} if matched else None
        )
    report = {
        "titleGroups": len(results), "installations": len(results),
        "localStatuses": dict(Counter(row["local"]["status"] for row in results)),
        "packageVersionsWithUsableDeclaredValue": sum(bool(row["local"].get("exactDeclaredVersion")) for row in results),
        "packageCreatorGroups": sum(bool(row["local"].get("creatorCredits")) for row in results),
        "packageProjectReferenceGroups": sum(bool(row["local"].get("packageReferences")) for row in results),
        "exactF95TitleSlugAndCreditedReleaseGroups": sum(bool(row["f95ReleaseCheck"]) for row in results),
        "exactF95DeclaredVersionGroups": sum(bool((row["f95ReleaseCheck"] or {}).get("sameDeclaredVersion")) for row in results),
        "vndbExactTitleVersionReleaseGroups": sum(bool(row["vndbReleaseChecks"]) for row in results),
        "vndbExactPriorWorkAndReleaseGroups": sum(bool(row["vndbExactPriorWorkAndRelease"]) for row in results),
        "sha256": {name: digest(path) for name, path in (("queue", queue), ("scope", scope), ("batch", args.batch),
                  ("browser", args.browser_export), ("vndb", args.vndb_dump), ("desktop", args.desktop_cli))}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
