import unittest

from ifdb_snapshot_audit import read_row


class IfdbSnapshotTests(unittest.TestCase):
    def test_reads_selected_fields_without_confusing_sql_escapes_and_separators(self):
        fields = [b"'abc'", rb"'Station\'s End, Part 2'", rb"'A \\ B'",
                  *([b"NULL"] * 7), rb"'Ren\'Py'", *([b"NULL"] * 16)]
        self.assertEqual(read_row(b"(" + b",".join(fields) + b"),\n"),
                         ("abc", "Station's End, Part 2", "A \\ B", "Ren'Py"))

    def test_rejects_an_incomplete_or_malformed_tuple(self):
        with self.assertRaises(ValueError):
            read_row(b"('abc','Harbor',NULL),\n")
