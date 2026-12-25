from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from windows_pca_scope_audit import launch_dictionary


class LaunchDictionaryTests(unittest.TestCase):
    def test_counts_only_unique_local_executables_with_valid_launch_records(self):
        lines = [
            r"E:\Games\Title\Game.exe|2026-01-02 11:12:13.456",
            r"e:\GAMES\TITLE\game.EXE|2026-01-03 11:12:13.456",
            r"\\Network\Share\Game.exe|2026-01-02 11:12:13.456",
            r"E:\Games\Another\Game.exe|2026-02-30 11:12:13.456",
            r"E:\Games\Another\Helper.dll|2026-01-02 11:12:13.456",
            r"E:\Games\..\Outside\Game.exe|2026-01-02 11:12:13.456",
            r"E:\Games\Title\Other.exe|2026-01-02 11:12:13.456|extra",
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "PcaAppLaunchDic.txt"
            path.write_text("\n".join(lines), encoding="utf-16")
            exe_paths, record_count, _ = launch_dictionary(path)
        self.assertEqual(record_count, len(lines))
        self.assertEqual(set(exe_paths), {r"e:\games\title\game.exe"})
