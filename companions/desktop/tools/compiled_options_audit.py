"""Read literal declarations from compiled Ren'Py options and check local work evidence."""

import argparse
import ast
from collections import Counter
from dataclasses import dataclass
from itertools import islice
import json
from pathlib import Path
import pickletools
import re
import struct
from tempfile import TemporaryDirectory
import warnings
import zlib

from catalog_coverage import catalog, compact, digest, exact, index, write_json
from desktop_scan_baseline import cli
from discovery_receipt import lexical
from f95_archive_evidence import EDITION, ordinary
from vetted_detection_replay import under
from vndb_engine_audit import windows_engines


FILE_LIMIT = 256 * 1024
SLOT_LIMIT = 512 * 1024
COMPILED_OP_LIMIT = 25_000
RPA_INDEX_LIMIT = 2 * 1024 * 1024
RPA_OP_LIMIT = 200_000
ARCHIVE_NAMES = ("archive.rpa", "scripts.rpa", "script.rpa", "code.rpa")
VALUES = {"BINUNICODE", "SHORT_BINSTRING", "SHORT_BINUNICODE", "SHORT_BINBYTES",
          "BININT", "BININT1", "BININT2", "LONG1"}
RPA_OPS = VALUES | {"PROTO", "FRAME", "EMPTY_DICT", "MARK", "EMPTY_LIST", "TUPLE2", "TUPLE3",
                    "BINPUT", "LONG_BINPUT", "MEMOIZE", "BINGET", "LONG_BINGET", "APPEND",
                    "SETITEM", "SETITEMS", "STOP"}
OPTIONS_NAMES = {"options.rpy", "options.rpyc", "./options.rpy", "./options.rpyc"}
REN_PY_DICTIONARIES = {"renpy.python RevertableDict", "renpy.revertable RevertableDict"}


@dataclass(eq=False)
class Node:
    name: str
    args: tuple = ()
    state: object = None
    dictionary: dict | None = None


def project(data, *, archive_index=False, target_members=OPTIONS_NAMES):
    """Interpret storage opcodes into inert nodes. Global names are labels."""
    size_limit, op_limit = (RPA_INDEX_LIMIT, RPA_OP_LIMIT) if archive_index else (SLOT_LIMIT, COMPILED_OP_LIMIT)
    if data[:2] not in (b"\x80\x02", b"\x80\x05") or len(data) > size_limit:
        raise ValueError("Unsupported compiled script protocol")
    stack, memo = [], {}
    marker = object()
    seen_names = set()

    def collect():
        offset = len(stack) - 1 - stack[::-1].index(marker)
        items = stack[offset + 1:]
        del stack[offset:]
        return items

    def assign(key, value):
        if archive_index:
            if (len(stack) != 1 or not isinstance(stack[0], dict) or not isinstance(key, str)
                or not 0 < len(key) <= 4096 or not isinstance(value, list) or len(value) != 1
                or not isinstance(value[0], tuple) or len(seen_names) >= 24_000 or key in seen_names):
                raise ValueError("Unsupported or duplicate RPA index entry")
            seen_names.add(key)
            if key.replace("\\", "/").casefold() in target_members:
                stack[0][key] = value
        else:
            target = stack[-1]
            if isinstance(target, Node) and target.name in REN_PY_DICTIONARIES and target.args == ():
                if target.dictionary is None:
                    target.dictionary = {}
                target = target.dictionary
            if not isinstance(target, dict):
                raise ValueError("Unsupported compiled dictionary projection")
            if key in target:
                raise ValueError("Duplicate data key")
            target[key] = value

    for count, (opcode, value, offset) in enumerate(pickletools.genops(data)):
        if count >= op_limit:
            raise ValueError("Compiled script exceeds opcode bound")
        name = opcode.name
        if archive_index and name not in RPA_OPS:
            raise ValueError("Unsupported RPA index opcode")
        if name == "FRAME" or (name == "PROTO" and count == 0):
            continue
        if name in VALUES:
            stack.append(value)
        elif name in {"BINPUT", "LONG_BINPUT", "MEMOIZE"}:
            memo[len(memo) if name == "MEMOIZE" else value] = stack[-1]
        elif name in {"BINGET", "LONG_BINGET"}:
            item = memo[value]
            if archive_index and not isinstance(item, (str, bytes, int)):
                raise ValueError("Unsupported RPA memo reference")
            stack.append(item)
        elif name == "MARK":
            stack.append(marker)
        elif name in {"NONE", "NEWTRUE", "NEWFALSE"}:
            stack.append({"NONE": None, "NEWTRUE": True, "NEWFALSE": False}[name])
        elif name == "EMPTY_DICT":
            if archive_index and stack:
                raise ValueError("Nested RPA dictionary")
            stack.append({})
        elif name == "EMPTY_LIST":
            stack.append([])
        elif name == "EMPTY_TUPLE":
            stack.append(())
        elif name == "TUPLE":
            stack.append(tuple(collect()))
        elif name in {"TUPLE1", "TUPLE2", "TUPLE3"}:
            length = int(name[-1])
            items = tuple(stack[-length:])
            del stack[-length:]
            stack.append(items)
        elif name == "GLOBAL":
            stack.append(Node(value))
        elif name == "STACK_GLOBAL":
            member, module = stack.pop(), stack.pop()
            stack.append(Node(module + " " + member))
        elif name in {"NEWOBJ", "REDUCE"}:
            args, label = stack.pop(), stack.pop()
            stack.append(Node(label.name, args))
        elif name == "BUILD":
            state = stack.pop()
            stack[-1].state = state
        elif name == "SETITEMS":
            items = collect()
            for key, value in zip(items[::2], items[1::2], strict=True):
                assign(key, value)
        elif name == "SETITEM":
            value, key = stack.pop(), stack.pop()
            assign(key, value)
        elif name == "APPEND":
            item = stack.pop()
            stack[-1].append(item)
        elif name == "APPENDS":
            items = collect()
            stack[-1].extend(items)
        elif name == "STOP" and len(stack) == 1 and offset == len(data) - 1:
            return stack[0]
        else:
            raise ValueError("Unsupported compiled script structure")
    raise ValueError("Missing compiled script terminator")


