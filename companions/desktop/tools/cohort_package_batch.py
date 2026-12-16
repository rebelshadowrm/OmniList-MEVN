"""Measure local title, creator and archived release evidence for a ledger batch."""

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import catalog, digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import archive, bounded_text, ordinary, packaged_publisher
from package_reference_audit import declared_creator
from release_badge_audit import frozen_versions, release_key
from vetted_detection_replay import under


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "batch", "browser-export", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    roots = [lexical(path) for path in config["roots"]]
    exclusions = [lexical(path) for path in config["exclusions"]]
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    snapshot = frozen_versions(db)
    batch = json.loads(args.batch.read_bytes())
    if not 1 <= len(batch) <= 12 or len({row["position"] for row in batch}) != len(batch):
        raise ValueError("Expected up to twelve distinct ledger groups")
    _, threads = archive(args.browser_export)
    _, _, developers = catalog(args.vndb_dump)
    binary = args.desktop_cli.resolve(strict=True)
    results = []
    with TemporaryDirectory(prefix="omnilist-review-batch-") as temp:
        for request in batch:
            group = frozen[request["position"]]
            if group["position"] != request["position"] or len(group["installs"]) != request["installs"]:
                raise ValueError("Batch belongs to another cohort")
            title = group["titleKey"]
            labels = [label for entity in request["candidates"]["F95"] for label in threads[entity]["labels"]
                      if exact(label[0]) == title]
            archived_creators = {exact(author) for _, author, _ in labels if author}
            releases = {key for _, _, tags in labels for tag in tags if (key := release_key(tag))}
            vndb_creators = {exact(name) for work in request["candidates"]["VNDB"] for name in developers[work]}
            copies = []
            for install in group["installs"]:
                root = Path(install["path"])
                key = lexical(root)
                if (not root.is_absolute() or ".." in root.parts or not ordinary(root)
                    or not any(key != parent and under(key, parent) for parent in roots)
                    or any(under(key, parent) for parent in exclusions)):
                    raise ValueError("Review package outside the frozen roots")
                detected = cli(binary, Path(temp), "detect", path=str(root))
                creators = {exact(name) for product, name, _ in packaged_publisher(install, roots) if exact(product) == title}
                if (text := bounded_text(root / "game/options.rpy")) and (name := declared_creator(text)):
                    creators.add(name)
                _, version, metadata = snapshot[install["installation"]]
                copies.append({
                    "desktopTitleAndSourceAgree": bool(detected and exact(detected["title"]) == title
                                                      and detected["titleSource"] == install["titleSource"]),
                    "hasLocalCreator": bool(creators),
                    "f95LocalCreatorAgrees": bool(creators and creators == archived_creators),
                    "vndbLocalCreatorAgrees": bool(creators and creators == vndb_creators),
                    "exactArchivedReleaseMatchesDeclaredVersion": metadata["versionConfidence"] == "verified"
                    and release_key(version) in releases,
                    "cataloguedVndbDeveloperPresent": bool(vndb_creators),
                })
            results.append({"position": group["position"], "copies": copies})
    copies = [copy for row in results for copy in row["copies"]]
    report = {
        "titleGroupsChecked": len(results), "installsChecked": len(copies),
        "counts": {key: sum(copy[key] for copy in copies) for key in copies[0]},
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "desktopProfile": db, "batch": args.batch,
            "desktopCli": binary, "browserExport": args.browser_export, "vndbDump": args.vndb_dump,
        }.items()},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
