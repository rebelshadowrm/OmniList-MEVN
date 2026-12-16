"""Match frozen Desktop title groups to an archived F95 thread seed, offline."""

import argparse
from collections import Counter, defaultdict
from itertools import islice
from pathlib import Path
import hashlib
import json
import re
import stat
from urllib.parse import unquote, urlsplit

from catalog_coverage import catalog, classify, compact, digest, exact, index, write_json
from discovery_receipt import lexical


HOSTS = {f"{prefix}f95zone.{tld}" for prefix in ("", "www.") for tld in ("to", "com", "ninja")}
THREAD = re.compile(r"/threads/(?:(?P<slug>[^/]+)\.)?(?P<id>[1-9][0-9]{0,15})(?:/|$)")
BADGE = re.compile(r"^(?:\(\d+\) )?(VN|Ren'Py|Unity|Unreal Engine|HTML|Godot|RPGM|Java|QSP|Others?|Completed|Abandoned|Onhold|On Hold|3DCG|2DCG|Collection|Mod|Translation|Request|Tool|SiteRip) - ", re.I)
NON_GAME = {"collection", "mod", "translation", "tool", "request", "siterip"}
RELEASE = re.compile(r"^(?:(?:v(?:ersion)?\.?\s*|build\s*)?\d+(?:[.\-_]\d+)+(?:[a-z].*)?|(?:ch(?:apter)?|ep(?:isode)?|part|season)\.?\s*\d.*|(?:final|demo|beta|alpha)(?:$|\s))", re.I)
CHAPTER_UPDATE = re.compile(r"^ch(?:apter)?\.?\s*(?:[ivxlcdm]+|\d+)\s+update\s+\d+(?:\.\d+)+[a-z]?$", re.I)
EDITION = re.compile(r"\b(?:re[- ]?make|remaster(?:ed)?|re[- ]?render(?:ed)?|rework|redux|prologue|epilogue|spin[- ]?off|dlc|extras|edition|censored|uncensored|demo|mod|translation|chapter|episode|season|part)\b|"
                     + CHAPTER_UPDATE.pattern, re.I)
DISTINCT_EDITION = re.compile(r"\b(?:re[- ]?make|remaster(?:ed)?|re[- ]?render(?:ed)?|rework|redux|prologue|epilogue|spin[- ]?off|dlc|extras|edition|censored|uncensored|demo|mod|translation)\b", re.I)
DECLARED = {"literal config.name", "RPA options.rpy config.name", "Ren'Py packaged build manifest", "Unity app.info", "Electron package.json"}


def canonical_thread(raw):
    if not isinstance(raw, str) or len(raw) > 2048:
        return None
    try:
        url = urlsplit(raw)
    except ValueError:
        return None
    if url.scheme not in {"http", "https"} or url.netloc.lower() not in HOSTS:
        return None
    match = THREAD.match(url.path)
    return (match["id"], unquote(match["slug"] or "")) if match else None


def archived_title(raw):
    if not isinstance(raw, str) or not re.search(r"\s+\|\s+F95zone(?:\s+\||$)", raw, re.I):
        return None
    label = re.split(r"\s+\|\s+F95zone(?:\s+\||$)", raw, maxsplit=1, flags=re.I)[0]
    badges = []
    while match := BADGE.match(label):
        badges.append(match[1].casefold())
        label = label[match.end():]
    label = re.sub(r"^\(\d+\)\s+", "", label).strip()
    if not label or NON_GAME.intersection(badges):
        return None
    tags = []
    while match := re.search(r"\s+\[([^\[\]]+)\]$", label):
        tags.insert(0, match[1].strip())
        label = label[:match.start()].rstrip()
    developer = None
    if len(tags) >= 2 and (RELEASE.match(tags[-2]) or EDITION.search(tags[-2])) and not (
            RELEASE.match(tags[-1]) or EDITION.search(tags[-1])):
        developer = tags.pop()
    qualifiers = []
    for tag in tags:
        if RELEASE.match(tag) or EDITION.search(tag):
            qualifiers.append(tag)
        else:
            label += f" [{tag}]"
    return label, developer, tuple(qualifiers)


