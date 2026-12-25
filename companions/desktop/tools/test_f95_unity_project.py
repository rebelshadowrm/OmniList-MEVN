import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from f95_desktop_worker import cached_audit
from test_f95_desktop_worker import row, candidate, Search
from f95_desktop_worker import lookup, local_lookup, prepare
from f95_catalogue import Catalogue
import threading


def unity_fixture():
    game=row("Lantern")
    game.update({"titleSource":"Unity app.info","version":None,"launcherStem":"Lantern",
             "path":"C:/Library/Lantern_Harbor_Stories_v1.10"})
    game["fileIdentity"].update(creator="GardenShoreGames",source="Unity app.info")
    results = [dict(candidate(str(5100+i),"Lantern Harbor Stories" if i==1 else "Lantern Neighbor %d"%i,
                        "Garden Shore Games" if i==1 else "Other Studio"),prefixes=["3"] if i==1 else ["7"],
                        tags=["Adventure"],version="v1.6") for i in range(8)]
    return game,results

class UnityProjectTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "f95-catalogue.sqlite3"
        self.catalogue = Catalogue(self.path)
        self.addCleanup(self.catalogue.close)
        self.game, self.items = unity_fixture()
        self.prepared = prepare(self.game, read_package=False)

    def test_live_and_read_only_keep_the_search_and_every_competing_result(self):
        search = Search({("search", "lantern", 1): self.items})
        found, error = lookup(search, self.prepared, {}, threading.Event(), catalogue=self.catalogue)
        self.assertIsNone(error)
        self.assertEqual(found["thread"]["id"], "5101")
        self.assertEqual(found["thread"]["tags"], ["Adventure"])
        self.assertEqual(found["reason"], "filename_match")
        self.assertEqual(found["queries"], [dict(term="Lantern", field="search", pages=1, results=8, limited=False)])
        self.assertEqual([i["id"] for i in found["candidates"]], [i["id"] for i in self.items])
        before = self.path.read_bytes()
        seen = []
        queued = dict(self.game, cacheReplay=True, lookupStamp="b"*64,
                      replyReceipt="00000000-1111-4222-8333-000000000000")
        never = AssertionError("An offline review must not open a package, browser or image")
        with (patch("f95_desktop_worker.output", lambda **msg: seen.append(msg)),
              patch("f95_desktop_worker.file_signals", side_effect=never),
              patch("f95_desktop_worker.connected", side_effect=never),
              patch.object(Catalogue, "cover", side_effect=never)):
            cached_audit([queued], self.path)
        self.assertEqual([msg["event"] for msg in seen], ["row", "finished"])
        decision = seen[0]["decision"]
        self.assertEqual(decision["candidates"], found["candidates"])
        self.assertEqual(decision["thread"], found["thread"])
        self.assertEqual(decision["queries"], [dict(term="Lantern", field="catalogue", pages=0,
                                                   results=8, limited=False)])
        self.assertNotIn("C:/", json.dumps(seen))
        self.assertEqual(before, self.path.read_bytes())

    def test_project_word_and_filename_are_never_sufficient(self):
        self.catalogue.record("search", "Lantern", self.items, 1)
        for change in [{"launcherStem": "Lantern-32"}, {"version": "1.11"},
                       *({"path": "C:/Library/" + s} for s in [
                           "Lantern_Harbor_Stories", "Lantern_Harbor_Stories_2_v1.10",
                           "Lantern_Harbor_Stories_v1.10_Deluxe", "Lantern_Harbor_v1.10",
                           "Lantern_Harbor_Stories_Chapter_Two_v1.10", "Lantern_Harbor_Stories_1.10"])]:
            self.assertIsNone(local_lookup(self.catalogue, prepare(dict(self.game, **change), read_package=False)),
                              change)
        for change in [{"creator": "Unknown Studio"}, {"creator": "GardenShore Games Ltd"},
                       {"creator": "Garden-Shore-Games"}, {"source":"Unity manifest"}, {"hints":["Lantern"]}]:
            altered = dict(self.game, fileIdentity={**self.game["fileIdentity"], **change})
            self.assertIsNone(local_lookup(self.catalogue, prepare(altered, read_package=False)), change)

    def test_partial_ambiguous_and_replaced_searches_stay_unselected(self):
        for i, field in [(0, {"creator":"Garden Shore Games"}), (0, {"title":"Lantern Harbor Stories"}),
                         (0, {"title":"Lantern Harbor Stories Deluxe"}), (0, {"title":"Lantern Harbor"}),
                         (1, {"creator":"Other Studio"}), (1, {"prefixes":["7","3"]}),
                         (1, {"engine":"Godot"}), (1, {"aliases":["Conflicting Name"]}),
                         (1, {"version":"Ch. 1 v1.6"}), (1, {"title":"Lantern Harbor Stories Season II"}),
                         (0, {"id":"5101"})]:
            with self.subTest(change=field):
                other = self.items.copy()
                other[i] = {**other[i], **field}
                self.catalogue.db.execute("DELETE FROM listing")
                self.catalogue.record("search", "Lantern", other, 1)
                self.assertIsNone(local_lookup(self.catalogue, self.prepared))
        self.catalogue.db.execute("DELETE FROM listing")
        self.catalogue.record("search", "Lantern", self.items, 1)
        for sql in [
            "UPDATE receipt SET pages=2", "UPDATE receipt SET seen=seen-605000",
            "UPDATE receipt SET ids='[\"5101\"]'", "DELETE FROM listing WHERE thread='5107'",
            "UPDATE listing SET seen=seen+1 WHERE thread='5107'",
            "UPDATE listing SET metadata=json_set(metadata,'$.id','9999') WHERE thread='5107'",
            "INSERT INTO listing SELECT '9999',title,label,metadata,seen FROM listing WHERE thread='5101'",
        ]:
            with self.subTest(sql=sql):
                self.catalogue.db.execute(sql)
                self.assertIsNone(local_lookup(self.catalogue, self.prepared))
                self.catalogue.db.rollback()
        self.catalogue.record("search", "Lantern", self.items, 1, limited=True)
        self.assertIsNone(local_lookup(self.catalogue, self.prepared))
