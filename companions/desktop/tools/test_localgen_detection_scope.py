import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from localgen_detection_scope import named_renpy_stub


class LocalgenDetectionScopeTests(unittest.TestCase):
    def test_alternate_launcher_names_need_a_unique_bootstrap_and_shell_pair(self):
        with TemporaryDirectory() as temp:
            folder = Path(temp)
            launcher = folder / "HarborStation.exe"
            bootstrap = folder / "Harbor-Station.py"
            bootstrap.write_text("renpy.bootstrap.bootstrap()\n", encoding="utf-8")
            self.assertFalse(named_renpy_stub(launcher, [bootstrap]))
            bootstrap.with_suffix(".sh").write_text("#!/bin/sh\npython Harbor-Station.py\n", encoding="utf-8")
            self.assertTrue(named_renpy_stub(launcher, [bootstrap]))

            alternate = folder / "Harbor_Station.py"
            alternate.write_text("renpy.bootstrap.bootstrap()\n", encoding="utf-8")
            alternate.with_suffix(".sh").write_text("#!/bin/sh\npython Harbor_Station.py\n", encoding="utf-8")
            self.assertFalse(named_renpy_stub(launcher, [bootstrap, alternate]))
