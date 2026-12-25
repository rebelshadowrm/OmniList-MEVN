"""Time the actual release-mode app, on a separate Windows desktop. Log only synthetic data."""
import argparse,ctypes as C,hashlib,http.client,json,math,os,shutil,socket,statistics,sys,time
from contextlib import contextmanager
from pathlib import Path
from fixture import BENCH,ROOT,resolve,restore,title,dump
from site_stub import serving
sys.path.insert(0,str(ROOT/'tools'))
from isolated_windows_desktop import desktop_process
from library_ui_smoke import Browser
import websocket

SCRIPT=Path(__file__).with_name('interaction.js').read_text(encoding='utf8')
def launch_epoch(child):
    vals=[C.c_ulonglong() for _ in range(4)]
    ok=C.windll.kernel32.GetProcessTimes(C.c_void_p(child.handle),*[C.byref(v) for v in vals])
    assert ok
    return (vals[0].value-116444736000000000)*100

def attach(port,child):
    end=time.monotonic()+25
    while time.monotonic()<end:
        if child.poll() is not None:raise RuntimeError('Test app exited before WebView, code '+str(child.poll()))
        try:
            c=http.client.HTTPConnection('127.0.0.1',port,timeout=0.06)
            c.request('GET','/json/list')
            pages=json.load(c.getresponse())
            c.close()
            page=next(p for p in pages if p.get('type')=='page' and 'tauri.localhost' in p.get('url',''))
            ui=Browser.__new__(Browser)
            ui.socket=websocket.create_connection(page['webSocketDebuggerUrl'],timeout=60,suppress_origin=True)
            ui.id=0
            return ui
        except (OSError,StopIteration,ValueError,http.client.HTTPException,websocket.WebSocketException):
            time.sleep(.008)
    raise RuntimeError('No local Tauri WebView')

def env_for(home,port,site):
    env={k:v for k,v in os.environ.items() if not any(w in k.upper() for w in
        ('PASSWORD','SECRET','TOKEN','KEY','CREDENTIAL','API_','OMNILIST_','WEBVIEW2_'))}
    for var,sub in [('LOCALAPPDATA','local'),('APPDATA','roaming'),('RENPY_PATH_TO_SAVES','data/RenPy'),
                    ('WEBVIEW2_USER_DATA_FOLDER','webview')]:
        env[var]=str(home/sub)
    env['NO_PROXY']='localhost,127.0.0.1'
    env['OMNILIST_TEST_ORIGIN']=site.origin
    env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']=(
        f'--remote-debugging-port={port} --remote-debugging-address=127.0.0.1 '
        '--disable-background-networking --disable-component-update --no-first-run --disable-sync '
        '--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling '
        '--disable-features=CalculateNativeWinOcclusion --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"')
    return env

@contextmanager
def instance(home,cfg,site,build,reset=True,extra=None):
    if reset:restore(home,cfg)
    exe=(BENCH/build/'omnilist-desktop.exe').resolve(strict=True)
    assert exe.is_relative_to(BENCH) and build.replace('-','').isalnum()
    app=home/'app'/exe.name
    if not app.exists() or app.stat().st_mtime_ns!=exe.stat().st_mtime_ns:
        shutil.copy2(exe,app)
    with socket.socket() as s:
        s.bind(('127.0.0.1',0));port=s.getsockname()[1]
    env=env_for(home,port,site)
    if extra:env.update(extra)
    cmd=[app,'--data',home/'data','--update-pilot',site.origin+'/latest.json']
    site.events.clear()
    site.count=cfg['n'] if cfg.get('rich') else 0
    before=time.perf_counter_ns()
    with desktop_process(cmd,env) as child:
        epoch=launch_epoch(child)
        t0=time.perf_counter_ns()-(time.time_ns()-epoch)
        assert abs(t0-before)<500_000_000
        browser=attach(port,child)
        try:yield browser,child,t0,epoch
        finally:browser.socket.close()

