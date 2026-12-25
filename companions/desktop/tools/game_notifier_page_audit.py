"""Check a small public sitemap batch by page title, project link and local evidence."""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
import zlib
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from bs4 import BeautifulSoup

from catalog_coverage import digest, exact, write_json
from compiled_options_audit import fallback_archive_names, member_range, read_rpa_index
from creator_project_audit import load
from desktop_scan_baseline import cli
from f95_archive_evidence import DECLARED, DISTINCT_EDITION, bounded_text, canonical_thread, ordinary
from game_notifier_sitemap_audit import GAME_URL, HOST
from launcher_scope_audit import local_path
from package_reference_audit import GUI_ABOUT, URL
from rawg_snapshot_audit import package_credit, package_location
from release_badge_audit import PACKAGE_SOURCES, release_key


def game_url(value):
    parsed = urlsplit(value)
    return (parsed.scheme == "https" and parsed.netloc == HOST and not parsed.query and not parsed.fragment
            and GAME_URL.fullmatch(parsed.path) is not None)


def creator_profile_key(value):
    try:
        parsed = urlsplit(value.rstrip(".,;"))
    except ValueError:
        return None
    if parsed.scheme not in {"http", "https"} or parsed.netloc.lower() not in {"patreon.com", "www.patreon.com"}:
        return None
    path = parsed.path.rstrip("/")
    if path == "/user" and re.fullmatch(r"u=[1-9][0-9]{0,15}", parsed.query):
        return path, parsed.query
    if not parsed.query and re.fullmatch(r"/(?:c/)?[a-zA-Z0-9_-]{1,80}", path) and path != "/user":
        return path.lower(), ""
    return None


def about_has_creator_profile(text, profiles):
    blocks = list(GUI_ABOUT.finditer(text))
    if len(blocks) != 1:
        return False
    return any(creator_profile_key(match[0]) in profiles for match in URL.finditer(blocks[0]["about"]))


def packaged_creator_profile(folder, profiles):
    if not profiles:
        return None
    game = folder / "game"
    target_members = {"options.rpy", "gui.rpy"}
    for filename in sorted(target_members):
        if (text := bounded_text(game / filename)) and about_has_creator_profile(text, profiles):
            return "loose_literal_about"
    for name in fallback_archive_names(game):
        path = game / name
        if not ordinary(path) or not path.is_file():
            continue
        try:
            with path.open("rb") as stream:
                index, key, offset = read_rpa_index(stream, path.stat().st_size, wide_index=True,
                                                    target_members=target_members)
                for entry in index.values():
                    start, size = member_range(entry, key, offset)
                    stream.seek(start)
                    if about_has_creator_profile(stream.read(size).decode("utf-8-sig"), profiles):
                        return "archived_literal_about"
        except (OSError, ValueError, KeyError, IndexError, AttributeError, TypeError, RecursionError, zlib.error):
            continue
    return None


class GamePageRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not game_url(newurl):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def public_record(url, *, include_version_history=False):
    if not game_url(url):
        raise ValueError("Expected an exact published game page")
    request = Request(url, headers={"User-Agent": "OmniListDesktopLocalAudit/1.0 (public catalog review)"})
    with build_opener(GamePageRedirect()).open(request, timeout=12) as response:
        final_url = response.geturl()
        if not game_url(final_url):
            return {"status": "outside_catalog_redirect"}
        raw = response.read(1_200_001)
    if len(raw) > 1_200_000:
        return {"status": "page_size_bound"}
    return parse_record(raw, source_url=final_url if include_version_history else None)


