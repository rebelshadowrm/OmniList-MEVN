"""Exercise updater handoff, overlapping work and a durable edit on a hidden Windows desktop.

Only generated test profiles are accepted. prepare_restart.py supplies a separately
signed marker program which writes a test receipt instead of installing anything.
Use 'fixture.py restart 18' with the same OMNI_BENCH_DIR before running this.
"""
from __future__ import annotations
import argparse
from contextlib import closing,contextmanager
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import socket
import threading
import time
from urllib.parse import urlsplit

from fixture import BENCH,USER,dump,game,resolve,restore,title
from regression import evaluate,find,remove_fixture_game,rows,wait
from run import attach,desktop_process,env_for
from site_stub import Handler,serving

if not __debug__ or not os.environ.get('OMNI_BENCH_DIR'):
    raise RuntimeError('Run in the dedicated fixture folder with assertions enabled.')

VERSION='1.0.1'
MARKER=BENCH/'handoff'/'handoff.txt'
RESOURCE=f'{20000:024x}'
ENTITY=f'{30000:024x}'
UPDATE_READY="""[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Restart and install'&&!b.disabled)"""
DIRTY="""!!document.querySelector('[data-unsaved-edit="true"]')"""
RATING='form.settings-form input[type=number][step="0.1"]'
UI_ERRORS=r"""(() => {
  const db=document.getElementById('app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('library');
  const text=[db?.message,db?.linkHint,db?.linkSummary,document.body.innerText,...(window.testErrors||[])].join(' ');
  return {locked:/database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(text),
          timedOut:text.includes('Wait for the active library operation to finish.'),edits:db?.media.find(m=>m.title==='Harbor AAA Adventure')?.pendingEdits?.length||0};
})()"""

@contextmanager
def instance(home,cfg,site,build):
    """Use the startup fixture's isolation without imposing a launch speed cutoff.

    These trials replace the synthetic binary for rollback. Cold-file antivirus
    work is allowed to take longer than a timing sample's validity threshold.
    """
    assert home.name.startswith('omnilist-updater-startup-') and (home/'.benchmark').is_file()
    assert build.replace('-','').isalnum()
    exe=(BENCH/build/'omnilist-desktop.exe').resolve(strict=True)
    app=home/'app'/exe.name
    assert exe.is_relative_to(BENCH) and app.resolve().is_relative_to(home/'app')
    if not app.exists() or app.stat().st_mtime_ns!=exe.stat().st_mtime_ns:
        shutil.copy2(exe,app)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=sock.getsockname()[1]
    cmd=[app,'--data',home/'data','--update-pilot',site.origin+'/latest.json']
    site.events.clear()
    site.count=cfg['n'] if cfg.get('rich') else 0
    with desktop_process(cmd,env_for(home,port,site)) as child:
        ui=attach(port,child)
        try:
            yield ui,child
        finally:
            ui.socket.close()

def count_receipts():
    return MARKER.read_text(encoding='ascii').count('ok') if MARKER.is_file() else 0

