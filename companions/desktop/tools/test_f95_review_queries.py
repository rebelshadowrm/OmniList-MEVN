"""Synthetic local retrieval probes. No provider, login, browser or package I/O."""
import threading
from unittest import TestCase
from unittest.mock import patch

from f95_catalogue import Catalogue
from f95_desktop_worker import (MAX_CHOICES, lookup, prepare, reconcile, review_candidates)
from f95_local import PAGE_SIZE, SearchFailure
from f95_title_variants import build_aliases, review_query
from test_f95_desktop_worker import candidate, row


def package(title, launcher, folder, *, source="literal config.name", creator=None, hints=None, version="1.0"):
    game = row(title)
    game.update(launcherStem=launcher, path="C:/Library/" + folder, version=version)
    game["fileIdentity"].update(source=source, creator=creator, hints=hints or [])
    return game


def subtitle():
    return package("Garden Route 2 - The Return", "Garden_Route_2", "Garden_Route_2-v0.7.2-pc",
                   hints=["Garden_Route_2"])


def title_with_credit():
    return package("SLHC", "SLHC", "SLHC_v25_BA_Win", source="Unity app.info", creator="Dr. Harbor Studios")


def initials():
    return package("srib", "SRiB", "Silver Roads in Blue-backer-2.5.0-win", source="Electron package.json",
                   version="2.5.0")


def limited():
    return package("Greenhouse! Long Story Title In The Clouds", "Greenhouse", "Greenhouse-v3.0-win",
                   source="RPA options.rpy config.name")


def packed():
    return package("RiverHarborXYZ_v1.2.3", "RiverHarborXYZv1.2.3", "RiverHarborXYZv1.2.3-build-pc",
                   hints=["RiverHarborXYZv1.2.3"], version="RiverHarborXYZ_v1.2.3")


