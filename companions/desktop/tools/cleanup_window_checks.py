"""Visible controls on the disposable signed-in Windows fixture only."""
from hashlib import sha256
import json
from pathlib import Path
from device_link_smoke import button, wait_text

PAYLOAD = b"synthetic installation" * 200_000
SAVES = {"persistent": b"synthetic persistent data", "1-LT1.save": b"synthetic save slot"}


def fixture_path(raw, parent):
    # Canonical paths returned by Rust have the Win32 verbatim prefix. Resolve
    # both sides to ordinary drive paths before testing sandbox containment.
    path = Path(str(raw).removeprefix("\\\\?\\")).resolve(strict=True)
    assert path.is_relative_to(parent.resolve(strict=True))
    return path


def assert_fixture(folder, package):
    root = folder.resolve(strict=True)
    assert root.parent.name.startswith("omnilist-saved-work-ui-") and root.name == "fixture library"
    assert package.resolve(strict=True) == root / "Verified package"
    assert not any(p.is_symlink() or p.is_junction() for p in package.rglob("*"))
    expected = {"renpy/bootstrap.py", "game/options.rpy", "fixture.bin",
                *("game/saves/" + name for name in SAVES)}
    assert {p.relative_to(package).as_posix() for p in package.rglob("*") if p.is_file()} == expected
    assert (package / "fixture.bin").read_bytes() == PAYLOAD
    for name, sample in SAVES.items():
        assert (package / "game/saves" / name).read_bytes() == sample


def verify_copies(native, snapshot, folder):
    recovered = native("recover_files", snapshot=snapshot, mode="all", preview=False)
    assert recovered["count"] == len(SAVES)
    destination = fixture_path(recovered["recovery"], folder.parent)
    assert destination.is_relative_to(folder.parent.resolve(strict=True)) and not destination.is_relative_to(folder)
    for name, sample in SAVES.items():
        assert sha256((destination / "0" / name).read_bytes()).digest() == sha256(sample).digest()


def quarantine(ui, native, folder):
    original = folder / "Verified package"
    assert_fixture(folder, original)
    ui.wait("!!document.querySelector('select[aria-label=\"Cleanup reason\"]')")
    ui.input("select[aria-label='Cleanup reason']", "all")
    selector = "[...document.querySelectorAll('.dense-table tbody tr')].filter(r=>r.querySelector('.path')?.textContent.endsWith('Verified package'))"
    ui.wait(selector + ".length === 1")
    ui.evaluate(selector + "[0].querySelector('input[type=checkbox]').click()")
    button(ui, "Measure and preview")
    wait_text(ui, "Confirm exact paths")
    wait_text(ui, "Website verified")
    wait_text(ui, "2 files in 1 save location")
    assert ui.evaluate("document.body.innerText.includes('6/10') && document.body.innerText.includes('1 history event')")
    exact = "[...document.querySelectorAll('label')].find(l=>l.innerText.includes('I reviewed these exact'))"
    ui.evaluate(exact+".querySelector('input').click()")
    button(ui, "Verify backups and quarantine")
    wait_text(ui, "1 copy moved to quarantine")
    assert not original.exists()
    receipt, = [r for r in native("removal_history") if r["state"] == "quarantined"]
    destination = fixture_path(receipt["quarantine"], folder)
    assert destination == (folder / ".omnilist-cleanup" / receipt["id"]).resolve(strict=True)
    assert destination.is_relative_to(folder.resolve(strict=True)) and receipt["fileCount"] == 2
    assert (destination / "fixture.bin").read_bytes() == PAYLOAD
    verify_copies(native, receipt["snapshot"], folder)
    return receipt


