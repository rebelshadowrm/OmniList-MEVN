"""Synthetic dedicated profiles only. No installed browser data or external requests."""
from contextlib import nullcontext
import json
import os
from pathlib import Path
from subprocess import run
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock

from f95_account import AccountGate, member_id, VISITOR
from f95_local import SearchFailure, signin
import f95_desktop_worker as worker


class BrowserError(Exception):
    pass


class MemberTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        folder = Path(work.name)
        env = patch.dict(os.environ, {"LOCALAPPDATA": str(folder)})
        env.start()
        self.addCleanup(env.stop)
        self.owner = "3" * 64
        self.path = folder / "profiles" / self.owner / "f95-catalogue.sqlite3"
        self.path.parent.mkdir(parents=True)
        self.legacy = folder / "OmniListDesktopF95" / "vivaldi"
        (self.legacy / "Default").mkdir(parents=True)
        self.marker = self.legacy / "omnilist-owner"
        self.stop = threading.Event()
        self.connector = Mock(error=BrowserError)
        self.connector.page.url = "https://f95zone.to/"
        self.connector.page.evaluate.return_value = "817261"
        self.events = []
        self.accept = True

    def gate(self, **policy):
        def member(**event):
            self.events.append(event)
            if not self.accept:
                self.stop.set()
            gate.ready.set()
        gate = AccountGate(policy, self.stop, member)
        return gate

    def enter(self, gate, automatic=False):
        active = patch.object(worker, "session", return_value=nullcontext(self.connector))
        with active as launch, patch.object(worker, "signin") as login, patch.object(worker, "output"):
            with worker.connected("vivaldi", self.stop, self.path, automatic, gate) as opened:
                self.assertEqual(launch.call_args.kwargs["profile"], self.legacy)
                self.assertEqual(launch.call_args.kwargs["headless"], automatic)
                self.assertEqual(login.call_args.kwargs["interactive"], not automatic)
                self.assertTrue(login.call_args.kwargs["require_account"])
                self.assertIs(opened, self.connector)

    def test_unlinked_never_uses_an_old_profile_automatically(self):
        with self.assertRaisesRegex(SearchFailure, "link_required"):
            self.gate()
        with patch.object(worker, "session") as launch:
            with self.assertRaisesRegex(SearchFailure, "login_required"):
                with worker.connected("vivaldi", self.stop, self.path, True, self.gate(memberId="817261")):
                    self.fail("must not open an unowned old profile")
            launch.assert_not_called()
        self.assertFalse(self.marker.exists())

    def test_explicit_bind_then_automatic_and_other_owner_denied(self):
        self.enter(self.gate(setup=True, previous=True))
        self.assertEqual(self.marker.read_text(), self.owner)
        self.assertEqual(self.events, [{"event":"member", "member":"817261"}])
        self.enter(self.gate(memberId="817261"), True)
        other = self.path.parent.parent / ("8" * 64) / self.path.name
        with self.assertRaisesRegex(SearchFailure, "previous_unavailable"):
            self.gate(setup=True, previous=True).previous_profile(other,"vivaldi")
        with self.assertRaisesRegex(SearchFailure, "login_required"):
            worker.account_profile("vivaldi", other, True, linked=True)

    def test_declined_and_wrong_member_never_mark_profile(self):
        with self.assertRaisesRegex(SearchFailure, "member_mismatch"):
            self.enter(self.gate(setup=True, previous=True, memberId="27271"))
        self.assertFalse(self.events)
        self.accept = False
        with self.assertRaisesRegex(SearchFailure, "cancelled"):
            self.enter(self.gate(setup=True, previous=True))
        self.assertFalse(self.marker.exists())

    def test_recheck_mid_search_and_revoke(self):
        gate = self.gate(memberId="817261")
        gate.check(self.connector, first=True)
        gate.check(self.connector)
        self.assertEqual(len(self.events), 1)
        self.connector.page.evaluate.return_value = "777"
        with self.assertRaisesRegex(SearchFailure, "member_mismatch"):
            gate.check(self.connector)
        self.connector.page.evaluate.return_value = "817261"
        self.accept = False
        gate.valid_until = 0
        with self.assertRaisesRegex(SearchFailure, "cancelled"):
            gate.check(self.connector)
        self.assertEqual(len(self.events), 2)
        with self.assertRaisesRegex(SearchFailure, "cancelled"):
            gate.check(self.connector)

    def test_failed_source_and_guest_cannot_open_queue(self):
        self.connector.page.url = "https://other.example.test/"
        with self.assertRaisesRegex(SearchFailure, "site_navigation_failed"):
            member_id(self.connector)
        self.connector.page.evaluate.assert_not_called()
        self.connector.page.url = "https://f95zone.to/"
        self.connector.page.evaluate.return_value = None
        with self.assertRaisesRegex(SearchFailure, "member_unavailable"):
            member_id(self.connector, load_account=True)
        self.connector.page.locator.return_value.count.return_value = 0
        with self.assertRaisesRegex(SearchFailure, "login_required"):
            signin(self.connector, 0, interactive=False, require_account=True)
        self.connector.search.assert_not_called()

    def test_member_detection_rejects_authors_guests_and_conflicting_ids(self):
        js = r"""
          const assert = require('node:assert/strict');
          global.location = {origin:'https://f95zone.to', pathname:'/threads/example.42/'};
          global.window = {XF:{config:{}}};
          let entry, account;
          global.document = {documentElement:{dataset:{}}, querySelector(q) {
            if (q.startsWith('a.p-navgroup')) return entry;
            if (q.startsWith('#account')) return account;
            return {dataset:{userId:'3999'}};
          }};
          const read = (""" + VISITOR + r""");
          assert.equal(read(), null);
          entry={dataset:{},querySelector(q){return q==='img'?{getAttribute:()=>'/data/avatars/s/11/11877.jpg?22'}:null}};
          assert.equal(read(),'11877');
          window.XF.config.userId = 2448;
          assert.equal(read(),null);
          entry={dataset:{userId:'2448'},querySelector:()=>null};
          assert.equal(read(),'2448');
          document.documentElement.dataset.loggedIn='false';
          assert.equal(read(),null);
          document.documentElement.dataset.loggedIn='true';
          location.origin='https://other.example.test';
          assert.equal(read(),null);
        """
        run(["node", "-e", js], check=True)


if __name__ == "__main__":
    unittest.main()
