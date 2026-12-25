"""Compare the public LaunchBox Windows catalog to frozen titles and package labels."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
from xml.parsers import expat
from zipfile import ZipFile

from catalog_coverage import digest, exact, write_json


def rows(path):
    record_tags = {"Game", "GameAlternateName"}
    fields = {"Name", "AlternateName", "DatabaseID", "Platform", "Developer", "ReleaseType"}
    stack = []
    records = []
    data = {}
    capture = None
    text = []
    size = 0

    def start(tag, attributes):
        nonlocal capture, data, size
        stack.append(tag)
        if len(stack) > 16:
            raise ValueError("LaunchBox XML nesting exceeds bound")
        if len(stack) == 2 and tag in record_tags:
            data = {}
        if len(stack) == 3 and stack[-2] in record_tags and tag in fields:
            capture = tag
            text.clear()
            size = 0

    def content(value):
        nonlocal size
        if capture:
            size += len(value)
            if size > 4096:
                raise ValueError("LaunchBox metadata field exceeds bound")
            text.append(value)

    def end(tag):
        nonlocal capture
        if capture == tag and len(stack) == 3:
            if tag in data:
                raise ValueError("Duplicate LaunchBox field")
            data[tag] = "".join(text)
            capture = None
        if len(stack) == 2 and tag in record_tags:
            records.append((tag, data))
        stack.pop()

    def no_doctype(*_args):
        raise ValueError("LaunchBox metadata must not contain a DTD")

    parser = expat.ParserCreate("UTF-8")
    parser.StartElementHandler = start
    parser.CharacterDataHandler = content
    parser.EndElementHandler = end
    parser.StartDoctypeDeclHandler = no_doctype
    with ZipFile(path) as archive:
        member = archive.getinfo("Metadata.xml")
        if not 0 < member.file_size <= 600_000_000:
            raise ValueError("LaunchBox metadata size outside bound")
        with archive.open(member) as payload:
            while chunk := payload.read(256 * 1024):
                parser.Parse(chunk, False)
                yield from records
                records.clear()
            parser.Parse(b"", True)
            yield from records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("queue", "ledger", "compiled-review", "steam-review", "snapshot", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--additional-confirmed", type=Path)
    args = parser.parse_args()
    load = lambda path: json.loads(path.read_bytes())
    queue, ledger, compiled, steam = (load(path) for path in
                                     (args.queue, args.ledger, args.compiled_review, args.steam_review))
    confirmed = {row["position"] for row in ledger if row["confirmed"]}
    prior = {row["position"] for row in ledger if any(row["candidates"].values())}
    prior.update(row["position"] for row in (*compiled, *steam))
    later = load(args.additional_confirmed) if args.additional_confirmed else []
    confirmed.update(row["position"] for row in (*compiled, *later) if row["status"] == "corroborated")
    title_index = defaultdict(set)
    for pos, (group, original) in enumerate(zip(queue, ledger, strict=True)):
        if pos != group["position"] or pos != original["position"] or len(group["installs"]) != original["installs"]:
            raise ValueError("Ledger does not match the frozen cohort")
        title_index[group["titleKey"]].add(pos)
    for row in compiled:
        title_index[row["declaredTitle"]].add(row["position"])
    windows = {}
    matches = defaultdict(lambda: defaultdict(set))
    aliases = defaultdict(set)
    total = 0
    for tag, row in rows(args.snapshot):
        entity = row["DatabaseID"]
        if tag == "Game":
            total += 1
            if row.get("Platform") != "Windows":
                continue
            if entity in windows:
                raise ValueError("Duplicate Windows record ID")
            windows[entity] = {"developer": row.get("Developer"), "releaseType": row.get("ReleaseType")}
            for pos in title_index.get(exact(row["Name"]), ()):
                matches[pos][entity].add("title")
        else:
            for pos in title_index.get(exact(row["AlternateName"]), ()):
                aliases[pos].add(entity)
    if not windows:
        raise ValueError("No Windows records found")
    for pos, alternatives in aliases.items():
        for entity in alternatives & windows.keys():
            matches[pos][entity].add("published_alternate_name")
    review = [{"position": pos, "priorCandidate": pos in prior, "priorConfirmation": pos in confirmed,
               "candidates": [{"record": entity, "match": sorted(kinds), **windows[entity]}
                              for entity, kinds in sorted(group.items())]}
              for pos, group in sorted(matches.items())]

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(ledger[pos]["installs"] for pos in positions)}

    report = {"records": total, "windowsRecords": len(windows), "titleOrAliasCandidates": counts(matches),
              "candidateUnconfirmed": counts(matches.keys() - confirmed),
              "newTitleOrAliasLeads": counts(matches.keys() - prior - confirmed),
              "titleOnlyOrAliasCollisionGroups": counts({pos for pos, group in matches.items() if len(group) > 1}),
              "sha256": {name: digest(getattr(args, name)) for name in
                         ("queue", "ledger", "compiled_review", "steam_review", "snapshot", "additional_confirmed")
                         if getattr(args, name)}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", review)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
