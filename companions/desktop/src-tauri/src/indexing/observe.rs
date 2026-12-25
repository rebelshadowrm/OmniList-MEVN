use super::*;
use std::{collections::VecDeque, io::ErrorKind};
mod assets;
mod attention;
mod nested;
mod quiet;
mod sweep;

const AUDIT: usize = 12;
const PROBES: usize = 24;
const QUIET: Duration = Duration::from_secs(2);
const LIMIT: usize = 4096;

struct Known {
    id: String,
    media: String,
    launcher: Option<PathBuf>,
    details: Value,
    available: bool,
    detected_launcher: Option<PathBuf>,
}

pub(super) struct State {
    root: PathBuf,
    identity: String,
    known: BTreeMap<PathBuf, Known>,
    containers: BTreeSet<PathBuf>,
    discovery: sweep::Discovery,
    probes: VecDeque<(PathBuf, bool)>,
    pending: BTreeMap<String, String>,
    scanned: u64,
    dirty: bool,
    excluded: HashSet<PathBuf>,
    candidates: BTreeMap<PathBuf, Instant>,
    reading: BTreeMap<PathBuf, quiet::Cursor>,
    deferred: BTreeSet<PathBuf>,
    validated: BTreeMap<PathBuf, String>,
    partial: bool,
    missing: BTreeMap<String, PathBuf>,
    uncertain: bool,
    backlogged: bool,
    pub changed: BTreeSet<String>,
    pub checked: usize,
}

impl State {
    pub fn new(path: &Path) -> Self {
        Self {
            root: path.to_owned(),
            identity: String::new(),
            known: BTreeMap::new(),
            containers: BTreeSet::new(),
            discovery: sweep::Discovery::default(),
            probes: VecDeque::new(),
            pending: BTreeMap::new(),
            scanned: 0,
            dirty: true,
            excluded: HashSet::new(),
            candidates: BTreeMap::new(),
            reading: BTreeMap::new(),
            deferred: BTreeSet::new(),
            validated: BTreeMap::new(),
            partial: false,
            missing: BTreeMap::new(),
            uncertain: false,
            backlogged: false,
            changed: BTreeSet::new(),
            checked: 0,
        }
    }

    pub fn authorize(&mut self, db: &Library) -> Result<()> {
        let root = path_text(&self.root)?;
        safety::same_owner(db, root)?;
        let m = fs::symlink_metadata(&self.root)?;
        ensure!(
            m.is_dir() && !safety::linked(&m) && directory(&self.root)? == self.root,
            "wrong_volume"
        );
        let key = installation_check::directory_key(&self.root).context("unverified")?;
        if let Some(expected) = safety::registered_key(&db.db, root)? {
            ensure!(expected == key, "wrong_volume");
        } else {
            let mut matched = false;
            // Upgrade from a profile that predates persisted volume evidence.
            for path in db.strings("SELECT i.path FROM installation i JOIN observation o ON o.installation=i.id
                WHERE i.root=? AND json_type(o.details,'$.directoryKey')='text' ORDER BY i.available DESC",[root])? {
                let path = PathBuf::from(path);
                if path.starts_with(&self.root) && ordinary(&path).is_ok() && safety::confirmed(&db.db,root,&path)? {
                    matched = true;
                    break;
                }
            }
            ensure!(matched, "unverified");
            anchor(&db.db, root)?;
            ensure!(
                safety::registered_key(&db.db, root)?.as_ref() == Some(&key),
                "wrong_volume"
            );
        }
        self.identity = key;
        Ok(())
    }

