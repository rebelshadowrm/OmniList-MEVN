"""Cross-process WAL and rollback rehearsal on the generated profile only."""
from __future__ import annotations
import argparse
from contextlib import closing,contextmanager
import json
from pathlib import Path
from queue import Queue
import sqlite3
import subprocess
import tempfile
from threading import Thread
import time

from fixture import BENCH,dump,resolve,restore
from regression import evaluate,rows,wait
from restart_updates import (DIRTY,RATING,UI_ERRORS,VERSION,button,count_receipts,diagnostics,
    download,fixture_site,queue,reopen,start_work,verify_fixture)
from run import env_for
from restart_updates import instance

@contextmanager
def second_process(home,database,site,build):
    """The ordinary CLI holds a real second Library connection until told to exit."""
    exe=(BENCH/build/'omnilist.exe').resolve(strict=True)
    assert build.isalnum() and exe.is_relative_to(BENCH)
    assert database.name=='library.sqlite3' and database.resolve(strict=True).is_relative_to(home)
    assert (home/'.benchmark').is_file()
    cmd=[exe,'--stream','--data',database.parent,'--renpy-save-root',home/'data'/'RenPy']
    with subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
            text=True,encoding='utf8',env=env_for(home,0,site),creationflags=subprocess.CREATE_NO_WINDOW) as peer:
        replies=Queue()
        def read():
            for line in peer.stdout:
                replies.put(line)
        thread=Thread(target=read,daemon=True)
        thread.start()
        def inspect():
            peer.stdin.write(dump({'op':'diagnostics'})+'\n')
            peer.stdin.flush()
            reply=json.loads(replies.get(timeout=12))
            assert 'result' in reply,str(reply.get('error'))[:150]
            data=reply['result']
            assert data['databaseCheck']==['ok']
            return data
        try:
            yield peer,inspect
        finally:
            peer.stdin.close()
            try:
                peer.wait(timeout=4)
            except subprocess.TimeoutExpired:
                peer.kill()
                peer.wait(timeout=4)
            thread.join(2)
            assert peer.returncode==0

def copy_snapshot(home,src,dst):
    assert src.resolve(strict=True).is_relative_to(home) and dst.resolve().is_relative_to(home)
    assert src!=dst and src.name==dst.name=='library.sqlite3'
    # Use a separate reader, leaving the intentionally pinned transaction untouched.
    with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as conn, closing(sqlite3.connect(dst)) as target:
        end=time.monotonic()+15
        def limit(*_):
            assert time.monotonic()<end,'Online backup stalled'
        conn.backup(target,pages=512,progress=limit)
        assert target.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
        assert not target.execute('PRAGMA foreign_key_check').fetchall()

