"""Verify a bounded RAWG review batch using launcher resources and package release references."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from catalog_coverage import digest, exact, write_json
from desktop_scan_baseline import cli
from f95_archive_evidence import DECLARED, bounded_text, ordinary
from launcher_scope_audit import local_path
from package_reference_audit import SOURCES, URL, reference
from rawg_snapshot_audit import PLACEHOLDERS, package_location


DOCUMENT_CREDIT = re.compile(r"(?im)^(?:developer|developed by|created by|author)[ \t]*:[ \t]*(.{1,120})$")
STEAM_APP = re.compile(r"/app/([1-9][0-9]{0,11})(?:/[^/]+)?/?")
VERSION_COMMAND = """
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:OMNILIST_AUDIT_PE)
[PSCustomObject]@{name=$v.ProductName; company=$v.CompanyName; description=$v.FileDescription} |
    ConvertTo-Json -Compress
"""


def version_info(launcher):
    result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", VERSION_COMMAND],
                            env={**os.environ, "OMNILIST_AUDIT_PE": str(launcher)},
                            check=True, capture_output=True, timeout=15)
    return json.loads(result.stdout.decode("utf-8"))


def package_documents(folder, candidate=None):
    if not ordinary(folder):
        return set(), set(), 0
    credits, references = set(), set()
    files = 0
    for name in SOURCES:
        if not (body := bounded_text(folder / name)):
            continue
        files += 1
        credits.update(exact(credit.rstrip(".")) for credit in DOCUMENT_CREDIT.findall(body))
        for match in URL.finditer(body):
            value = match[0].rstrip(".,;")
            if pair := reference(value):
                references.add(pair)
            try:
                parsed = urlsplit(value)
            except ValueError:
                continue
            if parsed.scheme not in {"http", "https"} or parsed.query or parsed.fragment:
                continue
            if (candidate and parsed.netloc.lower() == "rawg.io"
                and parsed.path.rstrip("/") == f"/games/{candidate['slug']}"):
                references.add(("RAWG", candidate["id"]))
            if parsed.netloc.lower() == "store.steampowered.com" and (app := STEAM_APP.fullmatch(parsed.path)):
                references.add(("Steam", app[1]))
    return credits - PLACEHOLDERS, references, files


def check_install(install, candidate, binary, profile, roots, exclusions):
    folder = package_location(install, roots, exclusions)
    if not folder:
        return {"status": "package_unavailable"}
    credits, refs, files = package_documents(folder, candidate)
    item = {"documentsRead": files, "documentCredit": bool(credits), "publicReferences": sorted(refs),
            "documentCreditAgrees": bool(credits) and credits == set(candidate["developers"])}
    try:
        live = cli(binary, profile, "detect", path=str(folder), timeout=45)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return {**item, "status": "desktop_probe_incomplete"}
    launcher = local_path((live or {}).get("launcher") or "")
    parent = local_path(str(folder))
    if not (launcher and launcher.parent == parent and launcher.suffix.casefold() == ".exe"
            and ordinary(Path(launcher)) and Path(launcher).is_file()):
        return {**item, "status": "launcher_unverified"}
    item["desktopAuthoredTitleAgrees"] = live["titleSource"] in DECLARED and exact(live["title"]) == candidate["title"]
    try:
        metadata = version_info(Path(launcher))
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError, ValueError):
        return {**item, "status": "version_resource_unavailable"}
    name, company, description = (exact(metadata.get(field) or "") for field in ("name", "company", "description"))
    item["peProduct"] = bool(name)
    item["peCompany"] = company not in PLACEHOLDERS
    item["peDescription"] = bool(description)
    item["peProductAndCompanyAgree"] = (name == candidate["title"] and item["peCompany"]
                                        and {company} == set(candidate["developers"]))
    return {**item, "status": "checked"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("cohort", "review", "desktop-cli", "output"):
        parser.add_argument("--" + arg, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    queue, scope = (args.cohort / f"{field}.private.json" for field in ("queue", "scope"))
    frozen, config, batch = (json.loads(path.read_bytes()) for path in (queue, scope, args.review))
    roots, exclusions = [[local_path(path) for path in config[name]] for name in ("roots", "exclusions")]
    if None in roots or None in exclusions or not 0 < len(batch) <= 8 or len({row["position"] for row in batch}) != len(batch):
        raise ValueError("Expected at most eight distinct frozen positions and local scope")
    results = []
    with TemporaryDirectory(prefix="omnilist-rawg-package-review-") as temp:
        for row in batch:
            group = frozen[row["position"]]
            if row["position"] != group["position"] or row["priorCandidate"] or len(row["candidates"]) != 1:
                raise ValueError("Expected a newly uncovered, unambiguous RAWG candidate")
            copies = [check_install(install, row["candidates"][0], args.desktop_cli, Path(temp), roots, exclusions)
                      for install in group["installs"]]
            results.append({"position": row["position"], "copies": copies})
    installs = [item for row in results for item in row["copies"]]
    flags = ("desktopAuthoredTitleAgrees", "peProduct", "peCompany", "peDescription", "peProductAndCompanyAgree",
             "documentCredit", "documentCreditAgrees")
    report = {
        "groups": len(results), "installs": len(installs), "documentsRead": sum(row.get("documentsRead", 0) for row in installs),
        "statuses": dict(Counter(row["status"] for row in installs)),
        "evidenceByInstall": {flag: sum(bool(row.get(flag)) for row in installs) for flag in flags},
        "publicReferencesByProvider": dict(Counter(provider for row in installs for provider, _ in row.get("publicReferences", []))),
        "sha256": {name: digest(path) for name, path in (
            ("queue", queue), ("scope", scope), ("review", args.review), ("desktop", args.desktop_cli))}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