def targets(n):
    ids=[n-2,1,n//3,8,n//4,2,n-5,3,n//2,6,n-3]
    return [dict(title=title(i),q=(title(i) if j%2==0 else f'Project {i:04}')) for j,i in enumerate(ids)]
def exercise(ui,config,site,t0,epoch,home):
    for attempt in range(300):
        try:
            if ui.evaluate("!!document.getElementById('app') && location.hostname==='tauri.localhost' && document.readyState!=='loading'"):
                if ui.evaluate(SCRIPT+'('+dump(config)+')'):break
        except RuntimeError:pass
        time.sleep(.005)
    else: raise RuntimeError('No Tauri document')
    if config.get('inspect'): print('UI attached',flush=True)
    end=time.monotonic()+130
    while time.monotonic()<end:
        done=ui.evaluate('window.measurement?.finished || 0')
        if done:break
        if not ui.evaluate('!!window.measurement'):raise RuntimeError('Unexpected navigation')
        if config.get('inspect') and end-time.monotonic()<125:
            print('State',ui.evaluate("[Object.keys(window.measurement),document.querySelector('.library-page .page-heading')?.innerText,document.querySelector('.connection-note')?.innerText]"),[e['event'] for e in site.events[:14]],flush=True)
            config['inspect']=False
        time.sleep(.08)
    if config['waitIdle']:
        limit=time.monotonic()+60
        while time.monotonic()<limit and not ui.evaluate('!!window.measurement?.idle'):time.sleep(.10)
    rec=ui.evaluate('window.measurement')
    if not rec or not rec.get('finished') or rec['errors']:
        print('UI state',ui.evaluate("""[document.querySelector('.library-page .page-heading')?.innerText,
             document.querySelector('.rail-foot')?.innerText,document.querySelector('h1')?.innerText,
             document.querySelector('.game-title strong')?.textContent,document.querySelector('.connection-note')?.textContent,
             document.querySelectorAll('.game-row').length]"""),flush=True)
        raise RuntimeError('No rendered result: '+str(rec)[:1800])
    offset=rec.pop('origin')-epoch/1e6
    rec['webviewNavigation']=round(offset,3)
    for name in ('attach','rendered','populated','firstSearch','firstSearchInput','detail','detailInput','launchInput',
                 'launchUiDone','finished','done','fcp','syncEnd','idle'):
        if name in rec:rec[name]=round(rec[name]+offset,3)
    for name in ('tasks','stalls'):
        rec[name]=[[round(start+offset,3),round(duration,3)] for start,duration in rec[name]]
    for name in ('phases','searches','samples'):
        for point in rec[name]:point['at']=round(point['at']+offset,3)
    if config['launch']:
        marker=home/'launched.txt'
        assert marker.is_file(),'Test executable did not start'
        rec['launch']=round((int(marker.read_text())-epoch)/1e6,3)
        assert rec['launch']>=rec['launchInput']-4
    rec['network']=[{**ev,'start':round((ev['start']-t0)/1e6,3),
                     'end':round((ev['end']-t0)/1e6,3) if ev.get('end') else None} for ev in site.events]
    return rec

def stats(vals):
    a=sorted(vals)
    return dict(n=len(a),median=round(statistics.median(a),2),p95=round(a[math.ceil(.95*len(a))-1],2),worst=round(max(a),2))
def report(records):
    values={k:[r[k] for r in records if k in r] for k in ('webviewNavigation','populated','firstSearch','detail','launch','idle')}
    values['nextSearch']=[t['ms'] for r in records for t in r['searches']]
    values['openCost']=[r['detail']-r['detailInput'] for r in records]
    values['launchCost']=[r['launch']-r['launchInput'] for r in records if 'launch' in r]
    return {k:stats(a) for k,a in values.items() if a}

def read_diagnostic(home,epoch):
    rows=[]
    for line in (home/'diag.ndjson').read_text(encoding='utf8').splitlines():
        item=json.loads(line)
        for k in ('at','start','end'):
            if k in item:item[k]=round((item[k]*1000-epoch)/1e6,3)
        if 'bins' in item:item['bins']={str(round(int(k)-epoch/1e6,3)):v for k,v in item['bins'].items()}
        rows.append(item)
    return rows

def execute(args):
    home,cfg=resolve(args.tag)
    config=dict(n=cfg['n'],targets=targets(cfg['n']),launch=args.launch,minute=args.minute,waitIdle=args.idle)
    config['inspect']=args.inspect
    extra=dict(pair.split('=',1) for pair in args.extra)
    recs=[]
    # In the primary trials both builds receive the same committed snapshot.
    # The steady variant includes one unmeasured run and retains the migrated
    # database, watcher cursor and launcher stamps between process launches.
    reuse=getattr(args,'steady',False)
    if reuse:
        assert args.prime>=1 and args.idle and not args.launch and not args.offline
    path=BENCH/(args.name+'.jsonl')
    assert path.parent==BENCH and not path.exists(),'Choose a fresh result name'
    digest=hashlib.sha256((BENCH/args.build/'omnilist-desktop.exe').read_bytes()).hexdigest()
    with serving(cfg['port']) as site:
        site.account_delay=args.account_delay
        site.sync_delay=args.sync_delay
        site.offline=args.offline
        for index in range(-args.prime,args.reps):
            with instance(home,cfg,site,args.build,reset=(not reuse or index==-args.prime),extra=extra) as (ui,child,t0,epoch):
                r=exercise(ui,config,site,t0,epoch,home)
                r.update(build=args.build,exeSha256=digest,index=index,n=cfg['n'],tag=args.tag,steady=reuse)
                if args.build.startswith('diag'):
                    r['uiMarks']=ui.evaluate("performance.getEntriesByType('mark').map(x=>[x.name,x.startTime])")
                    for m in r['uiMarks']:m[1]=round(m[1]+r['webviewNavigation'],3)
                    r['native']=read_diagnostic(home,epoch)
                    r['switches']=sorted(extra)
                if args.inspect:
                    print('Phases',r['phases'][:12],'Network',r['network'][:18],flush=True)
            print(args.name,index,'populated/search/detail/launch/idle ms',
                  *(r.get(k) for k in ['populated','firstSearch','detail','launch','idle']),flush=True)
            if index>=0:
                recs.append(r)
                with path.open('a',encoding='utf8') as out:out.write(dump(r)+'\n')
            time.sleep(.28)
    print('Stats',dump(report(recs)),flush=True)

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    for key in ('build','tag','name'):parser.add_argument(key)
    parser.add_argument('--prime',type=int,default=0)
    parser.add_argument('--reps',type=int,default=1)
    for key in ('inspect','minute','launch','idle','offline','steady'):parser.add_argument('--'+key,action='store_true')
    for key in ('account-delay','sync-delay'):parser.add_argument('--'+key,type=float,default=0)
    parser.add_argument('--extra',action='append',default=[])
    execute(parser.parse_args())
