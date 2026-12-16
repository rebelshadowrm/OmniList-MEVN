"""Verify the Ren'Py x86 fallback on frozen paths without running game code."""

import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import struct
from tempfile import TemporaryDirectory

from catalog_coverage import digest, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import bounded_text, ordinary
from vetted_detection_replay import under


def windows_machine(path):
    if not ordinary(path) or not path.is_file():
        return None
    try:
        with path.open("rb") as data:
            header = data.read(64)
            if len(header) != 64 or header[:2] != b"MZ":
                return None
            offset, = struct.unpack_from("<I", header, 60)
            if not 64 <= offset <= 4096:
                return None
            data.seek(offset)
            pe = data.read(6)
            return int.from_bytes(pe[4:], "little") if len(pe) == 6 and pe[:4] == b"PE\0\0" else None
    except OSError:
        return None


def windows_x86(path):
    return windows_machine(path) == 0x014C


def inspect_launcher(folder):
    launchers = sorted(path for path in folder.glob("*.exe") if ordinary(path) and path.is_file()
                       and path.stem.casefold() != "python" and not path.stem.casefold().startswith("unins"))
    legacy = [path for path in launchers if path.stem.endswith("-32")]
    if len(legacy) != len(launchers) or len(legacy) != 1:
        return None, "ambiguous_executables"
    path, = legacy
    if not windows_x86(path):
        return None, "non_x86_executable"
    bootstrap = bounded_text(folder / (path.stem[:-3] + ".py"))
    if not bootstrap or not any(line.lstrip().startswith("renpy.bootstrap.bootstrap(")
                                for line in bootstrap.splitlines()):
        return None, "no_bootstrap_script"
    if not any(windows_x86(folder / "lib" / runtime / name)
               for runtime in ("windows-i686", "py2-windows-i686") for name in ("python.exe", "pythonw.exe")):
        return None, "no_packaged_x86_runtime"
    return path, "vetted_x86"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("cohort", "inventory", "prior-vetted-db", "before", "after", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{kind}.private.json" for kind in ("queue", "scope"))
    load = lambda path: json.loads(path.read_bytes())
    frozen, config, inventory = (load(path) for path in (queue, scope, args.inventory))
    prior_db = args.prior_vetted_db.resolve(strict=True)
    with closing(sqlite3.connect(prior_db.as_uri() + "?mode=ro&immutable=1", uri=True)) as conn:
        prior_paths = {lexical(path) for path, in conn.execute("SELECT path FROM installation")}
    frozen_paths = {lexical(install["path"]) for group in frozen for install in group["installs"]}
    if not prior_paths or not prior_paths <= frozen_paths:
        raise ValueError("Prior vetted install database is outside the frozen scope")
    roots, excluded = [[lexical(path) for path in config[key]] for key in ("roots", "exclusions")]
    before, after = (path.resolve(strict=True) for path in (args.before, args.after))
    residues = [row for row in inventory if not row["hasUsualExe"]]
    others = [row for row in inventory if row["hasUsualExe"]]
    # Spread ten controls across the known candidate index.
    controls = [others[i * (len(others) - 1) // 9] for i in range(10)] if len(others) >= 10 else others
    status = Counter()
    vetted_x86 = set()
    results = []
    with TemporaryDirectory(prefix="omnilist-x86-replay-") as temp:
        for row in (*residues, *controls):
            group = frozen[row["position"]]
            install = group["installs"][row["ordinal"]]
            folder = Path(install["path"])
            key = lexical(folder)
            if (row["position"] != group["position"] or install["engine"] != "Ren'Py"
                or not folder.is_absolute() or ".." in folder.parts or not ordinary(folder)
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, path) for path in excluded)):
                raise ValueError("Pinned x86 package is outside the current frozen scope")
            old = cli(before, Path(temp) / "before", "detect", path=str(folder))
            new = cli(after, Path(temp) / "after", "detect", path=str(folder))
            if not old or not new or any(old[key] != new[key] for key in ("engine", "title", "titleSource", "version")):
                raise ValueError("Detector changed package identity metadata")
            if row["hasUsualExe"]:
                if old["launcher"] != new["launcher"]:
                    raise ValueError("Conventional launch target changed")
                outcome = "control_unchanged"
            else:
                expected, outcome = inspect_launcher(folder)
                if old["launcher"] or bool(new["launcher"]) != bool(expected):
                    raise ValueError("Detector disagrees with independent launcher checks")
                if expected:
                    if lexical(new["launcher"]) != lexical(expected):
                        raise ValueError("Detected the wrong x86 launcher")
                    vetted_x86.add(key)
            status[outcome] += 1
            results.append({"position": row["position"], "ordinal": row["ordinal"], "status": outcome,
                            "beforeLauncher": bool(old["launcher"]), "afterLauncher": bool(new["launcher"])})
    report = {"frozenTitles": len(frozen), "frozenInstalls": sum(len(group["installs"]) for group in frozen),
              "x86OnlyCandidates": len(residues), "controlInstalls": len(controls), "status": dict(status),
              "vettedX86OutsidePriorReplayPaths": len(vetted_x86 - prior_paths),
              "vettedX86Overlap": len(vetted_x86 & prior_paths),
              "independentlyVettedFrozenInstalls": len(vetted_x86 | prior_paths),
              "sha256": {key: digest(path) for key, path in
                         {"queue": queue, "scope": scope, "inventory": args.inventory,
                          "priorVetted": prior_db, "before": before, "after": after}.items()}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: value for key, value in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
