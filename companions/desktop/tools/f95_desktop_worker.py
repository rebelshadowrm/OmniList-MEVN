"""Bundled local F95 connector. Reads one queued run and streams decisions back to Desktop."""
from pathlib import Path, PureWindowsPath
from contextlib import closing, contextmanager
from f95_catalogue import Catalogue
from f95_unity_project import unity_project
from f95_title_variants import alternate_queries, build_aliases, original_spelling, review_query
import json
import math
import os
import re
import sqlite3
import sys
import threading
import time

from catalog_coverage import compact
from discovery_receipt import lexical
from f95_coverage import direct, file_signals
from f95_local import PAGE_SIZE, FORUM_LIST, THREAD_EVIDENCE, Connector, SearchFailure, forum_list, search_term, session, signin
from f95_replay import candidate_index, labels_for, match_copy, meaningful, weak_title, work_label


MAX_PAGES = 3
MAX_CHOICES = 24
TRANSIENT = {"request_interrupted", "provider_http_error"}


def output(**message):
    print(json.dumps(message, ensure_ascii=True), flush=True)


def row_report(source, decision, *, revision=False, failure=None, **fields):
    # The connector's only authority is an answer for its queued observation.
    # The receiver validates the original DB receipt and the per-job nonce.
    # These transient fields are never indexed or sent to either provider.
    answer = dict(decision)
    if source.get("lookupStamp") and source.get("replyReceipt"):
        answer["lookupStamp"] = "revision" if revision else source["lookupStamp"]
        answer["replyReceipt"] = source["replyReceipt"]
    if failure is not None and failure.retry_after is not None and math.isfinite(failure.retry_after):
        answer["retryAfter"] = max(1, math.ceil(failure.retry_after))
    if revision:
        fields["revision"] = True
    output(event="row", installation=source["installation"], decision=answer, **fields)


def result(reason, *, thread=None, candidates=(), queries=(), failure=None):
    # Only keep tags on the accepted work. Candidate lists stay small.
    candidates = [public(c) for c in list(candidates)[:MAX_CHOICES]]
    return {"reason": reason, "thread": thread, "candidates": candidates,
            "queries": list(queries), "failure": failure}


def public(candidate, *, with_tags=False):
    item = {key: candidate[key][:limit] for key, limit in (("id", 16), ("title", 380), ("creator", 240))}
    if with_tags and candidate.get("tags"):
        item["tags"] = [tag for tag in candidate["tags"][:48] if len(tag.encode("utf-8")) <= 120]
    return item


def as_install(row, *, read_package=True):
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
    creators, bundled, _ = file_signals(install, roots) if read_package else ([], [], [])
    if identity["creator"]:
        creators.insert(0, {"name": identity["creator"], "source": source})
    install.update(creators=creators, bundledF95=bundled)
    return install, roots, authored


def prepare(row, *, read_package=True):
    install, roots, authored = as_install(row, read_package=read_package)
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
    # An all-non-Latin search can return the unfiltered catalogue. Prefer a
    # Latin name independently present in both launcher and package evidence.
    aliases = build_aliases(install)
    if not terms or not any(re.search("[a-zA-Z]", term) for term in terms):
        alternatives = [search_term(label) for label, source in aliases
                        if source in {"expanded_initials", "package_alias"} and label.isascii()]
        terms = [term for term in alternatives if meaningful(term)] or terms
    elif len(terms) == 1 and aliases:
        label, source = aliases[0]
        if source == "expanded_initials" or (source == "package_build" and len(terms[0].split()) > 3):
            base = search_term(work_label(label))
            if meaningful(base) and len(base.split()) <= 3:
                terms = [base]
    original = original_spelling(install, labels)
    if meaningful(original) and original.casefold() not in {term.casefold() for term in terms}:
        terms.append(original)
    if not terms:
        return result("missing_file_title")
    return install, roots, authoritative, terms[:4]


