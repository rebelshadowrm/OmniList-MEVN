"""Compare released PC catalog records and independent numeric IGDB references."""

import argparse
from collections import Counter, defaultdict
import csv
import hashlib
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from catalog_coverage import compact, digest, exact, write_json
from f95_archive_evidence import DISTINCT_EDITION
from launcher_scope_audit import local_path
from rawg_snapshot_audit import desktop_evidence, package_credit, prior_coverage


CSV_MD5 = "2947c5f7568c77cd968414e2c6d57eb0"


def public_ids(path):
    if not 0 < path.stat().st_size <= 26_000_000:
        raise ValueError("Wikidata data exceeds the read bound")
    by_id = defaultdict(list)
    response = json.loads(path.read_bytes())
    fields = {"item", "id", "title", "developer", "vndb"}
    rows = response["results"]["bindings"]
    if set(response["head"]["vars"]) != fields or len(rows) > 25_000:
        raise ValueError("Expected bounded results from the pinned numeric ID query")
    for binding in rows:
        row = {field: binding.get(field, {}).get("value", "") for field in fields}
        if re.fullmatch(r"[1-9][0-9]{0,11}", row["id"]):
            by_id[row["id"]].append(row)
    return by_id


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "snapshot", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--public-id-snapshot", type=Path)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    load = lambda path: json.loads(path.read_bytes())
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    groups, cfg = load(queue), load(scope)
    roots, exclusions = [[local_path(path) for path in cfg[k]] for k in ("roots", "exclusions")]
    if None in roots or None in exclusions:
        raise ValueError("Expected local Windows package scope")
    compiled_root = "compiled-options-rollback-dictionaries"
    ledger, compiled, extra, steam, launchbox = (load(args.audit / f"{name}.private.json") for name in (
        "cohort-ledger/ledger", f"{compiled_root}/review", f"{compiled_root}/prior-additional-confirmations",
        "steam-catalog-verified/review", "launchbox-windows-snapshot/review"))
    prior, confirmed = prior_coverage(ledger, compiled, extra, steam, launchbox)
    prior.update(row["position"] for row in load(args.audit / "rawg-desktop-reviewed/review.private.json"))
    bangumi = args.audit / "bangumi-alias-memo-replayed"
    for row in load(bangumi / "review.private.json"):
        if any(match["explicitPc"] for match in row["officialSubjects"].values()):
            prior.add(row["position"])
        if row["localOutcome"] == "provider_work_corroborated":
            confirmed.add(row["position"])

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(len(groups[pos]["installs"]) for pos in positions)}

    baseline = load(bangumi / "summary.json")
    if (counts(prior) != baseline["candidateAfter"] or counts(confirmed) != baseline["confirmedAfter"]
        or digest(queue) != baseline["sha256"]["queue"] or digest(scope) != baseline["sha256"]["scope"]
        or digest(args.desktop_cli) != baseline["sha256"]["desktop"]):
        raise ValueError("Baseline evidence does not match the frozen queue and Desktop")
    title_index = defaultdict(set)
    for pos, (group, row) in enumerate(zip(groups, ledger, strict=True)):
        if pos != group["position"] or pos != row["position"] or len(group["installs"]) != row["installs"]:
            raise ValueError("Unaligned frozen positions")
        title_index[group["titleKey"]].add(pos)
    for row in compiled:
        title_index[row["declaredTitle"]].add(row["position"])
    if not 0 < args.snapshot.stat().st_size <= 32_000_000:
        raise ValueError("PlayMyData file exceeds the read bound")
    with args.snapshot.open("rb") as stream:
        if hashlib.file_digest(stream, "md5").hexdigest() != CSV_MD5:
            raise ValueError("Unexpected PlayMyData PC publication checksum")
    matches = defaultdict(lambda: defaultdict(set))
    total = windows = 0
    with args.snapshot.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            total += 1
            if total > 100_000:
                raise ValueError("PlayMyData row bound exceeded")
            if 6 not in json.loads(row["platforms"]):
                continue
            windows += 1
            title = exact(row["name"])
            for pos in title_index.get(title, ()):
                entity = row["id"]
                if not re.fullmatch(r"[1-9][0-9]{0,11}", entity):
                    raise ValueError("Invalid published IGDB numeric identifier")
                matches[pos][entity].add(title)
    wikidata = public_ids(args.public_id_snapshot) if args.public_id_snapshot else {}
    owners = Counter(entity for hits in matches.values() for entity in hits)
    results = []
    added_confirmation = set()
    with TemporaryDirectory(prefix="omnilist-playmydata-") as profile:
        for pos, hits in sorted(matches.items()):
            item = {"position": pos, "matches": {key: sorted(values) for key, values in hits.items()},
                    "status": "already_corroborated", "previousCandidate": pos in prior}
            results.append(item)
            if pos in confirmed:
                continue
            if len(hits) != 1 or any(len(fields) != 1 or owners[entity] != 1 for entity, fields in hits.items()):
                item["status"] = "competing_catalog_id_or_title"
                continue
            entity, titles = next(iter(hits.items()))
            title, = titles
            if len(compact(title)) < 8 or DISTINCT_EDITION.search(title) or ledger[pos]["editionReviewIds"]:
                item["status"] = "short_title_or_edition_review"
                continue
            source = wikidata.get(entity, ())
            consistent = {row["item"] for row in source if exact(row["title"]) == title}
            entity_ids = {row["item"] for row in source}
            item["publicNumericCrossReferences"] = sorted(consistent)
            creators = {exact(row["developer"]) for row in source if row["item"] in consistent and row["developer"]}
            if pos not in prior or len(consistent) == len(entity_ids) == 1 and creators:
                item["desktopEvidence"] = desktop_evidence(groups[pos], title, args.desktop_cli, Path(profile),
                                                          roots, exclusions)
            if len(consistent) != 1 or consistent != entity_ids or not creators:
                item["status"] = "no_unique_public_numeric_reference_with_creator"
                continue
            local = [package_credit(install, title, roots, exclusions) for install in groups[pos]["installs"]]
            if not any(local) or any(credit != creators for credit in local):
                item["status"] = "package_creator_unverified"
            elif set(item.get("desktopEvidence", ())) != {"authored_title_and_launcher_agree"}:
                item["status"] = "package_authored_title_or_launcher_unverified"
            else:
                item["status"] = "provider_work_corroborated"
                added_confirmation.add(pos)
    after, confirmed_after = prior | matches.keys(), confirmed | added_confirmation
    report = {"frozen": counts(set(range(len(groups)))), "publicPcRows": total, "windowsRows": windows,
              "catalogExactMatches": counts(matches), "newCandidates": counts(matches.keys() - prior),
              "unconfirmedExactMatches": counts(matches.keys() - confirmed),
              "corroboratedWorkAdds": counts(added_confirmation), "candidateAfter": counts(after),
              "confirmedAfter": counts(confirmed_after), "unverifiedCandidates": counts(after - confirmed_after),
              "noCandidate": counts(set(range(len(groups))) - after),
              "statuses": dict(Counter(row["status"] for row in results)),
              "newCandidateDesktopEvidence": dict(Counter(status for row in results if not row["previousCandidate"]
                                                         for status in row.get("desktopEvidence", ()))),
              "publicNumericIdSnapshotAvailable": args.public_id_snapshot is not None,
              "publicNumericIds": len(wikidata),
              "sha256": {name: digest(path) for name, path in (
                  ("queue", queue), ("scope", scope), ("desktop", args.desktop_cli), ("snapshot", args.snapshot),
                  ("publicIdSnapshot", args.public_id_snapshot)) if path is not None}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
