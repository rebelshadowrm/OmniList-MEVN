"""Join the public IFDB games export to frozen titles without running the SQL."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
from zipfile import ZipFile

from catalog_coverage import digest, exact, write_json


HEADER = b"INSERT INTO `games` VALUES\n"
FIELD = re.compile(rb"'((?:[^'\\]|\\.)*)'|(NULL|-?[0-9]+)")
ESCAPES = {ord(source): target for source, target in
           zip("0bnrtZ", (0, 8, 10, 13, 9, 26), strict=True)}


def read_row(line):
    if not line.startswith(b"("):
        raise ValueError("Unexpected IFDB game row")
    offset = 1
    values = []
    while match := FIELD.match(line, offset):
        raw, scalar = match.groups()
        if len(values) in {0, 1, 2, 10}:
            if raw is None:
                values.append(None if scalar == b"NULL" else scalar.decode("ascii"))
            else:
                values.append(re.sub(rb"\\(.)", lambda token: bytes([ESCAPES.get(token[1][0], token[1][0])]),
                                     raw).decode("utf-8"))
        else:
            values.append(None)
        offset = match.end()
        if line[offset:offset + 1] != b",":
            break
        offset += 1
    if len(values) != 27 or line[offset:] not in (b"),\n", b");\n"):
        raise ValueError("Unexpected IFDB games table format")
    return tuple(values[index] for index in (0, 1, 2, 10))


def game_records(path):
    with ZipFile(path) as archive:
        member = archive.getinfo("ifdb-archive.sql")
        if member.file_size > 160 * 1024 * 1024:
            raise ValueError("IFDB archive exceeds bound")
        with archive.open(member) as sql:
            in_games = False
            for line in iter(lambda: sql.readline(1024 * 1024 + 1), b""):
                if len(line) > 1024 * 1024:
                    raise ValueError("IFDB export line exceeds bound")
                if line == HEADER:
                    in_games = True
                elif in_games:
                    yield read_row(line)
                    in_games = not line.endswith(b");\n")
            if in_games:
                raise ValueError("Incomplete IFDB games table")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "compiled-run", "ledger", "steam-review", "archive", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue = args.cohort / "queue.private.json"
    frozen = json.loads(queue.read_bytes())
    compiled_path = args.compiled_run / "review.private.json"
    compiled = json.loads(compiled_path.read_bytes())
    ledger = json.loads(args.ledger.read_bytes())
    steam = json.loads(args.steam_review.read_bytes())
    known = {row["position"] for row in ledger if row["confirmed"]}
    known.update(row["position"] for row in compiled if row["status"] == "corroborated")
    prior_candidates = {row["position"] for row in ledger if any(row["candidates"].values())}
    prior_candidates.update(row["position"] for row in (*steam, *compiled))
    titles = defaultdict(set)
    for position, (group, row) in enumerate(zip(frozen, ledger, strict=True)):
        if position != group["position"] or position != row["position"] or len(group["installs"]) != row["installs"]:
            raise ValueError("Ledger does not match the frozen cohort")
        titles[group["titleKey"]].add(position)
    for row in compiled:
        titles[row["declaredTitle"]].add(row["position"])

    matches = defaultdict(list)
    records = 0
    for tuid, title, author, system in game_records(args.archive):
        records += 1
        for position in sorted(titles.get(exact(title), ())):
            matches[position].append({"tuid": tuid, "author": author, "system": system})
    if not records:
        raise ValueError("IFDB export projected no game rows")
    review = []
    for position, records_for_title in sorted(matches.items()):
        engine = {exact(install["engine"]) for install in frozen[position]["installs"]}
        compatible = [row["tuid"] for row in records_for_title if exact(row["system"] or "") in engine]
        review.append({"position": position, "alreadyConfirmed": position in known,
                       "previousCandidate": position in prior_candidates,
                       "exactTitleRecords": records_for_title, "exactEngineAgreement": sorted(compatible),
                       "explicitEngineDisagreement": not compatible and all(row["system"] for row in records_for_title)})

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(ledger[pos]["installs"] for pos in positions)}

    new = matches.keys() - known - prior_candidates
    overlap = {row["position"] for row in review if row["exactEngineAgreement"]}
    report = {"frozen": count(range(len(frozen))), "ifdbGameRecords": records,
              "exactTitleMatches": count(matches), "previouslyUnverified": count(matches.keys() - known),
              "previouslyNoCandidateOrConfirmation": count(new),
              "newTitleHitsWithEngineDisagreement": count({row["position"] for row in review
                                                          if row["position"] in new and row["explicitEngineDisagreement"]}),
              "exactTitleAndEngine": count(overlap), "exactTitleAndEnginePreviouslyUnverified": count(overlap - known),
              "competingExactTitles": count({position for position, hits in matches.items() if len(hits) > 1}),
              "candidateCoverageBefore": count(prior_candidates), "confirmedCoverageBefore": count(known),
              "sha256": {name: digest(path) for name, path in {
                  "queue": queue, "ledger": args.ledger, "steam": args.steam_review,
                  "compiled": compiled_path, "archive": args.archive}.items()}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", review)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
