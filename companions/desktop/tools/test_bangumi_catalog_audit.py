import unittest

from bangumi_catalog_audit import published_aliases


class PublishedAliasTests(unittest.TestCase):
    def test_explicit_scalar_and_list_aliases_retain_edition_words(self):
        wiki = (
            "{{Infobox Game\r\n|别名=Harbor Story\r\n|别名={\r\n"
            "[English|Harbor Story: Second Edition]\r\n[Harbor Story Part 2]\r\n"
            "}\r\n|制作=Unrelated Studio\r\n}}"
        )
        self.assertEqual(published_aliases(wiki), {
            "harbor story", "harbor story: second edition", "harbor story part 2"
        })

    def test_unrelated_fields_and_malformed_list_entries_are_ignored(self):
        wiki = "{{Infobox Game\n|平台={\n[PC]\n}\n|别名={\n[English|Harbor|Story]\n}\n}}"
        self.assertEqual(published_aliases(wiki), set())
