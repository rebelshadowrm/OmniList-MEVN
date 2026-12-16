"""Exercise packaged cleanup with synthetic game files in a disposable database."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess

from library_ui_smoke import Browser, temporary_profile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cli", "app", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with temporary_profile("omnilist-cleanup-ui-", args.output.resolve()) as base:

        def call(op, **fields):
            r = subprocess.run([args.cli.resolve(), "--data", base / "data"],
                               input=json.dumps(dict(op=op, **fields)), encoding="utf-8",
                               capture_output=True, check=True, timeout=60)
            return json.loads(r.stdout)

        root = base / "Library"
        archive = base / "Save vault"
        archive.mkdir()
        titles = (("Harbor Lights", "1.2"), ("Moon Workshop", "1.0"), ("Moon Workshop", "1.3"))
        for title, version in titles:
            p = root / f"{title} {version}"
            (p / "renpy").mkdir(parents=True)
            (p / "renpy/bootstrap.py").touch()
            (p / "game/saves").mkdir(parents=True)
            (p / "game/options.rpy").write_text(f'define config.name = "{title}"\ndefine config.version = "{version}"\ndefine config.save_directory = None\n')
            (p / "game/saves/persistent").write_bytes(b"synthetic persistent bytes")
            (p / "game/saves/1-1-LT1.save").write_bytes(b"synthetic ordinary slot")
            (p / "game/payload.bin").write_bytes(bytes(1_200_000))
        call("register", path=str(root))
        call("save_backup_root", path=str(archive))
        call("scan")
        library = call("library")
        harbor = next(e for e in library["entries"] if e["title"] == "Harbor Lights")
        old = next(e for e in library["entries"] if e["version"] == "1.0")
        new = next(e for e in library["entries"] if e["version"] == "1.3")
        call("link", installation=new["id"], media=old["media"])
        call("set_active", installation=old["id"])
        call("organize", media=harbor["media"], aliases=[], tags=["Test"], collection="Finished", category="Story", rating=9)
        call("progress", media=harbor["media"], state="caught_up", played_version="1.2", followed=True)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = dict(os.environ, WEBVIEW2_USER_DATA_FOLDER=str(base / "webview"),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port}")
        process = subprocess.Popen([args.app.resolve(), "--data", base / "data"], env=env)
        try:
            browser = Browser(port)
            browser.wait("document.body.innerText.includes('2 games')")
            browser.button("Updates")
            browser.wait("document.body.innerText.includes('Moon Workshop')")
            browser.evaluate("[...document.querySelectorAll('label')].find(x=>x.textContent.includes('Moon Workshop')).querySelector('input').click()")
            browser.button("Preview selected replacements")
            browser.wait("document.body.innerText.includes('Replacement preview')")
            browser.evaluate("[...document.querySelectorAll('summary')].find(x=>x.textContent.includes('Moon Workshop')).click()")
            browser.wait("document.body.innerText.includes('Proposed saves')")
            browser.screenshot(args.output, "replacement-dark-1440x900.png", 1440, 900)
            browser.button("Back up known saves and activate selected")
            browser.wait("document.body.innerText.includes('1 active installations updated')")
            active = next(m for m in call("library")["media"] if m["title"] == "Moon Workshop")
            assert active["active"] == new["id"]
            assert Path(old["path"]).is_dir()
            browser.button("Cleanup")
            browser.wait("document.body.innerText.includes('Harbor Lights')")
            browser.evaluate("document.querySelector('input[aria-label=\"Select Harbor Lights\"]').click()")
            browser.button("Measure and preview")
            browser.wait("document.body.innerText.includes('Confirm exact paths')")
            browser.screenshot(args.output, "cleanup-preview-dark-1440x900.png", 1440, 900)
            browser.evaluate("[...document.querySelectorAll('label')].find(x=>x.textContent.includes('reviewed these exact paths')).querySelector('input').click()")
            browser.button("Verify backups and quarantine")
            browser.wait("document.body.innerText.includes('2 files in snapshot')")
            browser.wait("document.body.innerText.includes('Disk space is still in use')")
            browser.screenshot(args.output, "quarantine-dark-1280x800.png", 1280, 800)
            browser.button("Review permanent deletion")
            assert browser.evaluate("document.querySelector('button.danger').disabled")
            browser.input('input[aria-label="Permanent deletion confirmation"]', "PERMANENTLY DELETE")
            browser.button("Permanently delete and reclaim space")
            browser.wait("document.body.innerText.includes('logical file data removed')")
            browser.button("Settings")
            browser.button("Light")
            browser.button("Library")
            browser.input('select[aria-label="Quick view"]', "uninstalled")
            browser.wait("document.querySelector('.game-title')?.textContent.includes('Harbor Lights')")
            browser.evaluate("document.querySelector('.game-title').click()")
            browser.wait("document.querySelector('.hero').textContent.includes('Harbor Lights')")
            assert "My rating 9/10" in browser.evaluate("document.body.innerText")
            browser.screenshot(args.output, "uninstalled-game-light-1200x800.png", 1200, 800)
            browser.button("Saves")
            browser.wait("document.body.innerText.includes('Preview recovery')")
            browser.button("Preview recovery")
            browser.wait("document.body.innerText.includes('Files to recover')")
            browser.screenshot(args.output, "recovery-light-1200x800.png", 1200, 800)
            assert not Path(harbor["path"]).exists()
            assert len(call("removal_history")) == 1
            print("Packaged cleanup verified from measurement through quarantine, permanent deletion and preserved media recovery.")
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=15)


if __name__ == "__main__":
    main()
