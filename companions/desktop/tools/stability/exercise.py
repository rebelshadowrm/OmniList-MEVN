"""Run a local probe on independent restored copies with a loopback-only provider.
Each process starts with exactly the same database. No SQL values enter reports.
"""
from pathlib import Path
from contextlib import closing,contextmanager
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import argparse,threading,json,sqlite3,shutil,sys,hashlib,time,tempfile,subprocess,os
from collections import Counter
import re

class Interests(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path.startswith('/api/companion/v1/game-interests')
        if self.server.delay:
            time.sleep(self.server.delay)
        packet = json.dumps(dict(ownerId="10"*12, rows=[], next=None)).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(packet)))
        self.end_headers()
        self.wfile.write(packet)
    def log_message(self,*args):pass

@contextmanager
def interests(delay):
    with ThreadingHTTPServer(('127.0.0.1',0), Interests) as site:
        site.delay=delay
        run=threading.Thread(target=site.serve_forever,daemon=True)
        run.start()
        try: yield site.server_port
        finally: site.shutdown();run.join()

def record_stages(output,stderr,reason):
    # Drop everything except the probe's literal stages, timing and job numbers.
    stages = {}
    for stamp,key,phase in re.findall(rb'(?m)^probe-step ([0-9]+) ([0-9]+) ([a-z-]+)\r?$',stderr or b''):
        stages[key.decode('ascii')] = dict(us=int(stamp),stage=phase.decode('ascii'))
    output.with_suffix('.stages.json').write_text(json.dumps(dict(reason=reason,jobs=stages),indent=2),encoding='utf8')
    print('Last completed probe stages',stages,flush=True)

def execute(snapshot, exe, output, count, modes, delay, require, fail_open=False):
    base=snapshot/'library.sqlite3'
    expected=json.loads((snapshot/'snapshot.json').read_text())['databases'][base.name]
    assert hashlib.sha256(base.read_bytes()).hexdigest()==expected['sha256']
    assert exe.name=='contention.exe' and exe.resolve().is_relative_to((Path(__file__).resolve().parents[2]/'artifacts').resolve())
    output.mkdir(exist_ok=False)
    totals=[]
    with interests(delay) as port:
        for mode in modes:
            for repeat in range(count):
                report=output/f'{mode}-{repeat+1}.json'
                with tempfile.TemporaryDirectory(prefix='omnilist-contention-',dir=str(output)) as session:
                    profile=Path(session)/'data'
                    profile.mkdir()
                    (profile/'.isolated-replay').write_text('offline')
                    testdb=profile/base.name
                    with closing(sqlite3.connect(base.resolve().as_uri()+'?mode=ro',uri=True)) as src,closing(sqlite3.connect(testdb)) as dest:
                        src.backup(dest)
                    assert testdb.resolve().is_relative_to(profile.resolve())
                    # Profile has no grant, F95 session or running observers. There are no live game operations.
                    env=dict(os.environ,APPDATA=str(profile),LOCALAPPDATA=str(profile))
                    env.pop('OMNI_PROBE_FAIL_OPEN',None)
                    if fail_open:env['OMNI_PROBE_FAIL_OPEN']='1'
                    try:
                        run=subprocess.run([exe,str(profile),str(port),str(report),mode],
                            creationflags=subprocess.CREATE_NO_WINDOW,env=env,timeout=46,capture_output=True)
                    except subprocess.TimeoutExpired as err:
                        record_stages(report,err.stderr,'timeout')
                        raise
                    if run.returncode:
                        record_stages(report,run.stderr,'failed')
                        print('Probe error',run.returncode)
                        if 'LOCAL_REPLAY_DEBUG' in os.environ:(output/'private.err').write_bytes(run.stderr)
                        raise RuntimeError('The isolated test could not run')
                    data=json.loads(report.read_bytes())
                    with closing(sqlite3.connect(testdb.resolve().as_uri()+'?mode=ro',uri=True)) as saved:
                        assert saved.execute('PRAGMA quick_check').fetchall()==[('ok',)]
                        assert not saved.execute('PRAGMA foreign_key_check').fetchall()
                        assert saved.execute("SELECT count(*) FROM desktop_write_state WHERE key='replay-edit-1'").fetchone()[0]==data['pendingEdits']
                    bad=[(j['operation'],j['sqlite']) for j in data['jobs'] if not j['success']]
                    print(mode,repeat+1,round(data['wallUs']/1000,1),'ms',data['pendingEdits'],'edit(s),',data['savedTitles'],'title(s), failed',bad,'media',data['media'],flush=True)
                    totals.append(data)
    assert hashlib.sha256(base.read_bytes()).hexdigest()==expected['sha256']
    errors=Counter((j['operation'],j['sqlite']) for run in totals for j in run['jobs'] if not j['success'])
    print(len(totals),'trials,',sum(bool(any(not x['success'] for x in r['jobs'])) for r in totals),'with failures',dict(errors))
    if fail_open:
        assert errors==Counter({('provider-read',None):len(totals)})
        for trial in totals:
            assert trial['integrity']
            assert sum(j['phase']=='open' and not j['success'] for j in trial['jobs'])==1
        print('Failed opener left no blocked peers')
    if require:
        assert not errors
        for run in totals:
            assert run['pendingEdits']==run['savedTitles']==1 and run['integrity'] and len(set(run['media']))==1
            assert all(j['autocommit'] for j in run['jobs'])
            results={j['operation']:j['result'] for j in run['jobs']}
            assert results['search-receipts']==4 and results['watcher']==1,results
            assert results['full-list']>0 and results['details']==1
            assert run['writes'] is None or not any(r.get('sqlite') for r in run['writes']['recent'])
            if run['run']!='sync':assert run['finalInterests']==0

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('snapshot',type=Path)
    p.add_argument('exe',type=Path)
    p.add_argument('output',type=Path)
    p.add_argument('--repetitions',type=int,default=5)
    p.add_argument('--modes',nargs='+',choices=['sync','interest','mixed'],default=['sync','interest','mixed'])
    p.add_argument('--delay',type=float,default=0.012)
    mode=p.add_mutually_exclusive_group()
    mode.add_argument('--strict',action='store_true')
    mode.add_argument('--fail-open',action='store_true',help='Test a failed startup of the probe worker before synchronization.')
    args=p.parse_args()
    execute(args.snapshot, args.exe, args.output.resolve(), args.repetitions, args.modes, args.delay, args.strict, args.fail_open)
