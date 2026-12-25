import unittest

from catalog_coverage import classify, compact, exact, index
from unity_publisher_audit import publisher_works, space_key


class DeclaredTitleMatchingTests(unittest.TestCase):
    def test_unity_whitespace_matching_keeps_punctuation_and_editions(self):
        self.assertEqual(space_key("Harbor Station"), space_key("HarborStation"))
        self.assertNotEqual(space_key("Harbor: Station"), space_key("HarborStation"))
        self.assertNotEqual(space_key("Harbor Station 2"), space_key("HarborStation"))

    def test_unity_publisher_evidence_keeps_competing_official_works(self):
        titles = {"v1": {("official_title", "Harbor Station")},
                  "v2": {("official_title", "HarborStation")}, "v3": {("alias", "Harbor Station")}}
        developers = {"v1": {"harbor studio"}, "v2": {"other studio"}, "v3": {"harbor studio"}}
        self.assertEqual(publisher_works(titles, developers, "harbor studio"), {"v1"})
        developers["v2"].add("harbor studio")
        self.assertEqual(publisher_works(titles, developers, "harbor studio"), {"v1", "v2"})

    def replay(self, title, observations, catalog):
        group = {"key": exact(title), "evidence": [(title, *row, []) for row in observations]}
        hits, diagnostics = index(catalog, exact), index(catalog, compact)
        developers = dict.fromkeys(catalog, {"Example Studio"})
        return [classify(group, hits, diagnostics, developers, improved)["status"]
                for improved in (False, True)]

    def test_reuses_declared_title_with_different_spacing(self):
        self.assertEqual(self.replay("MoonStation", [("Moon Station", "literal config.name", "")],
                                     {"v1": {("official_title", "Moon Station")}}), ["no_hit", "confirmed"])

    def test_folded_punctuation_requires_namespace_corroboration(self):
        catalog = {"v1": {("official_title", "Mariner's Harbor")}}
        self.assertEqual(self.replay("Mariners Harbor", [("Mariners Harbor", "literal config.name", "")], catalog),
                         ["no_hit", "no_hit"])
        self.assertEqual(self.replay("Mariners Harbor", [("Mariners Harbor", "literal config.name",
                                                         "MarinersHarbor-1700000000")], catalog), ["no_hit", "confirmed"])

    def test_launcher_and_alias_only_stay_in_review(self):
        self.assertEqual(self.replay("Moon Station", [("Moon Station", "launcher stem", "MoonStation-1700000000")],
                                     {"v1": {("official_title", "Moon Station")}}), ["ambiguous", "ambiguous"])
        self.assertEqual(self.replay("Moon Station", [("Moon Station", "literal config.name", "MoonStation-1700000000")],
                                     {"v1": {("alias", "Moon Station")}}), ["ambiguous", "ambiguous"])

    def test_archived_literal_title_is_equivalent_to_a_loose_literal(self):
        observations = [("Moon Station", "RPA options.rpy config.name", "")]
        catalog = {"v1": {("official_title", "Moon Station")}}
        self.assertEqual(self.replay("Moon Station", observations, catalog), ["confirmed", "confirmed"])
        catalog["v2"] = {("alias", "Moon Station")}
        self.assertEqual(self.replay("Moon Station", observations, catalog), ["ambiguous", "ambiguous"])

    def test_same_title_collision_and_conflicting_declaration(self):
        catalog = {"v1": {("official_title", "Moon Station")}, "v2": {("official_title", "Star Station")}}
        copies = [("Moon Station", "literal config.name", ""), ("Star Station", "literal config.name", "")]
        self.assertEqual(self.replay("Moon Station", copies, catalog), ["confirmed", "ambiguous"])
        catalog["v2"].add(("alias", "Moon Station"))
        self.assertEqual(self.replay("Moon Station", copies, catalog), ["ambiguous", "ambiguous"])


if __name__ == "__main__":
    unittest.main()