    fn same(&self) -> Result<()> {
        ensure!(
            installation_check::directory_key(&self.root).as_ref() == Some(&self.identity),
            "wrong_volume"
        );
        Ok(())
    }
    pub fn status(&self, watching: bool) -> &'static str {
        if self.partial || !self.deferred.is_empty() {
            "partial"
        } else if !self.missing.is_empty() {
            "missing"
        } else if self.probing() || self.discovering() || !self.candidates.is_empty() {
            "settling"
        } else if !watching {
            "unwatched"
        } else {
            "ready"
        }
    }
    pub fn lost(&self) -> bool {
        self.uncertain || self.backlogged && self.candidates.len() < LIMIT / 2
    }
    pub fn usable(&self, path: &Path) -> bool {
        !path
            .ancestors()
            .any(|p| self.candidates.contains_key(p) || self.deferred.contains(p))
            && self
                .known
                .get(path)
                .is_some_and(|v| v.available && self.validated.get(path) == Some(&v.id))
    }
    pub fn verified(&self) -> BTreeMap<String, (PathBuf, Option<PathBuf>)> {
        self.known
            .iter()
            .filter(|(path, _)| self.usable(path))
            .map(|(path, item)| (item.id.clone(), (path.clone(), item.launcher.clone())))
            .collect()
    }
    pub fn republish(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }
    pub fn probing(&self) -> bool {
        !self.probes.is_empty()
    }
    pub fn settled(&self) -> bool {
        !self.partial
            && self.deferred.is_empty()
            && !self.lost()
            && !self.probing()
            && self.candidates.is_empty()
            && !self.discovering()
    }
    pub fn ready(&self) -> bool {
        self.probing()
            || self.sweeping()
            || self.lost()
            || self.candidates.values().any(|at| at.elapsed() >= QUIET)
    }

    fn reload(&mut self, db: &Library) -> Result<()> {
        self.known.clear();
        self.containers.clear();
        self.containers.insert(self.root.clone());
        self.excluded = Library::scan_exclusions(&db.db)?;
        let mut query = db.db.prepare(
            "SELECT i.path,i.id,i.media_id,coalesce(p.launcher,i.launcher),o.details,i.available,i.launcher
             FROM installation i JOIN observation o ON o.installation=i.id
             LEFT JOIN preference p ON p.installation=i.id WHERE i.root=?
             AND i.id NOT IN (SELECT installation FROM embedded_copy)
             AND i.id NOT IN (SELECT installation FROM removed_installation)
             AND i.path NOT IN (SELECT path FROM retained) ORDER BY i.available")?;
        let mut rows = query.query([path_text(&self.root)?])?;
        while let Some(row) = rows.next()? {
            let path = PathBuf::from(row.get::<_, String>(0)?);
            if !self.allowed(&path) {
                continue;
            }
            for parent in path
                .ancestors()
                .skip(1)
                .take_while(|p| p.starts_with(&self.root))
            {
                self.containers.insert(parent.to_owned());
            }
            self.known.insert(
                path,
                Known {
                    id: row.get(1)?,
                    media: row.get(2)?,
                    launcher: row.get::<_, Option<String>>(3)?.map(PathBuf::from),
                    details: serde_json::from_str(&row.get::<_, String>(4)?)?,
                    available: row.get(5)?,
                    detected_launcher: row.get::<_, Option<String>>(6)?.map(PathBuf::from),
                },
            );
        }
        // The new path can be processed before the old one in the same
        // notification batch. A reconnected ID no longer counts as missing.
        self.missing
            .retain(|id, path| self.known.get(path).is_some_and(|v| &v.id == id));
        for path in db.strings(
            "SELECT path FROM storage_container WHERE root=?",
            [path_text(&self.root)?],
        )? {
            let path = PathBuf::from(path);
            if self.allowed(&path) && !path.ancestors().any(|p| self.known.contains_key(p)) {
                self.containers.insert(path);
            }
        }
        Ok(())
    }

    fn allowed(&self, path: &Path) -> bool {
        path.starts_with(&self.root)
            && !path.ancestors().any(|p| {
                self.excluded.contains(p)
                    || p.file_name()
                        .is_some_and(|n| n == ".omnilist-cleanup" || n == ".omnilist-staging")
            })
    }

    fn enqueue(&mut self, path: PathBuf) {
        if self.allowed(&path) {
            if self.candidates.len() >= LIMIT && !self.candidates.contains_key(&path) {
                // Retain a gap until the current batch drains. Never grow an
                // unbounded queue or silently forget the overflowed paths.
                self.partial = true;
                self.backlogged = true;
                return;
            }
            self.dirty = true;
            self.reading.remove(&path);
            self.deferred.remove(&path);
            self.candidates.insert(path, Instant::now());
        }
    }

    pub fn notify(&mut self, changes: Vec<PathBuf>) {
        for child in changes {
            let path = self.root.join(child);
            if !self.allowed(&path) {
                continue;
            }
            if self.watch_package(&path) {
                continue;
            }
            // A nested file event belongs to the first unknown candidate
            // beneath an indexed container. Never feed an asset to the scanner.
            let mut target = path.as_path();
            while let Some(parent) = target.parent() {
                if self.containers.contains(parent) {
                    // A folder recorded while empty may acquire its launcher
                    // later. Inspect the folder, never the executable as a directory.
                    if parent != self.root && marker(target) {
                        self.enqueue(parent.to_owned());
                    } else {
                        self.enqueue(target.to_owned());
                    }
                    break;
                }
                target = parent;
            }
        }
    }

    pub fn inspect(
        &mut self,
        db: &Library,
        gap: bool,
        lost: bool,
        live: impl Fn() -> bool,
    ) -> Result<()> {
        // Retry an incomplete enumeration on the next scheduled audit. Never
        // make the watcher spin immediately on a persistent permission error.
        let lost = lost || self.lost();
        let gap = gap || lost || self.partial;
        self.dirty = true;
        if gap {
            self.backlogged = false;
        }
        self.uncertain = false;
        ensure!(live(), "Session changed");
        self.reload(db)?;
        if gap {
            self.reading.clear();
        }
        for path in std::mem::take(&mut self.deferred) {
            self.enqueue(path);
        }
        self.checked = 0;
        if gap {
            self.partial = false;
            self.validated.clear();
            self.recall_checks(db)?;
            self.start_sweep(db, lost || self.pending.contains_key(""))?;
        }
        let root = path_text(&self.root)?;
        let cursor: String = db.db.query_row(
            "SELECT audit_after FROM storage_identity WHERE path=?",
            [root],
            |r| r.get(0),
        )?;
        self.scanned = installation_check::completed(&db.db, root)?.unwrap_or_default();
        let active: Vec<_> = self
            .known
            .iter()
            .filter_map(|(path, item)| item.available.then_some(path))
            .collect();
        let start = active.partition_point(|p| p.as_path() <= Path::new(&cursor));
        self.probes = active
            .iter()
            .cycle()
            .skip(start)
            .take(if gap {
                active.len()
            } else {
                active.len().min(AUDIT)
            })
            .enumerate()
            .map(|(i, p)| {
                (
                    (*p).clone(),
                    lost || i < AUDIT
                        || self.pending.contains_key("")
                        || self.pending.contains_key(&self.known[*p].id),
                )
            })
            .collect();
        ensure!(live(), "Session changed");
        Ok(())
    }

    // One metadata probe per preferred launcher, in short bursts. A slow
    // installation must not delay every other root on the same physical disk.
    // Unverified paths remain ineligible for automatic absence or linking.
    fn check_launchers(&mut self, db: &Library, live: impl Fn() -> bool) -> Result<()> {
        let started = Instant::now();
        self.dirty = true;
        self.same()?;
        safety::same_owner(db, path_text(&self.root)?)?;
        let root = path_text(&self.root)?.to_owned();
        let mut update = Vec::new();
        let mut changes = Vec::new();
        let mut last = None;
        for index in 0..PROBES {
            if index > 0 && started.elapsed() >= Duration::from_millis(15) {
                break;
            }
            ensure!(live(), "Session changed");
            let Some((next, audit)) = self.probes.pop_front() else {
                break;
            };
            let path = &next;
            let known = self.known.get(path).context("Installation list changed")?;
            if audit && self.checked < AUDIT {
                last = Some(path_text(path)?.to_owned());
            }
            self.checked += 1;
            let mut siblings =
                self.pending.contains_key(&known.id) || self.pending.contains_key("");
            let result = inspect_path(path, known, audit, self.scanned, &mut siblings);
            self.validated.remove(path);
            match result {
                Ok(Probe::Same) => {
                    self.missing.remove(&known.id);
                    self.validated.insert((*path).clone(), known.id.clone());
                }
                Ok(Probe::Upgrade(exe, key)) => {
                    self.missing.remove(&known.id);
                    self.validated.insert((*path).clone(), known.id.clone());
                    update.push((known.id.clone(), exe, key));
                }
                Ok(Probe::Changed) => changes.push((*path).clone()),
                Err(_) => self.partial = true,
            }
            if siblings && !self.containers.contains(path) {
                self.schedule_children(path);
            }
        }
        self.same()?;
        ensure!(live(), "Session changed");
        if !update.is_empty() || last.is_some() {
            let tx = crate::database::writer(&db.db, "index")?;
            if let Some(last) = last {
                tx.execute(
                    "UPDATE storage_identity SET audit_after=? WHERE path=? AND identity=?",
                    params![last, root, self.identity],
                )?;
            }
            for (id, exe, key) in update {
                tx.execute("UPDATE observation SET details=json_set(details,'$.launcherKeys',json_patch(
                    coalesce(json_extract(details,'$.launcherKeys'),'{}'),json_object(?1,?2)))
                    WHERE installation=?3 AND EXISTS(SELECT 1 FROM installation i LEFT JOIN preference p ON p.installation=i.id
                        WHERE i.id=?3 AND coalesce(p.launcher,i.launcher)=?1 AND available=1)
                    AND NOT EXISTS (SELECT 1 FROM json_each(details,'$.launcherKeys') WHERE key=?1)",params![exe,key,id])?;
            }
            tx.commit()?;
        }
        for p in changes {
            self.enqueue(p);
        }
        if !self.candidates.is_empty() {
            self.persist_checks(db, self.backlogged)?;
        }
        Ok(())
    }

    pub fn process(
        &mut self,
        db: &mut Library,
        live: impl Fn() -> bool,
        watch: &mut Option<Watch>,
    ) -> Result<()> {
        self.step(db, live, watch)?;
        self.finish_checks(db)
    }

    fn step(
        &mut self,
        db: &mut Library,
        live: impl Fn() -> bool,
        watch: &mut Option<Watch>,
    ) -> Result<()> {
        if self.probing() {
            return self.check_launchers(db, live);
        }
        if self.sweeping() {
            safety::same_owner(db, path_text(&self.root)?)?;
            self.sweep(&live)?;
            ensure!(live(), "Session changed");
            let done = !self.sweeping();
            self.discovery
                .assets
                .flush(db, &self.root, &self.identity, done)?;
        }
        let batch: Vec<PathBuf> = self
            .candidates
            .iter()
            .filter(|(_, t)| t.elapsed() >= QUIET)
            .take(4)
            .map(|(p, _)| p.clone())
            .collect();
        if batch.is_empty() {
            return Ok(());
        }
        self.dirty = true;
        let started = Instant::now();
        self.same()?;
        safety::same_owner(db, path_text(&self.root)?)?;
        let mut reload = false;
        for path in batch {
            if !live()
                || organization::scanning(&db.home)
                || started.elapsed() > Duration::from_millis(75)
            {
                break;
            }
            if !self
                .candidates
                .get(&path)
                .is_some_and(|t| t.elapsed() >= QUIET)
            {
                continue;
            }
            self.candidates.remove(&path);
            self.validated.remove(&path);
            if !self.allowed(&path) || path == self.root {
                continue;
            }
            if !self.allowed_candidate(&path) {
                continue;
            }
            match self.candidate(db, &path, &live, watch) {
                Ok(changed) => reload |= changed,
                Err(e) => {
                    if matches!(failure(&e), "wrong_volume" | "offline") {
                        return Err(e);
                    }
                    self.partial = true;
                }
            }
            if self.uncertain {
                break;
            }
        }
        if reload {
            self.reload(db)?;
        }
        self.release_children();
        Ok(())
    }

    fn candidate(
        &mut self,
        db: &mut Library,
        path: &Path,
        live: &impl Fn() -> bool,
        watch: &mut Option<Watch>,
    ) -> Result<bool> {
        let root = path_text(&self.root)?.to_owned();
        let text = path_text(path)?;
        let info = match fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if self.containers.contains(path) && !self.known.contains_key(path) {
                    self.uncertain = true;
                    return Ok(false);
                }
                let Some(old) = self.known.get(path).filter(|old| old.available) else {
                    return Ok(false);
                };
                // A missing child must be corroborated by a complete enumeration
                // of its actual parent on the same volume, after the grace period.
                if !confirmed_absent(&self.root, path)? {
                    return Ok(false);
                }
                self.same()?;
                if !live()
                    || !matches!(fs::symlink_metadata(path),Err(v) if v.kind()==ErrorKind::NotFound)
                {
                    return Ok(false);
                }
                let tx = crate::database::writer(&db.db, "index")?;
                let count = tx.execute(
                    "UPDATE installation SET available=0
                    WHERE id=?1 AND path=?2 AND root=?3 AND available=1
                    AND NOT EXISTS(SELECT 1 FROM session WHERE installation=?1 AND state IN
                        ('observing','observer lost','launcher ended; game exit unknown'))
                    AND NOT EXISTS(SELECT 1 FROM managed WHERE installation=?1)
                    AND NOT EXISTS(SELECT 1 FROM zip_install WHERE installation=?1)",
                    params![old.id, text, root],
                )?;
                tx.commit()?;
                if count > 0 {
                    self.missing.insert(old.id.clone(), path.to_owned());
                    self.changed.insert(old.media.clone());
                    return Ok(true);
                }
                // A previous candidate may already have moved this same ID.
                // Only a remaining row at this exact path can be missing.
                if db.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM installation WHERE id=? AND path=? AND root=?)",
                    params![old.id, text, root],
                    |r| r.get::<_, bool>(0),
                )? {
                    self.missing.insert(old.id.clone(), path.to_owned());
                }
                return Ok(false);
            }
            Err(e) => return Err(e.into()),
        };
        if !info.is_dir() || safety::linked(&info) {
            return Ok(false);
        }
        ensure!(
            directory(path)? == path && path.starts_with(&self.root),
            "Unsafe candidate"
        );
        if !self.package_ready(path, live)? {
            return Ok(false);
        }
        if self.known.get(path).is_some_and(|g| g.available)
            && matches!(probe(path, &self.known[path], true, 0), Ok(Probe::Same))
        {
            self.validated
                .insert(path.to_owned(), self.known[path].id.clone());
            return Ok(false);
        }
        // Detection, archive reads and save discovery precede any write.
        let detected = engines::detect(path, db.external.as_deref())?;
        let Some(d) = detected else {
            if self.known.contains_key(path) {
                self.partial = true; // ambiguous or still extracting, never erase
                return Ok(false);
            }
            if self.below_package(path) {
                return Ok(false);
            }
            if path.strip_prefix(&self.root)?.components().count() > 8 {
                self.partial = true;
                return Ok(false);
            }
            if live() {
                self.same()?;
                if !self.containers.contains(path) {
                    let tx = crate::database::writer(&db.db, "index")?;
                    tx.execute(
                        "INSERT OR IGNORE INTO storage_container(root,path) VALUES(?,?)",
                        params![root, text],
                    )?;
                    tx.commit()?;
                    self.containers.insert(path.to_owned());
                }
                self.schedule_children(path);
            }
            return Ok(false);
        };
        if d.launchers.is_empty() || renpy::embedded_parent(path, &d).is_some() {
            self.partial = true;
            return Ok(false);
        }
        let details = Library::observed_details(&d, path);
        if !details["directoryKey"].is_string() || !details["installStamp"].is_string() {
            self.partial = true;
            return Ok(false);
        }
        // Changes buffered while the detector ran invalidate even an otherwise
        // complete result. Coalesce another quiet period for this candidate.
        if let Some(w) = watch {
            match w.wait(0) {
                Notice::Quiet => (),
                Notice::Paths(paths) => self.notice(db, paths)?,
                Notice::Lost => {
                    self.overflow(db)?;
                    return Ok(false);
                }
                Notice::Closed => anyhow::bail!("offline"),
            }
        }
        if self.candidates.contains_key(path) || !live() || organization::scanning(&db.home) {
            return Ok(false);
        }
        self.same()?;
        if installation_check::directory_key(path).as_deref() != details["directoryKey"].as_str()
            || installation_check::stamp(path, d.launcher.as_deref(), &details)
                .map(|v| v.0)
                .as_deref()
                != details["installStamp"].as_str()
        {
            self.enqueue(path.to_owned());
            return Ok(false);
        }
        let relocation = if self.known.contains_key(path) {
            None
        } else {
            installation_check::Moves::load(&db.db)?.prepare(&db.db, path, &d, &details)?
        };
        let tx = crate::database::writer(&db.db, "index")?;
        let skip = Library::scan_exclusions(&tx)?;
        if !live() || path.ancestors().any(|p| skip.contains(p)) {
            return Ok(false);
        }
        let current: Option<(String, String)> = tx
            .query_row(
                "SELECT id,media_id FROM installation WHERE path=? AND available=1",
                [text],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((id, _)) = current.as_ref() {
            if !self.known.get(path).is_some_and(|k| k.id == *id)
                || tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM session WHERE installation=? AND state IN
                    ('observing','observer lost','launcher ended; game exit unknown'))",
                    [id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                self.enqueue(path.to_owned());
                return Ok(false);
            }
        } else if self.known.get(path).is_some_and(|v| v.available) {
            // A managed operation committed since the last read.
            return Ok(true);
        }
        let id = match (current.is_none(), relocation) {
            (true, Some(plan)) => plan.apply(&tx, &root, path, &d, &details)?,
            _ => Library::store_detection(&tx, &root, text, &d, &details)?,
        };
        let media: String =
            tx.query_row("SELECT media_id FROM installation WHERE id=?", [&id], |r| {
                r.get(0)
            })?;
        // A confirmed package is a leaf. Prune only obsolete discovery hints
        // in this root, never installations or other prefixes with similar names.
        // Use a literal boundary so names containing '%' and '_' are ordinary.
        let prefix = format!("{text}{}", std::path::MAIN_SEPARATOR);
        tx.execute(
            "DELETE FROM storage_container WHERE root=?1
             AND (path=?2 OR (path>=?3 AND substr(path,1,length(?3))=?3))",
            params![root, text, prefix],
        )?;
        ensure!(live(), "Session changed");
        tx.commit()?;
        self.retain_nested(path);
        if !self.known.get(path).is_some_and(|k| k.available) {
            self.schedule_children(path);
        }
        if let Some((_, old)) = current {
            self.changed.insert(old);
        }
        self.missing.remove(&id);
        self.validated.insert(path.to_owned(), id);
        self.changed.insert(media);
        Ok(true)
    }
}

