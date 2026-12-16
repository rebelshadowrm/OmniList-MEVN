"""Cross-check exact public links from a bounded set of local package files."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit

from catalog_coverage import catalog, digest, exact, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import archive, bounded_text, canonical_thread, ordinary
from launcher_scope_audit import public_store_release_links


SOURCES = (
    "README", "README.txt", "README.md", "README.html", "instructions.txt", "credits.txt",
    "game/options.rpy", "game/gui.rpy", "game/cache/build_info.json",
)
URL = re.compile(r"""https?://[^\s<>"'\]\){}]+""")
ITCH_HOST = re.compile(r"([a-z0-9]+(?:-[a-z0-9]+)*)\.itch\.io")
ITCH_PATH = re.compile(r"/([a-z0-9]+(?:-[a-z0-9]+)*)/?")
VNDB_PATH = re.compile(r"/(v[1-9][0-9]{0,15})/?")
GUI_ABOUT = re.compile(r'''(?m)^define[ \t]+gui\.about[ \t]*=[ \t]*_p\(\s*"""(?P<about>[^"]{1,4096})"""\s*\)[ \t]*\r?$''')
CREATOR_CREDIT = re.compile(r"\b(?:game|created|developed|made) by (.+?)[.!]?$", re.I)
EDITION_CREDIT = re.compile(r"\b(?:fan[ -]?made|mod|unofficial|translation|remake|remaster)\b", re.I)
PATREON_HOME = re.compile(r"https://(?:www\.)?patreon\.com/(?:c/)?([a-z0-9_-]+)(?:/)?", re.I)


def reference(value):
    url = value.rstrip(".,;")
    if thread := canonical_thread(url):
        return "F95", thread[0]
    try:
        parsed = urlsplit(url)
    except ValueError:
        return None
    if parsed.netloc.lower() == "vndb.org" and (work := VNDB_PATH.fullmatch(parsed.path)):
        return "VNDB", work[1]
    host = ITCH_HOST.fullmatch(parsed.netloc.lower())
    path = ITCH_PATH.fullmatch(parsed.path)
    if host and path:
        return "itch", f"{host[1]}/{path[1]}"
    return None


def archived_creator(group, old, threads):
    if old["confirmedProviderIds"] or old["editionReviewIds"] or len(old["candidates"]) != 1:
        return None
    entity, = old["candidates"]
    if entity not in old["literalTitleIds"] or entity not in old["slugIds"]:
        return None
    labels = threads[entity]["labels"]
    if any(exact(title) != group["titleKey"] for title, _, _ in labels):
        return None
    developers = {exact(developer) for _, developer, _ in labels if developer}
    if len(developers) == 1:
        return entity, next(iter(developers))
    return None


def declared_creator(body):
    blocks = list(GUI_ABOUT.finditer(body))
    if len(blocks) != 1:
        return None
    block, = blocks
    return about_creator(block["about"])


def about_creator(about):
    if EDITION_CREDIT.search(about):
        return None
    credits = {exact(match[1]) for line in about.splitlines() if (match := CREATOR_CREDIT.search(line.strip()))}
    return next(iter(credits)) if len(credits) == 1 else None


def creator_evidence(body, archived_name):
    credit = declared_creator(body)
    if credit == archived_name:
        return {"method": "exact_creator"}
    if credit != archived_name + " games":
        return None
    about = GUI_ABOUT.search(body)["about"]
    handles = {match[1] for link in URL.finditer(about) if (match := PATREON_HOME.fullmatch(link[0]))}
    if len(handles) == 1:
        return {"method": "games_suffix_with_creator_home", "handle": next(iter(handles))}
    return None


def detector_agrees(binary, group):
    with tempfile.TemporaryDirectory(prefix="omnilist-credits-") as profile:
        for install in group["installs"]:
            detected = cli(binary, Path(profile), "detect", path=install["path"])
            if not detected or detected["titleSource"] != "literal config.name" or exact(detected["title"]) != group["titleKey"]:
                return False
    return True