def query(connector, cache, field, term, stop, *, one_page=False):
    candidates = []
    pages = 0
    failure = None
    max_pages = 1 if one_page else MAX_PAGES
    for page in range(1, max_pages + 1):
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
    limited = failure is None and pages == max_pages and len(batch) >= PAGE_SIZE
    return candidates, {"field": field, "term": term, "pages": pages, "results": len(candidates),
                        "limited": limited}, failure


def first_words(terms):
    """Try one narrower label from the sanitized title, never a path or creator."""
    used = {term.casefold() for term in terms}
    for term in terms:
        words = term.split()
        for count in (3, 2):
            prefix = " ".join(words[:count])
            if (len(words) > count and prefix.casefold() not in used
                    and len(compact(prefix)) >= 8 and not weak_title(prefix)
                    and all(not word.isdecimal() for word in words[:count])):
                return prefix
    return None


def local_candidates(catalogue, prepared):
    install, roots, authoritative, _ = prepared
    labels = labels_for(install, roots, allow_parent=not authoritative)
    return catalogue.candidates(labels + build_aliases(install))


def resolve(install, roots, authoritative, index, pages):
    decision = match_copy(install, roots, index, pages, allow_parent=not authoritative)
    if decision["reason"] in ("no_title_candidate", "insufficient_title_evidence") and (aliases := build_aliases(install)):
        decision = match_copy(install, roots, index, pages, allow_parent=not authoritative, extra_labels=aliases)
        decision["expanded"] = True
    return decision


def project_receipt(catalogue, prepared, decision):
    """A completed search already returned the full project name alone.

    Do not broaden that result to an unrelated keyword or a second spelling.
    This supplies a suggestion only. Desktop still checks the signed-in
    account, creator, project, launcher, package and exact provider ID.
    """
    install, _, authoritative, terms = prepared
    prefix = install.get("projectPrefix")
    entity = decision.get("id")
    if (not authoritative or prefix not in ("My", "The") or not entity
            or not decision.get("expanded") or len(terms) != 1 or len(decision["choices"]) != 1):
        return False
    receipt = catalogue.completed("search", terms[0])
    if not receipt or receipt[0] != [entity]:
        return False
    full = compact(prefix + " " + install["title"])
    return (any(source == "package_alias" and compact(title) == full
                for title, source in build_aliases(install))
            and compact(decision["choices"][0]["variants"][0]["title"]) == full)


def single_declaration(catalogue, prepared, *, preserve=True):
    """Retrieve only the original single hit for a corroborated authored name.

    A declarationAlias is created by the native observer from the package. It
    is a local comparison value only, never a query or a search credential.
    Desktop repeats these checks against its observation before approval.
    """
    install, _, authoritative, terms = prepared
    full = install.get("declarationAlias")
    if not full or not authoritative or terms != [install["fileIdentity"]["title"]]:
        return None
    receipt = catalogue.completed("search", terms[0])
    if not receipt or receipt[1] != 1 or len(receipt[0]) != 1:
        return None
    thread, = receipt[0]
    candidates = catalogue.candidates([(full, "declared")])
    if len(candidates) != 1:
        return None
    item, = candidates
    if (item["id"] != thread or item["title"] != full or not item.get("creator")
            or [p for p in item.get("prefixes", ()) if p in {"7", "116", "3", "2"}] != ["7"]):
        return None
    selected = public(item, with_tags=True)
    choices = [selected]
    if "declarationCandidates" in install:
        old = [public(c) for c in install["declarationCandidates"]]
        if (public(selected) not in old or len(old) > MAX_CHOICES
                or len({c["id"] for c in old}) != len(old)
                or any(c["id"] != thread and compact(c["title"]) in {compact(full), compact(terms[0])}
                       for c in old)):
            return None
        if preserve:
            choices = old
    return result("file_title_match", thread=selected, candidates=choices,
                  queries=[dict(field="catalogue", term=terms[0], pages=0, results=1, limited=False)])


