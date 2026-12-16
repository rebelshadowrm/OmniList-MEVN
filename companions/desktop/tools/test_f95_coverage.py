import json
import unittest

from f95_coverage import decide_copy, direct
from f95_local import SearchFailure, parse_response


class F95ResponseTests(unittest.TestCase):
    def test_success_projects_only_search_metadata(self):
        payload = {"status": "ok", "msg": {"data": [
            {"thread_id": 42, "title": "Sun &amp; Moon", "creator": "Studio", "version": "1.0",
             "watched": True, "ignored": False}]}}
        self.assertEqual(parse_response({"status": 200, "body": json.dumps(payload)}),
                         [{"id": "42", "title": "Sun & Moon", "creator": "Studio", "version": "1.0"}])

    def test_empty_result_is_distinct_from_provider_failures(self):
        self.assertEqual(parse_response({"status": 200, "body": '{"status":"ok","msg":{"data":[]}}'}), [])
        cases = ((403, 'You have to be logged in to see Latest Updates.', "login_required"),
                 (403, '<title>Just a moment...</title>', "site_challenge"),
                 (429, 'Slow down', "rate_limited"),
                 (200, '{"status":"ok","msg":{}}', "parser_failure"))
        for status, body, kind in cases:
            with self.subTest(kind=kind), self.assertRaises(SearchFailure) as raised:
                parse_response({"status": status, "body": body})
            self.assertEqual(raised.exception.kind, kind)

    def test_numeric_creator_placeholder_keeps_candidate_without_a_credit(self):
        payload = {"status": "ok", "msg": {"data": [
            {"thread_id": 48, "title": "Lunar Legacy", "creator": 0}]}}
        self.assertEqual(parse_response({"status": 200, "body": json.dumps(payload)}),
                         [{"id": "48", "title": "Lunar Legacy", "creator": "", "version": ""}])


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.install = {"title": "Lunar Legacy", "folder": "LunarLegacy-0.8-pc", "launcherStem": "LunarLegacy",
                        "bundledF95": [], "creators": [], "namespace": None,
                        "titleSource": "literal config.name"}
        self.candidate = {"id": "42", "title": "Lunar Legacy", "creator": "Acme", "version": "0.9"}

    def test_confirm_unique_title_with_local_corroboration(self):
        self.assertEqual(decide_copy(self.install, [self.candidate], False)["id"], "42")
        self.assertNotIn("id", decide_copy(self.install, [self.candidate], True))
        rival = {**self.candidate, "id": "805", "creator": "Other"}
        self.assertEqual(decide_copy(self.install, [self.candidate, rival], False)["reason"], "competing_identities")

    def test_creator_conflict_and_edition_are_held(self):
        credit = {**self.install, "creators": [{"name": "Other", "source": "credits"}]}
        self.assertEqual(decide_copy(credit, [self.candidate], False)["reason"], "creator_conflict_or_missing_provider_credit")
        remake = {**self.install, "folder": "LunarLegacy-0.8-remake-pc"}
        self.assertEqual(decide_copy(remake, [self.candidate], False)["reason"], "edition_or_story_part_requires_review")

    def test_bundled_url_needs_identity_and_source_agreement(self):
        link = {"id": "42", "slug": "lunar-legacy-v0-9-acme", "source": "game/options.rpy"}
        self.assertEqual(direct({**self.install, "bundledF95": [link]}), "42")
        self.assertIsNone(direct({**self.install, "bundledF95": [{**link, "source": "README.txt"}]}))
        self.assertIsNone(direct({**self.install, "bundledF95": [link, {**link, "id": "805"}]}))


if __name__ == "__main__":
    unittest.main()
