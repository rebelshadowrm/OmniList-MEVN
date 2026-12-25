"""Replay the frozen signed-in F95 run at installation and work level."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path, PureWindowsPath
import re

from catalog_coverage import compact, digest, exact, write_json
from f95_coverage import NOISE, direct, ignore_root, read_json, request
from f95_local import PAGE_SIZE, ROUTE, SearchFailure, search_term, session


NUMBER = r"\d+|one|two|three|four|five|six|seven|eight|nine|ten|i{1,3}|iv|vi{0,3}|ix|x"
ORDINALS = dict(zip("first second third fourth fifth sixth seventh eighth ninth tenth".split(), range(1, 11)))
NUMBER_WORDS = dict(zip("one two three four five six seven eight nine ten i ii iii iv v vi vii viii ix x".split(),
                        [*range(1, 11), *range(1, 11)]))
PART = re.compile(rf"(?i)\b(?:(book|season|volume|act|part|week)\s*({NUMBER})|"
                  rf"({'|'.join(ORDINALS)})\s+(book|season|volume|act|part|week)|b(\d+))\b")
EDITION = re.compile(r"(?i)\b(remake|rework|remaster(?:ed)?|redux|reboot)\b")
PART_TAIL = re.compile(rf"(?i)(?:\s*[-:()]\s*|\s+)(?:(?:book|season|volume|act|part|week)\s*(?:{NUMBER})|"
                       rf"(?:{'|'.join(ORDINALS)})\s+(?:book|season|volume|act|part|week)|"
                       r"remake|rework|remaster(?:ed)?|redux|reboot)\s*\)?$")
BUILD_TAIL = re.compile(r"(?i)(?:\s+|^)(?:v(?:ersion)?\s*)?\d+(?:\.\d+)+[a-z0-9.]*"
                        r"(?:\s+(?:alpha|beta|public|patreon|gold|compressed|extended|supporter|pc|win|windows|mac|linux|"
                        r"v\d+[a-z]*|r\d+|[a-z]\d+[a-z0-9]*)){0,5}\s*$")
PACKAGE_TAIL = re.compile(r"(?i)(?:\s+(?:pc|win|windows|win64|mac|linux|pclinux|compressed|x64|market|"
                          r"steam|official|final|extras\s*\+?\s*walkthrough))+$")
INSTALLMENT_BUILD_TAIL = re.compile(r"(?i)[.\s]+(?:episode|chapter|chp?)\s*\.?\s*\d+(?:\.\d+)*(?:\s+v\d+[a-z]*)?$")
BUILD_TOKEN = re.compile(r"(?i)(?:\b(?:episode|chapter|chp?|build)\s*\.?\s*\d|\bv\d|\d+\.\d+)")
WRAPPER = re.compile(r"(?i)^(?:(?:season|chapter|episode|part|book|volume|act|s|ch|ep)\s*(?:\d+[a-z]*|one|two|three|"
                     r"first|second|third|i{1,3})|(?:[a-z]|\d+)|(?:games?|unfinished|finished|completed|unsorted|other|"
                     r"(?:finished|unfinished|completed|abandoned|active|old|new)\s+(?:works|games|projects)|"
                     r"unity|renpy|ren py|hybrid|sandbox|updates?|potential updates|vn(?:\s+.*)?|windows|portable|"
                     r"new folder|install(?:ed)?|archive|content|game files|visual novels?))$")
ACRONYM = re.compile(r"[A-Za-z]{2,5}$")


def display_label(value):
    value = re.sub(r"(?<=[a-z])(?=[A-Z][a-z])", " ", value or "")
    return " ".join(re.sub(r"[_-]+", " ", value).split())


def build_title(value):
    label = display_label(value)
    label = re.sub(r"\b([A-Z]{2,6})(?=[vV]\d+\.\d+)", r"\1 ", label)
    label = re.sub(r"(?i)\bv\s*\.\s*(?=\d)", "v", label)
    label = re.sub(r"(?i)\s+(?:pc|win|windows)?\s*subscribe\s*star\b", "", label)
    label = re.sub(r"(?i)(\bv?\d+(?:\.\d+)+[a-z]*)\s*:\s*(?:premium|supporter|patreon)\s*(?:edition)?$", r"\1", label)
    # A three-component package build such as "0-8-4-beta-pc" is
    # distinguishable from the bare sequel numbers and named parts we keep.
    label = re.sub(r"(?i)\s+v?\d+(?:\s+\d+){2,3}\s+(?:(?:alpha|beta|final|rc\d*)\s+)?"
                   r"(?:pc|win(?:dows)?(?:32|64)?|mac|linux)$", "", label)
    label = PACKAGE_TAIL.sub("", label)
    label = INSTALLMENT_BUILD_TAIL.sub("", label)
    label = BUILD_TAIL.sub("", label).strip()
    return INSTALLMENT_BUILD_TAIL.sub("", label).strip()


def work_label(value):
    label = display_label(value)
    while base := PART_TAIL.sub("", label).strip():
        if base == label:
            break
        label = base
    return label


def meaningful(value):
    key = compact(value)
    return len(key) >= 3 and not key.isdecimal() and key not in NOISE and not WRAPPER.fullmatch(value)


def weak_title(value):
    return not meaningful(value) or bool(BUILD_TOKEN.search(value)) or bool(ACRONYM.fullmatch(value))


def parent_title(path, roots, local_title, version):
    if not weak_title(display_label(local_title)):
        return None
    local_base = build_title(local_title)
    for parent in list(PureWindowsPath(path).parents)[:2]:
        if str(parent).casefold() in roots:
            break
        if not any(parent.is_relative_to(PureWindowsPath(root)) for root in roots):
            break
        label = build_title(parent.name)
        if version and (tail := re.search(r"\s+(\d+)$", label)) and tail[1] == compact(version):
            label = label[:tail.start()]
        label = re.sub(r"(?i)\s+s\d+ch\s*\.?\s*\d+\b.*$", "", label)
        if not meaningful(label) or ACRONYM.fullmatch(label) or BUILD_TOKEN.search(label) or compact(label) == compact(local_base):
            continue
        if not meaningful(local_base):
            return label
        initials = "".join(word[0] for word in re.findall(r"\w+", label))
        if (compact(local_base) in {compact(initials), compact(label)}
                or ":" in local_base and compact(local_base).startswith(compact(label))):
            return label
    return None


def labels_for(install, roots, *, allow_parent=True):
    raw = install["title"]
    primary = display_label(raw)
    if re.search(r"(?i)\bv\d|\d+\.\d+|\b(?:episode|chapter|chp?)\d|\b\d+(?:\s+\d+){2,3}\s+(?:alpha|beta|final|pc|win|mac|linux)", primary):
        primary = build_title(raw)
    labels = []
    parent = parent_title(install["path"], roots, raw, install.get("version")) if allow_parent else None
    # A generic label or an acronym has no priority over a meaningful package parent.
    parent_truncates_subtitle = parent and ":" in primary and compact(primary).startswith(compact(parent))
    if parent and not parent_truncates_subtitle:
        labels.append((parent, "parent_folder"))
    if (not parent or parent_truncates_subtitle) and meaningful(primary):
        labels.append((primary, "package_title"))
    if parent_truncates_subtitle:
        labels.append((parent, "parent_search_only"))
    hint = install.get("catalogTitleHint")
    if hint and meaningful(hint) and (not parent or compact(work_label(hint)) == compact(work_label(parent))):
        labels.append((display_label(hint), "package_alias"))
    fallback = build_title(install["folder"])
    if not labels and meaningful(fallback) and not weak_title(fallback):
        labels.append((fallback, "package_folder"))
    return labels


def qualifiers(values):
    result = set()
    for value in values:
        label = display_label(value)
        for match in PART.finditer(label):
            kind, number, ordinal, ordinal_kind, short_book = match.groups()
            if short_book:
                result.add(("book", int(short_book)))
            elif ordinal:
                result.add((ordinal_kind.casefold(), ORDINALS[ordinal.casefold()]))
            else:
                result.add((kind.casefold(), int(number) if number.isdecimal() else NUMBER_WORDS[number.casefold()]))
        for match in EDITION.finditer(label):
            result.add((match[0].casefold().removesuffix("ed"), 1))
    return result


def creator_key(value):
    value = re.sub(r"(?i)\s+(?:games|studio|productions)\s*$", "", display_label(value))
    return compact(value)


def candidate_index(pages):
    index = defaultdict(lambda: defaultdict(list))
    for page in pages.values():
        for candidate in page:
            title = compact(work_label(candidate["title"]))
            variants = index[title][candidate["id"]]
            if candidate not in variants:
                variants.append(candidate)
    return index


def evidenced_editions(entity, thread_pages):
    page = thread_pages.get(entity, {})
    if page.get("status") != 200 or page.get("id") != entity or not page.get("firstPostRead"):
        return set()
    if "releaseParts" in page:
        return {tuple(part) for part in page["releaseParts"]}
    release_lines = [line for values in page["clues"].values() for line in values
                     if re.match(r"(?i)^(?:version:\s*)?v?\d+(?:\.\d+)+[a-z0-9.]*\s", line)]
    return qualifiers(release_lines)


def match_copy(install, roots, index, thread_pages=None, *, allow_parent=True, extra_labels=()):
    labels = labels_for(install, roots, allow_parent=allow_parent) + list(extra_labels)
    result = {"labels": [{"title": label, "source": source} for label, source in labels],
              "releaseTracking": "unverified"}
    if bundled := direct(install):
        return {**result, "id": bundled, "reason": "bundled_thread_url", "choices": []}
    local_parts = qualifiers([install["title"], install["folder"], install.get("version") or "",
                              *(label for label, _ in labels)])
    local_kinds = {kind for kind, _ in local_parts}
    plausible, mismatched_parts = {}, {}
    for label, source in labels:
        if source == "parent_search_only":
            continue
        for entity, variants in index.get(compact(work_label(label)), {}).items():
            for candidate in variants:
                if source == "ampersand_alias" and "&" not in candidate["title"]:
                    continue
                named_parts = qualifiers([candidate["title"]])
                same_title = compact(label) == compact(candidate["title"])
                named_editions = {part for part in qualifiers([label]) if EDITION.fullmatch(part[0])}
                compatible = not named_parts or bool(local_parts & named_parts) and not (
                    {part for part in named_parts if part[0] in local_kinds} - local_parts)
                provider_editions = qualifiers([candidate["title"], candidate.get("version", "")])
                if named_editions and not named_editions & (provider_editions | evidenced_editions(entity, thread_pages or {})):
                    compatible = False
                # A numbered week belongs to the same series only when the
                # provider actually lists it, even if its work title is broad.
                weeks = {part for part in local_parts if part[0] == "week"}
                if weeks and not weeks <= provider_editions | evidenced_editions(entity, thread_pages or {}):
                    compatible = same_title = False
                collection = plausible if same_title or compatible else mismatched_parts
                entries = collection.setdefault(entity, [])
                if candidate not in entries:
                    entries.append(candidate)
    choices = [{"id": entity, "variants": variants} for entity, variants in sorted(plausible.items())]
    result["choices"] = choices
    if not choices:
        if mismatched_parts:
            return {**result, "reason": "different_named_part", "choices": [
                {"id": entity, "variants": variants} for entity, variants in sorted(mismatched_parts.items())]}
        return {**result, "reason": "no_title_candidate" if labels else "insufficient_title_evidence"}

    def explicit_part_conflict(entity):
        # A release may state its season or book only in its version. A
        # unique title, alias or creator cannot resolve contradictory parts.
        remote = qualifiers([item for variant in plausible[entity]
                             for item in (variant["title"], variant.get("version") or "")])
        # A release history may explicitly include earlier weeks. This can
        # propose an ID for review, never confirm it or transfer a page.
        history = evidenced_editions(entity, thread_pages or {})
        if {p for p in local_parts if p[0] == "week"} <= history:
            remote = {p for p in remote if p[0] != "week"}
        return any(len({value for key, value in local_parts | remote if key == kind}) > 1
                   for kind in local_kinds)

    if len(choices) == 1:
        if explicit_part_conflict(choices[0]["id"]):
            return {**result, "reason": "different_named_part"}
        return {**result, "id": choices[0]["id"], "reason": "unique_work_title"}

    known_creators = {creator_key(c["name"]) for c in install["creators"]} - {""}
    alias_keys = {compact(label) for label, source in labels if source == "package_alias"}
    primary_keys = {compact(label) for label, source in labels if source not in {"package_alias", "parent_search_only"}}
    votes = defaultdict(set)
    for entity, variants in plausible.items():
        full_titles = {compact(display_label(v["title"])) for v in variants}
        if known_creators & {creator_key(v["creator"]) for v in variants}:
            votes["creator"].add(entity)
        if alias_keys & full_titles and not primary_keys & full_titles:
            votes["alias"].add(entity)
        provider_parts = qualifiers([item for v in variants for item in (v["title"], v.get("version", ""))])
        if local_parts and local_parts & provider_parts:
            if not {part for part in provider_parts if part[0] in local_kinds} - local_parts:
                votes["part_or_edition"].add(entity)

    narrowed = set.intersection(*votes.values()) if votes else set()
    signals = {kind: sorted(ids) for kind, ids in votes.items()}
    if len(narrowed) == 1:
        entity, = narrowed
        if explicit_part_conflict(entity):
            return {**result, "reason": "conflicting_tie_evidence", "tieEvidence": signals}
        return {**result, "id": entity, "reason": "title_tie_resolved", "tieEvidence": signals}
    return {**result, "reason": "conflicting_tie_evidence" if votes and not narrowed else "competing_threads",
            "tieEvidence": signals}


def read_baseline(run):
    evidence = run / "evidence.private.json"
    groups = read_json(evidence)["groups"]
    saved = read_json(run / "authenticated.private.json")
    baseline = read_json(run / "per-installation.private.json")
    cache = read_json(run / "authenticated-cache.private.json")
    roots = {str(PureWindowsPath(path)).casefold() for path in read_json(run / "scanner/scope.private.json")["roots"]}
    if saved["evidenceSha256"] != digest(evidence) or set(saved["results"]) != {str(g["position"]) for g in groups}:
        raise ValueError("The completed signed-in receipt does not match the frozen cohort")
    for group, old in zip(groups, baseline, strict=True):
        if (group["position"] != old["position"] or group["installs"] != old["installs"]
                or old["authenticated"]["attempts"] != saved["results"][str(group["position"])]["attempts"]):
            raise ValueError("The baseline report disagrees with the signed-in receipt")
        for attempt in old["authenticated"]["attempts"]:
            query = {key: attempt[key] for key in ("route", "field", "term", "page")}
            if "candidates" in attempt and cache.get(json.dumps(query, sort_keys=True)) != attempt["candidates"]:
                raise ValueError("The signed-in query cache disagrees with its lookup receipt")
    return groups, baseline, roots, cache


def query_key(term, page):
    return json.dumps({"term": term, "field": "search", "page": page, "route": ROUTE}, sort_keys=True)


def replay(groups, baseline, roots, pages, thread_pages=None):
    index = candidate_index(pages)
    rows, group_counts, copy_counts, parent_queries = [], Counter(), Counter(), defaultdict(list)
    for group, old in zip(groups, baseline, strict=True):
        copies = []
        old_group_ids = set(old["authenticated"]["ids"]) if old["authenticated"]["status"] == "accepted" else set()
        for ordinal, install in enumerate(group["installs"]):
            new = match_copy(install, roots, index, thread_pages)
            previous = old["authenticated"]["copies"][ordinal].get("id") if old_group_ids else None
            entity = new.get("id")
            delta = ("unchanged" if previous == entity else "changed" if previous and entity
                     else "regressed" if previous else "newly_accepted")
            copy_counts[delta] += 1
            if entity:
                copy_counts["accepted"] += 1
            else:
                copy_counts[new["reason"]] += 1
                for label in new["labels"]:
                    if label["source"].startswith("parent_") and (term := search_term(label["title"])):
                        parent_queries[term].append({"group": group["position"], "copy": ordinal})
            copies.append({"ordinal": ordinal, "path": install["path"], "packageTitle": install["title"],
                           "localVersion": install["version"], "baselineGroupAcceptedId": previous,
                           "baselineCopyDecision": old["authenticated"]["copies"][ordinal], "change": delta, **new})
        accepted = {copy["id"] for copy in copies if "id" in copy}
        fully_linked = all("id" in copy for copy in copies)
        if fully_linked:
            group_counts["accepted"] += 1
        elif accepted:
            group_counts["partially_accepted"] += 1
        elif any(copy["choices"] for copy in copies):
            group_counts["ambiguous"] += 1
        else:
            group_counts["no_accepted_or_plausible_thread"] += 1
        if not old_group_ids and fully_linked:
            group_counts["newly_fully_accepted"] += 1
        if old_group_ids and (not fully_linked or accepted != old_group_ids):
            group_counts["previous_acceptance_changed_or_regressed"] += 1
        rows.append({"position": group["position"], "titleKey": group["titleKey"], "copies": copies,
                     "baselineIds": sorted(old_group_ids), "acceptedIds": sorted(accepted), "fullyLinked": fully_linked})
    return {"groups": len(groups), "installations": sum(len(row["copies"]) for row in rows),
            "groupCounts": dict(group_counts), "installationCounts": dict(copy_counts),
            "uniqueAcceptedThreads": len({entity for row in rows for entity in row["acceptedIds"]}),
            "parentQueries": dict(parent_queries), "rows": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", type=Path, required=True)
    parser.add_argument("--follow-up", action="store_true", help="Search unanswered parent-folder terms and explicit queries")
    parser.add_argument("--query", action="append", default=[], help="One unresolved public title or edition query")
    parser.add_argument("--thread", action="append", default=[], help="Read release labels from a known public F95 thread ID")
    parser.add_argument("--thread-version", action="append", default=[], metavar="ID=VERSION",
                        help="Check a known local release number in this thread's changelog")
    args = parser.parse_args()
    run = args.run.resolve()
    ignore_root(run)
    groups, baseline, roots, saved = read_baseline(run)
    baseline_path = run / "edition-replay-offline.private.json"
    offline = replay(groups, baseline, roots, saved)
    write_json(baseline_path, offline)
    if not args.follow_up:
        print(json.dumps({k: v for k, v in offline.items() if k != "rows"}, ensure_ascii=False), flush=True)
        return 0

    follow_up_path = run / "edition-replay-searches.private.json"
    follow_up = read_json(follow_up_path) if follow_up_path.exists() else {"pages": {}, "requests": [], "failures": []}
    thread_pages = follow_up.setdefault("threadEvidence", {})
    thread_versions = {entity: [] for entity in args.thread}
    for item in args.thread_version:
        entity, sep, version = item.partition("=")
        if not sep or not re.fullmatch(r"[1-9][0-9]{0,15}", entity) or not re.fullmatch(r"\d+(?:\.\d+){1,5}[a-z]?", version, re.I):
            parser.error("Use --thread-version ID=VERSION with a numeric thread ID and version")
        thread_versions.setdefault(entity, []).append(version)
    pages = {**saved, **follow_up["pages"]}
    current = replay(groups, baseline, roots, pages, thread_pages)
    terms = list(dict.fromkeys([*(search_term(title) for title in args.query), *current["parentQueries"]]))
    terms = [term for term in terms if term]
    # Match previously observed case variants to the same search term.
    known = {(exact(query["term"]), query["page"]): results for key, results in pages.items()
             if (query := json.loads(key))["field"] == "search"}
    pending = [term for term in terms if any((exact(term), page) not in known
               for page in range(1, 4) if page == 1 or len(known.get((exact(term), page - 1), [])) == PAGE_SIZE)]
    pending_threads = [(entity, sorted(set(versions) | set(thread_pages.get(entity, {}).get("checkedVersions", []))))
                       for entity, versions in thread_versions.items() if entity not in thread_pages
                       or not set(versions) <= set(thread_pages[entity].get("checkedVersions", []))]
    failed = False
    if pending or pending_threads:
        print(f"Searching {len(pending)} unanswered terms using the isolated profile.", flush=True)
        try:
            with session(browser="vivaldi", interval=2.5) as connector:
                for n, term in enumerate(pending, 1):
                    for page in range(1, 4):
                        lookup = (exact(term), page)
                        if lookup not in known:
                            candidates = request(connector, term, "search", page)
                            follow_up["requests"].append({"term": term, "page": page, "count": len(candidates)})
                            follow_up["pages"][query_key(term, page)] = known[lookup] = candidates
                            write_json(follow_up_path, follow_up)
                        if len(known[lookup]) < PAGE_SIZE:
                            break
                    if n == 1 or n % 10 == 0 or n == len(pending):
                        print(f"Follow-up {n}/{len(pending)} terms", flush=True)
                for entity, versions in pending_threads:
                    thread_pages[entity] = connector.thread_evidence(entity, versions)
                    write_json(follow_up_path, follow_up)
        except SearchFailure as error:
            failed = True
            follow_up["failures"].append(error.receipt())
            write_json(follow_up_path, follow_up)
            print(json.dumps(error.receipt()), flush=True)

    final = replay(groups, baseline, roots, {**saved, **follow_up["pages"]}, thread_pages)
    write_json(run / "edition-replay-results.private.json", final)
    print(json.dumps({k: v for k, v in final.items() if k != "rows"}, ensure_ascii=False), flush=True)
    return 2 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