def first_quarantine(ui, native, folder, media, report):
    button(ui, "Browser inbox")
    wait_text(ui, "unique source IDs")
    button(ui, "Refresh interests and games")
    wait_text(ui, "F95 99108")
    ui.input("select[aria-label='Discovery decision']", "interested")
    wait_text(ui, "Private account")
    wait_text(ui, "F95 99108")
    rows = native("browser_inbox")
    unseen, = [r for r in rows if r["externalId"] == "99108"]
    assert unseen["accountOnly"] and unseen["accountInterest"]["state"] == "watchlist"
    assert not unseen.get("accountMedia") and not unseen.get("media") and not unseen.get("exactMedia")
    assert len(native("library")["entries"]) == 2
    report.update(visiblePrivateInterest=True, interestCreatedNoInstall=True)
    ui.input("select[aria-label='Discovery decision']", "ignored")
    wait_text(ui, "F95 99107")
    ui.input("select[aria-label='Discovery decision']", "installed")
    wait_text(ui, "F95 99102")
    ui.wait("!document.body.innerText.includes('F95 99108')")
    ui.input("select[aria-label='Discovery decision']", "update")
    wait_text(ui, "F95 99102")
    wait_text(ui, "New release available")
    ui.input("select[aria-label='Discovery decision']", "unresolved")
    wait_text(ui, "No linked game")
    ui.input("select[aria-label='Discovery decision']", "linked")
    wait_text(ui, "F95 99102")
    button(ui, "Open game")
    wait_text(ui, "OmniList account rating")
    row = next(g for g in native("library")["media"] if g["id"] == media)
    pending, = row["pendingEdits"]
    assert pending["state"] == "conflict" and pending["patch"]["rating"] == 8.5
    button(ui, "Forget selection…")
    button(ui, "Forget on this device")
    wait_text(ui, "Pending selection removed.")
    ui.input("input[type='number'][max='10']", "6")
    button(ui, "Save rating")
    wait_text(ui, "Account rating saved.")
    wait_text(ui, "Local rating 8.5/10")
    assert ui.evaluate("""document.querySelector('input[max="10"]').value === '6'""")
    report["verifiedAccountAndLocalRatingShownSeparately"] = True
    button(ui, "Verify Website history")
    wait_text(ui, "1 verified event")
    record = native("desktop_archive_record", media=media)
    assert record["tracking"]["rating"] == 6 and len(record["events"]) == 1
    report.update(visibleInboxFilters=True, staleEditExplicitlyDismissed=True, visibleGradeC=6)
    button(ui, "Back")
    button(ui, "Browser inbox")
    ui.input("select[aria-label='Discovery decision']", "C")
    wait_text(ui, "F95 99102")
    original = folder / "Verified package"
    assert original.resolve(strict=True) == folder.resolve(strict=True) / "Verified package"
    (original / "game/saves").mkdir()
    for name, sample in SAVES.items():
        (original / "game/saves" / name).write_bytes(sample)
    (original / "fixture.bin").write_bytes(PAYLOAD)
    native("scan_root", path=str(folder))
    store = folder.parent / "independent-backup"
    store.mkdir()
    native("save_backup_root", path=str(store))
    button(ui, "Cleanup")
    receipt = quarantine(ui, native, folder)
    assert (store / "snapshots" / receipt["snapshot"]).is_dir()
    report.update(visibleQuarantine=True, visibleSaveRecovery=len(SAVES), quarantineReclaimed=0)


def restore_and_purge(ui, native, folder, media, report):
    button(ui, "Cleanup")
    button(ui, "Restore installation")
    wait_text(ui, "Installation returned to its original location.")
    assert_fixture(folder, folder / "Verified package")
    report["visibleRestoreAfterRestart"] = True
    receipt = quarantine(ui, native, folder)
    button(ui, "Review permanent deletion")
    wait_text(ui, "2 verified save files")
    assert ui.evaluate("[...document.querySelectorAll('button')].some(b=>b.disabled && b.innerText.includes('Permanently delete'))")
    ui.input("input[aria-label='Permanent deletion confirmation']", "PERMANENTLY DELETE")
    destination = fixture_path(receipt["quarantine"], folder)
    assert destination == (folder / ".omnilist-cleanup" / receipt["id"]).resolve(strict=True)
    assert (destination / "fixture.bin").read_bytes() == PAYLOAD
    for name, data in SAVES.items():
        assert (destination / "game/saves" / name).read_bytes() == data
    button(ui, "Permanently delete and reclaim space")
    wait_text(ui, "of logical file data removed.")
    assert not Path(receipt["quarantine"]).exists() and not (folder / "Verified package").exists()
    assert (folder / "Unmatched package" / "game" / "options.rpy").is_file()
    assert next(r for r in native("removal_history") if r["id"] == receipt["id"])["state"] == "purged"
    record = native("desktop_archive_record", media=media)
    assert record["verified"] and record["tracking"]["rating"] == 6 and len(record["events"]) == 1
    assert record["tracking"]["lastPlayedVersion"]["value"] == "0.9"
    verify_copies(native, receipt["snapshot"], folder)
    report.update(visiblePurgeAfterSecondConfirmation=True, visibleLogicalBytesRemoved=receipt["bytes"],
                  verifiedSaveHashesAfterPurge=len(SAVES), visibleRatingAfterPurge=6)
