"""Freeze scanner evidence and measure F95 and VNDB coverage without linking games."""

import argparse
from collections import Counter
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time

from catalog_coverage import catalog, classify, compact, digest, exact, index, write_json
from discovery_receipt import lexical
from f95_archive_evidence import DISTINCT_EDITION, bounded_text, canonical_thread, packaged_publisher
from f95_local import PAGE_SIZE, ROUTE, SearchFailure, search_term, session, signin
from package_reference_audit import SOURCES, URL, declared_creator


PACKAGE_TITLE = {"literal config.name", "Ren'Py packaged build manifest", "Unity app.info",
                 "Electron package.json", "Godot project.godot", "Unreal packaged project name",
                 "loose options.rpyc config.name", "RPA options.rpy config.name",
                 "RPA options.rpyc config.name", "RPA nested options.rpyc config.name", "RPA gui.rpyc config.name"}
RELEASE_TAIL = re.compile(r"(?i)(?:[-_ ](?:version[-_ ]+)?v?\d+(?:[._]\d+)+[a-z0-9.]*)(?:[-_ ]\w+){0,3}$")
NOISE = {"game", "games", "client", "launcher", "project", "renpy", "build", "book", "thenewgame", "windownoeditor", "untitled"}
STORY_PART = re.compile(r"(?i)\b(?:chapter|chp|episode|season|part|week|book)[ ._-]*\d+\b")
BLOCKING = {"login_required", "site_challenge", "access_denied", "rate_limited", "parser_failure"}


def read_json(path):
    return json.loads(path.read_bytes())


def ignore_root(run):
    root = Path(__file__).resolve().parents[1] / "artifacts"
    if not run.resolve().is_relative_to(root.resolve()):
        raise ValueError("Use a private run directory under artifacts/")


def file_signals(install, roots):
    folder = Path(install["path"].removeprefix("\\\\?\\"))
    path = lexical(str(folder))
    if not folder.is_absolute() or ".." in folder.parts or not any(path.startswith(p + "\\") for p in roots):
        return [], [], []
    creators, links, files = [], [], []
    for relative in SOURCES:
        body = bounded_text(folder / relative)
        if not body:
            continue
        files.append(relative)
        if relative in {"game/options.rpy", "game/gui.rpy"} and (creator := declared_creator(body)):
            creators.append({"name": creator, "source": relative + " gui.about credit"})
        for match in URL.finditer(body):
            if ref := canonical_thread(match[0].rstrip(".,;")):
                entity, slug = ref
                links.append({"id": entity, "slug": slug, "source": relative,
                              "line": body.count("\n", 0, match.start()) + 1,
                              "sha256": hashlib.sha256(body.encode()).hexdigest()})
    for title, creator, _ in packaged_publisher(install, roots):
        if title and creator and compact(title) == compact(install["title"]) and search_term(creator):
            if compact(creator) not in {"defaultcompany", "unitytechnologies", "renpy", "unknown"}:
                creators.append({"name": creator.strip(), "source": install["titleSource"]})
    return creators, links, files


def freeze(run):
    destination = run / "evidence.private.json"
    if destination.exists():
        return
    scan = run / "scanner"
    summary = read_json(scan / "scan-summary.json")
    queue = read_json(scan / "queue.private.json")
    roots = [lexical(r) for r in read_json(scan / "scope.private.json")["roots"]]
    database = scan / "profile/library.sqlite3"
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        local = {identity: (launcher, version, json.loads(details)) for identity, launcher, version, details
                 in db.execute("SELECT i.id,i.launcher,i.version,o.details FROM installation i "
                               "JOIN observation o ON o.installation=i.id WHERE i.available=1")}
    for group in queue:
        group.pop("status", None)
        for install in group["installs"]:
            launcher, version, details = local[install.pop("installation")]
            install.pop("media")
            folder = Path(install["path"]).name
            install.update(folder=folder, launcherStem=Path(launcher).stem if launcher else None,
                           version=version, versionSource=details.get("versionSource"),
                           catalogTitleHint=details.get("catalogTitleHint"))
            install["creators"], install["bundledF95"], install["staticFiles"] = file_signals(install, roots)
    if len(queue) != summary["detectedTitleGroups"] or sum(len(g["installs"]) for g in queue) != summary["detectedInstallations"]:
        raise ValueError("Frozen scanner count changed")
    write_json(destination, {"scanner": summary, "groups": queue})
    print(f"Frozen {len(queue)} groups and {summary['detectedInstallations']} installs", flush=True)


