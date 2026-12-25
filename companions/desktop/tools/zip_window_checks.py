"""Verify the visible ZIP path, save review, update and rollback controls."""
from hashlib import sha256
from pathlib import Path
import zipfile

from cleanup_window_checks import fixture_path
from device_link_smoke import button, wait_text


def package(downloads, version):
    path = downloads / ("Release-" + version + ".zip")
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as writer:
        writer.writestr("release/renpy/bootstrap.py", "# fixture")
        writer.writestr("release/game/options.rpy",
                        'define config.name = "Unstarted Fixture"\n'
                        f'define config.version = "{version}"\n'
                        'define config.save_directory = None\n')
        writer.writestr("release/game/release.txt", version)
    return path


def open_section(ui, text):
    selector = "[...document.querySelectorAll('summary')].find(s=>s.textContent.trim()===" + repr(text) + ")"
    ui.wait("!!" + selector)
    ui.evaluate("(()=>{const summary=" + selector + "; if (!summary.parentElement.open) summary.click()})()")


def first_install_and_update(ui, native, folder, report):
    scratch = folder.resolve(strict=True).parent
    assert scratch.name.startswith("omnilist-saved-work-ui-")
    downloads = scratch / "Downloads"
    downloads.mkdir()
    first, next_zip = (package(downloads, version) for version in ("1.0", "1.1"))
    original = {p: sha256(p.read_bytes()).digest() for p in (first, next_zip)}
    state = native("library")
    root, = [r["path"] for r in state["directories"] if fixture_path(r["path"], scratch) == folder]
    before = {copy["id"] for copy in state["entries"]}

    def installed(version):
        library = native("library")
        entry, = [copy for copy in library["entries"] if copy["id"] not in before]
        assert entry["available"] and entry["version"] == version and not entry["sessions"]
        assert not entry["launches"] and not entry["saves"]
        item, = [game for game in library["media"] if game["id"] == entry["media"]]
        assert not item.get("accountTracked") and not item.get("playedVersion") and item.get("rating") is None
        location = fixture_path(entry["path"], folder)
        assert (location / "game/release.txt").read_text() == version
        return entry

    button(ui, "Storage")
    open_section(ui, "Install a new game from a ZIP")
    ui.wait("document.querySelector('select[aria-label=\"Install in\"]')?.options.length > 1")
    ui.input("input[aria-label='Downloaded ZIP']", str(first))
    ui.input("select[aria-label='Install in']", root)
    button(ui, "Preview ZIP")
    button(ui, "Extract for review")
    wait_text(ui, "No existing save folders detected.")
    assert ui.evaluate("[...document.querySelectorAll('button')].some(b=>b.disabled && b.innerText==='Install this copy')")
    assert {e["id"] for e in native("library")["entries"]} == before
    select = "[...document.querySelectorAll('label')].find(l=>l.innerText.includes('I reviewed this game'))"
    ui.evaluate(select + ".querySelector('input').click()")
    button(ui, "Install this copy")
    wait_text(ui, "Installed locally.")
    entry = installed("1.0")
    open_section(ui, "Move or update installation")
    ui.input("select[aria-label='Destination library']", root)
    ui.input("input[aria-label='Update ZIP']", str(next_zip))
    button(ui, "Preview update ZIP")
    wait_text(ui, "Staging preview")
    button(ui, "Stage verified copy")
    wait_text(ui, "Your previous game stays available for rollback")
    assert installed("1.0")["id"] == entry["id"]
    button(ui, "Back up known saves and activate")
    wait_text(ui, "Active installation updated.")
    updated = installed("1.1")
    assert updated["id"] == entry["id"] and updated["path"] != entry["path"]
    assert fixture_path(entry["path"], folder).is_dir()
    open_section(ui, "Move or update installation")
    button(ui, "Review rollback")
    button(ui, "Back up known saves and roll back")
    wait_text(ui, "Active installation updated.")
    restored = installed("1.0")
    assert restored["path"] == entry["path"] and set(restored["versions"]) == {"1.0", "1.1"}
    assert fixture_path(updated["path"], folder).is_dir()
    assert all(sha256(p.read_bytes()).digest() == checksum for p, checksum in original.items())
    report.update(visibleZipFirstInstall=True, visibleZipUpdate=True, visibleZipRollback=True,
                  visibleUnstartedCopy=True, zipLaunches=0, visibleUnchangedZips=2)
    button(ui, "Back")
