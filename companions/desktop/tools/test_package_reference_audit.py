import unittest

from creator_home_audit import f95_credit
from package_reference_audit import creator_evidence, declared_creator, exact_works, reference


def about(credit):
    return f'define gui.about = _p(\r\n"""A game by {credit}.""" )\r\n'


class PackageReferenceTest(unittest.TestCase):
    def test_crlf_about_credit_preserves_the_entire_creator_name(self):
        self.assertEqual(declared_creator(about("Garden Studio")), "garden studio")

    def test_attribution_ignores_comments_ambiguous_blocks_and_unofficial_credit(self):
        self.assertIsNone(declared_creator("# A game by Garden Studio."))
        self.assertIsNone(declared_creator(about("Garden Studio") + about("Another Studio")))
        self.assertIsNone(declared_creator(about("Garden Studio").replace('Studio.', 'Studio. Unofficial translation.')))

    def test_only_exact_storefront_paths_qualify(self):
        self.assertEqual(reference("https://studio.itch.io/the-game?source=docs"), ("itch", "studio/the-game"))
        self.assertIsNone(reference("https://studio.itch.io/the-game/devlog/1"))
        self.assertIsNone(reference("https://studio.itch.io.evil.example/the-game"))

    def test_creator_suffix_requires_one_corroboratable_home(self):
        body = 'define gui.about = _p("""A game by Garden Games.\nSupport: https://www.patreon.com/c/garden""")'
        self.assertEqual(creator_evidence(body, "garden"),
                         {"method": "games_suffix_with_creator_home", "handle": "garden"})
        self.assertIsNone(creator_evidence(body.replace("/c/garden", "/c/garden/shop"), "garden"))
        self.assertEqual(exact_works({"v1", "v2"}, "night garden",
                                     {"v1": {("official_title", "Night Garden")},
                                      "v2": {("official_title", "Night Garden: Redux")}}), {"v1"})

    def test_archived_creator_credit_preserves_edition_and_same_title_collisions(self):
        previous = {"candidates": ["7"], "slugIds": ["7"], "editionReviewIds": []}
        labels = {("Night Garden", "Garden Games", ("v1.2",))}
        threads = {"7": {"labels": labels}}
        self.assertEqual(f95_credit(previous, "nightgarden", "garden games", threads), "7")
        labels.add(("Night Garden", "Garden Games", ("Remastered",)))
        self.assertIsNone(f95_credit(previous, "nightgarden", "garden games", threads))
        self.assertIsNone(f95_credit({**previous, "candidates": ["7", "8"]},
                                     "nightgarden", "garden games", threads))


if __name__ == "__main__":
    unittest.main()
