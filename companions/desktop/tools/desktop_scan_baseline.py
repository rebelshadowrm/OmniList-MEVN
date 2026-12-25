"""Run the real Desktop scanner in an isolated profile and reconcile with prior paths."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import time

from catalog_coverage import exact, write_json
from discovery_receipt import lexical


def cli(binary, home, op, *, timeout=1800, **fields):
    saves = home / "external-saves"
    saves.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.pop("RENPY_PATH_TO_SAVES", None)
    result = subprocess.run(
        [binary, "--data", home, "--renpy-save-root", saves],
        input=json.dumps({"op": op, **fields}), encoding="utf-8", capture_output=True,
        timeout=timeout, check=True, env=env,
    )
    return json.loads(result.stdout)


def read_scope(source):
    with closing(sqlite3.connect(source.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as original, \
            closing(sqlite3.connect(":memory:")) as db:
        original.backup(db)
        roots = [r[0] for r in db.execute("SELECT path FROM root ORDER BY path")]
        exclusions = [r[0] for r in db.execute("""SELECT path FROM excluded_path UNION SELECT path FROM retained
            UNION SELECT container FROM managed WHERE status != 'active' AND container NOT IN
            (SELECT container FROM managed m JOIN installation i ON i.path=m.destination) ORDER BY 1""")]
        records = [{"path": path, "title": title, "available": bool(available), "embedded": bool(embedded),
                    "removed": bool(removed)} for path, title, available, embedded, removed in db.execute("""
            SELECT i.path,m.title,i.available,e.installation IS NOT NULL,r.installation IS NOT NULL
            FROM installation i JOIN media m ON m.id=i.media_id LEFT JOIN embedded_copy e ON e.installation=i.id
            LEFT JOIN removed_installation r ON r.installation=i.id ORDER BY i.path,i.id""")]
    return {"roots": roots, "exclusions": exclusions, "prior": records}


def report(output, scope, runs):
    with closing(sqlite3.connect(output / "profile/library.sqlite3")) as db:
        detected = [{"path": p, "title": t, "media": m, "installation": i, "titleSource": s, "engine": e,
                     "namespace": n} for p, t, m, i, s, e, n in db.execute("""
            SELECT i.path,i.title,i.media_id,i.id,json_extract(o.details,'$.titleSource'),
                   json_extract(o.details,'$.engine'),json_extract(o.details,'$.namespace')
            FROM installation i LEFT JOIN observation o ON o.installation=i.id
            WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy) ORDER BY i.path""")]
    by_path = {lexical(row["path"]): row for row in detected}
    prior = {lexical(row["path"]): row for row in scope["prior"] if row["available"] and not row["embedded"] and not row["removed"]}
    exclusions = [lexical(path) for path in scope["exclusions"]]
    missing = []
    for path in sorted(prior.keys() - by_path.keys()):
        row = prior[path]
        excluded = any(path == parent or path.startswith(parent + "\\") for parent in exclusions)
        exists = Path(row["path"]).is_dir()
        missing.append({**row, "reason": "configured_exclusion" if excluded else "present_unmatched" if exists else "path_unavailable"})
    grouped = defaultdict(list)
    for row in detected:
        grouped[exact(row["title"])].append(row)
    queue = [{"position": pos, "titleKey": title, "installs": entries, "status": "not_run"}
             for pos, (title, entries) in enumerate(sorted(grouped.items()))]
    queue_path = output / "queue.private.json"
    if not queue_path.exists():
        write_json(queue_path, queue)
    write_json(output / "prior-unmatched.private.json", missing)
    summary = {"configuredRoots": len(scope["roots"]), "completedRootRequests": len(runs),
               "configuredExclusionPaths": len(exclusions), "scanWarnings": sum(len(r["warnings"]) for r in runs.values()),
               "detectedInstallations": len(detected), "detectedTitleGroups": len(grouped),
               "detectionsAtPriorAvailablePaths": len(by_path.keys() & prior.keys()),
               "detectionsWithoutPriorAvailablePath": len(by_path.keys() - prior.keys()),
               "priorAvailableInstallations": len(prior), "priorAvailableTitleGroups": len({exact(row['title']) for row in prior.values()}),
               "priorUnmatched": {reason: {"installs": sum(row['reason'] == reason for row in missing),
                                            "titles": len({exact(row['title']) for row in missing if row['reason'] == reason})}
                                  for reason in ('configured_exclusion', 'present_unmatched', 'path_unavailable')},
               "engines": dict(Counter(row["engine"] for row in detected)),
               "titleSources": dict(Counter(row["titleSource"] for row in detected))}
    write_json(output / "scan-summary.json", summary)
    print(json.dumps(summary, indent=2), flush=True)


def catalog_batch(binary, output, reviews):
    queue_path = output / "queue.private.json"
    queue = json.loads(queue_path.read_text(encoding="utf-8"))
    review_rows = json.loads(reviews.read_text(encoding="utf-8"))
    if not 1 <= len(review_rows) <= 12 or len({row["position"] for row in review_rows}) != len(review_rows):
        raise ValueError("Use 1 to 12 distinct hand-reviewed title positions per batch")
    home = output / "profile"
    origin = "https://omnilist-mevn.herokuapp.com"
    repeated = Counter()
    for review in review_rows:
        position = review["position"]
        if not 0 <= position < len(queue):
            raise ValueError("Review position is outside the frozen queue")
        row = queue[position]
        if row["status"] != "not_run":
            continue
        term = review["publicTitle"].strip()
        if not (term and len(term.encode()) <= 200 and not any(ch in term for ch in '/\\:\r\n\t@')
                and review.get("publicEvidence")):
            raise ValueError("Only reviewed public title terms are allowed")
        row["publicTitle"] = term
        row["publicEvidence"] = review["publicEvidence"]
        try:
            result = cli(binary, home, "catalog_search", origin=origin, query=term)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            reason = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else "Timeout"
            row.update(status="failed", reason=reason)
            repeated[reason] += 1
            write_json(queue_path, queue)
            if repeated[reason] >= 3 or any(f"HTTP {code}" in reason for code in (401, 403, 429)):
                break
        else:
            candidates = result.get("results")
            if not isinstance(candidates, list):
                row.update(status="failed", reason="Unexpected Desktop catalog search response")
            else:
                row.update(status="ambiguous" if candidates else "no_hit", candidates=candidates)
            write_json(queue_path, queue)
        time.sleep(2)
    lookup_summary(output, queue)


def lookup_summary(output, queue):
    result = {"titleGroups": len(queue), "installations": sum(len(row["installs"]) for row in queue),
              "status": {status: {"titleGroups": sum(row["status"] == status for row in queue),
                                  "installations": sum(len(row["installs"]) for row in queue if row["status"] == status)}
                         for status in ("resolved", "ambiguous", "no_hit", "failed", "not_run")}}
    write_json(output / "lookup-summary.json", result)
    print(json.dumps(result, indent=2), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--catalog-batch", type=Path, help="Reviewed public titles for an existing frozen scan")
    args = parser.parse_args()
    output = args.output.resolve()
    if not output.is_relative_to((Path(__file__).resolve().parents[1] / "artifacts").resolve()):
        parser.error("use an output path under ignored artifacts/")
    output.mkdir(parents=True, exist_ok=True)
    binary = args.cli.resolve(strict=True)
    if args.catalog_batch:
        catalog_batch(binary, output, args.catalog_batch.resolve(strict=True))
        return
    scope_path, run_path = (output / name for name in ("scope.private.json", "scan-runs.private.json"))
    if not scope_path.exists():
        if not args.source:
            parser.error("--source is required for a new run")
        write_json(scope_path, read_scope(args.source))
    scope = json.loads(scope_path.read_text(encoding="utf-8"))
    home = output / "profile"
    runs = json.loads(run_path.read_text(encoding="utf-8")) if run_path.exists() else {}
    for root in scope["roots"]:
        cli(binary, home, "register", path=root)
    for path in scope["exclusions"]:
        cli(binary, home, "set_excluded", path=path, excluded=True)
    for i, root in enumerate(scope["roots"], 1):
        key = str(i)
        if key in runs:
            continue
        print(f"Scanning configured root {i} of {len(scope['roots'])}", flush=True)
        runs[key] = cli(binary, home, "scan_root", path=root)
        write_json(run_path, runs)
        print(f"Root {i} complete, detected {runs[key]['detected']}", flush=True)
    report(output, scope, runs)


if __name__ == "__main__":
    main()