enum Probe {
    Same,
    Upgrade(String, String),
    Changed,
}
fn probe(path: &Path, item: &Known, audit: bool, scanned: u64) -> Result<Probe> {
    inspect_path(path, item, audit, scanned, &mut false)
}
fn inspect_path(
    path: &Path,
    item: &Known,
    audit: bool,
    scanned: u64,
    siblings: &mut bool,
) -> Result<Probe> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Probe::Changed),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        m.is_dir() && !safety::linked(&m),
        "Unexpected installation folder"
    );
    // The top-level metadata was already read to validate this package.
    // Schedule one shallow sibling check only if it could have gained a child.
    *siblings |= m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .is_none_or(|t| t.as_secs() >= scanned);
    let mut result = Probe::Same;
    if let Some(exe) = &item.launcher {
        ensure!(exe.starts_with(path), "Launcher outside package");
        if exe.parent() != Some(path) {
            ordinary(exe.parent().context("Missing parent")?)?;
        }
        let Some((key, modified)) = launcher_key(exe) else {
            return Ok(Probe::Changed);
        };
        if let Some(old) = item.details["launcherKeys"][path_text(exe)?].as_str() {
            if key != old {
                return Ok(Probe::Changed);
            }
        } else if modified <= scanned
            && item.details["directoryKey"].is_string()
            && installation_check::directory_key(path).as_deref()
                == item.details["directoryKey"].as_str()
        {
            result = Probe::Upgrade(path_text(exe)?.to_owned(), key);
        } else {
            return Ok(Probe::Changed);
        }
    }
    if audit {
        // The install stamp uses the detector's default. Validate the user's
        // alternate launcher separately without churning the whole observation.
        let latest =
            installation_check::stamp(path, item.detected_launcher.as_deref(), &item.details);
        if latest.is_none()
            || latest.as_ref().map(|v| v.0.as_str()) != item.details["installStamp"].as_str()
        {
            return Ok(Probe::Changed);
        }
    }
    Ok(result)
}

fn marker(path: &Path) -> bool {
    path.extension().is_some_and(|s| {
        s.eq_ignore_ascii_case("exe")
            || s.eq_ignore_ascii_case("html")
            || s.eq_ignore_ascii_case("htm")
    }) || path.file_name().is_some_and(|s| {
        s.eq_ignore_ascii_case("project.godot") || s.eq_ignore_ascii_case("UnityPlayer.dll")
    })
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