def local_lookup(catalogue, prepared, *, include_conflicts=False):
    """Only reuse a warm match without a browser after its title searches completed."""
    install, roots, authoritative, terms = prepared
    if not all(catalogue.completed("search", term) for term in terms):
        return None
    items = local_candidates(catalogue, prepared)
    decision = resolve(install, roots, authoritative, candidate_index({0: items}), catalogue.editions(items))
    if not items and decision["reason"] == "no_title_candidate" and (hit := single_declaration(catalogue, prepared, preserve=include_conflicts)):
        return hit
    if not items and decision["reason"] == "no_title_candidate" and (hit := unity_project(catalogue, prepared)):
        selected, choices = hit
        return result("filename_match", thread=public(selected, with_tags=True), candidates=choices,
                      queries=[dict(field="catalogue", term=terms[0], pages=0, results=len(choices), limited=False)])
    if (decision.get("expanded") and not project_receipt(catalogue, prepared, decision)
            and not all(catalogue.completed("search", term)
                        for term in alternate_queries(install, terms, build_aliases(install)))):
        return None
    choices = [public(choice["variants"][0], with_tags=True) for choice in decision["choices"]]
    if not decision.get("id"):
        if include_conflicts and decision["reason"] in ("competing_threads", "conflicting_tie_evidence"):
            return result(decision["reason"], candidates=choices,
                          queries=[dict(field="catalogue", term=terms[0], pages=0, results=len(items), limited=False)])
        return None
    thread = next(item for item in choices if item["id"] == decision["id"])
    return result("file_title_match" if authoritative else "filename_match",
                  thread=thread, candidates=choices,
                  queries=[dict(field="catalogue", term=terms[0], pages=0, results=len(items), limited=False)])


def distinctive(terms):
    used = {term.casefold() for term in terms}
    words = [word for term in terms for word in term.split()
             if word.isalpha() and len(word) >= 6 and word.casefold() not in used
             and word.casefold() not in {"version", "chapter", "episode", "season", "remake", "edition",
                                         "windows", "volume", "premium", "public", "android", "release"}]
    return max(words, key=len, default=None)


def review_candidates(connector, install, catalogue, queries, outcomes, cache, stop):
    """Retrieve one corroborated term for manual review, never for match_copy."""
    # Leave room within Desktop's 12-receipt budget for first_words,
    # keyword, thread evidence and a forum retry after an empty hint.
    if stop.is_set() or len(queries) + 5 > 12 or not (clue := review_query(install)):
        return [], None
    field, term = clue
    if any(q["term"].casefold() == term.casefold() for q in queries):
        return [], None
    if any(q["limited"] for q in queries):
        # Preserve the original cap. The only exception to stopping here
        # is a separately corroborated, punctuation-delimited package name.
        if len(queries) != 1 or queries[0]["field"] != "search" or not term.endswith(("!", "?")):
            return [], None
    if field == "creator" and not any(q["field"] == "creator" and not q["results"]
                                      and q["term"] == search_term(term) for q in queries):
        return [], None

    def matches(item):
        if field == "creator":
            initials = "".join(w[0] for w in re.findall(r"[^\W_]+", item["title"]))
            return compact(initials) == compact(install["title"]) and item["creator"].casefold() == term.casefold()
        return compact(item["title"]) == compact(term)

    known = [item for batch in outcomes.values() for item in batch if matches(item)]
    if known:
        return known, None
    if field == "search":
        saved = [item for item in catalogue.candidates([(term, "review")]) if matches(item)]
        if saved:
            queries.append(dict(field="catalogue", term=term, pages=0, results=len(saved), limited=False))
            return saved, None

    # This is not a canonical search. Never issue a completed title receipt,
    # add these results to the identity index or retry on a capped response.
    items = catalogue.replay(field, term)
    failure = None
    if items is None:
        items, attempt, failure = query(connector, cache, field, term, stop, one_page=True)
    else:
        attempt = dict(term=term, pages=0, results=len(items), limited=False)
    attempt["field"] = "variant" if field == "search" else field
    queries.append(attempt)
    return [item for item in items if matches(item)], failure


