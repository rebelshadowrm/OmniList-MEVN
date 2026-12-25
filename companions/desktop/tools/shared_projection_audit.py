"""Check exact provider references in an approved public OmniList game projection."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re

from catalog_coverage import digest, write_json


TARGET_FORMAT = "exact-shared-provider-reference-review"
PROJECTION_FORMAT = "omnilist.public-games.v1"
F95_PROJECTION_FORMAT = "omnilist.public-game-f95-refs.v1"
PROVIDERS = {"F95": r"[1-9][0-9]{0,15}", "VNDB": r"v[1-9][0-9]{0,15}"}


def provider_key(provider, external_id):
    if provider not in PROVIDERS or not isinstance(external_id, str) or not re.fullmatch(PROVIDERS[provider], external_id):
        raise ValueError("Invalid projected provider reference")
    return provider, external_id


def projected_refs(projection):
    if (not isinstance(projection, dict) or set(projection) != {"format", "records"}
        or not isinstance(projection["records"], list)):
        raise ValueError("Expected the approved public-game projection shape")
    for row in projection["records"]:
        if projection["format"] == F95_PROJECTION_FORMAT:
            if not isinstance(row, dict) or set(row) != {"id", "f95Ids"} or not isinstance(row["f95Ids"], list):
                raise ValueError("Expected only public game IDs and shared F95 references")
            yield row["id"], {provider_key("F95", ref) for ref in row["f95Ids"]}
        elif projection["format"] == PROJECTION_FORMAT:
            if not isinstance(row, dict) or set(row) != {"id", "title", "kind", "externalRefs"}:
                raise ValueError("Projection includes fields outside the public game projection")
            if (row["kind"] not in {"GAME", "VN", "AVN"} or not isinstance(row["title"], str)
                or not row["title"].strip() or not isinstance(row["externalRefs"], list)):
                raise ValueError("Invalid canonical game record")
            refs = set()
            for source in row["externalRefs"]:
                if set(source) != {"provider", "domain", "externalId"} or source["domain"] != "GAME":
                    raise ValueError("Projection includes fields outside the public provider reference")
                refs.add(provider_key(source["provider"], source["externalId"]))
            yield row["id"], refs


def review(pilot, projection):
    if pilot.get("format") != TARGET_FORMAT:
        raise ValueError("Expected an exact shared-reference pilot")
    targets = pilot["targets"]
    keys = [provider_key(row["provider"], row["externalId"]) for row in targets]
    if len(set(keys)) != len(keys) or len({row["position"] for row in targets}) != len(targets):
        raise ValueError("Competing references or title groups in the pilot")
    by_reference = defaultdict(set)
    references = {}
    if projection is not None:
        if not isinstance(projection, dict) or projection.get("format") not in (PROJECTION_FORMAT, F95_PROJECTION_FORMAT):
            raise ValueError("Expected the approved public-game projection shape")
        for entity, refs in projected_refs(projection):
            if (not isinstance(entity, str) or not re.fullmatch(r"[a-f0-9]{24}", entity)
                or entity in references):
                raise ValueError("Invalid or duplicate canonical game record")
            references[entity] = refs
            for reference in refs:
                by_reference[reference].add(entity)
    uses = Counter(entity for key in keys for entity in by_reference[key])
    decisions = []
    for target, key in zip(targets, keys, strict=True):
        entities = by_reference[key]
        status = "projection_unavailable" if projection is None else "not_in_projection"
        if len(entities) > 1:
            status = "competing_canonical_ids"
        elif entities:
            entity, = entities
            if uses[entity] > 1 or sum(ref[0] == key[0] for ref in references[entity]) > 1:
                status = "competing_references"
            else:
                status = "eligible_for_review"
        decisions.append({**target, "status": status, "canonicalCandidates": sorted(entities)})
    return decisions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", type=Path, required=True)
    parser.add_argument("--projection", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    pilot = json.loads(args.pilot.read_bytes())
    projection = json.loads(args.projection.read_bytes()) if args.projection else None
    rows = review(pilot, projection)
    receipt = {
        "titleGroups": len(rows), "installs": sum(row["installCount"] for row in rows),
        "statuses": dict(Counter(row["status"] for row in rows)),
        "projectionRecords": len(projection["records"]) if projection is not None else None,
        "canonicalPilotState": "blocked_missing_approved_public_projection" if projection is None else "review_required",
        "canonicalReadbacks": 0, "accountReadbacks": 0,
        "pilotSha256": digest(args.pilot),
        "projectionSha256": digest(args.projection) if args.projection else None,
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", receipt)
    write_json(args.output / "reference-review.private.json", rows)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
