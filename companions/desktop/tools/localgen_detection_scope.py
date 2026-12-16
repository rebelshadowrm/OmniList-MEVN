"""Verify a detection denominator from saved LocalGen paths and static package evidence."""

import argparse
from collections import Counter, defaultdict
from itertools import islice
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import compact, digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import bounded_text, ordinary
from vetted_detection_replay import under
from windows_x86_replay import windows_machine


def export_paths(directory):
    exports = sorted(directory.glob("omnilist-avn-import*.json"))
    if not 1 <= len(exports) <= 32:
        raise ValueError("Expected a bounded directory of saved LocalGen exports")
    saved = {}
    engines = defaultdict(set)
    for path in exports:
        if not ordinary(path) or path.stat().st_size > 10_000_000:
            raise ValueError("Unsafe or oversized historical export")
        snapshot = json.loads(path.read_text(encoding="utf-8-sig"))
        if snapshot.get("format") != "omnilist.avn-local-import.v1" or len(snapshot["items"]) > 3_000:
            raise ValueError("Unexpected LocalGen export format")
        for row in snapshot["items"]:
            location = Path(row["path"])
            technical = (row.get("technical") or {}).get("engine")
            key = lexical(location)
            if technical in {"renpy", "unity"} and location.is_absolute() and ".." not in location.parts:
                saved[key] = location
                engines[key].add(technical)
    return saved, engines, exports


def renpy_payload(game):
    if not ordinary(game) or not game.is_dir():
        return False
    try:
        for path in islice(game.iterdir(), 256):
            if path.suffix.casefold() in {".rpa", ".rpy", ".rpyc"} and ordinary(path) and path.is_file():
                return True
    except OSError:
        return False
    return False


def renpy_bootstrap(path):
    text = bounded_text(path)
    return bool(text and any(line.lstrip().startswith("renpy.bootstrap.bootstrap(") for line in text.splitlines()))


def named_renpy_stub(exe, entries):
    """Recognize an alternate platform pair beside the sole Windows executable."""
    key = compact(exe.stem.removesuffix("-32"))
    if not key:
        return False
    partners = []
    for path in entries:
        if path.suffix.casefold() != ".py" or compact(path.stem) != key or not renpy_bootstrap(path):
            continue
        shell = bounded_text(path.with_suffix(".sh"))
        if shell and shell.startswith("#!") and ".py" in shell:
            partners.append(path)
    return len(partners) == 1


def renpy_runtime(folder, alternate):
    bootstrap = folder / "renpy/bootstrap.py"
    if ordinary(bootstrap) and bootstrap.is_file():
        return True
    if not alternate:
        return False
    common = bounded_text(folder / "renpy/common/00start.rpy")
    return bool(common and "label " in common and "renpy." in common)


def unity_payload(data, alternate):
    manager = data / "globalgamemanagers"
    if ordinary(manager) and manager.is_file():
        return True
    if not alternate:
        return False
    bundle = data / "data.unity3d"
    if not ordinary(bundle) or not bundle.is_file():
        return False
    try:
        with bundle.open("rb") as stream:
            return stream.read(8) == b"UnityFS\0"
    except OSError:
        return False