def lookup(connector, prepared, cache, stop, *, covers=None, catalogue=None, forum=False, resume=False):
    install, roots, authoritative, terms = prepared
    outcomes = {}
    queries = []
    pages = {}
    if catalogue is not None:
        items = local_candidates(catalogue, prepared)
        if items:
            outcomes["catalogue"] = items
            pages = catalogue.editions(items)
            queries.append(dict(field="catalogue", term=terms[0], pages=0, results=len(items), limited=False))

    def decide():
        return resolve(install, roots, authoritative, candidate_index(outcomes), pages)

    def search(field, term, route=None):
        replay = catalogue.replay(field, term) if resume and catalogue is not None else None
        if replay is None:
            candidates, attempt, failure = query(connector, cache, field, term, stop)
        else:
            candidates, failure = replay, None
            attempt = dict(term=term, pages=0, results=len(candidates), limited=False)
        if catalogue is not None and not failure:
            if replay is None:
                catalogue.record(field, term, candidates, attempt["pages"], limited=attempt["limited"])
            if not attempt["limited"]:
                candidates = [*candidates, *local_candidates(catalogue, prepared)]
                pages.update(catalogue.editions(candidates))
        attempt["field"] = route or field
        queries.append(attempt)
        outcomes[(field, term)] = candidates
        return failure

    def complete():
        return not failure and not any(q["limited"] for q in queries)

    failure = None
    for term in terms:
        failure = search("search", term)
        if failure:
            break
    decision = decide()
    if (catalogue is not None and complete() and len(queries) == 1 and decision["reason"] == "no_title_candidate"
            and (hit := single_declaration(catalogue, prepared))):
        # Use this response only. A concurrently updated listing cannot
        # stand in for the actual response that established the receipt.
        batch = outcomes[("search", terms[0])]
        if (len(batch) == 1 and public(batch[0], with_tags=True) == hit["thread"]
                and queries[0]["pages"] == 1):
            hit["queries"] = queries
            if covers is not None and batch[0].get("cover"):
                covers.append(batch[0]["cover"])
            return hit, None
    if (catalogue is not None and complete() and len(queries) == 1 and decision["reason"] == "no_title_candidate"
            and (hit := unity_project(catalogue, prepared))):
        selected, choices = hit
        # A worker result must describe this search, not a different cached
        # batch that appeared while it was running. Preserve every competitor.
        if [public(c) for c in choices] == [public(c) for c in outcomes[("search", terms[0])]]:
            if covers is not None and selected.get("cover"):
                covers.append(selected["cover"])
            return result("filename_match", thread=public(selected, with_tags=True), candidates=choices,
                          queries=queries), None
    if complete() and not decision.get("id"):
        creator = next((term for entry in install["creators"] if len(compact(term := search_term(entry["name"]))) >= 4), None)
        if creator:
            failure = search("creator", creator)
            decision = decide()

    if (catalogue is not None and complete() and not project_receipt(catalogue, prepared, decision)
            and (decision.get("expanded") or decision["reason"] == "no_title_candidate")):
        for variant in alternate_queries(install, terms, build_aliases(install)):
            failure = search("search", variant, "variant")
            decision = decide()
            if not complete() or (decision.get("id") and not decision.get("expanded")):
                break

    if catalogue is not None and not failure and decision["reason"] == "no_title_candidate":
        review, failure = review_candidates(connector, install, catalogue, queries, outcomes, cache, stop)
        if review:
            decision["reason"] = "similar_titles"
            decision["choices"] = [{"id": item["id"], "variants": [item]} for item in review]

    # Broader retrieval never substitutes the shortened query for the work title.
    if complete() and decision["reason"] == "no_title_candidate" and (prefix := first_words(terms)):
        failure = search("search", prefix, "first_words")
        decision = decide()
    if (catalogue is not None and complete() and decision["reason"] == "no_title_candidate"
            and (keyword := distinctive(terms))):
        failure = search("search", keyword, "keyword")
        decision = decide()

    # One base work can have several releases. A first post can corroborate an
    # edition without implying any version upgrade across those releases.
    if (catalogue is not None and complete() and decision["reason"] == "different_named_part"
            and len(decision["choices"]) == 1 and not stop.is_set()):
        entity = decision["choices"][0]["id"]
        if entity not in pages:
            attempt = dict(field="thread", term=entity, pages=0, results=0, limited=False)
            queries.append(attempt)
            try:
                page = connector.thread_evidence(entity)
                attempt["pages"] = 1
                if catalogue.remember_thread(entity, page):
                    attempt["results"] = 1
                    pages[entity] = page
                    decision = decide()
                elif page["status"] not in (404, 410):
                    failure = SearchFailure("parser_failure" if page["status"] == 200 else "provider_http_error")
            except SearchFailure as error:
                failure = error

    if (forum and not failure and not stop.is_set()
            and (decision["reason"] == "no_title_candidate" or any(q["limited"] for q in queries))):
        # Forum results may include discussion threads. Offer for review only.
        attempt = dict(field="forum", term=terms[0], pages=0, results=0, limited=False)
        queries.append(attempt)
        try:
            hits, more = forum_list(connector, "forum", terms[0])
            attempt.update(pages=1, results=len(hits), limited=more)
            outcomes["forum"] = [dict(id=entity, title=title, creator="") for entity, title in hits]
            if hits:
                decision["reason"] = "forum_suggestions"
        except SearchFailure as error:
            failure = error

    # Spelling retrieval is last, cache-only and review-only. Its output is
    # deliberately never fed to match_copy or the exact-search receipt.
    if not failure and catalogue and decision["reason"] == "no_title_candidate":
        labels = labels_for(install, roots, allow_parent=not authoritative)
        hints = catalogue.similar(labels + build_aliases(install))
        if hints:
            decision["reason"] = "similar_titles"
            decision["choices"] = [{"id": item["id"], "variants": [item]} for item in hints]
            seen = {item["id"] for results in outcomes.values() for item in results}
            if len(queries) < 12 and "catalogue" not in outcomes and any(h["id"] not in seen for h in hints):
                queries.insert(0, dict(field="catalogue", term=terms[0], pages=0, results=len(hints), limited=False))
    shown = {choice["id"]: public(choice["variants"][0], with_tags=True) for choice in decision["choices"]}
    for batch in reversed(outcomes.values()):
        for candidate in batch:
            shown.setdefault(candidate["id"], public(candidate))
    candidates = list(shown.values())
    if failure:
        return result("lookup_incomplete", candidates=candidates, queries=queries, failure=failure.kind), failure
    if any(attempt["limited"] for attempt in queries):
        return result("search_limited", candidates=candidates, queries=queries), None
    if entity := decision.get("id"):
        if covers is not None:
            covers.extend(item["cover"] for batch in reversed(outcomes.values()) for item in batch
                          if item["id"] == entity and item.get("cover"))
        why = "file_title_match" if authoritative else "filename_match"
        return result(why, thread=shown[entity], candidates=candidates, queries=queries), None
    reason = decision["reason"]
    if reason == "insufficient_title_evidence":
        reason = "missing_file_title"
    return result(reason, candidates=candidates, queries=queries), None


