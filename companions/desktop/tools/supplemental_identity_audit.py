"""Corroborate work IDs for the vetted Unreal and Unity installations."""

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import catalog, compact, digest, exact, index, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import historic_references, ordinary
from unity_publisher_audit import official_developers, publisher_works, read_unity_publisher
from vetted_detection_replay import expectation, under


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cohort", "review", "legacy-dir", "vndb-dump", "desktop-cli", "kirikiri-receipt", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{kind}.private.json" for kind in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    roots = [lexical(path) for path in config["roots"]]
    exclusions = [lexical(path) for path in config["exclusions"]]
    frozen_paths = {lexical(install["path"]) for group in frozen for install in group["installs"]}
    reviewed = [row for row in json.loads(args.review.read_bytes()) if row["case"] in (9, 11)]
    if len(reviewed) != 2 or {row["case"] for row in reviewed} != {9, 11}:
        raise ValueError("Expected both vetted historical cases")
    historical, exports = historic_references(args.legacy_dir, [
        {"position": row["case"], "installs": row["checks"]} for row in reviewed
    ], "VNDB")
    _, labels, _ = catalog(args.vndb_dump)
    exact_titles, compact_titles = index(labels, exact), index(labels, compact)
    binary = args.desktop_cli.resolve(strict=True)
    rows = []
    with TemporaryDirectory(prefix="omnilist-supplemental-identity-") as temp:
        for case in reviewed:
            found = []
            for check in case["checks"]:
                engine, launcher = expectation(case["case"], check)
                if engine:
                    found.append((check, engine, launcher))
            [(check, engine, launcher)] = found
            folder = Path(check["path"])
            key = lexical(folder)
            if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder) or not folder.is_dir()
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, exclusion) for exclusion in exclusions)
                or any(under(key, path) or under(path, key) for path in frozen_paths)):
                raise ValueError("Package is outside the supplemental scope")
            detected = cli(binary, Path(temp), "detect", path=str(folder))
            if (not detected or detected["engine"] != engine
                or lexical(detected["launcher"]) != lexical(folder / launcher)):
                raise ValueError("Desktop disagrees with the vetted launch target")
            title = exact(detected["title"])
            by_title = exact_titles.get(title, {})
            prior = historical[case["case"]]
            all_candidates = set(compact_titles.get(compact(title), {})) | prior
            selected = None
            if engine == "Unity" and len(by_title) == 1 and set(by_title) == all_candidates:
                publisher = read_unity_publisher(binary, Path(temp), check, title,
                                                 tuple(root + "\\" for root in roots),
                                                 tuple(path + "\\" for path in exclusions))
                evidence = official_developers(args.vndb_dump, all_candidates)
                supported = publisher_works(by_title, evidence, publisher)
                if len(supported) == 1:
                    selected, = supported
            rows.append({"case": case["case"], "engine": engine, "historicalHints": sorted(prior),
                         "exactTitleCandidates": sorted(by_title), "candidates": sorted(all_candidates),
                         "verifiedVndbWork": selected, "installedReleaseVerified": False})
    kirikiri = json.loads(args.kirikiri_receipt.read_bytes())
    if (kirikiri["frozenTitles"] != len(frozen) or kirikiri["frozenInstalls"] != len(frozen_paths)
        or kirikiri["supplementalVndbWorksCorroborated"] != 1):
        raise ValueError("KiriKiri control is missing or belongs to a different cohort")
    report = {
        "frozenTitleGroups": len(frozen), "frozenInstalls": len(frozen_paths), "supplementalInstalls": len(rows) + 1,
        "supplementalWithProviderIdentity": 1 + sum(bool(row["verifiedVndbWork"]) for row in rows),
        "supplementalWithVerifiedRelease": 0,
        "unresolvedSupplemental": [row["engine"] for row in rows if not row["verifiedVndbWork"]],
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "scope": scope, "review": args.review, "kirikiri": args.kirikiri_receipt,
            "dump": args.vndb_dump, "cli": binary,
        }.items()},
    }
    report["sha256"]["history"] = list(exports.values())
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", rows)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
