"""Count Ren'Py shipped build manifests in a bounded, read-only sample of a saved LocalGen export."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import random
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("export", "config", "cli", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    if os.name != "nt":
        raise SystemExit("This audit expects a saved Windows LocalGen export.")
    roots = {PureWindowsPath(p) for p in json.loads(args.config.read_bytes())["roots"].values()}
    home = PureWindowsPath(os.environ["USERPROFILE"])
    named_roots = {r for r in roots if r.is_absolute() and len(r.parts) > 1 and not r.drive.startswith("\\\\")
                   and not r.is_relative_to(home) and not home.is_relative_to(r)}
    # A configured drive is never enumerated. Only exact installation paths already
    # recorded in the export are eligible. Windows and user-profile trees stay out.
    drives = {r.drive.casefold() for r in roots if r.is_absolute() and len(r.parts) == 1
              and not r.drive.startswith("\\\\") and r.drive.casefold() != home.drive.casefold()}
    system_folders = {"users", "windows", "programdata", "program files", "program files (x86)",
                      "recovery", "system volume information", "$recycle.bin"}

    def in_scope(path):
        return path.is_absolute() and len(path.parts) >= 3 and ".." not in path.parts and all(
            part.casefold() not in system_folders for part in path.parts[1:]) and (
                any(path.is_relative_to(r) for r in named_roots) or path.drive.casefold() in drives)
    with tempfile.TemporaryDirectory(prefix="omnilist-manifest-audit-") as scratch:
        data = Path(scratch)
        external = data / "fixture-saves"
        cli = args.cli.resolve(strict=True)
        source = args.export.read_bytes()
        rows = json.loads(source)["items"]
        eligible = {"localgen_version_unknown": {}, "localgen_version_recorded": {}}
        for row in rows:
            raw = row.get("path")
            if not isinstance(raw, str) or row.get("technical", {}).get("engine") != "renpy":
                continue
            path = PureWindowsPath(raw)
            if not in_scope(path):
                continue
            owned = row.get("versions", {}).get("owned")
            key = "localgen_version_recorded" if owned else "localgen_version_unknown"
            eligible[key].setdefault(path, owned)

        randomizer = random.Random(20261130)
        results = {}
        for key, limit in [("localgen_version_unknown", 48), ("localgen_version_recorded", 24)]:
            candidates = eligible[key]
            sample = randomizer.sample(sorted(candidates), min(limit, len(candidates)))
            counts = Counter(eligible=len(candidates), sampled=len(sample))
            for path in sample:
                response = subprocess.run([cli, "--data", data, "--renpy-save-root", external],
                                          input=json.dumps({"op": "version_audit", "path": str(path),
                                                            "packaged_only": True}),
                                          encoding="utf-8", capture_output=True, timeout=12)
                if response.returncode:
                    counts["installation_unavailable_or_unsafe"] += 1
                    continue
                result = json.loads(response.stdout)
                counts[result["state"]] += 1
                if result["state"] == "declaration":
                    counts["loose_script_" + result["looseScript"]] += 1
                old = candidates[path]
                if result["state"] == "declaration" and isinstance(old, str) and old:
                    counts["exact_agreement" if result["version"] == old else "different_version_text"] += 1
            results[key] = dict(counts)
        # The stored export and the registered folders are never modified.
        assert hashlib.sha256(source).digest() == hashlib.sha256(args.export.read_bytes()).digest()
    report = {"savedExportRows": len(rows), "configuredScopes": len(named_roots) + len(drives), "realScope": results,
              "dataRead": "Exact installation path, bounded build manifest, and loose declarations for manifest hits",
              "comparison": "Historical LocalGen hints, no live reference app or publisher data",
              "personalAppProfilesRead": False, "fixtureDatabaseOnly": True, "filesExecuted": False}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
