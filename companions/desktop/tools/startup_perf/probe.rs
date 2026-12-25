//! Diagnostic build only. Never linked into distributable builds.
//! This module emits no SQL text, names, paths, parameters or credentials.
use rusqlite::{ffi,Connection};
use serde_json::{Value,json};
use std::{
    cell::RefCell, collections::{BTreeMap,HashMap},ffi::{CStr,c_void},fs,
    io::Write,path::{Path,PathBuf},sync::{LazyLock,Mutex},time::{Instant,SystemTime,UNIX_EPOCH}
};
static ANCHOR: LazyLock<(Instant,u64)>=LazyLock::new(||(Instant::now(),SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64));
static HOME: LazyLock<PathBuf>=LazyLock::new(||{
    let base=std::env::current_exe().unwrap().parent().unwrap().parent().unwrap().to_path_buf();
    assert!(base.join(".benchmark").is_file() && base.file_name().unwrap().to_string_lossy().starts_with("omnilist-updater-startup-"));
    base
});
static OUTPUT: LazyLock<Mutex<fs::File>>=LazyLock::new(||Mutex::new(fs::File::create(HOME.join("diag.ndjson")).unwrap()));
pub fn now()->u64 { ANCHOR.1 + ANCHOR.0.elapsed().as_micros() as u64 }
pub fn emit(event:Value) { let _=writeln!(OUTPUT.lock().unwrap(),"{}",event); }
pub fn switch(s:&str)->bool {std::env::var_os(format!("OMNI_PERF_{s}")).is_some()}
#[derive(Default)]
struct Stat {
    executions:u64, rows:u64, sql_us:u64, active:Vec<(usize,u64)>, hits:HashMap<usize,&'static str>,
    by:BTreeMap<&'static str,[u64;4]>, spans:BTreeMap<&'static str,[u64;2]>, full:u64, vm:u64,
}
thread_local! {static SQL:RefCell<Stat>=RefCell::new(Stat::default());}
pub struct Span(&'static str,u64);
pub fn span(name:&'static str)->Span {Span(name,now())}
impl Drop for Span {
    fn drop(&mut self) {
        SQL.with_borrow_mut(|s|{ let v=s.spans.entry(self.0).or_default();v[0]+=1;v[1]+=now()-self.1; });
    }
}
pub struct Request(&'static str,u64);
pub fn start(op:&'static str)->Request {
    SQL.with_borrow_mut(|s|*s=Stat::default());
    Request(op,now())
}
impl Drop for Request {
    fn drop(&mut self) {
        let end=now();
        SQL.with_borrow(|s|{
            emit(json!({"event":self.0,"start":self.1,"end":end,"spans":s.spans,
                "statements":s.executions,"rows":s.rows,"sqlUs":s.sql_us,"fullSteps":s.full,"vmSteps":s.vm,"queries":s.by}));
        });
        flush();
    }
}
unsafe extern "C" fn trace(kind:u32,_ctx:*mut c_void,stmt:*mut c_void,_x:*mut c_void)->i32 {
    if stmt.is_null(){return 0}
    let ptr=stmt as *mut ffi::sqlite3_stmt;
    let id=stmt as usize;
    SQL.with_borrow_mut(|s|match kind {
        ffi::SQLITE_TRACE_STMT=>{
            let source=ffi::sqlite3_sql(ptr);
            if source.is_null(){return}
            let sql=CStr::from_ptr(source).to_bytes();
            let text=std::str::from_utf8(sql).unwrap_or("");
            let category=["desktop_account_media","provider_ref","f95_confirmation","session","snapshot","historical_save","companion_change","companion_membership","observation","launch","installation","media_details","scan_state"]
                .into_iter().find(|name|text.contains(name)).unwrap_or("other");
            let t=now();
            s.hits.insert(id,category);
            s.active.push((id,t));
            s.executions+=1;
            s.by.entry(category).or_default()[0]+=1;
            ffi::sqlite3_stmt_status(ptr,ffi::SQLITE_STMTSTATUS_FULLSCAN_STEP,1);
            ffi::sqlite3_stmt_status(ptr,ffi::SQLITE_STMTSTATUS_VM_STEP,1);
        }
        ffi::SQLITE_TRACE_ROW=>{
            s.rows+=1;
            let category=s.hits.get(&id).copied().unwrap_or("other");
            s.by.entry(category).or_default()[1]+=1;
        }
        ffi::SQLITE_TRACE_PROFILE=>{
            if let Some(i)=s.active.iter().rposition(|(p,_)|*p==id){
                let elapsed=now()-s.active.remove(i).1;
                let full=ffi::sqlite3_stmt_status(ptr,ffi::SQLITE_STMTSTATUS_FULLSCAN_STEP,0) as u64;
                s.vm+=ffi::sqlite3_stmt_status(ptr,ffi::SQLITE_STMTSTATUS_VM_STEP,0) as u64;
                let entry=s.by.entry(s.hits.remove(&id).unwrap_or("other")).or_default();
                entry[2]+=elapsed;entry[3]+=full;
                // Statement lifetime includes application time between sqlite3_step calls.
                // Count wall time only once when a cursor nests another query.
                if s.active.is_empty(){s.sql_us+=elapsed}
                s.full+=full;
            }
        }
        _=>{}
    });
    0
}
pub fn observe(db:&Connection) {
    unsafe {ffi::sqlite3_trace_v2(db.handle(),ffi::SQLITE_TRACE_STMT|ffi::SQLITE_TRACE_ROW|ffi::SQLITE_TRACE_PROFILE,Some(trace),std::ptr::null_mut());}
}
type Counters=BTreeMap<u64,BTreeMap<&'static str,u64>>;
static IO:LazyLock<Mutex<Counters>>=LazyLock::new(Default::default);
fn flush() {
    let rows=std::mem::take(&mut *IO.lock().unwrap());
    if !rows.is_empty(){emit(json!({"event":"rootIO","bins":rows}));}
}
pub fn hit(kind:&'static str,count:u64) {
    let ms=now()/1000;
    *IO.lock().unwrap().entry(ms).or_default().entry(kind).or_default()+=count;
}
pub fn file(path:&Path,kind:&'static str) {
    // Filter out the credential file, database, webview and update files.
    if !path.components().any(|part|part.as_os_str()=="games" || part.as_os_str()=="RenPy"){return}
    hit(kind,1);
    if kind!="fileId" && path.extension().is_some_and(|e|e.eq_ignore_ascii_case("exe")){hit("launcher",1)}
    if path.components().any(|d| d.as_os_str()=="saves"||d.as_os_str()=="RenPy"){hit("saveProbe",1)}
}
macro_rules! record {
    ($f:ident,$ret:ty,$key:literal) => {
        pub fn $f(path:impl AsRef<Path>)->std::io::Result<$ret>{
            file(path.as_ref(),$key);
            fs::$f(path)
        }
    }
}
record!(metadata,fs::Metadata,"stat");
record!(symlink_metadata,fs::Metadata,"stat");
record!(read_dir,fs::ReadDir,"list");
record!(read,Vec<u8>,"open");
record!(read_to_string,String,"open");
pub fn open(path:impl AsRef<Path>)->std::io::Result<fs::File>{
    file(path.as_ref(),"open");
    fs::File::open(path)
}
