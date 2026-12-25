"""Exercise the packaged Windows WebView in an isolated 1,000-installation library."""
import argparse
import base64
from contextlib import contextmanager
import json
import os
import socket
import struct
import zlib
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

import websocket


@contextmanager
def temporary_profile(prefix, parent):
    profile = tempfile.TemporaryDirectory(prefix=prefix, dir=parent)
    try:
        yield Path(profile.name)
    finally:
        # WebView2 can finish writing its cache just after the app exits.
        for attempt in range(20):
            try:
                profile.cleanup()
                break
            except OSError:
                if attempt == 19:
                    raise
                time.sleep(0.25)


def test_cover(seed):
    """Make distinct geometric PNG inputs without external art assets."""
    width, height = 320, 220
    palettes = [(14, 108, 132), (40, 64, 134), (110, 53, 116), (139, 65, 62),
                (38, 104, 79), (73, 48, 100), (126, 70, 44)]
    base = palettes[seed if seed < 5 else (5 if seed == 27 else 6)]
    pixels = bytearray()
    for y in range(height):
        pixels.append(0)
        for x in range(width):
            if (x - 229) ** 2 + (y - 78) ** 2 < 33 ** 2:
                rgb = (217, 193, 151)
            elif y > 170 - (abs(x - 63) + seed) % 62:
                rgb = tuple(max(12, value // 4) for value in base)
            else:
                rgb = tuple(min(255, value + (x + y * 2) // 15) for value in base)
            pixels.extend(rgb)

    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return bytes.fromhex("89504e470d0a1a0a") + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")


def seed(cli, directory):
    def request(op, **fields):
        result = subprocess.run(
            [cli, "--data", directory / "data"],
            input=json.dumps(dict(op=op, **fields)), text=True, encoding="utf-8",
            check=True, capture_output=True, timeout=120,
        )
        return json.loads(result.stdout)

    root = directory / "Library"
    inbox = directory / "Inbox"
    inbox.mkdir()
    for index in range(1_000):
        game = root / f"Story {index:04d}-1.2-pc"
        (game / "renpy").mkdir(parents=True)
        (game / "renpy/bootstrap.py").touch()
        (game / "game").mkdir()
        (game / "game/script.rpyc").write_bytes(b"opaque script fixture")
    request("register", path=str(root))
    request("register", path=str(inbox))
    start = time.perf_counter()
    assert request("scan")["detected"] == 1_000
    scan_seconds = round(time.perf_counter() - start, 2)
    start = time.perf_counter()
    data = request("library")
    library_seconds = round(time.perf_counter() - start, 2)
    assert len(data["media"]) == 1_000
    for game, score in [("Story 0027", 9.7), ("Story 0042", 8.4)]:
        media = next(m for m in data["media"] if m["title"] == game)
        request("organize", media=media["id"], aliases=["Fixture Alias"] if score == 9.7 else [],
                tags=["Test collection"], category="Drama", collection="Favorites", rating=score)
    for index in (0, 1, 2, 3, 4, 27, 42):
        image = directory / "cover.png"
        image.write_bytes(test_cover(index))
        media = next(m for m in data["media"] if m["title"] == f"Story {index:04}")
        request("artwork", media=media["id"], path=str(image))
    print(json.dumps({"scanSeconds": scan_seconds, "librarySeconds": library_seconds}), flush=True)


class Browser:
    def __init__(self, port, matches=lambda _: True):
        endpoint = f"http://127.0.0.1:{port}/json/list"
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(endpoint, timeout=2) as response:
                    pages = json.load(response)
                page = next(p for p in pages if p["type"] == "page" and matches(p))
                self.socket = websocket.create_connection(page["webSocketDebuggerUrl"],
                                                          timeout=10, suppress_origin=True)
                self.id = 0
                return
            except (OSError, StopIteration, websocket.WebSocketException):
                time.sleep(0.15)
        raise TimeoutError("Packaged WebView debug endpoint was unavailable")

    def rpc(self, method, **parameters):
        self.id += 1
        self.socket.send(json.dumps(dict(id=self.id, method=method, params=parameters)))
        while True:
            response = json.loads(self.socket.recv())
            if response.get("id") != self.id:
                continue
            if "error" in response:
                raise RuntimeError(response["error"])
            return response["result"]

    def evaluate(self, expression):
        response = self.rpc("Runtime.evaluate", expression=expression, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in response:
            raise RuntimeError(response["exceptionDetails"])
        return response["result"].get("value")

    def wait(self, expression):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if result := self.evaluate(expression):
                return result
            time.sleep(0.06)
        raise TimeoutError(expression)

    def button(self, label):
        literal = json.dumps(label)
        self.evaluate(f"[...document.querySelectorAll('button')].find(b=>(b.textContent.trim()==={literal}||b.getAttribute('aria-label')==={literal})).click()")

    def input(self, selector, value):
        self.evaluate(f"""(()=>{{const node=document.querySelector({json.dumps(selector)});
        node.value={json.dumps(value)};node.dispatchEvent(new Event('input',{{bubbles:true}}));
        node.dispatchEvent(new Event('change',{{bubbles:true}}));}})()""")

    def screenshot(self, output, name, width, height):
        self.rpc("Emulation.setDeviceMetricsOverride", width=width, height=height,
                 deviceScaleFactor=1, mobile=False)
        self.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
        data = self.rpc("Page.captureScreenshot", format="png", fromSurface=True)["data"]
        (output / name).write_bytes(base64.b64decode(data))


def check(browser, output):
    browser.wait("document.body.innerText.includes('1,000 games')")
    assert browser.evaluate("document.querySelectorAll('.game-row').length") < 60
    browser.screenshot(output, "library-dark-1440x900.png", 1440, 900)
    browser.evaluate("document.querySelector('.virtual-list').scrollTop=1000000")
    browser.wait("document.querySelector('.virtual-list').innerText.includes('Story 0999')")
    browser.input('select[aria-label="Sort games"]', "rating")
    browser.button("↑")
    browser.wait("document.querySelector('.game-title').textContent.includes('Story 0027')")
    browser.evaluate("document.querySelector('.filter summary').click()")
    browser.input('.filter select[multiple]', "Test collection")
    browser.wait("document.querySelector('.page-heading p').textContent.includes('2 games')")
    browser.evaluate("document.querySelector('.filter summary').click()")
    browser.input('input[type="search"]', "Fixture Alias")
    browser.wait("document.querySelector('.page-heading p').textContent.includes('1 game')")
    browser.button("Select results")
    browser.wait("document.querySelector('.selection').textContent.includes('1 selected')")
    browser.button("Move selected…")
    browser.wait("document.querySelector('h1').textContent==='Storage'")
    browser.evaluate("""(()=>{const s=document.querySelector('select[aria-label="Destination directory"]');
        s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}));})()""")
    browser.button("Preview moves")
    browser.wait("document.body.innerText.includes('Stage valid moves')")
    browser.wait("!document.querySelector('.status') || !document.querySelector('.status').textContent.includes('Working')")
    browser.screenshot(output, "storage-dark-1280x800.png", 1280, 800)
    browser.button("Settings")
    browser.button("Light")
    browser.button("Library")
    browser.button("Grid")
    browser.input('input[type="search"]', "Story 00")
    browser.wait("document.querySelector('.page-heading p').textContent.includes('100 games')")
    assert browser.evaluate("document.documentElement.dataset.theme") == "light"
    browser.wait("document.querySelectorAll('.cover img:not(.cover-backdrop)').length>=5")
    assert browser.evaluate("""[...document.querySelectorAll('.layout-grid .cover img:not(.cover-backdrop)')].every(img => {
        const backdrop = img.parentElement.querySelector('.cover-backdrop[aria-hidden=true]');
        return backdrop && img.src === backdrop.src && getComputedStyle(img).objectFit === 'contain';
    })""")
    browser.screenshot(output, "library-light-1200x800.png", 1200, 800)
    browser.input('input[type="search"]', "Fixture Alias")
    browser.wait("document.querySelector('.game-title')?.textContent.includes('Story 0027')")
    browser.evaluate("document.querySelector('.game-title').click()")
    browser.wait("document.querySelector('.hero h1')?.textContent==='Story 0027'")
    browser.wait("document.querySelector('.cover img')?.naturalWidth===320")
    browser.screenshot(output, "game-light-1024x700.png", 1024, 700)
    browser.button("Manage installations")
    browser.button("Group with another game")
    browser.input('input[aria-label="Search candidate titles"]', "Story 0042")
    browser.wait("document.querySelector('.candidate-list').innerText.includes('Story 0042')")
    browser.evaluate("document.querySelector('.candidate-list input').click()")
    browser.button("Confirm grouping")
    browser.wait("document.querySelector('.hero h1')?.textContent==='Story 0042' && document.querySelector('.hero').textContent.includes('2 installations')")
    browser.screenshot(output, "grouped-light-900x650.png", 900, 650)
    browser.button("Manage installations")
    browser.evaluate("[...document.querySelectorAll('.record .quiet')].find(b=>b.textContent.includes('Story 0027')).click()")
    browser.button("Undo grouping")
    browser.wait("document.querySelector('.hero h1')?.textContent==='Story 0027'")
    browser.button("Back")
    browser.wait("document.body.innerText.includes('1,000 games')")
    assert browser.evaluate("document.documentElement.scrollWidth<=innerWidth")
    print("Verified packaged rendering, viewport bounds, long scrolling, rating sort, alias filter, bulk move preview, and reversible grouping.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with temporary_profile("omnilist-ui-", args.output.resolve()) as directory:
        seed(args.cli.resolve(), directory)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = dict(os.environ, WEBVIEW2_USER_DATA_FOLDER=str(directory / "webview"),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port}")
        process = subprocess.Popen([args.app.resolve(), "--data", directory / "data"], env=env)
        try:
            check(Browser(port), args.output)
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=15)


if __name__ == "__main__":
    main()
