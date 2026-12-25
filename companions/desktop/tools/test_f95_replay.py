import unittest

from f95_replay import candidate_index, labels_for, match_copy


ROOTS = {r"d:\library"}


def install(title, folder=None, parent="Unfinished", creator=None, alias=None):
    folder = folder or title
    return {"title": title, "folder": folder, "path": f"D:\\Library\\{parent}\\{folder}",
            "version": None, "bundledF95": [], "catalogTitleHint": alias,
            "creators": [{"name": creator}] if creator else []}


def candidates(*rows):
    return candidate_index({"page": [{"id": str(n), "title": title, "creator": creator, "version": version}
                                     for n, title, creator, version in rows]})


class ReplayTests(unittest.TestCase):
    def test_singular_and_plural_are_distinct(self):
        index = candidates((1, "Gardener", "Acme", "0.4"), (2, "Gardeners", "Other", "0.15"))
        self.assertEqual(match_copy(install("Gardener"), ROOTS, index)["id"], "1")
        self.assertEqual(match_copy(install("Gardeners"), ROOTS, index)["id"], "2")
        self.assertNotIn("id", match_copy(install("Gardeners"), ROOTS, candidates((1, "Gardener", "Acme", "0.4"))))

    def test_parent_recovers_acronym_and_book_but_skips_wrappers(self):
        noisy = install("wfs_episode015_v04", "wfs_episode015_v04-0.4-pc", "Wait_for_Sunrise_episode015_v04-0.4-pc")
        self.assertEqual(labels_for(noisy, ROOTS), [("Wait for Sunrise", "parent_folder")])
        self.assertEqual(labels_for(install("Book One", "book1", "Lunar Legacy"), ROOTS), [("Lunar Legacy", "parent_folder")])
        self.assertEqual(labels_for(install("Book One", "book1", "Finished Works"), ROOTS), [])
        self.assertEqual(labels_for(install("Rose", parent="Lunar Legacy"), ROOTS), [("Rose", "package_title")])

    def test_unique_title_does_not_need_a_creator_or_same_version(self):
        index = candidates((1, "Lunar Legacy", "", "Remake 0.4"))
        row = match_copy(install("Lunar Legacy", "LunarLegacy-0.18-pc", creator="Acme Games"), ROOTS, index)
        self.assertEqual((row["id"], row["releaseTracking"]), ("1", "unverified"))

    def test_creator_tie_break_and_conflicting_season_votes(self):
        index = candidates((1, "Lunar Legacy", "Mr. Example", "Season 1"),
                           (2, "Lunar Legacy", "Other", "Season 2"))
        row = match_copy(install("Lunar Legacy", creator="Mr Example Games"), ROOTS, index)
        self.assertEqual(row["id"], "1")
        row = match_copy(install("Lunar Legacy", "Lunar Legacy Second Season", creator="Mr Example Games"), ROOTS, index)
        self.assertEqual(row["reason"], "conflicting_tie_evidence")
        self.assertEqual({c["id"] for c in row["choices"]}, {"1", "2"})

    def test_explicit_remake_requires_evidence_when_only_original_title_matches(self):
        index = candidates((1, "Lunar Legacy", "Acme", "0.4"))
        local = install("Lunar Legacy Remake")
        self.assertEqual(match_copy(local, ROOTS, index)["reason"], "different_named_part")
        page = {"1": {"status": 200, "id": "1", "firstPostRead": True,
                      "clues": {"remake": ["v0.2 Remake"]}}}
        self.assertEqual(match_copy(local, ROOTS, index, page)["id"], "1")

    def test_named_book_does_not_map_to_another_book_by_prefix(self):
        index = candidates((1, "Lunar Legacy Book 2", "Acme", "0.4"))
        row = match_copy(install("Lunar Legacy Book One"), ROOTS, index)
        self.assertEqual(row["reason"], "different_named_part")

    def test_version_only_season_disagreement_blocks_a_unique_title(self):
        index = candidates((1, "Amber Orchard", "Red", "Season 2 v1.0"))
        local = install("Amber Orchard Season 1", creator="Red")
        row = match_copy(local, ROOTS, index)
        self.assertEqual(row["reason"], "different_named_part")
        self.assertNotIn("id", row)
        local = dict(install("Amber Orchard"), version="First Season")
        self.assertNotIn("id", match_copy(local, ROOTS, index))
        self.assertEqual(match_copy(dict(local, version="Second Season"), ROOTS, index)["id"], "1")

    def test_package_alias_resolves_title_tie(self):
        index = candidates((1, "Lunar Legacy", "Acme", "1"), (2, "Moonbound", "Acme", "1"))
        row = match_copy(install("Lunar Legacy", alias="Moonbound"), ROOTS, index)
        self.assertEqual(row["id"], "2")
        self.assertEqual(row["tieEvidence"], {"alias": ["2"]})

    def test_parent_query_does_not_replace_a_numbered_subtitle(self):
        item = install("Chronicles 2: The Forest v0.8", parent="Chronicles")
        index = candidates((1, "Chronicles 1: The Sea", "Acme", "1"),
                           (2, "Chronicles 2: The Forest", "Acme", "0.9"),
                           (3, "Chronicles", "Acme", "3"))
        self.assertEqual(match_copy(item, ROOTS, index)["id"], "2")


if __name__ == "__main__":
    unittest.main()
