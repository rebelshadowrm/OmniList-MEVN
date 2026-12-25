"""Behavioral release trials. All paths and all grants are generated fixtures."""
import argparse, json, os, shutil, sqlite3, time
from pathlib import Path
from contextlib import closing,contextmanager
from collections import Counter
from fixture import BENCH,game,resolve,restore,title,dump,USER
from run import instance,serving,exercise,targets

DB="document.getElementById('app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('library')"
def wait(check,label,timeout=18):
    limit=time.monotonic()+timeout
    while time.monotonic()<limit:
        try:
            result=check()
            if result:return result
        except (sqlite3.OperationalError,RuntimeError):pass
        time.sleep(.055)
    raise AssertionError('Timeout waiting for '+label)

def evaluate(ui,exp):
    return ui.evaluate("((db)=>{"+exp+"})("+DB+")")

def rows(path,sql,*params):
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=0.3)) as db:
        return db.execute(sql,params).fetchall()

def initial(ui,n):
    wait(lambda:evaluate(ui,"return db?.loaded && db.media.length==="+str(n)), 'rendered profile')
    evaluate(ui,"window.initialCards=new Map(db.media.map(g=>[g.id,g])); window.initialEntries=new Map(db.entries.map(e=>[e.id,e]));")
    assert evaluate(ui,"return db.entries.every(e=>e.summary&&!e.sessions&&!e.saves&&!e.snapshots&&!e.manual)")

def find(ui,i):
    return ui.evaluate(r"""(async()=>{
      const el=document.querySelector('input[aria-label="Search titles and aliases"]')
      if(!el||el.disabled)return false
      el.focus()
      el.value="""+dump(f'Project {i:04}')+"""
      el.dispatchEvent(new InputEvent('input',{bubbles:true,data:el.value}))
      await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))
      const hits=document.querySelectorAll('.game-row .game-title strong')
      return hits.length===1 && !!hits[0].getClientRects().length && hits[0].textContent.trim()==="""+dump(title(i))+"""
    })()""")

def blocked(ui,i,unreachable=False):
    # Only the fixture's harmless marker could run if the test failed.
    return evaluate(ui,"""const e=db.entries.find(e=>e.title==="""+dump(title(i))+""");
      if(!e||("""+dump(unreachable)+""" ? !e.storageUnavailable||e.available : !e.available))return false
      return window.__TAURI_INTERNALS__.invoke('library_action',{generation:db.accountGeneration,
        request:{op:'launch',installation:e.id,wait:true}}).then(()=>false,()=>true)""")

def finish(ui):
    wait(lambda:evaluate(ui,'return !!db.backgroundReady&&!db.indexing&&!db.startupPending&&!db.syncing&&!db.linking'), 'quiescent library',35)