def exact_works(works, label, titles):
    return {work for work in works if any(kind == "official_title" and exact(title) == label
                                         for kind, title in titles.get(work, ()))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous", "vndb-dump", "browser-export", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    binary = args.desktop_cli.resolve(strict=True)
    scope = args.cohort / "scope.private.json"
    queue = args.cohort / "queue.private.json"
    configuration = json.loads(scope.read_bytes())
    frozen = json.loads(queue.read_bytes())
    old_rows = json.loads(args.previous.read_bytes())
    roots = tuple(lexical(path) + "\\" for path in configuration["roots"])
    excluded = tuple(lexical(path) + "\\" for path in configuration["exclusions"])
    _, threads = archive(args.browser_export)
    stats = Counter()
    occurrences = defaultdict(list)
    pending_credits = []
    corroborated = []
    for group, old in zip(frozen, old_rows, strict=True):
        position = group["position"]
        if position != old["position"] or len(group["installs"]) != old["installations"]:
            raise ValueError("Provider receipt does not match the frozen cohort")
        creator = archived_creator(group, old, threads)
        stats["creatorEligibleTitleGroups"] += creator is not None
        confirmed_copies = []
        for ordinal, install in enumerate(group["installs"]):
            folder = Path(install["path"])
            key = lexical(folder) + "\\"
            if (not folder.is_absolute() or ".." in folder.parts or not key.startswith(roots)
                or key in roots or key.startswith(excluded) or not ordinary(folder) or not folder.is_dir()):
                stats["ineligibleInstallations"] += 1
                continue
            stats["eligibleInstallations"] += 1
            read = False
            for relative in SOURCES:
                path = folder / relative
                if not path.is_file() or not (body := bounded_text(path)):
                    continue
                read = True
                stats["readableFiles"] += 1
                source_hash = None
                if (creator and relative == "game/options.rpy"
                    and install["titleSource"] == "literal config.name"
                    and exact(install["title"]) == group["titleKey"]
                    and (evidence := creator_evidence(body, creator[1]))):
                    source_hash = sha256(body.encode()).hexdigest()
                    confirmed_copies.append({"installOrdinal": ordinal, "decodedSourceSha256": source_hash, **evidence})
                for line_no, line in enumerate(body.splitlines(), start=1):
                    for match in URL.finditer(line):
                        if ref := reference(match[0]):
                            source_hash = source_hash or sha256(body.encode()).hexdigest()
                            occurrences[position].append({
                                "installOrdinal": ordinal, "source": relative, "line": line_no,
                                "decodedSourceSha256": source_hash,
                                "site": ref[0], "id": ref[1],
                            })
            stats["installsWithReadableSource"] += read
        if creator and confirmed_copies and len(confirmed_copies) == len(group["installs"]):
            pending_credits.append((group, old, creator[0], confirmed_copies))
    itch_ids = {row["id"] for refs in occurrences.values() for row in refs if row["site"] == "itch"}
    shared_works = public_store_release_links(args.vndb_dump, "itch", itch_ids) if itch_ids else {}
    stamp, labels, _ = catalog(args.vndb_dump)
    handles = {row["handle"] for _, _, _, copies in pending_credits for row in copies if "handle" in row}
    homes = public_store_release_links(args.vndb_dump, "patreon", handles) if handles else {}
    held_credits = []
    for group, old, entity, copies in pending_credits:
        vndb_confirmed = old["vndb"]["status"] == "confirmed"
        row = {"position": group["position"], "provider": "F95", "id": entity,
               "alreadyVndbConfirmed": vndb_confirmed, "installs": copies}
        group_handles = {copy["handle"] for copy in copies if "handle" in copy}
        if group_handles:
            matched = set()
            if len(group_handles) == 1:
                matched = exact_works(homes.get(next(iter(group_handles)), ()), group["titleKey"], labels)
            row["creatorHomeExactTitleWorks"] = sorted(matched)
            if not vndb_confirmed or len(matched) != 1 or matched != set(old["vndb"]["ids"]):
                held_credits.append({**row, "reason": "creator_home_not_corroborated"})
                continue
        if not detector_agrees(binary, group):
            held_credits.append({**row, "reason": "desktop_title_disagreement"})
            continue
        corroborated.append({**row, "desktopTitleAgrees": True})
    rows = []
    for position, refs in sorted(occurrences.items()):
        group, old = frozen[position], old_rows[position]
        for entry in refs:
            site, ref = entry["site"], entry["id"]
            stats[f"{site}Occurrences"] += 1
            if site == "F95":
                entry["presentInArchive"] = ref in threads
                entry["archivedTitleAgrees"] = any(exact(title) == group["titleKey"]
                                                   for title, _, _ in threads.get(ref, {}).get("labels", ()))
                entry["previouslyCandidate"] = ref in old["candidates"]
            else:
                works = shared_works.get(ref, ()) if site == "itch" else [ref] if ref in labels else []
                entry["dumpWorks"] = sorted(works)
                entry["exactOfficialTitleWorks"] = sorted(exact_works(works, group["titleKey"], labels))
                entry["priorCandidateWorks"] = sorted(set(works) & set(old["vndb"]["ids"]))
            stats[f"{site}WithExactTitle"] += bool(entry.get("archivedTitleAgrees") or entry.get("exactOfficialTitleWorks"))
        rows.append({
            "position": position, "installs": len(group["installs"]), "references": refs,
            "priorProviderConfirmed": bool(old["confirmedProviderIds"] or old["vndb"]["status"] == "confirmed"),
        })
    stats["titleGroupsWithReferences"] = len(rows)
    stats["installsWithReferences"] = sum(len({ref["installOrdinal"] for ref in row["references"]}) for row in rows)
    stats["residualTitleGroupsWithReferences"] = sum(not row["priorProviderConfirmed"] for row in rows)
    stats["itchLinksWithDumpWorks"] = sum(bool(shared_works.get(ref)) for ref in itch_ids)
    old_confirmed = [row for row in old_rows if row["confirmedProviderIds"]]
    stats["f95TitleGroupsBefore"] = len(old_confirmed)
    stats["f95TitleGroupsAfter"] = len(old_confirmed) + len(corroborated)
    stats["f95InstallsBefore"] = sum(row["installations"] for row in old_confirmed)
    stats["f95InstallsAfter"] = stats["f95InstallsBefore"] + sum(len(row["installs"]) for row in corroborated)
    stats["newProviderUnionTitleGroups"] = sum(not row["alreadyVndbConfirmed"] for row in corroborated)
    stats["creatorGroupsHeld"] = len(held_credits)
    receipt = {
        "cohortTitles": len(frozen), "cohortInstalls": sum(len(row["installs"]) for row in frozen),
        "newConfirmedProviderIds": len({row["id"] for row in corroborated}), "counts": dict(stats),
        "vndbDumpTimestamp": stamp,
        "sha256": {key: digest(path) for key, path in {
            "queue": queue, "scope": scope, "previous": args.previous,
            "browserExport": args.browser_export, "vndbDump": args.vndb_dump, "desktopCli": binary,
        }.items()},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", receipt)
    write_json(args.output / "review.private.json", rows)
    write_json(args.output / "creator-corroborated.private.json", corroborated)
    write_json(args.output / "creator-held.private.json", held_credits)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
