"""Exercise automatic discovery without opening a real browser or session."""
import os
import threading
import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import f95_desktop_worker as worker
from f95_local import SearchFailure
from test_f95_desktop_worker import row


class AutomaticDiscoveryTest(unittest.TestCase):
    def test_auto_never_opens_a_browser_when_the_account_has_no_session(self):
        with TemporaryDirectory() as tmp, patch.dict(os.environ, LOCALAPPDATA=tmp), patch.object(worker, "session") as browser:
            path = Path(tmp) / ("b" * 64) / "f95-catalogue.sqlite3"
            (Path(tmp) / "OmniListDesktopF95" / "accounts" / ("a" * 64) / "edge" / "Default").mkdir(parents=True)
            with self.assertRaises(SearchFailure) as failure:
                with worker.connected("vivaldi", threading.Event(), path, True):
                    self.fail("unexpected sign in")
            self.assertEqual(failure.exception.kind, "login_required")
            browser.assert_not_called()

    def test_dedicated_profile_adoption_stays_with_its_first_owner(self):
        with TemporaryDirectory() as tmp, patch.dict(os.environ, LOCALAPPDATA=tmp), patch.object(worker, "has_previous_search", return_value=True):
            def catalog(letter):
                path = Path(tmp) / "records" / (letter * 64) / "f95-catalogue.sqlite3"
                path.parent.mkdir(parents=True)
                path.touch()
                return path
            legacy = Path(tmp) / "OmniListDesktopF95" / "edge"
            (legacy / "Default").mkdir(parents=True)
            first = catalog("a")
            self.assertEqual(worker.account_profile("edge", first, True), legacy)
            second = catalog("b")
            with self.assertRaises(SearchFailure):
                worker.account_profile("edge", second, True)
            self.assertNotEqual(worker.account_profile("edge", second, False), legacy)
            with patch.object(worker, "session", return_value=nullcontext("test")) as browser, \
                    patch.object(worker, "signin") as signin, patch.object(worker, "output"):
                with worker.connected("vivaldi", threading.Event(), first, True):
                    pass
                browser.assert_called_once_with(browser="edge", profile=legacy, headless=True)
                self.assertFalse(signin.call_args.kwargs["interactive"])

    def test_automatic_discovery_bounds_the_queue_and_uses_local_evidence_first(self):
        installs = [{**row("Harbor Lights"), "installation": str(i)} for i in range(29)]
        catalog = Mock()
        with patch.object(worker, "local_lookup", return_value=None) as local, \
                patch.object(worker, "connected", return_value=nullcontext("test")) as connection, \
                patch.object(worker, "reconcile", return_value=None), patch.object(worker, "output"), \
                patch.object(worker, "lookup", return_value=({}, None)) as lookup_remote:
            self.assertTrue(worker.run("edge", installs, [], threading.Event(), catalog, automatic=True))
            self.assertEqual(lookup_remote.call_count, 25)
            self.assertTrue(connection.call_args.args[-1])
            lookup_remote.reset_mock()
            self.assertTrue(worker.run("edge", installs, [], threading.Event(), catalog, automatic=True, interactive=True))
            self.assertFalse(connection.call_args.args[-1])
            self.assertEqual(lookup_remote.call_count, 25)
            connection.reset_mock()
            local.side_effect = [{"thread":{"id":"123"}}] + [None] * (len(installs)-1)
            self.assertTrue(worker.run("edge", installs, [], threading.Event(), catalog, automatic=True))
            connection.assert_not_called()