def scenario(home,cfg,build,out):
    with serving(cfg['port']) as site:
        site.offline=True
        path=restore(home,cfg)
        def location(i):return Path(rows(path,'select path from installation where title=?',title(i))[0][0])
        old=location(7)
        new=old.with_name('Different folder name')
        held=home/'held'
        absent=home/'games'/'Root5'
        other=home/'games'/'Root8'
        retained = "select id,media_id,available from installation where root like ? order by id"
        disconnected = rows(path,retained,'%Root5')
        substitute = rows(path,retained,'%Root8')
        assert len(disconnected)==len(range(5,cfg['n'],9)) and all(v[2] for v in disconnected)
        assert len(substitute)==len(range(8,cfg['n'],9)) and all(v[2] for v in substitute)
        def availability(ui, expected, offline):
            return evaluate(ui,"""const ids=new Set("""+dump([v[0] for v in expected])+""");
              const entries=db.entries.filter(e=>ids.has(e.id)), games=db.media.filter(g=>g.installations.some(id=>ids.has(id)));
              const missing="""+dump(offline)+""";
              return entries.length===ids.size && games.length===ids.size &&
                entries.every(e=>!!e.storageUnavailable===missing && e.available===!missing) &&
                games.every(g=>g.installState===(missing?'unavailable':'installed') && g.installed===!missing)""")
        assert not new.exists()
        held.mkdir(exist_ok=True)
        assert held.is_dir() and not held.is_junction() and not held.is_symlink() and not any(held.iterdir())
        before=rows(path,"select i.id,i.media_id,p.rating,r.external_id from installation i join personal p on p.media_id=i.media_id join provider_ref r on r.media_id=i.media_id where i.title=?",title(7))
        exe=location(2)/'Harbor.exe'
        for p in [old,new,absent,other,exe]:
            assert Path(str(p.resolve()).removeprefix('\\\\?\\')).is_relative_to((home/'games').resolve()) and not p.is_symlink() and not p.is_junction()
        added=game(home,1002,home/'games'/'Root1'/title(1002))
        extracting=home/'games'/'Root3'/'Group3'/title(1003)
        assert not extracting.exists()
        try:
            old.rename(new)
            absent.rename(held/'missing')
            exe.rename(held/'old.exe')
            shutil.copyfile(BENCH/'marker.exe',exe)
            # Give the replacement a timestamp outside the pre-upgrade scan window.
            assert exe.stat().st_mtime>rows(path,"select max(unixepoch(scanned)) from scan_state")[0][0]
            with instance(home,cfg,site,build,reset=False) as (ui,child,t0,epoch):
                elapsed=lambda:round((time.perf_counter_ns()-t0)/1e6,1)
                initial(ui,cfg['n'])
                assert find(ui,4)
                out['offlineSearchMs']=elapsed()
                assert blocked(ui,2) and not (home/'launched.txt').exists()
                out['staleLauncherBlocked']=True
                wait(lambda:evaluate(ui,'return !db.indexing && db.backgroundReady'), 'first storage check')
                out['indexReadyMs']=elapsed()
                assert evaluate(ui,'return Object.values(db.storageWarnings).some(s=>s.includes("offline"))')
                wait(lambda:availability(ui,disconnected,True),'disconnected entries marked unavailable')
                assert rows(path,retained,'%Root5')==disconnected
                assert blocked(ui,5,True) and not (home/'launched.txt').exists()
                out['offlineCopiesUnavailable']=len(disconnected)
                out['disconnectedRetained']=True
                pending={'added':('select count(*) from installation where title=? and available=1',title(1002)),
                         'renamed':('select count(*) from installation where id=? and path=? and available=1',before[0][0],str(new)),
                         'exe':("select count(*) from installation i join observation o on i.id=o.installation where i.title=? and json_type(o.details,'$.launcherKeys')='object'",title(2))}
                deadline=time.monotonic()+15
                while pending and time.monotonic()<deadline:
                    for k,query in list(pending.items()):
                        if rows(path,*query)[0][0]==1:out[k+'Ms']=elapsed();pending.pop(k)
                    time.sleep(.05)
                assert not pending,list(pending)
                assert rows(path,"select i.id,i.media_id,p.rating,r.external_id from installation i join personal p on p.media_id=i.media_id join provider_ref r on r.media_id=i.media_id where i.title=?",title(7))==before
                out['historyRetained']=True
                wait(lambda:evaluate(ui,'return db.media.length==='+str(cfg['n']+1)), 'delta added')
                assert find(ui,4)
                wait(lambda:evaluate(ui,"return db.media.find(g=>g.title==="+dump(title(4))+")===window.initialCards.get(db.media.find(g=>g.title==="+dump(title(4))+").id)"),'stable unrelated card')
                out['stableCard']=True
                game(home,1003,extracting)
                marker=extracting/'unpacking.part'
                marker.write_bytes(b'pending')
                for i in range(30):
                    (extracting/'game'/'script.rpy').write_text('# chunk '+str(i))
                    time.sleep(.02)
                time.sleep(3.2)
                assert not rows(path,'select id from installation where title=?',title(1003))
                out['partialWithheld']=True
                marker.unlink()
                a=elapsed()
                wait(lambda:rows(path,'select count(*) from installation where title=?',title(1003))[0][0]==1,'new nested game',14)
                out['settledAddedMs']=round(elapsed()-a,1)
                assert find(ui,4)
                out['watcherNotified']=True
                (held/'missing').rename(absent)
                reconnected=elapsed()
                wait(lambda:availability(ui,disconnected,False),'live reconnect with original identity',38)
                assert rows(path,retained,'%Root5')==disconnected and find(ui,4)
                out['restoredCopies']=len(disconnected)
                out['reconnectMs']=round(elapsed()-reconnected,1)
                assert rows(path,'pragma integrity_check')==[('ok',)] and not rows(path,'pragma foreign_key_check')
            other.rename(held/'original')
            # Same name, same game paths, different filesystem identity.
            shutil.copytree(held/'original',other)
            with instance(home,cfg,site,build,reset=False) as (ui,child,t0,epoch):
                wait(lambda:evaluate(ui,'return db?.loaded && db.backgroundReady&&!db.indexing'), 'replacement root')
                assert evaluate(ui,'return Object.values(db.storageWarnings).some(m=>m.includes("Different drive"))')
                wait(lambda:availability(ui,substitute,True),'substituted root unavailable')
                assert rows(path,retained,'%Root8')==substitute
                assert blocked(ui,8,True) and not (home/'launched.txt').exists()
                out['substitutedRootBlocked']=True
        finally:
            # Clean only generated fixture files below the marked test root.
            def discard(folder):
                assert folder.resolve().is_relative_to((home/'games').resolve()) and not folder.is_symlink() and not folder.is_junction()
                if folder.exists():shutil.rmtree(folder)
            if (held/'original').exists():
                discard(other)
                (held/'original').rename(other)
            if (held/'missing').exists():(held/'missing').rename(absent)
            if (held/'old.exe').exists():os.replace(held/'old.exe',exe)
            if new.exists():new.rename(old)
            discard(added)
            discard(extracting)
            held.rmdir()

