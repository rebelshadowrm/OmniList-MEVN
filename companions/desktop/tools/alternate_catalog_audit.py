"""Join fixed public snapshots offline and replay the archived-title correction."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import tempfile
from xml.etree import ElementTree

from catalog_coverage import digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import compare_vndb, ordinary
from package_reference_audit import reference


ARCHIVED_TITLE = "RPA options.rpy config.name"


def wikidata_index(path):
    records = json.loads(path.read_bytes())["results"]["bindings"]
    if len(records) >= 10_000:
        raise ValueError("Public Wikidata snapshot reached its row cap")
    index = defaultdict(lambda: defaultdict(set))
    for row in records:
        item = row["item"]["value"].removeprefix("http://www.wikidata.org/entity/")
        if not re.fullmatch(r"Q[1-9][0-9]*", item):
            raise ValueError("Unexpected Wikidata item reference")
        ids = index[exact(row["title"]["value"])][item]
        vndb = row.get("vndb", {}).get("value", "")
        if re.fullmatch(r"v[1-9][0-9]*", vndb):
            ids.add(vndb)
    return index


def itch_index(paths):
    index = defaultdict(set)
    for path in paths:
        for item in ElementTree.parse(path).findall("./channel/item"):
            link = reference(item.findtext("link") or "")
            title = item.findtext("plainTitle") or item.findtext("title")
            if title and link and link[0] == "itch":
                index[exact(title)].add(link[1])
    return index


def verify_archived_title(binary, home, group, roots, excluded):
    for install in group["installs"]:
        path = Path(install["path"])
        key = lexical(path) + "\\"
        if (not path.is_absolute() or ".." in path.parts or not key.startswith(roots) or key in roots
            or key.startswith(excluded) or not ordinary(path) or not path.is_dir()):
            return False
        row = cli(binary, home, "detect", path=str(path))
        if (not row or row["titleSource"] != ARCHIVED_TITLE or install["titleSource"] != ARCHIVED_TITLE
            or exact(row["title"]) != group["titleKey"] or exact(install["title"]) != group["titleKey"]):
            return False
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "f95-credit", "vndb-dump", "snapshots", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    binary = args.desktop_cli.resolve(strict=True)
    queue = args.cohort / "queue.private.json"
    scope = args.cohort / "scope.private.json"
    frozen = json.loads(queue.read_bytes())
    configured = json.loads(scope.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configured["roots"])
    excluded = tuple(lexical(path) + "\\" for path in configured["exclusions"])
    baseline = json.loads(args.previous.read_bytes())
    credit = {r["position"]: r["id"] for r in json.loads(args.f95_credit.read_bytes())}
    f95 = {r["position"] for r in baseline if r["confirmedProviderIds"]} | credit.keys()
    wikidata = args.snapshots / "wikidata.json"
    itch_feeds = [args.snapshots / f"itch-{edition}.xml" for edition in ("visual-novel", "renpy")]
    wikidata_titles, itch_titles = wikidata_index(wikidata), itch_index(itch_feeds)
    updated = [{**row, "confirmedProviderIds": row["confirmedProviderIds"] + [credit[row["position"]]]}
               if row["position"] in credit else {**row} for row in baseline]
    replay = compare_vndb(frozen, updated, args.vndb_dump)
    changes = []
    candidates = []
    stats = Counter()
    with tempfile.TemporaryDirectory(prefix="omnilist-archived-title-") as tmp:
        for group, old, revised in zip(frozen, baseline, updated, strict=True):
            position = group["position"]
            size = len(group["installs"])
            if position != old["position"] or size != old["installations"]:
                raise ValueError("Provider receipt does not match the frozen cohort")
            before = old["vndb"]
            after = revised["vndb"]
            if before != after:
                if before["status"] == "confirmed" or after["status"] != "confirmed" or len(after["ids"]) != 1:
                    raise ValueError("Unexpected change from the archived declaration rule")
                if not verify_archived_title(binary, Path(tmp), group, roots, excluded):
                    raise ValueError(f"Current Desktop evidence disagrees at frozen position {position}")
                changes.append({"position": position, "before": before, "after": after, "installs": size,
                                "titleSource": ARCHIVED_TITLE})
            wd = wikidata_titles.get(group["titleKey"], {})
            itch = itch_titles.get(group["titleKey"], ())
            residual = before["status"] != "confirmed" and position not in f95
            if wd or itch:
                candidates.append({
                    "position": position, "installs": size,
                    "wikidata": {entity: sorted(ids) for entity, ids in sorted(wd.items())},
                    "itch": sorted(itch), "priorVndb": before, "currentVndb": after,
                })
            stats["wikidataExactTitles"] += bool(wd)
            stats["wikidataExactInstalls"] += size if wd else 0
            stats["wikidataPreviouslyUnresolvedTitles"] += bool(wd and residual)
            stats["wikidataStillUnresolvedTitles"] += bool(wd and after["status"] != "confirmed" and position not in f95)
            stats["itchExactTitles"] += bool(itch)
            stats["vndbBeforeTitles"] += before["status"] == "confirmed"
            stats["vndbBeforeInstalls"] += size if before["status"] == "confirmed" else 0
            stats["providerCandidateTitles"] += bool(after["ids"] or revised["candidates"])
            stats["providerCandidateInstalls"] += size if after["ids"] or revised["candidates"] else 0
            stats["anyConfirmedProviderTitles"] += after["status"] == "confirmed" or position in f95
            stats["anyConfirmedProviderInstalls"] += size if after["status"] == "confirmed" or position in f95 else 0
    stats["wikidataPublicItems"] = len({item for entries in wikidata_titles.values() for item in entries})
    stats["itchPublicPages"] = len({entity for ids in itch_titles.values() for entity in ids})
    stats["f95ConfirmedTitles"] = len(f95)
    stats["f95ConfirmedInstalls"] = sum(row["installations"] for row in baseline if row["position"] in f95)
    receipt = {
        "cohortTitles": len(frozen), "cohortInstalls": sum(len(row["installs"]) for row in frozen),
        "counts": dict(stats), "vndbAfter": replay, "desktopValidatedChanges": len(changes),
        "sha256": {path.name: digest(path) for path in (queue, scope, args.previous, args.f95_credit,
                                                       args.vndb_dump, binary, wikidata, *itch_feeds)},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", receipt)
    write_json(args.output / "vndb-changes.private.json", changes)
    write_json(args.output / "alternate-candidates.private.json", candidates)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
