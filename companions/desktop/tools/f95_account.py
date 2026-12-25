"""Match the signed-in F95 member to the active OmniList owner, without exporting a session."""
import os
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from f95_local import HOST, SearchFailure

# Only the forum's current-user navigation and own-account page identify the visitor.
# Never infer a member from a thread author, a search result or an arbitrary avatar.
VISITOR = (Path(__file__).with_name("f95_web") / "visitor.js").read_text(encoding="utf-8").strip()


def member_id(connector, *, load_account=False):
    page = connector.page
    try:
        for attempt in range(2 if load_account else 1):
            parsed = urlsplit(page.url)
            if parsed.scheme != "https" or parsed.netloc != "f95zone.to":
                raise SearchFailure("site_navigation_failed")
            if attempt:
                page.goto(HOST + "/account/", wait_until="domcontentloaded", timeout=30_000)
            result = page.evaluate(VISITOR)
            if isinstance(result, str) and re.fullmatch(r"[1-9][0-9]{0,15}", result):
                return result
    except connector.error:
        raise SearchFailure("member_unavailable") from None
    raise SearchFailure("member_unavailable")


class AccountGate:
    """Only a positive response from the running Desktop releases the search queue."""

    def __init__(self, policy, stop, output):
        self.expected = policy.get("memberId")
        self.setup = policy.get("setup") is True
        self.previous = self.setup and policy.get("previous") is True
        self.stop = stop
        self.output = output
        self.ready = threading.Event()
        self.valid_until = 0
        if not self.setup and not self.expected:
            raise SearchFailure("link_required")

    def watch(self, fd):
        try:
            while os.read(fd, 1) == b"1":
                self.ready.set()
        finally:
            self.stop.set()
            self.ready.set()

    def check(self, connector, *, first=False):
        if self.stop.is_set():
            raise SearchFailure("cancelled")
        current = member_id(connector, load_account=first)
        if self.expected and current != self.expected:
            raise SearchFailure("member_mismatch")
        if not first and time.monotonic() < self.valid_until:
            return
        self.ready.clear()
        self.output(event="member", member=current)
        if not self.ready.wait(timeout=300 if self.setup else 45):
            raise SearchFailure("connection_timeout")
        if self.stop.is_set():
            raise SearchFailure("cancelled")
        self.expected = current
        self.valid_until = time.monotonic() + 25

    def previous_profile(self, catalogue, browser):
        owner = Path(catalogue).parent.name
        old = Path(os.environ["LOCALAPPDATA"]) / "OmniListDesktopF95" / browser
        if (not re.fullmatch(r"[0-9a-f]{64}", owner) or not (old / "Default").is_dir()
                or (old / "omnilist-owner").exists()
                or (old.parent / "accounts" / owner / browser / "Default").is_dir()):
            raise SearchFailure("previous_unavailable")
        return old

    def bind_previous(self, catalogue, profile):
        # Deliberate first use only. The host verified the signed-in member
        # and the server accepted the current account revision before this.
        owner = Path(catalogue).parent.name
        marker = profile / "omnilist-owner"
        try:
            with marker.open("x", encoding="ascii") as stream:
                stream.write(owner)
        except FileExistsError:
            if marker.read_text(encoding="ascii").strip() != owner:
                raise SearchFailure("previous_unavailable") from None
