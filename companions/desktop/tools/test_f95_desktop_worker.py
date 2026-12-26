import threading
import unittest

from f95_desktop_worker import find_cover, lookup, prepare
from f95_local import PAGE_SIZE, SearchFailure


def row(title, *, parent="Story folder", authored=True):
    return {"installation": "fixture", "path": "C:/Library/" + parent + "/v1", "root": "C:/Library",
            "title": title, "version": "1.0", "launcherStem": "Launch",
            "catalogTitleHint": None, "titleSource": None,
            "fileIdentity": {"title": title if authored else None, "source": None,
                             "creator": None, "hints": [], "conflictingTitles": []}}


def candidate(id, title, creator=""):
    return {"id": id, "title": title, "creator": creator, "version": ""}


class Search:
    def __init__(self, replies):
        self.replies = replies

    def search(self, term, *, field, page):
        reply = self.replies.get((field, term.casefold(), page), [])
        if isinstance(reply, Exception):
            raise reply
        return reply


class DesktopWorkerTest(unittest.TestCase):
    def test_short_queries_keep_full_title_for_matching(self):
        title = "Harbor Lights Another Journey Home"
        prepared = prepare(row(title))
        self.assertEqual(prepared[0]["title"], title)
        self.assertEqual(prepared[-1][0], "Harbor Lights Another Journey")
        replies = {("search", prepared[-1][0].lower(), 1): [candidate("72", "Harbor Lights Another Journey")]}
        outcome, _ = self.search(row(title), replies)
        self.assertIsNone(outcome["thread"])
        self.assertEqual(prepare(row("Harbor Lights 2 Free"))[-1][0], "Harbor Lights 2")

    def search(self, install, replies):
        return lookup(Search(replies), prepare(install), {}, threading.Event())

    def test_first_words_broaden_retrieval_only(self):
        game = row("Harbor Lights Forever")
        key = ("search", "harbor lights", 1)
        result, failure = self.search(game, {key: [candidate("72", "Harbor Lights")]})
        self.assertIsNone(failure)
        self.assertIsNone(result["thread"])
        self.assertEqual(result["queries"][-1]["field"], "first_words")
        self.assertEqual(result["candidates"][0]["id"], "72")
        result, _ = self.search(game, {key: [candidate("73", "Harbor Lights Forever")]})
        self.assertEqual(result["thread"]["id"], "73")
        result, _ = self.search(game, {key: [candidate("74", "Harbor Lights Forever Season 2")]})
        self.assertIsNone(result["thread"])
        result, failure = self.search(game, {key: SearchFailure("rate_limited", 429)})
        self.assertEqual(failure.kind, "rate_limited")
        self.assertEqual(result["reason"], "lookup_incomplete")

    def test_no_first_words_request_after_exact_match_or_tie(self):
        for count in (1, 2):
            game = "Harbor Lights Forever"
            result, _ = self.search(row(game), {("search",game.lower(),1):
                [candidate(str(i+1),game) for i in range(count)]})
            self.assertEqual(len(result["queries"]), 1)

    def test_exact_title_keeps_meaningful_plural_distinctions_and_accepts_missing_creator(self):
        replies = {("search", "caretaker", 1): [candidate("12", "Caretakers"), candidate("13", "Caretaker")]}
        outcome, failure = self.search(row("Caretaker"), replies)
        self.assertIsNone(failure)
        self.assertEqual(outcome["thread"]["id"], "13")
        self.assertEqual(outcome["reason"], "file_title_match")

    def test_build_package_uses_the_meaningful_parent(self):
        prepared = prepare(row("HHL episode015 v04", parent="Harbor House Lights"))
        self.assertIn("Harbor House Lights", prepared[-1])

    def test_exact_title_is_held_when_search_is_incomplete_or_capped(self):
        page = [candidate("25", "Ocean Trail"), *[candidate(str(n), f"Off topic {n}") for n in range(100, 100 + PAGE_SIZE - 1)]]
        limited, failure = self.search(row("Ocean Trail"), {("search", "ocean trail", p): page for p in (1, 2, 3)})
        self.assertIsNone(failure)
        self.assertEqual(limited["reason"], "search_limited")
        self.assertIsNone(limited["thread"])
        self.assertEqual(limited["candidates"][0]["id"], "25")
        interrupted, failure = self.search(
            row("Ocean Trail"), {("search", "ocean trail", 1): page,
                                ("search", "ocean trail", 2): SearchFailure("rate_limited", 429)})
        self.assertEqual(failure.kind, "rate_limited")
        self.assertEqual(interrupted["reason"], "lookup_incomplete")
        self.assertIsNone(interrupted["thread"])
        self.assertEqual(interrupted["queries"][0]["pages"], 1)

    def test_competing_titles_and_local_conflicts_are_visible(self):
        outcome, _ = self.search(row("Ocean Trail"), {("search", "ocean trail", 1):
                                 [candidate("16", "Ocean Trail"), candidate("20", "Ocean Trail")]})
        self.assertEqual(outcome["reason"], "competing_threads")
        self.assertEqual({item["id"] for item in outcome["candidates"]}, {"16", "20"})
        conflict = row("Ocean Trail")
        conflict["fileIdentity"]["conflictingTitles"] = ["Ocean Trail", "Winter Road"]
        self.assertEqual(prepare(conflict)["reason"], "conflicting_file_titles")

    def test_cover_lookup_requires_the_recorded_thread(self):
        related = {**candidate("16", "Ocean Trail"), "cover": "https://preview.f95zone.to/related.webp"}
        expected = {**candidate("20", "Ocean Trail"), "cover": "https://preview.f95zone.to/cover.webp"}
        work = {"thread": "20", "title": "Ocean Trail"}
        self.assertEqual(find_cover(Search({("search", "ocean trail", 1): [related, expected]}),
                                    work, {}, threading.Event()), (expected["cover"], True))
        self.assertEqual(find_cover(Search({("search", "ocean trail", 1): [related]}),
                                    work, {}, threading.Event()), (None, True))


if __name__ == "__main__":
    unittest.main()
