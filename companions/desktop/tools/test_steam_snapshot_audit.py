import unittest

from steam_snapshot_audit import exact_work_reference


class SteamWorkReferenceTests(unittest.TestCase):
    def test_reference_holds_same_title_apps_and_competing_work_links(self):
        urls = {"12": {"v1"}, "13": {"v1"}, "14": {"v1", "v2"}}
        self.assertEqual(exact_work_reference([("12", True)], "v1", urls), "12")
        self.assertIsNone(exact_work_reference([("12", False)], "v1", urls))
        self.assertIsNone(exact_work_reference([("12", True), ("13", True)], "v1", urls))
        self.assertIsNone(exact_work_reference([("14", True)], "v1", urls))
        self.assertIsNone(exact_work_reference([("12", True)], None, urls))


if __name__ == "__main__":
    unittest.main()
