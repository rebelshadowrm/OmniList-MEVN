import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from discovery_receipt import lexical
from kirikiri_package_identity import credit_line
from vndb_engine_audit import unique_engine_work
from vndb_release_audit import release_label, unique_release
from vndb_release_title_audit import declared_build_agrees, namespace_agrees, release_title_work
from vndb_spacing_audit import spaced_work


class OfficialReleaseTests(unittest.TestCase):
    def test_spacing_evidence_requires_one_official_work(self):
        candidate = {"v1": {("official_title", "Harbor Station")}}
        self.assertEqual(spaced_work("harborstation", candidate), "v1")
        self.assertIsNone(spaced_work("harbor station", candidate))
        self.assertIsNone(spaced_work("harborstation", {"v1": {("alias", "Harbor Station")}}))
        self.assertIsNone(spaced_work("harborstation", {**candidate, "v2": {("alias", "HarborStation")}}))

    def test_package_credit_requires_a_complete_title_and_same_line_developer(self):
        titles, developers = {"harborstation"}, {"harbor studio"}
        self.assertTrue(credit_line("[Harbor Station] by Harbor Studio", titles, developers))
        self.assertFalse(credit_line("[Harbor Stationmaster] by Harbor Studio", titles, developers))
        self.assertFalse(credit_line("[Harbor Station] by Another Studio", titles, developers))

    def test_launcher_title_requires_both_authored_declarations(self):
        with TemporaryDirectory() as tmp:
            package = Path(tmp) / "project"
            game = package / "game"
            game.mkdir(parents=True)
            options = game / "options.rpy"
            declarations = 'define build.name = "Nook"\ndefine config.save_directory = "Nook-1700000000"\n'
            options.write_text(declarations, encoding="utf-8")
            install = {"path": str(package), "namespace": "Nook-1700000000"}
            roots = (lexical(tmp) + "\\",)
            self.assertTrue(declared_build_agrees(install, "nook", roots, ()))
            self.assertFalse(declared_build_agrees(install, "nook 2", roots, ()))
            options.write_text("# " + declarations, encoding="utf-8")
            self.assertFalse(declared_build_agrees(install, "nook", roots, ()))

    def test_release_title_and_namespace_preserve_short_titles_and_competitors(self):
        options = 'define config.save_directory = "Nook-1700000000"\r\n'
        self.assertTrue(namespace_agrees("Nook-1700000000", "nook", options))
        self.assertFalse(namespace_agrees("Nook-1700000000", "nook", options + options))
        self.assertFalse(namespace_agrees("Nook-1700000000", "nook 2", options))
        release = {"release": "r1", "official": True, "windows": True, "patch": False,
                   "works": [("v1", "complete")], "engine": "renpy"}
        self.assertEqual(release_title_work([release], ["v1"], "renpy"), ("v1", ["r1"]))
        self.assertIsNone(release_title_work([release], ["v1", "v2"], "renpy"))
        self.assertIsNone(release_title_work([release, {**release, "engine": None}], ["v1"], "renpy"))
        self.assertIsNone(release_title_work([release, {**release, "works": [("v2", "partial")]}],
                                             ["v1"], "renpy"))

    def test_engine_corroboration_requires_documented_engines_for_all_rivals(self):
        self.assertEqual(unique_engine_work({"v1": {"renpy"}, "v2": {"unity"}}, "renpy"), "v1")
        self.assertIsNone(unique_engine_work({"v1": {"renpy"}, "v2": {None}}, "renpy"))
        self.assertIsNone(unique_engine_work({"v1": {"renpy"}, "v2": set()}, "renpy"))
        self.assertIsNone(unique_engine_work({"v1": {"renpy"}, "v2": {"unity", "renpy"}}, "renpy"))

    def test_label_keeps_the_edition_and_full_version(self):
        self.assertEqual(release_label("Harbor: Chapter 2 [v0.12.3b]"),
                         ("harbor: chapter 2", "0.12.3b"))
        self.assertEqual(release_label("Harbor: Chapter 2 Version 0.12.3"),
                         ("harbor: chapter 2", "0.12.3"))
        self.assertIsNone(release_label("Harbor [v0.12.3b)"))
        self.assertIsNone(release_label("Harbor 0.12.3 demo"))

    def test_exact_release_checks_all_competing_works(self):
        record = {"official": True, "patch": False, "windows": True, "engine": "renpy",
                  "works": [("v1", "complete")]}
        self.assertEqual(unique_release([record], {"v1", "v2"}), (record, "v1"))
        self.assertIsNone(unique_release([record, {**record, "works": [("v3", "complete")]}], {"v1"}))
        self.assertIsNone(unique_release([{**record, "patch": True}], {"v1"}))
        self.assertIsNone(unique_release([{**record, "works": [("v1", "trial")]}], {"v1"}))
        self.assertIsNone(unique_release([{**record, "works": [("v1", "complete"), ("v2", "complete")]}], {"v1"}))


if __name__ == "__main__":
    unittest.main()
