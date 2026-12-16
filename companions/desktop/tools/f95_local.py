"""Local F95 website sign-in and read-only Latest Updates discovery."""

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
import html
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import unicodedata
from urllib.parse import urlencode, urlsplit


HOST = "https://f95zone.to"
LOGIN = HOST + "/login/"
ROUTE = "/sam/latest_alpha/latest_data.php"
PAGE_SIZE = 15
CONTROL = "Being DIK"
STOP_WORDS = set("a is the an and are as at be but by for if in into it no not of on or such that their then there these they this to was will with".split())


@dataclass
class SearchFailure(Exception):
    kind: str
    http: int | None = None
    retry_after: float | None = None

    def receipt(self):
        return {"failure": self.kind, "http": self.http, "retryAfter": self.retry_after}


def search_term(title):
    title = title.strip()
    if not title or len(title) > 160 or re.search(r"[/\\@<>\x00-\x1f]|https?:|\b[A-Za-z]:", title):
        return ""
    title = re.sub(r"[’']s\b", "", title)
    title = unicodedata.normalize("NFKD", title)
    ascii_title = "".join(c for c in title if not unicodedata.combining(c))
    words = re.findall(r"[\w]+", ascii_title, re.UNICODE)
    words = [word for word in words if word.casefold() not in STOP_WORDS]
    term = " ".join(words[:12])
    return term if len(term) <= 80 else term[:81].rsplit(" ", 1)[0][:80]