def find_cover(connector, work, cache, stop, catalogue=None):
    complete = True
    terms = dict.fromkeys(filter(None, map(search_term, (work["title"], work_label(work["title"])))))
    for term in terms:
        candidates, attempt, failure = query(connector, cache, "search", term, stop)
        if failure:
            raise failure
        if catalogue is not None:
            catalogue.record("search", term, candidates, attempt["pages"], limited=attempt["limited"])
        complete = complete and not attempt["limited"]
        for item in candidates:
            if item["id"] == work["thread"] and item.get("cover"):
                return item["cover"], True
    return None, complete


class DesktopPage:
    """Request one of three provider operations from the in-app F95 window.

    The matcher has no browser handle, account credentials or session data.
    Desktop checks the active member before each request.
    """
    url = "https://f95zone.to/"

    def __init__(self, stop):
        self.stop = stop

    def request(self, operation, args):
        if self.stop.is_set():
            raise SearchFailure("cancelled")
        output(event="provider", operation=operation, args=args)
        data = sys.stdin.buffer.readline(4 * 1024 * 1024)
        if not data or not data.endswith(b"\n"):
            self.stop.set()
            raise SearchFailure("cancelled")
        reply = json.loads(data)
        if reply.get("stopped"):
            self.stop.set()
            raise SearchFailure("cancelled")
        return reply["result"]

    def evaluate(self, query, args):
        if query == THREAD_EVIDENCE:
            return self.request("thread", args)
        if query == FORUM_LIST:
            return self.request("forum", args)
        raise ValueError("Unexpected F95 operation")


