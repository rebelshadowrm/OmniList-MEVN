//! Foreground reads use SQLite alone. A watcher starts *before* shallow
//! reconciliation to cover the gap while Desktop was closed. No session,
//! account or database write lock is held while waiting for storage.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    sync::atomic::{AtomicBool, Ordering},
    sync::{Arc, Mutex, OnceLock, Weak},
    thread,
    time::Instant,
};
mod safety;
pub(crate) use safety::{
    anchor, confirmed_absent, launcher_key, record_anchor, registered_key, same_owner,
    validate_launch, verify_registered,
};
mod observe;
use observe::State;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::Watch;

enum Notice {
    Quiet,
    Paths(Vec<PathBuf>),
    Lost,
    Closed,
}

#[cfg(not(windows))]
struct Watch;
#[cfg(not(windows))]
impl Watch {
    fn open(_: &Path) -> std::io::Result<Self> {
        Err(std::io::ErrorKind::Unsupported.into())
    }
    fn wait(&mut self, _: u32) -> Notice {
        Notice::Closed
    }
}

// Normal work serializes on each physical disk. A second worker is allowed
// only after a probe has stalled, so a bad mount cannot starve healthy roots.
#[derive(Default)]
struct Lane(Mutex<Vec<Arc<Instant>>>);
struct Permit(Arc<Lane>, Arc<Instant>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0
             .0
            .lock()
            .unwrap()
            .retain(|t| !Arc::ptr_eq(t, &self.1));
    }
}
impl Lane {
    fn get(path: &Path) -> Arc<Self> {
        static DISKS: OnceLock<Mutex<BTreeMap<Option<u32>, Weak<Lane>>>> = OnceLock::new();
        #[cfg(windows)]
        let disk = windows::disk(path);
        #[cfg(not(windows))]
        let disk = None;
        let mut disks = DISKS.get_or_init(Default::default).lock().unwrap();
        let entry = disks.entry(disk).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let lane = Arc::new(Lane::default());
            *entry = Arc::downgrade(&lane);
            lane
        })
    }
    fn try_enter(self: &Arc<Self>) -> Option<Permit> {
        let mut active = self.0.lock().unwrap();
        if active.len() >= 2
            || active
                .iter()
                .any(|at| at.elapsed() < Duration::from_millis(750))
        {
            return None;
        }
        let t = Arc::new(Instant::now());
        active.push(t.clone());
        Some(Permit(self.clone(), t))
    }
}

type Emit = Arc<dyn Fn(Value) + Send + Sync>;
struct Run {
    live: AtomicBool,
    home: PathBuf,
    external: Option<PathBuf>,
    base: PathBuf,
    generation: String,
    emit: Emit,
    // Positive observations are transient, scoped to this watcher generation.
    // They can narrow automatic work, never authorize a launch or a write.
    checked: Mutex<Checked>,
}

#[derive(Clone, Default)]
pub(crate) struct Checked {
    entries: BTreeMap<String, BTreeMap<String, (PathBuf, Option<PathBuf>)>>,
    watched: BTreeSet<String>,
    unsettled: BTreeSet<String>,
    rescanned: BTreeSet<String>,
    unreachable: BTreeSet<String>,
}
impl Checked {
    pub fn available(&self, root: &str) -> bool {
        self.rescanned.contains(root) || self.entries.contains_key(root)
    }
    pub fn discovering(&self, root: &str) -> bool {
        !self.rescanned.contains(root) && self.unsettled.contains(root)
    }
    pub fn watching(&self, root: &str) -> bool {
        !self.rescanned.contains(root) && self.watched.contains(root)
    }
    pub fn includes(&self, root: &str, id: &str, path: &str, launcher: Option<&str>) -> bool {
        self.entries
            .get(root)
            .and_then(|values| values.get(id))
            .is_some_and(|(p, exe)| {
                p == Path::new(path) && exe.as_deref() == launcher.map(Path::new)
            })
    }
}
// Only a committed, complete explicit scan may supersede a stale watcher
// snapshot. Until the worker reconciles the root, the ordinary inventory code
// must recheck the actual volume, directory and launcher on disk.
pub(crate) fn scan_committed(db: &Library, root: &str) {
    if let Some(run) = same_run(db) {
        run.checked.lock().unwrap().rescanned.insert(root.to_owned());
    }
}