def fields(node, label):
    if not isinstance(node, Node) or node.name != label:
        return {}
    state = node.state
    if isinstance(state, tuple) and len(state) == 2 and state[0] is None:
        state = state[1]
    return state if isinstance(state, dict) else {}


def literal(code, limit=512):
    if (not isinstance(code, Node) or code.name != "renpy.ast PyCode"
        or not isinstance(code.state, tuple) or len(code.state) < 2):
        return None
    expr = code.state[1]
    if (not isinstance(expr, Node) or expr.name != "renpy.ast PyExpr" or not expr.args
        or not isinstance(expr.args[0], str)):
        return None
    return literal_expression(expr.args[0], limit)


def literal_expression(source, limit):
    if len(source) > limit:
        return None
    with warnings.catch_warnings():
        warnings.simplefilter("error", SyntaxWarning)
        try:
            node = ast.parse(source, mode="eval").body
        except (SyntaxError, SyntaxWarning, ValueError):
            return None
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {"_", "_p"}
        and len(node.args) == 1 and not node.keywords):
        node = node.args[0]
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def declarations(data, extended=False):
    metadata, statements = project(data)
    if not isinstance(metadata, dict) or not isinstance(statements, list):
        raise ValueError("Unsupported compiled script layout")
    values = {("store.config", "name"): [], ("store.config", "save_directory"): []}
    if extended:
        values.update({("store.config", "version"): [], ("store.gui", "about"): []})
    for init in statements:
        for statement in fields(init, "renpy.ast Init").get("block", []):
            definition = fields(statement, "renpy.ast Define")
            key = definition.get("store"), definition.get("varname")
            if key in values:
                limit = 4096 if key == ("store.gui", "about") else 512
                values[key].append(literal(definition.get("code"), limit) if definition.get("operator", "=") == "=" else None)
    return {name: tuple(items) for (_, name), items in values.items()}


def read_options(path, extended=False):
    if not ordinary(path) or not path.is_file():
        return None
    with path.open("rb") as file:
        return compiled_options(file.read(FILE_LIMIT + 1), extended)


def rpc2_slots(data):
    """Return the two bounded decoded script slots as inert byte strings."""
    if not data.startswith(b"RENPY RPC2") or len(data) > FILE_LIMIT:
        return None
    slots = {}
    table_end = None
    for offset in range(10, min(len(data) - 11, 106), 12):
        slot, start, length = struct.unpack_from("<III", data, offset)
        if slot == 0:
            table_end = offset + 12
            break
        if slot in slots or length == 0 or start + length > len(data):
            return None
        slots[slot] = (start, length)
    if table_end is None or not {1, 2} <= slots.keys():
        return None
    prior_end = table_end
    for start, length in sorted(slots.values()):
        if start < prior_end:
            return None
        prior_end = start + length
    try:
        parsed = []
        for slot in (1, 2):
            start, length = slots[slot]
            stream = zlib.decompressobj()
            data_slot = stream.decompress(data[start:start + length], SLOT_LIMIT + 1)
            if not stream.eof or stream.unused_data or len(data_slot) > SLOT_LIMIT:
                return None
            parsed.append(data_slot)
    except zlib.error:
        return None
    return tuple(parsed)


