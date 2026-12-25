"""Local spelling suggestions. This index never supplies accepted identities."""
from collections import defaultdict, Counter
from difflib import SequenceMatcher
import re

from catalog_coverage import compact
from f95_replay import display_label, meaningful, qualifiers


def trigrams(key):
    return {key[n:n+3] for n in range(len(key) - 2)}


def sequel(value):
    match = re.fullmatch(r"(.{6,}?)\s+(II|III|IV|V|[2-9])", display_label(value))
    if not match or re.search(r"(?i)\b(?:chapter|episode|week|volume|act|book|part|season)$", match[1]):
        return None
    code = {"II": "2", "III": "3", "IV": "4", "V": "5"}.get(match[2], match[2])
    return compact(match[1]), code


def closeness(left, right):
    """Return a bounded sorting hint, never an approval or a work ID."""
    a, b = compact(left), compact(right)
    if a == b or min(len(a), len(b)) < 6 or max(len(a), len(b)) > 120:
        return 0
    one, two = sequel(left), sequel(right)
    if one and two and one == two:
        return 96
    if one and one[0] == b or two and two[0] == a:
        return 86
    if re.findall(r"\d+", a) != re.findall(r"\d+", b):
        return 0
    if qualifiers([left]) != qualifiers([right]):
        return 0
    # Alternative named editions may be useful for review but must not
    # disappear behind an arbitrary keyword result.
    if len(a) >= 10 and b.startswith(a) and len(b) <= len(a) + 18:
        if re.match(r"(?i)^" + re.escape(display_label(left)) + r"[\s:()~]", display_label(right)):
            return 80
    if abs(len(a) - len(b)) > 2:
        return 0
    ratio = SequenceMatcher(None, a, b, autojunk=False).ratio()
    return round(ratio * 100) if ratio >= .87 else 0


class Suggestions:
    """A bounded per-run index of public catalog labels. No file locations."""

    def __init__(self):
        self._hits = defaultdict(set)
        self._rows = {}

    def add(self, item):
        for name in dict.fromkeys([item["title"], *item.get("aliases", [])]):
            key = compact(name)
            if not 6 <= len(key) <= 120 or not meaningful(name):
                continue
            pair = (item["id"], name)
            if len(self._rows) >= 20000 and pair not in self._rows:
                break
            self._rows[pair] = {"id": item["id"], "title": name, "creator": item.get("creator", "")}
            for token in trigrams(key):
                self._hits[token].add(pair)

    def matches(self, labels):
        ranked = {}
        for name, source in labels[:8]:
            if source == "parent_search_only" or not meaningful(name):
                continue
            key = compact(name)
            if not 6 <= len(key) <= 120:
                continue
            tokens = trigrams(key)
            counts = Counter(pair for token in sorted(tokens) for pair in self._hits.get(token, ()))
            best = sorted(((-n, pair) for pair, n in counts.items() if n >= max(2, len(tokens)//2)))[:32]
            for _, pair in best:
                item = self._rows[pair]
                score = closeness(name, item["title"])
                if score and (pair[0] not in ranked or ranked[pair[0]][0] < score):
                    ranked[pair[0]] = (score, item)
        return [item for _, item in sorted(ranked.values(), key=lambda r: (-r[0], r[1]["id"]))[:6]]
