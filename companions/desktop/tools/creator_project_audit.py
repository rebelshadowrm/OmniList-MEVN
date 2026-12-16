"""Prepare a bounded private review queue for official creator-project references."""

import argparse
from collections import Counter
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import compact, digest, write_json
from f95_archive_evidence import DECLARED, DISTINCT_EDITION
from launcher_scope_audit import local_path
from rawg_snapshot_audit import desktop_evidence, package_credit, prior_coverage


def load(path):
    return json.loads(path.read_bytes())


def creator_input_coverage(audit):
    public_playmydata = audit / "playmydata-id-reviewed"
    prior_stages = ("cohort-ledger/ledger", "compiled-options-rollback-dictionaries/review",
                    "compiled-options-rollback-dictionaries/prior-additional-confirmations",
                    "steam-catalog-verified/review", "launchbox-windows-snapshot/review")
    ledger, compiled, extra, steam, launchbox = [load(audit / f"{name}.private.json") for name in prior_stages]
    candidate, confirmed = prior_coverage(ledger, compiled, extra, steam, launchbox)
    candidate.update(row["position"] for row in load(audit / "rawg-desktop-reviewed/review.private.json"))
    candidate.update(row["position"] for row in load(public_playmydata / "review.private.json"))
    for row in load(audit / "bangumi-alias-memo-replayed/review.private.json"):
        if any(subject["explicitPc"] for subject in row["officialSubjects"].values()):
            candidate.add(row["position"])
        if row["localOutcome"] == "provider_work_corroborated":
            confirmed.add(row["position"])
    confirmed.add(load(public_playmydata / "creator-project-confirmed.private.json")["position"])
    return ledger, compiled, candidate, confirmed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    public_playmydata = args.audit / "playmydata-id-reviewed"
    baseline = load(public_playmydata / "cohort-reconciliation.json")
    ledger, _, candidate, confirmed = creator_input_coverage(args.audit)
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    groups, cfg = load(queue), load(scope)
    roots, skips = [[local_path(path) for path in cfg[name]] for name in ("roots", "exclusions")]
    if None in roots or None in skips:
        raise ValueError("Expected a frozen Windows scope")

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(len(groups[pos]["installs"]) for pos in positions)}

    catalog_inputs = load(public_playmydata / "summary.json")["sha256"]
    if (counts(candidate) != baseline["candidates"] or counts(confirmed) != baseline["corroborated"]
        or any(digest(path) != catalog_inputs[name] for name, path in (
            ("queue", queue), ("scope", scope), ("desktop", args.desktop_cli)))):
        raise ValueError("Working evidence does not reproduce the frozen cohort")
    possible = []
    for pos, (group, reference) in enumerate(zip(groups, ledger, strict=True)):
        if group["position"] != pos or reference["position"] != pos or len(group["installs"]) != reference["installs"]:
            raise ValueError("Ledger and frozen group do not align")
        title = group["titleKey"]
        if (pos in candidate - confirmed and len(compact(title)) >= 8 and not DISTINCT_EDITION.search(title)
            and not reference["editionReviewIds"] and all(i["titleSource"] in DECLARED for i in group["installs"])):
            possible.append(pos)
    if len(possible) > 60:
        raise ValueError("Expected a bounded authored-title review")
    outcomes = []
    with TemporaryDirectory(prefix="omnilist-project-review-") as profile:
        for pos in possible:
            group = groups[pos]
            title = group["titleKey"]
            credits = [package_credit(install, title, roots, skips, archived=True) for install in group["installs"]]
            row = {"position": pos, "creator": None, "desktop": []}
            if not any(credits):
                row["status"] = "no_package_creator"
            elif len(credits[0]) != 1 or any(credit != credits[0] for credit in credits):
                row["status"] = "creator_missing_or_conflicting_across_copies"
            else:
                row["creator"], = credits[0]
                row["desktop"] = desktop_evidence(group, title, args.desktop_cli, Path(profile), roots, skips)
                row["status"] = ("ready_for_public_title_lookup" if set(row["desktop"]) == {"authored_title_and_launcher_agree"}
                                 else "desktop_title_or_launcher_unverified")
            outcomes.append(row)
    ready = [row for row in outcomes if row["status"] == "ready_for_public_title_lookup"]
    report = {"frozen": counts(set(range(len(groups)))), "priorCandidateGroups": counts(candidate),
              "priorCorroboratedGroups": counts(confirmed), "eligible": counts(possible),
              "readyForPublicTitleLookup": counts([row["position"] for row in ready]),
              "reasons": dict(Counter(row["status"] for row in outcomes)),
              "sha256": {name: digest(path) for name, path in (("queue", queue), ("scope", scope),
                  ("desktop", args.desktop_cli), ("baseline", public_playmydata / "cohort-reconciliation.json"))}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", outcomes)
    write_json(args.output / "public-title-review-queue.private.json", ready)
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