def archive(path):
    doc = json.loads(path.read_text(encoding="utf-8-sig"))
    if doc["format"] != "omnilist.browser-session" or not doc["capturedAt"].startswith("2026-11-30"):
        raise ValueError("Expected the November 30 browser-session export")
    threads = defaultdict(lambda: {"slugs": set(), "labels": set()})
    for tab in doc["tabs"]:
        for field in ("url", "pendingUrl"):
            if link := canonical_thread(tab.get(field)):
                entity, slug = link
                threads[entity]["slugs"].add(slug)
                # pendingUrl can refer to a different page than the archived tab title.
                if field == "url" and (label := archived_title(tab.get("title"))):
                    threads[entity]["labels"].add(label)
    return doc["capturedAt"], threads


def indexes(threads):
    weak, bounded = defaultdict(set), defaultdict(set)
    for entity, entry in threads.items():
        for slug in entry["slugs"]:
            words = slug.split("-")
            for end in range(1, len(words) + 1):
                weak[compact("-".join(words[:end]))].add(entity)
        for title, _, qualifiers in entry["labels"]:
            bounded[compact(title)].add(entity)
            if qualifiers and any(EDITION.search(q) for q in qualifiers):
                bounded[compact(title + " " + " ".join(qualifiers))].add(entity)
    return weak, bounded


def historic_references(folder, frozen, provider="F95"):
    pattern = {"F95": r"[1-9][0-9]{0,15}", "VNDB": r"v[1-9][0-9]{0,15}"}[provider]
    lookup_paths = defaultdict(set)
    for row in frozen:
        for install in row["installs"]:
            lookup_paths[lexical(install["path"])].add(row["position"])
    found = defaultdict(set)
    files = sorted(folder.glob("omnilist-avn-import*.json"))
    if len(files) > 32 or any(f.stat().st_size > 10_000_000 for f in files):
        raise ValueError("Historical input exceeds the existing LocalGen evidence bounds")
    for file in files:
        doc = json.loads(file.read_text(encoding="utf-8-sig"))
        if doc.get("format") != "omnilist.avn-local-import.v1":
            continue
        if len(doc["items"]) > 3000:
            raise ValueError("Historical LocalGen export has more than 3,000 rows")
        for row in doc["items"]:
            positions = lookup_paths.get(lexical(row.get("path", "")), ())
            lookup = row.get("lookup") or {}
            entity = str(lookup.get("externalId") or "")
            if len(positions) == 1 and str(lookup.get("provider")).upper() == provider and re.fullmatch(pattern, entity):
                found[next(iter(positions))].add(entity)
    return found, {f.name: digest(f) for f in files}


def candidate_stage(row, threads, weak, bounded, historical):
    key = compact(row["titleKey"])
    slug_matches = weak.get(key, set()) if key else set()
    title_matches = bounded.get(key, set()) if key else set()
    anchored = slug_matches & title_matches
    matched = set(title_matches)
    # Keep labelled collisions and only use the slug on its own for review.
    candidates = matched or slug_matches
    declared = any(i["titleSource"] in DECLARED for i in row["installs"])
    literal = {entity for entity in title_matches if any(exact(title) == row["titleKey"] for title, _, _ in threads[entity]["labels"])}
    edition_risk = {entity for entity in title_matches if any(
        any(DISTINCT_EDITION.search(q) or CHAPTER_UPDATE.fullmatch(q)
            or re.match(r"^(?:season|episode|part)\s+\d", q, re.I) for q in qualifiers)
        and key == compact(title) for title, _, qualifiers in threads[entity]["labels"])}
    if not candidates:
        outcome = "no_candidate"
    elif len(candidates) > 1:
        outcome = "collision"
    elif edition_risk:
        outcome = "edition_review"
    elif historical - candidates:
        outcome = "historical_id_conflict"
    elif anchored and declared and historical == candidates:
        outcome = "corroborated_candidate"
    elif declared and literal:
        outcome = "declared_title_candidate"
    else:
        outcome = "title_candidate" if title_matches else "slug_only_candidate"
    return {"position": row["position"], "installations": len(row["installs"]), "status": outcome,
            "candidates": sorted(candidates), "strictTitleIds": sorted(title_matches), "slugIds": sorted(slug_matches),
            "literalTitleIds": sorted(literal), "historicPathIds": sorted(historical), "editionReviewIds": sorted(edition_risk),
            "confirmedProviderIds": [], "canonicalOmniListIds": []}