fn same_run(db: &Library) -> Option<Arc<Run>> {
    let (_, generation) = db.scan_session.as_ref()?;
    let run = WATCHING.lock().unwrap().clone()?;
    if run.home != db.home || run.generation != *generation || !run.live.load(Ordering::Acquire) {
        return None;
    }
    Some(run)
}

fn unreachable(state: &str) -> bool {
    matches!(state, "offline" | "denied" | "unverified" | "wrong_volume")
}

// Drive availability is a property of this view. An inaccessible root cannot
// erase an installation, invalidate its preferred copy, or imply an uninstall.
pub(crate) fn unavailable_roots(db: &Library, roots: &[Value]) -> BTreeSet<String> {
    let mut blocked: BTreeSet<_> = roots.iter()
        .filter(|r| r["state"].as_str().is_some_and(unreachable))
        .filter_map(|r| r["path"].as_str().map(str::to_owned))
        .collect();
    if let Some(run) = same_run(db) {
        let cache = run.checked.lock().unwrap();
        // A verified reconnect is more recent than the last manual scan.
        blocked.retain(|root| !cache.entries.contains_key(root));
        blocked.extend(cache.unreachable.iter().cloned());
    }
    blocked
}

pub(crate) fn checked(db: &Library) -> Option<Checked> {
    let run = same_run(db)?;
    let result = run.checked.lock().unwrap().clone();
    Some(result)
}
static WATCHING: Mutex<Option<Arc<Run>>> = Mutex::new(None);

pub(crate) fn stop() {
    if let Some(run) = WATCHING.lock().unwrap().take() {
        run.live.store(false, Ordering::Release);
    }
}

pub(crate) fn start(library: Library, emit: Emit) -> Result<Value> {
    let roots = library.strings(
        "SELECT path FROM root WHERE path NOT IN
        (SELECT path FROM root_settings WHERE role='backup') ORDER BY path",
        [],
    )?;
    let (base, generation) = library
        .scan_session
        .context("Sign in to monitor game folders")?;
    let run = Arc::new(Run {
        live: AtomicBool::new(true),
        base,
        generation,
        home: library.home,
        external: library.external,
        emit,
        checked: Default::default(),
    });
    if let Some(old) = WATCHING.lock().unwrap().replace(run.clone()) {
        old.live.store(false, Ordering::Release);
    }
    for root in &roots {
        let worker = Worker {
            run: run.clone(),
            root: root.clone(),
        };
        thread::Builder::new()
            .name("storage-index".into())
            .spawn(move || worker.run())?;
    }
    Ok(json!({"roots":roots}))
}