class DesktopConnector(Connector):
    def __init__(self, stop):
        super().__init__(DesktopPage(stop), OSError, interval=2.5)

    def fetch(self, params):
        field = "creator" if "creator" in params else "search"
        try:
            return self.page.request("search", dict(field=field, term=params[field], page=params["page"]))
        finally:
            self.next_request = time.monotonic() + self.interval


def has_previous_search(catalogue):
    if not Path(catalogue).is_file():
        return False
    with closing(sqlite3.connect(Path(catalogue).as_uri() + "?mode=ro", uri=True)) as db:
        return bool(db.execute("SELECT EXISTS(SELECT 1 FROM listing) OR EXISTS(SELECT 1 FROM receipt)").fetchone()[0])


def account_profile(browser, catalogue, automatic, *, linked=False):
    # Rust selects the account directory from the origin + verified owner ID.
    # Never use the normal browser profile or another OmniList user's session.
    home = Path(catalogue).parent
    owner = home.name
    if not re.fullmatch("[0-9a-f]{64}", owner):
        if automatic:
            raise SearchFailure("login_required")
        return None
    base = Path(os.environ["LOCALAPPDATA"]) / "OmniListDesktopF95"
    profile = base / "accounts" / owner / browser
    legacy = base / browser
    binding = legacy / "omnilist-owner"
    if not (profile / "Default").is_dir() and (legacy / "Default").is_dir():
        # Existing releases used one dedicated profile. Only reuse it when a
        # single account has a prior catalogue and there is no competing owner.
        if not linked and not binding.exists():
            owners = [p.parent.name for p in home.parent.glob("*/f95-catalogue.sqlite3")
                      if re.fullmatch("[0-9a-f]{64}", p.parent.name)]
            if owners == [owner] and has_previous_search(catalogue):
                try:
                    with binding.open("x", encoding="ascii") as stream:
                        stream.write(owner)
                except FileExistsError:
                    pass
        if binding.is_file() and binding.read_text(encoding="ascii").strip() == owner:
            profile = legacy
    if automatic and not (profile / "Default").is_dir():
        raise SearchFailure("login_required")
    return profile


@contextmanager
def connected(browser, stop, catalogue_path, automatic, gate=None):
    if browser == 'desktop':
        yield DesktopConnector(stop)
        return
    # Standalone offline comparison tools only. The executable protocol never accepts a browser name.
    if stop.is_set():
        raise SearchFailure("cancelled")
    try:
        if gate and gate.previous:
            profile = gate.previous_profile(catalogue_path, browser)
        else:
            profile = account_profile(browser, catalogue_path, automatic, linked=bool(gate)) if catalogue_path else None
    except SearchFailure as error:
        if not automatic or error.kind != "login_required":
            raise
        # A user may have chosen a different browser for this account.
        browser = "edge" if browser == "vivaldi" else "vivaldi"
        profile = account_profile(browser, catalogue_path, True, linked=bool(gate))
    if automatic and not profile:
        raise SearchFailure("login_required")
    output(event="progress", state="checking_session" if automatic else "opening_browser")
    with session(browser=browser, profile=profile, headless=automatic) as connector:
        signin(connector, 300, notify=lambda state, _: output(event="progress", state=state),
               cancelled=stop.is_set, interactive=not automatic, require_account=gate is not None)
        if gate:
            gate.check(connector, first=True)
            if gate.previous:
                gate.bind_previous(catalogue_path, profile)
            connector.account_check = lambda: gate.check(connector)
        yield connector


