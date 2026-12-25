"""Check registered Windows install locations against the frozen Desktop scope."""

import argparse
import json
from pathlib import Path
import winreg

from catalog_coverage import digest, write_json
from launcher_scope_audit import local_path


KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
VIEWS = {"machine64": (winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_64KEY),
         "machine32": (winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_32KEY),
         "user64": (winreg.HKEY_CURRENT_USER, winreg.KEY_WOW64_64KEY),
         "user32": (winreg.HKEY_CURRENT_USER, winreg.KEY_WOW64_32KEY)}


def locations(hive, view):
    access = winreg.KEY_READ | view
    try:
        base = winreg.OpenKey(hive, KEY, access=access)
    except FileNotFoundError:
        return {"available": False}, set()
    candidates = set()
    with base:
        count = winreg.QueryInfoKey(base)[0]
        if count > 10_000:
            raise ValueError("Registry entry count exceeds the audit bound")
        for index in range(count):
            name = winreg.EnumKey(base, index)
            try:
                with winreg.OpenKey(base, name, access=access) as row:
                    value, kind = winreg.QueryValueEx(row, "InstallLocation")
            except FileNotFoundError:
                continue
            if kind == winreg.REG_SZ and 0 < len(value) <= 1024:
                if path := local_path(value.strip()):
                    candidates.add(path)
    return {"available": True, "registrations": count, "distinctLiteralLocations": len(candidates)}, candidates


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    scope, queue = (args.cohort / f"{field}.private.json" for field in ("scope", "queue"))
    cfg, groups = (json.loads(file.read_bytes()) for file in (scope, queue))
    roots, excluded = [[local_path(path) for path in cfg[field]] for field in ("roots", "exclusions")]
    frozen = {local_path(row["path"]): (group["position"], ordinal)
              for group in groups for ordinal, row in enumerate(group["installs"])}
    report = {"views": {}, "frozenTitleGroups": len(groups), "frozenInstalls": len(frozen),
              "sha256": {"scope": digest(scope), "queue": digest(queue)}}
    if None in frozen or None in roots or None in excluded:
        raise ValueError("Expected a frozen local Windows cohort")
    scoped = set()
    for name, (hive, view) in VIEWS.items():
        meta, paths = locations(hive, view)
        selected = {path for path in paths if any(path == root or root in path.parents for root in roots)
                    and not any(path == skip or skip in path.parents for skip in excluded)}
        report["views"][name] = {**meta, "inScopeLocations": len(selected)}
        scoped.update(selected)
    exact = scoped & frozen.keys()
    report.update(inScopeDistinctLocations=len(scoped), exactFrozenInstalls=len(exact),
                  exactFrozenTitleGroups=len({frozen[path][0] for path in exact}),
                  otherInScopeLocations=len(scoped - exact))
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    if scoped:
        write_json(args.output / "scoped-review.private.json", [
            {"location": str(path), "frozenPositionAndOrdinal": frozen.get(path)} for path in sorted(scoped)
        ])
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