def authorization(home,cfg,build,out):
    with serving(cfg['port']) as site:
        for rejection in ('revoked','mismatched'):
            site.account_delay=1.0
            site.revoke=rejection=='revoked'
            site.user='b'*24 if rejection=='mismatched' else USER
            with instance(home,cfg,site,build) as (ui,child,t0,epoch):
                initial(ui,cfg['n'])
                generation=evaluate(ui,'return db.accountGeneration')
                wait(lambda:evaluate(ui,'return !db.accountGeneration&&!db.media.length&&!db.entries.length&&!document.querySelector(".library-page")'),rejection)
                assert not (home/'data'/'companion-session.dpapi').exists()
                assert ui.evaluate("window.__TAURI_INTERNALS__.invoke('library_action',{generation:"+dump(generation)+",request:{op:'library_summary'}}).then(()=>false,()=>true)")
                out[rejection+'Cleared']=True

def unchanged(home,cfg,build,out):
    with serving(cfg['port']) as site:
        with instance(home,cfg,site,build) as (ui,child,t0,epoch):
            initial(ui,cfg['n'])
            assert find(ui,4)
            finish(ui)
            out['unchangedCards']=evaluate(ui,"return db.media.filter(g=>g===window.initialCards.get(g.id)).length")
            out['unchangedEntries']=evaluate(ui,"return db.entries.filter(g=>g===window.initialEntries.get(g.id)).length")
            out['warnings']=evaluate(ui,"return Object.values(db.storageWarnings)")
            assert not out['warnings'], out['warnings']
            assert evaluate(ui,"return db.lastSync&&!db.syncFailed")
            assert out['unchangedCards']==out['unchangedEntries']==cfg['n'],out
            assert find(ui,4)