def retry_delay(value):
    try:
        return max(0, float(value))
    except (TypeError, ValueError):
        try:
            return max(0, parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return None


def cover_url(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 2048 or any(ch.isspace() for ch in value):
        return None
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    if (url.scheme == "https" and url.netloc in {"preview.f95zone.to", "attachments.f95zone.to"}
            and url.path.startswith("/") and url.path != "/" and not url.query and not url.fragment):
        return value
    return None


def parse_response(response):
    status, body = response["status"], response["body"]
    lower = body.lower()
    if status == 429 or 'data-template="f95rl_paused"' in lower:
        raise SearchFailure("rate_limited", status, retry_delay(response.get("retryAfter")))
    if "just a moment" in lower or "_cf_chl_opt" in lower or response.get("cfMitigated") == "challenge":
        raise SearchFailure("site_challenge", status)
    if (status == 401 or "you have to be logged in to see latest updates" in lower
            or urlsplit(response.get("url", "")).path.startswith("/login")
            or '<title>log in | f95zone' in lower):
        raise SearchFailure("login_required", status)
    if status != 200:
        raise SearchFailure("access_denied" if status == 403 else "provider_http_error", status)
    try:
        payload = json.loads(body)
        if payload.get("status") == "error":
            raise SearchFailure("provider_error", status)
        if payload.get("status") != "ok":
            raise ValueError("Unknown Latest Updates response status")
        data = payload["msg"]["data"]
        if not isinstance(data, list):
            raise ValueError("Invalid Latest Updates list")
        candidates = []
        for item in data:
            entity = str(item["thread_id"])
            raw_title, raw_creator = item["title"], item.get("creator")
            if not re.fullmatch(r"[1-9][0-9]{0,15}", entity) or not isinstance(raw_title, str) or not raw_title.strip():
                raise ValueError("Invalid Latest Updates candidate")
            if raw_creator is not None and not isinstance(raw_creator, str) and type(raw_creator) is not int:
                raise ValueError("Invalid Latest Updates creator")
            version = item.get("version")
            creator = html.unescape(raw_creator).strip() if isinstance(raw_creator, str) else ""
            candidate = {"id": entity, "title": html.unescape(raw_title).strip(),
                         "creator": creator,
                         "version": html.unescape(version).strip() if isinstance(version, str) else ""}
            if cover := cover_url(item.get("cover")):
                candidate["cover"] = cover
            candidates.append(candidate)
        return candidates
    except (AttributeError, KeyError, ValueError, TypeError):
        raise SearchFailure("parser_failure", status) from None


FETCH = """async path => {
    const response = await fetch(path, {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000)
    });
    return {status: response.status, url: response.url, body: await response.text(),
            retryAfter: response.headers.get('retry-after'),
            cfMitigated: response.headers.get('cf-mitigated')};
}"""

THREAD_EVIDENCE = """async ({id, versions}) => {
    const response = await fetch(`/threads/${id}/`, {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000)
    });
    const document = new DOMParser().parseFromString(await response.text(), 'text/html');
    const post = document.querySelector('article.message--post .message-body .bbWrapper');
    const heading = document.querySelector('h1.p-title-value');
    const canonical = document.querySelector('link[rel=canonical]')?.getAttribute('href') || response.url;
    const thread = new URL(canonical, response.url).pathname.match(/\\/threads\\/(?:[^/]+\\.)?([1-9]\\d*)(?:\\/|$)/);
    const clues = new Map();
    if (post) {
        for (const br of post.querySelectorAll('br')) br.replaceWith('\\n');
        const lines = post.textContent.slice(0, 100000).split(/\\n+/).map(x => x.trim()).filter(Boolean);
        const releaseVersions = versions.map(v => v.replaceAll('.', '\\\\.')).join('|');
        const terms = 'book\\\\s*(?:one|two|three|[123])|b[123]\\\\b|season\\\\s*(?:one|two|three|[123])|s[123]\\\\b|(?:first|second|third)\\\\s+season|remake|rework|remaster|reboot|legacy|original|chapter\\\\s*\\\\d{1,2}';
        const marker = new RegExp('\\\\b(?:' + terms + (releaseVersions ? '|v?(?:' + releaseVersions + ')' : '') + ')\\\\b', 'gi');
        for (const line of lines) {
            for (const match of line.matchAll(marker)) {
                const key = match[0].toLowerCase();
                if (!clues.has(key)) clues.set(key, []);
                if (clues.get(key).length >= 3 || clues.size > 32) continue;
                const snippet = line.slice(Math.max(0, match.index - 65), match.index + 120)
                    .replace(/https?:\\/\\/\\S+/g, '[link]');
                if (!clues.get(key).includes(snippet)) clues.get(key).push(snippet);
            }
        }
    }
    return {status: response.status, id: thread?.[1], title: heading?.textContent.trim(),
            firstPostRead: Boolean(post), clues: Object.fromEntries(clues),
            challenge: response.headers.get('cf-mitigated') === 'challenge',
            login: new URL(response.url).pathname.startsWith('/login') || /^Log in\\b/i.test(document.title),
            retryAfter: response.headers.get('retry-after')};
}"""


class Connector:
    def __init__(self, page, error, interval):
        self.page = page
        self.error = error
        self.interval = interval
        self.next_request = 0

    def search(self, term, *, field="search", page=1):
        if field not in ("search", "creator") or not term or not 1 <= page <= 10:
            raise ValueError("Invalid search arguments")
        time.sleep(max(0, self.next_request - time.monotonic()))
        params = {"cmd": "list", "cat": "games", "page": page, field: term,
                  "sort": "likes", "rows": PAGE_SIZE}
        return parse_response(self.fetch(params))

    def fetch(self, params):
        try:
            if urlsplit(self.page.url).netloc != "f95zone.to":
                raise SearchFailure("site_navigation_failed")
            response = self.page.evaluate(FETCH, f"{ROUTE}?{urlencode(params)}")
        except self.error:
            raise SearchFailure("request_interrupted") from None
        finally:
            self.next_request = time.monotonic() + self.interval
        return response

    def thread_evidence(self, entity, versions=()):
        if not re.fullmatch(r"[1-9][0-9]{0,15}", entity):
            raise ValueError("Invalid F95 thread ID")
        if any(not re.fullmatch(r"\d+(?:\.\d+){1,5}[a-z]?", value, re.I) for value in versions):
            raise ValueError("Invalid release version for thread readback")
        time.sleep(max(0, self.next_request - time.monotonic()))
        try:
            if urlsplit(self.page.url).netloc != "f95zone.to":
                raise SearchFailure("site_navigation_failed")
            result = self.page.evaluate(THREAD_EVIDENCE, {"id": entity, "versions": list(versions)})
        except self.error:
            raise SearchFailure("request_interrupted") from None
        finally:
            self.next_request = time.monotonic() + self.interval
        status = result["status"]
        if status == 429:
            raise SearchFailure("rate_limited", status, retry_delay(result.get("retryAfter")))
        if result["challenge"] or result["login"]:
            raise SearchFailure("site_challenge" if result["challenge"] else "login_required", status)
        return {"checkedVersions": list(versions), **{key: result.get(key) for key in
                ("status", "id", "title", "firstPostRead", "clues")}}


def browser_settings(browser):
    if browser == "edge":
        return {"channel": "msedge"}
    for variable in ("LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"):
        root = os.environ.get(variable)
        if root and (binary := Path(root) / "Vivaldi/Application/vivaldi.exe").is_file():
            return {"executable_path": binary}
    raise SearchFailure("vivaldi_not_installed")


@contextmanager
def browser_context(playwright, profile, browser, error):
    settings = browser_settings(browser)
    if browser == "edge":
        try:
            context = playwright.chromium.launch_persistent_context(
                profile, **settings, headless=False, accept_downloads=False,
                args=["--no-first-run", "--disable-sync", "--disable-extensions"],
            )
        except error:
            raise SearchFailure("browser_start_failed") from None
        try:
            yield context
        finally:
            context.close()
        return
    port_file = profile / "DevToolsActivePort"
    previous = port_file.stat().st_mtime_ns if port_file.exists() else None
    process = subprocess.Popen([
        settings["executable_path"], f"--user-data-dir={profile}", "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1", "--no-first-run", "--disable-sync", LOGIN,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if port_file.exists() and port_file.stat().st_mtime_ns != previous:
                port = port_file.read_text(encoding="ascii").splitlines()
                if port and port[0].isdecimal() and 1 <= int(port[0]) <= 65535:
                    break
            time.sleep(0.25)
        else:
            raise SearchFailure("browser_start_failed")
        try:
            connection = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port[0]}", timeout=10_000)
        except error:
            raise SearchFailure("browser_start_failed") from None
        try:
            yield connection.contexts[0]
        finally:
            try:
                connection.new_browser_cdp_session().send("Browser.close")
            except error:
                pass
            connection.close()
    finally:
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=10)


@contextmanager
def session(*, guest=False, browser="edge", interval=2.5):
    from playwright.sync_api import Error, sync_playwright

    with sync_playwright() as playwright, tempfile.TemporaryDirectory(prefix="omnilist-f95-guest-") as temporary:
        profile = Path(temporary) if guest else Path(os.environ["LOCALAPPDATA"]) / "OmniListDesktopF95" / browser
        with browser_context(playwright, profile, browser, Error) as context:
            page = next((p for p in context.pages if p.url.startswith(HOST + "/")), None)
            if page is None:
                page = context.pages[0] if browser == "edge" and context.pages else context.new_page()
            try:
                page.goto(LOGIN, wait_until="domcontentloaded", timeout=30_000)
            except Error:
                raise SearchFailure("site_navigation_failed") from None
            yield Connector(page, Error, interval)


def signin(connector, timeout, *, notify=lambda state, message: print(message, flush=True), cancelled=lambda: False):
    try:
        if connector.search(CONTROL):
            notify("searching", "F95 session ready. Title search returned candidates.")
            return
    except SearchFailure as error:
        if error.kind not in {"login_required", "site_challenge", "access_denied"}:
            raise
    notify("waiting_for_signin", "Sign in at f95zone.to in the dedicated browser window and complete any site prompts.")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cancelled():
            raise SearchFailure("cancelled")
        try:
            connector.page.wait_for_timeout(2000)
            # Inspect element presence only. Account names and browser cookies stay in Edge.
            on_account_page = connector.page.locator('a.p-navgroup-link--user, a[href^="/account/"].p-navgroup-link').count()
        except connector.error:
            if connector.page.is_closed():
                raise SearchFailure("signin_window_closed") from None
            continue
        if on_account_page:
            try:
                if connector.search(CONTROL):
                    notify("searching", "F95 session ready. Title search returned candidates.")
                    return
            except SearchFailure as error:
                if error.kind not in {"login_required", "site_challenge", "access_denied"}:
                    raise
    raise SearchFailure("signin_pending")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", choices=("edge", "vivaldi"), default="edge")
    sub = parser.add_subparsers(dest="command", required=True)
    login = sub.add_parser("signin")
    login.add_argument("--wait", type=int, default=900, help="seconds to allow for interactive sign-in")
    search = sub.add_parser("search")
    search.add_argument("title")
    search.add_argument("--creator", action="store_true")
    search.add_argument("--guest", action="store_true")
    args = parser.parse_args()
    try:
        with session(guest=getattr(args, "guest", False), browser=args.browser) as connector:
            if args.command == "signin":
                signin(connector, args.wait)
            else:
                term = search_term(args.title)
                if not term:
                    parser.error("provide a searchable public title or creator name")
                candidates = connector.search(term, field="creator" if args.creator else "search")
                print(json.dumps({"query": term, "candidates": candidates}, ensure_ascii=False))
    except SearchFailure as error:
        print(json.dumps(error.receipt()), flush=True)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