def trial(args,n):
    home,cfg=resolve(args.tag)
    db,startup=verify_fixture(home,cfg,args.masked)
    before=count_receipts()
    count=rows(db,'SELECT count(*) FROM installation')[0][0]
    first_mode=rows(db,'PRAGMA journal_mode')[0][0]
    revision=rows(db,'SELECT max(revision) FROM companion_change')[0][0]+1
    rating=round(8.1+n%8/10,1)
    result=dict(run=n+1,copies=count,initialJournal=first_mode)
    sentinels={p:p.read_bytes() for p in (home/'games').rglob('*.save')}
    with tempfile.TemporaryDirectory(prefix='wal-recovery-',dir=home) as scratch, fixture_site(cfg,rating,revision) as site:
        snapshot=Path(scratch)/'library.sqlite3'
        compatibility=Path(scratch)/'previous-version'/'library.sqlite3'
        compatibility.parent.mkdir()
        # Keep both app processes alive on the exact same physical DB, one available for
        # readbacks throughout the first write, snapshot, installer handoff and exit.
        with instance(home,cfg,site,args.build) as (ui,child):
            start_work(ui,site,None)
            with second_process(home,db,site,args.build) as (peer,inspect):
                native=inspect()
                assert native['installations']==count
                assert native['storageWrites']['pid']==peer.pid
                assert native['storageWrites']['journal']=='wal'
                result['readerPid']=peer.pid
                result['writerPid']=diagnostics(ui)['pid']
                assert result['writerPid']!=peer.pid
                with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as pinned:
                    pinned.execute('BEGIN')
                    assert pinned.execute('SELECT count(*) FROM desktop_history_migration').fetchone()==(0,)
                    ui.input(RATING,str(rating))
                    wait(lambda:ui.evaluate(DIRTY),'unsaved input')
                    assert button(ui,'Save rating')
                    _,key,media,_=wait(lambda:queue(db,rating),'rating committed to WAL',4)
                    wait(lambda:not ui.evaluate(DIRTY),'database receipt')
                    assert not site.posts
                    assert pinned.execute('SELECT count(*) FROM desktop_history_migration').fetchone()==(0,)
                    wal=db.with_name(db.name+'-wal')
                    result['walBytes']=wal.stat().st_size
                    assert result['walBytes']>32
                    # Demonstrate that a raw copy of the main file would omit a recent edit.
                    # This read-only handle ignores WAL and is never used for recovery.
                    with closing(sqlite3.connect(db.as_uri()+'?mode=ro&immutable=1',uri=True)) as bare:
                        assert bare.execute('SELECT count(*) FROM desktop_history_migration').fetchone()==(0,)
                    result['bareFileHasPendingEdit']=False
                    copy_snapshot(home,db,snapshot)
                    assert queue(snapshot,rating)[1]==key and queue(snapshot,rating)[0] is None
                    result['backupHasPendingEdit']=True
                    assert inspect()['installations']==count and not ui.evaluate(UI_ERRORS)['locked']
                    result['version']=download(ui,site)
                    started=time.monotonic()
                    assert button(ui,'Restart and install')
                    assert child.wait(timeout=5)==0
                    result['restartMs']=round((time.monotonic()-started)*1000,1)
                    assert result['restartMs']<2000
                    wait(lambda:count_receipts()==before+1,'signed receipt')
                    assert json.loads(startup.read_text())['expectedVersion']==VERSION
                    assert inspect()['installations']==count
                    assert not site.release.is_set() and not site.late and not site.posts
                    result['readerSurvived']=True
        # This is a disposable copy of the snapshot. No older version opens the
        # active DB and no restore happens until all original connections are shut.
        copy_snapshot(home,snapshot,compatibility)
        with second_process(home,compatibility,site,args.previous) as (peer,inspect):
            old=inspect()
            assert old['installations']==count
            result['previousCliCrateVersion']=old['appVersion']
        assert queue(compatibility,rating)[1]==key
        assert not rows(compatibility,'PRAGMA foreign_key_check')
        # Rehearse rolling back the GUI, too. The CLI's crate version does
        # not identify Tauri's packaged release, so use its own status command.
        assert restore(home,cfg)==db and not queue(db,rating)
        copy_snapshot(home,compatibility,db)
        with instance(home,cfg,site,args.previous) as (ui,child):
            wait(lambda:evaluate(ui,'return !!db?.loaded && !!db.accountGeneration'),'rollback startup')
            result['previousVersion']=ui.evaluate("window.__TAURI_INTERNALS__.invoke('app_update_status').then(r=>r.currentVersion)")
            assert result['previousVersion']!=result['version']
            assert queue(db,rating)[1]==key and not ui.evaluate(UI_ERRORS)['locked']
            assert rows(db,'SELECT count(*) FROM installation')==[(count,)] and not site.posts
        result['previousReadCheck']='ok'
        assert restore(home,cfg)==db and not queue(db,rating)
        copy_snapshot(home,snapshot,db)
        assert rows(db,'SELECT count(*) FROM installation')==[(count,)]
        assert queue(db,rating)[1]==key and not site.posts
        result.update(reopen(home,cfg,site,db,args.build,key,media))
        assert all(p.read_bytes()==data for p,data in sentinels.items())
        assert site.transfers==site.posts==1 and not site.invalid
        result.update(verifiedEdits=site.posts,transfers=site.transfers,restoredCheck='ok',savesVerified=len(sentinels))
    return result

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build')
    parser.add_argument('--previous',default='baseline')
    parser.add_argument('--tag',default='restart')
    parser.add_argument('--masked',type=Path)
    parser.add_argument('--reps',type=int,default=1)
    parser.add_argument('--output',type=Path)
    args=parser.parse_args()
    out=[]
    for n in range(args.reps):
        out.append(trial(args,n))
        print(dump(out[-1]),flush=True)
    if args.output:
        with args.output.open('x',encoding='utf8') as f:
            json.dump(out,f,indent=2)
            f.write('\n')

if __name__=='__main__':main()