def parse_version_history(document, source_url):
    if not game_url(source_url):
        raise ValueError("Expected an exact published game page for version history")
    headings = [heading for heading in document.find_all("h2")
                if heading.get_text(" ", strip=True) == "Version History"]
    if len(headings) != 1:
        return []
    base = urlsplit(source_url).path.rstrip("/")
    versions = []
    for node in headings[0].next_siblings:
        if not getattr(node, "name", None):
            continue
        if node.name != "div" or "game-row" not in node.get("class", ()):
            break
        label = node.select_one(".game-row-title")
        version = release_key(label.get_text(" ", strip=True)) if label else None
        if not version:
            continue
        notes, threads = set(), set()
        for anchor in node.find_all("a", href=True):
            resolved = urljoin(source_url, anchor["href"])
            if thread := canonical_thread(resolved):
                threads.add(thread[0])
                continue
            uri = urlsplit(resolved)
            if (uri.scheme == "https" and uri.netloc == HOST and not uri.query and not uri.fragment
                    and re.fullmatch(re.escape(base) + r"/v/[a-zA-Z0-9._-]{1,80}/?", uri.path)
                    and anchor.get_text(" ", strip=True).casefold() == "patch notes"):
                notes.add(resolved)
        versions.append({"version": version, "publicNotes": sorted(notes), "threadIds": sorted(threads)})
    return versions


def parse_record(raw, *, source_url=None):
    document = BeautifulSoup(raw, "html.parser")
    headings = document.find_all("h1")
    if len(headings) != 1:
        return {"status": "game_title_not_available"}

    author_labels = document.find_all("div", string=lambda value: value and value.strip() == "Author", limit=2)
    if len(author_labels) != 1:
        return {"status": "game_metadata_not_available"}
    panel = author_labels[0].parent.parent
    info_rows = []
    for row in panel.find_all(recursive=False):
        if row.name == "h2" and row.get_text(" ", strip=True) == "Version History":
            break
        if row.name == "div":
            info_rows.append(row)

    def field(label):
        names = [cell for row in info_rows
                 for cell in row.find_all("div", string=lambda value: value and value.strip() == label, recursive=False)]
        return names[0].find_next_sibling("div") if len(names) == 1 else None

    author, version, links = (field(label) for label in ("Author", "Latest Version", "Links"))
    anchors = links.find_all("a", href=True) if links else []
    threads = {parsed for anchor in anchors if (parsed := canonical_thread(anchor["href"]))}
    creator_profiles = {anchor["href"] for anchor in anchors
                        if anchor.get_text(" ", strip=True).casefold() == "patreon" and creator_profile_key(anchor["href"])}
    result = {"status": "public_page_read", "title": headings[0].get_text(" ", strip=True),
            "creator": author.get_text(" ", strip=True) if author else "",
            "version": version.get_text(" ", strip=True) if version else "",
            "f95Links": sorted(threads), "creatorProfiles": sorted(creator_profiles)}
    if source_url is not None:
        result["history"] = parse_version_history(document, source_url)
    return result