struct Worker {
    run: Arc<Run>,
    root: String,
}
impl Worker {
    fn live(&self) -> bool {
        self.run.live.load(Ordering::Acquire)
    }
    fn report(&self, state: &str, changed: &BTreeSet<String>, checked: usize) {
        if self.live() {
            {
                let mut cache = self.run.checked.lock().unwrap();
                if unreachable(state) {
                    cache.unreachable.insert(self.root.clone());
                } else if state != "partial" {
                    cache.unreachable.remove(&self.root);
                }
            }
            (self.run.emit)(json!({"generation":self.run.generation,"root":self.root,
                "state":state,"changedMedia":changed,"checked":checked}));
        }
    }
    fn wait(&self, ms: u32) {
        let start = Instant::now();
        while self.live() && start.elapsed() < Duration::from_millis(ms as u64) {
            thread::sleep(Duration::from_millis(100.min(ms as u64)));
        }
    }
    fn invalidate(&self) {
        let mut checked = self.run.checked.lock().unwrap();
        checked.entries.remove(&self.root);
        checked.watched.remove(&self.root);
        checked.unsettled.remove(&self.root);
    }
    fn run(&self) {
        while self.live() {
            let generation = update_barrier::generation();
            if update_barrier::restart_pending() {
                self.wait(100);
                continue;
            }
            let result = self.monitor();
            self.invalidate();
            if !self.live() {
                return;
            }
            // An aborted handoff must reconcile the notification gap without
            // diagnosing disconnected storage or waiting for the retry timer.
            if generation != update_barrier::generation() {
                continue;
            }
            let state = result.err().as_ref().map(failure).unwrap_or("offline");
            self.report(state, &BTreeSet::new(), 0);
            self.wait(30_000);
        }
    }
    fn monitor(&self) -> Result<()> {
        let _activity = update_barrier::background()?.enter()?;
        let root = Path::new(&self.root);
        desktop_scope::check_root_claim(&self.run.base, &self.run.generation, &self.root)?;
        let mut db = Library::open_with_external(&self.run.home, self.run.external.clone())?;
        db.scoped = true;
        db.scan_session = Some((self.run.base.clone(), self.run.generation.clone()));
        db.db.busy_timeout(Duration::from_millis(250))?;
        // Look up the device before taking a permit. A disconnected or remote
        // mount can block on the very first OS call.
        let lane = Lane::get(root);
        let mut state = State::new(root);
        let mut watch = None;
        let mut gap = true;
        let mut overflow = false;
        let mut audit = Instant::now();
        let mut last = String::new();
        let mut manual = false;
        while self.live() {
            update_barrier::checkpoint()?;
            if organization::scanning(&db.home) {
                if !manual {
                    self.invalidate();
                }
                manual = true;
                self.wait(200);
                continue;
            }
            // Even a scan shorter than one notification wait gets a new
            // snapshot. Never reuse pre-scan membership for a new installation.
            {
                let mut checked = self.run.checked.lock().unwrap();
                if checked.rescanned.remove(&self.root) {
                    checked.watched.remove(&self.root);
                    checked.entries.insert(self.root.clone(), BTreeMap::new());
                    manual = true;
                }
            }
            if manual {
                gap = true;
                manual = false;
                last.clear();
            }
            // A disconnected notification source must not keep restarting an
            // unfinished sweep at its first folder on every scheduled audit.
            let due = audit.elapsed() >= Duration::from_secs(60) && !state.sweeping() && !state.probing();
            if gap || due || state.ready() {
                if let Some(_permit) = lane.try_enter() {
                    if gap || due || state.lost() {
                        state.authorize(&db)?;
                        if watch.is_none() {
                            watch = Watch::open(root).ok();
                        }
                        state.inspect(&db, gap || watch.is_none(), overflow, || {
                            self.live() && update_barrier::checkpoint().is_ok()
                        })?;
                        gap = false;
                        overflow = false;
                        audit = Instant::now();
                    }
                    state.process(&mut db, || {
                        self.live() && update_barrier::checkpoint().is_ok()
                    }, &mut watch)?;
                    update_barrier::checkpoint()?;
                    if !state.lost() {
                        // A discovery-only slice usually changed no installation.
                        let verified = state.republish().then(|| state.verified());
                        let mut checked = self.run.checked.lock().unwrap();
                        if watch.is_some() {
                            checked.watched.insert(self.root.clone());
                        }
                        if state.settled() {
                            checked.unsettled.remove(&self.root);
                        } else {
                            checked.unsettled.insert(self.root.clone());
                        }
                        if let Some(entries) = verified {
                            checked.entries.insert(self.root.clone(), entries);
                        }
                    } else {
                        self.invalidate();
                    }
                    let status = state.status(watch.is_some());
                    if status != last || !state.changed.is_empty() {
                        self.report(status, &state.changed, state.checked);
                        last = status.to_string();
                        state.changed.clear();
                    }
                }
            }
            let delay = if gap || due || state.ready() { 15 } else { 250 };
            let event = match watch.as_mut() {
                Some(w) => w.wait(delay),
                None => {
                    self.wait(delay);
                    Notice::Quiet
                }
            };
            match event {
                Notice::Quiet => (),
                Notice::Paths(paths) => {
                    state.notice(&db,paths)?;
                    let mut checked = self.run.checked.lock().unwrap();
                    if !state.settled() {
                        checked.unsettled.insert(self.root.clone());
                    }
                    if let Some(entries) = checked.entries.get_mut(&self.root) {
                        if state.lost() {
                            entries.clear();
                        } else {
                            entries.retain(|_, (p, _)| state.usable(p));
                        }
                    }
                }
                Notice::Lost => {
                    self.invalidate();
                    state.overflow(&db)?;
                    gap = true;
                    overflow = true;
                }
                Notice::Closed => anyhow::bail!("offline"),
            }
        }
        Ok(())
    }
}

pub(crate) fn failure(e: &anyhow::Error) -> &'static str {
    if let Some(io) = e.downcast_ref::<std::io::Error>() {
        return match io.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => "offline",
            std::io::ErrorKind::PermissionDenied => "denied",
            _ => "partial",
        };
    }
    match e.root_cause().to_string().as_str() {
        "wrong_volume" => "wrong_volume",
        "unverified" => "unverified",
        "offline" => "offline",
        _ => "partial",
    }
}