def delta(home,cfg,build,out):
    with serving(cfg['port']) as site:
        with instance(home,cfg,site,build) as (ui,child,t0,epoch):
            initial(ui,cfg['n'])
            finish(ui)
            assert evaluate(ui,'return !!db.lastSync&&!db.syncFailed')
            assert find(ui,4)
            assert ui.evaluate("""(()=>{const q=document.querySelector('select[aria-label="Quick view"]')
                q.value='with-data';q.dispatchEvent(new Event('change',{bubbles:true}))
                const box=document.querySelector('.game-row input[type=checkbox]')
                box.click();return box.checked})()""")
            resource=f'{20004:024x}'
            entity=f'{30004:024x}'
            revision=cfg['n']+1
            change=dict(type='tracking',id=resource,revision=revision,deleted=False)
            rename=title(4)+' Extended'
            site.changes=[dict(change,value=dict(media=dict(id=entity,title=rename,kind='GAME',
                provisional=False,workState='identified',externalRefs=[dict(domain='GAME',provider='F95',externalId='30004')]),
                status='playing',rating=8,following=False,lastPlayedVersion=dict(value='1.1')))]
            site.revised=[dict(change,value=dict(mediaId=entity,trackingId=resource,trackingRevision=revision,
                tracking=dict(status='playing',lastPlayedVersion=dict(value='1.1'),installedVersion=dict(value='1.2'),visibility='public')))]
            site.sync_delay=.25
            evaluate(ui,'void db.syncAccount(false)')
            wait(lambda:evaluate(ui,"return db.syncing"),'requested sync')
            assert evaluate(ui,"return !db.busy")
            wait(lambda:evaluate(ui,'return !db.syncing'),'updated page')
            out['deltaCount']=evaluate(ui,"return db.media.filter(g=>g!==window.initialCards.get(g.id)).length")
            assert out['deltaCount']==1,out
            assert evaluate(ui,'return !db.syncFailed && db.media.length==='+str(cfg['n'])+
                '&&db.media.some(g=>g.title==='+dump(rename)+'&&g.accountRating===8)')
            assert ui.evaluate("""(()=>{const q=document.querySelector('select[aria-label="Quick view"]')
                const box=document.querySelector('.game-row input[type=checkbox]')
                return q.value==='with-data'&&box.checked&&document.querySelectorAll('.game-row').length===1
                &&document.querySelector('.game-title strong').textContent.trim()==="""+dump(rename)+"})()")
            out['keptSelectionAndFilter']=True
            ui.evaluate('document.querySelector(".game-row .game-title").click()')
            wait(lambda:ui.evaluate("!!document.querySelector('button.play') && Array.from(document.querySelectorAll('h1')).some(h=>h.textContent==="+dump(rename)+")"),'open updated detail')
            assert evaluate(ui,'return db.entries.filter(e=>e.sessions && e.snapshots).length')==1
            out['onlyRequestedDetail']=True

def switch(home,cfg,build,out):
    # Request sign-out while the previous owner's sync is waiting on the server.
    with serving(cfg['port']) as site:
        site.sync_delay=.45
        with instance(home,cfg,site,build) as (ui,child,t0,epoch):
            initial(ui,cfg['n'])
            generation=evaluate(ui,'return db.accountGeneration')
            wait(lambda:any(e['event']=='sync' and 'end' not in e for e in site.events),'pending first-owner sync')
            assert find(ui,4)
            assert evaluate(ui,"""const gen=db.accountGeneration;
                db.setAccount({state:"disconnected"})
                return window.__TAURI_INTERNALS__.invoke('library_action',{generation:gen,
                request:{op:'device_disconnect'}}).then(s=>s.state==='disconnected')""")
            assert evaluate(ui,'return !db.accountGeneration&&!db.entries.length&&!db.media.length')
            site.user='b'*24
            site.sync_delay=0
            assert site.user!=USER
            ui.evaluate("window.__TAURI_INTERNALS__.invoke('library_action',{generation:'',request:{op:'device_start',origin:"+dump(site.origin)+"}}).then(x=>{window.fixtureAttempt=x.attempt;return true})")
            time.sleep(1.12)
            assert evaluate(ui,"""return window.__TAURI_INTERNALS__.invoke('library_action',{generation:'',
                request:{op:'device_poll',attempt:window.fixtureAttempt}}).then(status=>{
                  db.setAccount(status);return status.state==='connected'
                })""")
            finish(ui)
            assert evaluate(ui,"return db.loaded&&db.accountId==="+dump(site.user)+"&&!db.media.length&&!db.entries.length&&!db.roots.length")
            assert ui.evaluate("window.__TAURI_INTERNALS__.invoke('library_action',{generation:"+dump(generation)+",request:{op:'library_summary'}}).then(()=>false,()=>true)")
            assert evaluate(ui,"return db.accountId==="+dump(site.user)+"&&!db.media.length")
            out['switchDuringSync']=True
            out['oldGenerationRejected']=True

