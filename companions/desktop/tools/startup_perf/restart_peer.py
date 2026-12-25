"""Relaunch the lab Desktop for one active, edited profile. No shared interactive desktop."""
import argparse,json,time
from pathlib import Path

from fixture import dump,resolve
from regression import rows,wait
from restart_updates import (DIRTY,RATING,UI_ERRORS,button,download,fixture_site,
    queue,reopen,start_work,verify_fixture)
from run import env_for
from restart_updates import instance


def trial(args):
    home,cfg=resolve(args.tag)
    db,startup=verify_fixture(home,cfg,args.masked)
    revision=rows(db,'SELECT max(revision) FROM companion_change')[0][0]+1
    rating=8.6
    with fixture_site(cfg,rating,revision) as site:
        with instance(home,cfg,site,args.build) as (ui,child):
            start_work(ui,site,None)
            ui.input(RATING,str(rating))
            wait(lambda:ui.evaluate(DIRTY),'dirty form')
            result=dict(firstPid=child.pid)
            webview_ip,port=ui.socket.sock.getpeername()
            assert webview_ip=='127.0.0.1'
            cmd=[home/'app'/'omnilist-desktop.exe','--data',home/'data','--update-pilot',site.origin+'/latest.json']
            started=time.monotonic()
            with child.companion(cmd,env_for(home,port,site)) as second:
                result['secondPid']=second.pid
                assert second.pid!=child.pid
                wait(lambda:second.poll() is not None or second.visible_window(),'second app response',10)
                result['secondWindowOpened']=bool(second.visible_window())
                result['secondExit']=second.poll()
                result['secondLaunchMs']=round((time.monotonic()-started)*1000,1)
                assert child.poll() is None and ui.evaluate(DIRTY)
                assert float(ui.evaluate("document.querySelector("+dump(RATING)+").value"))==rating
                assert not queue(db,rating) and not site.posts
                result['draftPreserved']=True
                if args.legacy:
                    assert result['secondWindowOpened'] and result['secondExit'] is None
                else:
                    assert not result['secondWindowOpened'] and result['secondExit']==0,result
            assert child.poll() is None and not ui.evaluate(UI_ERRORS)['locked']
            if args.legacy:
                return result
            assert button(ui,'Save rating')
            _,key,media,_=wait(lambda:queue(db,rating),'edit saved after duplicate launch')
            wait(lambda:not ui.evaluate(DIRTY),'save confirmed')
            result['version']=download(ui,site)
            assert not startup.exists() and not ui.evaluate(UI_ERRORS)['locked']
            assert button(ui,'Restart and install')
            assert child.wait(timeout=5)==0
            assert startup.exists() and not site.release.is_set()
        result.update(reopen(home,cfg,site,db,args.build,key,media))
        result.update(verifiedEdits=site.posts,transfers=site.transfers)
        return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build')
    parser.add_argument('--legacy',action='store_true')
    parser.add_argument('--tag',default='restart')
    parser.add_argument('--masked',type=Path)
    parser.add_argument('--reps',type=int,default=1)
    parser.add_argument('--output',type=Path)
    args=parser.parse_args()
    records=[]
    for i in range(args.reps):
        records.append(trial(args))
        print(dump(records[-1]),flush=True)
    if args.output:
        with args.output.open('x',encoding='utf8') as f:
            json.dump(records,f,indent=2)
            f.write('\n')

if __name__=='__main__':main()
