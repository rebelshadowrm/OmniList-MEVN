"""Disposable Desktop stream, temporary SQLite profiles and a synthetic Website."""
from argparse import ArgumentParser
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from desktop_account_faults import Desktop, OWNER, OTHER, service, scratch


class Enrollment:
    entity, tracking = "5" * 24, "6" * 24
    ref = dict(provider="F95", domain="GAME", externalId="99102")

    def __init__(self, normal):
        self.normal = normal
        self.mode = ""
        self.saved = False
        self.keys = []

    def post(self, op, body, key):
        if op == "resolve":
            item, = body["items"]
            assert item["provider"] == "F95" and item["providerId"] == "99102"
            return dict(items=[dict(key=item["key"], state="exact", omniListId=self.entity)])
        assert key and len(key) == 64
        self.keys.append(key)
        assert body == dict(existing="skip", savedWorkRevision=1, rows=[
            dict(media=dict(id=self.entity), baseRevision=0, patch=dict(visibility="private"))])
        self.saved = self.mode in ("private", "already-public")
        visibility = "public" if self.mode == "already-public" else "private"
        ref = dict(self.ref, verification="unverified") if self.mode == "unverified" else self.ref
        saved = dict(mediaId=self.entity, trackingId=self.tracking, trackingRevision=2,
                     providerRefs=[ref], workState="identified", tracking=dict(visibility=visibility))
        return dict(results=[dict(row=0, state="skipped" if visibility == "public" else "saved",
                    outcome=dict(state="tentative" if self.mode == "tentative" else "linked", saved=saved))])

    def detail(self, entity):
        assert entity == self.entity
        return dict(id=entity, mediaType="GAME", workState="identified", sources=[
            dict(source="F95", externalId="99102" if self.mode != "wrong-page" else "99202",
                 metadata={"title":"Fixture"}, lastSuccessAt="2026-12-21T10:00:00.000Z")])

    def sync(self, query):
        page = self.normal(query)
        if not self.saved:
            return page
        if int(query["after"][0]) < 2:
            state = dict(status="planning", lastPlayedVersion=None, installedVersion=None,
                         progress=0, rating=7 if self.mode == "already-public" else None)
            if "savedWorkRevision" in query:
                value = dict(mediaId=self.entity, trackingId=self.tracking, trackingRevision=2,
                             tracking=state, workState="identified")
            else:
                value = dict(state, media=dict(id=self.entity, title="Fixture", kind="GAME",
                                               externalRefs=[self.ref]))
            page["changes"].append(dict(id=self.tracking, type="tracking", value=value, revision=2))
        page["cursor"] = 2
        return page


def enrollment(exe, mode):
    with service() as api, scratch() as folder, Desktop(exe, folder, api) as desktop:
        api.inventory = []
        api.enrollment = Enrollment(api.sync)
        api.sync = api.enrollment.sync
        desktop.login()
        desktop.call("desktop_sync")
        database = seed(folder)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("INSERT INTO desktop_root_sync SELECT path,0 FROM root")
        # No upload of game entries from an ordinary refresh, even for a
        # previously selected folder.
        desktop.call("desktop_sync")
        assert not api.enrollment.keys
        for failure in ("tentative","unverified","wrong-page","missing-account-readback"):
            api.enrollment.mode = failure
            desktop.call("desktop_sync", enroll=True, reject=True)
            with closing(sqlite3.connect(database)) as db:
                assert db.execute("SELECT count(*) FROM desktop_enrollment").fetchone()[0] == 0
        api.enrollment.mode = mode
        result = desktop.call("desktop_sync", enroll=True)
        assert result["enrolled"] == 1
        assert desktop.call("desktop_sync", enroll=True)["enrolled"] == 0
        assert len(api.enrollment.keys) == 5 and len(set(api.enrollment.keys)) == 1
        row, = [r for r in desktop.call("library")["media"] if r["id"] == "new"]
        assert row["accountTracked"] and row["accountStatus"] == "planning"
        assert row["accountRating"] == (7 if mode == "already-public" else None)
        assert row["accountThreads"] == ["99102"]
        with closing(sqlite3.connect(database)) as db:
            assert db.execute("SELECT media,entity FROM desktop_enrollment").fetchall() == [
                ("new",api.enrollment.tracking)]


