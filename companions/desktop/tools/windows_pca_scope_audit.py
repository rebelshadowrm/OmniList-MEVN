"""Reconcile existing Windows compatibility records with frozen Desktop paths."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from catalog_coverage import digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import ordinary
from frozen_package_verification import electron_evidence
from launcher_scope_audit import local_path
from localgen_detection_scope import local_evidence
from vetted_detection_replay import under


STORE = r"Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Compatibility Assistant\Store"
STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}")
MAX_BYTES = 2 * 1024 * 1024
MAX_RECORDS = 10_000


def absolute_executable(value):
    candidate = local_path(value)
    if not candidate or candidate.suffix.casefold() != ".exe":
        return None
    if any(char in value for char in "\x00\ufffd\r\n|") or any(":" in part for part in candidate.parts[1:]):
        return None
    return candidate


def launch_dictionary(path):
    if not ordinary(path) or not path.is_file():
        raise ValueError("Expected an ordinary PCA launch dictionary")
    with path.open("rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("PCA launch dictionary exceeds the byte bound")
    encoding = "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    lines = raw.decode(encoding, errors="replace").splitlines()
    if len(lines) > MAX_RECORDS:
        raise ValueError("PCA launch dictionary exceeds the record bound")
    paths = {}
    for line in lines:
        value, separator, stamp = line.partition("|")
        if not separator or not STAMP.fullmatch(stamp) or not (path_value := absolute_executable(value)):
            continue
        try:
            datetime.strptime(stamp, "%Y-%m-%d %H:%M:%S.%f")
        except ValueError:
            continue
        paths[lexical(path_value)] = path_value
    return paths, len(lines), sha256(raw).hexdigest()


def compatibility_store():
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STORE) as key:
            count = winreg.QueryInfoKey(key)[1]
            if count > MAX_RECORDS:
                raise ValueError("PCA compatibility store exceeds the record bound")
            paths = {
                lexical(path): path for i in range(count)
                if (path := absolute_executable(winreg.EnumValue(key, i)[0]))
            }
    except (FileNotFoundError, PermissionError) as error:
        return {}, {"status": type(error).__name__}
    return paths, {"status": "read", "records": count, "literalExecutablePaths": len(paths)}


def package_launchers(folder, engine):
    if engine in {"Ren'Py", "Unity"}:
        hint = "renpy" if engine == "Ren'Py" else "unity"
        return local_evidence(folder, hint, alternate=True)[0]
    if engine == "Electron":
        return electron_evidence(folder)
    return set()


def counts(paths, owners):
    return {"installs": len(paths), "titleGroups": len({owners[key][0] for key in paths})}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "previous-vetted", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    queue = args.cohort / "queue.private.json"
    scope = args.cohort / "scope.private.json"
    groups, cfg, prior = [json.loads(path.read_bytes()) for path in (queue, scope, args.previous_vetted)]
    owners = {lexical(install["path"]): (group["position"], ordinal, install)
              for group in groups for ordinal, install in enumerate(group["installs"])}
    previous = {lexical(path) for path in prior}
    if len(previous) != len(prior) or not previous <= owners.keys():
        raise ValueError("Earlier independent evidence differs from the frozen cohort")
    roots, exclusions = ([lexical(value) for value in cfg[key]] for key in ("roots", "exclusions"))
    binary = args.desktop_cli.resolve(strict=True)
    dictionary = Path(os.environ["SystemRoot"]) / "appcompat/PCA/PcaAppLaunchDic.txt"
    launch, record_count, source_hash = launch_dictionary(dictionary)
    registry, registry_counts = compatibility_store()
    in_scope = {key: path for key, path in launch.items() if any(under(key, root) for root in roots)}
    registry_scope = {key for key in registry if any(under(key, root) for root in roots)}
    evidence = defaultdict(set)
    outside = Counter()
    for key, path in sorted(in_scope.items()):
        if any(under(key, excluded) for excluded in exclusions):
            outside["excluded"] += 1
            continue
        candidates = [owner for owner in owners if key != owner and under(key, owner)]
        if candidates:
            evidence[max(candidates, key=len)].add(key)
        elif ordinary(Path(path)) and Path(path).is_file():
            outside["present_outside_frozen"] += 1
        else:
            outside["unavailable_outside_frozen"] += 1

    results, verified = [], set()
    with TemporaryDirectory(prefix="omnilist-pca-audit-") as tmp:
        for key, history in sorted(evidence.items()):
            position, ordinal, item = owners[key]
            row = {"position": position, "ordinal": ordinal, "engine": item["engine"], "launchPathCount": len(history)}
            results.append(row)
            folder = Path(item["path"])
            if not ordinary(folder) or not folder.is_dir():
                row["status"] = "package_unavailable"
                continue
            matched = package_launchers(folder, item["engine"]) & history
            if not matched:
                row["status"] = "history_without_current_package_launcher"
                continue
            try:
                detected = cli(binary, Path(tmp), "detect", path=str(folder), timeout=50)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                row["status"] = "desktop_replay_incomplete"
                continue
            if not detected or detected["engine"] != item["engine"] or lexical(detected.get("launcher") or "") not in matched:
                row["status"] = "desktop_launcher_or_engine_disagrees"
                continue
            row["status"] = "verified_current_launcher"
            verified.add(key)

    report = {
        "launchDictionary": {"records": record_count, "literalExecutablePaths": len(launch), "inScopePaths": len(in_scope),
                             "sha256": source_hash},
        "compatibilityStore": {**registry_counts, "inScopePaths": len(registry_scope),
                               "sameScopedLaunchPaths": len(registry_scope & in_scope.keys())},
        "frozen": counts(owners, owners),
        "frozenInstallPathsInHistory": counts(evidence, owners),
        "verifiedFromHistory": counts(verified, owners),
        "overlapWithPreviousIndependentInventory": counts(verified & previous, owners),
        "newIndependentInstalls": counts(verified - previous, owners),
        "previousIndependentInventory": counts(previous, owners),
        "independentInventory": counts(previous | verified, owners),
        "outsideOrExcludedExecutionPaths": dict(outside),
        "replay": dict(Counter(row["status"] for row in results)),
        "sha256": {"queue": digest(queue), "scope": digest(scope), "desktop": digest(binary),
                   "previousIndependentInventory": digest(args.previous_vetted)},
    }
    args.output.mkdir(parents=True, exist_ok=True)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    write_json(args.output / "independent-vetted-union.private.json", sorted(previous | verified))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
