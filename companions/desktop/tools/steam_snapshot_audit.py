"""Join public Steam metadata to the frozen queue and verify package work evidence."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory

from catalog_coverage import compact, digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import bounded_text, ordinary, packaged_publisher
from launcher_scope_audit import public_store_release_links
from package_reference_audit import declared_creator
from unity_publisher_audit import read_unity_publisher
from vetted_detection_replay import under


def exact_work_reference(matches, vndb_work, mapped_works):
    if len(matches) != 1 or not vndb_work:
        return None
    app, windows = matches[0]
    return app if windows and mapped_works.get(app) == {vndb_work} else None


def package_developers(binary, home, install, title, roots, exclusions):
    if install["titleSource"] == "Unity app.info":
        publisher = read_unity_publisher(binary, home, install, title,
                                         tuple(root + "\\" for root in roots),
                                         tuple(path + "\\" for path in exclusions))
        return {publisher} if publisher else set()
    folder = Path(install["path"])
    key = lexical(folder)
    if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder) or not folder.is_dir()
        or not any(key != root and under(key, root) for root in roots)
        or any(under(key, path) for path in exclusions)):
        return set()
    detected = cli(binary, home, "detect", path=str(folder))
    if (not detected or exact(detected["title"]) != title or detected["titleSource"] != install["titleSource"]
        or Path(detected["launcher"] or "").suffix.casefold() != ".exe"):
        return set()
    names = {exact(name) for product, name, _ in packaged_publisher(install, roots) if exact(product) == title}
    if (body := bounded_text(folder / "game/options.rpy")) and (creator := declared_creator(body)):
        names.add(creator)
    return names - {"", "unknown", "defaultcompany", "default company"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cohort", "ledger", "snapshot", "source", "tag-snapshot", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    roots = [lexical(path) for path in config["roots"]]
    exclusions = [lexical(path) for path in config["exclusions"]]
    ledger = json.loads(args.ledger.read_bytes())
    snapshot = args.snapshot.resolve(strict=True)
    source = json.loads(args.source.read_bytes())
    if digest(snapshot) != source["sha256"]:
        raise ValueError("Steam metadata digest differs from the downloaded snapshot")
    tagged = json.loads(args.tag_snapshot.read_bytes())
    tagged_names = {exact(row["name"]) for row in tagged["rows"]}
    keys = {group["titleKey"] for group in frozen}
    titles = defaultdict(list)
    with closing(sqlite3.connect(snapshot.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        catalog_rows, = db.execute("SELECT count(*) FROM games").fetchone()
        for app, name, windows in db.execute("SELECT app_id, name, supports_windows FROM games"):
            if (title := exact(name)) in keys:
                titles[title].append((str(app), windows == 1))
        developers = {app: {exact(name) for name, in db.execute("""
            SELECT d.name FROM developers d JOIN game_developers g ON g.developer_id=d.developer_id
            WHERE g.app_id=?
        """, (app,))} for matches in titles.values() for app, _ in matches}
    linked = public_store_release_links(args.vndb_dump, "steam", set(developers))
    binary = args.desktop_cli.resolve(strict=True)
    counts = Counter()
    results = []
    with TemporaryDirectory(prefix="omnilist-steam-snapshot-") as tmp:
        for group, row in zip(frozen, ledger, strict=True):
            if group["position"] != row["position"] or len(group["installs"]) != row["installs"]:
                raise ValueError("Ledger does not match the frozen cohort")
            title = group["titleKey"]
            matches = sorted(titles.get(title, ()))
            counts["steamSpyTagExactTitles"] += title in tagged_names
            if not matches:
                continue
            has_prior_candidate = any(row["candidates"].values())
            already_confirmed = bool(row["confirmed"])
            counts["exactTitleGroups"] += 1
            counts["exactTitleInstalls"] += row["installs"]
            counts["windowsTitleGroups"] += any(windows for _, windows in matches)
            counts["previouslyUnconfirmedGroups"] += not already_confirmed
            counts["groupsWithoutPriorCandidate"] += not has_prior_candidate
            counts["installsWithoutPriorCandidate"] += row["installs"] if not has_prior_candidate else 0
            counts["competingStoreTitles"] += len(matches) > 1
            app = exact_work_reference(matches, row["confirmed"].get("VNDB"), linked)
            comparison_app = app
            if not has_prior_candidate and len(matches) == 1 and matches[0][1]:
                comparison_app = matches[0][0]
            creators = []
            if comparison_app and developers[comparison_app]:
                creators = [package_developers(binary, Path(tmp), i, title, roots, exclusions)
                            for i in group["installs"]]
            matching_creators = bool(creators) and all(credits == developers[comparison_app] for credits in creators)
            if not has_prior_candidate:
                counts["newCandidateWithLocalDeveloper"] += any(creators)
                counts["newCandidateWithDeveloperAgreement"] += matching_creators
            verified = None
            if app and len(compact(title)) >= 8 and matching_creators:
                verified = app
                counts["steamWorkReferencesCorroborated"] += 1
                counts["installsWithCorroboratedSteamWork"] += row["installs"]
            results.append({
                "position": row["position"], "installs": row["installs"],
                "steamCandidates": [{"appId": id_, "windows": windows, "vndbWorks": sorted(linked.get(id_, ()))}
                                    for id_, windows in matches],
                "verifiedSteamWorkReference": verified,
                "previouslyConfirmed": already_confirmed, "priorCandidate": has_prior_candidate,
                "localDeveloperEvidence": any(creators), "developerAgreement": matching_creators,
            })
    report = {
        "frozenTitles": len(frozen), "frozenInstalls": sum(row["installs"] for row in ledger),
        "steamCatalogRows": catalog_rows, "steamSpyTagRows": len(tagged["rows"]),
        "counts": dict(counts), "steamInstallationReadbacks": 0,
        "candidateWithSteam": {
            "titleGroups": sum(bool(any(row["candidates"].values())) for row in ledger) + counts["groupsWithoutPriorCandidate"],
            "installs": sum(row["installs"] for row in ledger if any(row["candidates"].values()))
            + counts["installsWithoutPriorCandidate"],
        },
        "canonicalReadbacks": 0, "accountReadbacks": 0,
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "scope": scope, "ledger": args.ledger, "downloadedSteamDb": snapshot,
            "steamSourceReceipt": args.source, "steamSpy": args.tag_snapshot, "vndb": args.vndb_dump, "desktop": binary,
        }.items()},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
