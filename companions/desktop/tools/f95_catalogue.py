"""Private per-profile search index. Only selected public provider fields reach disk."""
from pathlib import Path
import hashlib
import json
import re
import sqlite3
import time

from catalog_coverage import compact
from f95_local import PAGE_SIZE, ROUTE, cover_url
from f95_replay import evidenced_editions, work_label
from f95_suggestions import Suggestions

DAY = 86400


def key(field, term):
    return hashlib.sha256(f"{ROUTE}:games:likes:{PAGE_SIZE}:{field}:{term.casefold()}".encode()).digest()


def metadata(raw):
    thread = raw["id"]
    if not re.fullmatch(r"[1-9][0-9]{0,15}", thread):
        raise ValueError("Invalid catalogue thread")
    item = {"id": thread}
    for name in ("title", "creator", "version", "engine", "status", "updated"):
        value = raw.get(name)
        if isinstance(value, str) and value.strip() and len(value) <= 380:
            item[name] = value.strip()
    if "title" not in item:
        raise ValueError("Invalid catalogue title")
    item.setdefault("creator", "")
    item.setdefault("version", "")
    for name in ("tags", "aliases", "prefixes"):
        if isinstance(raw.get(name), list):
            item[name] = [s.strip() for s in raw[name][:64]
                          if isinstance(s, str) and s.strip() and len(s) <= 180]
    if url := cover_url(raw.get("cover")):
        item["cover"] = url
    return item