class PilotHandler(Handler):
    def respond(self,body,status=200):
        if not isinstance(body,bytes):body=json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Content-Type','application/json' if body[:1]==b'{' else 'application/octet-stream')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        site=self.server
        path=urlsplit(self.path).path
        if path=='/latest.json':
            return self.respond({'version':VERSION,'platforms':{'windows-x86_64':{
                'url':site.origin+'/pilot-setup.exe','signature':site.signature}}})
        if path=='/pilot-setup.exe':
            site.transfers+=1
            site.download.set()
            site.allow_download.wait(12)
            return self.respond(site.package)
        if path=='/api/companion/v1/sync':
            site.stalled.set()
            if not site.release.wait(35):
                site.late=True
        return Handler.do_GET(self)

    def do_POST(self):
        site=self.server
        if urlsplit(self.path).path!='/api/companion/v1/imports':
            return Handler.do_POST(self)
        data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        entry=data['rows'][0]
        # Do not implement any other provider or write operations in this fixture.
        if (len(data['rows'])!=1 or data['existing']!='update' or entry['trackingId']!=RESOURCE
            or entry['media']['id']!=ENTITY or entry['baseRevision']!=1
            or entry['patch']!={'rating':site.rating} or not self.headers.get('Idempotency-Key')):
            site.invalid=True
            return self.respond({'error':'invalid_fixture_submission'},409)
        site.posts+=1
        revision=site.revision
        change=dict(type='tracking',id=RESOURCE,revision=revision,deleted=False)
        site.changes=[dict(change,value=dict(media=dict(id=ENTITY,title=title(0),kind='GAME',
            provisional=False,workState='identified',externalRefs=[dict(domain='GAME',provider='F95',externalId='30000')]),
            status='planning',rating=site.rating,following=False))]
        site.revised=[dict(change,value=dict(mediaId=ENTITY,trackingId=RESOURCE,trackingRevision=revision,
            tracking=dict(status='planning',lastPlayedVersion=None,installedVersion=dict(value='1.2'),visibility='public')))]
        site.accepted.set()
        site.ack.wait(15)
        self.respond({'results':[{'row':0,'state':'saved','outcome':{'saved':{
            'trackingId':RESOURCE,'mediaId':ENTITY,'trackingRevision':revision}},
            'acceptedEventKeys':[],'skippedEventKeys':[]}]})

@contextmanager
def fixture_site(cfg,rating,revision):
    with serving(cfg['port']) as site:
        site.RequestHandlerClass=PilotHandler
        site.rating=rating
        site.revision=revision
        site.stalled,site.release,site.download,site.allow_download,site.accepted,site.ack=[threading.Event() for _ in range(6)]
        site.transfers=site.posts=0
        site.invalid=site.late=False
        site.package=(BENCH/'handoff/pilot-setup.exe').read_bytes()
        site.signature=(BENCH/'handoff/pilot-setup.exe.sig').read_text(encoding='utf8').strip()
        try:yield site
        finally:
            site.allow_download.set()
            site.ack.set()
            site.release.set()

def verify_fixture(home,cfg,masked):
    db=restore(home,cfg)
    if masked:
        assert masked.resolve().parent==BENCH and masked.suffix=='.db'
        shutil.copyfile(masked,db)
    origin='http://127.0.0.1:%d/'%cfg['port']
    assert hashlib.sha256((origin+'\0'+USER).encode()).hexdigest()==cfg['owner']
    locations=rows(db,"""SELECT path FROM root UNION SELECT path FROM installation
        UNION SELECT root FROM installation UNION SELECT path FROM save_location""")
    games=(home/'games').resolve(strict=True)
    assert games==home/'games'
    for value, in locations:
        path=Path(value.removeprefix('\\\\?\\'))
        assert path.is_relative_to(games) and '..' not in path.parts
        assert path.resolve().is_relative_to(games)
    for value, in rows(db,"SELECT launcher FROM installation WHERE launcher IS NOT NULL"):
        path=Path(value.removeprefix('\\\\?\\'))
        assert (not path.anchor or path.is_relative_to(games)) and '..' not in path.parts
    assert rows(db,'SELECT DISTINCT origin,account FROM companion_change')==[(origin,USER)]
    assert rows(db,'select count(*) from desktop_history_migration')==[(0,)]
    assert not (home/'app'/'omnilist-f95-worker.exe').exists()
    startup=home/'data'/'desktop-update-startup.json'
    if startup.exists():
        assert startup.resolve().parent==home/'data' and not startup.is_symlink()
        startup.unlink()
    return db,startup

def queue(db,rating):
    result=rows(db,"""SELECT h.verified_revision, h.key, h.media, json_extract(h.body,'$.patch.rating')
             FROM desktop_history_migration h JOIN desktop_write_state w USING(key)""")
    if not result:return None
    assert len(result)==1 and result[0][3]==rating, 'Expected one durable edit'
    return result[0]

def open_updates(ui):
    # Pilot builds omit the native menu. Emit the same application event so
    # the detail page, search and pending edit stay mounted behind the dialog.
    ui.evaluate("window.__TAURI_INTERNALS__.invoke('plugin:event|emit',{event:'show-desktop-updates',payload:null})")
    wait(lambda:ui.evaluate("document.querySelector('dialog[open]')?.textContent.includes('Current version')"),'Desktop update menu')

def button(ui,label):
    return ui.evaluate("""(()=>{
       const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==="""+dump(label)+""");
       if(!b||b.disabled||!b.getClientRects().length)return false;
       b.click();return true
    })()""")

def signals(home,name):
    file=home/name
    return file.stat().st_size if file.exists() else 0

@contextmanager
def simulate_helper(home,site,enabled):
    if not enabled:
        yield None
        return
    source=BENCH/'restart-helper.exe'
    dest=home/'app'/'omnilist-f95-worker.exe'
    assert source.is_file() and dest.resolve().is_relative_to(home) and not dest.exists()
    starts=signals(home,'helper-started')
    stops=signals(home,'helper-stopped')
    shutil.copy2(source,dest)
    site.release.set()
    try:
        yield (home,starts,stops)
        assert signals(home,'helper-started')==starts+1
        assert signals(home,'helper-stopped')==stops+1
    finally:
        assert dest.resolve().is_relative_to(home) and dest.read_bytes()==source.read_bytes()
        # The stub can finish after its owner has closed the input pipe.
        for attempt in range(30):
            try:
                dest.unlink()
                break
            except PermissionError:
                if attempt==29:raise
                time.sleep(.1)

def start_work(ui,site,helper):
    wait(lambda:evaluate(ui,"return db?.loaded&&!!db.accountGeneration&&db.entries.length>=18"),'returning library')
    if helper:
        home,starts,stops=helper
        evaluate(ui,"""const generation=db.accountGeneration;
            window.simulated='running';
            void window.__TAURI_INTERNALS__.invoke('f95_start',{
                generation,scan:false,retry:false,watched:true,automatic:false
            }).then(()=>window.simulated='done',e=>window.simulated=String(e));""")
        wait(lambda:signals(home,'helper-started')>starts or ui.evaluate("window.simulated!=='running'"),'stub helper start')
        assert signals(home,'helper-started')==starts+1,ui.evaluate("window.simulated")
        site.stalled.clear()
        site.release.clear()
        evaluate(ui,"""const generation=db.accountGeneration;
            void window.__TAURI_INTERNALS__.invoke('library_action',{
                generation,request:{op:'desktop_sync',generation,scan:false,enroll:false}
            }).catch(()=>{});""")
    # A timed-out request must not be mistaken for a safe handoff.
    if not site.stalled.wait(5):
        evaluate(ui,"void db.syncAccount(false)")
    assert site.stalled.wait(6),'No active sync'
    evaluate(ui,"""window.testErrors=[];window.completed=0;

        const generation=db.accountGeneration,invoke=window.__TAURI_INTERNALS__.invoke;
        const call=request=>invoke('library_action',{request,generation}).catch(e=>window.testErrors.push(request.op+' '+String(e))).finally(()=>window.completed++);
        void call({op:'desktop_sync',generation,scan:false,enroll:false});
        void call({op:'desktop_sync',generation,scan:false,enroll:false});
        void call({op:'desktop_link_initial',compare_catalog:false});
        void call({op:'library_summary'}).then(()=>window.refreshed=true);
        void db.refresh(false).catch(e=>window.testErrors.push(String(e)));
    """)
    wait(lambda:find(ui,0),'rendered search while waiting for sync')
    ui.evaluate('document.querySelector(".game-row .game-title").click()')
    wait(lambda:ui.evaluate("!!document.querySelector('button.play') && !!document.querySelector("+dump(RATING)+")"),'detail while waiting for sync')
    wait(lambda:ui.evaluate('!!window.refreshed'),'refresh')
    assert not ui.evaluate(UI_ERRORS)['locked']

def download(ui,site,remount=False):
    open_updates(ui)
    assert button(ui,'Check for updates')
    wait(lambda:button(ui,'Download update'),'verified update offer')
    assert site.download.wait(6)
    # The verified download must not trigger a restart or a second transfer.
    assert not ui.evaluate(UPDATE_READY)
    if remount:
        assert ui.evaluate("""(() => {
            const close=document.querySelector('.desktop-updates-dialog[open] > button')
            if (!close || close.disabled) return false
            close.click()
            return true
        })()""")
        wait(lambda:ui.evaluate("!document.querySelector('.desktop-updates-dialog section')"),'download panel unmounted')
        open_updates(ui)
    site.allow_download.set()
    wait(lambda:ui.evaluate(UPDATE_READY),'verified staged update')
    status=ui.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status')")
    assert status['offer']['downloaded'] and site.transfers==1
    assert ui.evaluate("""window.__TAURI_INTERNALS__.invoke('install_app_update',
        {token:"""+dump(status['offer']['token'])+""",approved:false}).then(()=>false,e=>String(e).includes('Confirm'))""")
    assert not ui.evaluate(UI_ERRORS)['locked']
    return status['currentVersion']

def reopen(home,cfg,site,db,build,key,media):
    site.release.set()
    site.ack.set()
    was_pending=queue(db,site.rating)[0] is None
    started=time.monotonic()
    with instance(home,cfg,site,build) as (ui,child):
        wait(lambda:evaluate(ui,'return !!db?.loaded && !!db.accountGeneration'), 'reopened saved library')
        assert queue(db,site.rating)[1]==key
        # Reuse the pending edit's exact key. Retry checks owner state first.
        def deliver():
            return evaluate(ui,"""return window.__TAURI_INTERNALS__.invoke('library_action',{
                generation:db.accountGeneration,request:{op:'desktop_pending_write',media:"""+dump(media)+""",key:"""+dump(key)+""",discard:false}
              }).then(r=>r.verifiedRevision,e=>String(e))""")
        # The application must resume by itself before testing explicit replay.
        if was_pending:
            try:
                wait(lambda:queue(db,site.rating)[0]==site.revision,'automatic edit recovery',25)
            except AssertionError:
                print('Recovery',evaluate(ui,"return [db.message,db.linkHint,db.syncing,db.validating,db.validationAt,db.startupPending,db.busy,db.updatePending,db.linking]"),
                    rows(db,'SELECT state,next_at,attempts FROM desktop_write_state'),
                    [e['event'] for e in site.events[-12:]],ui.evaluate(UI_ERRORS),flush=True)
                raise
        verified=round((time.monotonic()-started)*1000,1)
        assert deliver()==site.revision
        assert queue(db,site.rating)[0]==site.revision
        assert rows(db,"SELECT json_extract(value,'$.rating') FROM companion_change WHERE resource=?",RESOURCE)==[(site.rating,)]
        assert not ui.evaluate(UI_ERRORS)['locked']
        assert not site.invalid and site.posts==1
        assert rows(db,'PRAGMA integrity_check')==[('ok',)] and not rows(db,'PRAGMA foreign_key_check')
        result={'automaticVerificationMs':verified} if was_pending else {'reopenedReceipt':True}
        status=ui.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status')")
        assert status['lastStartup']['expectedVersion']==VERSION
        result['reopenedVersion']=status['currentVersion']
        result['startupReceipt']=status['lastStartup']['state']
        assert result['startupReceipt']==('verified' if status['currentVersion']==VERSION else 'pending')
        return result


def diagnostics(ui):
    data=evaluate(ui,"""return window.__TAURI_INTERNALS__.invoke('library_action',{
      generation:db.accountGeneration,request:{op:'diagnostics'}
    }).then(r=>({...r.storageWrites,version:r.appVersion}),e=>String(e))""")
    assert isinstance(data,dict) and data.get('journal')=='wal',str(data)[:123]
    recent=data['recent']
    return dict(pid=data['pid'],journal=data['journal'],queued=data['queued'],version=data['version'],
                outcomes=dict(Counter(r['outcome'] for r in recent)),
                busy=sum(1 for r in recent if (r.get('sqlite') or 0)&255 in (5,6)),
                overlap=sum(1 for r in recent if r.get('competing')),
                maxQueueUs=max((r.get('queueUs',0) for r in recent),default=0),
                maxTransactionUs=max((r.get('transactionUs',0) for r in recent),default=0),
                lastFailure=next((r for r in reversed(recent) if r.get('sqlite')),None))

def verify_watcher(home,db,ui):
    """New synthetic files, detected *after* a failed install has unpaused jobs."""
    wait(lambda:evaluate(ui,'return !db.updatePending && db.backgroundReady'),'resumed background jobs')
    n=6903
    folder=home/'games'/'Root0'/title(n)
    assert not folder.exists() and folder.resolve().is_relative_to(home/'games')
    assert not rows(db,'SELECT 1 FROM installation WHERE title=?',title(n))
    start=time.monotonic()
    try:
        game(home,n,folder)
        wait(lambda:rows(db,'SELECT count(*) FROM installation WHERE title=? AND available=1',title(n))==[(1,)],
             'automatic folder detection after failed restart',11)
        assert not ui.evaluate(UI_ERRORS)['locked']
        return round((time.monotonic()-start)*1000,1)
    finally:
        remove_fixture_game(home,folder)

def verify_failure(home,db,ui,site):
    """Force a competing process to keep the synthetic library reserved."""
    assert db.resolve().is_relative_to(home/'data')
    assert queue(db,site.rating) is None
    with closing(sqlite3.connect(db,timeout=2)) as competing:
        competing.execute('BEGIN IMMEDIATE')
        start=time.monotonic()
        assert button(ui,'Save rating')
        wait(lambda:ui.evaluate("document.body.innerText.includes('Your change was not saved')"),
             'specific retryable lock message',6)
        ms=round((time.monotonic()-start)*1000,1)
        assert ui.evaluate(DIRTY) and float(ui.evaluate("document.querySelector("+dump(RATING)+").value"))==site.rating
        assert not site.posts and not queue(db,site.rating)
        competing.rollback()
    return ms

def verify_dirty(ui,site,startup):
    assert ui.evaluate(DIRTY)
    assert button(ui,'Restart and install')
    wait(lambda:ui.evaluate("document.body.innerText.includes('Save or discard your unsaved game changes')"),'unsaved edit warning',3)
    assert ui.evaluate(UPDATE_READY) and not startup.exists()
    ui.evaluate("document.querySelector('dialog[open]').close()")
    wait(lambda:ui.evaluate("!document.querySelector('.desktop-updates-dialog section')"),'dialog closed')
    assert ui.evaluate(DIRTY) and float(ui.evaluate("document.querySelector("+dump(RATING)+").value"))==site.rating
    assert button(ui,'Save rating')

def verify_blocker(ui,site,db,startup,legacy=False,pressure=0):
    """Old-style immediate submission has not yet handed off at a durable boundary."""
    evaluate(ui,"""const generation=db.accountGeneration;
        const m=db.media.find(m=>m.title==='Harbor AAA Adventure');
        window.pendingImmediate='in progress';
        void window.__TAURI_INTERNALS__.invoke('library_action',{generation,request:{
            op:'desktop_tracking',media:m.id,rating:"""+dump(site.rating)+""",
            reviewed_revision:m.accountRevision,queue_only:false
        }}).then(()=>window.pendingImmediate='accepted',e=>window.pendingImmediate=String(e))""")
    time.sleep(.15)
    assert ui.evaluate("window.pendingImmediate")== "in progress"
    start=time.monotonic()
    assert button(ui,'Restart and install')
    if legacy:
        wait(lambda:ui.evaluate(UI_ERRORS)['timedOut'],'legacy timeout',5)
    else:
        wait(lambda:ui.evaluate("document.body.innerText.includes('Waiting for Desktop to finish saving your edit')"),'named waiting status',1.9)
        assert ui.evaluate("""(() => {
            const modal=document.querySelector('.desktop-updates-dialog[open]')
            return modal?.querySelector(':scope > button')?.disabled &&
                !modal.dispatchEvent(new Event('cancel',{cancelable:true}))
        })()"""), 'Update approval should hold the modal until it succeeds or fails'
        wait(lambda:ui.evaluate("document.body.innerText.includes('Desktop is still saving your edit')"),'specific reason at timeout',4)
        wait(lambda:ui.evaluate("!document.querySelector('.desktop-updates-dialog[open] > button')?.disabled"),'dialog resumed')
    elapsed=round((time.monotonic()-start)*1000,1)
    assert 1850<=elapsed<3500 and not startup.exists()
    assert ui.evaluate(UPDATE_READY)
    if pressure:
        # One additional writer using the same local-title IPC as the UI.
        # There is never more than one pending local edit in this series.
        evaluate(ui,"""const generation=db.accountGeneration;
            const m=db.media.find(m=>m.title==='Harbor AAB Adventure');
            window.savedLocal=0;
            void (async()=>{
                for(let i=0;i<"""+dump(pressure)+""";i++){
                    try {
                      await window.__TAURI_INTERNALS__.invoke('library_action',{generation,request:{
                        op:'library_title',media:m.id,title:'Test edition '+i
                      }});
                      window.savedLocal++;
                    } catch(e){window.testErrors.push('library_title '+String(e))}
                }
                window.doneLocal=true;
            })();
        """)
    site.release.set()
    site.ack.set()
    pending=wait(lambda:ui.evaluate("window.pendingImmediate!=='in progress' && window.pendingImmediate"),'accepted direct edit',24)
    wait(lambda:ui.evaluate("window.completed>=4"),'queued requests finishing',20)
    if pressure:
        wait(lambda:ui.evaluate("window.doneLocal"),'all local writes complete',20)
        if not legacy:
            assert ui.evaluate("window.savedLocal")==pressure
            assert rows(db,'select count(*) from desktop_title where title=?','Test edition '+str(pressure-1))==[(1,)]
    if legacy:
        return elapsed,pending=='accepted'
    assert pending=='accepted',str(pending)[:100]
    assert queue(db,site.rating)[0]==site.revision and site.posts==1
    assert not ui.evaluate(UI_ERRORS)['locked']
    return elapsed

def verify_rollback(ui,site,startup):
    # An unusable receipt path must cancel preparation, leave the offer staged
    # and reopen the native admission gate. Only the fixture's empty directory
    # is removed after the injected failure.
    assert startup.name=='desktop-update-startup.json' and not startup.exists()
    startup.mkdir()
    try:
        assert button(ui,'Restart and install')
        wait(lambda:ui.evaluate("document.body.innerText.includes('Could not record the app update')"),'reported receipt failure')
        assert ui.evaluate(UPDATE_READY) and site.transfers==1
        assert evaluate(ui,"""return window.__TAURI_INTERNALS__.invoke('library_action',{
            generation:db.accountGeneration,request:{op:'library_summary',media:[db.media[0].id]}
        }).then(()=>true,()=>false)""")
    finally:
        startup.rmdir()

def attempt(args,iteration):
    home,cfg=resolve(args.tag)
    db,startup=verify_fixture(home,cfg,args.masked)
    revision=rows(db,'SELECT max(revision) FROM companion_change')[0][0]+1
    rating=round(7.1+iteration%8/10,1)
    sentinels={p:p.read_bytes() for p in (home/'games').rglob('*.save')}
    before=count_receipts()
    result={'run':iteration+1,'copies':rows(db,'select count(*) from installation')[0][0]}
    if args.coincident_edits:
        result['localEditRequests']=args.coincident_edits
    with fixture_site(cfg,rating,revision) as site, simulate_helper(home,site,args.slow_helper) as helper:
        with instance(home,cfg,site,args.build) as (ui,child):
            try:
                start_work(ui,site,helper)
                result['saveEnabled']=ui.evaluate("""[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Save rating'&&!b.disabled)""")
                if args.mode in ('edit','lost','dirty','retry'):
                    assert result['saveEnabled'],'Save rating disabled during sync'
                    ui.input(RATING,str(rating))
                    wait(lambda:ui.evaluate(DIRTY),'unsaved edit marker')
                    if args.mode=='retry':
                        result['forcedWriterFailureMs']=verify_failure(home,db,ui,site)
                        result['draftPreserved']=True
                    if args.mode=='dirty':
                        result['version']=download(ui,site,remount=True)
                        result['stagedAfterPanelClosed']=True
                        verify_dirty(ui,site,startup)
                        result['draftPreserved']=True
                    else:
                        start=time.monotonic()
                        assert button(ui,'Save rating')
                    _,key,media,_=wait(lambda:queue(db,rating),'local edit commit',4)
                    if args.mode!='dirty':
                        result['editMs']=round((time.monotonic()-start)*1000,1)
                        assert result['editMs']<3000
                    wait(lambda:not ui.evaluate(DIRTY),'save confirmation',5)
                if args.mode=='dirty':
                    open_updates(ui)
                    wait(lambda:ui.evaluate(UPDATE_READY),'retained offer after reopening update menu')
                else:
                    result['version']=download(ui,site)
                assert not startup.exists() and before==count_receipts()
                if helper:
                    assert signals(home,'helper-stopped')==helper[2]
                    result['helperActiveAtRestart']=True
                if args.mode=='legacy':
                    result['timedOutMs'],result['directEditAccepted']=verify_blocker(ui,site,db,startup,True,args.coincident_edits)
                    result['locked']=ui.evaluate(UI_ERRORS)['locked']
                    result['directOutcome']=ui.evaluate("window.pendingImmediate?.split(String.fromCharCode(10))[0]?.slice(0,165)")
                    result['posts']=site.posts
                    result['acceptedLocal']=ui.evaluate("window.savedLocal||0")
                    result['errors']=evaluate(ui,"return [db.message,db.linkHint,window.pendingImmediate,...(window.testErrors||[])].map(String).filter(s=>/database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(s)).map(s=>s.slice(0,125))")
                    assert not startup.exists() and site.transfers==1 and child.poll() is None
                    return result
                if args.mode=='blocker':
                    result['protectedMs']=verify_blocker(ui,site,db,startup,False,args.coincident_edits)
                    _,key,media,_=queue(db,rating)
                    result['directEditAccepted']=True
                    result['acceptedLocal']=ui.evaluate("window.savedLocal||0")
                if args.mode=='rollback':
                    verify_rollback(ui,site,startup)
                    result['admissionRestored']=True
                    result['newGameDetectedMs']=verify_watcher(home,db,ui)
                if args.mode=='lost':
                    site.release.set()
                    assert site.accepted.wait(14),'Website never received the accepted local edit'
                    assert not site.ack.is_set()
                result['locked']=ui.evaluate(UI_ERRORS)['locked']
                assert not result['locked']
                result['transfers']=site.transfers
                if args.mode in ('edit','blocker','lost','dirty','rollback','retry'):
                    result['writes']=diagnostics(ui)
                    assert result['writes']['version']==result['version'],'Misleading version in GUI diagnostics'
                    if args.mode=='retry':
                        failure=result['writes']['lastFailure']
                        assert failure and failure['operation']=='account_edit' and failure['outcome']=='begin-failed'
                        assert failure['sqlite']&255 in (5,6)
                    else:
                        assert not result['writes']['busy']
                start=time.monotonic()
                assert button(ui,'Restart and install')
                if args.mode=='baseline':
                    wait(lambda:ui.evaluate(UI_ERRORS)['timedOut'],'legacy restart timeout',5)
                    result['timedOutMs']=round((time.monotonic()-start)*1000,1)
                    assert not startup.exists() and child.poll() is None and before==count_receipts()
                else:
                    assert child.wait(timeout=5)==0
                    result['restartMs']=round((time.monotonic()-start)*1000,1)
                    assert result['restartMs']<2000
                    assert json.loads(startup.read_text())=={'previousVersion':result['version'],'expectedVersion':VERSION,'state':'pending'}
                    wait(lambda:count_receipts()==before+1,'receipt writer',12)
                    if helper:
                        assert signals(home,'helper-stopped')==helper[2]+1
                        result['helperCancelled']=True
                assert not site.late and site.transfers==1
                if args.mode not in ('lost','blocker'):assert not site.release.is_set()
            except Exception:
                if child.poll() is None:
                    print('Fixture diagnostic',ui.evaluate(UI_ERRORS),
                          evaluate(ui,"return [db.message,db.linkHint,db.linkSummary,window.pendingImmediate,...(window.testErrors||[])].map(m=>String(m).slice(0,250))"),
                          [e['event'] for e in site.events[-12:]],
                          ui.evaluate("[document.querySelector('dialog[open] [role=status]')?.textContent,document.querySelector('.rail-foot')?.innerText?.slice(0,155)]"),flush=True)
                raise
        if args.mode in ('edit','lost','dirty','blocker','retry'):
            assert queue(db,rating)[1]==key
            result.update(reopen(home,cfg,site,db,args.reopen or args.build,key,media))
            result['verifiedEdits']=site.posts
        assert all(p.read_bytes()==data for p,data in sentinels.items())
        return result

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode',choices=['baseline','gate','edit','blocker','rollback','lost','legacy','dirty','retry'])
    parser.add_argument('build')
    parser.add_argument('--tag',default='restart')
    parser.add_argument('--reopen')
    parser.add_argument('--masked',type=Path)
    parser.add_argument('--slow-helper',action='store_true')
    parser.add_argument('--coincident-edits',type=int,default=0)
    parser.add_argument('--reps',type=int,default=1)
    parser.add_argument('--output',type=Path)
    args=parser.parse_args()
    assert args.reps>0 and args.coincident_edits>=0
    records=[]
    for i in range(args.reps):
        outcome=attempt(args,i)
        print(dump(outcome),flush=True)
        records.append(outcome)
    if args.output:
        with args.output.open('x',encoding='utf8') as f:
            json.dump(records,f,indent=2)
            f.write('\n')
if __name__=='__main__':main()
