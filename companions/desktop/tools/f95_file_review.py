"""Join a clean file-evidence scan to the saved F95 candidate corpus for Desktop review."""

import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path, PureWindowsPath
import sqlite3

from catalog_coverage import digest, write_json
from discovery_receipt import lexical
from f95_coverage import file_signals, ignore_root, read_json
from f95_replay import candidate_index, match_copy, read_baseline, weak_title


def current_installations(scan):
    path = (scan / "profile/library.sqlite3").resolve()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("""
            SELECT i.path, i.title, i.version, i.launcher, o.details
            FROM installation i JOIN observation o ON o.installation=i.id
            WHERE i.available=1 AND NOT EXISTS (SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
              AND NOT EXISTS (SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
            ORDER BY i.path
        """)
        for install, title, version, launcher, observation in rows:
            details = json.loads(observation)
            if "fileIdentity" not in details:
                raise ValueError("Use a fresh scan from a build with file identity evidence")
            yield {"path": install, "title": title, "version": version,
                   "folder": PureWindowsPath(install).name,
                   "engine": details.get("engine"), "namespace": details.get("namespace"),
                   "titleSource": details.get("titleSource"), "catalogTitleHint": details.get("catalogTitleHint"),
                   "launcherStem": PureWindowsPath(launcher).stem if launcher else None,
                   "fingerprint": details.get("fingerprint"), "fileIdentity": details["fileIdentity"]}


def decide(install, roots, index, thread_pages):
    identity = install["fileIdentity"]
    if identity["conflictingTitles"]:
        return {"reason": "conflicting_file_titles", "choices": [], "labels": []}
    authored = identity["title"]
    if authored:
        exact_file = {**install, "title": authored, "catalogTitleHint": None}
        decision = match_copy(exact_file, roots, index, thread_pages, allow_parent=False)
        if decision.get("id") or decision["choices"] or not weak_title(authored):
            return decision
    fallback = {**install, "title": authored or install["title"]}
    if not fallback["catalogTitleHint"] and len(identity["hints"]) == 1:
        fallback["catalogTitleHint"] = identity["hints"][0]
    decision = match_copy(fallback, roots, index, thread_pages)
    if not authored and decision["reason"] in {"no_title_candidate", "insufficient_title_evidence"}:
        decision["reason"] = "missing_file_title"
    return decision


def project(choice):
    item = choice["variants"][0]
    return {key: item[key] for key in ("id", "title", "creator")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="Directory containing the clean scanner run")
    args = parser.parse_args()
    output = args.output.resolve()
    ignore_root(output)
    _, _, _, saved = read_baseline(args.baseline)
    follow_up = read_json(args.baseline / "edition-replay-searches.private.json")
    old = read_json(args.baseline / "edition-replay-results.private.json")
    old_by_path = {lexical(copy["path"]): copy for group in old["rows"] for copy in group["copies"]}
    scan = output / "scanner"
    roots = {str(PureWindowsPath(path)).casefold() for path in read_json(scan / "scope.private.json")["roots"]}
    static_roots = [lexical(path) for path in roots]
    index = candidate_index({**saved, **follow_up["pages"]})
    entries, changes, decisions = [], [], []
    counts = Counter()
    seen = set()
    for install in current_installations(scan):
        path_key = lexical(install["path"])
        if path_key in seen:
            raise ValueError("The clean scan returned duplicate active installation paths")
        seen.add(path_key)
        old_copy = old_by_path.get(path_key, {})
        credits, links, _ = file_signals(install, static_roots)
        identity = install["fileIdentity"]
        credits = ([{"name": identity["creator"], "source": "package file"}]
                   if identity["creator"] else credits)
        decision = decide({**install, "creators": credits, "bundledF95": links}, roots, index, follow_up["threadEvidence"])
        entity = decision.get("id")
        candidates = [project(choice) for choice in decision["choices"]]
        selected = next((candidate for candidate in candidates if candidate["id"] == entity), None)
        reason = decision["reason"]
        if entity:
            if selected is None:
                selected = {"id": entity, "title": identity["title"] or install["title"], "creator": identity["creator"] or ""}
            used_file_title = identity["title"] and any(label["source"] == "package_title" for label in decision["labels"])
            reason = ("bundled_thread" if reason == "bundled_thread_url" else
                      "file_title_match" if used_file_title else "filename_match")
        elif reason in {"conflicting_tie_evidence", "competing_threads"}:
            reason = "competing_threads"
        elif reason == "insufficient_title_evidence":
            reason = "missing_file_title"
        entry = {"path": install["path"], "detectedTitle": install["title"], "version": install["version"],
                 "engine": install["engine"], "fingerprint": install["fingerprint"], "fileIdentity": identity,
                 "thread": selected, "candidates": candidates, "reason": reason}
        entries.append(entry)
        counts[reason] += 1
        counts["accepted" if entity else "unlinked"] += 1
        counts["file_titles"] += bool(identity["title"])
        counts["file_creators"] += bool(identity["creator"])
        previous = old_copy.get("id")
        if previous != entity or not old_copy:
            change = "newly_accepted" if entity and not previous else "changed_thread" if entity else "held_after_file_check" if previous else "new_unlinked_path"
            changes.append({"path": install["path"], "oldThread": previous, "newThread": entity, "change": change,
                            "title": install["title"], "reason": reason})
            counts[change] += 1
        decisions.append({**entry, "evidence": decision["labels"], "creatorEvidence": credits, "previousThread": previous})
    expected = read_json(scan / "scan-summary.json")["detectedInstallations"]
    if len(seen) != expected:
        raise ValueError("The scanner summary and review population disagree")
    report = output / "F95 discovery.private.json"
    write_json(report, {"schema": "omnilist.f95-discovery.v1", "entries": entries})
    write_json(output / "file-discovery-evidence.private.json", {"decisions": decisions, "changes": changes})
    summary = {"installations": len(entries), "newPaths": len(seen - old_by_path.keys()),
               "unavailableBaselinePaths": len(old_by_path.keys() - seen), "counts": dict(counts),
               "distinctThreads": len({e["thread"]["id"] for e in entries if e["thread"]}), "reportSha256": digest(report)}
    write_json(output / "summary.json", summary)
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