class Catalogue:
    def __init__(self, path, clock=time.time):
        self.clock = clock
        self._suggestions = None
        self.db = sqlite3.connect(path, timeout=10)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS listing(
                thread TEXT NOT NULL, title TEXT NOT NULL, label TEXT NOT NULL,
                metadata TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(thread,title));
            CREATE INDEX IF NOT EXISTS listing_label ON listing(label,seen);
            CREATE TABLE IF NOT EXISTS receipt(
                lookup BLOB PRIMARY KEY, ids TEXT NOT NULL, pages INTEGER NOT NULL, seen INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS edition(
                thread TEXT PRIMARY KEY, parts TEXT NOT NULL, seen INTEGER NOT NULL);
        """)
        with self.db:
            for table, days in (("receipt", 7), ("listing", 90), ("edition", 90)):
                self.db.execute(f"DELETE FROM {table} WHERE seen < ?", (clock() - days * DAY,))

    @classmethod
    def read_only(cls, filename):
        # A preview must not create a database, migrate a legacy cache,
        # prune old receipts or extend their lifetimes.
        path = Path(str(filename).removeprefix("\\\\?\\"))
        if (not path.is_absolute() or path.name != "f95-catalogue.sqlite3"
                or path.drive.startswith("\\") or ".." in path.parts):
            raise ValueError("Choose a local Desktop catalogue")
        instance = cls.__new__(cls)
        instance.clock = time.time
        instance._suggestions = None
        instance.db = sqlite3.connect(path.as_uri()+"?mode=ro", uri=True, timeout=0.2)
        try:
            instance.db.execute("PRAGMA query_only=ON")
            instance.db.execute("PRAGMA trusted_schema=OFF")
        except Exception:
            instance.db.close()
            raise
        return instance

    def close(self):
        self.db.close()

    def record(self, field, term, items, pages, *, limited=False):
        # A capped result is useful for suggestions but cannot prove uniqueness.
        # Keep its candidates, but never issue a completed-search receipt.
        now = int(self.clock())
        lookup = key(field, term)
        # Validate and serialize before reserving the shared SQLite writer.
        # Readers can keep using the last complete receipt until commit.
        shelf, ids, prepared = [], [], []
        for raw in items:
            item = metadata(raw)
            prepared.append(item)
            ids.append(item["id"])
            serialized = json.dumps(item)
            for title in dict.fromkeys([item["title"], *item.get("aliases", [])]):
                shelf.append((item["id"], title, compact(work_label(title)), serialized, now))
        receipt = json.dumps(ids)
        with self.db:
            self.db.execute("DELETE FROM receipt WHERE lookup=?", (lookup,))
            self.db.executemany("INSERT OR REPLACE INTO listing VALUES (?,?,?,?,?)", shelf)
            if not limited:
                self.db.execute("INSERT INTO receipt VALUES (?,?,?,?)", (lookup, receipt, pages, now))
        if self._suggestions is not None:
            for item in prepared:
                self._suggestions.add(item)

    def similar(self, labels):
        # Public metadata only, limited to this profile's retained cache.
        if self._suggestions is None:
            self._suggestions = Suggestions()
            for raw, in self.db.execute("SELECT metadata FROM listing WHERE seen>=? ORDER BY seen DESC,thread LIMIT 20000",
                                        (self.clock() - 90 * DAY,)):
                try:
                    item = metadata(json.loads(raw))
                except (ValueError, TypeError, KeyError):
                    continue
                self._suggestions.add(item)
        return self._suggestions.matches(labels)

    def has_searches(self):
        return self.db.execute("SELECT 1 FROM receipt LIMIT 1").fetchone() is not None

    def completed(self, field, term):
        row = self.db.execute("SELECT ids,pages,seen FROM receipt WHERE lookup=?",
                              (key(field, term),)).fetchone()
        if row and row[2] >= self.clock() - (DAY if row[0] == "[]" else 7 * DAY):
            return json.loads(row[0]), row[1]
        return None

    def replay(self, field, term):
        """Resume after a cooldown without repeating earlier, complete queries."""
        row = self.db.execute("SELECT ids,seen FROM receipt WHERE lookup=? AND seen>=?",
                              (key(field, term), self.clock() - DAY)).fetchone()
        if not row:
            return None
        # Reuse the exact result set. A capped query has no receipt. A listing
        # refreshed under another query cannot fill a hole in this receipt.
        hits = []
        for thread in json.loads(row[0]):
            match = self.db.execute("SELECT metadata FROM listing WHERE thread=? AND seen=? LIMIT 1",
                                    (thread, row[1])).fetchone()
            if not match:
                return None
            entry = metadata(json.loads(match[0]))
            if entry["id"] != thread:
                return None
            hits.append(entry)
        return hits

    def candidates(self, labels):
        result = []
        for label in sorted({compact(work_label(title)) for title, _ in labels} - {""}):
            for title, data in self.db.execute(
                    "SELECT title,metadata FROM listing WHERE label=? AND seen>=? ORDER BY seen DESC,thread,title",
                    (label, self.clock() - 90 * DAY)):
                result.append({**json.loads(data), "title": title})
        return result

    def remember_thread(self, thread, page):
        if (page.get("id") != thread or page.get("status") != 200 or not page.get("firstPostRead")
                or not re.fullmatch(r"[1-9][0-9]{0,15}", thread)):
            return False
        # Retain only release qualifiers, never first-post text or HTML.
        parts = sorted(evidenced_editions(thread, {thread: page}))
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO edition VALUES (?,?,?)",
                            (thread, json.dumps(parts), int(self.clock())))
        return True

    def editions(self, items):
        pages = {}
        for thread in {item["id"] for item in items}:
            row = self.db.execute("SELECT parts FROM edition WHERE thread=? AND seen>=?",
                                  (thread, self.clock() - 90 * DAY)).fetchone()
            if row:
                pages[thread] = {"id": thread, "status": 200, "firstPostRead": True,
                                 "releaseParts": json.loads(row[0])}
        return pages

    def cover(self, thread):
        for data, in self.db.execute("SELECT metadata FROM listing WHERE thread=? AND seen>=? ORDER BY seen DESC",
                                     (thread, self.clock() - 7 * DAY)):
            if url := cover_url(json.loads(data).get("cover")):
                return url
        return None

    def size(self):
        return self.db.execute("SELECT count(DISTINCT thread) FROM listing").fetchone()[0]