class ReviewTests(TestCase):
    def setUp(self):
        self.catalogue = Catalogue(":memory:")
        self.addCleanup(self.catalogue.close)
        self.calls = []
        self.replies = {}
        self.stop = threading.Event()
        self.cache = {}

    def search(self, term, *, field, page):
        key = (field, term, page)
        self.calls.append(key)
        result = self.replies.get(key, [])
        if isinstance(result, Exception):
            raise result
        return result

    def exercise(self, game):
        self.game = prepare(game, read_package=False)
        result, _ = lookup(self, self.game, self.cache, self.stop, catalogue=self.catalogue)
        self.assertLessEqual(len(result["queries"]), 12)
        self.assertLessEqual(len(result["candidates"]), MAX_CHOICES)
        return result

    def check_manual(self, game, term, hit, *, field="search"):
        self.replies[field, term, 1] = [hit]
        found = self.exercise(game)
        self.assertIn((field, term, 1), self.calls)
        self.assertIsNone(found["thread"])
        self.assertEqual(found["reason"], "similar_titles")
        self.assertEqual(found["candidates"][0]["id"], hit["id"])
        self.assertIsNone(self.catalogue.completed(field, term))
        self.assertIsNone(reconcile(self.catalogue, self.game, found))
        return found

    def test_developer_in_title_uses_repeated_project_clue_only_for_review(self):
        game = package("CloudworksStudios", "Beyondthegreenline", "Beyondthegreenline-v1.2-pc",
                       hints=["Beyondthegreenline"])
        with patch("f95_title_variants.segmented",
                   side_effect=lambda s: "Beyond the green line" if s == "Beyondthegreenline" else ""):
            self.check_manual(game, "Beyond The Green Line", candidate("111", "Beyond the Green Line"))
            self.assertEqual(build_aliases(self.game[0]), [])
            game["fileIdentity"]["hints"] = ["AnotherProduct"]
            self.assertIsNone(review_query(prepare(game, read_package=False)[0]))
        with patch("f95_title_variants.wordninja", None):
            game["fileIdentity"]["hints"] = ["Beyondthegreenline"]
            self.assertIsNone(review_query(prepare(game, read_package=False)[0]))

    def test_subtitle_preserves_sequel_and_reuses_existing_listing_without_keyword(self):
        self.catalogue.record("search", "elsewhere", [candidate("112", "Garden Route 2")], 1)
        found = self.exercise(subtitle())
        self.assertEqual(self.calls, [("search", "Garden Route 2 Return", 1)])
        self.assertEqual(found["queries"][-1], dict(term="Garden Route 2", field="catalogue",
                                                  pages=0, results=1, limited=False))
        self.assertEqual(found["reason"], "similar_titles")
        self.assertIsNone(found["thread"])
        self.assertIsNone(reconcile(self.catalogue, self.game, found))
        self.assertEqual(found["candidates"][0]["id"], "112")

    def test_suffix_with_dotted_version_does_not_create_exact_receipt(self):
        self.check_manual(packed(), "RiverHarbor XYZ", candidate("113", "RiverHarbor XYZ", "Studio"))
        self.assertFalse(self.catalogue.candidates([("RiverHarbor XYZ", "package_title")]))

    def test_electron_backer_channel_does_not_contribute_to_initials(self):
        self.check_manual(initials(), "Silver Roads in Blue", candidate("114", "Silver Roads in Blue"))

    def test_dotted_creator_requires_complete_matching_credit_and_initials(self):
        term = "Dr. Harbor Studios"
        self.replies["creator", term, 1] = [candidate("115", "Silver Lake Harbor Crossing", term),
            candidate("116", "Silver Lake Harbor Crossing", "Dr Harbor Studios"),
            candidate("117", "Small Island", term)]
        result = self.exercise(title_with_credit())
        self.assertEqual(result["reason"], "similar_titles")
        self.assertIsNone(result["thread"])
        self.assertEqual([c["id"] for c in result["candidates"]], ["115"])
        self.assertIn(("creator", term, 1), self.calls)

    def test_capped_phrase_remains_capped_with_exact_short_title_first(self):
        game = limited()
        initial = prepare(game, read_package=False)[-1][0]
        for p in range(1, 4):
            self.replies["search", initial, p] = [candidate(str(p*100+i), "Unrelated") for i in range(PAGE_SIZE)]
        self.replies["search", "Greenhouse!", 1] = [candidate("118", "Greenhouse!")]
        result = self.exercise(game)
        self.assertEqual(result["reason"], "search_limited")
        self.assertEqual(len(self.calls), 4)
        self.assertEqual(result["queries"][0]["results"], 3 * PAGE_SIZE)
        self.assertTrue(result["queries"][0]["limited"])
        self.assertEqual(result["candidates"][0]["id"], "118")
        self.assertIsNone(result["thread"])
        self.assertIsNone(reconcile(self.catalogue, self.game, result))

    def test_one_page_only_and_no_arbitrary_choice_on_ties(self):
        self.replies["search", "Garden Route 2", 1] = [
            candidate(str(i+500), "Garden Route 2", "Studio "+str(i)) for i in range(PAGE_SIZE)]
        result = self.exercise(subtitle())
        self.assertTrue(result["queries"][-1]["limited"])
        self.assertEqual(result["reason"], "search_limited")
        self.assertEqual(len(result["candidates"]), PAGE_SIZE)
        self.assertNotIn(("search", "Garden Route 2", 2), self.calls)
        self.assertIsNone(result["thread"])

    def test_no_extra_variant_on_exact_result_tie_failure_or_recent_empty_replay(self):
        full = "Garden Route 2 - The Return"
        term = "Garden Route 2 Return"
        for answer in [[candidate("119", full)], [candidate("119", full), candidate("120", full)],
                       SearchFailure("rate_limited", 429)]:
            self.calls.clear()
            self.cache.clear()
            self.replies["search", term, 1] = answer
            found = self.exercise(subtitle())
            self.assertEqual(self.calls, [("search", term, 1)])
            if isinstance(answer, Exception):
                self.assertEqual(found["failure"], "rate_limited")
        self.catalogue.record("search", "Silver Roads in Blue", [], 1)
        self.exercise(initials())
        self.assertNotIn(("search", "Silver Roads in Blue", 1), self.calls)

    def test_cancelled_or_reserved_receipt_slots_never_contact_provider(self):
        install = prepare(initials(), read_package=False)[0]
        for history in [[dict(term="t", limited=False)] * 8, [dict(term="t", limited=True, field="search")], []]:
            if not history:
                self.stop.set()
            self.assertEqual(review_candidates(self, install, self.catalogue, history, {}, self.cache, self.stop),
                             ([], None))
        self.assertEqual(self.calls, [])

    def test_interrupted_review_keeps_partial_results_and_rate_limit(self):
        self.replies["search", "srib", 1] = [candidate("122", "Unrelated")]
        self.replies["search", "Silver Roads in Blue", 1] = SearchFailure("rate_limited", 429, 45)
        result = self.exercise(initials())
        self.assertEqual(result["reason"], "lookup_incomplete")
        self.assertEqual(result["failure"], "rate_limited")
        self.assertEqual(self.calls[-1], ("search", "Silver Roads in Blue", 1))
        self.assertEqual(result["candidates"][0]["id"], "122")
        self.assertIsNone(result["thread"])

    def test_known_hit_uses_no_extra_page_and_keeps_competitors(self):
        self.replies["search", "Garden Route 2 Return", 1] = [
            candidate("122", "Garden Route 2"), candidate("123", "Garden Route 2", "Other")]
        found = self.exercise(subtitle())
        self.assertEqual(len(self.calls), 1)
        self.assertEqual([row["id"] for row in found["candidates"]], ["122", "123"])
        self.assertIsNone(found["thread"])

    def test_no_disclosure_or_weakening_for_partial_evidence(self):
        for game, key, replacement in [
            (title_with_credit(), "creator", "Dr. Example.com"),
            (title_with_credit(), "creator", "Dr. person@domain.test"),
            (title_with_credit(), "creator", "C:/private"),
            (initials(), "path", "C:/Library/Silver Road in Birch-backup-2.5.0-win"),
            (initials(), "path", "C:/Library/Secret Project-backer-2.5.0-win"),
            (initials(), "version", "2.5.1"),
            (initials(), "launcherStem", "Game"),
            (subtitle(), "launcherStem", "Garden Route"),
            (subtitle(), "hints", ["Other"]),
            (subtitle(), "title", "Garden Route 2 - Season 3"),
            (subtitle(), "title", "Garden Route 2 - Chapter 3"),
            (subtitle(), "path", "C:/Library/Other-1.2-pc"),
            (packed(), "version", "RiverHarborXYZ_v1.2.4"),
            (packed(), "hints", ["Different"]),
            (limited(), "launcherStem", "Launcher"),
        ]:
            with self.subTest(key=key, value=replacement):
                (game["fileIdentity"] if key in game["fileIdentity"] else game)[key] = replacement
                self.assertIsNone(review_query(prepare(game,read_package=False)[0]))
