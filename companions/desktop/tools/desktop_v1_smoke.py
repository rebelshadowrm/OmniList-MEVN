"""Exercise signed-in Desktop V1 against an isolated Website and copied SQLite library."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

from device_link_smoke import ROOT, button, handoff, port, review_handoff, wait_text, window
from isolated_windows_desktop import desktop_process
from library_ui_smoke import temporary_profile


def invoke(browser, op, session="", **fields):
    args = json.dumps({"request": {"op": op, **fields}, "generation": session})
    return browser.evaluate(f"window.__TAURI_INTERNALS__.invoke('library_action',{args}).then(result=>({{result}}),error=>({{error:String(error)}}))")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("app", "cli", "website", "edge", "mongo", "legacy-db", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--isolated-desktop", action="store_true")
    args = parser.parse_args()
    app, cli, website, edge, mongo, legacy_db = (getattr(args, name).resolve(strict=True)
        for name in ("app", "cli", "website", "edge", "mongo", "legacy_db"))
    original_digest = hashlib.sha256(legacy_db.read_bytes()).hexdigest()
    with temporary_profile("omnilist-v1-", Path(tempfile.gettempdir())) as scratch:
        env = dict(os.environ, MONGOMS_SYSTEM_BINARY=str(mongo), MONGOMS_RUNTIME_DOWNLOAD="false",
                   TEMP=str(scratch), TMP=str(scratch))
        client = website / "client"
        site = scratch / "site"
        vite = scratch / "vite.config.mjs"
        plugin = (client / "node_modules/@vitejs/plugin-vue/dist/index.mjs").as_uri()
        vite.write_text(f"import vue from {json.dumps(plugin)}; export default {{plugins:[vue()],resolve:{{alias:{{'@omni/shared':{json.dumps((client/'src').as_posix())}}}}}}};",
                        encoding="utf-8")
        subprocess.run(["node", str(client / "node_modules/vite/bin/vite.js"), "build", "--config",
                        str(vite), "--configLoader", "runner", "--outDir", str(site)],
                       cwd=client, env=env, check=True, stdout=subprocess.DEVNULL)
        bases = [scratch / ("omnilist-updater-client-" + label) for label in ("a", "b", "migration")]
        for base in bases:
            for subdir in ("app", "data/RenPy", "webview"):
                (base / subdir).mkdir(parents=True)
            shutil.copy2(app, base / "app/omnilist-desktop.exe")

        def local(base, op, **fields):
            run = subprocess.run([cli,"--data",base / "data"], input=json.dumps({"op":op,**fields}),
                                 encoding="utf-8",env=env,capture_output=True,check=True)
            return json.loads(run.stdout)

        def sql(path, query):
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                return db.execute(query).fetchall()

        root = scratch / "private-sentinel-root"
        game = root / "Test game"
        (game / "game/saves").mkdir(parents=True)
        (game / "renpy").mkdir()
        (game / "renpy/bootstrap.py").touch()
        (game / "game/options.rpy").write_text('define config.name = "Rosewater Fixture"\n')
        save = game / "game/saves/persistent"
        save.write_bytes(b"private-sentinel-save")
        identified = root / "Canonical game"
        (identified / "game").mkdir(parents=True)
        (identified / "renpy").mkdir()
        (identified / "renpy/bootstrap.py").touch()
        (identified / "game/options.rpy").write_text('define config.name = "Harbor Lights"\n')
        local(bases[0], "register", path=str(root))
        local(bases[0], "scan")
        fresh_root = scratch / "fresh-library"
        shutil.copytree(root, fresh_root)
        with closing(sqlite3.connect(bases[0]/"data/library.sqlite3")) as fixture_db:
            fixture_db.execute("INSERT INTO provider_ref SELECT 'GAME','F95','932401',id FROM media WHERE title='Harbor Lights'")
            fixture_db.commit()
        with closing(sqlite3.connect(legacy_db.as_uri()+"?mode=ro",uri=True)) as source, closing(
                sqlite3.connect(bases[2]/"data/library.sqlite3")) as destination:
            source.backup(destination)

        with subprocess.Popen(["node", str(ROOT / "tools/device_link_fixture.cjs"), str(website), str(site),
                               str(bases[0]/"data")], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW) as server:
            try:
                origin = server.stdout.readline().strip()
                assert origin.startswith("http://127.0.0.1:"), "Website fixture failed to start"

                def website_call(path, body=None):
                    req = urllib.request.Request(origin + path, data=None if body is None else json.dumps(body).encode(),
                                                 headers={"Content-Type":"application/json"})
                    with urllib.request.urlopen(req,timeout=8) as response:
                        return None if response.status==204 else json.load(response)

                def launch(base):
                    debug = port()
                    return window([base/"app/omnilist-desktop.exe","--data",base/"data",
                                   "--update-pilot",origin+"/latest.json"], debug,
                                  dict(env, WEBVIEW2_USER_DATA_FOLDER=str(base/"webview"),
                                       RENPY_PATH_TO_SAVES=str(base/"data/RenPy"), OMNILIST_TEST_ORIGIN=origin,
                                       WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={debug} --disable-component-update --disable-background-networking"),
                                  desktop_process if args.isolated_desktop else None)

                password = "fixture-only-" + scratch.name
                people = {}
                for label in ("a", "b"):
                    email = f"v1-{label}@example.test"
                    user = website_call("/api/register",{"email":email,"password":password})
                    people[label] = (email,user["userName"])
                    if label=="a":
                        website_call("/__fixture",{"seedOwner":user["_id"]})

                def sign_in(browser, label, profile):
                    email,name = people[label]
                    wait_text(browser,"Sign in to OmniList")
                    assert browser.evaluate("JSON.stringify([...document.querySelectorAll('button')].map(b=>b.textContent.trim()))") == '["Sign in to OmniList"]'
                    assert not browser.evaluate("!!document.querySelector('nav,input')")
                    address = handoff(browser, origin)
                    debug = port()
                    with window([edge,"--headless=new","--disable-gpu","--disable-extensions","--disable-component-update",
                                 "--disable-background-networking","--disable-sync","--no-first-run",
                                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                                 f"--user-data-dir={scratch / ('site-'+profile)}",
                                 f"--remote-debugging-port={debug}",address],debug,env) as web:
                        web.wait("!!document.querySelector('input[type=email]')")
                        web.input("input[type=email]",email)
                        web.input("input[type=password]",password)
                        web.evaluate("document.querySelector('input[type=submit]').click()")
                        wait_text(web,"Signed in as "+name)
                        review_handoff(web)
                        button(web,"Allow connection")
                        wait_text(web,"Connection approved.")
                        wait_text(browser,name)
                    token = invoke(browser,"device_restore")["result"]["generation"]
                    return token

                def sign_out(browser, token):
                    button(browser,"Settings")
                    button(browser,"Sign out")
                    wait_text(browser,"Sign in to OmniList")
                    assert "error" in invoke(browser,"library",token)

                def rows(browser, token):
                    return invoke(browser,"library",token)["result"]

                with launch(bases[0]) as first, launch(bases[1]) as second:
                    wait_text(first,"Sign in to OmniList")
                    args.output.parent.mkdir(parents=True, exist_ok=True)
                    first.screenshot(args.output.parent,"signed-out.png",1280,820)
                    assert rows(first,"")["entries"]==[]
                    a = sign_in(first,"a","first")
                    wait_text(first,"Harbor Light")
                    assert rows(first,a)["roots"]==[]
                    first.wait("document.body.innerText.includes('Adopt existing folders')")
                    first.screenshot(args.output.parent,"eligible-storage-setup.png",1280,820)
                    tracked = rows(first,a)["media"][0]
                    assert tracked["accountTracked"] and not tracked["installed"] and tracked["rating"]==7 and tracked["accountStatus"]=="completed"

                    b_client = sign_in(second,"a","second")
                    wait_text(second,"Harbor Light")
                    assert rows(second,b_client)["media"][0]["rating"]==7
                    assert rows(second,b_client)["roots"]==[]
                    assert not second.evaluate("document.body.innerText.includes('Adopt existing folders')")
                    before_setup = website_call("/__fixture")["enrollmentRequests"]
                    # Supply only the folder picker result. All storage commands use native IPC.
                    picker = json.dumps(str(fresh_root))
                    second.evaluate(f"""(() => {{ const original = window.fetch;
                        window.fetch = (url, options) => decodeURIComponent(String(url)).endsWith('/plugin:dialog|open')
                          ? Promise.resolve(new Response(JSON.stringify({picker}), {{headers: {{'Tauri-Response': 'ok', 'Content-Type': 'application/json'}}}}))
                          : original(url, options); }})()""")
                    button(second,"Set up storage")
                    wait_text(second,"Storage folder added.")
                    assert len(rows(second,b_client)["roots"])==1 and len(rows(second,b_client)["entries"])==2
                    assert not any(m["title"]=="Rosewater Fixture" and m.get("accountTracked") for m in rows(second,b_client)["media"])
                    assert website_call("/__fixture")["enrollmentRequests"] == before_setup

                    first.evaluate("document.querySelector('.game-title').click()")
                    first.wait("!!document.querySelector('input[type=number]')")
                    first.input("input[type=number]","9")
                    button(first,"Save details")
                    wait_text(first,"Account rating saved.")
                    button(second,"Refresh account library")
                    wait_text(second,"9/10")

                    button(first,"Settings")
                    first.evaluate("[...document.querySelectorAll('summary')].find(s=>s.textContent.includes('adding games to your account')).click()")
                    first.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Add exact catalog matches')).querySelector('input').click()")
                    first.evaluate("[...document.querySelectorAll('label')].find(l=>l.textContent.includes('add unmatched games')).querySelector('input').click()")
                    button(first,"Adopt existing folders")
                    wait_text(first,"Existing folders and history copied")
                    button(first,"Scan all")
                    first.wait("document.body.innerText.includes('Test game') || document.body.innerText.includes('private-sentinel-root')")
                    deadline = time.monotonic()+20
                    while not any(m["title"]=="Rosewater Fixture" and m.get("accountTracked") for m in rows(first,a)["media"]):
                        assert time.monotonic()<deadline,"Adopted game was not reconciled"
                        time.sleep(.15)
                    title = next(m for m in rows(first,a)["media"] if m["title"]=="Rosewater Fixture")
                    assert title["installed"] and title["savesFound"] and title["version"] is None
                    assert title["rating"] is None
                    assert any(m["title"]=="Harbor Lights" and m["accountTracked"] and m["installed"] for m in rows(first,a)["media"])
                    assert next(m for m in rows(first,a)["media"] if m["title"]=="Harbor Light")["rating"]==9
                    button(second,"Refresh account library")
                    deadline = time.monotonic()+20
                    while not any(m["title"]=="Rosewater Fixture" and m.get("accountTracked") for m in rows(second,b_client)["media"]):
                        assert time.monotonic()<deadline,"Second client did not pull the new account entry"
                        time.sleep(.15)

                    website_call("/__fixture",{"offline":True})
                    button(second,"Refresh account library")
                    wait_text(second,"503")
                    assert rows(second,b_client)["media"]
                    with launch(bases[2]) as offline_check:
                        wait_text(offline_check,"Sign in to OmniList")
                        assert rows(offline_check,"")["entries"]==[]
                    website_call("/__fixture",{"syncDelay":1800})
                    before = website_call("/__fixture")["syncReads"]
                    button(first,"Library")
                    button(first,"Refresh account library")
                    for _ in range(100):
                        if website_call("/__fixture")["syncReads"]>before: break
                        time.sleep(.03)
                    else:
                        raise AssertionError("Delayed account refresh did not start")
                    sign_out(first,a)
                    b = sign_in(first,"b","switch")
                    assert rows(first,b)["roots"]==[] and rows(first,b)["entries"]==[]
                    assert invoke(first,"desktop_setup",b)["result"]["legacyRoots"]==0
                    assert "another account" in invoke(first,"desktop_adopt",b,path=None,legacy=True,provisional=False)["error"]
                    assert "error" in invoke(first,"desktop_sync",a,generation=a,scan=True,enroll=True)
                    rejected = invoke(first,"desktop_adopt",b,path=str(root),legacy=False,provisional=True)
                    assert "already assigned" in rejected["error"]
                    assert not first.evaluate("document.body.innerText.includes('Rosewater Fixture')")
                    sign_out(first,b)

                website_call("/__fixture",{"offline":True})
                with launch(bases[1]) as offline_check:
                    wait_text(offline_check,"Harbor Light")
                    assert not offline_check.evaluate("document.body.innerText.includes('Sign in to OmniList')")
                    offline_generation = invoke(offline_check,"device_restore")["result"]["generation"]
                    assert rows(offline_check,offline_generation)["roots"] and rows(offline_check,offline_generation)["media"]
                website_call("/__fixture",{})
                with launch(bases[1]) as linked_again:
                    wait_text(linked_again,"Harbor Light")
                    sign_out(linked_again,invoke(linked_again,"device_restore")["result"]["generation"])

                with launch(bases[2]) as migration:
                    token = sign_in(migration,"a","migration")
                    wait_text(migration,"Harbor Light")
                    assert rows(migration,token)["entries"]==[]
                    assert next(m for m in rows(migration,token)["media"] if m["title"]=="Harbor Light")["rating"]==9
                    base_db = bases[2]/"data/library.sqlite3"
                    select = "SELECT id,path,launcher,available FROM installation ORDER BY id"
                    baseline = sql(base_db,select)
                    roots = sql(base_db,"SELECT path FROM root ORDER BY path")
                    before = hashlib.sha256(base_db.read_bytes()).digest()
                    assert len(baseline)==729
                    assert len(roots)==9
                    button(migration,"Adopt existing folders")
                    wait_text(migration,"Existing folders and history copied")
                    account_dbs = [p for p in (bases[2]/"data/profiles").glob("*/library.sqlite3") if p.parent.name!="guest"]
                    assert len(account_dbs)==1 and sql(account_dbs[0],select)==baseline and sql(base_db,select)==baseline
                    assert sql(account_dbs[0],"SELECT path FROM root ORDER BY path")==roots
                    assert hashlib.sha256(base_db.read_bytes()).digest()==before
                    assert len(rows(migration,token)["entries"])==729
                    button(migration,"Settings")
                    assert not migration.evaluate("document.body.innerText.includes('Adopt existing folders')")
                    assert "already adopted" in invoke(migration,"desktop_adopt",token,path=None,legacy=True,provisional=False)["error"]
                    sign_out(migration,token)

                counters = website_call("/__fixture")
                assert counters["active"]==0 and counters["privacyViolations"]==0
                assert counters["trackingWrites"]==1 and save.read_bytes()==b"private-sentinel-save"
            finally:
                server.stdin.close()
                server.wait(timeout=30)
    assert hashlib.sha256(legacy_db.read_bytes()).hexdigest()==original_digest
    result = {"deviceSignInOrdinaryUi":True,"neverInstalledPulledOnSignIn":True,
              "existingRatingAndStatusPreserved":True,"secondClientReadChangedRating":True,
              "newClientReadRatingWithOtherDesktopProcessesClosed":True,
              "adoptedRootReconciled":True,"canonicalAndPrivateEnrollment":True,"unknownVersionAndSavesSeparated":True,
              "guestAndAccountSwitchIsolated":True,"delayedRefreshAndOldGenerationRejected":True,
              "offlineErrorRetainedCache":True,"offlineColdStartRetainedCache":True,
              "isolatedWindowsDesktop":args.isolated_desktop,"freshSetupNoUpload":True,"migratedInstallations":729,"migratedRoots":9,
              "originalCopyUnchanged":True,"realDbUnchanged":True,
              "privatePayloadViolations":0,"standardInstallerRun":False}
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps(result,indent=2)+"\n",encoding="utf-8")
    print(json.dumps(result))


if __name__=="__main__":
    main()