def watched_import(browser, stop, catalogue_path=None, gate=None):
    seen = set()
    with connected(browser, stop, catalogue_path, False, gate) as connector:
        output(event="progress", state="watched")
        for page in range(1, 201):
            if stop.is_set():
                raise SearchFailure("cancelled")
            games, more = forum_list(connector, "watched", page=page)
            fresh = []
            for entity, title in games:
                if entity not in seen:
                    seen.add(entity)
                    fresh.append((entity, title))
            if (games or more) and not fresh:
                raise SearchFailure("parser_failure")
            output(event="watched", games=fresh)
            if not more:
                return
        raise SearchFailure("page_limit")


def run(browser, rows, covers, stop, catalogue, retry=False, *, catalogue_path=None, automatic=False, interactive=False, gate=None):
    output(event="catalogue", threads=catalogue.size())
    pending_covers = []
    for work in covers:
        if stop.is_set():
            raise SearchFailure("cancelled")
        if url := catalogue.cover(work["thread"]):
            output(event="cover", thread=work["thread"], url=url, complete=True)
        else:
            pending_covers.append(work)
    covers = pending_covers
    pending = []
    completed = []
    for row in rows:
        if stop.is_set():
            raise SearchFailure("cancelled")
        prepared = prepare(row)
        if isinstance(prepared, dict):
            row_report(row, prepared)
        elif not retry and (hit := local_lookup(catalogue, prepared, include_conflicts=True)):
            completed.append((row["installation"], prepared, hit))
            row_report(row, hit, cover=catalogue.cover(hit["thread"]["id"]) if hit["thread"] else None)
        else:
            pending.append((row["installation"], prepared))
    if not pending and not covers:
        return

    # Commit warm matches and refresh the account between bounded runs.
    # Unsearched rows keep their place in Desktop's existing queue.
    if automatic and not interactive and len(pending) < len(rows):
        return True
    # Only a declared package title can be confirmed without user review.
    # Keep the original order within each class. Filename suggestions follow.
    if automatic:
        pending.sort(key=lambda item: not item[1][2])
    more = automatic and len(pending) > 25
    if more:
        # Give a fresh account its first settled matches promptly; subsequent
        # runs overlap verification with the ordinary 25-installation search.
        pending = pending[:5 if not catalogue.has_searches() else 25]

    # Desktop owns the provider view across bounded batches.
    with connected(browser, stop, catalogue_path, automatic and not interactive, gate=gate) as connector:
        cache = {}
        for installation, prepared in pending:
            if stop.is_set():
                raise SearchFailure("cancelled")
            output(event="progress", state="searching", installation=installation)
            images = []
            verdict, failure = lookup(connector, prepared, cache, stop, covers=images, catalogue=catalogue, forum=retry,
                                      resume=automatic and not retry)
            completed.append((installation, prepared, verdict))
            row_report(prepared[0], verdict, failure=failure, cover=next(iter(images), None))
            if failure:
                raise failure
        for work in covers:
            if stop.is_set():
                raise SearchFailure("cancelled")
            output(event="progress", state="fetching_covers")
            url, complete = find_cover(connector, work, cache, stop, catalogue)
            output(event="cover", thread=work["thread"], url=url, complete=complete)

    # Later queries can reveal a missing title or a second identity. Recheck
    # this job's decisions locally, retaining the original query history.
    for installation, prepared, prior in completed:
        if stop.is_set():
            raise SearchFailure("cancelled")
        updated = reconcile(catalogue, prepared, prior)
        if updated:
            entity = (updated["thread"] or {}).get("id")
            row_report(prepared[0], updated, revision=True, cover=catalogue.cover(entity) if entity else None)
    return more


