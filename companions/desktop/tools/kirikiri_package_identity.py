"""Verify a supplemental KiriKiri work from local package credits and VNDB."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from catalog_coverage import catalog, compact, copy_value, digest, exact, index, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import historic_references, ordinary
from vetted_detection_replay import under
from vndb_release_audit import release_rows


def matching_windows_releases(dump, work):
    linked, windows = set(), set()
    official, engines, creators, developers = {}, {}, {}, defaultdict(set)
    tables = {"releases", "releases_producers", "releases_vn", "engines", "releases_platforms", "producers"}
    for table, fields in release_rows(dump, tables):
        entity = fields[0]
        if table == "releases" and fields[21] == "t" and fields[18] == "f":
            official[entity] = fields[24]
        elif table == "releases_vn" and fields[1] == work and fields[2] in {"complete", "partial"}:
            linked.add(entity)
        elif table == "releases_platforms" and fields[1] == "win":
            windows.add(entity)
        elif table == "engines":
            engines[entity] = compact(copy_value(fields[1]))
        elif table == "releases_producers" and fields[2] == "t":
            developers[entity].add(fields[1])
        elif table == "producers":
            creators[entity] = {exact(copy_value(name)) for name in fields[3:5]} - {""}
    return {release: {name for creator in developers[release] for name in creators.get(creator, ())}
            for release in linked & windows if engines.get(official.get(release)) == "kirikiri"}


def credit_line(line, titles, developers):
    normalized = exact(line)
    letters = [offset for offset, char in enumerate(normalized) if char.isalnum()]
    key = compact(normalized)
    for title in titles:
        if not key.startswith(title):
            continue
        after_title = letters[len(title) - 1] + 1
        remainder = normalized[after_title:]
        if remainder and not remainder[0].isalnum() and any(name in remainder for name in developers):
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "review", "legacy-dir", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    config = json.loads(scope.read_bytes())
    [case] = [row for row in json.loads(args.review.read_bytes()) if row["case"] == 46]
    [package] = [row for row in case["checks"] if row.get("kirikiriLauncher")]
    folder = Path(package["path"])
    key = lexical(folder)
    frozen_paths = {lexical(i["path"]) for group in frozen for i in group["installs"]}
    if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder) or not folder.is_dir()
        or not any(key != lexical(root) and under(key, lexical(root)) for root in config["roots"])
        or any(under(key, lexical(exclusion)) for exclusion in config["exclusions"])
        or any(under(key, path) or under(path, key) for path in frozen_paths)):
        raise ValueError("Supplemental package is outside the reviewed scope")
    binary = args.desktop_cli.resolve(strict=True)
    with TemporaryDirectory(prefix="omnilist-kirikiri-identity-") as tmp:
        observed = cli(binary, Path(tmp), "detect", path=str(folder))
    if (not observed or observed["engine"] != "KiriKiri"
        or lexical(observed["launcher"]) != lexical(folder / package["kirikiriLauncher"])):
        raise ValueError("Desktop no longer agrees with the vetted launch target")
    references, archives = historic_references(args.legacy_dir, [{"position": 0, "installs": case["checks"]}], "VNDB")
    [work] = references[0]
    _, labels, _ = catalog(args.vndb_dump)
    titles = index(labels, compact)
    unique_titles = {key for kind, title in labels[work] if kind == "official_title"
                     and len(key := compact(title)) >= 8 and set(titles[key]) == {work}}
    releases = matching_windows_releases(args.vndb_dump, work)
    developers = {name for names in releases.values() for name in names if len(compact(name)) >= 4}
    files = []
    checked = 0
    for path in folder.glob("*.txt"):
        if not ordinary(path) or not path.is_file() or path.stat().st_size > 65_536:
            continue
        checked += 1
        body = path.read_bytes()
        for encoding in ("utf-8-sig", "cp932"):
            try:
                text = body.decode(encoding)
            except UnicodeError:
                continue
            if lines := [n for n, line in enumerate(text.splitlines(), 1) if credit_line(line, unique_titles, developers)]:
                files.append({"sha256": digest(path), "lines": lines})
            break
    report = {
        "frozenTitles": len(frozen), "frozenInstalls": len(frozen_paths),
        "supplementalInstallationsChecked": 1, "supplementalVndbWorksCorroborated": int(bool(files)),
        "officialCompatibleWindowsReleases": len(releases), "localTextFilesChecked": checked,
        "matchingCreditFiles": len(files), "installedReleaseVerified": False,
        "sha256": {"review": digest(args.review), "vndbDump": digest(args.vndb_dump), "desktopCli": digest(binary),
                   "historicalExports": list(archives.values())},
    }
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "provider-review.private.json", {"case": case["case"], "work": work, "creditFiles": files})
    print(json.dumps({k: v for k, v in report.items() if k != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
