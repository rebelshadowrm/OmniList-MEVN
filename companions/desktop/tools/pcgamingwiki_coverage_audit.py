"""Join a saved public category to the pinned Desktop evidence without network requests."""

import argparse
from collections import defaultdict
import json
from pathlib import Path

from catalog_coverage import digest, exact, write_json
from creator_project_audit import creator_input_coverage, load
from pcgamingwiki_category_snapshot import CATEGORY, ENDPOINT


def reconcile(audit):
    _, _, candidate, confirmed = creator_input_coverage(audit)
    projects = audit / "creator-project-review-queue/reviewed-project-references.private.json"
    confirmed.update(row["position"] for row in load(projects) if row["status"] == "corroborated_work")
    receipts = [audit / "game-update-notifier-panel-reviewed/review.private.json"]
    receipts.extend(audit / f"game-update-notifier-batch-{n:02d}-reviewed/review.private.json" for n in range(2, 10))
    for path in receipts:
        candidate.update(row["position"] for row in load(path) if row["status"] == "exact_title_and_thread_candidate")
    for path in (audit / "game-update-notifier-batch-03-reviewed/first-party-release-review.private.json",
                 audit / "game-update-notifier-batch-05-reviewed/first-party-project-review.private.json"):
        reviewed = load(path)
        confirmed.update(row["position"] for row in (reviewed if isinstance(reviewed, list) else [reviewed])
                         if row["workIdentityCorroborated"])
    proof = audit / "game-update-notifier-batches/remaining-authored-first-party-confirmations.private.json"
    confirmed.update(row["position"] for row in load(proof) if row["corroborated"])
    return candidate, confirmed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "snapshot", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    queue = args.cohort / "queue.private.json"
    groups = load(queue)
    baseline = args.audit / "game-update-notifier-batches/authored-batches-reconciliation.json"
    base = load(baseline)
    candidate, confirmed = reconcile(args.audit)

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(len(groups[pos]["installs"]) for pos in positions)}

    if (counts(range(len(groups))) != base["frozen"] or counts(candidate) != base["candidates"]
        or counts(confirmed) != base["corroborated"] or not confirmed <= candidate
        or digest(queue) != load(args.audit / "game-update-notifier-batches/summary.json")["sha256"]["queue"]):
        raise ValueError("Frozen evidence did not reconcile to the prior coverage receipt")
    source = load(args.snapshot)
    records = source["records"]
    if (source["source"] != ENDPOINT or source["category"] != CATEGORY or source["status"] != "complete"
        or len(records) != source["recordCount"] or len({row["pageid"] for row in records}) != len(records)):
        raise ValueError("Expected a complete PCGamingWiki category snapshot")
    by_title = defaultdict(list)
    for record in records:
        by_title[exact(record["title"])].append(record)
    matched = []
    for pos, group in enumerate(groups):
        if group["position"] != pos:
            raise ValueError("Invalid frozen positions")
        if pages := by_title.get(group["titleKey"]):
            matched.append({"position": pos, "publicPages": pages, "priorCandidate": pos in candidate,
                            "priorCorroborated": pos in confirmed})
    hits = {row["position"] for row in matched}
    stats = {"frozen": base["frozen"], "catalogPages": len(records), "exactTitleHits": counts(hits),
             "multiplePageHits": counts({row["position"] for row in matched if len(row["publicPages"]) > 1}),
             "previouslyCorroborated": counts(hits & confirmed), "previousCandidateOnly": counts(hits & (candidate - confirmed)),
             "previouslyUncoveredTitleLeads": counts(hits - candidate), "unconfirmedExactTitleHits": counts(hits - confirmed),
             "sha256": {"queue": digest(queue), "baseline": digest(baseline), "snapshot": digest(args.snapshot)}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", stats)
    write_json(args.output / "review.private.json", matched)
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
