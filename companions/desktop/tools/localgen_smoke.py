"""Drive Desktop's LocalGen export into the pinned Website's actual Settings UI."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import pickle
import shutil
import sqlite3
import subprocess
import tempfile
import urllib.request
import zlib

from desktop_v1_smoke import invoke
from device_link_smoke import ROOT, button, handoff, port, review_handoff, wait_text, window
from isolated_windows_desktop import desktop_process
from library_ui_smoke import temporary_profile


def verify_library_basics(ui, output):
    output.parent.mkdir(parents=True, exist_ok=True)
    button(ui, "Library")
    wait_text(ui, "51 installed here")
    report = {"installedTitles": 51, "connectedTitles": 0, "viewports": []}
    assert ui.evaluate("document.querySelector('.page-heading').innerText.includes('0 in OmniList')")
    layout = """(() => {
      const main = document.querySelector('.library-workspace');
      const list = document.querySelector('.virtual-list');
      const refresh = [...main.querySelectorAll('button')].find(b => b.textContent.trim() === 'Refresh account library');
      const bounds = refresh.getBoundingClientRect();
      return {outerScroll: main.scrollHeight - main.clientHeight,
              outerOverflow: getComputedStyle(main).overflowY,
              listScroll: list.scrollHeight - list.clientHeight,
              refreshVisible: bounds.top >= 0 && bounds.bottom <= innerHeight &&
                bounds.left >= 0 && bounds.right <= innerWidth,
              refreshedHit: document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2) === refresh};
    })()"""
    for mode in ("Sidebar", "Table", "Grid"):
        button(ui, mode)
        for width, height in ((780, 540), (1280, 820)):
            ui.screenshot(output.parent, f"library-{mode.lower()}-{width}x{height}.png", width, height)
            state = ui.evaluate(layout)
            assert state["outerScroll"] == 0 and state["outerOverflow"] == "hidden", state
            assert state["listScroll"] > 0 and state["refreshVisible"] and state["refreshedHit"], state
            ui.evaluate("document.querySelector('.virtual-list').scrollTop = 100000")
            ui.wait("document.querySelector('.virtual-list')?.scrollTop > 0 && document.querySelector('.virtual-list').textContent.includes('Story 049')")
            ui.evaluate("document.querySelector('.virtual-list').scrollTop = 0")
            report["viewports"].append(dict(state, mode=mode, width=width, height=height))
    ui.rpc("Emulation.setDeviceMetricsOverride", width=780, height=540, deviceScaleFactor=1, mobile=False)
    button(ui, "Refresh account library")
    ui.wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Refresh account library' && !b.disabled)")
    assert ui.evaluate("""(() => {
      const filter = document.querySelector('.filter');
      filter.open = true;
      const bounds = filter.querySelector('.popout').getBoundingClientRect();
      filter.open = false;
      return bounds.left >= document.querySelector('.library-workspace').getBoundingClientRect().left &&
        bounds.bottom <= innerHeight;
    })()""")

    button(ui, "Table")
    ui.input('input[type="search"]', "Artemis Fixture")
    ui.wait("document.querySelectorAll('.game-row').length === 1")
    x, y = ui.evaluate("""(() => {
      const bounds = document.querySelector('.game-title').getBoundingClientRect();
      return [Math.round(bounds.left + 12), Math.round(bounds.top + bounds.height / 2)];
    })()""")
    ui.rpc("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button="right", buttons=2, clickCount=1)
    ui.rpc("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button="right", buttons=0, clickCount=1)
    ui.wait("!!document.querySelector('[role=menu]')")
    actions = ui.evaluate("Array.from(document.querySelectorAll('[role=menuitem]'), b => b.textContent.trim())")
    assert actions == ["Open details", "Edit installed version", "Edit categorization",
                       "Reveal installation folder", "Open save locations", "Reveal main save folder"], actions
    ui.screenshot(output.parent, "library-context-menu.png", 1280, 820)
    button(ui, "Edit installed version")
    ui.wait("document.activeElement?.closest('label')?.textContent.includes('Version override')")
    button(ui, "Library")
    ui.input('input[type="search"]', "Artemis Fixture")
    ui.wait("document.querySelectorAll('.game-row').length === 1")
    ui.evaluate("document.querySelector('.game-title').focus()")
    ui.rpc("Input.dispatchKeyEvent", type="keyDown", key="F10", code="F10", windowsVirtualKeyCode=121, modifiers=8)
    ui.rpc("Input.dispatchKeyEvent", type="keyUp", key="F10", code="F10", windowsVirtualKeyCode=121, modifiers=8)
    ui.wait("document.activeElement?.textContent.trim() === 'Open details'")
    ui.rpc("Input.dispatchKeyEvent", type="keyDown", key="Escape", code="Escape", windowsVirtualKeyCode=27)
    ui.rpc("Input.dispatchKeyEvent", type="keyUp", key="Escape", code="Escape", windowsVirtualKeyCode=27)
    ui.wait("!document.querySelector('[role=menu]') && document.activeElement?.matches('.game-title')")
    assert ui.evaluate("""(() => {
      const event = () => new MouseEvent('contextmenu', {bubbles:true, cancelable:true});
      return document.querySelector('input[type=search]').dispatchEvent(event()) &&
        !document.querySelector('.page-heading h1').dispatchEvent(event());
    })()""")
    ui.evaluate("document.querySelector('.game-title').dispatchEvent(new KeyboardEvent('keydown',{key:'ContextMenu',bubbles:true}))")
    ui.wait("!!document.querySelector('[role=menu]')")
    button(ui, "Edit categorization")
    ui.wait("document.activeElement?.closest('label')?.textContent.includes('Category')")
    button(ui, "Saves")
    wait_text(ui, "Main detected save folder")
    ui.evaluate("[...document.querySelectorAll('.media-page summary')].find(s => s.textContent.trim() === 'Save discovery details').click()")
    wait_text(ui, "Save namespace declared in the game’s archived options.rpy.")
    wait_text(ui, "2 recognized save slots")
    wait_text(ui, "persistent data found")
    wait_text(ui, "No save data found here")
    wait_text(ui, "protection against drive loss")
    assert ui.evaluate("""(() => {
      const attach = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Attach portable snapshot');
      const advanced = attach?.closest('details');
      return advanced && !advanced.open && advanced.querySelector('summary').textContent.trim() === 'Advanced backup and recovery' &&
        !document.body.innerText.includes('Attach portable snapshot');
    })()""")
    ui.screenshot(output.parent, "save-selection.png", 1280, 820)
    report.update({"firstPartyContextActions": actions, "editableContextAllowed": True,
                   "keyboardMenuAndFocus": True, "primaryExternalWithEmptyLocal": True,
                   "archivedOptionsProvenanceVisible": True,
                   "persistentAndSlotsVisible": True, "attachInCollapsedAdvanced": True,
                   "nativeExplorerNotOpened": True, "syntheticOnly": True})
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def verify_storage_folders(ui, web, origin, root, output):
    output.parent.mkdir(parents=True, exist_ok=True)
    generation = invoke(ui, "device_restore")["result"]["generation"]
    neighbor, empty, offline = [root.with_name(root.name + suffix) for suffix in (" extra", " empty", " offline")]
    for folder in (neighbor, empty, offline):
        assert invoke(ui, "desktop_adopt", generation, path=str(folder), legacy=False,
                      enroll=False, provisional=False)["result"]
        assert "result" in invoke(ui, "scan_root", generation, path=str(folder))
    offline.rename(offline.with_suffix(".disconnected"))
    entries = invoke(ui, "library", generation)["result"]["entries"]
    folder_path = lambda name: next(r["path"] for r in invoke(ui, "storage", generation)["result"]["directories"]
                                   if r["path"].endswith(name.name))
    source, destination, unavailable = [folder_path(p) for p in (root, empty, offline)]
    old, new = (next(r for r in entries if r["version"] == v) for v in ("1.2", "2.3"))
    assert invoke(ui, "link", generation, installation=new["id"], media=old["media"])["result"]
    ui.rpc("Page.reload")
    button(ui, "Storage")
    source_selector = ".folder-storage > label select"
    target_selector = ".folder-destination select"
    search = "input[aria-label='Search installations']"
    checks = ".folder-installations input[type=checkbox]"
    ui.wait(f"!!document.querySelector({json.dumps(source_selector)})")
    ui.input(source_selector, source)
    wait_text(ui, "105 available installations in this folder")
    ui.wait("!document.querySelector('.status')?.innerText.match(/Scanning|Refreshing OmniList/)")
    assert ui.evaluate(f"document.querySelectorAll({json.dumps(checks)}).length") == 25
    assert not ui.evaluate("[...document.querySelectorAll('details')].find(d => d.querySelector('summary')?.textContent.trim() === 'Advanced storage review').open")
    for width, height in ((780, 540), (1280, 820)):
        ui.screenshot(output.parent, f"storage-folders-{width}x{height}.png", width, height)
        assert ui.evaluate("""(() => {
          const panel = document.querySelector('.folder-storage');
          const main = panel.closest('main');
          return panel.scrollWidth <= panel.clientWidth && main.scrollWidth <= main.clientWidth;
        })()""")
    button(ui, "Next page")
    wait_text(ui, "Page 2 of 5")
    assert ui.evaluate(f"document.querySelectorAll({json.dumps(checks)}).length") == 25
    ui.input(search, "fixture parts")
    wait_text(ui, "2 matching")
    ui.evaluate(f"document.querySelector({json.dumps(checks)}).focus()")
    for event in ("keyDown", "keyUp"):
        ui.rpc("Input.dispatchKeyEvent", type=event, key=" ", code="Space", windowsVirtualKeyCode=32)
    wait_text(ui, "1 selected")
    assert ui.evaluate(f"document.querySelector({json.dumps(checks)}).checked")
    assert ui.evaluate(f"[...document.querySelector({json.dumps(target_selector)}).options].every(o => ![{json.dumps(source)}, {json.dumps(unavailable)}].includes(o.value))")
    ui.input(target_selector, destination)
    button(ui, "Preview moves")
    wait_text(ui, "1 of 1 can be staged")
    ui.wait("!document.querySelector('.folder-storage fieldset').disabled")
    assert not list(empty.iterdir())
    ui.input(source_selector, folder_path(neighbor))
    wait_text(ui, "1 available installations in this folder")
    wait_text(ui, "Prefix Neighbor")
    wait_text(ui, "0 selected")
    assert not ui.evaluate("!!document.querySelector('.folder-preview')")
    ui.input(source_selector, destination)
    wait_text(ui, "No available installations in this registered folder.")
    ui.input(source_selector, unavailable)
    wait_text(ui, "Source folder unavailable")
    ui.input(source_selector, source)
    wait_text(ui, "105 available installations in this folder")
    ui.input(search, "fixture parts")
    wait_text(ui, "2 matching")
    ui.wait("[...document.querySelectorAll('.folder-storage button')].some(b => b.textContent.trim() === 'Select page' && b.matches(':enabled'))")
    button(ui, "Select page")
    state = ui.evaluate(f"""({{
      count: document.querySelector('.folder-count').textContent.trim(),
      checked: document.querySelectorAll({json.dumps(checks + ':checked')}).length,
      checkboxes: [...document.querySelectorAll({json.dumps(checks)})].map(c=>({{checked:c.checked,disabled:c.matches(':disabled')}}))
    }})""")
    assert state["checked"] == 2, state
    ui.input(target_selector, destination)
    button(ui, "Preview moves")
    wait_text(ui, "2 of 2 can be staged")
    ui.wait("[...document.querySelectorAll('.folder-preview button')].some(b => b.matches(':enabled')) && !document.querySelector('.status')?.innerText.match(/Scanning|Refreshing OmniList/)")
    assert ui.evaluate("document.querySelector('.folder-preview ul').innerText.includes('1.2') && document.querySelector('.folder-preview ul').innerText.includes('2.3')")
    ui.evaluate("document.querySelector('.folder-preview').scrollIntoView()")
    ui.screenshot(output.parent, "storage-folders-preview.png", 1280, 820)
    button(ui, "Stage valid moves")
    wait_text(ui, "2 copies staged.")
    ui.wait("[...document.querySelectorAll('.folder-installation button:enabled')].length === 2")
    assert len(list(empty.iterdir())) == 2
    updated = invoke(ui, "library", generation)["result"]["entries"]
    for before in (old, new):
        row = next(r for r in updated if r["id"] == before["id"])
        assert row["media"] == old["media"] and row["path"] == before["path"] and row["version"] == before["version"]
        assert row["operations"][-1]["status"] == "ready"
    ui.evaluate("""[...document.querySelectorAll('.folder-installation')].find(r =>
      r.innerText.includes('2.3')).querySelector('button').click()""")
    ui.wait("document.querySelector('.tabs [aria-current=page]')?.textContent.trim() === 'Installations'")
    assert ui.evaluate("[...document.querySelectorAll('.panel h2')].some(h => h.textContent.trim() === '2.3')")
    button(ui, "Review activation")
    wait_text(ui, "Back up known saves and activate")
    button(ui, "Settings")
    button(ui, "Sign out")
    wait_text(ui, "Sign in to OmniList")
    assert invoke(ui, "storage", generation).get("error")
    web.rpc("Storage.clearDataForOrigin", origin=origin, storageTypes="all")
    email, password = "storage-second@example.test", "fixture-only-second-storage"
    request = urllib.request.Request(origin + "/api/register",
        data=json.dumps({"email": email, "password": password}).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=15) as response:
        user = json.load(response)
    web.rpc("Page.navigate", url=origin + "/link")
    web.wait("!!document.querySelector('input[type=email]')")
    web.input("input[type=email]", email)
    web.input("input[type=password]", password)
    web.evaluate("document.querySelector('input[type=submit]').click()")
    wait_text(web, "Signed in as " + user["userName"])
    web.rpc("Page.navigate", url=handoff(ui, origin))
    review_handoff(web)
    button(web, "Allow connection")
    wait_text(ui, user["userName"])
    button(ui, "Storage")
    wait_text(ui, "Add a game folder in Settings")
    assert not ui.evaluate(f"!!document.querySelector({json.dumps(source_selector)}) || !!document.querySelector('.folder-preview')")
    report = {"availableInSource": 105, "rowsPerPage": 25, "pages": 5, "groupedVersions": ["1.2", "2.3"],
              "viewports": [[780, 540], [1280, 820]], "keyboardCheckbox": True, "horizontalOverflow": False,
              "sourceSwitchClearsPreview": True, "prefixLookalikeSeparate": True, "emptyAndUnavailable": True,
              "previewWriteFree": True, "copiesStaged": 2, "originalsStillActive": True, "activationReviewOpened": True,
              "reloadRestoredFolders": True, "staleSessionRejected": True, "secondAccountHasNoPriorFolders": True}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def verify_game_details(ui, origin, data, owner, output):
    generation = invoke(ui, "device_restore")["result"]["generation"]
    items = invoke(ui, "library", generation)["result"]["entries"]
    old, new = (next(r for r in items if r["version"] == version) for version in ("1.2", "2.3"))
    unknown = next(r for r in items if r["title"] == "Unknown Fixture")
    assert old["launcher"] and len(old["details"]["launchers"]) == 2 and unknown["launcher"] is None
    assert invoke(ui, "link", generation, installation=new["id"], media=old["media"])["result"]
    assert invoke(ui, "set_active", generation, installation=old["id"])["result"]
    assert invoke(ui, "rate_local", generation, media=unknown["media"], rating=4)["result"]
    profile, = [p for p in (data/"profiles").iterdir() if p.name != "guest"]
    db_file = profile / "library.sqlite3"
    with closing(sqlite3.connect(db_file)) as db, db:
        db.execute("INSERT INTO published_release VALUES(?, 'F95', '932401', '3.0', 0)", (old["media"],))
        for row, date in ((old, "2020-01-01"), (new, "2020-01-02")):
            db.execute("INSERT INTO session(id,installation,started,state,seconds) VALUES(?,?,?,'confirmed',30)",
                       ("fixture-" + date, row["id"], date))
    ui.rpc("Page.reload")
    button(ui, "Library")
    button(ui, "Table")
    search = "input[aria-label='Search titles and aliases']"

    def key():
        # Space activates a focused HTML button in WebView2.
        for event in ("keyDown", "keyUp"):
            ui.rpc("Input.dispatchKeyEvent", type=event, key=" ", code="Space", windowsVirtualKeyCode=32)

    ui.input(search, "Story")
    ui.wait("document.querySelectorAll('.game-row').length > 4")
    ui.evaluate("document.querySelector('.virtual-list').scrollTop = 2000")
    ui.wait("document.querySelector('.virtual-list').scrollTop > 100")
    ui.wait("[...document.querySelectorAll('.game-title')].some(b=>b.innerText.includes('Story 05'))")
    scroll = ui.evaluate("document.querySelector('.virtual-list').scrollTop")
    ui.evaluate("[...document.querySelectorAll('.game-title')].find(b=>b.innerText.includes('Story 05')).focus({preventScroll:true})")
    focused = ui.evaluate("document.activeElement.innerText")
    assert ui.evaluate("document.activeElement.matches('.game-title')")
    key()
    ui.wait("document.activeElement?.getAttribute('aria-label') === 'Back'")
    key()
    ui.wait("document.activeElement?.matches('.game-title')")
    assert ui.evaluate("document.activeElement.innerText") == focused
    assert ui.evaluate("document.querySelector('.virtual-list').scrollTop") == scroll
    assert ui.evaluate(f"document.querySelector({json.dumps(search)}).value") == "Story"
    button(ui, "Sidebar")
    ui.wait("!!document.querySelector('.sidebar-list')")
    button(ui, "Table")
    button(ui, "Review")
    ui.input(search, "Fixture Group")
    ui.evaluate("[...document.querySelectorAll('.library-page summary')].find(s=>s.textContent.trim()==='Filters').click()")
    ui.evaluate("""[...document.querySelectorAll('.library-page label')].find(l=>l.textContent.trim().startsWith('Review reason')).querySelector('select').id='fixture-review-reason'""")
    ui.input("#fixture-review-reason", "Multiple local installations")
    ui.wait("document.querySelector('.game-title')?.innerText.includes('Fixture Group')")
    ui.evaluate("document.querySelector('.game-title').focus()")
    key()
    wait_text(ui, "Latest published release")
    assert ui.evaluate("document.querySelector('.release-summary').innerText.includes('3.0')")
    assert ui.evaluate("document.querySelector('.installation-summary').innerText.includes('1.2') && document.querySelector('.installation-summary').innerText.includes('Older Fixture')")
    assert ui.evaluate("!document.querySelector('.media-page input[type=checkbox]').checked")
    button(ui, "Installations")
    ui.evaluate("[...document.querySelectorAll('.media-page .record button')].find(b=>b.innerText.includes('Newer Fixture')).click()")
    ui.wait("document.querySelector('.installation-summary')?.innerText.includes('2.3')")
    assert ui.evaluate("document.querySelector('.release-summary').innerText.includes('3.0')")
    assert ui.evaluate("[...document.querySelectorAll('.media-page details')].find(d=>d.querySelector('summary')?.innerText==='Installed version evidence').open") is False
    ui.evaluate("[...document.querySelectorAll('.media-page .record button')].find(b=>b.innerText.includes('Older Fixture')).click()")
    ui.evaluate("[...document.querySelectorAll('.media-page summary')].find(s=>s.textContent.trim()==='Installation settings').click()")
    launcher_selector = 'select[aria-label="Native launcher"]'
    ui.wait(f"document.querySelector({json.dumps(launcher_selector)}).options.length === 3")
    second = next(p for p in old["details"]["launchers"] if p != old["launcher"])
    option = ui.evaluate(f"[...document.querySelector({json.dumps(launcher_selector)}).options].find(o=>o.text.endsWith({json.dumps(Path(second).name)})).value")
    ui.input(launcher_selector, option)
    button(ui, "Use launcher")
    wait_text(ui, "Launcher selected.")
    launcher_used = next(r for r in invoke(ui, "library", generation)["result"]["entries"] if r["id"] == old["id"])["launcher"]
    assert Path(launcher_used).name == Path(second).name
    ui.evaluate("[...document.querySelectorAll('.media-page label')].find(l=>l.textContent.includes('Version override')).querySelector('input').id='fixture-version'")
    ui.input("#fixture-version", "1.25")
    button(ui, "Apply version")
    ui.wait("document.querySelector('.installation-summary')?.innerText.includes('1.25')")
    button(ui, "Saves")
    select_save = 'select[aria-label="Select save installation"]'
    ui.input(select_save, old["id"])
    wait_text(ui, "1 recognized save slot")
    ui.input(select_save, new["id"])
    wait_text(ui, "Save evidence is unknown for this copy")
    assert not ui.evaluate("document.body.innerText.includes('1 recognized save slot')")
    button(ui, "History")
    ui.evaluate("[...document.querySelectorAll('.media-page label')].find(l=>l.textContent.includes('Installation history')).querySelector('select').id='fixture-history'")
    ui.input("#fixture-history", old["id"])
    ui.wait("document.querySelector('.detail-body').innerText.includes('2020-01-01') && !document.querySelector('.detail-body').innerText.includes('2020-01-02')")
    assert ui.evaluate("""[...document.querySelectorAll('.detail-body .panel')]
      .find(panel=>panel.querySelector('h2')?.innerText==='Observed sessions').innerText
      .includes('2020-01-01 UTC · Older Fixture')""")
    output.parent.mkdir(parents=True, exist_ok=True)
    ui.evaluate("document.querySelector('main').scrollTop=0")
    ui.screenshot(output.parent, "game-detail-780x540.png", 780, 540)
    assert ui.evaluate("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth")
    ui.screenshot(output.parent, "game-detail-1280x820.png", 1280, 820)
    button(ui, "Back")
    assert ui.evaluate("document.querySelector('#fixture-review-reason').value") == "Multiple local installations"
    assert ui.evaluate(f"document.querySelector({json.dumps(search)}).value") == "Fixture Group"
    button(ui, "Reconcile")
    review_search = '[aria-label="Search review titles"]'
    ui.wait(f"!!document.querySelector({json.dumps(review_search)})")
    ui.input('[aria-label="Search review titles"]', "Unknown Fixture")
    ui.wait("document.querySelector('.dense-table tbody tr')?.innerText.includes('Unknown Fixture')")
    ui.evaluate("document.querySelector('.dense-table tbody button').focus()")
    key()
    ui.wait("document.querySelector('.media-page h1')?.innerText === 'Unknown Fixture'")
    assert ui.evaluate("document.querySelector('.release-summary strong').innerText") == "Unknown"
    assert ui.evaluate("document.querySelector('.installation-summary strong').innerText") == "Unknown"
    assert ui.evaluate("document.querySelector('.hero .play').disabled")
    button(ui, "Installations")
    assert not ui.evaluate(f"!!document.querySelector({json.dumps(launcher_selector)})")
    wait_text(ui, "No launch target detected for this copy.")
    button(ui, "Back")
    ui.wait("!!document.activeElement?.closest('.dense-table')")
    assert ui.evaluate(f"document.querySelector({json.dumps(review_search)}).value") == "Unknown Fixture"
    button(ui, "Updates")
    wait_text(ui, "Local replacement review (1)")
    wait_text(ui, "Newer published releases without an available installation 1")
    wait_text(ui, "Queued or failed installation operations 0")

    # Bind the synthetic account record to the unknown fixture without writing to any real account.
    request = urllib.request.Request(origin + "/__fixture", data=json.dumps({"seedOwner": owner}).encode(),
                                     headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        assert response.status == 204
    entity = "665000000000000000000002"
    with closing(sqlite3.connect(db_file)) as db, db:
        db.execute("INSERT INTO localgen_catalog_link VALUES(?,?,?,?)",
                   (unknown["media"], origin + "/", entity, json.dumps({"id": entity, "mediaType": "GAME"})))
    button(ui, "Library")
    button(ui, "Refresh account library")
    ui.input(search, "Harbor Light")
    ui.wait("document.querySelector('.game-title')?.innerText.includes('Harbor Light')")
    ui.evaluate("document.querySelector('.game-title').click()")
    wait_text(ui, "OmniList account rating / 10")
    ui.evaluate("[...document.querySelectorAll('.media-page summary')].find(s=>s.textContent.trim()==='Organize this game').click()")
    ui.evaluate("[...document.querySelectorAll('.media-page label')].find(l=>l.textContent.trim().startsWith('Category')).querySelector('input').id='fixture-category'")
    ui.input("#fixture-category", "Fixture category")
    button(ui, "Save organization")
    wait_text(ui, "Library details saved.")
    ui.input('.media-page input[type=number]', "6")
    button(ui, "Save rating")
    wait_text(ui, "Account rating saved.")
    row = next(r for r in invoke(ui, "library", generation)["result"]["media"] if r["id"] == unknown["media"])
    assert row["accountStatus"] == "completed" and row["rating"] == 6 and row["details"]["category"] == "Fixture category"
    with closing(sqlite3.connect(db_file)) as db:
        assert db.execute("SELECT rating FROM personal WHERE media_id=?", (unknown["media"],)).fetchone() == (4.0,)
    report = {"groupedVersions": ["1.2", "2.3"], "manualOverride": "1.25", "knownUnfollowedRelease": "3.0",
              "launcherChoices": 2, "missingLauncherExplained": True, "noUnknownVersionGuess": True,
              "perCopySavesAndHistory": True, "historicalVersionNotInferred": True, "restoredKeyboardFocusAndScroll": True,
              "reviewFiltersPreserved": True, "reconcileTableContextPreserved": True, "sidebarAvailable": True,
              "localAndAccountRatingsSeparate": True, "accountStatusPreserved": True,
              "updateCounters": {"newerLocal": 1, "newerPublished": 1, "queuedOrFailed": 0}}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def verify_browser_account(ui, web, origin, data, selected_export, output):
    generation = invoke(ui, "device_restore")["result"]["generation"]
    local = invoke(ui, "library", generation)["result"]
    copy = next(row for row in local["entries"] if row["title"] == "Harbor Lights")
    profile, = [p for p in (data / "profiles").iterdir() if p.name != "guest"]
    with closing(sqlite3.connect(profile / "library.sqlite3")) as db, db:
        db.execute("INSERT INTO session(id,installation,started,state,seconds) VALUES(?,?,'2020-01-01','confirmed',30)",
                   ("browser-scope-fixture-session", copy["id"]))
    media_id = copy["media"]
    canonical = "665000000000000000000001"
    sources = [
        ("F95", "932401"), ("ITCHIO", "fixture-studio/harbor-light"),
        ("F95", "99999991"), ("ITCHIO", "fixture-studio/unknown-game"),
    ]

    def archive(refs):
        selected_export.write_text(json.dumps({"format": "omnilist.game-discovery", "version": 1, "records": [
            {"id": f"fixture-{i}", "title": "Harbor Lights" if i < 3 else "Unknown Fixture",
             "aliases": [], "sources": [{"provider": provider, "externalId": value}]}
            for i, (provider, value) in enumerate(refs)]}), encoding="utf-8")

    def native(op, **fields):
        result = invoke(ui, op, generation, **fields)
        assert "result" in result, result
        return result["result"]

    def fixture(flags):
        request = urllib.request.Request(origin + "/__fixture", data=json.dumps(flags).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=10) as response:
            assert response.status == 204

    archive(sources)
    button(ui, "Reconcile")
    button(ui, "Browser inbox")
    ui.evaluate(f"window.__pickerFixture.open={json.dumps(str(selected_export))}")
    ui.evaluate("[...document.querySelectorAll('summary')].find(s=>s.textContent.trim()==='Import a Browser export').click()")
    button(ui, "Choose Browser export")
    wait_text(ui, "4 new IDs")
    button(ui, "Add to review inbox")
    wait_text(ui, "4 discoveries added for local review")
    assert native("browser_decision", provider="F95", external_id="932401", decision="linked", media=media_id)
    assert native("browser_decision", provider="ITCHIO", external_id="fixture-studio/unknown-game", decision="dismissed")

    # Exercise the actual checked-in Companion modules in the disposable Edge page.
    # The browser-scoped bearer stays inside the loopback page.
    pending = web.evaluate("import('/browser-core/device-link.js').then(m=>m.startDevice(location.origin))")
    address = origin + "/link#omnilist-code=" + pending["userCode"]
    web.rpc("Page.navigate", url=address)
    web.wait("document.body.innerText.includes('Allow connection')")
    consent = web.evaluate("[...document.querySelectorAll('h2')].find(h=>h.innerText.startsWith('Allow '))?.innerText")
    assert "Browser" in consent, consent
    button(web, "Allow connection")
    wait_text(web, "Connection approved.")
    web.wait(f"Date.now() >= {pending['nextAt']}")
    connected = web.evaluate(f"""(async()=>{{
      const mod=await import('/browser-core/device-link.js');
      const result=await mod.pollDevice({json.dumps(pending)});
      window.__fixtureBrowserAccount=result.account;
      return result.state;
    }})()""")
    assert connected == "connected"
    compare = web.evaluate("""(async()=>{
      const mod=await import('/browser-core/account.js');
      return Object.fromEntries(await mod.compareAccountGames(window.__fixtureBrowserAccount,
        ['game:f95:932401','game:f95:99999991','game:itch:fixture-studio/unknown-game']));
    })()""")
    assert compare["game:f95:932401"] == {"state": "new", "mediaId": canonical}
    assert compare["game:f95:99999991"]["state"] == compare["game:itch:fixture-studio/unknown-game"]["state"] == "unknown"
    for key in ("game:f95:99999991", "game:itch:fixture-studio/unknown-game", "game:unsupported:99999991"):
        assert web.evaluate(f"""import('/browser-core/account.js').then(m=>m.saveAccountGames(window.__fixtureBrowserAccount,
          [{{key:{json.dumps(key)},mediaId:{json.dumps(canonical)}}}])).then(()=>false,()=>true)""")
    save = f"""import('/browser-core/account.js').then(m=>m.saveAccountGames(window.__fixtureBrowserAccount,
      [{{key:'game:f95:932401', mediaId:{json.dumps(canonical)}}}]))"""
    assert web.evaluate(save)["verified"]

    button(ui, "View OmniList account library")
    wait_text(ui, "1 in OmniList")
    assert ui.evaluate("""document.querySelector('select[aria-label="Quick view"]').value""") == "account"
    account = [row for row in native("library")["media"] if row.get("accountTracked")]
    assert len(account) == 1 and account[0]["id"] == media_id
    assert account[0]["installations"] == [copy["id"]]
    assert native("desktop_tracking", media=media_id, rating=8, status="completed")
    replay = web.evaluate(save)
    assert replay["verified"]
    assert replay["comparison"][0][1]["rating"] == 8 and replay["comparison"][0][1]["status"] == "completed"
    button(ui, "Refresh account library")
    ui.wait("[...document.querySelectorAll('button')].some(b=>b.innerText==='Refresh account library' && !b.disabled)")
    after = native("library")
    tracked, = [row for row in after["media"] if row.get("accountTracked")]
    assert (tracked["id"], tracked["rating"], tracked["accountStatus"]) == (media_id, 8, "completed")
    install = next(row for row in after["entries"] if row["id"] == copy["id"])
    assert install["path"] == copy["path"] and install["saves"] == copy["saves"]
    assert any(s["id"] == "browser-scope-fixture-session" and s["seconds"] == 30 for s in install["sessions"])
    inbox = {r["externalId"]:r for r in native("browser_inbox")}
    assert inbox["932401"]["decision"] == "linked"
    assert inbox["fixture-studio/harbor-light"]["decision"] == "pending"
    assert inbox["fixture-studio/harbor-light"]["accountMedia"] == media_id
    assert inbox["99999991"]["decision"] == "pending" and not inbox["99999991"]["accountMedia"]
    assert inbox["99999991"]["candidates"]
    assert inbox["fixture-studio/unknown-game"]["decision"] == "dismissed"
    archive(sources + [("VNDB", "v932401")])
    for preview in (True, False, False):
        result = native("import_browser", path=str(selected_export), preview=preview)
        assert (result["added"], result["existing"], result["alreadyTracked"]) == (0, 4, 1)
    assert len(native("browser_inbox")) == 4
    review = native("library_review", localgen=None, grade_seeds=False)
    assert sum(r["source"] == "Browser inbox" for r in review["rows"]) == 1
    assert review["accountEntries"] == 1

    button(ui, "Reconcile")
    button(ui, "Browser inbox")
    wait_text(ui, "In your OmniList library")
    ui.evaluate("[...document.querySelectorAll('summary')].find(s=>s.textContent.trim()==='Import a Browser export').click()")
    button(ui, "Choose Browser export")
    wait_text(ui, "1 already in your OmniList library")
    assert ui.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Add to review inbox').disabled")
    button(ui, "View OmniList account library")
    ui.wait("!document.body.innerText.includes('Refreshing OmniList')")
    fixture({"offline": True})
    assert invoke(ui, "desktop_sync", generation, generation=generation, scan=False, enroll=False).get("error")
    button(ui, "Refresh account library")
    ui.wait("!document.body.innerText.includes('Refreshing OmniList')")
    assert [r["id"] for r in native("library")["media"] if r.get("accountTracked")] == [media_id]
    assert len(native("browser_inbox")) == 4
    fixture({})
    button(ui, "Settings")
    button(ui, "Sign out")
    wait_text(ui, "Sign in to OmniList")
    assert invoke(ui, "browser_inbox", generation).get("error")
    web.rpc("Storage.clearDataForOrigin", origin=origin, storageTypes="all")
    email, password = "browser-inbox-other@example.test", "fixture-browser-inbox-other"
    request = urllib.request.Request(origin + "/api/register",
        data=json.dumps({"email":email,"password":password}).encode(), headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        owner = json.load(response)
    web.rpc("Page.navigate", url=origin + "/link")
    web.wait("!!document.querySelector('input[type=email]')")
    web.input("input[type=email]", email)
    web.input("input[type=password]", password)
    web.evaluate("document.querySelector('input[type=submit]').click()")
    wait_text(web, "Signed in as " + owner["userName"])
    web.rpc("Page.navigate", url=handoff(ui, origin))
    review_handoff(web)
    button(web, "Allow connection")
    wait_text(ui, owner["userName"])
    generation = invoke(ui, "device_restore")["result"]["generation"]
    assert not native("library")["media"] and not native("browser_inbox")
    report = {"companionModuleSaveAndReadback": True, "companionExact": 1, "companionUnresolved": 2, "unsupportedSelectionRejected": True,
              "desktopAccountGames": 1, "existingLocalInstallationPreserved": True, "sessionHistoryPreserved": True,
              "repeatSavedExistingRatingAndStatus": True, "manualDecisionsPreserved": 4,
              "fallbackExactAliasesSkipped": 1, "offlineRetainedOwnCache": True,
              "accountSwitchIsolated": True, "syntheticOnly": True}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def make_update_game(path, title, version, launcher):
    (path / "renpy").mkdir(parents=True)
    (path / "renpy/bootstrap.py").touch()
    (path / "game").mkdir()
    option = f'define config.name = "{title}"\n'
    if version:
        option += f'define config.version = "{version}"\n'
    (path / "game/options.rpy").write_text(option, encoding="utf-8")
    shutil.copyfile(launcher, path / "Fixture.exe")


def verify_updates(ui, origin, data, owner, root, order, output):
    generation = invoke(ui, "device_restore")["result"]["generation"]
    entity = "665000000000000000000002"
    native = lambda op, **fields: invoke(ui, op, generation, **fields)["result"]
    profile, = [p for p in (data / "profiles").iterdir() if p.name != "guest"]
    db_file = profile / "library.sqlite3"
    entries = native("library")["entries"]
    older = next(row for row in entries if row["version"] == "1.0")
    unknown = next(row for row in entries if row["title"] == "Unknown Fixture")
    media = older["media"]
    launch = native("launch", installation=older["id"], wait=True)
    played = next(row for row in native("library")["entries"] if row["id"] == older["id"])
    session = next(s for s in played["sessions"] if s["id"] == launch["session"])
    assert session["state"] == "process tree exited" and session["seconds"] >= 1
    assert native("rate_local", media=media, rating=9)
    with closing(sqlite3.connect(db_file)) as db, db:
        db.execute("INSERT INTO companion_link VALUES(?,?,?)", (origin + "/", entity, media))
        db.execute("INSERT INTO published_release VALUES(?,'F95','932404','3.0',0)", (unknown["media"],))

    def fixture(**fields):
        request = urllib.request.Request(origin + "/__fixture", data=json.dumps(fields).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=10) as response:
            assert response.status == 204

    def scan_v2():
        make_update_game(root / "Installed V2", "Harbor Light", "2.0", root / "Installed V1" / "Fixture.exe")
        native("scan_root", path=str(root))
        newer = next(row for row in native("library")["entries"] if row["version"] == "2.0")
        assert native("link", installation=newer["id"], media=media)
        return newer

    def game():
        return next(row for row in native("library")["media"] if row["id"] == media)

    fixture(fixtureRelease="2.0")
    if order == "scan-first":
        newer = scan_v2()
        assert not game()["playedVersion"] and not game()["updateEvidence"]["ready"]
    fixture(seedOwner=owner)
    assert "result" in invoke(ui, "desktop_sync", generation, generation=generation, scan=False, enroll=False)
    assert game()["playedVersion"] == "1.0" and game()["rating"] == 7 and not game()["followed"]
    if order == "progress-first":
        native("catalog_refresh", media=media)
        assert game()["releaseState"] == "newer" and not game()["updateEvidence"]["ready"]
        newer = scan_v2()
    native("catalog_refresh", media=media)
    assert game()["updateEvidence"]["ready"]["installation"] == newer["id"]
    assert game()["releaseState"] == "on_disk"
    assert len(game()["installations"]) == 2
    assert native("set_active", installation=older["id"])
    ui.rpc("Page.reload")
    button(ui, "Updates")
    wait_text(ui, "Published version on disk")
    ready = "Ready to play on disk"
    missing = "Newer published releases without an available installation"

    def rows(section):
        return ui.evaluate(f"""[...document.querySelectorAll('.workspace section')].find(s=>
          s.querySelector('h2')?.innerText==={json.dumps(section)}).querySelectorAll(':scope > .line').length""")

    assert rows(ready) == 1 and rows(missing) == 0
    button(ui, "Open installed copy")
    ui.wait("document.querySelector('.installation-summary')?.innerText.includes('2.0')")
    assert ui.evaluate("document.querySelector('.installation-summary').innerText.includes('Installed V2')")
    button(ui, "Back")
    select = ".workspace .toolbar select"
    ui.input(select, "8")
    wait_text(ui, "Ready to play 0")
    ui.input(select, "7")
    wait_text(ui, "Ready to play 1")
    ui.evaluate("""[...document.querySelectorAll('.workspace summary')]
        .find(s=>s.innerText.startsWith('Local replacement review')).click()""")
    ui.evaluate("""[...document.querySelectorAll('.workspace details')]
        .find(d=>d.querySelector('summary')?.innerText.startsWith('Local replacement review'))
        .querySelector('input[type=checkbox]').click()""")
    button(ui, "Preview selected replacements")
    wait_text(ui, "Replacement preview")
    button(ui, "Cancel")

    package = root.parent / "Extracted V3"
    make_update_game(package, "Harbor Light", "3.0", root / "Installed V1" / "Fixture.exe")
    staged = native("stage", installation=older["id"], root=str(root), source=str(package))
    assert staged["version"] == "3.0"
    fixture(fixtureRelease="3.0")
    ui.input(select, "")
    ui.evaluate("[...document.querySelectorAll('.workspace summary')].find(s=>s.innerText.startsWith('Other published release information')).click()")
    wait_text(ui, "Release comparison uncertain")
    button(ui, "Check published releases")
    wait_text(ui, "Published 3.0")
    wait_text(ui, "Staged, awaiting activation")
    assert rows(ready) == rows(missing) == 1
    assert game()["releaseState"] == "newer" and game()["updateEvidence"]["ready"]["installation"] == newer["id"]
    button(ui, "Open release details")
    ui.wait("document.querySelector('.release-summary')?.innerText.includes('3.0')")
    button(ui, "Back")
    button(ui, "Review installation")
    wait_text(ui, "Review activation")
    button(ui, "Back")
    assert "result" in invoke(ui, "desktop_sync", generation, generation=generation, scan=False, enroll=False)
    native("scan_root", path=str(root))
    assert set(game()["installations"]) == {older["id"], newer["id"]}
    assert game()["rating"] == 7 and game()["playedVersion"] == "1.0"
    install = {item["id"]: item for item in native("library")["entries"]}
    assert install[older["id"]]["sessions"][0]["id"] == session["id"] and not install[newer["id"]]["sessions"]
    output.parent.mkdir(parents=True, exist_ok=True)
    ui.evaluate("document.querySelector('main').scrollTop=0")
    ui.screenshot(output.parent, f"updates-{order}.png", 1280, 820)
    report = {"arrivalOrder": order, "playedVersion": "1.0", "observedFixtureRuntimeSeconds": session["seconds"],
              "readyVersion": "2.0", "v2PublishedHasNoInstallOffer": True, "v3PublishedNeedsInstall": True,
              "stagedV3Separate": True, "unknownEvidenceStaysUncertain": True,
              "unfollowedGameVisible": True, "accountRatingFilter": True, "repeatReadAndScanNoDuplicates": True,
              "openedV2AndPublisherDetails": True, "localReplacementPreviewRetained": True, "syntheticPublisher": True}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def create_save_inventory_fixture(root, external):
    namespace = "_Archive.[memories]"
    external.mkdir(parents=True, exist_ok=True)
    for name in (namespace, "_Archive.Unchecked-near"):
        folder = external / name
        folder.mkdir()
        (folder / "persistent").write_bytes(b"opaque fixture")
        (folder / "1-1-LT1.save").write_bytes(b"opaque fixture")
        (folder / "9-1.save").touch()
    packages = [("Archive Copy A", "North Archive", namespace),
                ("Archive Copy B", "Mountain Archive", namespace),
                ("Archive Missing", "Missing Archive", "_Archive.Unchecked")]
    packages += [(f"Archive Filler {i:02}", f"Archive Filler {i:02}", None) for i in range(26)]
    for folder, title, declared in packages:
        package = root / folder
        (package / "game/saves").mkdir(parents=True)
        (package / "renpy").mkdir()
        (package / "renpy/bootstrap.py").touch()
        decl = f'"{declared}"' if declared else "None"
        options = f'define config.name = "{title}"\ndefine config.version = "2.1"\ndefine config.save_directory = {decl}\n'
        if folder == "Archive Copy A":
            source = options.encode()
            key = 0x42424242
            header = f"RPA-3.0 {34 + len(source):016x} {key:08x}\n".encode()
            index = pickle.dumps({"options.rpy": [(34 ^ key, len(source) ^ key, "")]}, protocol=2)
            (package / "game/archive.rpa").write_bytes(header + source + zlib.compress(index))
        else:
            (package / "game/options.rpy").write_text(options, encoding="utf-8")
        if folder == "Archive Missing" or not declared:
            (package / "game/saves/2-1-LT1.save").write_bytes(b"opaque local alternate")


def verify_save_inventory(ui, external, mode, output):
    generation = invoke(ui, "device_restore")["result"]["generation"]
    native = lambda op, **fields: invoke(ui, op, generation, **fields)["result"]
    library = native("library")
    north = next(row for row in library["entries"] if row["title"] == "North Archive")
    mountain = next(row for row in library["entries"] if row["title"] == "Mountain Archive")
    missing = next(row for row in library["entries"] if row["title"] == "Missing Archive")
    bookmark = external.parent / "manual Archive"
    if mode != "baseline":
        assert not missing["details"]["primarySave"] and missing["details"]["expectedSave"].endswith("_Archive.Unchecked")
        assert all("_Archive.Unchecked-near" not in path for path in missing["saves"])
        assert north["details"]["namespaceSource"] == "RPA options.rpy"
        assert north["details"]["primarySave"] == mountain["details"]["primarySave"]
        bookmark.mkdir()
        (bookmark / "persistent").write_bytes(b"manual opaque fixture")
        assert native("add_save", installation=north["id"], path=str(bookmark))
        missing_alternate = external.parent / "unavailable Archive"
        missing_alternate.mkdir()
        assert native("add_save", installation=missing["id"], path=str(missing_alternate))
        missing_alternate.rename(missing_alternate.with_name("parked fixture"))
        snapshot = native("backup", installation=north["id"])["snapshot"]
        assert native("verify", snapshot=snapshot)["verified"]
    ui.rpc("Emulation.setDeviceMetricsOverride", width=780, height=540, deviceScaleFactor=1, mobile=False)
    button(ui, "Reconcile")
    button(ui, "Save inventory")
    button(ui, "Inventory saves")
    wait_text(ui, "installations with unresolved locations")
    search = "input[aria-label='Filter save folders']" if mode != "baseline" else "input[placeholder='Filter namespaces']"
    ui.input(search, "Archive")
    ui.wait("document.querySelectorAll('.audit-scroll tbody tr').length > 25")
    ui.evaluate("""document.querySelector('.audit-scroll tbody tr details').open=true;
        document.querySelector('.audit-scroll').scrollTop=190; document.querySelector('main').scrollTop=170""")
    offsets = ui.evaluate("[document.querySelector('main').scrollTop, document.querySelector('.audit-scroll').scrollTop]")
    assert min(offsets) > 0
    ui.evaluate(f"document.querySelector({json.dumps(search)}).focus({{preventScroll:true}})")
    output.parent.mkdir(parents=True, exist_ok=True)
    if mode == "baseline":
        assert ui.evaluate("""[...document.querySelectorAll('.audit-scroll tr')]
          .some(r=>r.innerText.includes('_Archive.[memories]') && r.innerText.includes('Shared location') && !r.querySelector('button'))""")
        ui.evaluate("document.querySelector('.audit-scroll button').click()")
        ui.wait("document.querySelector('.media-page .tabs [aria-current=page]')?.innerText === 'Overview'")
        button(ui, "Back")
        assert ui.evaluate(f"document.activeElement.matches({json.dumps(search)})")
        report = {"sharedFolderHadNoGameLinks": True, "inventoryOpenedOverview": True,
                  "backFocusedPriorFieldInsteadOfInvokingControl": True}
    else:
        offsets = ui.evaluate("[document.querySelector('main').scrollTop, document.querySelector('.audit-scroll').scrollTop]")
        ui.evaluate("""(()=>{ const row=[...document.querySelectorAll('.audit-scroll tbody tr')]
          .find(r=>r.querySelector('summary')?.innerText==='_Archive.[memories]');
          row.querySelector('button').id='fixture-save-origin';
          row.querySelector('button').click();
        })()""")
        ui.wait("document.querySelector('.media-page .tabs [aria-current=page]')?.innerText === 'Saves'")
        wait_text(ui, "_Archive.[memories]")
        button(ui, "Back")
        ui.wait("document.activeElement.id === 'fixture-save-origin'")
        assert ui.evaluate("[document.querySelector('main').scrollTop, document.querySelector('.audit-scroll').scrollTop]") == offsets
        assert ui.evaluate(f"document.querySelector({json.dumps(search)}).value") == "Archive"
        assert ui.evaluate("document.querySelector('.audit-scroll tbody tr details').open")
        dataset = native("save_inventory")
        shared = next(r for r in dataset["locations"] if r["path"].endswith("_Archive.[memories]"))
        assert {a["installation"] for a in shared["associations"]} == {north["id"], mountain["id"]}
        assert shared["slots"] == 1 and shared["snapshotRecorded"]
        assert any(r["path"].endswith("unavailable Archive") and not r["available"] for r in dataset["locations"])
        ui.input('select[aria-label="Save assignment"]', "shared")
        ui.wait("document.querySelectorAll('.audit-scroll tbody tr').length === 1")
        assert ui.evaluate("document.querySelectorAll('.audit-scroll tbody button').length") == 2
        ui.evaluate("document.querySelector('.audit-scroll tbody tr details').open = false")
        ui.screenshot(output.parent, "shared-save-folder.png", 1280, 820)
        ui.evaluate("[...document.querySelectorAll('.audit-scroll tbody button')].find(b=>b.innerText.includes('Mountain Archive')).click()")
        ui.wait("document.querySelector('.media-page h1')?.innerText === 'Mountain Archive'")
        assert ui.evaluate("document.querySelector('.media-page .tabs [aria-current=page]').innerText") == "Saves"
        button(ui, "Back")
        assert ui.evaluate("document.querySelector('select[aria-label=\"Save assignment\"]').value") == "shared"
        ui.input('select[aria-label="Save assignment"]', "uncertain")
        wait_text(ui, "Folder missing or unavailable")
        wait_text(ui, "No recognized saves found here")
        missing_button = "[...document.querySelectorAll('.audit-scroll tbody button')].find(b=>b.innerText.includes('Missing Archive'))"
        ui.evaluate(f"{missing_button}.focus()")
        for event in ("keyDown", "keyUp"):
            ui.rpc("Input.dispatchKeyEvent", type=event, key=" ", code="Space", windowsVirtualKeyCode=32)
        wait_text(ui, "Local installation saves")
        assert not ui.evaluate("document.querySelector('.media-page').innerText.includes('Main detected save folder')")
        button(ui, "Back")
        ui.wait(f"document.activeElement === ({missing_button})")
        recorded_path = next(r["path"] for r in dataset["locations"] if r["path"].endswith("unavailable Archive"))
        assert native("remove_save", installation=missing["id"], path=recorded_path)
        button(ui, "Inventory saves")
        ui.input('select[aria-label="Save assignment"]', "all")
        ui.wait(f"!!({missing_button})")
        ui.evaluate(f"{missing_button}.click()")
        wait_text(ui, "No main save folder confirmed for this copy")
        button(ui, "Back")
        button(ui, "Play evidence")
        ui.evaluate("[...document.querySelectorAll('label')].find(l=>l.innerText.includes('Preview status suggestions')).querySelector('input').click()")
        button(ui, "Check known save folders")
        for title in ["North Archive", "Mountain Archive"]:
            row = ui.wait(f"""[...document.querySelectorAll('tbody tr')]
              .find(r=>r.querySelector('button')?.innerText==={json.dumps(title)})?.innerText""")
            assert "Folder shared with another game" in row and "Preview: Playing" not in row
        assert native("verify", snapshot=snapshot)["verified"]
        assert native("link", installation=mountain["id"], media=north["media"])
        ui.rpc("Page.reload")
        button(ui, "Reconcile")
        button(ui, "Save inventory")
        button(ui, "Inventory saves")
        wait_text(ui, "installations with unresolved locations")
        ui.input('select[aria-label="Save assignment"]', "shared")
        ui.wait("document.querySelectorAll('.audit-scroll tbody button').length === 2")
        ui.evaluate("[...document.querySelectorAll('.audit-scroll tbody button')].find(b=>b.innerText.includes('Archive Copy B')).click()")
        ui.wait(f"document.querySelector('select[aria-label=\"Select save installation\"]')?.value === {json.dumps(mountain['id'])}")
        assert ui.evaluate("document.querySelector('.media-page .tabs [aria-current=page]').innerText") == "Saves"
        report = {"explicitInvokingControlRestored": True, "innerAndOuterScrollRestored": True, "searchFilterAndExpandedFolderKept": True,
                  "associatedInstallations": 2, "eachGameOpensSaves": True, "archivedNamespace": True,
                  "missingExternalDoesNotPromoteLocal": True, "unavailableManualLocationVisible": True,
                  "emptyAndPopulatedDistinguished": True, "sharedSlotsDoNotSuggestStatus": True, "snapshotStillVerifies": True,
                  "keyboardLinkRestoresFocus": True, "explicitlyGroupedCopiesRemainSelectable": True}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("website", "app", "edge", "mongo", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--matching-gate", action="store_true")
    parser.add_argument("--exact-cache", action="store_true", help="Use a reviewed Browser ID and reuse existing canonical data during preview.")
    parser.add_argument("--play-evidence", action="store_true")
    parser.add_argument("--library-basics", action="store_true")
    parser.add_argument("--storage-folders", action="store_true")
    parser.add_argument("--game-details", action="store_true")
    parser.add_argument("--browser-account", type=Path, help="Browser Companion extension directory for a loopback integration test")
    parser.add_argument("--updates-order", choices=["scan-first", "progress-first"])
    parser.add_argument("--save-inventory", choices=["baseline", "verify"])
    parser.add_argument("--website-revision", default="")
    args = parser.parse_args()
    if args.exact_cache and not args.matching_gate:
        parser.error("--exact-cache requires --matching-gate")
    with temporary_profile("omnilist-localgen-", Path(tempfile.gettempdir())) as scratch:
        website = args.website.resolve(strict=True)
        client = website / "client"
        site = scratch / "site"
        instance = scratch / "omnilist-updater-localgen"
        app, data, webview = [instance / name for name in ("app", "data", "webview")]
        for path in [app, data / "RenPy", webview]:
            path.mkdir(parents=True)
        exe = app / "omnilist-desktop.exe"
        shutil.copyfile(args.app, exe)
        env = dict(os.environ, TEMP=str(scratch), TMP=str(scratch),
                   MONGOMS_SYSTEM_BINARY=str(args.mongo.resolve(strict=True)), MONGOMS_RUNTIME_DOWNLOAD="false")
        config = scratch / "vite.config.mjs"
        plugin = (client / "node_modules/@vitejs/plugin-vue/dist/index.mjs").as_uri()
        config.write_text(f"import vue from {json.dumps(plugin)}; export default {{plugins:[vue()],resolve:{{alias:{{'@omni/shared':{json.dumps((client/'src').as_posix())}}}}}}};",
                          encoding="utf-8")
        subprocess.run(["node", str(client / "node_modules/vite/bin/vite.js"), "build", "--config",
                        str(config), "--configLoader", "runner", "--outDir", str(site)],
                       cwd=client, env=env, check=True, stdout=subprocess.DEVNULL)
        if args.browser_account:
            shutil.copytree(args.browser_account.resolve(strict=True) / "core", site / "browser-core")

        root = scratch / "private-sentinel-library"
        save_root = data / "RenPy"
        fixtures = [("VN -Classic/A/private-sentinel-one", "Renamed Fixture"),
                    ("Copies/private-sentinel-two", "Harbor Lights"),
                    ("Copies/private-sentinel-three", "Unresolved Fixture")]
        if args.library_basics:
            fixtures = [("Artemis Fixture", "Artemis Fixture")] + [
                (f"Story {i:03}", f"Story {i:03}") for i in range(50)
            ]
        if args.storage_folders:
            fixtures = [(f"Story {i:03}", f"Story {i:03}") for i in range(103)]
            fixtures += [("Parts 1", "Fixture Parts"), ("Parts 2", "Fixture Parts")]
            for suffix in (" extra", " empty", " offline"):
                root.with_name(root.name + suffix).mkdir()
            fixtures += [("../" + root.name + " extra/Prefix Neighbor", "Prefix Neighbor")]
        if args.game_details:
            fixtures = [("Older Fixture", "Fixture Group"), ("Newer Fixture", "Fixture Group"), ("No Launch Fixture", "Unknown Fixture")]
            fixtures += [(f"Story {i:03}", f"Story {i:03}") for i in range(60)]
        for folder, name in fixtures:
            game = root / folder
            (game / "renpy").mkdir(parents=True)
            (game / "game/saves").mkdir(parents=True)
            (game / "renpy/bootstrap.py").touch()
            (game / "game/options.rpy").write_text(f'define config.name = "{name}"\n', encoding="utf-8")
            if args.storage_folders and name == "Fixture Parts":
                version = "1.2" if folder == "Parts 1" else "2.3"
                (game / "game/options.rpy").write_text(
                    f'define config.name = "{name}"\ndefine config.version = "{version}"\n', encoding="utf-8")
            if args.game_details:
                if name == "Fixture Group":
                    version = "1.2" if folder == "Older Fixture" else "2.3"
                    (game / "game/options.rpy").write_text(
                        f'define config.name = "{name}"\ndefine config.version = "{version}"\n', encoding="utf-8")
                    (game / "Launcher.exe").touch()
                    if folder == "Older Fixture":
                        (game / "Launcher.py").touch()
                        (game / "Alternate.exe").touch()
                        (game / "game/saves/1-1-LT1.save").write_bytes(b"isolated fixture only")
            elif not args.library_basics:
                (game / "game/saves/persistent").write_bytes(b"private-sentinel-save")
            elif name == "Artemis Fixture":
                (game / "game/options.rpy").unlink()
                source = (f'define config.name = "{name}"\n'
                          'define config.version = "Part15PLUS"\n'
                          'define config.save_directory = "_Fixture.[memories]"\n').encode()
                key = 0x42424242
                header = f"RPA-3.0 {34 + len(source):016x} {key:08x}\n".encode()
                index = pickle.dumps({"options.rpy": [(34 ^ key, len(source) ^ key, "")]}, protocol=2)
                (game / "game/archive.rpa").write_bytes(header + source + zlib.compress(index))
                namespace = data / "RenPy/_Fixture.[memories]"
                namespace.mkdir()
                for filename in ("persistent", "1-1.save", "auto-1-LT1.save"):
                    (namespace / filename).write_bytes(b"opaque test data")
            if args.play_evidence and name == "Renamed Fixture":
                (game / "game/saves/1-1-LT1.save").write_bytes(b"opaque fixture slot")
        if args.updates_order:
            source = scratch / "fixture-runtime.rs"
            launcher = scratch / "fixture-runtime.exe"
            source.write_text('''fn main() {
    if std::env::args().len() == 1 {
        std::process::Command::new("lib/runtime/Fixture.exe").arg("runtime").status().unwrap();
    } else {
        std::thread::sleep(std::time::Duration::from_millis(1400));
    }
}
''', encoding="utf-8")
            subprocess.run(["rustc", source, "-o", launcher], check=True, creationflags=subprocess.CREATE_NO_WINDOW)
            make_update_game(root / "Installed V1", "Harbor Light", "1.0", launcher)
            make_update_game(root / "Unknown Fixture", "Unknown Fixture", None, launcher)
            runtime = root / "Installed V1/lib/runtime"
            runtime.mkdir(parents=True)
            shutil.copyfile(launcher, runtime / "Fixture.exe")
        if args.save_inventory:
            create_save_inventory_fixture(root, save_root)

        with subprocess.Popen(["node", str(ROOT / "tools/device_link_fixture.cjs"), str(website), str(site), str(data)],
                              env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
                              creationflags=subprocess.CREATE_NO_WINDOW) as server:
            try:
                origin = server.stdout.readline().strip()
                assert origin.startswith("http://127.0.0.1:"), "Website fixture failed to launch"
                payload = {"email":"localgen@example.test", "password":"fixture-only-" + scratch.name}
                req = urllib.request.Request(origin + "/api/register", data=json.dumps(payload).encode(),
                                             headers={"Content-Type":"application/json"})
                with urllib.request.urlopen(req, timeout=15) as response:
                    user = json.load(response)
                desktop_port, edge_port = port(), port()
                desktop_env = dict(env, WEBVIEW2_USER_DATA_FOLDER=str(webview), RENPY_PATH_TO_SAVES=str(save_root),
                                   OMNILIST_TEST_ORIGIN=origin, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={desktop_port} --disable-background-networking --disable-component-update")
                edge_args = [args.edge.resolve(strict=True), "--headless=new", "--disable-gpu", "--disable-extensions",
                             "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run",
                             "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                             f"--user-data-dir={scratch/'edge'}", f"--remote-debugging-port={edge_port}", origin+"/link"]
                with window([exe, "--data", data, "--update-pilot", origin+"/latest.json"], desktop_port,
                            desktop_env, desktop_process) as ui, window(edge_args, edge_port, env) as web:
                    signed_in_first = args.library_basics or args.matching_gate or args.storage_folders or args.game_details or args.browser_account or args.updates_order or args.save_inventory
                    if not signed_in_first:
                        address = handoff(ui, origin)
                        web.rpc("Page.navigate", url=address)
                    web.wait("!!document.querySelector('input[type=email]')")
                    web.input("input[type=email]",payload["email"])
                    web.input("input[type=password]",payload["password"])
                    web.evaluate("document.querySelector('input[type=submit]').click()")
                    wait_text(web,"Signed in as " + user["userName"])
                    if signed_in_first:
                        address = handoff(ui, origin)
                        web.rpc("Page.navigate", url=address)
                    review_handoff(web)
                    button(web,"Allow connection")
                    wait_text(web,"Connection approved.")
                    wait_text(ui,user["userName"])

                    # Stub only the OS pickers. Scanning, link fetch, and export use native IPC.
                    exported = scratch / "localgen.json"
                    ui.evaluate(f"""(() => {{ const original=window.fetch;
                      const paths=window.__pickerFixture={{'open':{json.dumps(str(root))},'save':{json.dumps(str(exported))}}};
                      window.fetch=(url, options) => {{
                        const key=decodeURIComponent(String(url)).split('/plugin:dialog|').at(-1);
                        return paths[key] ? Promise.resolve(new Response(JSON.stringify(paths[key]),
                          {{headers:{{'Tauri-Response':'ok','Content-Type':'application/json'}}}})) : original(url,options);
                      }}; }})()""")
                    button(ui,"Set up storage")
                    wait_text(ui,"Storage folder added.")
                    if args.library_basics:
                        verify_library_basics(ui, args.output)
                        return
                    if args.storage_folders:
                        verify_storage_folders(ui, web, origin, root, args.output)
                        return
                    if args.game_details:
                        verify_game_details(ui, origin, data, user["_id"], args.output)
                        return
                    if args.browser_account:
                        verify_browser_account(ui, web, origin, data, scratch / "browser-fallback.json", args.output)
                        return
                    if args.updates_order:
                        verify_updates(ui, origin, data, user["_id"], root, args.updates_order, args.output)
                        return
                    if args.save_inventory:
                        verify_save_inventory(ui, save_root, args.save_inventory, args.output)
                        return
                    button(ui,"Reconcile")
                    if args.play_evidence:
                        button(ui,"Play evidence")
                        ui.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Preview status suggestions')).querySelector('input').click()")
                        button(ui,"Check known save folders")
                        wait_text(ui,"Preview: Playing")
                        assert ui.evaluate("[...document.querySelectorAll('tbody tr')].find(r=>r.innerText.includes('Harbor Lights')).innerText.includes('Persistent data only')")
                        assert ui.evaluate("[...document.querySelectorAll('tbody tr')].filter(r=>r.innerText.includes('Preview: Playing')).length") == 1
                    button(ui,"LocalGen export")
                    wait_text(ui,"0 ready to export · 3 need review")

                    def row_link(name):
                        literal = json.dumps(name)
                        target = f"[...document.querySelectorAll('.line')].find(row=>row.firstElementChild?.textContent.startsWith({literal}) && row.querySelector('button')?.textContent.trim()==='Review link')?.querySelector('button')"
                        ui.wait(f"Boolean(({target}) && !({target}).disabled)")
                        ui.evaluate(f"({target}).click()")

                    if args.matching_gate:
                        generation = invoke(ui,"device_restore")["result"]["generation"]
                        evidence = scratch / "localgen-history"
                        evidence.mkdir()
                        legacy = {"format":"omnilist.avn-local-import.v1","items":[
                            {"path":str(root / "VN -Classic/A/private-sentinel-one"),"lookup":{"provider":"vndb","externalId":"v932401",
                              "candidates":[{"url":"https://vndb.org/v932401","title":"Harbor Lights"}]}}
                        ]}
                        (evidence / "omnilist-avn-import.old.json").write_text(json.dumps(legacy),encoding="utf-8")
                        media = next(row["id"] for row in invoke(ui,"library",generation)["result"]["media"] if row["title"] == "Harbor Lights")
                        browser_export = website / "shared/companion/v1/fixtures/browser-discovery.mixed.v1.json"
                        assert invoke(ui, "import_browser", generation, path=str(browser_export), preview=False)["result"]["added"] >= 1
                        assert invoke(ui, "browser_decision", generation, provider="F95", external_id="932401",
                                      decision="linked", media=media)["result"]
                        ui.evaluate(f"window.__pickerFixture.open={json.dumps(str(evidence))}")
                        button(ui,"Load LocalGen evidence folder")
                        wait_text(ui,"2 games with saved provider hints")
                        button(ui,"Check next 2 games")
                        wait_text(ui,"Checked 2 games")
                        wait_text(ui,"0 ready to export")
                        identity_fixture = json.loads((website / "shared/companion/v1/fixtures/catalog-resolve.request.json").read_bytes())
                        hints = [r for r in identity_fixture["items"] if r["key"] in {"plural-title", "translated-alias"}]
                        candidates = invoke(ui,"catalog_resolve",generation,origin=origin,items=hints)["result"]["items"]
                        assert len(candidates) == 2
                        assert all(row["state"] == "candidates" and not row.get("omniListId") for row in candidates)
                        changed = invoke(ui,"localgen_match",generation,media=[media],legacy_dir=str(evidence),
                                         expected_entities={media:"665000000000000000000002"})["result"]
                        assert changed["saved"] == 0 and changed["rows"][0]["state"] == "candidates"
                        if not args.exact_cache:
                            button(ui,"Save 1 verified link")
                            wait_text(ui,"1 ready to export · 2 need review")
                        row_link("Renamed Fixture")
                        ui.input("[aria-label='Review catalog link'] input[placeholder]",
                                 "https://f95zone.to/threads/synthetic-thread.932401/page-2?local-only=discard")
                        ui.wait("""![...document.querySelectorAll('[aria-label="Review catalog link"] label')].some(l=>l.textContent.trim()==='Catalog title')""")
                        button(ui,"Find catalog match")
                        wait_text(ui,"VNDB v932401")
                        invalid = invoke(ui,"localgen_link",generation,media=next(r["id"] for r in invoke(ui,"library",generation)["result"]["media"] if r["title"]=="Renamed Fixture"),
                                         entity="665000000000000000000001",reference={"provider":"F95","providerId":"932499"})
                        assert "error" in invalid
                        button(ui,"Confirm catalog link")
                        if args.exact_cache:
                            wait_text(ui,"1 local title groups matched by confirmed provider IDs")
                            profile, = [p for p in (data/"profiles").iterdir() if p.name != "guest"]
                            with closing(sqlite3.connect(f"file:{(profile / 'library.sqlite3').as_posix()}?mode=ro", uri=True)) as fixture_db:
                                assert fixture_db.execute("SELECT count(*) FROM localgen_catalog_link").fetchone() == (1,)
                                assert fixture_db.execute("SELECT count(DISTINCT media_id) FROM installation").fetchone() == (3,)
                            button(ui,"Refresh preview")
                            wait_text(ui,"1 local title groups matched by confirmed provider IDs")
                    else:
                        row_link("Renamed Fixture")
                        ui.input("[aria-label='Review catalog link'] input[maxlength='200']", "Renamed Fixture")
                        button(ui,"Find catalog match")
                        wait_text(ui,"No stored OmniList match")
                        ui.input("[aria-label='Review catalog link'] input[placeholder]","v932401")
                        button(ui,"Find catalog match")
                        wait_text(ui,"VNDB v932401")
                        assert not exported.exists()
                        wait_text(ui,"0 ready to export")
                        button(ui,"Confirm catalog link")
                        wait_text(ui,"1 ready to export · 2 need review")

                        row_link("Harbor Lights")
                        ui.input("[aria-label='Review catalog link'] input[maxlength='200']", "Harbor Lights")
                        button(ui,"Find catalog match")
                        ui.wait("[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Review candidate')")
                        ui.evaluate("[...document.querySelectorAll('.line')].find(row=>row.firstElementChild?.textContent.startsWith('Harbor Lights') && row.querySelector('button')?.textContent.trim()==='Review candidate').querySelector('button').click()")
                        button(ui,"Confirm catalog link")
                    wait_text(ui,"1 ready to export · 1 need review · 1 linked copies consolidated")
                    if args.matching_gate:
                        before_group = invoke(ui,"library",generation)["result"]
                        button(ui,"Matches")
                        button(ui,"Find groups")
                        wait_text(ui,"Confirmed OmniList game")
                        ui.evaluate("[...document.querySelectorAll('details')].find(d=>d.querySelector('summary')?.textContent.includes('Confirmed OmniList game')).open=true")
                        wait_text(ui,"Different folders in one library root")
                        button(ui,"Group confirmed copies here")
                        wait_text(ui,"1 installation(s) grouped")
                        grouped = invoke(ui,"library",generation)["result"]["entries"]
                        assert len({r["media"] for r in grouped if r["title"] != "Unresolved Fixture"}) == 1
                        moved = next(r for r in grouped if r["canUnlink"])
                        undone = invoke(ui,"unlink",generation,installation=moved["id"])
                        assert undone.get("result") is True, undone
                        restored = invoke(ui,"library",generation)["result"]
                        assert {(r["id"],r["media"],r["launcher"],r["path"]) for r in before_group["entries"]} == {(r["id"],r["media"],r["launcher"],r["path"]) for r in restored["entries"]}
                        button(ui,"LocalGen export")
                        wait_text(ui,"1 ready to export · 1 need review · 1 linked copies consolidated")
                        ui.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Also send plain game titles')).querySelector('input').click()")
                        button(ui,"Check next 1 game")
                        wait_text(ui,"No match in the OmniList catalog")
                        if args.play_evidence:
                            unresolved = next(row["id"] for row in invoke(ui,"library",generation)["result"]["media"] if row["title"]=="Unresolved Fixture")
                            again = invoke(ui,"localgen_match",generation,media=[unresolved],titles=True)["result"]
                            assert again["cached"] == 1 and again["rows"][0]["state"] == "unmatched"
                    ui.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Include folder rating suggestions')).querySelector('input').click()")
                    wait_text(ui,"1 rating suggestions")
                    button(ui,"Save LocalGen JSON")
                    wait_text(ui,"1 linked games saved")
                    archive = json.loads(exported.read_bytes())
                    item, = archive["items"]
                    assert archive["source"] == {"kind":"omnilist-desktop"}
                    assert item["personalTier"] == "A" and item["score"] == 85
                    assert {ref["provider"] for ref in item["externalRefs"]} == {"VNDB", "F95"}
                    assert set(item) == {"title", "omniListId", "lookup", "externalRefs", "personalTier", "score"}
                    assert "private-sentinel" not in exported.read_text(encoding="utf-8")
                    if args.exact_cache:
                        repeat = scratch / "repeat.json"
                        ui.evaluate(f"window.__pickerFixture.save={json.dumps(str(repeat))}")
                        button(ui,"Refresh preview")
                        button(ui,"Save LocalGen JSON")
                        ui.wait("document.querySelector('[role=status]')?.innerText.includes('1 linked games saved')")
                        assert repeat.read_bytes() == exported.read_bytes()
                    generation = invoke(ui,"device_restore")["result"]["generation"]
                    assert not any(row.get("accountTracked") for row in invoke(ui,"library",generation)["result"]["media"])

                    web.rpc("Page.navigate", url=origin+"/settings#list-transfer")
                    web.wait("!!document.querySelector('input[value=avn-localgen]')")
                    web.evaluate("document.querySelector('input[value=avn-localgen]').click()")
                    def preview_file(path):
                        selector = "#localgen-import input[type=file]"
                        web.wait(f"!!document.querySelector({json.dumps(selector)})")
                        doc = web.rpc("DOM.getDocument")
                        node = web.rpc("DOM.querySelector", nodeId=doc["root"]["nodeId"], selector=selector)
                        web.rpc("DOM.setFileInputFiles", nodeId=node["nodeId"], files=[str(path)])
                        button(web,"Preview LocalGen")

                    def apply_file(path, duplicates, expected):
                        preview_file(path)
                        wait_text(web,"1 ready to link" if args.matching_gate else "1 exact matches")
                        wait_text(web,f"{duplicates} repeated identities")
                        web.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Use folder grades')).querySelector('input').click()")
                        assert web.evaluate("document.querySelector('.localgen-preview tbody tr td:last-child').textContent.trim()") == expected
                        web.evaluate("document.querySelector('.localgen-preview tbody input:not(:disabled)').click()")
                        if args.matching_gate:
                            web.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('I confirm adding')).querySelector('input').click()")
                        button(web,"Apply selected LocalGen entries (1)" if args.matching_gate else "Apply selected LocalGen entries")

                    if args.matching_gate:
                        stale = scratch / "stale-desktop.json"
                        stale.write_text(json.dumps(dict(archive,items=[
                            dict(item, title="No longer linked", lookup={"provider":"F95","externalId":"99999991"}),
                            dict(item, title="Changed canonical work", omniListId="665000000000000000000002"),
                        ])),encoding="utf-8")
                        preview_file(stale)
                        wait_text(web,"2 for review")
                        assert web.evaluate("document.querySelectorAll('.localgen-preview tbody input:disabled').length") == 2
                        assert web.evaluate("!document.body.innerText.includes('Allow selected unmatched provider IDs')")
                        assert web.evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim().startsWith('Apply selected LocalGen entries')).disabled")
                        button(web,"Back to import")

                    apply_file(exported,0,"8")
                    wait_text(web,"1 added · 0 already tracked")
                    button(web,"Back to import")
                    if args.matching_gate:
                        button(ui,"Library")
                        button(ui,"Refresh account library")
                        ui.wait("document.body.innerText.includes('8/10')")
                        tracked = next(row for row in invoke(ui,"library",generation)["result"]["media"] if row.get("accountTracked"))
                        assert tracked["accountStatus"] == "planning"
                        assert invoke(ui,"desktop_tracking",generation,media=tracked["id"],status="completed")["result"] is True
                    replay = scratch / "duplicate-replay.json"
                    altered = dict(item, personalTier="S", score=95)
                    replay.write_text(json.dumps(dict(archive, items=[altered, altered])), encoding="utf-8")
                    apply_file(replay,1,"9")
                    wait_text(web,"0 added · 1 already tracked")
                    button(ui,"Library")
                    button(ui,"Refresh account library")
                    ui.wait("document.body.innerText.includes('8/10')")
                    rows = invoke(ui,"library",generation)["result"]["media"]
                    account = [row for row in rows if row.get("accountTracked")]
                    assert len(account) == 1 and account[0]["rating"] == 8
                    if args.matching_gate:
                        assert account[0]["accountStatus"] == "completed"
                    if args.play_evidence:
                        # Seed a separate confirmed Browser discovery in the disposable profile.
                        # This exercises the local preview once canonical confirmation is available.
                        profile, = [p for p in (data/"profiles").iterdir() if p.name != "guest"]
                        with closing(sqlite3.connect(profile / "library.sqlite3")) as fixture_db, fixture_db:
                            fixture_db.execute("INSERT INTO media VALUES(?,?)", ("linked-discovery-fixture", "Never installed fixture"))
                            fixture_db.execute("INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES(?,?,?,?)",
                                               ("linked-discovery-fixture", origin + "/", "665000000000000000000099", "{}"))
                            fixture_db.execute("INSERT INTO browser_inbox(provider,external_id,title,aliases,record_id,decision,media) VALUES(?,?,?,?,?,?,?)",
                                               ("f95", "932499", "Never installed fixture", "[]", "fixture-discovery", "linked", "linked-discovery-fixture"))
                        button(ui,"Reconcile")
                        button(ui,"Play evidence")
                        ui.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Preview status suggestions')).querySelector('input').click()")
                        button(ui,"Check known save folders")
                        wait_text(ui,"Preview: Plan to Play")
                        assert ui.evaluate("[...document.querySelectorAll('tbody tr')].find(r=>r.innerText.includes('Never installed fixture')).innerText.includes('Not installed here')")
                        expected = "Completed" if args.matching_gate else "Plan to Play"
                        assert ui.evaluate(f"[...document.querySelectorAll('tbody tr')].find(r=>r.innerText.includes('Renamed Fixture')).innerText.toLowerCase().includes({json.dumps(expected.lower())})")
                        assert not ui.evaluate("document.body.innerText.includes('Preview: Playing')")
                    if args.matching_gate:
                        with urllib.request.urlopen(origin + "/__fixture", timeout=10) as response:
                            wire = json.load(response)
                            assert wire["exactReferenceLookupItems"] >= 3 and wire["exactLookupContextLeaks"] == 0
            finally:
                server.stdin.close()
                server.wait(timeout=30)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    report = {"website":args.website_revision or ("40a623a" if args.matching_gate else "v111"), "desktopScanned":3, "linkedCanonicalGames":1,
              "manualRenamedLink":True,"titleCandidateConfirmed":not args.matching_gate,"unresolvedExcluded":1,
              "copiesConsolidated":1,"exactProviderAliases":2,"desktopDidNotAddToAccount":True,
              "websitePreviewAndApply":True,"websiteRating":8,"replayDuplicateSkipped":True,
              "priorRatingPreserved":True,"syntheticOnly":True,"nativeFilePickerResultSupplied":True}
    if args.matching_gate:
        report.update({"batchedExistingConfirmedId":1,"savedViaVerifiedBatch":int(not args.exact_cache),
                       "cachedLegacyHintReviewedBeforeLink":1,
                       "recognizedF95UrlWithoutTitle":True,"changedExactReferenceRejected":True,"confirmedGroupAndUndo":True,
                       "titleAliasStayedCandidate":True,"exactLookupDidNotSendUrlTitleOrDeveloper":True,
                       "manualAccountStatusPreservedByReplay":True,
                       "availableInstallations":3,"localTitleGroupsBefore":3,"localTitleGroupsGrouped":2,"localTitleGroupsAfterUndo":3,
                       "staleOrChangedDesktopRowsReviewOnly":2,"noPlaceholderControl":True,
                       "changedDesktopApprovalRejected":True,"optInTitleFallbackStayedUnmatched":True})
    if args.exact_cache:
        report.update({"reviewedBrowserRefsUsed":1,"exactCacheReusedInPreview":1,"manualCanonicalLinks":1,
                       "uncommittedGroupPreservedInstallations":3,"repeatedNativeExportsIdentical":True})
    if args.play_evidence:
        report.update({"playEvidenceUi":True,"persistentOnlyNotPlaying":True,"titleLookupCacheReuse":True,
                       "existingAccountStatusPreserved":True,"confirmedBrowserEvidencePlansWithoutInstall":True})
    args.output.write_text(json.dumps(report, indent=2)+"\n", encoding="utf-8")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