def compiled_options(data, extended=False):
    slots = rpc2_slots(data)
    if slots is None:
        return None
    try:
        parsed = [declarations(slot, extended) for slot in slots]
    except (ValueError, TypeError, IndexError, AttributeError, KeyError, zlib.error, RecursionError):
        return None
    return parsed[0] if parsed[0] == parsed[1] else None


SOURCE_CONFIG = re.compile(r"^define[ \t]+config\.(name|save_directory)\b(.*)$", re.M)


def source_agrees(source, compiled):
    fields = {"name": [], "save_directory": []}
    for field, tail in SOURCE_CONFIG.findall(source):
        assignment = re.fullmatch(r"[ \t]*=[ \t]*(.+)", tail)
        fields[field].append(literal_expression(assignment[1], 512) if assignment else None)
    return all(len(values) == 1 and values[0] and (values[0],) == compiled[key]
               for key, values in fields.items())


def read_rpa_index(file, archive_size, *, wide_index, target_members=OPTIONS_NAMES):
    header = file.read(34)
    if not re.fullmatch(rb"RPA-3\.0 [0-9a-fA-F]{16} [0-9a-fA-F]{8}\n", header):
        raise ValueError("Unsupported RPA header")
    offset, key = int(header[8:24], 16), int(header[25:33], 16)
    if offset < 34 or not 0 < archive_size - offset <= 1024 * 1024:
        raise ValueError("Archive index outside bound")
    file.seek(offset)
    stream = zlib.decompressobj()
    limit = RPA_INDEX_LIMIT if wide_index else SLOT_LIMIT
    raw = stream.decompress(file.read(1024 * 1024 + 1), limit + 1)
    if not stream.eof or stream.unused_data or len(raw) > limit:
        raise ValueError("RPA index outside bound")
    index = project(raw, archive_index=wide_index, target_members=target_members)
    if not isinstance(index, dict) or any(not isinstance(name, str) for name in index):
        raise ValueError("Unsupported RPA index")
    return index, key, offset


def archived_options(path, extended=False, compare_source=False, *, wide_index=False):
    """Read only one unprefixed compiled member from a bounded RPA 3 index."""
    if not ordinary(path) or not path.is_file():
        raise ValueError("Unsupported archive path")
    with path.open("rb") as file:
        index, key, offset = read_rpa_index(file, path.stat().st_size, wide_index=wide_index)
        options_names = {name for name in index if name.replace("\\", "/").casefold() in OPTIONS_NAMES}
        if not options_names:
            return None
        paired = compare_source and options_names == {"options.rpy", "options.rpyc"}
        if options_names != {"options.rpyc"} and not paired:
            raise ValueError("Competing archive declarations")

        start, length = member_range(index["options.rpyc"], key, offset)
        file.seek(start)
        result = compiled_options(file.read(length), extended)
        if result is None:
            raise ValueError("Unsupported compiled member")
        if paired:
            source_start, source_length = member_range(index["options.rpy"], key, offset)
            if start < source_start + source_length and source_start < start + length:
                raise ValueError("Overlapping RPA members")
            file.seek(source_start)
            source = file.read(source_length).decode("utf-8-sig")
            if not source_agrees(source, result):
                raise ValueError("Archived source does not corroborate compiled declarations")
        if extended and compare_source:
            result["agreedWithSource"] = paired
        return result


def member_range(entry, key, index_offset):
    if not isinstance(entry, list) or len(entry) != 1 or not isinstance(entry[0], tuple):
        raise ValueError("Unsupported RPA member")
    record = entry[0]
    if len(record) not in (2, 3):
        raise ValueError("Unsupported RPA member")
    start, length = record[:2]
    prefix = record[2] if len(record) == 3 else b""
    if (type(start) is not int or type(length) is not int or start < 0 or length < 0
        or prefix not in ("", b"")):
        raise ValueError("Unsupported RPA member range")
    start, length = start ^ key, length ^ key
    if start < 34 or not 0 < length <= FILE_LIMIT or start + length > index_offset:
        raise ValueError("RPA member outside bound")
    return start, length


