"""Reconcile the frozen Desktop scan and provider reviews into a resumable ledger."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from catalog_coverage import digest, write_json
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED
from shared_projection_audit import provider_key
from vndb_release_title_audit import read_prior


def pending_reason(row, owners, position):
    refs = row["candidates"]
    if not any(refs.values()):
        return "no_candidate_in_pinned_sources"
    if row["editionReviewIds"]:
        return "edition_review"
    if any(len(ids) > 1 for ids in refs.values()):
        return "competing_candidates"
    if any(owners[(provider, entity)] - {position} for provider, ids in refs.items() for entity in ids):
        return "candidate_used_by_another_group"
    return "needs_corroboration"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "evidence-dir", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    audit = args.evidence_dir
    queue = args.cohort / "queue.private.json"
    frozen = json.loads(queue.read_bytes())
    previous = json.loads(args.previous.read_bytes())
    known, _, _, inputs = read_prior(audit, previous)
    by_position = defaultdict(set)
    for work, positions in known.items():
        for position in positions:
            by_position[position].add(provider_key("VNDB", work))
    for directory, filename in (
        ("vndb-release-titles", "release-title-review.private.json"),
        ("vndb-build-name", "release-title-review.private.json"),
        ("vndb-spacing", "review.private.json"),
    ):
        source = inputs[directory] = audit / directory / filename
        for row in json.loads(source.read_bytes()):
            if row["status"] == "confirmed":
                by_position[row["position"]].add(provider_key("VNDB", row["work"]))
    full_pilot = json.loads(inputs["canonicalPilot"].read_bytes())["targets"]
    for entry in full_pilot:
        if len(frozen[entry["position"]]["installs"]) != entry["installCount"]:
            raise ValueError("F95 pilot install count differs from the frozen queue")
        by_position[entry["position"]].add(provider_key(entry["provider"], entry["externalId"]))
    owners = defaultdict(set)
    for position, refs in by_position.items():
        if not 0 <= position < len(frozen) or len({provider for provider, _ in refs}) != len(refs):
            raise ValueError("Competing confirmed references for one frozen group")
        for ref in refs:
            owners[ref].add(position)
    if any(len(positions) > 1 for positions in owners.values()):
        raise ValueError("Confirmed reference appears on several frozen groups")
    db = (args.cohort / "profile/library.sqlite3").resolve(strict=True)
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as conn:
        detected = {id_: lexical(path) for id_, path in conn.execute("SELECT id, path FROM installation WHERE available")}
    inventory = {}
    ledger = []
    for position, (group, old) in enumerate(zip(frozen, previous, strict=True)):
        if (group["position"] != position or old["position"] != position
            or len(group["installs"]) != old["installations"]):
            raise ValueError("Provider receipt does not match the frozen cohort")
        refs = by_position[position]
        proposed = {"F95": set(old["candidates"]), "VNDB": set(old["vndb"]["ids"])}
        confirmed = dict(refs)
        for provider, work in refs:
            proposed[provider].add(work)
        for install in group["installs"]:
            path = lexical(install["path"])
            id_ = install["installation"]
            if id_ in inventory:
                raise ValueError("Frozen install token repeats")
            inventory[id_] = path
        row = {"position": position, "installs": len(group["installs"]), "confirmed": confirmed,
               "candidates": {provider: sorted(ids) for provider, ids in proposed.items()},
               "editionReviewIds": old["editionReviewIds"], "declaredTitle": all(
                   install["titleSource"] in DECLARED for install in group["installs"])}
        row["status"] = "provider_confirmed" if refs else pending_reason(row, owners, position)
        ledger.append(row)
    if inventory != detected or len(set(inventory.values())) != len(inventory):
        raise ValueError("Frozen install paths differ from the disposable Desktop observations")

    def counts(rows):
        rows = list(rows)
        return {"titleGroups": len(rows), "installs": sum(row["installs"] for row in rows)}

    shortlist = sorted((row for row in ledger if row["status"] == "needs_corroboration" and row["declaredTitle"]),
                       key=lambda row: (-sum(bool(ids) for ids in row["candidates"].values()), row["position"]))[:12]
    inputs.update({"queue": queue, "previous": args.previous, "desktopProfile": db,
                   "latestCoverage": audit / "vndb-spacing/summary.json",
                   "independentDetection": audit / "verified/summary.json",
                   "supplementalDetection": audit / "vetted-detection-kirikiri.json",
                   "supplementalIdentity": audit / "supplemental-identities/summary.json",
                   "pilotGate": audit / "canonical-projection-gate/summary.json",
                   "firstPilot": audit / "creator-homes/canonical-pilot.private.json"})
    report = {
        "frozen": counts(ledger), "desktopProfileInstallPathsVerified": len(inventory),
        "statuses": {status: counts(row for row in ledger if row["status"] == status)
                     for status in sorted({row["status"] for row in ledger})},
        "candidate": counts(row for row in ledger if any(row["candidates"].values())),
        "anyConfirmed": counts(row for row in ledger if row["confirmed"]),
        "vndb": counts(row for row in ledger if "VNDB" in row["confirmed"]),
        "f95": counts(row for row in ledger if "F95" in row["confirmed"]),
        "both": counts(row for row in ledger if len(row["confirmed"]) == 2),
        "confirmedProviderReferencesAssignedToMultipleGroups": 0,
        "nextPackageEvidenceBatch": counts(shortlist),
        "sha256": {key: digest(path) for key, path in inputs.items()},
    }
    prior_summary = json.loads(inputs["latestCoverage"].read_bytes())
    for key, old_key in (("frozen", "frozen"), ("candidate", "candidates"), ("anyConfirmed", "anyAfter"),
                         ("vndb", "vndbAfter"), ("f95", "f95")):
        if report[key] != prior_summary[old_key]:
            raise ValueError("Reconciled counts disagree with the latest evidence")
    independent = json.loads(inputs["independentDetection"].read_bytes())
    supplemental = json.loads(inputs["supplementalDetection"].read_bytes())
    identities = json.loads(inputs["supplementalIdentity"].read_bytes())
    if independent["inputs"]["frozenSha256"] != report["sha256"]["queue"]:
        raise ValueError("Independent detection receipt belongs to another cohort")
    if (supplemental["frozenTitles"], supplemental["frozenInstalls"]) != (
        report["frozen"]["titleGroups"], report["frozen"]["installs"]
    ) or supplemental["afterDetected"] != identities["supplementalInstalls"]:
        raise ValueError("Supplemental receipts disagree")
    report["independentlyVettedFrozenInstalls"] = independent["priorReplay"]["nestedPositivesDetected"]
    report["independentlyVettedSupplementalInstalls"] = supplemental["afterDetected"]
    report["supplementalInstallsWithProviderIdentity"] = identities["supplementalWithProviderIdentity"]
    gate = json.loads(inputs["pilotGate"].read_bytes())
    if gate["pilotSha256"] != report["sha256"]["firstPilot"]:
        raise ValueError("Canonical gate points to another pilot")
    first = json.loads(inputs["firstPilot"].read_bytes())["targets"]
    if any((entry["provider"], entry["externalId"]) not in by_position[entry["position"]] for entry in first):
        raise ValueError("Canonical pilot includes an uncorroborated reference")
    report["canonicalPilotStatus"] = gate["statuses"]
    report["canonicalReadbacks"] = gate["canonicalReadbacks"]
    report["accountReadbacks"] = gate["accountReadbacks"]
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "ledger.private.json", ledger)
    write_json(args.output / "next-package-evidence.private.json", shortlist)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
