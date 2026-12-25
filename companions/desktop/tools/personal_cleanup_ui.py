"""Review one pre-seeded disposable installation using the regular Windows UI."""
import json
from pathlib import Path
import re
import sys
import tempfile
import traceback

import personal_windows as desktop
from personal_windows import launch, stage


def inactive(ui, name):
    assert any(control["name"] == name and not control["enabled"] for control in ui.items())


def check_grade(ui):
    stage("grade review UI")
    ui.expect("C/D grade review")
    assert "2 suggested" in ui.text()
    ui.button("C/D grade review · 2 suggested")
    stage("load grade suggestions")
    ui.expect("Search game grades", "Synthetic Harbor Game", "Synthetic Unstarted")
    stage("choose different grade")
    ui.select("Grade Synthetic Harbor Game", "D · 5")
    stage("select tracked entry")
    ui.toggle("Synthetic Harbor Game")
    ui.expect("Would replace rating", "1 selected")
    stage("grade history")
    ui.button("Check history and measure selected games")
    ui.expect("Account changes for", "8.00 MiB installed", "Played version 0.9")
    stage("confirm old rating only")
    ui.toggle("Apply only the reviewed account ratings")
    inactive(ui, "Save selected grades")
    stage("replace checkbox")
    ui.toggle("Replace C · 6 with D · 5 for Synthetic Harbor Game")
    inactive(ui, "Save selected grades")
    ui.toggle("Apply only the reviewed account ratings")
    assert any(c["name"] == "Save selected grades" and c["enabled"] for c in ui.items())
    ui.button("Clear grade selection")
    ui.expect("0 selected")
    assert "Account changes for" not in ui.text()


def trial(root):
    # Own only an existing synthetic invocation supplied by personal-cleanup.
    work = Path(root).resolve(strict=True)
    assert work.parent == Path(tempfile.gettempdir()).resolve(strict=True)
    assert re.fullmatch(r"omnilist-pilot-[a-z0-9]{6}", work.name, re.I)
    assert re.fullmatch(r"omni-session-[a-z0-9]{6}", work.parent.parent.name, re.I)
    one = work / "games" / "one"
    two = work / "games" / "two"
    for path in (one, two):
        assert path.resolve(strict=True) == path
        assert (path / "game/saves/persistent").read_bytes() == b"fixture state " + path.name.encode()
    assert not (work / "games/.omnilist-cleanup").exists()
    with launch(work, prepared=True) as ui:
        stage("restore cleanup owner")
        ui.expect("This PC", "Synced")
        ui.button("Cleanup")
        check_grade(ui)
        stage("select one redundant copy")
        choice = f"Select Synthetic Harbor Game · 0.9 · {one}"
        [named] = [c["name"].strip() for c in ui.items()
                   if c["type"] == "CheckBox" and c["name"].strip().casefold() == choice.casefold()]
        ui.toggle(named)
        ui.button("Measure and preview")
        stage("account proof in UI")
        ui.expect("Quarantine frees 0 bytes", "Website verified", "1 history event", "Private notes saved",
                  "1 other copy", "2 files in 1 save location")
        inactive(ui, "Verify backups and quarantine")
        stage("confirm path checkbox")
        ui.toggle("I reviewed these exact paths and closed the games.")
        stage("quarantine verified copy")
        ui.button("Verify backups and quarantine")
        stage("verify quarantine receipt")
        ui.expect("1 copy moved to quarantine.", "Verified recovery", "Restore installation")
        assert not one.exists() and two.is_dir()
        stage("inspect quarantined save")
        [moved] = (work / "games/.omnilist-cleanup").iterdir()
        assert (moved / "game/saves/persistent").read_bytes() == b"fixture state one"
    with launch(work, prepared=True) as ui:
        stage("open cleanup after restart")
        ui.expect("This PC", "Synced")
        ui.button("Cleanup")
        ui.expect("Verified recovery", "Restore installation")
        stage("separate purge review")
        ui.button("Review permanent deletion")
        ui.expect("2 verified save files", "Expected removal", "Website history verified")
        inactive(ui, "Permanently delete and reclaim space")
        ui.button("Cancel")
        stage("restore from regular app")
        ui.button("Restore installation")
        ui.expect("Installation returned to its original location.")
        assert (one / "game/saves/persistent").read_bytes() == b"fixture state one"
        assert (two / "game/saves/persistent").read_bytes() == b"fixture state two"
    return {"ok": True, "regularGradeConflict": True, "regularQuarantine": True, "regularRestore": True,
            "regularPurgePreviewCancelled": True}


if __name__ == "__main__":
    try:
        print(json.dumps(trial(json.loads(sys.stdin.read(4096))["fixture"])))
    except Exception as error:
        lines = "-".join(str(item.lineno) for item in traceback.extract_tb(error.__traceback__)[-2:])
        print(json.dumps({"ok": False, "stage": (desktop.STAGE + " " + type(error).__name__ + " " + lines)[:49]}))
        sys.exit(1)