def fallback_archive_names(game):
    if not ordinary(game) or not game.is_dir():
        return ()
    try:
        entries = list(islice(game.iterdir(), 257))
    except OSError:
        return ()
    if len(entries) > 256:
        return ()
    extra = sorted(path.name for path in entries
                   if path.suffix.casefold() == ".rpa" and path.name.casefold() not in ARCHIVE_NAMES)
    return (*ARCHIVE_NAMES, *extra) if len(extra) <= 12 else ()


def archive_declarations(game, extended=False, compare_source=False, *, wide_index=False, names=ARCHIVE_NAMES):
    found = None
    for name in names:
        path = game / name
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            return None
        try:
            values = archived_options(path, extended, compare_source, wide_index=wide_index)
        except (OSError, ValueError, TypeError, IndexError, AttributeError, KeyError, zlib.error, RecursionError):
            return None
        if values:
            if found is not None and found != values:
                return None
            found = values
    return found


def supporting_namespace(values, title):
    spaces = values["save_directory"]
    if len(spaces) != 1 or not isinstance(spaces[0], str) or any(c in spaces[0] for c in "/\\:\0\r\n"):
        return False
    return compact(re.sub(r"-[0-9]{10}$", "", spaces[0])) == compact(title)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("cohort", "ledger", "vndb-dump", "desktop-cli", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--steam-review", type=Path)
    parser.add_argument("--include-archives", action="store_true")
    parser.add_argument("--compare-archived-source", action="store_true")
    parser.add_argument("--wide-index-batch", type=Path, help="Frozen positions eligible for the larger index reader")
    parser.add_argument("--alternate-archive-batch", type=Path, help="Frozen positions to review across other RPA filenames")
    args = parser.parse_args()
    queue, scope = (args.cohort / f"{part}.private.json" for part in ("queue", "scope"))
    frozen = json.loads(queue.read_bytes())
    configured = json.loads(scope.read_bytes())
    roots = [lexical(path) for path in configured["roots"]]
    excluded = [lexical(path) for path in configured["exclusions"]]
    ledger = json.loads(args.ledger.read_bytes())
    owners = {row["confirmed"]["VNDB"] for row in ledger if "VNDB" in row["confirmed"]}
    names = {group["titleKey"]: group["position"] for group in frozen}
    _, catalog_titles, _ = catalog(args.vndb_dump)
    titles = index(catalog_titles, exact)
    wide = set()
    if args.wide_index_batch:
        for row in json.loads(args.wide_index_batch.read_bytes()):
            position = row["position"]
            if type(position) is not int or not 0 <= position < len(frozen) or position in wide:
                raise ValueError("Invalid or duplicate bounded batch position")
            wide.add(position)
    alternate = set()
    if args.alternate_archive_batch:
        for row in json.loads(args.alternate_archive_batch.read_bytes()):
            position = row["position"]
            if type(position) is not int or not 0 <= position < len(frozen) or position in alternate:
                raise ValueError("Invalid or duplicate alternate archive position")
            alternate.add(position)
    statuses = Counter()
    results = []
    with TemporaryDirectory(prefix="omnilist-compiled-options-") as temp:
        binary = args.desktop_cli.resolve(strict=True)
        for group, prior in zip(frozen, ledger, strict=True):
            position = group["position"]
            if position != prior["position"] or len(group["installs"]) != prior["installs"]:
                raise ValueError("Ledger does not match frozen cohort")
            if len(group["installs"]) != 1:
                continue
            [install] = group["installs"]
            if install["titleSource"] != "launcher stem" or install["engine"] != "Ren'Py":
                continue
            folder = Path(install["path"])
            key = lexical(folder)
            if (not folder.is_absolute() or ".." in folder.parts or not ordinary(folder)
                or not any(key != root and under(key, root) for root in roots)
                or any(under(key, path) for path in excluded)):
                continue
            path = folder / "game/options.rpyc"
            if path.with_suffix(".rpy").exists():
                continue
            source = "loose"
            if path.is_file():
                statuses["compiledOnlyInspected"] += 1
                values = read_options(path)
            elif args.include_archives and any((path.parent / name).exists() for name in ARCHIVE_NAMES):
                source = "RPA"
                statuses["archivePackagesInspected"] += 1
                files = fallback_archive_names(path.parent) if position in alternate else ARCHIVE_NAMES
                values = archive_declarations(path.parent, compare_source=args.compare_archived_source,
                                              wide_index=position in wide, names=files)
                if position in alternate:
                    statuses["alternateArchivePackagesInspected"] += 1
                    statuses["alternateArchiveDeclarationsDecoded"] += values is not None
                if position in wide:
                    statuses["wideIndexPackagesInspected"] += 1
                    statuses["wideIndexDeclarationsDecoded"] += values is not None
                statuses["archiveDeclarationsDecoded"] += values is not None
            else:
                continue
            if not values:
                continue
            declaration = values["name"]
            if (len(declaration) != 1 or not declaration[0] or len(declaration[0]) > 256
                or not declaration[0].isprintable() or not (title := exact(declaration[0]))):
                continue
            statuses["literalTitlesRecovered"] += 1
            if source == "RPA":
                statuses["archiveLiteralTitlesRecovered"] += 1
            statuses["titlesDifferFromLauncher"] += title != group["titleKey"]
            hits = titles.get(title, {})
            if not hits:
                continue
            observed = cli(binary, Path(temp), "detect", path=str(folder))
            status = "needs_review"
            if (len(hits) == 1 and len(compact(title)) >= 8 and supporting_namespace(values, title)
                and names.get(title, position) == position and not prior["editionReviewIds"]
                and (title == group["titleKey"] or not EDITION.search(group["titleKey"]))
                and observed and observed["engine"] == "Ren'Py" and observed["titleSource"] == "launcher stem"
                and exact(observed["title"]) == group["titleKey"]
                and Path(observed["launcher"] or "").suffix.casefold() == ".exe"):
                [work] = hits
                if (not prior["confirmed"] and work not in owners
                    and set(prior["candidates"]["VNDB"]) <= {work}
                    and any(kind == "official_title" for kind, _ in hits[work])):
                    status = "check_release_engine"
            results.append({"position": position, "installs": 1, "declaredTitle": title, "status": status, "source": source,
                            "vndbCandidates": sorted(hits), "priorCandidate": any(prior["candidates"].values())})
    selected = Counter(row["vndbCandidates"][0] for row in results if row["status"] == "check_release_engine")
    engines = windows_engines(args.vndb_dump, selected.keys())
    for row in results:
        if row["status"] == "check_release_engine":
            [work] = row["vndbCandidates"]
            row["status"] = "corroborated" if selected[work] == 1 and engines[work] == {"renpy"} else "needs_review"
    confirmed = [row for row in results if row["status"] == "corroborated"]
    new_vndb = {row["position"] for row in confirmed}
    compared = {row["position"] for row in results}
    prior_candidates = {row["position"] for row in ledger if any(row["candidates"].values())}
    prior_confirmed = {row["position"] for row in ledger if row["confirmed"]}
    prior_vndb = {row["position"] for row in ledger if "VNDB" in row["confirmed"]}

    def totals(positions):
        return {"titleGroups": len(positions), "installs": sum(ledger[pos]["installs"] for pos in positions)}

    sources = {"queue": queue, "scope": scope, "ledger": args.ledger, "desktop": binary, "vndb": args.vndb_dump}
    if args.wide_index_batch:
        sources["wideIndexBatch"] = args.wide_index_batch
    if args.alternate_archive_batch:
        sources["alternateArchiveBatch"] = args.alternate_archive_batch
    report = {
        "frozenTitles": len(frozen), "frozenInstalls": sum(row["installs"] for row in ledger),
        **statuses, "titleGroupsWithCatalogCandidates": len(results),
        "titleGroupsWithNewCandidates": sum(not row["priorCandidate"] for row in results),
        "newVndbWorkIdentities": len(confirmed),
        "newVndbWorkIdentitiesFromArchives": sum(row["source"] == "RPA" for row in confirmed),
        "previouslyNoCandidateNowCorroborated": sum(not row["priorCandidate"] for row in confirmed),
        "candidateF95OrVndb": totals(prior_candidates | compared),
        "vndb": totals(prior_vndb | new_vndb),
        "anyProvider": totals(prior_confirmed | new_vndb),
    }
    if args.steam_review:
        steam = json.loads(args.steam_review.read_bytes())
        if any(not 0 <= row["position"] < len(ledger) or row["installs"] != ledger[row["position"]]["installs"] for row in steam):
            raise ValueError("Steam review does not match the frozen cohort")
        sources["steamReview"] = args.steam_review
        report["candidateIncludingSteam"] = totals(prior_candidates | compared | {row["position"] for row in steam})
    report["sha256"] = {key: digest(path) for key, path in sources.items()}
    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "summary.json", report)
    write_json(args.output / "review.private.json", results)
    print(json.dumps({k: v for k, v in report.items() if k != "sha256"}, indent=2))


if __name__ == "__main__":
    main()
