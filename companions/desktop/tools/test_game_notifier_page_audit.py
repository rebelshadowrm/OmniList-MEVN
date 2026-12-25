import unittest

from game_notifier_page_audit import about_has_creator_profile, creator_profile_key, parse_record


class PublicGameRecordTests(unittest.TestCase):
    def test_version_history_link_header_does_not_hide_main_project_link(self):
        page = b"""
        <h1>Harbor Station</h1>
        <div class="container">
          <div class="row"><div>Author</div><div>Harbor Studio</div></div>
          <div class="row"><div>Latest Version</div><div>2.4</div></div>
          <div class="row"><div>Links</div><div>
            <a href="https://f95zone.to/threads/harbor-station.1234/">F95Zone</a>
          </div></div>
          <section><div class="row"><div>Links</div><div>
            <a href="https://f95zone.to/threads/unrelated.5678/">Notes</a>
          </div></div></section>
        </div>"""
        record = parse_record(page)
        self.assertEqual(record["title"], "Harbor Station")
        self.assertEqual(record["creator"], "Harbor Studio")
        self.assertEqual(record["version"], "2.4")
        self.assertEqual(record["f95Links"], [("1234", "harbor-station")])

    def test_opt_in_history_extracts_older_build_and_bounds_patch_links(self):
        page = b"""
        <h1>Harbor Station</h1>
        <div class="container">
          <div class="row"><div>Author</div><div>Harbor Studio</div></div>
          <div class="row"><div>Latest Version</div><div>2.4</div></div>
          <div class="row"><div>Links</div><div>
            <a href="https://f95zone.to/threads/harbor-station.1234/">F95Zone</a>
          </div></div>
          <h2>Version History</h2>
          <div class="row game-row"><div>Version</div><div>Links</div></div>
          <div class="row game-row">
            <div class="game-row-title">2.1</div>
            <div><a href="/g/harbor-station/v/2.1">Patch Notes</a>
                 <a href="/g/unrelated/v/2.1">Patch Notes</a>
                 <a href="https://f95zone.to/threads/harbor-station.1234/">Source</a></div>
          </div>
          <h2>Other Games</h2>
          <div class="row game-row"><div class="game-row-title">6.4</div></div>
        </div>"""
        self.assertNotIn("history", parse_record(page))
        record = parse_record(page, source_url="https://gameupdatenotifier.com/g/harbor-station")
        self.assertEqual(record["version"], "2.4")
        self.assertEqual(record["f95Links"], [("1234", "harbor-station")])
        self.assertEqual(record["history"], [{
            "version": "2.1",
            "publicNotes": ["https://gameupdatenotifier.com/g/harbor-station/v/2.1"],
            "threadIds": ["1234"],
        }])

    def test_only_a_literal_about_block_can_corroborate_the_exact_numeric_profile(self):
        profile = "https://www.patreon.com/user?u=1234"
        keys = {creator_profile_key(profile)}
        about = 'define gui.about = _p("""More at ' + profile + '""")\n'
        self.assertTrue(about_has_creator_profile(about, keys))
        self.assertFalse(about_has_creator_profile(about.replace("1234", "5678"), keys))
        self.assertFalse(about_has_creator_profile("# " + profile + "\n", keys))
        self.assertIsNone(creator_profile_key(profile + "&other=2"))
