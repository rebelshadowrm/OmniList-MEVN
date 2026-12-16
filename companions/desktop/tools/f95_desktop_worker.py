"""Bundled local F95 connector. Reads one queued run and streams decisions back to Desktop."""
from pathlib import PureWindowsPath
import json
import os
import re
import sys
import threading

from catalog_coverage import compact
from discovery_receipt import lexical
from f95_coverage import direct, file_signals
from f95_local import PAGE_SIZE, SearchFailure, search_term, session, signin
from f95_replay import candidate_index, labels_for, match_copy, meaningful, weak_title, work_label


MAX_PAGES = 3
MAX_CHOICES = 24
TRANSIENT = {"request_interrupted", "provider_http_error"}


def output(**message):
    print(json.dumps(message, ensure_ascii=True), flush=True)


def result(reason, *, thread=None, candidates=(), queries=(), failure=None):
    return {"reason": reason, "thread": thread, "candidates": list(candidates)[:MAX_CHOICES],
            "queries": list(queries), "failure": failure}


def public(candidate):
    return {key: candidate[key][:limit] for key, limit in (("id", 16), ("title", 380), ("creator", 240))}


def as_install(row):
    root = row["root"]
    path = row["path"].removeprefix("\\\\?\\")
    folder = PureWindowsPath(path).name
    identity = row["fileIdentity"]
    authored = identity["title"]
    source = identity["source"]
    primary = authored or row["title"]
    hint = row["catalogTitleHint"]
    if not authored and not hint and len(identity["hints"]) == 1:
        hint = identity["hints"][0]
    install = {**row, "path": path, "folder": folder, "title": primary, "titleSource": source or row["titleSource"],
               "catalogTitleHint": hint, "creators": [], "bundledF95": []}
    roots = {lexical(root)} if root else set()
    creators, bundled, _ = file_signals(install, roots)
    if identity["creator"]:
        creators.insert(0, {"name": identity["creator"], "source": source})
    install.update(creators=creators, bundledF95=bundled)
    return install, roots, authored


def prepare(row):
    install, roots, authored = as_install(row)
    if install["fileIdentity"]["conflictingTitles"]:
        return result("conflicting_file_titles")
    if len({link["id"] for link in install["bundledF95"]}) > 1:
        return result("conflicting_bundled_threads")
    if thread := direct(install):
        return result("bundled_thread", thread={"id": thread, "title": install["title"], "creator": ""})

    # A usable authored title controls acceptance. A build label or acronym can
    # fall back to a meaningful parent or launcher without overwriting the scan.
    authoritative = bool(authored and not weak_title(authored))
    if authoritative:
        install["catalogTitleHint"] = None
    labels = labels_for(install, roots, allow_parent=not authoritative)
    terms = []
    for title, _ in labels:
        for label in (title, work_label(title)):
            term = search_term(label)
            if meaningful(term) and term not in terms:
                terms.append(term)
    if not terms:
        return result("missing_file_title")
    return install, roots, authoritative, terms[:4]


def query(connector, cache, field, term, stop):
    candidates = []
    pages = 0
    failure = None
    for page in range(1, MAX_PAGES + 1):
        if stop.is_set():
            failure = SearchFailure("cancelled")
            break
        cache_key = (field, term.casefold(), page)
        for attempt in range(2):
            try:
                if cache_key not in cache:
                    cache[cache_key] = connector.search(term, field=field, page=page)
                batch = cache[cache_key]
                candidates.extend(batch)
                pages += 1
                break
            except SearchFailure as error:
                if error.kind not in TRANSIENT or attempt or stop.wait(3):
                    failure = error
                    break
        if failure or len(batch) < PAGE_SIZE:
            break
    limited = failure is None and pages == MAX_PAGES and len(batch) >= PAGE_SIZE
    return candidates, {"field": field, "term": term, "pages": pages, "results": len(candidates),
                        "limited": limited}, failure


