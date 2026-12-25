"""Exercise production paths using an isolated Windows profile, not a live install.

From the Desktop root in PowerShell with installed project dependencies:

  $env:OMNI_BENCH_DIR = Join-Path $PWD "artifacts\\restart-smoke"
  python tools/startup_perf/prepare_restart.py baseline 0.4.42 --source $OldCheckout
  python tools/startup_perf/prepare_restart.py test 0.4.43
  python tools/startup_perf/fixture.py restart 18
  python tools/startup_perf/restart_suite.py test --output smoke.jsonl

The scratch directory must be new. The throwaway key signs only a receipt
writer. No setup is installed. To use a version-matched reopening, prepare
another copy with label receipt and the receipt version 1.0.1, then pass
--reopen receipt. Without that flag the app must leave the installer receipt
pending. Use --cases edit blocker peer for the smallest regression run.

For the paired pressure trial use --cases legacy blocker edit --reps 5.
Use --tag remapped --masked library-masked.db only with a matching synthetic
fixture produced by tools/stability/remap.py. Do not pass a real database.
"""
from __future__ import annotations

import argparse
import contextlib
from pathlib import Path

from fixture import BENCH, dump
from restart_peer import trial as check_relaunch
from restart_updates import attempt
from restart_wal import trial as check_wal


CHECKS = ("edit", "blocker", "lost", "dirty", "rollback", "retry", "peer", "wal")


def run(args, case, index):
    if case == "peer":
        result = check_relaunch(args)
    elif case == "wal":
        result = check_wal(args, index)
    else:
        options = argparse.Namespace(**vars(args))
        options.mode = case
        options.slow_helper = case not in ("legacy", "blocker")
        options.coincident_edits = 30 if case in ("legacy", "blocker") else 0
        if case == "legacy":
            options.build = args.previous
        result = attempt(options, index)
    return {"case": case, "run": index + 1, **result}


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("build")
    parser.add_argument("--previous", default="baseline")
    parser.add_argument("--reopen")
    parser.add_argument("--tag", default="restart")
    parser.add_argument("--masked", type=Path)
    parser.add_argument("--cases", choices=(*CHECKS, "legacy"), nargs="+", default=CHECKS)
    parser.add_argument("--reps", type=int, default=1, help="repeat edit, legacy and blocker")
    parser.add_argument("--output", type=Path, help="new JSONL file in the scratch directory")
    args = parser.parse_args()
    args.legacy = False
    if args.masked:
        args.masked = BENCH / args.masked
    assert args.reps > 0
    with contextlib.ExitStack() as stack:
        out = None
        if args.output:
            path = (BENCH / args.output).resolve()
            assert path.parent == BENCH
            out = stack.enter_context(path.open("x", encoding="utf-8"))
        for case in args.cases:
            repeats = args.reps if case in ("edit", "legacy", "blocker") else 1
            for index in range(repeats):
                record = dump(run(args, case, index))
                print(record, flush=True)
                if out:
                    print(record, file=out, flush=True)


if __name__ == "__main__":
    main()
