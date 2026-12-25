import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import f95_archive_evidence as audit
from release_badge_audit import archived_release, release_key


class ArchiveEvidenceTests(unittest.TestCase):
    def test_release_key_preserves_build_suffix_and_number_boundaries(self):
        self.assertEqual(release_key("Version 0.12.3B"), "0.12.3b")
        self.assertNotEqual(release_key("v0.12.3"), release_key("v0.12.3b"))
        self.assertNotEqual(release_key("v0.12.30"), release_key("v0.12.3"))
        self.assertIsNone(release_key("v1.0.0"))
        self.assertIsNone(release_key("v0.12.3b remake"))

    def test_release_corroboration_holds_edition_and_provider_collisions(self):
        group = {"titleKey": "harbor station"}
        previous = {"candidates": ["7"], "editionReviewIds": [], "literalTitleIds": ["7"],
                    "slugIds": ["7"], "historicPathIds": []}
        threads = {"7": {"labels": {("Harbor Station", "Harbor Studio", ("v0.12.3b",))}}}
        self.assertEqual(archived_release(group, previous, threads), ("7", {"0.12.3b"}, {"harbor studio"}))
        self.assertIsNone(archived_release(group, {**previous, "candidates": ["7", "8"]}, threads))
        threads["7"]["labels"].add(("Harbor Station", "Harbor Studio", ("v0.12.3b", "Remastered")))
        self.assertIsNone(archived_release(group, previous, threads))

    def test_canonical_thread_parser_has_host_and_path_boundaries(self):
        self.assertEqual(audit.canonical_thread("https://f95zone.to/threads/harbor.4123/page-5"), ("4123", "harbor"))
        for url in ["https://f95zone.to.example.test/threads/4123/", "https://a@f95zone.to/threads/4123/",
                    "https://f95zone.to/threads/04123/", "https://f95zone.to/posts/4123/"]:
            self.assertIsNone(audit.canonical_thread(url))

    def test_subtitle_and_editions_keep_their_boundaries(self):
        self.assertEqual(audit.archived_title("(2) VN - Ren'Py - Harbor - North [Remake] [Studio] | F95zone"),
                         ("Harbor - North", "Studio", ("Remake",)))
        self.assertEqual(audit.archived_title("VN - Harbor [2025 Deluxe] [v1.2] [Studio] | F95zone"),
                         ("Harbor [2025 Deluxe]", "Studio", ("v1.2",)))
        self.assertIsNone(audit.archived_title("Mod - Harbor [v1.2] | F95zone"))

    def test_chapter_update_preserves_creator_and_requires_edition_review(self):
        entry = audit.archived_title("Ren'Py - Harbor Station [Ch.II Update 0.4] [Harbor Studio] | F95zone")
        self.assertEqual(entry, ("Harbor Station", "Harbor Studio", ("Ch.II Update 0.4",)))
        self.assertEqual(audit.archived_title("VN - Harbor Station [Ch.II Keepsake] [v1.2] [Studio] | F95zone"),
                         ("Harbor Station [Ch.II Keepsake]", "Studio", ("v1.2",)))
        threads = {"7": {"slugs": {"harbor-station-ch-ii"}, "labels": {entry}}}
        weak, strict = audit.indexes(threads)
        group = {"position": 0, "titleKey": "harbor station", "installs": [{"titleSource": "literal config.name"}]}
        row = audit.candidate_stage(group, threads, weak, strict, {"7"})
        self.assertEqual(row["status"], "edition_review")
        self.assertEqual(row["confirmedProviderIds"], [])
        self.assertIsNone(archived_release(group, row, threads))

    def test_title_candidates_do_not_promote_collisions_or_editions(self):
        row = {"position": 0, "titleKey": "harbor", "installs": [{"titleSource": "Unity app.info"}]}
        threads = {"1": {"slugs": {"harbor-v1"}, "labels": {("Harbor", "Studio", ("Demo",))}}}
        weak, strict = audit.indexes(threads)
        self.assertEqual(audit.candidate_stage(row, threads, weak, strict, set())["status"], "edition_review")
        threads["2"] = {"slugs": {"harbor-v2"}, "labels": {("Harbor", "Other", ())}}
        weak, strict = audit.indexes(threads)
        result = audit.candidate_stage(row, threads, weak, strict, set())
        self.assertEqual(result["status"], "collision")
        self.assertEqual(result["candidates"], ["1", "2"])
        self.assertEqual(result["confirmedProviderIds"], [])

    def test_independent_publisher_confirms_only_a_consistent_group(self):
        install = {"titleSource": "Unity app.info"}
        group = {"position": 0, "titleKey": "harbor", "installs": [install, install]}
        threads = {"1": {"slugs": {"harbor-v1"}, "labels": {("Harbor", "Studio", ())}}}
        weak, strict = audit.indexes(threads)
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "roots.json"
            source.write_text(json.dumps({"roots": []}), encoding="utf-8")
            for second, expected in [("Studio", ["1"]), ("Other Studio", [])]:
                row = audit.candidate_stage(group, threads, weak, strict, set())
                self.assertEqual(row["confirmedProviderIds"], [])
                with patch.object(audit, "packaged_publisher", side_effect=[[("Harbor", "Studio", "a")], [("Harbor", second, "b")]]):
                    audit.corroborate_packages([group], [row], threads, source)
                self.assertEqual(row["confirmedProviderIds"], expected)


if __name__ == "__main__":
    unittest.main()
