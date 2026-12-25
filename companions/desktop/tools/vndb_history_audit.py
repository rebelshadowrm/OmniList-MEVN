"""Test exact-path legacy VNDB hints against the frozen queue and public dump."""

import argparse
from collections import Counter
import json
from pathlib import Path

from catalog_coverage import catalog, digest, exact, write_json
from discovery_receipt import lexical
from f95_archive_evidence import historic_references, packaged_publisher


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "legacy-dir", "vndb-dump", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue = args.cohort / "queue.private.json"
    scope = args.cohort / "scope.private.json"
    frozen = json.loads(queue.read_bytes())
    roots = [lexical(path) for path in json.loads(scope.read_bytes())["roots"]]
    prior = json.loads(args.previous.read_bytes())
    historic, files = historic_references(args.legacy_dir, frozen, "VNDB")
    stamp, labels, developers = catalog(args.vndb_dump)
    rows = []
    residual = 0
    for group, old in zip(frozen, prior, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        if old["confirmedProviderIds"] or old["vndb"]["status"] == "confirmed":
            continue
        residual += 1
        if position not in historic:
            continue
        refs = historic[position]
        previous_ids = set(old["vndb"]["ids"])
        observations = [e for install in group["installs"] for e in packaged_publisher(install, roots)]
        supported = []
        for entity in sorted(refs):
            titles = {exact(label) for _, label in labels.get(entity, ())}
            creators = {exact(name) for name in developers.get(entity, ())} - {""}
            supported.append({
                "id": entity, "existsInDump": entity in labels,
                "agreesWithFrozenTitle": group["titleKey"] in titles,
                "inPreviousCandidates": entity in previous_ids,
                "packageTitleAndCreatorAgree": any(exact(name) in titles and exact(author) in creators
                                                   for name, author, _ in observations),
            })
        status = "conflicting_archive_ids"
        if len(supported) == 1:
            [hint] = supported
            if not hint["existsInDump"]:
                status = "missing_dump_id"
            elif hint["packageTitleAndCreatorAgree"]:
                status = "material_evidence_review"
            elif hint["agreesWithFrozenTitle"] and hint["inPreviousCandidates"]:
                status = "ambiguous_with_historical_hint"
            elif old["vndb"]["status"] == "ambiguous":
                status = "historical_hint_disagrees_with_candidates"
            else:
                status = "historical_hint_without_title_agreement"
        rows.append({"position": position, "installs": len(group["installs"]), "status": status,
                     "previousCandidates": sorted(previous_ids), "hints": supported,
                     "hasSupportedPackageMetadata": bool(observations)})
    receipt = {
        "cohortTitles": len(frozen), "cohortInstalls": sum(len(row["installs"]) for row in frozen),
        "residualTitles": residual, "exactPathHintsInCohort": len(historic),
        "testedResidualTitles": len(rows), "testedResidualInstalls": sum(row["installs"] for row in rows),
        "statuses": dict(Counter(row["status"] for row in rows)),
        "rowsWithSupportedPackageMetadata": sum(row["hasSupportedPackageMetadata"] for row in rows),
        "newConfirmedProviderIds": 0, "dumpTimestamp": stamp,
        "sha256": {"queue": digest(queue), "scope": digest(scope), "previous": digest(args.previous),
                   "legacyArchives": list(files.values()), "dump": digest(args.vndb_dump)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", receipt)
    write_json(args.output / "review.private.json", rows)
    print(json.dumps({key: value for key, value in receipt.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
