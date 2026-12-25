"""Pin a systematic game-page review from a published sitemap and the frozen cohort."""

import argparse
from collections import defaultdict
from pathlib import Path
import re
from urllib.parse import urlsplit
from xml.etree import ElementTree

from catalog_coverage import compact, digest, write_json
from creator_project_audit import creator_input_coverage, load
from f95_archive_evidence import DECLARED, DISTINCT_EDITION


SITEMAP = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
HOST = "gameupdatenotifier.com"
GAME_URL = re.compile(r"/g/([a-z0-9]+(?:-[a-z0-9]+)*)/?")


def page_index(paths):
    urls = {}
    total = 0
    for path in paths:
        if not 0 < path.stat().st_size <= 6_000_000:
            raise ValueError("Sitemap exceeds source bounds")
        data = path.read_bytes()
        if re.search(rb"<!DOCTYPE|<!ENTITY", data, re.I):
            raise ValueError("Sitemap must be plain XML")
        index = ElementTree.fromstring(data)
        if index.tag != SITEMAP + "urlset":
            raise ValueError("Expected a published game sitemap")
        if len(index) > 50_000:
            raise ValueError("Sitemap page exceeds the row bound")
        for node in index.iterfind(SITEMAP + "url"):
            total += 1
            value = node.findtext(SITEMAP + "loc") or ""
            uri = urlsplit(value)
            if uri.scheme == "https" and uri.netloc == HOST and not uri.query and not uri.fragment:
                if match := GAME_URL.fullmatch(uri.path):
                    urls[match[1]] = value
    return total, urls


def sample(positions, limit=4):
    ordered = sorted(positions)
    if len(ordered) <= limit:
        return ordered
    return [ordered[i * (len(ordered) - 1) // (limit - 1)] for i in range(limit)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cohort", "audit", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--sitemap", nargs=4, type=Path, required=True)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    queue = args.cohort / "queue.private.json"
    groups = load(queue)
    ledger, compiled, candidate, confirmed = creator_input_coverage(args.audit)
    reviewed = args.audit / "creator-project-review-queue"
    baseline = load(reviewed / "cohort-reconciliation.json")
    confirmed.update(row["position"] for row in load(reviewed / "reviewed-project-references.private.json")
                     if row["status"] == "corroborated_work")

    def counts(positions):
        return {"titleGroups": len(positions), "installs": sum(len(groups[pos]["installs"]) for pos in positions)}

    if (counts(candidate) != baseline["candidates"] or counts(confirmed) != baseline["corroborated"]
        or baseline["sha256"]["queue"] != digest(queue)):
        raise ValueError("The reconstructed provider ledger differs from the pinned cohort")
    by_slug = defaultdict(set)
    for pos, (group, row) in enumerate(zip(groups, ledger, strict=True)):
        if pos != group["position"] or pos != row["position"] or len(group["installs"]) != row["installs"]:
            raise ValueError("Frozen titles and provider rows do not align")
        by_slug[re.sub(r"[^a-z0-9]+", "-", group["titleKey"]).strip("-")].add(pos)
    for row in compiled:
        by_slug[re.sub(r"[^a-z0-9]+", "-", row["declaredTitle"]).strip("-")].add(row["position"])
    total, urls = page_index(args.sitemap)
    matched = defaultdict(set)
    for slug in urls.keys() & by_slug.keys():
        for pos in by_slug[slug]:
            matched[pos].add(slug)
    strong = {}
    for pos, slugs in matched.items():
        if pos in confirmed or len(slugs) != 1:
            continue
        slug, = slugs
        group = groups[pos]
        title = group["titleKey"]
        if (len(by_slug[slug]) == 1 and len(compact(title)) >= 8 and not DISTINCT_EDITION.search(title)
            and not ledger[pos]["editionReviewIds"] and all(i["titleSource"] in DECLARED for i in group["installs"])):
            strong[pos] = urls[slug]
    new_sample = sample(strong.keys() - candidate)
    known_sample = sample(strong.keys() & candidate)
    batch = [{"position": pos, "publicUrl": strong[pos], "priorCandidate": pos in candidate}
             for pos in new_sample + known_sample]
    report = {"frozen": counts(set(range(len(groups)))), "publishedUrlRows": total, "distinctGamePages": len(urls),
              "exactSlugMatches": counts(matched), "unconfirmedSlugMatches": counts(matched.keys() - confirmed),
              "uncoveredSlugMatches": counts(matched.keys() - candidate), "authoredUniqueSlugLeads": counts(strong),
              "systematicUncoveredSample": counts(new_sample), "systematicPendingSample": counts(known_sample),
              "sha256": {"queue": digest(queue), "baseline": digest(reviewed / "cohort-reconciliation.json"),
                         "sitemaps": [digest(path) for path in args.sitemap]}}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "systematic-page-sample.private.json", batch)
    sampled = set(new_sample + known_sample)
    write_json(args.output / "remaining-authored-page-queue.private.json", [
        {"position": pos, "publicUrl": strong[pos], "priorCandidate": pos in candidate}
        for pos in sorted(strong.keys() - sampled)
    ])
    write_json(args.output / "slug-leads.private.json", [
        {"position": pos, "gamePages": [urls[slug] for slug in sorted(slugs)], "priorCandidate": pos in candidate}
        for pos, slugs in sorted(matched.items()) if pos not in confirmed
    ])
    print(report)


if __name__ == "__main__":
    main()