def ordinary(path):
    try:
        for part in (path, *path.parents):
            info = part.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                return False
        return True
    except OSError:
        return False


def bounded_text(path):
    if not ordinary(path) or not path.is_file():
        return None
    try:
        with path.open("rb") as file:
            data = file.read(65537)
        return data.decode("utf-8-sig") if len(data) <= 65536 else None
    except (OSError, UnicodeError):
        return None


def packaged_publisher(install, roots):
    raw = install["path"].removeprefix("\\\\?\\")
    root = Path(raw)
    key = lexical(raw)
    if not root.is_absolute() or ".." in root.parts or not any(key.startswith(parent + "\\") for parent in roots) or not ordinary(root):
        return []
    source = install["titleSource"]
    if source == "Unity app.info":
        try:
            files = [p / "app.info" for p in islice(root.iterdir(), 128) if p.name.endswith("_Data")]
        except OSError:
            return []
        return [(lines[1].strip(), lines[0].strip(), hashlib.sha256(text.encode()).hexdigest())
                for path in files if (text := bounded_text(path))
                and len(lines := text.splitlines()) >= 2]
    if source in {"Electron package.json", "Ren'Py packaged build manifest"}:
        relative = "resources/app/package.json" if source == "Electron package.json" else "game/cache/build_info.json"
        try:
            text = bounded_text(root / relative)
            manifest = json.loads(text or "{}")
        except ValueError:
            return []
        if not isinstance(manifest, dict):
            return []
        details = manifest.get("info") or {}
        if not isinstance(details, dict):
            return []
        developer = manifest.get("author") if source == "Electron package.json" else details.get("developer")
        if isinstance(developer, dict):
            developer = developer.get("name")
        name = manifest.get("productName") or manifest.get("name")
        return [(name, developer, hashlib.sha256(text.encode()).hexdigest())] if isinstance(name, str) and isinstance(developer, str) else []
    return []


def corroborate_packages(frozen, rows, threads, scope):
    roots = [lexical(p) for p in json.loads(scope.read_text(encoding="utf-8"))["roots"]]
    observed = Counter()
    provider_groups = defaultdict(list)
    for row in rows:
        for entity in row["strictTitleIds"]:
            provider_groups[entity].append(row["position"])
    for group, row in zip(frozen, rows, strict=True):
        if len(row["literalTitleIds"]) != 1 or len(row["strictTitleIds"]) != 1 or row["editionReviewIds"]:
            continue
        entity = row["literalTitleIds"][0]
        if entity not in row["slugIds"] or len(provider_groups[entity]) != 1 or set(row["historicPathIds"]) - {entity}:
            continue
        authors = {compact(developer) for title, developer, _ in threads[entity]["labels"]
                   if exact(title) == group["titleKey"] and developer}
        if len(authors) != 1:
            continue
        for install in group["installs"]:
            if install["titleSource"] not in {"Unity app.info", "Electron package.json", "Ren'Py packaged build manifest"}:
                continue
            observed["boundedInstallations"] += 1
            declarations = [(compact(author), hash_value) for title, author, hash_value in packaged_publisher(install, roots)
                            if exact(title) == group["titleKey"] and len(compact(author)) >= 3
                            and compact(author) not in {"defaultcompany", "unknown", "anonymous", "renpy"}]
            names = {author for author, _ in declarations}
            if names:
                observed["namedLocalPublisher"] += 1
                row.setdefault("packageMetadataHashes", []).extend(sorted({value for _, value in declarations}))
                if names == authors:
                    row.setdefault("confirmedInstallations", 0)
                    row["confirmedInstallations"] += 1
                    row["confirmedProviderIds"] = [entity]
                    observed["confirmedInstallations"] += 1
                else:
                    observed["publisherMismatchInstallations"] += 1
                    row["publisherEvidenceConflict"] = True
        if row.get("publisherEvidenceConflict") and row["confirmedProviderIds"]:
            observed["confirmedInstallations"] -= row.pop("confirmedInstallations")
            row["confirmedProviderIds"] = []
    return dict(observed)