def vndb(run, dump):
    evidence = run / "evidence.private.json"
    stamp, labels, developers = catalog(dump)
    hits, variants = index(labels, exact), index(labels, compact)
    rows = {}
    for group in read_json(evidence)["groups"]:
        comparable = {"key": group["titleKey"], "evidence": [
            (i["title"], i["title"], i["titleSource"] or "", i["namespace"] or "", []) for i in group["installs"]]}
        row = classify(comparable, hits, variants, developers, improved=True)
        if row["status"] == "confirmed" and any(creator_keys(i) for i in group["installs"]):
            known = {compact(d) for d in row["developers"]}
            if known and any(creator_keys(i) and not known & creator_keys(i) for i in group["installs"]):
                row.update(status="ambiguous", reason="package_creator_differs_from_vndb_release_developer")
        rows[str(group["position"])] = row
    write_json(run / "vndb.private.json", {"dumpTimestamp": stamp, "dumpSha256": digest(dump),
                                          "evidenceSha256": digest(evidence), "works": len(labels), "rows": rows})
    print("VNDB", dict(Counter(row["status"] for row in rows.values())), flush=True)


def creator_keys(install):
    return {compact(c["name"]) for c in install["creators"] if compact(c["name"])}


def folder_title(name):
    clean = RELEASE_TAIL.sub("", name).replace("_", " ")
    return " ".join(clean.split())


def terms(group):
    titles = [value for key in ("title", "catalogTitleHint", "folder", "launcherStem")
              for i in group["installs"] if (value := i.get(key))]
    creators = list(dict.fromkeys(c["name"] for i in group["installs"] for c in i["creators"]))
    title_terms = list(dict.fromkeys(term for title in titles if (term := search_term(folder_title(title)))
                                    and len(compact(term)) >= 3 and compact(term) not in NOISE))
    creator_terms = list(dict.fromkeys(term for creator in creators if (term := search_term(creator))
                                      and len(compact(term)) >= 4))
    return [("search", term) for term in title_terms[:2]] + [("creator", term) for term in creator_terms[:1]]


def direct(install):
    ids = {link["id"] for link in install["bundledF95"]}
    title = compact(install["title"])
    if len(ids) != 1 or len(title) < 8:
        return None
    for link in install["bundledF95"]:
        if link["source"] not in {"game/options.rpy", "game/gui.rpy"}:
            continue
        slug = link["slug"]
        tokens = slug.split("-")
        for end in range(1, len(tokens) + 1):
            if compact("-".join(tokens[:end])) == title:
                suffix = " ".join(tokens[end:])
                if not DISTINCT_EDITION.search(suffix) and not STORY_PART.search(suffix):
                    return link["id"]
    return None


