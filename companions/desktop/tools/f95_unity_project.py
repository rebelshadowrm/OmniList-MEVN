"""One conservative Unity packaging exception. No login or game-file access."""
import json
import re

from catalog_coverage import compact
from f95_catalogue import DAY, key
from f95_local import PAGE_SIZE


# Delimit a complete work name with an explicit version, never a bare digit.
# A public release version can differ. This check cannot verify a release.
_FOLDER = re.compile(r"([A-Za-z]{6,40}(?:[ _-][A-Za-z]{3,32}){2,5})[ _-][vV](\d{1,3}(?:\.\d{1,4}){1,3})")
_RESERVED = set(("chapter episode part season book volume vol week act remake remaster remastered redux "
                 "deluxe extended expanded edition definitive collector premium prologue epilogue demo "
                 "prequel sequel standalone patch beta preview alpha one two three four five six "
                 "seven eight nine ten").split())


def _credit(value):
    if not re.fullmatch(r"[A-Za-z]+(?: [A-Za-z]+)*", value or ""):
        return None
    name = value.replace(" ", "").lower()
    if len(name) >= 10 and name not in ("defaultcompany", "unitytechnologies", "unknowncompany", "mycompanyname"):
        return name


def _whole_search(catalogue, project):
    # A normal replay may reuse a newer listing. Here every row has to be
    # from this particular response, including the competing titles.
    now = int(catalogue.clock())
    rows = catalogue.db.execute(
        "SELECT ids,seen FROM receipt WHERE lookup=? AND pages=1 AND seen BETWEEN ? AND ?",
        (key("search", project), now - 7 * DAY, now + 60)).fetchall()
    if len(rows) != 1:
        return
    raw, stamp = rows[0]
    ids = json.loads(raw)
    if (not isinstance(ids, list) or not 2 <= len(ids) < PAGE_SIZE
            or any(not isinstance(i, str) or not re.fullmatch("[1-9][0-9]{0,15}", i) for i in ids)
            or len(set(ids)) != len(ids)):
        return
    items = []
    for thread in ids:
        matches = catalogue.db.execute(
            "SELECT title,metadata,seen FROM listing WHERE thread=? LIMIT 2", (thread,)).fetchall()
        if len(matches) != 1 or matches[0][2] != stamp:
            return
        title, data, _ = matches[0]
        item = json.loads(data)
        if (not isinstance(item, dict) or not isinstance(item.get("prefixes", []), list)
                or any(not isinstance(v, str) for v in item.get("prefixes", []))
                or not isinstance(item.get("engine", ""), str) or not isinstance(item.get("version", ""), str)
                or item.get("id") != thread or item.get("title") != title or not title.strip()
                or not item.get("creator", "").strip() or item.get("aliases")):
            return
        items.append(item)
    return items


def unity_project(catalogue, prepared):
    """Return a package suggestion only. Native code separately rechecks every field."""
    install, _, authoritative, terms = prepared
    file = install["fileIdentity"]
    project = file.get("title") or ""
    if (not authoritative or file.get("source") != "Unity app.info" or file.get("hints") != []
            or file.get("conflictingTitles") != [] or terms != [project]
            or not re.fullmatch("[A-Za-z]{6,40}", project)
            or (install.get("launcherStem") or "").lower() != project.lower()):
        return
    folder = _FOLDER.fullmatch(install["folder"])
    credit = _credit(file.get("creator"))
    if (not folder or not credit or any(_credit(item["name"]) != credit for item in install["creators"])
            or (install.get("version") and install["version"] not in (folder[2], "v" + folder[2], "V" + folder[2]))):
        return
    words = re.split("[ _-]", folder[1].lower())
    if (words[0] != project.lower() or len("".join(words)) < 15
            or any(w in _RESERVED or re.fullmatch("[ivxlcdm]+", w) for w in words)):
        return
    name = " ".join(words)
    full = "".join(words)
    try:
        items = _whole_search(catalogue, project)
    except (ValueError, TypeError, AttributeError):
        return
    if not items:
        return
    selected = None
    for item in items:
        if item["title"].lower() != name:
            other = compact(item["title"])
            if (not other or full in other or full.startswith(other)
                    or compact(item["creator"]) == credit):
                return
            continue
        engines = [p for p in item.get("prefixes", []) if p in {"7", "3", "116", "2"}]
        if (selected or _credit(item["creator"]) != credit or engines != ["3"]
                or item.get("engine", "Unity").lower() != "unity"
                or not re.fullmatch(r"[vV]?\d{1,3}(?:\.\d{1,4}){1,3}", item.get("version", ""))):
            return
        selected = item
    if selected and not catalogue.db.execute(
            "SELECT 1 FROM listing WHERE thread<>? AND (label=? OR label LIKE ?) LIMIT 1",
            (selected["id"], project.lower(), full + "%")).fetchone():
        return selected, items
