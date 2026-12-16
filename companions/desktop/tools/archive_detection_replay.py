"""Compare Desktop Ren'Py detection against a pinned package batch."""

import argparse
from collections import Counter
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import digest, exact, write_json
from compiled_options_audit import ARCHIVE_NAMES, archive_declarations, fallback_archive_names
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import ordinary
from vetted_detection_replay import under


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "batch", "before", "after", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--alternate-archives", action="store_true")
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen, config, batch = (json.loads(path.read_bytes()) for path in (queue, scope, args.batch))
    roots, excluded = [[lexical(path) for path in config[key]] for key in ("roots", "exclusions")]
    before, after = (path.resolve(strict=True) for path in (args.before, args.after))
    counts = Counter()
    evidence = []
    with TemporaryDirectory(prefix="omnilist-rpa-replay-") as temp:
        for target in batch:
            position = target["position"]
            group = frozen[position]
            if group["position"] != position or len(group["installs"]) != 1:
                raise ValueError("Archive batch does not match the frozen cohort")
            install, = group["installs"]
            folder = Path(install["path"])
            key = lexical(folder)
            if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder)
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, path) for path in excluded)):
                counts["unavailable"] += 1
                continue
            baseline = cli(before, Path(temp) / "before", "detect", timeout=30, path=str(folder))
            candidate = cli(after, Path(temp) / "after", "detect", timeout=30, path=str(folder))
            if (not baseline or baseline["titleSource"] != install["titleSource"]
                or exact(baseline["title"]) != group["titleKey"] or baseline["engine"] != install["engine"]):
                raise ValueError("Before build does not reproduce the frozen installation")
            game = folder / "game"
            names = fallback_archive_names(game) if args.alternate_archives else ARCHIVE_NAMES
            metadata = archive_declarations(game, extended=True, compare_source=True, wide_index=True, names=names)
            verified = bool(candidate and metadata and metadata.get("agreedWithSource")
                            and metadata["name"] == (candidate["title"],))
            same_launcher = (candidate and baseline["launcher"] and candidate["launcher"]
                             and lexical(baseline["launcher"]) == lexical(candidate["launcher"])
                             and baseline["engine"] == candidate["engine"])
            if not same_launcher:
                state = "lost_or_changed_launcher"
            elif candidate["titleSource"] == "RPA options.rpy config.name":
                state = "archived_title_corroborated" if verified else "archived_title_needs_review"
            else:
                state = "launcher_title_retained" if baseline["title"] == candidate["title"] else "other_title_change"
            counts[state] += 1
            evidence.append({"position": position, "status": state, "beforeTitle": baseline["title"],
                             "afterTitle": candidate["title"] if candidate else None,
                             "afterTitleSource": candidate["titleSource"] if candidate else None})
    inputs = {"queue": queue, "scope": scope, "batch": args.batch, "before": before, "after": after}
    report = {"batchInstalls": len(batch), "status": dict(counts),
              "sha256": {name: digest(path) for name, path in inputs.items()}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", evidence)
    print(json.dumps({"batchInstalls": len(batch), "status": dict(counts)}, indent=2))


if __name__ == "__main__":
    main()
