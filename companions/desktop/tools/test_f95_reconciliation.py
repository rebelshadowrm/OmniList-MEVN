import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from f95_catalogue import Catalogue
from f95_desktop_worker import cached_audit, local_lookup, lookup, prepare, row_report
from f95_local import SearchFailure
from f95_replay import candidate_index, match_copy
from f95_suggestions import Suggestions, closeness
from f95_title_variants import alternate_queries
from test_f95_desktop_worker import Search, candidate, row


class ReconciliationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "f95-catalogue.sqlite3"
        self.catalogue = Catalogue(self.path)
        self.addCleanup(self.catalogue.close)
        self.queued = {**row("Garden Lanterns"), "cacheReplay": True, "lookupStamp": "a"*64,
                       "replyReceipt": "00000000-1111-4222-8333-000000000000"}
        self.game = candidate("42", "Garden Lanterns", "Blue Studio")

    def test_cache_replay_never_opens_game_browser_or_thumbnail_and_only_returns_complete_receipts(self):
        self.catalogue.record("search", "Garden Lanterns", [self.game], 1)
        before = self.path.read_bytes()
        messages = []
        never = AssertionError("Cache-only replay accessed an external dependency")
        with (patch("f95_desktop_worker.output", lambda **item: messages.append(item)),
              patch("f95_desktop_worker.connected", side_effect=never),
              patch("f95_desktop_worker.file_signals", side_effect=never),
              patch("f95_desktop_worker.find_cover", side_effect=never),
              patch.object(Catalogue, "cover", side_effect=never)):
            cached_audit([self.queued,
                          {**self.queued, "installation": "new", "cacheReplay": False},
                          {**self.queued, "installation": "missing", "lookupStamp": "new"}], self.path)
        self.assertEqual([m["event"] for m in messages], ["row", "finished"])
        self.assertNotIn("cover", messages[0])
        self.assertEqual(messages[0]["decision"]["thread"]["id"], "42")
        self.assertEqual(messages[0]["decision"]["lookupStamp"], self.queued["lookupStamp"])
        self.assertEqual(messages[0]["decision"]["replyReceipt"], self.queued["replyReceipt"])
        self.assertEqual(before, self.path.read_bytes())
        self.assertNotIn("C:/Library", json.dumps(messages))

    def test_cache_replay_is_bound_to_one_existing_catalogue_and_a_bounded_queue(self):
        with self.assertRaises(ValueError):
            cached_audit([self.queued, self.queued], self.path)
        with self.assertRaises(ValueError):
            cached_audit([{**self.queued, "installation": str(i)} for i in range(251)], self.path)
        wrong = self.path.with_name("library.sqlite3")
        with self.assertRaises(ValueError):
            cached_audit([self.queued], wrong)
        self.assertFalse(wrong.exists())
        messages = []
        self.catalogue.record("search", "Garden Lanterns", [self.game], 1, limited=True)
        with patch("f95_desktop_worker.output", lambda **item: messages.append(item)):
            cached_audit([self.queued], self.path)
        self.assertEqual([m["event"] for m in messages], ["finished"])

    def test_full_project_article_uses_a_completed_single_id_receipt_only(self):
        game = {**self.queued, "projectPrefix": "My", "path": "C:/Library/GardenLanterns-v1.0-pc",
                "launcherStem": "GardenLanterns"}
        game["fileIdentity"]["hints"] = ["GardenLanterns"]
        prepared = prepare(game, read_package=False)
        wanted = candidate("61", "My Garden Lanterns", "Blue Studio")
        self.catalogue.record("search", "Garden Lanterns", [wanted], 1)
        found = local_lookup(self.catalogue, prepared)
        self.assertEqual(found["thread"]["id"], "61")
        self.catalogue.record("search", "Garden Lanterns", [wanted, candidate("114", "A Rival")], 1)
        self.assertIsNone(local_lookup(self.catalogue, prepared))
        self.catalogue.record("search", "Garden Lanterns", [wanted], 1, limited=True)
        self.assertIsNone(local_lookup(self.catalogue, prepared))
        self.catalogue.record("search", "Garden Lanterns", [wanted], 1)
        for field, change in [("projectPrefix", "Hidden User String"), ("launcherStem", "Other"),
                              ("path", "C:/Library/Garden Lanterns 2")]:
            self.assertIsNone(local_lookup(self.catalogue, prepare({**game, field: change}, read_package=False)))

    def test_hyphenated_package_build_and_beta_do_not_require_a_broad_keyword(self):
        key = "Garden_Lanterns-0-8-4-beta-pc"
        install = {**row(key, authored=False), "path": "C:/Library/" + key}
        prepared = prepare(install, read_package=False)
        self.assertEqual(prepared[3], ["Garden Lanterns"])
        search = Search({("search", "garden lanterns", 1): [self.game]})
        outcome, failure = lookup(search, prepared, {}, threading.Event(), catalogue=self.catalogue)
        self.assertIsNone(failure)
        self.assertEqual(outcome["reason"], "filename_match")
        self.assertEqual([q["field"] for q in outcome["queries"]], ["search"])

    def test_fuzzy_spelling_and_roman_sequels_are_review_only(self):
        self.catalogue.record("search", "other game", [self.game], 1)
        game = prepare(row("Garden Lantrens"), read_package=False)
        answer, failure = lookup(Search({}), game, {}, threading.Event(), catalogue=self.catalogue)
        self.assertIsNone(failure)
        self.assertEqual(answer["reason"], "similar_titles")
        self.assertEqual(answer["candidates"][0]["id"], "42")
        self.assertIsNone(answer["thread"])
        self.assertIsNone(local_lookup(self.catalogue, game))
        sequel = row("Garden Lanterns 2")
        variants = alternate_queries(sequel, ["Garden Lanterns 2"], [])
        self.assertIn("Garden Lanterns II", variants)
        self.assertNotIn("Garden Lanterns Chapter II",
                         alternate_queries(row("Garden Lanterns Chapter 2"), ["Garden Lanterns"], []))
        self.assertGreater(closeness("Garden Lanterns II", "Garden Lanterns 2"), 0)
        self.assertEqual(closeness("Garden Lanterns 3", "Garden Lanterns 2"), 0)
        self.assertEqual(closeness("UNI", "UNIT"), 0)
        index = Suggestions()
        index.add(self.game)
        self.assertEqual(index.matches([("Garden Lantrens", "parent_search_only")]), [])

    def test_a_numbered_week_requires_specific_release_evidence(self):
        game = prepare(row("Garden Lanterns Week 2"), read_package=False)
        install, roots, _, _ = game
        for version in ["", "Week 3 v1.0", "0.2"]:
            pages = candidate_index({0: [dict(self.game, version=version)]})
            answer = match_copy(install, roots, pages, {})
            self.assertIsNone(answer.get("id"))
            self.assertEqual(answer["reason"], "different_named_part")
        pages = candidate_index({0: [dict(self.game, version="Week 2 v1.0")]})
        self.assertEqual(match_copy(install, roots, pages, {})["id"], "42")

    def test_cooldown_and_second_sweep_use_the_same_job_receipt(self):
        messages = []
        answer = {"failure": "rate_limited"}
        with patch("f95_desktop_worker.output", lambda **item: messages.append(item)):
            row_report(self.queued, answer, failure=SearchFailure("rate_limited", 429, 20.25))
            row_report(self.queued, answer, revision=True)
        self.assertEqual(messages[0]["decision"]["retryAfter"], 21)
        self.assertEqual(messages[1]["decision"]["lookupStamp"], "revision")
        self.assertEqual(messages[1]["decision"]["replyReceipt"], self.queued["replyReceipt"])
        self.assertEqual(answer, {"failure": "rate_limited"})