def local_evidence(group, binary, profile, roots, exclusions, public, *, timeout=35):
    statuses = []
    for install in group["installs"]:
        item = {"status": "package_unavailable"}
        statuses.append(item)
        if not (folder := package_location(install, roots, exclusions)):
            continue
        try:
            d = cli(binary, profile, "detect", path=str(folder), timeout=timeout)
            if not (d and d["engine"] == install["engine"] and d["titleSource"] in DECLARED
                    and exact(d["title"]) == group["titleKey"] and Path(d["launcher"] or "").suffix.casefold() == ".exe"):
                item["status"] = "authored_title_or_launcher_unverified"
                continue
            v = cli(binary, profile, "compatibility", path=str(folder), timeout=timeout) if d["engine"] == "Ren'Py" else {}
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            item["status"] = "desktop_probe_incomplete"
            continue
        local_version = release_key(d["version"]) if v.get("versionSource") in PACKAGE_SOURCES else None
        credits = package_credit(install, group["titleKey"], roots, exclusions, archived=True)
        matched_version = bool(local_version and local_version == release_key(public["version"]))
        profiles = {key for url in public.get("creatorProfiles", ()) if (key := creator_profile_key(url))}
        item.update(status="authored_title_and_launcher_agree", creatorAvailable=bool(credits),
                    creatorAgrees=bool(credits and credits == {exact(public["creator"])}),
                    verifiedVersionAvailable=bool(local_version),
                    currentCatalogVersionAgrees=matched_version,
                    embeddedCreatorProfileEvidence=packaged_creator_profile(folder, profiles) if matched_version else None)
    return statuses


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "sample", "desktop-cli", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--include-version-history", action="store_true")
    parser.add_argument("--detector-receipt", type=Path,
                        help="Use a newer verified Desktop binary for the same frozen queue and scope")
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    sample = load(args.sample)
    if not 1 <= len(sample) <= 8 or len({row["position"] for row in sample}) != len(sample):
        raise ValueError("Expected up to eight distinct frozen positions")
    queue, scope = (args.cohort / f"{name}.private.json" for name in ("queue", "scope"))
    frozen, cfg = load(queue), load(scope)
    roots, exclusions = [[local_path(path) for path in cfg[key]] for key in ("roots", "exclusions")]
    baseline_path = args.audit / "creator-project-review-queue/cohort-reconciliation.json"
    baseline = load(baseline_path)
    detector = load(args.detector_receipt) if args.detector_receipt else baseline
    evidence_hashes = {name: digest(path) for name, path in (
        ("queue", queue), ("scope", scope), ("desktop", args.desktop_cli))}
    if (None in roots or None in exclusions
            or any(evidence_hashes[name] != baseline["sha256"][name] for name in ("queue", "scope"))
            or any(evidence_hashes[name] != detector["sha256"][name] for name in evidence_hashes)):
        raise ValueError("The selected package evidence must use the pinned Desktop and scope")
    if args.detector_receipt:
        evidence_hashes["detectorReceipt"] = digest(args.detector_receipt)
    results = []
    stop = False
    with TemporaryDirectory(prefix="omnilist-notifier-pages-") as temp:
        for item in sample:
            pos = item["position"]
            if not 0 <= pos < len(frozen) or frozen[pos]["position"] != pos:
                raise ValueError("Invalid frozen position")
            group = frozen[pos]
            if stop:
                record = {"status": "not_attempted_after_access_or_rate_limit"}
            else:
                try:
                    record = public_record(item["publicUrl"], include_version_history=args.include_version_history)
                except HTTPError as error:
                    record = {"status": "http_error", "httpStatus": error.code}
                    stop = error.code in {401, 403, 429}
                except (URLError, TimeoutError):
                    record = {"status": "request_unavailable"}
                time.sleep(2)
            row = {**item, "publicRecord": record, "installs": len(group["installs"]), "status": record["status"]}
            results.append(row)
            if record["status"] != "public_page_read":
                continue
            title = group["titleKey"]
            if exact(record["title"]) != title or DISTINCT_EDITION.search(record["title"]):
                row["status"] = "page_title_or_edition_differs"
            elif len(record["f95Links"]) != 1:
                row["status"] = "exact_title_without_unique_thread_reference"
            else:
                _, slug = record["f95Links"][0]
                words = re.sub(r"[^a-z0-9]+", "-", title).strip("-")
                if slug != words and not slug.startswith(words + "-"):
                    row["status"] = "exact_title_thread_slug_disagrees"
                    continue
                row["status"] = "exact_title_and_thread_candidate"
                row["localEvidence"] = local_evidence(group, args.desktop_cli, Path(temp), roots, exclusions, record)
    added = [r for r in results if r["status"] == "exact_title_and_thread_candidate" and not r["priorCandidate"]]
    counts = {"titleGroups": len(added), "installs": sum(r["installs"] for r in added)}
    report = {"sampleTitleGroups": len(results), "sampleInstalls": sum(r["installs"] for r in results),
              "status": dict(Counter(row["status"] for row in results)), "newCandidateGroups": counts,
              "localEvidence": dict(Counter(item["status"] for row in results for item in row.get("localEvidence", ()))),
              "locallyMatchingCreatorInstalls": sum(item["creatorAgrees"] for row in results for item in row.get(
                  "localEvidence", ()) if "creatorAgrees" in item),
              "locallyMatchingReleaseVersionInstalls": sum(item["currentCatalogVersionAgrees"] for row in results for item
                  in row.get("localEvidence", ()) if "currentCatalogVersionAgrees" in item),
              "candidateAfter": {k: baseline["candidates"][k] + v for k, v in counts.items()},
              "confirmedBeforeIndependentReview": baseline["corroborated"],
              "sha256": {**evidence_hashes, "sample": digest(args.sample), "baseline": digest(baseline_path)}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({key: val for key, val in report.items() if key != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
