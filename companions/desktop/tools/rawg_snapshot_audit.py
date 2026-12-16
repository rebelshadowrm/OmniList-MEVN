"""Cross-check an offline RAWG metadata snapshot against the frozen Desktop cohort."""

import argparse
from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import zlib

from catalog_coverage import compact, digest, exact, write_json
from compiled_options_audit import compiled_options, fallback_archive_names, member_range, read_options, read_rpa_index
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import DECLARED, bounded_text, ordinary, packaged_publisher
from launcher_scope_audit import local_path
from package_reference_audit import about_creator, declared_creator


EDITION = re.compile(r"\b(?:fan[ -]?made|unofficial|mod|remake|remaster|demo|prologue|translation)\b", re.I)
PLACEHOLDERS = {"", "default company", "defaultcompany", "unknown"}
GUI_MEMBERS = {"gui.rpyc", "./gui.rpyc"}


def prior_coverage(ledger, compiled, additional, steam, launchbox):
    confirmed = {row["position"] for row in ledger if row["confirmed"]}
    confirmed.update(row["position"] for row in compiled + additional if row["status"] == "corroborated")
    confirmed.update(row["position"] for row in steam if row["verifiedSteamWorkReference"])
    candidates = {row["position"] for row in ledger if any(row["candidates"].values())}
    candidates.update(row["position"] for row in compiled + steam + launchbox)
    return candidates, confirmed


def candidates_from_csv(snapshot, positions):
    if not 0 < snapshot.stat().st_size <= 80_000_000:
        raise ValueError("RAWG CSV exceeds the read bound")
    matched = defaultdict(dict)
    pc_rows = 0
    with snapshot.open(encoding="utf-8-sig", newline="") as stream:
        rows = csv.DictReader(stream)
        if not {"id", "slug", "name", "platforms", "developers"} <= set(rows.fieldnames or ()):
            raise ValueError("Expected the published RAWG metadata schema")
        for total, row in enumerate(rows, 1):
            if total > 600_000:
                raise ValueError("RAWG CSV exceeds the record bound")
            pc = "PC" in row["platforms"].split("||")
            pc_rows += pc
            title = exact(row["name"])
            if not pc or title not in positions:
                continue
            entity, slug = row["id"], row["slug"]
            if not re.fullmatch(r"[1-9][0-9]{0,11}", entity) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,239}", slug):
                raise ValueError("Invalid matched RAWG identifier")
            hit = {"id": entity, "slug": slug, "title": title,
                   "developers": sorted({exact(name) for name in row["developers"].split("||")} - PLACEHOLDERS)}
            for pos in positions[title]:
                match = matched[pos]
                if entity in match and match[entity] != hit:
                    raise ValueError("Conflicting matched RAWG records")
                match[entity] = hit
    return total, pc_rows, matched


def archived_gui_credit(game):
    scripts = []
    loose = read_options(game / "gui.rpyc", extended=True)
    if loose:
        scripts.append(loose)
    for name in fallback_archive_names(game):
        archive = game / name
        if not ordinary(archive) or not archive.is_file():
            continue
        try:
            with archive.open("rb") as stream:
                index, key, offset = read_rpa_index(stream, archive.stat().st_size, wide_index=True,
                                                    target_members=GUI_MEMBERS)
                if len(index) > 1:
                    return set()
                if not index:
                    continue
                start, length = member_range(next(iter(index.values())), key, offset)
                stream.seek(start)
                values = compiled_options(stream.read(length), extended=True)
        except (OSError, ValueError, TypeError, IndexError, AttributeError, KeyError, zlib.error, RecursionError):
            continue
        if not values:
            return set()
        scripts.append(values)
    credit = set()
    for script in scripts:
        about = script["about"]
        if len(about) != 1 or not about[0] or not (creator := about_creator(about[0])):
            return set()
        credit.add(creator)
    return credit if len(credit) == 1 else set()


def package_location(install, roots, exclusions):
    location = local_path(install["path"])
    if not location or not any(root in location.parents for root in roots) or any(
        skip == location or skip in location.parents for skip in exclusions
    ):
        return None
    folder = Path(install["path"])
    return folder if ordinary(folder) and folder.is_dir() else None


def package_credit(install, title, roots, exclusions, archived=False):
    if not (folder := package_location(install, roots, exclusions)):
        return set()
    authors = {exact(name) for product, name, _ in packaged_publisher(install, [lexical(p) for p in roots])
               if exact(product) == title}
    if install["engine"] == "Ren'Py":
        authors.update(creator for name in ("options.rpy", "gui.rpy")
                       if (body := bounded_text(folder / "game" / name)) and (creator := declared_creator(body)))
        if archived and not authors:
            try:
                authors.update(archived_gui_credit(folder / "game"))
            except OSError:
                pass
    return authors - PLACEHOLDERS


def desktop_evidence(group, title, binary, profile, roots, exclusions):
    statuses = []
    for install in group["installs"]:
        if not (folder := package_location(install, roots, exclusions)):
            statuses.append("path_unavailable")
            continue
        try:
            observed = cli(binary, profile, "detect", path=str(folder), timeout=35)
        except subprocess.TimeoutExpired:
            statuses.append("timeout")
            continue
        except subprocess.CalledProcessError:
            statuses.append("command_failed")
            continue
        if not observed or observed["engine"] != install["engine"]:
            statuses.append("engine_unverified")
        elif exact(observed["title"]) != title:
            statuses.append("title_differs")
        elif observed["titleSource"] not in DECLARED:
            statuses.append("title_agrees_without_authored_source")
        elif Path(observed["launcher"] or "").suffix.casefold() != ".exe":
            statuses.append("launcher_unverified")
        else:
            statuses.append("authored_title_and_launcher_agree")
    return statuses