def reconcile(catalogue, prepared, prior):
    if prior["failure"] or any(q["limited"] and q["field"] in ("search", "variant") for q in prior["queries"]):
        return None
    updated = local_lookup(catalogue, prepared, include_conflicts=True)
    if not updated:
        return None
    if (prepared[0]["fileIdentity"].get("source") == "Unity app.info"
            and updated["reason"] == "filename_match" and len(updated["candidates"]) > 1
            and updated["candidates"] != prior["candidates"]):
        # This batch cannot erase an earlier alternate or revise its credit.
        return None
    before = (prior["thread"] or {}).get("id")
    after = (updated["thread"] or {}).get("id")
    if before == after:
        return None
    if before and after:
        # A different winner in the same job warrants explicit review.
        updated["candidates"] = [prior["thread"], updated["thread"]]
        updated["thread"] = None
        updated["reason"] = "conflicting_tie_evidence"
    if (prepared[0].get("declarationAlias") and updated.get("thread")
            and updated["thread"]["title"] == prepared[0]["declarationAlias"]):
        # Keep every prior competitor. A conflict is still a review, even
        # when the original short title produced a single search hit.
        if (prior["reason"] not in ("no_title_candidate", "search_limited")
                or public(updated["thread"]) not in prior["candidates"]
                or not all(selected in prior["candidates"] for selected in updated["candidates"])):
            return None
        updated["candidates"] = prior["candidates"]
    updated["queries"].extend(q for q in prior["queries"] if q["field"] != "catalogue")
    # Keep all receipts for a revision, or leave the original review intact.
    return updated if len(updated["queries"]) <= 12 else None


def cached_audit(rows, catalogue_path):
    """Replay completed title receipts without disk discovery or a login."""
    if len(rows) > 250 or len({row["installation"] for row in rows}) != len(rows):
        raise ValueError("Choose up to 250 distinct queued installations")
    with closing(Catalogue.read_only(catalogue_path)) as catalogue:
        for row in rows:
            # The audit does not check README files for an explicit ID. It
            # can only replay an already searched observation with a receipt.
            if (not row.get("cacheReplay") or not re.fullmatch("[a-f0-9]{64}", row.get("lookupStamp", ""))
                    or not row.get("replyReceipt")):
                continue
            prepared = prepare(row, read_package=False)
            if isinstance(prepared, dict):
                continue
            verdict = local_lookup(catalogue, prepared)
            if verdict and verdict["thread"]:
                row_report(row, verdict)
    output(event="finished", more=False)


def main():
    stop = threading.Event()
    try:
        job = json.loads(sys.stdin.buffer.readline())
        covers = job.get("covers", [])
        if (job.get("transport") != "desktop" or "browser" in job or not isinstance(job["rows"], list)
                or not isinstance(covers, list) or any(not re.fullmatch(r"[1-9][0-9]{0,15}", work["thread"])
                                                      or not isinstance(work["title"], str) for work in covers)):
            raise ValueError("Invalid job")
        if "cacheOnly" in job:
            if job["cacheOnly"] is not True or covers or job.get("watched") or job.get("retry"):
                raise ValueError("Cache replay must be a separate job")
            cached_audit(job["rows"], job["catalogue"])
            return
        if job.get("watched"):
            if covers or job["rows"]:
                raise ValueError("Watched games require a separate job")
            watched_import("desktop", stop, job.get("catalogue"))
            output(event="finished")
            return
        with closing(Catalogue(job.get("catalogue", ":memory:"))) as catalogue:
            try:
                more = run("desktop", job["rows"], covers, stop, catalogue, job.get("retry", False),
                           catalogue_path=job.get("catalogue"), automatic=job.get("automatic", False))
            finally:
                output(event="catalogue", threads=catalogue.size())
        output(event="finished", more=bool(more))
    except SearchFailure as error:
        output(event="stopped", failure=error.kind, retryAfter=error.retry_after)
    except Exception:
        output(event="stopped", failure="connector_failed", retryAfter=None)


if __name__ == "__main__":
    main()