def seed(folder):
    database, = (folder / "desktop" / "profiles").glob("*/library.sqlite3")
    root = folder / "secret-games"
    root.mkdir()
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("INSERT INTO root VALUES(?)", (str(root),))
        db.execute("INSERT INTO scan_state(path,state) VALUES(?,'complete')", (str(root),))
        for suffix, thread in [("local","99101"), ("new","99102"), ("played","99103"),
                               ("save","99104"), ("unknown",None), ("ambiguous","99105")]:
            db.execute("INSERT INTO media VALUES(?,?)", (suffix, "Secret title " + suffix))
            if thread:
                db.execute("INSERT INTO provider_ref VALUES('GAME','F95',?,?)", (thread, suffix))
            if suffix == "save":
                saves = folder / "secret-saves"
                saves.mkdir()
                (saves / "1-1-LT1.save").write_bytes(b"secret save contents")
                db.execute("INSERT INTO historical_save VALUES(?,'secret',?,'{}')", (str(saves), suffix))
                continue
            if suffix == "played":
                db.execute("INSERT INTO progress_record VALUES(?,'completed','0.9',0,CURRENT_TIMESTAMP)", (suffix,))
                continue
            path = root / suffix
            path.mkdir()
            launcher = path / "secret.exe"
            launcher.write_bytes(b"not executable")
            version = "1.5" if suffix != "new" else "C:\\secret\\name-2.0.zip"
            db.execute("INSERT INTO installation VALUES(?,?,?,?,'Secret title',?,?,1)",
                       ("copy-" + suffix, suffix, str(path), str(root), version, str(launcher)))
        db.execute("INSERT INTO provider_ref VALUES('GAME','F95','99106','ambiguous')")
        db.execute("INSERT INTO personal(media_id,rating) VALUES('local',8.5)")
        db.execute("INSERT INTO published_release VALUES('local','F95','99101','2.5',0)")
        db.execute("INSERT INTO installation_source VALUES('copy-unknown','F95','99107')")
    return database


def run(exe):
    with service() as api, scratch() as folder:
        api.inventory = []
        api.revision = 27
        normal = api.sync

        def paged(query):
            after = int(query["after"][0])
            if api.owner == OWNER and after < api.revision - 1:
                # Short pages and apparently empty game pages still have a cursor.
                return dict(cursor=after + 1, hasMore=True, changes=[dict(
                    type="tracking", id=f"{after + 1:024x}", revision=after + 1,
                    value={"media": {"kind": "MANGA"}})])
            return normal(query)

        api.sync = paged
        with Desktop(exe, folder, api) as desktop:
            desktop.login()
            first = desktop.call("desktop_sync")
            assert first["inventory"]["count"] == 0 and not first["inventory"]["complete"]
            assert api.counters["sync"] == 54 and api.counters["game-interests"] == 2
            assert api.inventory[-1][1]["records"] == []  # Account tracking alone is not PC history.
            database = seed(folder)
            reply = desktop.call("desktop_sync")
            assert reply["enrolled"] == 0
            owner, body = api.inventory[-1]
            assert owner == OWNER and body["revision"] == 1 and not body["complete"]
            assert reply["inventory"]["capturedAt"] == body["capturedAt"]
            assert set(body) == {"revision","capturedAt","complete","records"}
            records = {r["externalId"]: r for r in body["records"]}
            assert set(records) == {"99101","99102","99103","99104","99105","99106"}, records
            assert records["99101"] == dict(externalId="99101", installed=True, saveOnly=False,
                                             played=False, version="1.5", ambiguous=False)
            assert records["99102"]["installed"] and "version" not in records["99102"]
            assert records["99103"] == dict(externalId="99103", installed=False, saveOnly=False,
                                             played=True, playedVersion="0.9", playedStatus="completed", ambiguous=False)
            assert records["99104"]["saveOnly"] and not records["99104"]["played"]
            assert records["99105"]["ambiguous"] and records["99106"]["ambiguous"]
            assert not any(word in json.dumps(body).lower() for word in
                           ["secret","name-2","copy-","rating","playedat","progress","password","path","title"])
            api.interest_error = True
            desktop.call("desktop_sync", reject=True)
            assert len(api.inventory) == 2  # No write after a wrong-owner page.
            api.interest_error = False
            api.owner_conflict = True
            desktop.call("desktop_sync", reject=True)
            assert len(api.inventory) == 2
            api.owner_conflict = False
            api.wrong_receipt_owner = True
            desktop.call("desktop_sync", reject=True)
            api.wrong_receipt_owner = False
        with Desktop(exe, folder, api) as desktop:
            desktop.call("device_restore")
            desktop.call("desktop_sync")
            assert api.inventory[-1][1]["records"] == body["records"]
            with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
                assert db.execute("SELECT media FROM desktop_account_media").fetchall() == [("local",)]
                assert db.execute("SELECT rating FROM personal WHERE media_id='local'").fetchone()[0] == 8.5
                assert db.execute("SELECT version FROM published_release WHERE media='local'").fetchone()[0] == "2.5"
                assert db.execute("SELECT COUNT(*) FROM desktop_enrollment").fetchone()[0] == 0
            desktop.call("device_disconnect")
            calls = len(api.inventory)
            desktop.call("desktop_sync", reject=True)
            assert len(api.inventory) == calls
            api.owner = OTHER
            desktop.login()
            desktop.call("desktop_sync")
            assert api.inventory[-1][0] == OTHER and api.inventory[-1][1]["records"] == []
            assert not desktop.call("library")["media"]
            assert not api.requests and not api.counters["imports"]
        return dict(accounts=2, ordinaryPages=27, revisedPages=27, interestPages=2,
                    installed=2, playedOnly=1, saveOnly=1, ambiguous=2,
                    disconnectedWrites=0, imports=0, restart=True)


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("executable", type=Path)
    executable = parser.parse_args().executable.resolve(strict=True)
    report = run(executable)
    for scenario in ("private", "already-public"):
        enrollment(executable, scenario)
    print(json.dumps(dict(report, privateEnrollment=True, retainedPublicEntry=True,
                          rejectedIncompleteEnrollmentCases=4, duplicateTracking=0)))
