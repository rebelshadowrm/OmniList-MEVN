"""Verify package evidence on frozen paths without using them to measure discovery recall."""

import argparse
from collections import Counter
import json
import multiprocessing
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from catalog_coverage import digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import bounded_text, ordinary
from localgen_detection_scope import local_evidence
from vetted_detection_replay import under
from windows_x86_replay import windows_machine


def electron_evidence(folder):
    for name in ("chrome_100_percent.pak", "icudtl.dat"):
        resource = folder / name
        if not ordinary(resource) or not resource.is_file() or resource.stat().st_size == 0:
            return set()
    source = bounded_text(folder / "resources/app/package.json")
    try:
        manifest = json.loads(source) if source else {}
    except ValueError:
        return set()
    if not isinstance(manifest, dict):
        return set()
    paired = set()
    for name in (manifest.get("name"), manifest.get("productName")):
        if (not isinstance(name, str) or not 0 < len(name.strip()) <= 200
            or any(char in name for char in "/\\:\0") or name.endswith((".", " "))):
            continue
        binary = folder / (name + ".exe")
        if windows_machine(binary) in (0x14C, 0x8664):
            paired.add(lexical(binary))
    return paired


def package_worker(channel):
    engines = {"Ren'Py": "renpy", "Unity": "unity"}
    with channel:
        while (request := channel.recv()) is not None:
            folder, engine = request
            try:
                if engine in engines:
                    result = local_evidence(folder, engines[engine], alternate=True)
                elif engine == "Electron":
                    launchers = electron_evidence(folder)
                    result = launchers, "independently_vetted" if launchers else "insufficient_package_evidence"
                else:
                    result = set(), "engine_outside_checker_scope"
            except OSError:
                result = set(), "package_read_failed"
            channel.send(result)


def start_worker():
    context = multiprocessing.get_context("spawn")
    client, child = context.Pipe()
    worker = context.Process(target=package_worker, args=(child,), daemon=True)
    worker.start()
    child.close()
    return client, worker


def stop_worker(client, worker):
    client.close()
    if worker.is_alive():
        worker.terminate()
    worker.join(timeout=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous-vetted", "historical-followup", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--path-timeout", type=int, default=8)
    parser.add_argument("--desktop-timeout", type=int, default=15)
    parser.add_argument("--review-batch", type=Path, help="Retry only pinned frozen positions and ordinals")
    args = parser.parse_args()
    if not 2 <= args.path_timeout <= 30:
        parser.error("path timeout must be between 2 and 30 seconds")
    if not 2 <= args.desktop_timeout <= 45:
        parser.error("Desktop timeout must be between 2 and 45 seconds")
    queue_file, scope_file = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    load = lambda path: json.loads(path.read_bytes())
    frozen, cfg = load(queue_file), load(scope_file)
    roots, excluded = [[lexical(path) for path in cfg[name]] for name in ("roots", "exclusions")]
    already = {lexical(path) for path in load(args.previous_vetted)}
    already.update(lexical(row["path"]) for row in load(args.historical_followup) if row["detected"])
    frozen_paths = {lexical(install["path"]) for group in frozen for install in group["installs"]}
    if not already or not already <= frozen_paths:
        raise ValueError("Earlier evidence does not match the frozen cohort")
    selection = None
    if args.review_batch:
        batch = load(args.review_batch)
        selection = {(row["position"], row["ordinal"]) for row in batch}
        if not selection or len(selection) != len(batch) or any(
            type(position) is not int or type(ordinal) is not int or not 0 <= position < len(frozen)
            or not 0 <= ordinal < len(frozen[position]["installs"]) for position, ordinal in selection
        ):
            raise ValueError("Invalid frozen package review batch")
    binary = args.desktop_cli.resolve(strict=True)
    candidates = []
    results = []
    path_progress_interval = 5 if selection is not None else 50
    desktop_progress_interval = 5 if selection is not None else 100
    client, worker = start_worker()
    try:
        for group in frozen:
            for ordinal, item in enumerate(group["installs"]):
                if selection is not None and (group["position"], ordinal) not in selection:
                    continue
                folder = Path(item["path"])
                key = lexical(folder)
                if key in already:
                    continue
                engine = item["engine"]
                row = {"position": group["position"], "ordinal": ordinal, "engine": engine,
                       "status": "unavailable_or_outside_scope"}
                results.append(row)
                if len(results) % path_progress_interval == 0:
                    print(f"Checking package evidence at frozen path {len(results)}", flush=True)
                if (not folder.is_absolute() or ".." in folder.parts
                    or not any(key != root and under(key, root) for root in roots)
                    or any(under(key, path) for path in excluded)):
                    continue
                try:
                    client.send((folder, engine))
                    if not client.poll(args.path_timeout):
                        raise TimeoutError
                    launchers, state = client.recv()
                except (TimeoutError, EOFError, OSError) as error:
                    row["status"] = "package_read_timeout" if isinstance(error, TimeoutError) else "package_worker_failed"
                    stop_worker(client, worker)
                    client, worker = start_worker()
                    continue
                if launchers:
                    candidates.append((row, folder, launchers))
                else:
                    row["status"] = state
    finally:
        stop_worker(client, worker)
    with TemporaryDirectory(prefix="omnilist-frozen-package-proof-") as temp:
        profile = Path(temp)
        for number, (row, folder, desired) in enumerate(candidates, 1):
            if number == 1 or number % desktop_progress_interval == 0:
                print(f"Replaying package evidence {number} of {len(candidates)}", flush=True)
            try:
                observed = cli(binary, profile, "detect", path=str(folder), timeout=args.desktop_timeout)
            except subprocess.TimeoutExpired:
                row["status"] = "package_evidence_desktop_timeout"
                continue
            except subprocess.CalledProcessError as error:
                row["status"] = "package_evidence_desktop_failed"
                row["desktopExitCode"] = error.returncode
                continue
            if not observed or observed["engine"] != row["engine"]:
                row["status"] = "package_evidence_detect_disagrees"
            elif not observed["launcher"]:
                row["status"] = "verified_package_launcher_unselected"
            elif lexical(observed["launcher"]) in desired:
                row["status"] = "verified_package_and_launcher"
            else:
                row["status"] = "verified_package_launcher_disagrees"
    report = {"frozenTitles": len(frozen), "frozenInstalls": len(frozen_paths),
              "discoveryInventoryConfirmedInstalls": len(already),
              "frozenPathsExaminedSeparately": len(results), "desktopReplays": len(candidates),
              "pathEvidenceTimeoutSeconds": args.path_timeout,
              "desktopTimeoutSeconds": args.desktop_timeout,
              "statuses": dict(Counter(row["status"] for row in results)),
              "verifiedPackageByEngine": dict(Counter(row["engine"] for row in results
                                                      if row["status"].startswith("verified_package"))),
              "sha256": {name: digest(path) for name, path in {"queue": queue_file, "scope": scope_file,
                         "priorVetted": args.previous_vetted, "historicalFollowup": args.historical_followup,
                         "desktop": binary}.items()}}
    if args.review_batch:
        report["sha256"]["reviewBatch"] = digest(args.review_batch)
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
