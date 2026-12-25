"""Estimate first-word fallback opportunities from a frozen receipt. No browser or live reads."""
import argparse
from collections import Counter
import json
from pathlib import Path

from f95_desktop_worker import MAX_PAGES, first_words
from f95_local import PAGE_SIZE, ROUTE, search_term
from f95_replay import candidate_index, labels_for, match_copy, meaningful, read_baseline, work_label


def audit(folder):
    groups, saved, roots, cache = read_baseline(folder)
    pages = {(query["term"].casefold(), query["page"]): hits for raw, hits in cache.items()
             if (query := json.loads(raw))["route"] == ROUTE and query["field"] == "search"}
    counts = Counter(groups=len(groups), additionalMatches=0, missingPages=0, limited=0)
    for group, prior in zip(groups, saved, strict=True):
        receipt = prior["authenticated"]
        original = {i: attempt["candidates"] for i, attempt in enumerate(receipt["attempts"])
                    if "candidates" in attempt}
        index = candidate_index(original)
        for copy in group["installs"]:
            counts["copies"] += 1
            if receipt["failure"] or receipt["pagesLimited"]:
                continue
            if match_copy(copy, roots, index)["reason"] != "no_title_candidate":
                continue
            terms = [term for title, _ in labels_for(copy, roots) for label in (title, work_label(title))
                     if meaningful(term := search_term(label))]
            prefix = first_words(list(dict.fromkeys(terms))[:4])
            if not prefix:
                continue
            counts["eligible"] += 1
            combined = original.copy()
            for page in range(1, MAX_PAGES + 1):
                batch = pages.get((prefix.casefold(), page))
                if batch is None:
                    counts["missingPages"] += 1
                    break
                combined[("first_words", page)] = batch
                if len(batch) < PAGE_SIZE:
                    counts["replayed"] += 1
                    if match_copy(copy, roots, candidate_index(combined)).get("id"):
                        counts["additionalMatches"] += 1
                    break
            else:
                counts["limited"] += 1
    return dict(counts)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    print(json.dumps(audit(parser.parse_args().folder), indent=2))
