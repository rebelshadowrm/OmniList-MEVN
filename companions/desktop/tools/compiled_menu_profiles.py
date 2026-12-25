"""Identify literal public menu links in both bounded Ren'Py script slots."""

import pickletools
import re
from urllib.parse import urlsplit

from compiled_options_audit import rpc2_slots
from game_notifier_page_audit import creator_profile_key
from package_reference_audit import reference
from rawg_package_reference_review import STEAM_APP


OPEN_LINK = re.compile(r"""OpenURL[ \t]*\(\s*(["'])(https://[^'"\s]+)\1\s*\)""")
TEXT_OPCODES = {"BINUNICODE", "SHORT_BINUNICODE", "UNICODE", "BINSTRING", "SHORT_BINSTRING"}
MENU_OP_LIMIT = 60_000


def slot_references(slot, identify, op_limit):
    if slot[:2] not in (b"\x80\x02", b"\x80\x05"):
        return None
    result = set()
    for count, (opcode, value, offset) in enumerate(pickletools.genops(slot)):
        if count >= op_limit:
            return None
        if opcode.name == "STOP":
            return result if offset == len(slot) - 1 else None
        if opcode.name in TEXT_OPCODES and isinstance(value, str):
            if match := OPEN_LINK.fullmatch(value.strip()):
                if supported := identify(match[2]):
                    result.add(supported)
    return None


def paired_menu_references(data, identify, *, op_limit=MENU_OP_LIMIT):
    slots = rpc2_slots(data)
    if slots is None:
        return None
    try:
        first, second = (slot_references(slot, identify, op_limit) for slot in slots)
    except (IndexError, UnicodeError, ValueError):
        return None
    return first if first is not None and first == second else None


def compiled_menu_profiles(data):
    """Treat action strings as leads. The pickle stream is never unpickled."""
    return paired_menu_references(data, creator_profile_key)


def public_work_reference(value):
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    if url.scheme != "https" or url.username or url.password or url.query or url.fragment:
        return None
    if url.netloc.lower() == "store.steampowered.com" and (app := STEAM_APP.fullmatch(url.path)):
        return "Steam", app[1]
    return reference(value)


def compiled_menu_work_refs(data):
    return paired_menu_references(data, public_work_reference)
