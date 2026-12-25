"""Reproducible, fully disposable returning-user library. Never select the installed profile."""
from pathlib import Path
import hashlib,json,os,shutil,sqlite3,subprocess,sys,tempfile,time
from contextlib import closing
from site_stub import USER,serving

ROOT=Path(__file__).resolve().parents[2]
BENCH=Path(os.environ.get("OMNI_BENCH_DIR", ROOT/'artifacts'/'startup-20261224')).resolve()
assert BENCH.is_relative_to((ROOT/'artifacts').resolve())
CLI=BENCH/'baseline'/'omnilist.exe'
TEMP=Path(tempfile.gettempdir()).resolve()
def dump(obj):return json.dumps(obj,separators=(',',':'))
def title(n):return 'Harbor '+''.join(chr(65+(n//i)%26) for i in [676,26,1])+' Adventure'
def game(home,n,folder=None):
    base=home/'games'/('Root'+str(n%9))
    if n%9>=3:base=base/('Group'+str(n%5))
    if n%9>=6:base=base/('Volume'+str(n%3))
    path=folder or base/title(n)
    (path/'renpy').mkdir(parents=True)
    (path/'renpy'/'bootstrap.py').write_text('# Fixture')
    (path/'game'/'images'/'scenes').mkdir(parents=True)
    (path/'game'/'images'/'scenes'/'asset000.bin').write_bytes(b'fixture')
    (path/'game'/'options.rpy').write_text('define config.name = "'+title(n)+'"\ndefine config.version = "1.2"\ndefine config.save_directory = "Synthetic-'+str(n)+'"\n')
    (path/'game'/'script.rpy').write_text('# Synthetic fixture '+str(n))
    if n%3:
        (path/'game'/'saves').mkdir()
        (path/'game'/'saves'/'1-1-LT1.save').write_bytes(b'\x80\x04\x00')
    shutil.copyfile(BENCH/'marker.exe',path/'Harbor.exe')
    return path

def resolve(tag):
    assert tag.replace('-','').isalnum()
    pointer=BENCH/(tag+'.json')
    cfg=json.loads(pointer.read_text())
    home=(TEMP/cfg['name']).resolve()
    assert home.parent==TEMP and home.name.startswith('omnilist-updater-startup-')
    assert (home/'.benchmark').read_text()==tag and not home.is_junction()
    return home,cfg

def call(home,path,req):
    assert path.resolve().is_relative_to(home) and home.parent==TEMP
    p=subprocess.run([str(CLI),'--data',path,'--renpy-save-root',home/'data'/'RenPy'],
        input=dump(req),capture_output=True,encoding='utf8',creationflags=subprocess.CREATE_NO_WINDOW,timeout=240)
    assert p.returncode==0,p.stderr.replace(str(home),'$FIXTURE')[:200]
    return json.loads(p.stdout)

def sign_in(site,home):
    with subprocess.Popen([CLI,'--stream','--data',home/'data','--renpy-save-root',home/'data'/'RenPy'],
                 stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                 encoding='utf8',creationflags=subprocess.CREATE_NO_WINDOW) as cli:
        def send(**request):
            cli.stdin.write(dump(request)+'\n');cli.stdin.flush()
            r=json.loads(cli.stdout.readline())
            assert 'result' in r,str(r.get('error'))[:140]
            return r['result']
        attempt=send(op='device_start',origin=site.origin)['attempt']
        time.sleep(1.1)
        result=send(op='device_poll',attempt=attempt)
        cli.stdin.close()
        assert result['accountId']==USER and result['state']=='connected'
        cli.wait(timeout=8)
    assert (home/'data'/'companion-session.dpapi').is_file()

def populate(db,origin,n):
    rows=list(db.execute('SELECT id,media_id,title FROM installation ORDER BY title'))
    assert len(rows)==n and len(set(r[1] for r in rows))==n
    assert all(r[2]==title(i) for i,r in enumerate(rows)),rows[:2]
    for i,(inst,media,name) in enumerate(rows):
        for k in range(3):
            db.execute('INSERT OR IGNORE INTO version_seen(installation,version) VALUES(?,?)',(inst,f'0.{k}'))
        db.execute('INSERT INTO media_details VALUES(?,?,?,?,?)',(media,dump([f"Project {i:04}",f"Echo {i:04}"]),dump(['Adventure','Fixture']),f'Folder {i%8}','Visual novel'))
        db.execute('INSERT INTO personal VALUES(?,?,?,?)',(media,i%10+1,'playing' if i%3 else 'planning','Chapter 2'))
        if i%3:
            for k in range(3):
                db.execute("INSERT INTO launch(installation,pid) VALUES(?,0)",[inst])
                db.execute("INSERT INTO session(id,installation,pid,state,seconds) VALUES(?,?,0,'process tree exited',?)",(f's{i}-{k}',inst,3700+k))
            db.execute("INSERT INTO snapshot(id,installation,manifest) VALUES(?,?,?)",(f'backup{i}',inst,dump({'coverage':'Save files','files':[{'path':f'save{k}','size':900} for k in range(10)]})))
        tracking=f"{20000+i:024x}"
        entity=f"{30000+i:024x}"
        refs=[dict(domain='GAME',provider='F95',externalId=str(30000+i),verification='verified')]
        remote=dict(id=tracking,media=dict(id=entity,title=name,domain='GAME',kind='GAME',provisional=False,
               workState='identified',externalRefs=refs,description=('Synthetic game notes. '*28)),
               verifiedProviders=['F95'],savedWorkRevision=1,visibility='public',revision=i+1,status='playing' if i%3 else 'planning',statusChosen=True,
               rating=i%10+1,following=False,accountInstalledVersion='1.2',playedVersion='1.1' if i%3 else None)
        db.execute('INSERT INTO companion_change VALUES(?,?,?,?,?,?)',(origin,USER,'tracking',tracking,i+1,dump(remote)))
        db.execute('INSERT INTO desktop_account_media VALUES(?,?)',(media,entity))
        db.execute('INSERT INTO desktop_enrollment VALUES(?,?)',(media,tracking))
        db.execute("INSERT INTO provider_ref VALUES('GAME','F95',?,?)",(str(30000+i),media))
    for table,value in (('companion_cursor',n),('companion_revised_cursor',n),('companion_coverage',1),
                       ('companion_interest_coverage',1),('companion_claim_coverage',1)):
        db.execute('INSERT INTO '+table+' VALUES(?,?,?)',(origin,USER,value))
    db.execute("UPDATE scan_state SET scanned=datetime('now','+1 seconds')")
    db.commit()
    assert db.execute('pragma integrity_check').fetchone()[0]=='ok'
    assert not db.execute('pragma foreign_key_check').fetchall()

def cover_cache(profile,n):
    # Real, locally cached placeholder data, no network requests or user artwork.
    import base64,io,random
    from PIL import Image
    stream=io.BytesIO()
    Image.frombytes('RGB',(320,130),random.Random(42).randbytes(320*130*3)).save(stream,'JPEG',quality=70)
    data='data:image/jpeg;base64,'+base64.b64encode(stream.getvalue()).decode()
    rev=hashlib.sha256(stream.getvalue()).hexdigest()
    with closing(sqlite3.connect(profile/'page-thumbnails.sqlite3')) as db:
        db.execute("CREATE TABLE IF NOT EXISTS preview(page TEXT PRIMARY KEY, signature TEXT NOT NULL, revision TEXT, source TEXT, data TEXT, due INTEGER NOT NULL, need INTEGER NOT NULL)")
        db.executemany('INSERT OR REPLACE INTO preview VALUES(?,?,?,?,?,?,?)',[
            (f'{30000+i:024x}',f'{20000+i:024x}:identified:0:["F95"]',rev,'F95',data,int(time.time())+172800,0)
            for i in range(n)])
        db.commit()

def seed(tag,n):
    assert n>=9 and tag.replace('-','').isalnum()
    assert not (BENCH/(tag+'.json')).exists(),'Use another tag for a new fixture'
    home=Path(tempfile.mkdtemp(prefix='omnilist-updater-startup-')).resolve()
    assert home.parent==TEMP
    (home/'.benchmark').write_text(tag)
    for d in ('app','data/RenPy','webview','local','roaming','games'):(home/d).mkdir(parents=True)
    with serving() as site:
        sign_in(site,home)
        origin=site.origin+'/'
        owner=hashlib.sha256((origin+'\0'+USER).encode()).hexdigest()
        profile=home/'data'/'profiles'/owner
        profile.mkdir(parents=True)
        for i in range(n):game(home,i)
        roots=sorted((home/'games').iterdir())
        for root in roots:call(home,profile,dict(op='register',path=str(root)))
        start=time.perf_counter()
        imported=call(home,profile,dict(op='scan'))
        initial_ms=round((time.perf_counter()-start)*1000,2)
        assert imported['detected']==n and not imported['warnings'],(imported['detected'],len(imported['warnings']))
        f=profile/'library.sqlite3'
        with closing(sqlite3.connect(f)) as db:
            populate(db,origin,n)
            stat={t:db.execute('select count(*) from '+t).fetchone()[0] for t in ('installation','root','observation','snapshot','launch','session','version_seen','companion_change')}
            stat.update(dbBytes=f.stat().st_size,observationsBytes=db.execute('select sum(length(details)) from observation').fetchone()[0])
        if tag.startswith('rich'):cover_cache(profile,n)
        with closing(sqlite3.connect(home/'data'/'storage-owners.sqlite3')) as registry:
            registry.execute('CREATE TABLE IF NOT EXISTS desktop_root_claim(path TEXT PRIMARY KEY, owner TEXT NOT NULL)')
            registry.executemany('INSERT INTO desktop_root_claim VALUES(?,?)',[(str(p),owner) for p in roots])
            registry.commit()
        shutil.copyfile(f,home/'baseline.db')
        shutil.copyfile(home/'data'/'companion-session.dpapi',home/'fixture.dpapi')
        cfg=dict(name=home.name,n=n,port=site.server_port,owner=owner,initialImportMs=initial_ms,profile=stat,rich=tag.startswith('rich'))
        (BENCH/(tag+'.json')).write_text(dump(cfg))
        print('Synthetic fixture',tag,'Initial import ms',initial_ms,'stats',stat,flush=True)

def restore(home,cfg):
    assert home.parent==TEMP and (home/'.benchmark').is_file()
    profile=home/'data'/'profiles'/cfg['owner']
    assert profile.resolve().is_relative_to(home/'data') and len(cfg['owner'])==64
    db=profile/'library.sqlite3'
    for ext in ('-wal','-shm','-journal'):
        sidecar=db.with_name(db.name+ext)
        if sidecar.exists():sidecar.unlink()
    shutil.copyfile(home/'baseline.db',db)
    shutil.copyfile(home/'fixture.dpapi',home/'data'/'companion-session.dpapi')
    (home/'launched.txt').unlink(missing_ok=True)
    return db

def dense(tag,enable):
    home,cfg=resolve(tag)
    roots=list((home/'games').glob('**/game/images/scenes'))
    assert len(roots)==cfg['n']
    for folder in roots:
        assert folder.resolve().is_relative_to(home/'games')
        for i in range(1,100):
            f=folder/('asset%03d.bin'%i)
            if enable:f.write_bytes(b'fixture')
            else:f.unlink(missing_ok=True)
    print('Nested asset count',len(roots)*(100 if enable else 1))

if __name__=='__main__':
    tag,arg=sys.argv[1:3]
    if arg in ('dense','sparse'):dense(tag,arg=='dense')
    else:seed(tag,int(arg))
