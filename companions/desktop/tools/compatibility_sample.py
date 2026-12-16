"""Summarize a bounded, read-only package sample using the desktop CLI."""
import argparse
from collections import Counter, deque
import json
from pathlib import Path
import subprocess
import tempfile


def sample(root, limit):
    queue = deque([(root, 0)])
    visited = 0
    while queue and limit and visited < 5000:
        path, depth = queue.popleft()
        visited += 1
        try:
            if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
                continue
            if (path / "renpy").is_dir() and (path / "game").is_dir():
                yield path
                limit -= 1
            elif depth < 5:
                queue.extend((p, depth + 1) for p in sorted(path.iterdir()) if p.is_dir())
        except OSError:
            continue


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", required=True, type=Path)
    parser.add_argument("--limit", type=int, default=6, help="maximum packages per root")
    parser.add_argument("roots", nargs="+", type=Path)
    args = parser.parse_args()
    signatures = Counter()
    failures = 0
    with tempfile.TemporaryDirectory() as data:
        for root in args.roots:
            for path in sample(root, args.limit):
                result = subprocess.run(
                    [args.cli, "--data", data],
                    input=json.dumps({"op": "compatibility", "path": str(path)}),
                    capture_output=True, text=True, encoding="utf-8"
                )
                if result.returncode:
                    failures += 1
                else:
                    signatures[json.dumps(json.loads(result.stdout), sort_keys=True)] += 1
    print(json.dumps({"failed": failures, "examined": sum(signatures.values()) + failures,
                      "layouts": [dict(count=count, **json.loads(key))
                                  for key, count in signatures.items()]}, indent=2))


if __name__ == "__main__":
    main()
