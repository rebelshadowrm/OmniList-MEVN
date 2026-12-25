"""Replay the vetted historical paths through two Desktop CLI binaries."""

import argparse
import json
from pathlib import Path
import tempfile

from catalog_coverage import digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import ordinary


def under(path, parent):
    return path == parent or path.startswith(parent + "\\")


def expectation(case, check):
    if case == 9 and len(check["ue"]) == 1:
        return "Unreal", Path(check["launchers"][0])
    if case == 11 and len(check["dataMarkers"]) == 1:
        data = Path(check["dataMarkers"][0]).name.removesuffix("_Data").casefold()
        launchers = [Path(p) for p in check["launchers"] if Path(p).stem.casefold() == data]
        if len(launchers) != 1:
            raise ValueError("Expected one launcher matching the serialized Unity data")
        return "Unity", launchers[0]
    if case == 46 and (launcher := check.get("kirikiriLauncher")):
        return "KiriKiri", Path(launcher)
    return None, None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("before", "after", "cohort", "review", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    scope = json.loads((args.cohort / "scope.private.json").read_bytes())
    frozen = json.loads((args.cohort / "queue.private.json").read_bytes())
    review = json.loads(args.review.read_bytes())
    if len(review) != 6 or sum(len(row["checks"]) for row in review) != 9:
        raise ValueError("Expected the six reviewed historical folders and nine exact checks")
    roots = [lexical(path) for path in scope["roots"]]
    exclusions = [lexical(path) for path in scope["exclusions"]]
    frozen_paths = {lexical(install["path"]) for group in frozen for install in group["installs"]}
    results = []
    with tempfile.TemporaryDirectory(prefix="omnilist-vetted-") as tmp:
        for row in review:
            for check in row["checks"]:
                path = Path(check["path"])
                key = lexical(path)
                if (not path.is_absolute() or ".." in path.parts or not ordinary(path)
                    or not path.is_dir() or not any(key != root and under(key, root) for root in roots)
                    or any(under(key, excluded) for excluded in exclusions)
                    or any(under(key, frozen_path) or under(frozen_path, key) for frozen_path in frozen_paths)):
                    raise ValueError(f"Vetted case {row['case']} is no longer eligible")
                engine, launcher = expectation(row["case"], check)
                if launcher and not launcher.is_absolute():
                    launcher = path / launcher
                result = {"case": row["case"], "vettedEngine": engine}
                for phase in ("before", "after"):
                    detected = cli(getattr(args, phase).resolve(strict=True), Path(tmp) / phase, "detect", path=str(path))
                    observed = detected and detected["engine"]
                    if observed != (engine if phase == "after" else None):
                        raise ValueError(f"Unexpected {phase} detection in case {row['case']}")
                    if detected and (lexical(detected["launcher"]) != lexical(launcher) or detected["version"] is not None):
                        raise ValueError(f"Unexpected launch target or installed version in case {row['case']}")
                    result[phase] = observed
                results.append(result)
    positives = [result for result in results if result["vettedEngine"]]
    expected = {"Unreal", "Unity"}
    if any(check.get("kirikiriLauncher") for row in review for check in row["checks"]):
        expected.add("KiriKiri")
    if {row["vettedEngine"] for row in positives} != expected or len(positives) != len(expected):
        raise ValueError("Expected one independently vetted package per included engine")
    receipt = {
        "frozenTitles": len(frozen), "frozenInstalls": len(frozen_paths),
        "checkedPaths": len(results), "vettedPositiveInstalls": len(positives),
        "beforeDetected": sum(row["before"] is not None for row in positives),
        "afterDetected": sum(row["after"] is not None for row in positives),
        "otherPathsUnresolved": len(results) - len(positives),
        "sha256": {name: digest(getattr(args, name)) for name in ("before", "after", "review")},
        "cases": results,
    }
    write_json(args.output, receipt)
    print(json.dumps(receipt, indent=2))


if __name__ == "__main__":
    main()
