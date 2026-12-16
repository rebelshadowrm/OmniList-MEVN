"""Compare published itch.io metadata to the frozen title cohort offline."""

import argparse
from collections import defaultdict
import csv
import json
from pathlib import Path

from catalog_coverage import digest, exact, write_json
from launcher_scope_audit import public_store_release_links
from package_reference_audit import reference


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("queue", "ledger", "compiled-review", "steam-review", "vndb-dump", "snapshot", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--additional-confirmed", action="append", type=Path, default=[])
    args = parser.parse_args()
    load = lambda path: json.loads(path.read_bytes())
    frozen, ledger, compiled, steam = (load(path) for path in (args.queue, args.ledger, args.compiled_review,
                                                              args.steam_review))
    candidates = {row["position"] for row in ledger if any(row["candidates"].values())}
    candidates.update(row["position"] for row in (*compiled, *steam))
    confirmed = {row["position"] for row in ledger if row["confirmed"]}
    for review in (compiled, *(load(path) for path in args.additional_confirmed)):
        confirmed.update(row["position"] for row in review if row["status"] == "corroborated")

    title_index = defaultdict(set)
    for pos, (group, before) in enumerate(zip(frozen, ledger, strict=True)):
        if group["position"] != pos or before["position"] != pos or len(group["installs"]) != before["installs"]:
            raise ValueError("Ledger does not match frozen cohort")
        title_index[group["titleKey"]].add(pos)
    for row in compiled:
        title_index[row["declaredTitle"]].add(row["position"])

    if args.snapshot.stat().st_size > 20_000_000:
        raise ValueError("Metadata snapshot exceeds bound")
    candidate_urls = defaultdict(set)
    with args.snapshot.open(encoding="utf-8-sig", newline="") as handle:
        rows = csv.DictReader(handle)
        if not {"title", "url", "author"} <= set(rows.fieldnames or ()):
            raise ValueError("Expected public itch.io metadata columns")
        count = public = credited = 0
        for row in rows:
            count += 1
            if (ref := reference(row["url"])) and ref[0] == "itch":
                public += 1
                credited += bool(row["author"].strip())
                for pos in title_index.get(exact(row["title"]), ()):
                    candidate_urls[pos].add(ref[1])
    if not public:
        raise ValueError("Snapshot contains no supported public itch.io references")
    links = public_store_release_links(args.vndb_dump, "itch", set().union(*candidate_urls.values()))
    evidence = []
    for pos, urls in sorted(candidate_urls.items()):
        urls_to_works = {url: sorted(links.get(url, ())) for url in sorted(urls)}
        evidence.append({"position": pos, "parentConfirmed": pos in confirmed,
                         "previousCandidate": pos in candidates, "urlsAndVndbReleaseWorks": urls_to_works})
    found = candidate_urls.keys()

    def count_scope(positions):
        return {"titleGroups": len(positions), "installs": sum(ledger[pos]["installs"] for pos in positions)}

    report = {"metadataRows": count, "publicStoreReferences": public, "rowsWithCreatorCredit": credited,
              "exactTitleHits": count_scope(found), "unconfirmedExactTitleHits": count_scope(found - confirmed),
              "newCandidateGroups": count_scope(found - candidates - confirmed),
              "withReleaseCrossReference": count_scope({row["position"] for row in evidence
                                                        if any(row["urlsAndVndbReleaseWorks"].values())}),
              "unconfirmedWithReleaseCrossReference": count_scope({
                  row["position"] for row in evidence
                  if not row["parentConfirmed"] and any(row["urlsAndVndbReleaseWorks"].values())}),
              "sha256": {name: digest(getattr(args, name)) for name in
                         ("queue", "ledger", "compiled_review", "steam_review", "vndb_dump", "snapshot")},
              "otherConfirmationHashes": [digest(path) for path in args.additional_confirmed]}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", evidence)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
