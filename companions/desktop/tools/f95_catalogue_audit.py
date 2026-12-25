"""Offline audit. Rebuild a temporary index only from recorded provider responses."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
from pathlib import Path
from f95_coverage import ignore_root
from f95_local import session, signin
from contextlib import nullcontext
import tempfile
import threading
from unittest.mock import patch

from catalog_coverage import digest
from discovery_receipt import lexical
from f95_catalogue import Catalogue
from f95_coverage import read_json
from f95_desktop_worker import local_lookup, lookup, prepare, reconcile
from f95_file_review import current_installations
from f95_local import PAGE_SIZE, ROUTE, SearchFailure
from f95_replay import read_baseline


class Offline:
    def __init__(self, pages, threads):
        self.pages = pages
        self.threads = threads

    def search(self, term, *, field, page):
        try:
            return self.pages[field, term.casefold(), page]
        except KeyError:
            raise SearchFailure("uncached_query") from None

    def thread_evidence(self, entity):
        if entity not in self.threads:
            raise SearchFailure("uncached_thread")
        return self.threads[entity]


class Checkpoint(Offline):
    def __init__(self, pages, threads, folder, connector):
        super().__init__(pages, dict(threads))
        self.connector = connector
        self.path = folder / "responses.private.jsonl"
        self.count = 0
        if self.path.exists():
            with self.path.open(encoding="utf-8") as f:
                for line in f:
                    record = json.loads(line)
                    if "query" in record:
                        self.pages[tuple(record["query"])] = record["items"]
                    else:
                        self.threads[record["thread"]] = record["evidence"]

    def save(self, record):
        with self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record) + "\n")
        self.count += 1
        if self.count % 10 == 1:
            print("New provider requests completed", self.count, flush=True)

    def search(self, term, *, field, page):
        key = (field, term.casefold(), page)
        if self.connector and key not in self.pages:
            items = self.connector.search(term, field=field, page=page)
            self.save(dict(query=key, items=items))
            self.pages[key] = items
        return super().search(term, field=field, page=page)

    def thread_evidence(self, entity):
        if self.connector and entity not in self.threads:
            page = self.connector.thread_evidence(entity)
            if page["status"] != 200 or page.get("id") != entity or not page.get("firstPostRead"):
                raise SearchFailure("thread_unavailable" if page["status"] in (404, 410) else "parser_failure")
            from f95_replay import evidenced_editions
            page = dict(status=200, id=entity, firstPostRead=True,
                        releaseParts=sorted(evidenced_editions(entity, {entity: page})))
            self.save(dict(thread=entity, evidence=page))
            self.threads[entity] = page
        return super().thread_evidence(entity)


def audit(baseline, scan, scratch, folder=None, connector=None, *, cold=False):
    groups, _, roots, cache = read_baseline(baseline)
    extra = read_json(baseline / "edition-replay-searches.private.json")
    pages = {}
    batches = defaultdict(dict)
    for raw, hits in {**cache, **extra["pages"]}.items():
        q = json.loads(raw)
        if q["route"] != ROUTE:
            raise ValueError("Unexpected search route")
        field, term, page = q["field"], q["term"].casefold(), q["page"]
        pages[field, term, page] = hits
        batches[field, term][page] = hits
    provider = (Checkpoint(pages, extra["threadEvidence"], folder, connector)
                if folder else Offline(pages, extra["threadEvidence"]))
    for (field, term, page), hits in provider.pages.items():
        batches[field, term][page] = hits
    frozen = {lexical(copy["path"]): copy for group in groups for copy in group["installs"]}
    installs = {lexical(row["path"]): row for row in current_installations(scan / "scanner")}
    if frozen.keys() != installs.keys():
        raise ValueError("Evidence populations differ")
    def signals(row, _):
        copy = frozen[lexical(row["path"])]
        return list(copy["creators"]), copy["bundledF95"], []

    index = scratch / "replay.sqlite3"
    with closing(Catalogue(index)) as catalogue:
        # In cold mode the same responses are available on demand, but
        # nothing enters the index until the worker actually requests it.
        if cold:
            batches.clear()
        for (field, term), batch in batches.items():
            if set(batch) != set(range(1, len(batch) + 1)):
                raise ValueError("Noncontiguous provider receipt")
            items = [item for n in sorted(batch) for item in batch[n]]
            catalogue.record(field, term, items, len(batch), limited=len(batch[len(batch)]) >= PAGE_SIZE)
        for thread, page in (() if cold else provider.threads.items()):
            catalogue.remember_thread(thread, page)

    outcomes = []
    processed = []
    counts, matches, reasons, uncached = Counter(), {}, Counter(), Counter()
    with closing(Catalogue(index)) as catalogue, patch("f95_desktop_worker.file_signals", signals):
        counts["catalogueThreads"] = catalogue.size()
        for number, (path, row) in enumerate(installs.items(), 1):
            if connector and number % 50 == 0:
                print("Checking copy", number, "of", len(installs), flush=True)
            root = max((r for r in roots if path.startswith(lexical(r) + "\\")), key=len)
            prepared = prepare({**row, "root": root})
            if isinstance(prepared, dict):
                outcome = prepared
            elif hit := local_lookup(catalogue, prepared):
                counts["warm"] += 1
                outcome = hit
            else:
                outcome, failure = lookup(provider, prepared, {}, threading.Event(), catalogue=catalogue)
                if failure:
                    if connector:
                        raise failure
                    uncached[outcome["queries"][-1]["field"]] += 1
            processed.append((path, row, prepared, outcome))
        for path, row, prepared, outcome in processed:
            if not isinstance(prepared, dict):
                outcome = reconcile(catalogue, prepared, outcome) or outcome
            outcomes.append(dict(path=path, fileIdentity=row["fileIdentity"], version=row["version"], **outcome))
            reasons[outcome["reason"]] += 1
            matches[path] = (outcome["thread"] or {}).get("id")

        counts["finalCatalogueThreads"] = catalogue.size()

    # Consult known answers only after the replay.
    report = scan / "F95 discovery.private.json"
    if digest(report) != read_json(scan / "summary.json")["reportSha256"]:
        raise ValueError("Reference report changed")
    previous = {lexical(row["path"]): (row["thread"] or {}).get("id") for row in read_json(report)["entries"]}
    if previous.keys() != matches.keys():
        raise ValueError("Report population differs")
    for path, entity in matches.items():
        before = previous[path]
        counts["accepted"] += bool(entity)
        counts["held"] += bool(before and not entity)
        counts["changed"] += bool(before and entity and before != entity)
        counts["new"] += bool(entity and not before)
    vndb = read_json(baseline / "vndb.private.json")
    if vndb["evidenceSha256"] != digest(baseline / "evidence.private.json"):
        raise ValueError("VNDB population differs")
    counts["groups"] = 0
    overlap = Counter()
    for group in groups:
        ids = {matches[lexical(copy["path"])] for copy in group["installs"]}
        f95 = len(ids) == 1 and None not in ids
        vn = vndb["rows"][str(group["position"])]["status"] == "confirmed"
        counts["groups"] += f95
        counts["mixedOrPartialGroups"] += len(ids) > 1
        overlap[("both" if vn else "f95Only") if f95 else ("vndbOnly" if vn else "neither")] += 1
    checks = read_json(baseline / "edition-replay-verification.private.json")["checkedAcceptedCopies"]
    group_map = {g["position"]: g for g in groups}
    for check in checks:
        row = group_map[check["position"]]["installs"][check["copy"]]
        entity = matches[lexical(row["path"])]
        counts["checkedAgree"] += entity in check["expected"]
        counts["checkedHeld"] += entity is None
        counts["checkedWrong"] += bool(entity and entity not in check["expected"])
    counts["threads"] = len(set(matches.values()) - {None})
    if folder:
        (folder / "results.private.json").write_text(json.dumps(outcomes), encoding="utf-8")
    return dict(copies=len(installs), counts=dict(counts), outcomes=dict(reasons), overlap=dict(overlap), missingRequests=dict(uncached))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("scan", type=Path)
    parser.add_argument("--checkpoint", type=Path)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--cold", action="store_true", help="Start with an empty index and replay only requested pages")
    args = parser.parse_args()
    if args.live and not args.checkpoint:
        parser.error("--live requires a private checkpoint directory")
    if args.checkpoint:
        ignore_root(args.checkpoint)
        args.checkpoint.mkdir(exist_ok=True, parents=True)
    try:
        with tempfile.TemporaryDirectory() as folder, (session(browser="vivaldi") if args.live else nullcontext()) as connector:
            if connector:
                signin(connector, 300)
            summary = audit(args.baseline, args.scan, Path(folder), args.checkpoint, connector, cold=args.cold)
            print(json.dumps(summary, indent=2))
    except SearchFailure as failure:
        print("Provider stopped", failure.kind, failure.http, failure.retry_after)
        raise SystemExit(2)