def decide_copy(install, candidates, limited):
    direct_id = direct(install)
    if direct_id:
        return {"id": direct_id, "source": "bundled", "reason": "unique_in_game_thread_url_with_agreeing_slug"}
    title = install["title"]
    creators = creator_keys(install)
    title_hits = [c for c in candidates if compact(c["title"]) == compact(title)]
    if not title_hits:
        return {"reason": "nonmatching_candidates" if candidates else "no_candidates_returned"}
    eligible = [c for c in title_hits if not creators or compact(c["creator"]) in creators]
    if not eligible:
        return {"reason": "creator_conflict_or_missing_provider_credit"}
    if len(eligible) != 1 or len(creators) > 1:
        return {"reason": "competing_identities"}
    candidate, = eligible
    # Edition signals in the package name can distinguish copies with the same internal title.
    local = folder_title(install["folder"])
    edition_evidence = re.sub(r"(?i)\bextras[ +_-]+walkthrough\b", "", install["folder"].replace("_", " "))
    for pattern in (DISTINCT_EDITION, STORY_PART):
        qualifiers = {compact(m[0]) for m in pattern.finditer(edition_evidence)}
        if qualifiers - {compact(m[0]) for m in pattern.finditer(candidate["title"])}:
            return {"reason": "edition_or_story_part_requires_review"}
    published_edition = {compact(m[0]) for m in DISTINCT_EDITION.finditer(candidate.get("version", ""))}
    if published_edition - {compact(m[0]) for m in DISTINCT_EDITION.finditer(f"{title} {local}")}:
        return {"reason": "provider_version_has_distinct_edition"}
    other_label = any(compact(value) == compact(title) for value in (
        local, install["launcherStem"] or "", re.sub(r"-\d{10}$", "", install["namespace"] or "")))
    if len(compact(title)) >= 8 and (creators or (not limited and other_label and install["titleSource"] in PACKAGE_TITLE)):
        return {"id": candidate["id"], "source": "search", "reason": "unique_title_with_local_corroboration"}
    return {"reason": "search_page_limit" if limited else "insufficient_identity_corroboration"}


def decide(group, attempts, failure=None):
    candidates = {c["id"]: c for attempt in attempts for c in attempt.get("candidates", [])}
    limited = bool(attempts and any(a.get("limited") for a in attempts))
    copies = [decide_copy(i, list(candidates.values()), limited or bool(failure)) for i in group["installs"]]
    accepted = {c["id"] for c in copies if "id" in c}
    if len(accepted) == 1 and all("id" in c for c in copies):
        status = "accepted"
    elif len(accepted) > 1 or (accepted and all("id" in c or not failure for c in copies)):
        status = "ambiguous"
    elif failure:
        status = "incomplete"
    elif not terms(group):
        status = "missing_evidence"
    elif candidates:
        status = "ambiguous" if any(c["reason"] in {"competing_identities", "creator_conflict_or_missing_provider_credit",
                                                       "edition_or_story_part_requires_review", "provider_version_has_distinct_edition"}
                                    for c in copies) else "suggestions"
    else:
        status = "no_results"
    return {"status": status, "attempts": attempts, "copies": copies, "failure": failure,
            "ids": sorted(accepted), "pagesLimited": limited}


def request(connector, term, field, page):
    for attempt in range(3):
        try:
            return connector.search(term, field=field, page=page)
        except SearchFailure as error:
            if attempt == 2 or error.kind in BLOCKING:
                raise
            time.sleep(3 * 2**attempt)


def live(run, groups, cache, rows, guest, browser, signin_wait, interval):
    cache_file = run / ("anonymous-cache.private.json" if guest else "authenticated-cache.private.json")
    row_file = run / ("anonymous.private.json" if guest else "authenticated.private.json")
    with session(guest=guest, browser=browser, interval=interval) as connector:
        if signin_wait:
            signin(connector, signin_wait)
        for n, group in enumerate(groups, 1):
            key = str(group["position"])
            previous = rows["results"].get(key)
            if previous and previous["status"] != "incomplete" and not previous["failure"]:
                continue
            attempts, failure = [], None
            for field, term in terms(group):
                for page in range(1, 4):
                    query = {"route": ROUTE, "field": field, "term": term, "page": page}
                    cache_key = json.dumps(query, sort_keys=True)
                    try:
                        if cache_key not in cache:
                            cache[cache_key] = request(connector, term, field, page)
                            write_json(cache_file, cache)
                        candidates = cache[cache_key]
                    except SearchFailure as exc:
                        failure = exc.receipt()
                        attempts.append({**query, **failure})
                        break
                    attempts.append({**query, "candidates": candidates, "limited": page == 3 and len(candidates) >= PAGE_SIZE})
                    if len(candidates) < PAGE_SIZE:
                        break
                if failure or decide(group, attempts)["status"] == "accepted":
                    break
            rows["results"][key] = decide(group, attempts, failure)
            if failure:
                event = {"position": group["position"], "observedAt": time.time(), **failure}
                if failure["failure"] == "rate_limited":
                    event["retryAfter"] = failure["retryAfter"] if failure["retryAfter"] is not None else 300
                rows.setdefault("interruptions", []).append(event)
            write_json(row_file, rows)
            if n == 1 or n % 20 == 0 or failure:
                print(f"{'Anonymous' if guest else 'Authenticated'} {n}/{len(groups)} "
                      f"{rows['results'][key]['status']}", flush=True)
            if failure and failure["failure"] in BLOCKING:
                print(json.dumps(failure), flush=True)
                return 2
    return 0