def local_evidence(folder, engine, *, alternate=False):
    if not ordinary(folder) or not folder.is_dir():
        return set(), "path_unavailable"
    try:
        entries = list(islice(folder.iterdir(), 257))
    except OSError:
        return set(), "path_unavailable"
    if len(entries) > 256:
        return set(), "directory_entry_bound"
    exes = [path for path in entries if path.suffix.casefold() == ".exe"
            and not path.stem.casefold().startswith("unins") and path.stem.casefold() != "python"
            and windows_machine(path) in (0x14C, 0x8664)]
    if engine == "renpy" and renpy_runtime(folder, alternate) and renpy_payload(folder / "game"):
        expected = {lexical(exe) for exe in exes if renpy_bootstrap(
            folder / f"{exe.stem.removesuffix('-32')}.py")}
        if alternate and not expected and len(exes) == 1 and named_renpy_stub(exes[0], entries):
            expected.add(lexical(exes[0]))
    elif engine == "unity" and windows_machine(folder / "UnityPlayer.dll") in (0x14C, 0x8664):
        expected = set()
        for exe in exes:
            data = folder / (exe.stem + "_Data")
            manifest = bounded_text(data / "app.info")
            if manifest and len(manifest.splitlines()) >= 2 and unity_payload(data, alternate):
                expected.add(lexical(exe))
    else:
        expected = set()
    return expected, "independently_vetted" if expected else "insufficient_package_evidence"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "exports", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--replay-all-vetted", action="store_true")
    parser.add_argument("--exact-path-batch", type=Path)
    parser.add_argument("--alternate-package-markers", action="store_true")
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen, cfg = (json.loads(path.read_bytes()) for path in (queue, scope))
    roots, excluded = [[lexical(path) for path in cfg[name]] for name in ("roots", "exclusions")]
    records = {lexical(row["path"]): (group["position"], row["engine"])
               for group in frozen for row in group["installs"]}
    saved, engines, exports = export_paths(args.exports)
    if args.exact_path_batch:
        selection = {lexical(row["path"]) for row in json.loads(args.exact_path_batch.read_bytes())}
        if not selection or not selection <= records.keys() & saved.keys():
            raise ValueError("Expected a pinned batch of exact saved and frozen paths")
        saved = {key: path for key, path in saved.items() if key in selection}
    counts = Counter()
    vetted = {}
    pending = []
    for key, path in sorted(saved.items()):
        if not any(key != root and under(key, root) for root in roots) or any(under(key, p) for p in excluded):
            continue
        counts["scopedHistoricalPaths"] += 1
        if len(engines[key]) != 1:
            counts["historicalEngineConflict"] += 1
            continue
        engine, = engines[key]
        launches, status = local_evidence(path, engine, alternate=args.alternate_package_markers)
        counts[status] += 1
        if not launches:
            continue
        frozen_record = records.get(key)
        desktop_engine = {"renpy": "Ren'Py", "unity": "Unity"}[engine]
        if frozen_record and frozen_record[1] == desktop_engine:
            counts["vettedRecordedInFrozenDesktop"] += 1
            vetted[key] = (frozen_record[0], desktop_engine, launches)
        elif frozen_record:
            counts["frozenEngineDisagreement"] += 1
        elif any(under(key, known) or under(known, key) for known in records):
            counts["nested_or_wrapper_overlap_review"] += 1
        else:
            pending.append((key, desktop_engine, launches))
    result = []
    binary = args.desktop_cli.resolve(strict=True)
    with TemporaryDirectory(prefix="omnilist-independent-detection-") as temp:
        profile = Path(temp)
        keys = sorted(vetted)
        sample = keys
        if len(keys) > 24 and not args.replay_all_vetted:
            sample = [keys[i * (len(keys) - 1) // 23] for i in range(24)]
        checks = [(key, *vetted[key]) for key in sample]
        checks.extend((key, None, engine, launches) for key, engine, launches in pending)
        for number, (key, position, engine, launches) in enumerate(checks, 1):
            observed = cli(binary, profile, "detect", path=str(saved[key]))
            detected = bool(observed and observed["engine"] == engine)
            launcher = bool(detected and observed["launcher"] and lexical(observed["launcher"]) in launches)
            scope_name = "frozenSample" if position is not None else "outsideFrozen"
            counts[scope_name + "Replayed"] += 1
            counts[scope_name + "Detected"] += detected
            counts[scope_name + "LauncherAgreed"] += launcher
            result.append({"path": str(saved[key]), "position": position, "engine": engine,
                           "detected": detected, "launcherAgreed": launcher})
            if number % 100 == 0:
                print(f"Replayed {number} of {len(checks)} vetted paths", flush=True)
    report = {"frozenTitles": len(frozen), "frozenInstalls": len(records), "savedExports": len(exports),
              "savedEnginePaths": len(saved), "replayedAllVetted": args.replay_all_vetted,
              "alternatePackageMarkers": args.alternate_package_markers, "counts": dict(counts),
              "sha256": {"queue": digest(queue), "scope": digest(scope), "desktop": digest(binary),
                         "exports": {file.name: digest(file) for file in exports}}}
    if args.exact_path_batch:
        report["sha256"]["exactPathBatch"] = digest(args.exact_path_batch)
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "replay.private.json", result)
    write_json(args.output / "vetted-frozen-paths.private.json", sorted(vetted))
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
