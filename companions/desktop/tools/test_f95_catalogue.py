from contextlib import closing
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from f95_catalogue import Catalogue, DAY
from f95_desktop_worker import local_lookup, lookup, prepare, reconcile, run, watched_import
from f95_local import SearchFailure
from test_f95_desktop_worker import candidate, row, Search


class CatalogueTests(unittest.TestCase):
    def setUp(self):
        self.now = DAY * 100
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "test.sqlite3"
        self.cat = Catalogue(self.path, clock=lambda: self.now)
        self.addCleanup(self.cat.close)
        self.prepared = prepare(row("Harbor Lights"))
        self.game = candidate("42", "Harbor Lights")

    def test_chapter_suffix_does_not_collapse_other_titles_or_editions(self):
        game = prepare(row("Harbor Lights Chapter 6"))
        replies = {("search", "harbor lights", 1):
                   [candidate("12", "Harbor Lights Chapter 7"), candidate("13", "Harbor Light"),
                    candidate("14", "Harbor Lights Remake"), self.game]}
        found, _ = lookup(Search(replies), game, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(found["thread"]["id"], "42")
        self.assertEqual(local_lookup(self.cat, game)["thread"]["id"], "42")
        self.cat.record("search", "rival", [candidate("71", "Harbor Lights")], 1)
        self.assertEqual(reconcile(self.cat, game, found)["reason"], "competing_threads")
        self.assertIsNone(local_lookup(self.cat, game))

    def test_joined_and_spaced_results_must_agree(self):
        prepared = prepare(row("NightSky"))
        replies = {("search", "night sky", 1): [candidate("12", "Night Sky", "Sam")],
                   ("search", "nightsky", 1): [candidate("13", "NightSky", "Another developer")]}
        found, _ = lookup(Search(replies), prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(found["reason"], "competing_threads")
        self.assertIsNone(found["thread"])
        self.assertIsNone(local_lookup(self.cat, prepared))

    def test_conjunction_is_not_optional(self):
        result, _ = lookup(Search({("search", "harbor lights", 1): [self.game]}),
                           prepare(row("Harbor and Lights")), {}, threading.Event(), catalogue=self.cat)
        self.assertIsNone(result["thread"])

    def test_initials_preserve_sequels_and_variant_errors(self):
        game = prepare(row("HLTM"))
        key = ("search", "h.l.t.m.", 1)
        found, _ = lookup(Search({key: [candidate("81", "H.L.T.M. 2"), candidate("82", "H.L.T.M.")]}),
                          game, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(found["thread"]["id"], "82")
        self.assertEqual(found["queries"][-1]["field"], "variant")
        self.assertIsNone(reconcile(self.cat, game, {**found, "thread": None,
                                    "queries": [{"field": "variant", "limited": True}]}))
        other = prepare(row("HLTMX"))
        interrupted, _ = lookup(Search({("search", "h.l.t.m.x.", 1): SearchFailure("login_required")}),
                                other, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(interrupted["failure"], "login_required")
        self.assertIsNone(interrupted["thread"])

    def test_foreign_alias_requires_corroboration(self):
        from f95_title_variants import build_aliases
        game = row("\u041c\u043e\u0440\u0435")
        game["launcherStem"] = "HarborLights"
        self.assertFalse(build_aliases(prepare(game)[0]))
        game["fileIdentity"]["hints"] = ["HarborLights"]
        prepared = prepare(game)
        self.assertEqual(prepared[-1], ["Harbor Lights"])
        found, _ = lookup(Search({("search", "harbor lights", 1): [self.game]}),
                          prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(found["thread"]["id"], "42")

    def test_segmentation_is_retrieval_only(self):
        import f95_title_variants as variants
        from unittest.mock import Mock
        with patch.object(variants, "wordninja", Mock(split=lambda _: ["Harbor", "of", "Lights"])):
            game = prepare(row("harboroflights"))
            found, _ = lookup(Search({("search", "harbor lights", 1): [self.game, candidate("86", "Harbor of Lights")]}),
                              game, {}, threading.Event(), catalogue=self.cat)
            self.assertEqual(found["thread"]["id"], "86")
            self.assertEqual(variants.segmented("harboroflight"), "")
        self.assertEqual(variants.literal(r"C:\Games\Harbor"), "")
        self.assertEqual(variants.literal("person@example.org"), "")
        self.assertFalse(variants.build_aliases(prepare(row("Standing By Me"))[0]))

    def test_restart_and_profile_isolation(self):
        self.cat.record("search", "Harbor Lights", [self.game], 1)
        with closing(Catalogue(self.path, clock=lambda: self.now)) as reopened:
            with patch("f95_desktop_worker.session", side_effect=AssertionError), patch("f95_desktop_worker.output") as out:
                run("vivaldi", [row("Harbor Lights")], [], threading.Event(), reopened)
                result = out.call_args.kwargs["decision"]
                self.assertEqual(result["queries"][0]["field"], "catalogue")
                self.assertEqual(result["thread"]["id"], "42")
        with closing(Catalogue(self.path.with_name("other.sqlite3"))) as other:
            self.assertIsNone(local_lookup(other, self.prepared))

    def test_alias_metadata_and_no_private_fields(self):
        item = {**self.game, "aliases": ["Port Light"], "engine": "Unity", "status": "Complete",
                "tags": ["Adventure"], "updated": "2026-01-01", "session": "DO_NOT_STORE",
                "cover": "https://preview.f95zone.to/path.jpg?key=DO_NOT_STORE"}
        self.cat.record("search", "DO_NOT_STORE", [item], 1)
        hits = self.cat.candidates([("Port Light", "package_title")])
        self.assertEqual((hits[0]["engine"], hits[0]["tags"]), ("Unity", ["Adventure"]))
        self.assertFalse(self.cat.cover("42"))
        self.assertNotIn(b"DO_NOT_STORE", self.path.read_bytes())
        self.assertFalse(self.cat.candidates([("Harbor Light", "package_title")]))

    def test_other_search_discovers_exact_work_and_new_rival_blocks_it(self):
        self.cat.record("creator", "Studio", [self.game], 1)
        self.assertIsNone(local_lookup(self.cat, self.prepared))
        self.cat.record("search", "Harbor Lights", [], 1)
        self.assertEqual(local_lookup(self.cat, self.prepared)["thread"]["id"], "42")
        self.cat.record("creator", "Other", [candidate("24", "Harbor Lights")], 1)
        self.assertIsNone(local_lookup(self.cat, self.prepared))
        result, _ = lookup(Search({}), self.prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(result["reason"], "competing_threads")

    def test_incomplete_and_stale_queries(self):
        self.cat.record("search", "Harbor Lights", [self.game], 1)
        self.now += 8 * DAY
        self.assertIsNone(local_lookup(self.cat, self.prepared))
        self.cat.record("search", "Harbor Lights", [self.game], 3, limited=True)
        self.assertIsNone(local_lookup(self.cat, self.prepared))
        result, failure = lookup(Search({("search", "harbor lights", 1): SearchFailure("rate_limited")}),
                                 self.prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(failure.kind, "rate_limited")
        self.assertIsNone(result["thread"])
        self.assertIsNone(local_lookup(self.cat, self.prepared))

    def test_distinctive_word_retrieval_does_not_change_identity(self):
        for name, expected in (("Harbor Lights", True), ("Harbor Light", False)):
            with closing(Catalogue(":memory:")) as index:
                result, _ = lookup(Search({("search", "harbor", 1): [candidate("20", name)]}),
                                   self.prepared, {}, threading.Event(), catalogue=index)
                self.assertEqual(result["queries"][-1]["field"], "keyword")
                self.assertEqual(bool(result["thread"]), expected)

    def test_release_clues_only_from_confirmed_page(self):
        page = dict(status=200, id="42", firstPostRead=True, clues={"remake": ["v1.4 Remake DO_NOT_STORE"]})
        self.assertFalse(self.cat.remember_thread("7", page))
        self.assertTrue(self.cat.remember_thread("42", page))
        self.assertNotIn(b"DO_NOT_STORE", self.path.read_bytes())
        self.assertIn(["remake", 1], self.cat.editions([self.game])["42"]["releaseParts"])
        self.cat.record("search", "Harbor Lights", [self.game], 1)
        self.cat.record("search", "Harbor Lights Remake", [], 1)
        self.assertEqual(local_lookup(self.cat, prepare(row("Harbor Lights Remake")))["thread"]["id"], "42")

    def test_forum_hits_are_review_only_and_do_not_seed_catalogue(self):
        with patch("f95_desktop_worker.forum_list", return_value=([("42", "Harbor Lights")], False)):
            out, failure = lookup(Search({}), self.prepared, {}, threading.Event(), catalogue=self.cat, forum=True)
        self.assertIsNone(failure)
        self.assertEqual(out["reason"], "forum_suggestions")
        self.assertIsNone(out["thread"])
        self.assertEqual(out["candidates"][0]["id"], "42")
        self.assertFalse(self.cat.size())

    def test_watched_list_deduplicates_and_blocks_repeating_pages(self):
        first = ([("42", "Ocean"), ("42", "Ocean")], True)
        last = ([("42", "Ocean"), ("9", "Sky")], False)
        with patch("f95_desktop_worker.session"), patch("f95_desktop_worker.signin"), \
                patch("f95_desktop_worker.output") as out, patch("f95_desktop_worker.forum_list") as listing:
            listing.side_effect = [first, last]
            watched_import("vivaldi", threading.Event())
            self.assertEqual([call.kwargs["games"] for call in out.call_args_list if "games" in call.kwargs],
                             [[("42", "Ocean")], [("9", "Sky")]])
            listing.side_effect = [first, first]
            with self.assertRaises(SearchFailure):
                watched_import("vivaldi", threading.Event())

    def test_tags_are_labelled_or_numeric_and_only_saved_on_accepted_work(self):
        from f95_local import parse_response
        import json
        data = {"status": "ok", "msg": {"data": [{"thread_id": 42, "title": "Harbor Lights",
                "ts": 1797700000, "prefixes": [5, 43], "tags": [39, {"id": 41}, {"name": "Simulation"}, {"profile": "unused"}]}]}}
        results = parse_response({"status": 200, "body": json.dumps(data)})
        out, _ = lookup(Search({("search","harbor lights",1): results}), self.prepared, {},
                        threading.Event(), catalogue=self.cat)
        self.assertEqual(out["thread"]["tags"], ["39", "41", "Simulation"])
        self.assertNotIn("tags", out["candidates"][0])
        stored, = self.cat.candidates([("Harbor Lights", "package_title")])
        self.assertEqual(stored["prefixes"], ["5", "43"])
        self.assertEqual(stored["updated"], "1797700000")
        self.assertEqual(local_lookup(self.cat, self.prepared)["thread"]["tags"], out["thread"]["tags"])

    def test_last_sweep_picks_up_late_results_but_reopens_conflicts(self):
        outcome, _ = lookup(Search({}), self.prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertIsNone(outcome["thread"])
        self.cat.record("creator", "Studio", [self.game], 1)
        revised = reconcile(self.cat, self.prepared, outcome)
        self.assertEqual(revised["thread"]["id"], "42")
        self.assertEqual(revised["queries"][0]["field"], "catalogue")
        self.cat.record("creator", "Other", [candidate("11", "Harbor Lights")], 1)
        unresolved = reconcile(self.cat, self.prepared, revised)
        self.assertIsNone(unresolved["thread"])
        self.assertEqual(unresolved["reason"], "competing_threads")
        self.assertEqual(len(unresolved["candidates"]), 2)

    def test_resume_reuses_only_complete_current_searches_and_does_not_extend_lifetime(self):
        self.cat.record("search", "Harbor Lights", [self.game], 1)
        self.assertEqual(self.cat.replay("search", "Harbor Lights"), [self.game])
        blocked = Search({("search", "harbor lights", 1): SearchFailure("rate_limited")})
        self.now += 40
        hit, failure = lookup(blocked, self.prepared, {}, threading.Event(), catalogue=self.cat, resume=True)
        self.assertIsNone(failure)
        self.assertEqual(hit["thread"]["id"], "42")
        self.assertEqual(hit["queries"][-1]["pages"], 0)
        _, failure = lookup(blocked, self.prepared, {}, threading.Event(), catalogue=self.cat)
        self.assertEqual(failure.kind, "rate_limited")
        self.now += DAY
        self.assertIsNone(self.cat.replay("search", "Harbor Lights"))
        self.cat.record("search", "Harbor Lights", [], 1)
        self.assertEqual(self.cat.replay("search", "Harbor Lights"), [])
        self.cat.record("search", "Harbor Lights", [self.game], 3, limited=True)
        self.assertIsNone(self.cat.replay("search", "Harbor Lights"))
        self.cat.record("search", "Harbor Lights", [self.game], 1)
        self.now += 1
        self.cat.record("creator", "Someone", [self.game], 1)
        self.assertIsNone(self.cat.replay("search", "Harbor Lights"))

    def test_automatic_prioritizes_package_names_without_losing_suggestions(self):
        weak = {**row("Ship Lantern", authored=False), "installation": "weak"}
        strong = {**row("Ocean Sunset"), "installation": "strong"}
        with patch("f95_desktop_worker.output") as sent, patch("f95_desktop_worker.connected") as login:
            login.return_value.__enter__.return_value = Search({})
            run("desktop", [weak, strong], [], threading.Event(), self.cat, automatic=True)
        order = [msg.kwargs["installation"] for msg in sent.call_args_list
                 if msg.kwargs.get("state") == "searching"]
        self.assertEqual(order, ["strong", "weak"])

    def test_first_large_automatic_search_returns_a_small_checkpoint(self):
        games = [dict(row("Ocean Sunset " + str(i)), installation=str(i)) for i in range(35)]
        with patch("f95_desktop_worker.output") as sent, patch("f95_desktop_worker.connected") as login:
            login.return_value.__enter__.return_value = Search({})
            self.assertTrue(run("desktop", games, [], threading.Event(), self.cat, automatic=True))
            self.assertEqual(sum(call.kwargs.get("event") == "row" for call in sent.call_args_list), 5)
            sent.reset_mock()
            self.assertTrue(run("desktop", games[5:], [], threading.Event(), self.cat, automatic=True))
            self.assertEqual(sum(call.kwargs.get("event") == "row" for call in sent.call_args_list), 25)

    def test_cancel_prevents_browser_start(self):
        stop = threading.Event()
        stop.set()
        with patch("f95_desktop_worker.output"), self.assertRaises(SearchFailure):
            run("vivaldi", [row("Harbor Lights")], [], stop, self.cat)
