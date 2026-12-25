"""A declaration is a local candidate. It must never become a guessed search term."""
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from f95_catalogue import Catalogue
from f95_desktop_worker import cached_audit, local_lookup, lookup, prepare, public, reconcile
from test_f95_desktop_worker import Search, row, candidate


class DeclaredTitles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "f95-catalogue.sqlite3"
        self.catalogue = Catalogue(self.db)
        self.addCleanup(self.catalogue.close)
        self.game = row("Garden Cities")
        self.game.update(path="C:/Library/GardenCities-1.0-pc", launcherStem="GardenCities",
                         evidence="f"*64, lookupStamp="c"*64, replyReceipt="test",
                         cacheReplay=True, declarationAlias="The Garden Cities")
        self.game["fileIdentity"].update(hints=["GardenCities"], source="literal config.name")
        self.item = dict(candidate("212", "The Garden Cities", "Studio A"), prefixes=["7"],
                         tags=["Adventure"])
        self.other = candidate("613", "River Cities", "Studio B")
        self.title = "Garden Cities"
        self.key = ("search", self.title.casefold(), 1)

    def test_immediate_and_warm_responses_use_only_the_original_query(self):
        fake = Search({self.key: [self.item]})
        start = prepare(self.game, read_package=False)
        with patch.object(fake, "search", wraps=fake.search) as search:
            answer, error = lookup(fake, start, {}, threading.Event(), catalogue=self.catalogue)
        self.assertIsNone(error)
        search.assert_called_once_with(self.title, field="search", page=1)
        self.assertEqual(answer["thread"], public(self.item, with_tags=True))
        self.assertEqual(answer["queries"], [dict(term=self.title, field="search",
            pages=1, results=1, limited=False)])
        cached = local_lookup(self.catalogue, start, include_conflicts=True)
        self.assertEqual(cached["thread"], answer["thread"])
        self.assertEqual(cached["queries"][0]["field"], "catalogue")
        self.assertEqual(cached["queries"][0]["term"], self.title)

    def test_keep_existing_competitors_and_compare_a_single_receipt_in_read_only_mode(self):
        self.catalogue.record("search", self.title, [self.item], 1)
        prior = [public(self.other), public(self.item)]
        self.game["declarationCandidates"] = prior
        start = prepare(self.game, read_package=False)
        hit = local_lookup(self.catalogue, start, include_conflicts=True)
        self.assertEqual(hit["candidates"], prior)
        previous = dict(thread=None, candidates=prior, queries=[], reason="no_title_candidate", failure=None)
        self.assertEqual(reconcile(self.catalogue, start, previous)["candidates"], prior)
        self.assertIsNone(reconcile(self.catalogue, start, dict(previous, reason="competing_threads")))
        with patch("f95_desktop_worker.output") as event:
            cached_audit([self.game], str(self.db))
        self.assertEqual(event.call_count, 2)
        saved = event.call_args_list[0].kwargs["decision"]
        self.assertEqual(saved["candidates"], [public(self.item)])
        self.assertEqual(saved["thread"]["id"], "212")

    def test_no_receipt_multiple_works_changed_or_competing_declarations(self):
        def suggestion(**change):
            return local_lookup(self.catalogue, prepare(dict(self.game, **change), read_package=False))
        self.assertIsNone(suggestion())
        self.catalogue.record("search", self.title, [self.item, self.other], 1)
        self.assertIsNone(suggestion())
        self.catalogue.record("search", self.title, [self.item], 1, limited=True)
        self.assertIsNone(suggestion())
        self.catalogue.record("search", self.title, [self.item], 1)
        self.assertIsNone(suggestion(declarationAlias=None))
        self.assertIsNone(suggestion(declarationAlias="My Garden Cities"))
        self.assertIsNone(suggestion(declarationCandidates=[public(self.other)]))
        self.assertIsNone(suggestion(declarationCandidates=[public(self.item),
            public(candidate("237", self.title, "Another Studio"))]))
        self.catalogue.record("search", self.title, [dict(self.item, prefixes=["3"])], 1)
        self.assertIsNone(suggestion())
        self.catalogue.record("search", self.title, [self.item], 1)
        self.assertTrue(suggestion())
        self.catalogue.record("search", "Other game", [dict(self.item, id="333")], 1)
        self.assertIsNone(suggestion())


if __name__ == "__main__":
    unittest.main()