def review_candidate(group, row, match, roots, exclusions, archived):
    title, developers = match["title"], set(match["developers"])
    if row["editionReviewIds"] or EDITION.search(title) or EDITION.search(group["titleKey"]):
        return "edition_review"
    if not developers:
        return "missing_catalog_developer"
    credits = [package_credit(entry, title, roots, exclusions, archived) for entry in group["installs"]]
    if not any(credits):
        return "missing_package_credit"
    if any(credit != developers for credit in credits):
        return "developer_credit_disagrees_or_missing_on_copy"
    if len(compact(title)) < 8:
        return "short_title_review"
    return "creator_agrees"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "snapshot", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--archived-credits", action="store_true", help="Try compiled GUI credits for newly uncovered groups")
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    load = lambda path: json.loads(path.read_bytes())
    frozen, config = load(queue), load(scope)
    roots, exclusions = [[local_path(path) for path in config[name]] for name in ("roots", "exclusions")]
    if None in roots or None in exclusions:
        raise ValueError("Expected local Windows scope")
    compiled_root = "compiled-options-rollback-dictionaries"
    paths = [args.audit / f"{part}.private.json" for part in (
        "cohort-ledger/ledger", f"{compiled_root}/review", f"{compiled_root}/prior-additional-confirmations",
        "steam-catalog-verified/review", "launchbox-windows-snapshot/review")]
    ledger, compiled, additional, steam, launchbox = map(load, paths)
    prior, confirmed = prior_coverage(ledger, compiled, additional, steam, launchbox)
    package_proof = args.audit / "frozen-package-proof-verified"
    baseline = load(package_proof / "cohort-reconciliation.json")

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(len(frozen[pos]["installs"]) for pos in positions)}

    if counts(prior) != baseline["providerCandidatesWithLaunchbox"] or counts(confirmed) != baseline["providerCorroborated"]:
        raise ValueError("Prior evidence does not reproduce the frozen baseline")
    positions = defaultdict(set)
    for pos, (group, row) in enumerate(zip(frozen, ledger, strict=True)):
        if (pos != group["position"] or pos != row["position"] or len(group["installs"]) != row["installs"]):
            raise ValueError("Ledger does not align with the frozen queue")
        positions[group["titleKey"]].add(pos)
    for row in compiled:
        positions[row["declaredTitle"]].add(row["position"])
    frozen_hashes = load(package_proof / "summary.json")["sha256"]
    if digest(queue) != frozen_hashes["queue"] or digest(scope) != frozen_hashes["scope"]:
        raise ValueError("Queue or scope changed since the frozen baseline")
    total, pc_rows, matched = candidates_from_csv(args.snapshot, positions)
    owners = Counter(entity for group in matched.values() for entity in group)
    results = []
    exact_support = set()
    with TemporaryDirectory(prefix="omnilist-rawg-review-") as temp:
        for pos, matches in sorted(matched.items()):
            desktop = []
            if pos in confirmed:
                status = "already_corroborated_by_another_provider"
            elif len(matches) != 1 or any(owners[entity] != 1 for entity in matches):
                status = "collision_review"
            else:
                group, match = frozen[pos], next(iter(matches.values()))
                new_review = args.archived_credits and pos not in prior
                status = review_candidate(group, ledger[pos], match, roots, exclusions, new_review)
                if new_review or status == "creator_agrees":
                    desktop = desktop_evidence(group, match["title"], args.desktop_cli, Path(temp), roots, exclusions)
                if status == "creator_agrees":
                    status = ("work_corroborated" if set(desktop) == {"authored_title_and_launcher_agree"}
                              else "desktop_authored_title_or_launcher_unverified")
            if status == "work_corroborated":
                exact_support.add(pos)
            results.append({"position": pos, "status": status, "priorCandidate": pos in prior,
                            "candidates": list(matches.values()), "desktopEvidence": desktop})
    statuses = {state: counts({row["position"] for row in results if row["status"] == state})
                for state in sorted({row["status"] for row in results})}
    combined_candidates = prior | matched.keys()
    combined_confirmed = confirmed | exact_support
    report = {"frozen": counts(set(range(len(frozen)))), "snapshotRows": total, "pcRows": pc_rows,
              "matchedPcGroups": counts(matched), "newCandidates": counts(matched.keys() - prior),
              "rawgWorkCorroborations": counts(exact_support), "candidateAfter": counts(combined_candidates),
              "confirmedAfter": counts(combined_confirmed), "unverifiedCandidates": counts(combined_candidates - combined_confirmed),
              "noCandidate": counts(set(range(len(frozen))) - combined_candidates), "statuses": statuses,
              "compiledCreditOptionForNewGroups": args.archived_credits,
              "newCandidateDesktopInstalls": dict(Counter(state for row in results if not row["priorCandidate"]
                                                          for state in row["desktopEvidence"])),
              "canonicalReadbacks": 0, "accountReadbacks": 0,
              "sha256": {name: digest(path) for name, path in (("queue", queue), ("scope", scope),
                  ("snapshot", args.snapshot), ("desktop", args.desktop_cli), *[(str(path.relative_to(args.audit)), path) for path in paths])}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    write_json(args.output / "new-candidate-review.private.json", [row for row in results if not row["priorCandidate"]])
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