def evidence(home,cfg,build,out):
    """Same thread suggestions on two separate unfinished pages plus a local confirmation."""
    import base64, io, hashlib
    from PIL import Image
    path=restore(home,cfg)
    image=io.BytesIO()
    Image.new('RGB',(80,40),(45,80,120)).save(image,'JPEG')
    art='data:image/jpeg;base64,'+base64.b64encode(image.getvalue()).decode()
    profile=path.parent
    listing=dict(id='99001',title='Harbor',creator='Garden Company')
    confirmed=dict(id='99002',title='Harbor Crossing',creator='Sunrise Studio')
    with closing(sqlite3.connect(profile/'f95-catalogue.sqlite3')) as cat:
        cat.execute('CREATE TABLE IF NOT EXISTS listing(thread TEXT PRIMARY KEY,label TEXT,metadata TEXT,seen INTEGER)')
        for record in (listing,confirmed):
            cat.execute('INSERT OR REPLACE INTO listing VALUES(?,?,?,unixepoch())',
                [record['id'],record['title'].lower(),dump(dict(record,version='v1.2',tags=['Test']))])
        cat.commit()
    with closing(sqlite3.connect(path)) as db:
        for i in (1,2,3,4):
            inst,mid,folder,root,name,exe,raw=db.execute('SELECT i.id,i.media_id,i.path,i.root,i.title,i.launcher,o.details FROM installation i JOIN observation o ON i.id=o.installation WHERE i.title=?',[title(i)]).fetchone()
            d=json.loads(raw)
            db.execute('DELETE FROM provider_ref WHERE media_id=?',[mid])
            resource=f'{20000+i:024x}'
            db.execute("""UPDATE companion_change SET value=json_set(value,
                '$.media.workState','details-under-review','$.media.externalRefs',json('[]'),
                '$.verifiedProviders',json('[]')) WHERE resource=?""",[resource])
            key=hashlib.sha256(json.dumps([folder,name,exe,d.get('engine'),d.get('catalogTitleHint'),d['fileIdentity'],None],
                sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
            if i<3:
                decision=dict(reason='filename_match',thread=listing,candidates=[listing],queries=[])
                db.execute('INSERT INTO f95_lookup VALUES(?,?,?)',[inst,key,dump(decision)])
                db.execute('INSERT INTO local_thumbnail VALUES(?,?,?,?)',[inst,dump(['1',folder,root,'previous',d['fingerprint']]),art,'archived_title_screen'])
            if i==3:
                db.execute('INSERT INTO f95_confirmation VALUES(?,?,?)',[inst,key,dump(confirmed)])
                db.execute('INSERT INTO f95_thumbnail VALUES(?,?,unixepoch())',[confirmed['id'],art])
            if i==4:
                decision=dict(reason='no_title_candidate',thread=None,candidates=[listing,confirmed],queries=[])
                db.execute('INSERT INTO f95_lookup VALUES(?,?,?)',[inst,key,dump(decision)])
        db.commit()
    def unchanged():
        with closing(sqlite3.connect(path)) as conn:
            return {t:Counter(conn.execute('select * from '+t)) for t in
                ('companion_change','desktop_enrollment','f95_confirmation','f95_lookup','installation','personal','save_location','active_installation')}
    before=unchanged()
    with serving(cfg['port']) as site:
        site.offline=True
        with instance(home,cfg,site,build,reset=False) as (ui,child,t0,epoch):
            initial(ui,cfg['n'])
            finish(ui)
            def quick(key):
                return ui.evaluate("""(async()=>{const q=document.querySelector('select[aria-label="Quick view"]');
                    q.value="""+dump(key)+""";q.dispatchEvent(new Event('change',{bubbles:true}));
                    await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
                    return [q.value,q.selectedOptions[0]?.textContent,Array.from(document.querySelectorAll('.game-row .game-title strong'),n=>n.textContent.trim())]})()""")
            def click(text):
                return ui.evaluate("""(()=>{const b=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==="""+dump(text)+"""&&b.getClientRects().length&&!b.disabled);
                    if(!b)return false; b.click();return true})()""")
            states=evaluate(ui,"return db.media.reduce((a,g)=>(a[g.identity.state]=(a[g.identity.state]||0)+1,a),{})")
            out['evidenceStates']=states
            assert states.get('suggestion')==2 and states.get('confirmed')==cfg['n']-3,states
            key,label,_=quick('no-metadata')
            assert key=='no-metadata' and f"({cfg['n']-3})" in label,label
            for view,count,cards in [('metadata',3,2),('without-data',4,3),('missing-provider',3,2),('no-id',1,1),('review-match',2,1),('source-suggested',2,1)]:
                key,label,shown=quick(view)
                assert key==view and f'({count})' in label and len(shown)==cards,(key,label,shown)
            assert shown==['Harbor']
            assert ui.evaluate("document.querySelector('.game-row input[type=checkbox]').disabled")
            assert click('Show each release')
            wait(lambda:ui.evaluate("document.querySelectorAll('.game-row').length===2"),'expand two')
            assert click('Group related releases')
            wait(lambda:ui.evaluate("document.querySelectorAll('.game-row').length===1"),'collapse two')
            ui.evaluate('document.querySelector(".game-row .game-title").click()')
            wait(lambda:ui.evaluate("document.querySelector('.work-evidence')?.textContent.includes('Game archive')"),'package attribution')
            assert ui.evaluate("document.querySelector('.release-family .variants').children.length===2")
            assert ui.evaluate("document.querySelector('.work-evidence').textContent.includes('Suggestion awaiting confirmation')")
            assert ui.evaluate("document.querySelector('.game-details')?.textContent.includes('Review F95 match') && !document.querySelector('.game-details').textContent.includes('work ID is associated')")
            assert ui.evaluate("document.querySelector('.work-evidence').textContent.includes('F95 listing')")
            assert ui.evaluate("document.querySelector('.media-page .cover img').naturalWidth===80")
            assert click('Show separately in Library')
            wait(lambda:ui.evaluate("document.querySelector('.release-family')?.textContent.includes('Group in Library')"),'split locally')
            assert rows(path,"SELECT grouped FROM desktop_family_view")==[(0,)]
            assert click('Use automatic grouping')
            wait(lambda:rows(path,"SELECT count(*) FROM desktop_family_view")==[(0,)],'restore grouping')
            wait(lambda:ui.evaluate("!document.querySelector('.work-evidence button').disabled"),'settled')
            ui.evaluate("""(()=>{document.querySelector('.work-evidence details').open=true;
                const n=document.querySelector('.work-evidence input'); n.value='Local name';n.dispatchEvent(new Event('input',{bubbles:true}));})()""")
            assert click('Save title')
            wait(lambda:ui.evaluate("document.querySelector('.media-page h1')?.textContent.trim()==='Local name'"),'title override')
            assert click('Use automatic title')
            wait(lambda:ui.evaluate("document.querySelector('.media-page h1')?.textContent.trim()==='Harbor'"),'automatic title')
            assert ui.evaluate("document.querySelector('.media-page .cover img').naturalWidth===80")
            ui.evaluate('document.querySelector(".media-page > button").click()')
            wait(lambda:ui.evaluate("!document.querySelector('.media-page')"),'back')
            _,_,shown=quick('no-id')
            assert len(shown)==1
            ui.evaluate('document.querySelector(".game-row .game-title").click()')
            wait(lambda:ui.evaluate("document.querySelector('.game-details')?.textContent.includes('2 saved search results')"),'saved suggestions')
            assert unchanged()==before
            assert rows(path,"select count(*) from local_thumbnail where data is not null")==[(2,)]
            out['reversibleGrouping']=out['titleControls']=out['retainedPictures']=out['candidateDetails']=out['separateFilters']=True

def signal(home,event):
    f=home/'diag.ndjson'
    if not f.is_file():return False
    try:return any(json.loads(s).get('event')==event for s in f.read_text(encoding='utf8').splitlines() if s.endswith('}'))
    except (OSError,ValueError):return False

def remove_fixture_game(home,folder):
    assert home.name.startswith('omnilist-updater-startup-') and (home/'.benchmark').is_file()
    assert folder.resolve().is_relative_to((home/'games').resolve()) and folder.parent!=home/'games'
    assert not folder.is_symlink() and not folder.is_junction()
    if folder.exists():shutil.rmtree(folder)

def stall(home,cfg,build,out):
    assert build.startswith('diag')
    other=home/'games'/'Root0'/title(2001)
    assert not other.exists()
    path=restore(home,cfg)
    with serving(cfg['port']) as site:
        try:
            with instance(home,cfg,site,build,reset=False,extra={'OMNI_PERF_STALL':'1'}) as (ui,child,t0,epoch):
                elapsed=lambda:round((time.perf_counter_ns()-t0)/1e6,1)
                initial(ui,cfg['n'])
                wait(lambda:signal(home,'stallBegin'),'held drive')
                start=elapsed()
                game(home,2001,other)
                assert find(ui,4)
                out['searchDuringStall']=True
                assert evaluate(ui,"""const e=db.entries.find(e=>e.title==="""+dump(title(4))+""");
                    return window.__TAURI_INTERNALS__.invoke('library_action',{generation:db.accountGeneration,
                      request:{op:'launch',installation:e.id,wait:false}}).then(()=>true,()=>false)""")
                wait(lambda:(home/'launched.txt').is_file(),'marker')
                out['stallLaunchAfterMs']=round(elapsed()-start,1)
                wait(lambda:evaluate(ui,'return !!db.lastSync&&!db.syncFailed'), 'independent sync',7)
                out['stallSyncAfterMs']=round(elapsed()-start,1)
                wait(lambda:rows(path,'select count(*) from installation where title=? and available=1',title(2001))==[(1,)],'other root')
                out['stallAddedAfterMs']=round(elapsed()-start,1)
                assert not signal(home,'stallEnd'),out
                wait(lambda:signal(home,'stallEnd'),'released drive')
                finish(ui)
                assert rows(path,'select count(*) from installation where available=1')==[(cfg['n']+1,)]
                out['eightSecondStall']=True
        finally:remove_fixture_game(home,other)

def overflow(home,cfg,build,out):
    assert build.startswith('diag')
    root=home/'games'/'Root2'
    burst=root/'Diagnostic noise'
    added=root/title(2011)
    assert not added.exists() and not burst.exists()
    path=restore(home,cfg)
    with serving(cfg['port']) as site:
        try:
            with instance(home,cfg,site,build,reset=False,extra={'OMNI_PERF_OVERFLOW':'1'}) as (ui,child,t0,epoch):
                initial(ui,cfg['n'])
                wait(lambda:signal(home,'holdingWatch'),'held notification buffer')
                burst.mkdir()
                start=time.monotonic()
                for i in range(1200):
                    (burst/('file-aaaa-bbbb-cccc-dddd-eeee-'+str(i)+'.test')).write_bytes(b'x')
                game(home,2011,added)
                out['burstMs']=round(1000*(time.monotonic()-start),1)
                assert find(ui,1)
                # Both the main event loop and the final pre-commit check
                # consume lost notifications. Require an actual zero-byte
                # Windows completion, whichever recovery path saw it.
                wait(lambda:signal(home,'emptyBuffer'),'actual Windows overflow',10)
                out['windowsBufferOverflow']=True
                out['eventLoopDetectedLoss']=signal(home,'lostEvents')
                wait(lambda:rows(path,'select count(*) from installation where title=? and available=1',title(2011))==[(1,)],'overflow recovery',16)
                out['burstRecoveredMs']=round(1000*(time.monotonic()-start),1)
                wait(lambda:evaluate(ui,'return db.media.length==='+str(cfg['n']+1)), 'notification recovery')
                finish(ui)
                assert rows(path,'select count(*) from installation where available=1')==[(cfg['n']+1,)]
                assert ui.evaluate("""(async()=>{const el=document.querySelector('input[aria-label="Search titles and aliases"]');
                    el.value="""+dump(title(2011))+""";el.dispatchEvent(new Event('input',{bubbles:true}));
                    await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
                    return document.querySelector('.game-title strong')?.textContent.trim()==="""+dump(title(2011))+"})()")
                out['overflowRecovery']=True
        finally:
            remove_fixture_game(home,added)
            remove_fixture_game(home,burst)

def recovery(home,cfg,build,out):
    """Hold a Windows observer lock, lose another, and interrupt a managed move."""
    import msvcrt
    path=restore(home,cfg)
    assert path.resolve().is_relative_to(home/'data')
    target=home/'games'/'Root0'
    assert target.resolve().parent==home/'games' and not target.is_junction()
    def invoke(ui,op,**kwargs):
        req=dump(dict(op=op,**kwargs))
        return evaluate(ui,"""return window.__TAURI_INTERNALS__.invoke('library_action',
            {generation:db.accountGeneration,request:"""+req+"""}).then(result=>({ok:true,result}),e=>({ok:false,error:String(e)}))""")
    def mappings():
        return rows(path,"""SELECT i.id,i.media_id,i.path,i.available,i.launcher,p.rating,f.external_id,en.entity
             FROM installation i JOIN provider_ref f ON i.media_id=f.media_id
             JOIN personal p ON p.media_id=i.media_id JOIN desktop_enrollment en ON en.media=i.media_id ORDER BY i.id""")
    before=mappings()
    assert len(before)==cfg['n']
    names=[('fixture-active',2),('fixture-interrupted',3)]
    with closing(sqlite3.connect(path)) as conn:
        for sid,n in names:
            conn.execute("insert into session(id,installation,pid,state) select ?,id,?,'observing' from installation where title=?",
                        (sid,os.getpid(),title(n)))
        conn.commit()
    lockfile=path.parent/'observer-fixture-active.lock'
    def observed():
        return rows(path,"select id,state from session where id like 'fixture-%' order by id")
    def live():
        return observed()==[('fixture-active','observing'),('fixture-interrupted','observer lost')]
    container=None
    try:
        with serving(cfg['port']) as site,lockfile.open('xb+') as lease:
            site.offline=True
            lease.write(b'x');lease.flush();lease.seek(0)
            msvcrt.locking(lease.fileno(),msvcrt.LK_NBLCK,1)
            with instance(home,cfg,site,build,reset=False) as (ui,child,t0,epoch):
                initial(ui,cfg['n'])
                finish(ui)
                wait(live,'active and lost observers')
                assert find(ui,4)
                assert evaluate(ui,"return db.entries.filter(e=>e.observing).length===1")
                out['liveObserverRetained']=out['lostObserverRecognized']=True
                key=rows(path,'select id from installation where title=?',title(4))[0][0]
                stage=invoke(ui,'stage',installation=key,root=str(target))
                assert stage['ok'],stage.get('error','stage failed')[:130]
                op=stage['result']['operation']
                container=target/('OmniList-'+op)
                dest=Path(stage['result']['destination'].removeprefix('\\\\?\\'))
                assert container.resolve().parent==target and not container.is_junction()
                assert dest.resolve().is_relative_to(container.resolve()) and not dest.is_junction()
                (dest/'unexpected.test').write_text('fixture staging corruption',encoding='utf8')
                activate=invoke(ui,'activate',operation=op)
                assert not activate['ok'] and 'integrity verification failed' in activate.get('error',''),activate
                assert rows(path,'select status from managed where id=?',op)==[('ready',)]
                assert live() and before==mappings()
                out['failedMoveKeptOriginal']=True
            # Reopening while the observer lock is still held must preserve
            # both the original installation and its recoverable stage.
            with instance(home,cfg,site,build,reset=False) as (ui,child,t0,epoch):
                initial(ui,cfg['n'])
                finish(ui)
                assert find(ui,4) and before==mappings() and live()
                assert rows(path,'select status from managed where id=?',op)==[('ready',)]
                assert rows(path,'pragma integrity_check')==[('ok',)] and not rows(path,'pragma foreign_key_check')
                out['failedMoveReopened']=True
    finally:
        if container is not None:remove_fixture_game(home,container)
        lockfile.unlink(missing_ok=True)

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('build')
    parser.add_argument('tag')
    parser.add_argument('name')
    parser.add_argument('cases',nargs='+',choices=['scenario','authorization','unchanged','switch','delta','evidence','stall','overflow','recovery'])
    args=parser.parse_args()
    home,cfg=resolve(args.tag)
    assert args.tag.startswith('edge') and not cfg.get('rich')
    dest=BENCH/(args.name+'.json')
    assert not dest.exists() and dest.parent==BENCH
    out={}
    try:
        for case in args.cases:globals()[case](home,cfg,args.build,out)
        out['passed']=True
    finally:
        print(dump(out),flush=True)
        dest.write_text(dump(out),encoding='utf8')
