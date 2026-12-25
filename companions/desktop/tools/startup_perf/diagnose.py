"""Instrument a private build copy only. Never change behavior in the timed builds."""
from pathlib import Path
import json,re,shutil,sys
from fixture import ROOT,BENCH

def build_copy(src,dest):
    dest.mkdir(exist_ok=True)
    assert dest.parent==BENCH and dest.name.startswith("diag")
    for name in ['src','src-tauri/src','src-tauri/capabilities','src-tauri/icons','src-tauri/tests/fixtures','tools/f95_web']:
        source=src/name
        if source.exists():shutil.copytree(source,dest/name,dirs_exist_ok=True)
    for name in ['tsconfig.json','vite.config.ts','package.json','package-lock.json','index.html','src-tauri/build.rs','src-tauri/Cargo.lock','src-tauri/Cargo.toml','src-tauri/tauri.conf.json']:
        shutil.copyfile(src/name,dest/name)
    rs=dest/'src-tauri'/'src'
    def edit(name,needle,new,required=True):
        f=rs/name
        raw=f.read_text(encoding='utf8')
        if required:assert needle in raw,(name,needle[:75])
        f.write_text(raw.replace(needle,new,1),encoding='utf8')
    def function(name,fn,label,required=True):
        f=rs/name
        s=f.read_text(encoding='utf8')
        m=re.search(r'\bfn '+re.escape(fn)+r'(?:<[^>]+>)?\s*\([^{}]*?\)[^{;]*\{',s)
        if not m and not required:return
        assert m,(name,fn)
        f.write_text(s[:m.end()]+'\nlet _metric=crate::perf::span("'+label+'");\n'+s[m.end():],encoding='utf8')
    # Narrow interception points for files. Include reads by engine/cover helpers
    # and explicit walks. Counts are requests made by the app, not kernel IRPs.
    for f in rs.rglob('*.rs'):
        if f.name in ('main.rs','perf.rs','f95_session.rs','app_update.rs','f95_browser.rs') or f.parent.name in ('bin','tests'):continue
        s=f.read_text(encoding='utf8')
        s=re.sub(r'(?<![\w:])(?:std::)?fs::(metadata|symlink_metadata|read_dir|read_to_string|read)\(',r'crate::perf::\1(',s)
        s=re.sub(r'(?<![\w:])(?:std::)?(?:fs::)?File::open\(',r'crate::perf::open(',s)
        f.write_text(s,encoding='utf8')
    shutil.copyfile(Path(__file__).with_name('probe.rs'),rs/'perf.rs')
    edit('lib.rs','mod browser_inbox;','pub mod perf;\nmod browser_inbox;')
    current=(rs/'list.rs').is_file()
    opening='let db = Connection::open(&file)?;' if current else 'let db = Connection::open(home.join("library.sqlite3"))?;'
    edit('lib.rs',opening,opening+' crate::perf::observe(&db);')
    edit('lib.rs','db.execute_batch(include_str!("schema.sql"))?;',
        '{let _schema = crate::perf::span("schema");db.execute_batch(include_str!("schema.sql"))?;}',False)
    edit('lib.rs','while let Some(entry) = walk.next() {','while let Some(entry) = walk.next() { crate::perf::hit("walk",1);')
    if not current:edit('lib.rs','let mut entries = vec![];\n        let mut by_title','let rows_clock=crate::perf::span("entryLoop");let mut entries = vec![];\n        let mut by_title',False)
    src=(rs/'lib.rs').read_text(encoding='utf8')
    if 'let rows_clock=' in src:
        edit('lib.rs','let mut view = json!({"roots":self.strings','drop(rows_clock);let mut view = json!({"roots":self.strings')
    edit('renpy_archive.rs','fn open_archive(path: &Path) -> Option<(File, Vec<u8>, u64, u64)> {','fn open_archive(path: &Path) -> Option<(File, Vec<u8>, u64, u64)> { crate::perf::file(path,"archive");')
    edit('engines.rs','sum.update(&block[..size]);','sum.update(&block[..size]);crate::perf::hit("hashBytes",size as u64);')
    edit('engines.rs','sum.update(block);','sum.update(block);crate::perf::hit("hashBytes",block.len() as u64);')
    edit('engines.rs','fn detect(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {',
         'fn detect(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {crate::perf::file(path,"detector");')
    edit('renpy.rs','pub fn directory(p: &Path) -> Result<PathBuf> {','pub fn directory(p: &Path) -> Result<PathBuf> {crate::perf::file(p,"directory");')
    edit('installation_check.rs','let mut inputs = Inputs::default();','crate::perf::file(folder,"stamp");let mut inputs = Inputs::default();',False)
    edit('device_link.rs','let mut stored = session.load()?;','let mut stored = session.load()?;crate::perf::emit(json!({"event":"identityLoaded","at":crate::perf::now()}));')
    if current:
        # Only in the private measurement binary. Hold one physical disk
        # permit or let a real Windows notification buffer fill before reading.
        edit('indexing.rs','state.authorize(&db)?;', '''if crate::perf::switch("STALL") && root.ends_with("Root5") {
            static ONCE:std::sync::Once=std::sync::Once::new();
            ONCE.call_once(||{
                crate::perf::emit(json!({"event":"stallBegin","at":crate::perf::now()}));
                thread::sleep(Duration::from_secs(8));
                crate::perf::emit(json!({"event":"stallEnd","at":crate::perf::now()}));
            });
        }
        state.authorize(&db)?;''')
        edit('indexing.rs','let event = match watch.as_mut() {', '''if crate::perf::switch("OVERFLOW") && root.ends_with("Root2") && watch.is_some() {
            static ONCE:std::sync::Once=std::sync::Once::new();
            ONCE.call_once(|| {
                crate::perf::emit(json!({"event":"holdingWatch","at":crate::perf::now()}));
                thread::sleep(Duration::from_secs(4));
            });
        }
        let event = match watch.as_mut() {''')
        edit('indexing.rs','overflow = true;', '''overflow = true;
            crate::perf::emit(json!({"event":"lostEvents","at":crate::perf::now()}));''')
        edit('indexing/windows.rs','let result = if n == 0 || n >', '''if n==0 {
             crate::perf::emit(serde_json::json!({"event":"emptyBuffer","at":crate::perf::now()})); }
             let result = if n == 0 || n >''')
        edit('indexing.rs','if let Some(_permit) = lane.try_enter() {',
            'if let Some(_permit) = lane.try_enter() { let _trace=crate::perf::start("reconcile");')
        edit('indexing.rs','let mut db = Library::open_with_external',
            'let setup_probe = crate::perf::start("indexOpen"); let mut db = Library::open_with_external')
        edit('indexing.rs','let mut watch = None;', 'drop(setup_probe); let mut watch = None;')
        edit('main.rs','return omnilist_desktop::desktop_watch(',
            'let _trace=omnilist_desktop::perf::start("watch"); return omnilist_desktop::desktop_watch(')
        edit('indexing/windows.rs','pub fn open(root: &Path) -> io::Result<Self> {',
            'pub fn open(root: &Path) -> io::Result<Self> { crate::perf::file(root,"watch");')
    relocation=rs/'installation_check/relocation.rs'
    if relocation.exists():
        # Count handle-level file identities separately from std::fs stat requests.
        body=relocation.read_text(encoding='utf8')
        body,n=re.subn(r'(fn (?:file_id|folder_id)\(path:\s*&Path[^{]*\{)',r'\1 crate::perf::file(path,"fileId");',body)
        assert n>=1, "No filesystem identity observation points found"
        relocation.write_text(body,encoding='utf8')
    for file,fn,tag in [
        ('list','read_library','readView'),('list','list_entries','entryLoop'),
        ('desktop_scope/catalog_evidence','catalog_evidence','catalogEvidence'),
        ('lib','detailed_entries','details'),('organization/list_fields','load','fields'),
        ('desktop_scope/changes','versions','versions'),('indexing/observe','inspect','rootChecks'),
        ('indexing/observe','process','candidates'),('device_link','open_profile','profileOpen'),
        ('device_link','validate','validateGrant'),('game_inventory/automatic','inventory_observations','inventoryChecks'),
        ('game_inventory/automatic','observe_inventory','observations'),('game_inventory/automatic','publish_desktop_inventory','publish'),
        ('lib','open_with_external','open'),('lib','library','fullLibrary'),('sessions','reconcile_observers','observers'),
        ('desktop_scope','identity','identityLock'),('desktop_scope','desktop_overlay_for','overlay'),
        ('device_link','account_identity','accountHTTP'),('device_link','request_refresh','refreshHTTP'),
        ('f95_discovery','f95_entry','f95Entry'),('f95_discovery','f95_queue','f95Queue'),
        ('organization','summarize','summary'),('reconcile','decorate_media','decorate'),('desktop_scope/game_copies','library_cards','cards'),
        ('desktop_scope','sync_desktop','accountSync'),('desktop_scope/link_review/local','local_links','linkRows'),
        ('desktop_scope/link_review','attach_account','linkAccount'),('play_evidence','scanned_slots','saveHistory'),
        ('installation_check','check_installed','known'),('lib','scan_directories','walk'),('device_link','restore_for','restore'),
        ('desktop_scope','link_desktop_account','linkAccountRows'),('desktop_scope/link_review/initial','initial_links','plan'),
        ('local_thumbnail','local_artwork','localArtwork'),('game_inventory','publish_desktop_inventory','inventory')]:
        if (rs/(file+'.rs')).exists():function(file+'.rs',fn,tag,False)
    # Diagnostics isolate cost by disabling one layer, only in this test copy.
    edit('desktop_scope.rs','let server = fixture_origin.filter','''if fixture {
        if perf::switch("NO_DISK") && matches!(&req,Request::CheckInstalled|Request::ScanChanges) {
            return Ok(json!({"checked":1,"changed":false,"warnings":[],"cancelled":false}));
        }
        if perf::switch("NO_SYNC") {
            match &req {
                Request::DesktopWarmCovers{..}=>return Ok(json!({"saved":0,"more":false,"threads":[]})),
                Request::DesktopF95Connection=>return Ok(json!({"memberId":null,"revision":1})),
                Request::DesktopLinkInitial{..}=>return Ok(json!({"inventory":null,"installed":0,"linked":0,"needsDetails":0,"picks":[],"pages":[],"retryAt":0,"search":false,"searches":0,"confirmations":0,"confirmationQueue":[],"confirmationAt":0})),
                _=>{}
            }
        }
    }
    let server = fixture_origin.filter''')
    # Measure the effect of the old detail payload independently of fetching the rows.
    edit('desktop_scope.rs','game_copies::library_cards(&mut view);','''game_copies::library_cards(&mut view);
        if perf::switch("SLIM_WIRE"){
            if let Some(entries)=view["entries"].as_array_mut(){
                for e in entries{e["details"]=json!({"locations":[],"launchers":[],"engine":e["details"]["engine"]});
                    for key in ["operations","snapshots","sessions","manual","launches","versions","saves","candidates"]{e[key]=json!([])}
                }
            }
        }''',False)
    if not current:
        # Omit detail-specific history queries. For attribution only, never for correctness tests.
        file=rs/'lib.rs'
        original=file.read_text(encoding='utf8')
        for name in ('snapshots','sessions','operations'):
            original,count=re.subn(r'let '+name+r'=self.objects\((.+?),&i\)\?;',r'let '+name+r'=if crate::perf::switch("NO_DETAILS"){vec![]}else{self.objects(\1,&i)?};',original)
            assert count==1,(name,count)
        file.write_text(original,encoding='utf8')
    edit('main.rs','fn main() {','''fn main() {
    omnilist_desktop::perf::emit(serde_json::json!({"event":"main","at":omnilist_desktop::perf::now()}));''')
    cases={'Library':'library','DeviceRestore':'restore','DesktopTarget { .. }':'target','DesktopWarmCovers { .. }':'warm',
            'DesktopF95Connection':'connection','CheckInstalled':'check','ScanStatus':'poll','ScanChanges':'discovery',
            'Launch { .. }':'launch','DesktopLinkInitial { .. }':'initial','DesktopSync { .. }':'sync','Scan':'manual','DesktopSetup':'setup'}
    for variant,tag in [('LibrarySummary','list'),('LibraryDetail','detail'),('LibraryChanges','delta'),('DeviceResume','resume'),('DeviceValidate','validate'),('IndexReconcile','index'),('IndexWatch','watch')]:
        if re.search(r'\b'+variant+r'\b',src):cases[variant+' { .. }']=tag
    arms=','.join('Request::'+key+'=>\"'+val+'\"' for key,val in cases.items())
    edit('main.rs','''        desktop_action(
            &home,''','''        use omnilist_desktop::perf;
        let tag=match &request {'''+arms+''',_=>"other"};
        let _bench=perf::start(tag);
        let data=desktop_action(
            &home,''')
    edit('main.rs','''            fixture_origin.as_deref(),
        )
    })''','''            fixture_origin.as_deref(),
        );
        if let Ok(result)=&data {
            let start=perf::now();
            let payload=serde_json::to_vec(result).unwrap();
            perf::emit(serde_json::json!({"event":"serializeSample","op":tag,"start":start,"end":perf::now(),"bytes":payload.len()}));
        }
        data
    })''')
    # Mark after Vue receives the actual bridge result. The UI test reports the next painted frames.
    ui=dest/'src/library.ts'
    code=ui.read_text(encoding='utf8')
    old='invoke<T>("library_action", { request: { op, ...fields }, generation: sessionGeneration });'
    if old in code:code=code.replace(old,'(performance.mark("send."+op),invoke<T>("library_action", { request: { op, ...fields }, generation: sessionGeneration }).then(x=>{performance.mark("got."+op);return x}));')
    ui.write_text(code,encoding='utf8')

if __name__=='__main__':
    src=BENCH/'baseline' if sys.argv[1]=='baseline' else ROOT
    build_copy(src,BENCH/sys.argv[2])