def lookup(connector, prepared, cache, stop, *, covers=None):
    install, roots, authoritative, terms = prepared
    outcomes = {}
    queries = []

    def search(field, term):
        candidates, attempt, failure = query(connector, cache, field, term, stop)
        queries.append(attempt)
        outcomes[(field, term)] = candidates
        return failure

    failure = None
    for term in terms:
        failure = search("search", term)
        if failure:
            break
    decision = match_copy(install, roots, candidate_index(outcomes), allow_parent=not authoritative)
    if not failure and not decision.get("id"):
        creator = next((term for entry in install["creators"] if len(compact(term := search_term(entry["name"]))) >= 4), None)
        if creator:
            failure = search("creator", creator)
            decision = match_copy(install, roots, candidate_index(outcomes), allow_parent=not authoritative)

    # Deduplicate and rank exact work candidates ahead of other provider hits.
    shown = {choice["id"]: public(choice["variants"][0]) for choice in decision["choices"]}
    for batch in outcomes.values():
        for candidate in batch:
            shown.setdefault(candidate["id"], public(candidate))
    candidates = list(shown.values())
    if failure:
        return result("lookup_incomplete", candidates=candidates, queries=queries, failure=failure.kind), failure
    if any(attempt["limited"] for attempt in queries if attempt["field"] == "search"):
        return result("search_limited", candidates=candidates, queries=queries), None
    if entity := decision.get("id"):
        if covers is not None:
            covers.extend(item["cover"] for batch in outcomes.values() for item in batch
                          if item["id"] == entity and item.get("cover"))
        why = "file_title_match" if authoritative else "filename_match"
        return result(why, thread=shown[entity], candidates=candidates, queries=queries), None
    reason = decision["reason"]
    if reason == "insufficient_title_evidence":
        reason = "missing_file_title"
    return result(reason, candidates=candidates, queries=queries), None


def find_cover(connector, work, cache, stop):
    complete = True
    terms = dict.fromkeys(filter(None, map(search_term, (work["title"], work_label(work["title"])))))
    for term in terms:
        candidates, attempt, failure = query(connector, cache, "search", term, stop)
        if failure:
            raise failure
        complete = complete and not attempt["limited"]
        for item in candidates:
            if item["id"] == work["thread"] and item.get("cover"):
                return item["cover"], True
    return None, complete


def run(browser, rows, covers, stop):
    pending = []
    for row in rows:
        if stop.is_set():
            raise SearchFailure("cancelled")
        prepared = prepare(row)
        if isinstance(prepared, dict):
            output(event="row", installation=row["installation"], decision=prepared)
        else:
            pending.append((row["installation"], prepared))
    if not pending and not covers:
        return

    output(event="progress", state="opening_browser")
    with session(browser=browser) as connector:
        signin(connector, 300, notify=lambda state, _: output(event="progress", state=state), cancelled=stop.is_set)
        cache = {}
        for installation, prepared in pending:
            if stop.is_set():
                raise SearchFailure("cancelled")
            output(event="progress", state="searching", installation=installation)
            images = []
            verdict, failure = lookup(connector, prepared, cache, stop, covers=images)
            output(event="row", installation=installation, decision=verdict, cover=next(iter(images), None))
            if failure:
                raise failure
        for work in covers:
            if stop.is_set():
                raise SearchFailure("cancelled")
            output(event="progress", state="fetching_covers")
            url, complete = find_cover(connector, work, cache, stop)
            output(event="cover", thread=work["thread"], url=url, complete=complete)


def main():
    stop = threading.Event()
    try:
        job = json.loads(sys.stdin.buffer.readline())
        covers = job.get("covers", [])
        if (job["browser"] not in {"edge", "vivaldi"} or not isinstance(job["rows"], list)
                or not isinstance(covers, list) or any(not re.fullmatch(r"[1-9][0-9]{0,15}", work["thread"])
                                                      or not isinstance(work["title"], str) for work in covers)):
            raise ValueError("Invalid job")
        # Reading closes cleanly if Desktop exits or switches accounts mid-run.
        def watch():
            os.read(sys.stdin.fileno(), 1)
            stop.set()

        threading.Thread(target=watch, daemon=True).start()
        run(job["browser"], job["rows"], covers, stop)
        output(event="finished")
    except SearchFailure as error:
        output(event="stopped", failure=error.kind, retryAfter=error.retry_after)
    except Exception:
        output(event="stopped", failure="connector_failed", retryAfter=None)


if __name__ == "__main__":
    main()