def report(run):
    evidence = run / "evidence.private.json"
    groups = read_json(evidence)["groups"]
    providers, interruptions = {}, {}
    for name in ("anonymous", "authenticated", "vndb"):
        file = run / f"{name}.private.json"
        receipt = read_json(file) if file.exists() else {}
        if receipt and receipt["evidenceSha256"] != digest(evidence):
            raise ValueError(f"Different cohort in {name} receipt")
        providers[name] = receipt.get("results", receipt.get("rows", {}))
        interruptions[name] = receipt.get("interruptions", [])
    table, summary, install_counts = [], Counter(), Counter()
    accepted_threads, failure_kinds, miss_reasons = Counter(), Counter(), Counter()
    status_keys = ("accepted", "ambiguous", "suggestions", "no_results", "missing_evidence", "incomplete", "not_attempted")
    for context in ("anonymous", "authenticated"):
        summary.update(dict.fromkeys((f"{context}_{state}" for state in status_keys), 0))

    def count(key, installs):
        summary[key] += 1
        install_counts[key] += installs

    for group in groups:
        key = str(group["position"])
        installs = len(group["installs"])
        anonymous, authenticated, vn = (providers[name].get(key) for name in ("anonymous", "authenticated", "vndb"))
        if authenticated:
            authenticated = decide(group, authenticated["attempts"], authenticated["failure"])
        if vn:
            count(f"vndb_{vn['status']}", installs)
        for context, receipt in (("anonymous", anonymous), ("authenticated", authenticated)):
            state = receipt["status"] if receipt else "not_attempted"
            count(f"{context}_{state}", installs)
            if receipt and receipt["failure"]:
                failure_kinds[f"{context}_{receipt['failure']['failure']}"] += 1
            if receipt and not receipt["failure"] and receipt["attempts"] and not receipt["pagesLimited"]:
                count(f"{context}_lookup_completed", installs)
            if receipt and not receipt["failure"] and receipt["attempts"]:
                count(f"{context}_bounded_search_completed", installs)
            if receipt and receipt["pagesLimited"]:
                count(f"{context}_page_limited", installs)
        if authenticated and authenticated["status"] != "accepted" and not authenticated["failure"]:
            reasons = ({"no_searchable_local_title_or_creator"} if authenticated["status"] == "missing_evidence"
                       else {r["reason"] for r in authenticated["copies"]})
            for reason in reasons:
                miss_reasons[reason] += 1
        bundled = decide(group, [], {"failure": "online_search_pending"})
        bundled_ok = bundled["status"] == "accepted"
        f95_anon = bool(bundled_ok or (anonymous and anonymous["status"] == "accepted" and not anonymous["failure"]))
        f95_auth = bool(bundled_ok or (authenticated and authenticated["status"] == "accepted" and not authenticated["failure"]))
        vn_ok = bool(vn and vn["status"] == "confirmed")
        new = f95_auth and not f95_anon
        copies_with_links = sum(bool(i["bundledF95"]) for i in group["installs"])
        if copies_with_links:
            count("bundled_groups_with_references", copies_with_links)
        for category, condition in (("bundled_accepted_groups", bundled_ok),
                                    ("f95_anonymous_including_bundled", f95_anon),
                                    ("f95_authenticated_or_bundled_observed", f95_auth),
                                    ("f95_authenticated_search_only", f95_auth and not bundled_ok),
                                    ("new_f95_observed", new),
                                    ("new_f95_with_vndb_observed", new and vn_ok),
                                    ("new_f95_previously_neither_observed", new and not vn_ok)):
            if condition:
                count(category, installs)
        if f95_auth:
            accepted_threads.update((bundled if bundled_ok else authenticated)["ids"])
        overlap = "both" if f95_auth and vn_ok else "f95_only" if f95_auth else "vndb_only" if vn_ok else "neither_observed"
        count(overlap, installs)
        table.append({**group, "bundledDecision": bundled, "anonymous": anonymous, "authenticated": authenticated,
                      "vndb": vn, "observedOverlap": overlap})
    counts = {"groups": len(groups), "installations": sum(len(g["installs"]) for g in groups), **dict(summary)}
    counts.update(installationCounts=dict(install_counts), distinctAcceptedF95Ids=len(accepted_threads),
                  acceptedF95IdsSharedByGroups=sum(n > 1 for n in accepted_threads.values()),
                  failureKinds=dict(failure_kinds), interruptions=interruptions,
                  authenticatedMissReasons=dict(miss_reasons))
    write_json(run / "per-installation.private.json", table)
    write_json(run / "coverage-summary.json", counts)
    print(json.dumps(counts, indent=2), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", type=Path, required=True)
    subs = parser.add_subparsers(dest="command", required=True)
    subs.add_parser("freeze")
    vn = subs.add_parser("vndb")
    vn.add_argument("dump", type=Path)
    f95 = subs.add_parser("f95")
    f95.add_argument("--guest", action="store_true")
    f95.add_argument("--signin-wait", type=int, default=0)
    f95.add_argument("--interval", type=float, default=2.5, help="Minimum seconds between F95 requests")
    f95.add_argument("--browser", choices=("edge", "vivaldi"), default="edge")
    positions = f95.add_mutually_exclusive_group()
    positions.add_argument("--positions", type=int, nargs="+")
    positions.add_argument("--sample-first", type=int, nargs="+")
    subs.add_parser("report")
    args = parser.parse_args()
    run = args.run.resolve()
    ignore_root(run)
    if args.command == "freeze":
        freeze(run)
    elif args.command == "vndb":
        vndb(run, args.dump)
    elif args.command == "report":
        report(run)
    else:
        if args.guest and args.signin_wait:
            parser.error("the guest profile must stay signed out")
        if not 1.25 <= args.interval <= 60:
            parser.error("use an interval of 1.25 to 60 seconds")
        evidence = run / "evidence.private.json"
        groups = read_json(evidence)["groups"]
        selected = args.positions or args.sample_first
        if selected:
            if len(set(selected)) != len(selected) or any(i not in range(len(groups)) for i in selected):
                parser.error("use distinct frozen group positions")
            selected_groups = [groups[i] for i in selected]
            groups = selected_groups if args.positions else selected_groups + [g for g in groups if g["position"] not in selected]
        mode = "anonymous" if args.guest else "authenticated"
        rows_file = run / f"{mode}.private.json"
        cache_file = run / f"{mode}-cache.private.json"
        rows = read_json(rows_file) if rows_file.exists() else {"evidenceSha256": digest(evidence), "results": {}}
        if rows["evidenceSha256"] != digest(evidence):
            raise ValueError("Lookup receipt belongs to another evidence snapshot")
        cache = read_json(cache_file) if cache_file.exists() else {}
        for event in rows.get("interruptions", [])[-1:]:
            if event["failure"] == "rate_limited":
                remaining = event["observedAt"] + event["retryAfter"] - time.time()
                if remaining > 0:
                    print(f"F95 cooldown has {remaining:.0f} seconds left", flush=True)
                    return 2
        try:
            return live(run, groups, cache, rows, args.guest, args.browser, args.signin_wait, args.interval)
        except SearchFailure as error:
            print(json.dumps(error.receipt()), flush=True)
            return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
