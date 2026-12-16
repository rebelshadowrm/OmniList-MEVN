import unittest
import pickle
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import zlib

from compiled_options_audit import Node, archived_options, literal, project, read_options, source_agrees, supporting_namespace
from compiled_menu_profiles import compiled_menu_profiles, compiled_menu_work_refs


def compiled_fixture(first=({}, []), second=({}, [])):
    first_payload = zlib.compress(pickle.dumps(first, protocol=2))
    second_payload = zlib.compress(pickle.dumps(second, protocol=2))
    start = 10 + 3 * 12
    header = b"RENPY RPC2" + struct.pack("<9I", 1, start, len(first_payload),
                                         2, start + len(first_payload), len(second_payload), 0, 0, 0)
    return header + first_payload + second_payload


class CompiledOptionsTests(unittest.TestCase):
    def test_compiled_profile_leads_require_two_agreeing_literal_actions(self):
        action = 'OpenURL("https://www.patreon.com/HarborStudio")'
        self.assertEqual(compiled_menu_profiles(compiled_fixture([action], [action])), {("/harborstudio", "")})
        spaced = action.replace("OpenURL(", "OpenURL (")
        self.assertEqual(compiled_menu_profiles(compiled_fixture([action], [spaced])), {("/harborstudio", "")})
        self.assertIsNone(compiled_menu_profiles(compiled_fixture([action], [])))
        self.assertEqual(compiled_menu_profiles(compiled_fixture(["https://www.patreon.com/HarborStudio"] * 2,
                                                                  ["https://www.patreon.com/HarborStudio"] * 2)), set())
        expression = 'OpenURL("https://www.patreon.com/" + name)'
        self.assertEqual(compiled_menu_profiles(compiled_fixture([expression], [expression])), set())
        self.assertIsNone(compiled_menu_profiles(compiled_fixture([action], [action])[:-1]))

    def test_compiled_work_links_preserve_provider_domains_and_reject_conflicting_slots(self):
        work = 'OpenURL("https://harbor.itch.io/station")'
        invalid = [
            'OpenURL("https://someone@harbor.itch.io/station")',
            'OpenURL("https://harbor.itch.io/station?token=value")',
            'OpenURL("https://store.steampowered.com.example/app/12345")',
        ]
        self.assertEqual(compiled_menu_work_refs(compiled_fixture([work, *invalid], [work])),
                         {("itch", "harbor/station")})
        self.assertIsNone(compiled_menu_work_refs(compiled_fixture([work], [])))
        steam = 'OpenURL("https://store.steampowered.com/app/12345/Harbor_Station/")'
        self.assertEqual(compiled_menu_work_refs(compiled_fixture([steam], [steam])), {("Steam", "12345")})

    def test_compiled_options_require_two_bounded_valid_slots(self):
        with TemporaryDirectory() as temp:
            options = Path(temp) / "options.rpyc"
            options.write_bytes(compiled_fixture())
            self.assertEqual(read_options(options), {"name": (), "save_directory": ()})
            options.write_bytes(compiled_fixture()[:-1])
            self.assertIsNone(read_options(options))

    def test_archived_member_must_be_unambiguous_and_before_index(self):
        compiled = compiled_fixture()
        key = 0x12345678
        header = f"RPA-3.0 {34 + len(compiled):016x} {key:08x}\n".encode("ascii")
        entry = [(34 ^ key, len(compiled) ^ key, "")]
        with TemporaryDirectory() as temp:
            archive = Path(temp) / "archive.rpa"

            def write(index, protocol=2):
                archive.write_bytes(header + compiled + zlib.compress(pickle.dumps(index, protocol=protocol)))

            write({"options.rpyc": entry})
            self.assertEqual(archived_options(archive), {"name": (), "save_directory": ()})
            write({"options.rpyc": [(34 ^ key, len(compiled) ^ key)]})
            self.assertEqual(archived_options(archive), {"name": (), "save_directory": ()})
            write({"options.rpyc": [(34 ^ key, len(compiled) ^ key, "payload")]})
            with self.assertRaisesRegex(ValueError, "Unsupported RPA member range"):
                archived_options(archive)
            write({"options.rpyc": [(34 ^ key, len(compiled) ^ key, b"")]}, protocol=5)
            self.assertEqual(archived_options(archive), {"name": (), "save_directory": ()})
            write({"options.rpyc": entry, "options.rpy": entry})
            with self.assertRaisesRegex(ValueError, "Competing"):
                archived_options(archive)
            write({"options.rpyc": [(34 ^ key, (len(compiled) + 1) ^ key, "")]})
            with self.assertRaisesRegex(ValueError, "outside bound"):
                archived_options(archive)

    def test_global_construction_remains_a_data_label(self):
        node = project(b"\x80\x02crenpy.ast\nDefine\n)\x81.")
        self.assertEqual(node.name, "renpy.ast Define")
        self.assertEqual(node.args, ())

    def test_renpy_rollback_dictionary_is_inert_and_other_object_targets_are_rejected(self):
        items = b")\x81U\x03keyK\x03s."
        for module in (b"renpy.python", b"renpy.revertable"):
            result = project(b"\x80\x02c" + module + b"\nRevertableDict\n" + items)
            self.assertEqual(result.dictionary, {"key": 3})
            self.assertIsNone(result.state)
        with self.assertRaisesRegex(ValueError, "Unsupported compiled dictionary"):
            project(b"\x80\x02crenpy.ast\nDefine\n" + items)

    def test_larger_archive_index_projects_only_options_and_rejects_code_opcodes(self):
        index = {f"image/{number:05d}.png": [(34 + number * 12, 12, b"")] for number in range(6_000)}
        index["options.rpyc"] = [(88, 44, b"")]
        payload = pickle.dumps(index, protocol=5)
        with self.assertRaisesRegex(ValueError, "opcode bound"):
            project(payload)
        self.assertEqual(project(payload, archive_index=True), {"options.rpyc": [(88, 44, b"")]})
        with self.assertRaisesRegex(ValueError, "Unsupported RPA index opcode"):
            project(b"\x80\x02crenpy.ast\nDefine\n)\x81.", archive_index=True)

    def test_larger_archive_index_rejects_duplicate_unselected_keys(self):
        item = b"U\x03art]K\x22K\x01U\0\x87a"
        with self.assertRaisesRegex(ValueError, "duplicate RPA"):
            project(b"\x80\x02}(" + item + item + b"u.", archive_index=True)

    def test_larger_archive_index_can_project_only_gui_members(self):
        index = {"textures/gui.rpyc": [(1, 2, "")], "options.rpyc": [(3, 4, "")],
                 "./gui.rpyc": [(5, 6, "")]}
        payload = pickle.dumps(index, protocol=5)
        self.assertEqual(project(payload, archive_index=True, target_members={"gui.rpyc", "./gui.rpyc"}),
                         {"./gui.rpyc": [(5, 6, "")]})

    def test_only_a_literal_or_translation_wrapper_supplies_metadata(self):
        def code(source):
            return Node("renpy.ast PyCode", state=(1, Node("renpy.ast PyExpr", (source,))))

        self.assertEqual(literal(code('_("Harbor Station")')), "Harbor Station")
        self.assertEqual(literal(code('_p("Created by Harbor Studio")')), "Created by Harbor Studio")
        self.assertEqual(literal(code('"Harbor Station"')), "Harbor Station")
        self.assertIsNone(literal(code('store.build.name')))
        self.assertIsNone(literal(code('_("Harbor Station", mode="alias")')))
        self.assertIsNone(literal(code('"Harbor " + "Station"')))

    def test_namespace_keeps_explicit_part_numbers(self):
        self.assertTrue(supporting_namespace({"save_directory": ("HarborStation2-1700000000",)}, "Harbor Station 2"))
        self.assertFalse(supporting_namespace({"save_directory": ("HarborStation2",)}, "Harbor Station"))
        self.assertFalse(supporting_namespace({"save_directory": ("../HarborStation",)}, "Harbor Station"))

    def test_archived_source_must_supply_one_matching_title_and_namespace(self):
        compiled = {"name": ("Harbor Station 2",), "save_directory": ("HarborStation2",)}
        source = 'define config.name = _("Harbor Station 2")\ndefine config.save_directory = "HarborStation2"'
        self.assertTrue(source_agrees(source, compiled))
        self.assertFalse(source_agrees(source.replace("Harbor Station 2", "Harbor Station"), compiled))
        self.assertFalse(source_agrees(source + '\ndefine config.name = store.other', compiled))
        self.assertFalse(source_agrees(source.splitlines()[0], compiled))


if __name__ == "__main__":
    unittest.main()
