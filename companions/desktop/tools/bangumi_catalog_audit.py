"""Compare the public Bangumi subject archive and TuiHub crosswalk to frozen titles."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from catalog_coverage import compact, digest, exact, write_json
from f95_archive_evidence import DISTINCT_EDITION
from launcher_scope_audit import local_path
from rawg_snapshot_audit import PLACEHOLDERS, desktop_evidence, package_credit, prior_coverage


ARCHIVE_SIZE = 463_863_796
MEMBERS = {
    "subject.jsonlines": (0, 303_729_285, 1_033_383_073, 774_555_002),
    "person.jsonlines": (303_729_285, 323_749_821, 74_864_250, 2_960_059_502),
    "subject-persons.jsonlines": (444_194_703, 458_176_563, 161_330_462, 2_937_526_667),
}
DEVELOPER_POSITION = 1001
ROW_LIMIT = 8_000_000
DEVELOPERS = re.compile(r"(?m)^[ \t]*\|[ \t]*(?:开发|开发商|游戏开发|制作)[ \t]*=[ \t]*([^\r\n{}|]{1,240})$")
PLATFORM = re.compile(r"(?m)^[ \t]*\|[ \t]*(?:平台|游戏平台)[ \t]*=[ \t]*(\{[^}]{0,8192}\}|[^\r\n]{0,1024})")
WINDOWS = re.compile(r"(?i)(?<![\w-])(?:pc|windows)(?![\w-])")
ALIAS_FIELD = re.compile(r"(?m)^[ \t]*\|[ \t]*别名[ \t]*=[ \t]*(\{[^{}]{0,8192}\}|[^\r\n{}]{1,240})[ \t]*\r?$")
ALIAS_ITEM = re.compile(r"[ \t]*\[(?:[^|\r\n]{1,48}\|)?([^|\r\n]{1,240})\][ \t]*")


def published_aliases(wiki):
    aliases = set()
    for field in ALIAS_FIELD.findall(wiki):
        if field.startswith("{"):
            values = [match[1] for line in field[1:-1].splitlines() if (match := ALIAS_ITEM.fullmatch(line))]
        else:
            values = [field]
        aliases.update(exact(value) for value in values if value.strip())
    return aliases


class CatalogMemberZip:
    """Provide the ZIP member and central directory downloaded by public byte ranges."""

    def __init__(self, member, tail, start, end):
        self.member = member
        self.start, self.end = start, end
        self.tail = tail.read()
        if member.seek(0, 2) != end - start or len(self.tail) != 65_557:
            raise ValueError("Incomplete Bangumi archive ranges")
        self.position = 0

    def seek(self, offset, whence=0):
        base = (0, self.position, ARCHIVE_SIZE)[whence]
        self.position = base + offset
        if not 0 <= self.position <= ARCHIVE_SIZE:
            raise ValueError("Seek outside Bangumi archive")
        return self.position

    def tell(self):
        return self.position

    def seekable(self):
        return True

    def read(self, count=-1):
        end = ARCHIVE_SIZE if count == -1 else min(self.position + count, ARCHIVE_SIZE)
        start = self.position
        if self.start <= start and end <= self.end:
            self.member.seek(start - self.start)
            data = self.member.read(end - start)
        elif start >= (tail_start := ARCHIVE_SIZE - len(self.tail)):
            data = self.tail[start - tail_start:end - tail_start]
        else:
            raise ValueError("Read outside the retained public ranges")
        self.position += len(data)
        return data


def catalog_rows(name, member, tail):
    start, end, size, crc = MEMBERS[name]
    with member.open("rb") as prefix, tail.open("rb") as suffix, \
            ZipFile(CatalogMemberZip(prefix, suffix, start, end)) as archive:
        info = archive.getinfo(name)
        if info.header_offset != start or info.file_size != size or info.CRC != crc:
            raise ValueError("Bangumi archive does not match the pinned member")
        with archive.open(info) as data:
            while raw := data.readline(ROW_LIMIT + 1):
                if len(raw) > ROW_LIMIT:
                    raise ValueError("Bangumi subject row exceeds the read bound")
                yield raw


def official_developers(subjects, people, staff, tail):
    ids = defaultdict(set)
    for raw in catalog_rows("subject-persons.jsonlines", staff, tail):
        if b'"position":1001' not in raw:
            continue
        row = json.loads(raw)
        subject = str(row["subject_id"])
        if subject in subjects and row["position"] == DEVELOPER_POSITION:
            ids[subject].add(row["person_id"])
    targets = set().union(*ids.values())
    names = {}
    for raw in catalog_rows("person.jsonlines", people, tail):
        row = json.loads(raw)
        if row["id"] in targets:
            names[row["id"]] = exact(row["name"])
    return {subject: {names[id_] for id_ in people_ids if id_ in names} - PLACEHOLDERS
            for subject, people_ids in ids.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "crosswalk", "subject-member", "people-member", "staff-member",
                 "index-tail", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--published-aliases", action="store_true", help="Include exact labels in the named alias field")
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    load = lambda path: json.loads(path.read_bytes())
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen = load(queue)
    config = load(scope)
    roots, skips = [[local_path(path) for path in config[field]] for field in ("roots", "exclusions")]
    if None in roots or None in skips:
        raise ValueError("Expected a frozen local Windows scope")
    rawg_report = load(args.audit / "rawg-desktop-reviewed/summary.json")
    if digest(queue) != rawg_report["sha256"]["queue"] or digest(scope) != rawg_report["sha256"]["scope"]:
        raise ValueError("Frozen queue or scope does not match the latest ledger")
    compiled_root = "compiled-options-rollback-dictionaries"
    ledger, compiled, additional, steam, launchbox = (
        load(args.audit / f"{part}.private.json") for part in (
            "cohort-ledger/ledger", f"{compiled_root}/review", f"{compiled_root}/prior-additional-confirmations",
            "steam-catalog-verified/review", "launchbox-windows-snapshot/review"))
    prior, confirmed = prior_coverage(ledger, compiled, additional, steam, launchbox)
    prior.update(row["position"] for row in load(args.audit / "rawg-desktop-reviewed/review.private.json"))
    keys = defaultdict(set)
    for pos, (group, row) in enumerate(zip(frozen, ledger, strict=True)):
        if pos != group["position"] or pos != row["position"] or len(group["installs"]) != row["installs"]:
            raise ValueError("Frozen positions do not match the tracking ledger")
        keys[group["titleKey"]].add(pos)
    for row in compiled:
        keys[row["declaredTitle"]].add(row["position"])

    def count(positions):
        return {"titleGroups": len(positions), "installs": sum(len(frozen[pos]["installs"]) for pos in positions)}

    if count(prior) != rawg_report["candidateAfter"] or count(confirmed) != rawg_report["confirmedAfter"]:
        raise ValueError("Reconstructed linkage does not match the baseline")
    if not 0 < args.crosswalk.stat().st_size <= 15_000_000:
        raise ValueError("Public crosswalk exceeds the read bound")
    crosswalk = load(args.crosswalk)["entries"]
    mapped = defaultdict(set)
    for row in crosswalk:
        for title in row["names"]:
            for pos in keys.get(exact(title), ()):
                mapped[pos].add((row["bangumi"], row["vndb"], row["steam"]))
    mapped_bangumi = {pos: {bgm for bgm, _, _ in refs if bgm} for pos, refs in mapped.items()}
    matches = defaultdict(dict)
    total = 0
    for raw in catalog_rows("subject.jsonlines", args.subject_member, args.index_tail):
        if b'"type":4' not in raw:
            continue
        row = json.loads(raw)
        if row["type"] != 4:
            continue
        total += 1
        primary = {exact(value) for key in ("name", "name_cn") if (value := row.get(key))}
        wiki = row.get("infobox") or ""
        aliases = published_aliases(wiki) if args.published_aliases else set()
        titles = primary | aliases
        positions = set().union(*(keys.get(title, ()) for title in titles))
        if not positions:
            continue
        subject = str(row["id"])
        pc = any(WINDOWS.search(value) for value in PLATFORM.findall(wiki))
        developers = sorted({exact(value) for value in DEVELOPERS.findall(wiki)})
        for pos in positions:
            labels = {title for title in titles if pos in keys.get(title, ())}
            matches[pos][subject] = {"explicitPc": pc, "developers": developers,
                                     "titleKeys": sorted(labels), "primaryMatch": bool(primary & labels),
                                     "primaryEdition": any(DISTINCT_EDITION.search(title) for title in primary),
                                     "tuihubMappingAgrees": subject in mapped_bangumi.get(pos, ())}
    pc = {pos for pos, rows in matches.items() if any(row["explicitPc"] for row in rows.values())}
    owners = Counter(subject for subjects in matches.values() for subject in subjects)
    to_review = pc - confirmed
    developers = official_developers({subject for pos in to_review for subject in matches[pos]},
                                      args.people_member, args.staff_member, args.index_tail)
    outcomes = {}
    with TemporaryDirectory(prefix="omnilist-bangumi-review-") as tmp:
        for pos in sorted(to_review):
            rows = matches[pos]
            if len(rows) != 1 or any(owners[subject] != 1 for subject in rows):
                outcomes[pos] = "competing_subjects"
                continue
            subject, row = next(iter(rows.items()))
            staff_names = developers.get(subject, set())
            row["staffDeveloperNames"] = sorted(staff_names)
            if not staff_names:
                outcomes[pos] = "no_official_developer_role"
                continue
            if row["developers"] and set(row["developers"]) != staff_names:
                outcomes[pos] = "official_developer_conflict"
                continue
            if (len(row["titleKeys"]) != 1 or ledger[pos]["editionReviewIds"]
                or not row["primaryMatch"] and row["primaryEdition"]):
                outcomes[pos] = "edition_or_alias_review"
                continue
            title, = row["titleKeys"]
            if DISTINCT_EDITION.search(title) or len(compact(title)) < 8:
                outcomes[pos] = "edition_or_short_title_review"
                continue
            group = frozen[pos]
            credits = [package_credit(install, title, roots, skips, archived=not row["primaryMatch"])
                       for install in group["installs"]]
            if not any(credits):
                outcomes[pos] = "no_local_creator_credit"
            elif any(credit != staff_names for credit in credits):
                outcomes[pos] = "local_creator_disagrees_or_missing_on_copy"
            elif set(desktop_evidence(group, title, args.desktop_cli, Path(tmp), roots, skips)) != {
                "authored_title_and_launcher_agree"
            }:
                outcomes[pos] = "desktop_title_or_launcher_unverified"
            else:
                outcomes[pos] = "provider_work_corroborated"
    corroborated = {pos for pos, outcome in outcomes.items() if outcome == "provider_work_corroborated"}
    after = prior | pc
    confirmed_after = confirmed | corroborated
    alias_only = {pos for pos in pc if not any(item["primaryMatch"] and item["explicitPc"]
                                               for item in matches[pos].values())}
    report = {"frozen": count(set(range(len(frozen)))), "gameRows": total, "crosswalkRows": len(crosswalk),
              "crosswalkMatches": count(mapped), "crosswalkMatchesWithoutConfirmedWork": count(mapped.keys() - confirmed),
              "crosswalkMatchesWithCompetingMappings": count({pos for pos, ids in mapped.items() if len(ids) > 1}),
              "officialBangumiMatches": count(matches), "explicitPcTitleMatches": count(pc),
              "officialPcMatchesWithCompetingSubjects": count({pos for pos in pc if len(matches[pos]) > 1}),
              "officialPcMatchesWithoutConfirmedWork": count(pc - confirmed),
              "newOfficialPcCandidates": count(pc - prior), "reviewedProviderIdentities": count(corroborated),
              "candidateAfter": count(after), "confirmedAfter": count(confirmed_after),
              "unverifiedCandidates": count(after - confirmed_after),
              "noCandidate": count(set(range(len(frozen))) - after),
              "officialReviewOutcomes": dict(Counter(outcomes.values())),
              "includedPublishedAliases": args.published_aliases, "aliasOnlyPcMatches": count(alias_only),
              "aliasOnlyCorroborated": count(alias_only & corroborated),
              "sha256": {name: digest(path) for name, path in (("queue", queue), ("scope", scope),
                  ("crosswalk", args.crosswalk), ("subjectMember", args.subject_member), ("peopleMember", args.people_member),
                  ("staffMember", args.staff_member), ("indexTail", args.index_tail), ("desktop", args.desktop_cli))}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", [
        {"position": pos, "officialSubjects": matches.get(pos, {}), "crosswalk": sorted(mapped.get(pos, ())),
         "priorCandidate": pos in prior, "priorConfirmation": pos in confirmed, "localOutcome": outcomes.get(pos)}
        for pos in sorted(matches.keys() | mapped.keys())
    ])
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