def compare_vndb(frozen, rows, dump):
    stamp, labels, developers = catalog(dump)
    hits, diagnostics = index(labels, exact), index(labels, compact)
    statuses = Counter()
    installations = Counter()
    overlap = Counter()
    for group, row in zip(frozen, rows, strict=True):
        evidence = [(i["title"], i["title"], i["titleSource"], i["namespace"] or "", []) for i in group["installs"]]
        vn = classify({"key": group["titleKey"], "evidence": evidence}, hits, diagnostics, developers, True)
        statuses[vn["status"]] += 1
        installations[vn["status"]] += row["installations"]
        if vn["status"] == "confirmed":
            overlap["F95CandidateAndVndbConfirmed"] += bool(row["candidates"])
            overlap["F95ProviderConfirmedAndVndbConfirmed"] += bool(row["confirmedProviderIds"])
        row["vndb"] = {"status": vn["status"], "ids": vn.get("candidates", [])}
    return {"method": "same frozen titles, prior declared-variants policy", "dumpTimestamp": stamp,
            "dumpSha256": digest(dump), "statuses": dict(statuses),
            "installationStatuses": dict(installations), "overlap": dict(overlap)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("frozen", "export", "legacy-dir", "vndb-dump", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--package-scope", type=Path, help="Optional frozen root scope for bounded publisher declarations")
    args = parser.parse_args()
    artifacts = Path(__file__).resolve().parents[1] / "artifacts"
    output = args.output.resolve()
    if output == artifacts or not output.is_relative_to(artifacts.resolve()):
        parser.error("use a new output directory under ignored artifacts/")
    frozen = json.loads(args.frozen.read_text(encoding="utf-8"))
    assert len(frozen) == len({row["titleKey"] for row in frozen}) == 735
    stamp, threads = archive(args.export)
    weak, bounded = indexes(threads)
    history, files = historic_references(args.legacy_dir, frozen)
    rows = [candidate_stage(row, threads, weak, bounded, history[row["position"]]) for row in frozen]
    inputs = {"frozenSha256": digest(args.frozen), "tabExportSha256": digest(args.export),
              "tabExportTimestamp": stamp, "historicalExportHashes": files}
    publisher = corroborate_packages(frozen, rows, threads, args.package_scope) if args.package_scope else None
    if args.package_scope:
        inputs["packageScopeSha256"] = digest(args.package_scope)
    report = {"inputs": inputs, "titleGroups": len(rows), "installations": sum(r["installations"] for r in rows),
              "f95ArchivedIds": len(threads), "archivedIdsWithTitleBoundary": sum(bool(x["labels"]) for x in threads.values()),
              "historicalWeakReference": {"unique": 227, "ambiguous": 8, "titleGroups": 735},
              "replayedSlugBoundary": {"unique": sum(len(r["slugIds"]) == 1 for r in rows),
                                      "ambiguous": sum(len(r["slugIds"]) > 1 for r in rows)},
              "f95Statuses": dict(Counter(r["status"] for r in rows)),
              "candidateTitleGroups": sum(bool(r["candidates"]) for r in rows),
              "candidateInstallations": sum(r["installations"] for r in rows if r["candidates"]),
              "strictTitleCandidateGroups": sum(bool(r["strictTitleIds"]) for r in rows),
              "literalTitleCandidateGroups": sum(bool(r["literalTitleIds"]) for r in rows),
              "historicPathF95HintGroups": sum(bool(r["historicPathIds"]) for r in rows),
              "localPublisherEvidence": publisher,
              "confirmedF95TitleGroups": sum(bool(r["confirmedProviderIds"]) for r in rows),
              "confirmedF95Installations": sum(r.get("confirmedInstallations", 0) for r in rows),
              "canonicalOmniListTitleGroups": 0, "accountReadbackTitleGroups": 0}
    report["vndb"] = compare_vndb(frozen, rows, args.vndb_dump)
    output.mkdir(parents=True, exist_ok=False)
    write_json(output / "f95-seed.private.json", {entity: {"canonicalUrl": f"https://f95zone.to/threads/{entity}/",
        "labels": sorted(entry["labels"], key=str), "slugs": sorted(entry["slugs"])} for entity, entry in threads.items()})
    write_json(output / "matches.private.json", rows)
    write_json(output / "summary.json", report)
    print(json.dumps({k: v for k, v in report.items() if k != "inputs"}, indent=2))


if __name__ == "__main__":
    main()
