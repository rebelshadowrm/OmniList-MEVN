//! Startup uses the previous complete inventory. A saved path is a hint about
//! where to look, never authorization to follow a link or publish a match.
use super::*;
use sha2::{Digest, Sha256};
mod relocation;
mod inspection;
pub(crate) use inspection::{RootView, Detection, Found};
use inspection::Change;
pub(super) use relocation::{directory_key, file_id, Moves};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io::ErrorKind,
    time::SystemTime,
};

pub(super) fn completed(db: &Connection, root: &str) -> Result<Option<u64>> {
    Ok(db
        .query_row(
            "SELECT unixepoch(scanned) FROM scan_state WHERE path=? AND state='complete'",
            [root],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

// No game or save contents are read. Check parents once and never descend
// through a junction. The hash stays in the existing local observation.
#[derive(Default)]
struct Inputs {
    checked: BTreeMap<PathBuf, Option<fs::Metadata>>,
    latest: u64,
    hash: Sha256,
}

impl Inputs {
    fn inspect(&mut self, path: &Path) -> Option<bool> {
        if let Some(m) = self.checked.get(path) {
            return Some(m.is_some());
        }
        let present = match path.parent().filter(|p| !p.as_os_str().is_empty()) {
            Some(parent) => self.inspect(parent)?,
            None => true,
        };
        let metadata = if present {
            match fs::symlink_metadata(path) {
                Ok(m) => {
                    if m.file_type().is_symlink() {
                        return None;
                    }
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        if m.file_attributes() & 0x400 != 0 {
                            return None;
                        }
                    }
                    Some(m)
                }
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(_) => return None,
            }
        } else {
            None
        };
        let exists = metadata.is_some();
        self.checked.insert(path.to_path_buf(), metadata);
        Some(exists)
    }

    fn add(&mut self, path: &Path) -> Option<bool> {
        let present = self.inspect(path)?;
        self.hash.update(path.as_os_str().as_encoded_bytes());
        self.hash.update([0, present as u8]);
        if let Some(m) = self.checked.get(path)?.as_ref() {
            self.hash.update([m.is_dir() as u8]);
            self.hash.update(m.len().to_le_bytes());
            for time in [
                m.modified().ok()?,
                m.created().unwrap_or(SystemTime::UNIX_EPOCH),
            ] {
                let t = time
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default();
                self.hash.update(t.as_nanos().to_le_bytes());
                self.latest = self.latest.max(t.as_secs());
            }
        }
        Some(present)
    }
}

// Only legacy, launcher-only installs need a one-time sample on upgrade.
// A null result is a completed check too. A changed package goes through
// normal detection and gets a new sample.
pub(super) fn sample_launcher(folder: &Path, launcher: Option<&Path>, details: &mut Value) -> bool {
    if details["fingerprint"].is_string()
        || details.get("linkFingerprint").is_some()
        || !details["fileIdentity"]["title"].is_null()
        || !matches!(details["engine"].as_str(), Some("Ren'Py" | "Godot"))
    {
        return false;
    }
    details["linkFingerprint"] = json!(launcher.and_then(|exe| {
        engines::launcher_sample(folder, exe, details["engine"].as_str()?)
    }));
    true
}

pub(super) fn stamp(
    folder: &Path,
    launcher: Option<&Path>,
    details: &Value,
) -> Option<(String, u64)> {
    let mut inputs = Inputs::default();
    if !inputs.add(folder)? || !inputs.checked.get(folder)?.as_ref()?.is_dir() {
        return None;
    }
    if let Some(exe) = launcher {
        if !exe.starts_with(folder)
            || !inputs.add(exe)?
            || !inputs.checked.get(exe)?.as_ref()?.is_file()
        {
            return None;
        }
    }
    // These are the inputs to package detection, not the entire content tree.
    let engine = details["engine"].as_str()?;
    let names: &[&str] = match engine {
        "Ren'Py" => &[
            "renpy",
            "renpy/bootstrap.py",
            "game",
            "game/cache/build_info.json",
            "game/options.rpy",
            "game/options.rpyc",
            "game/scripts/options.rpy",
            "game/scripts/options.rpyc",
            "game/script.rpy",
            "game/script.rpyc",
            "game/script.rpa",
            "game/scripts.rpa",
            "game/archive.rpa",
            "game/code.rpa",
            "game/saves",
        ],
        "Unity" => &["UnityPlayer.dll"],
        "Godot" => &["project.godot"],
        "KiriKiri" => &["data.xp3"],
        "TyranoScript" => &["nw.pak", "icudtl.dat"],
        "Electron" => &[
            "resources/app",
            "resources/app/package.json",
            "resources/app.asar",
            "resources/app/index.html",
            "resources/app/main.js",
            "resources/app/dist/main/index.js",
            "resources/app/dist/index.html",
            "chrome_100_percent.pak",
            "icudtl.dat",
            "resources.pak",
            "v8_context_snapshot.bin",
        ],
        "RPG Maker" => &[
            "index.html",
            "data/System.json",
            "www/index.html",
            "www/data/System.json",
        ],
        "libGDX" => &["jre/bin/server/jvm.dll"],
        "Adobe AIR" => &[
            "mimetype", "META-INF/AIR/application.xml", "META-INF/AIR/padding.blob",
            "META-INF/AIR/extensions/com.tuarua.VibrationANE/library.swf",
            "Adobe AIR/Versions/1.0/Adobe AIR.dll",
        ],
        "Visionaire" => &[
            "avcodec-56.dll", "avformat-56.dll", "avutil-54.dll",
            "swscale-3.dll", "swresample-1.dll", "openal.dll",
        ],
        "Unreal" | "Twine" => &[],
        _ => return None,
    };
    for name in names {
        if !inputs.add(&folder.join(name))? && matches!(*name, "renpy" | "game") {
            return None;
        }
    }
    // Avoid changing saved stamps for distributions without this archive.
    if engine == "Electron" && inputs.inspect(&folder.join("game/app.asar"))? {
        // An updater may bootstrap a separately installed web game.
        // Bind the observation to both payloads, including loose assets.
        inputs.add(&folder.join("game/app.asar"))?;
        inputs.add(&folder.join("game/app.asar.unpacked"))?;
    }
    if engine == "Ren'Py" && inputs.inspect(&folder.join("game/scripts.pea"))? {
        inputs.add(&folder.join("game/scripts.pea"))?;
    }
    if let Some(exe) = launcher {
        let stem = exe.file_stem()?.to_str()?;
        match engine {
            "Unity" => {
                let data = folder.join(format!("{stem}_Data"));
                if !inputs.add(&data)? {
                    return None;
                }
                for name in ["app.info", "globalgamemanagers", "data.unity3d"] {
                    inputs.add(&data.join(name))?;
                }
            }
            "Godot" => {
                inputs.add(&exe.with_extension("pck"))?;
            }
            "libGDX" => {
                inputs.add(&exe.with_extension("json"))?;
                inputs.add(&exe.with_extension("jar"))?;
            }
            "Visionaire" => {
                let name = format!("{stem}.vis");
                inputs.add(&folder.join(&name))?;
                inputs.add(&folder.join("scenes").join(&name))?;
            }
            "Unreal" => {
                let project = folder.join(stem);
                if !inputs.add(&project.join("Content/Paks"))? {
                    // Loose builds have no archive directory. The registered map,
                    // descriptor and asset registry establish the package instead.
                    for path in [
                        project.join(format!("{stem}.uproject")),
                        project.join("AssetRegistry.bin"),
                        project.join("Config/DefaultEngine.ini"),
                        engines::unreal_default_map(&project)?,
                    ] {
                        if !inputs.add(&path)? {
                            return None;
                        }
                    }
                }
                inputs.add(
                    &folder
                        .join(stem)
                        .join(format!("Binaries/Win64/{stem}-Win64-Shipping.exe")),
                )?;
            }
            _ => {}
        }
    }
    let mut saves = BTreeSet::new();
    for key in ["expectedSave", "primarySave", "playCandidate"] {
        if let Some(path) = details[key].as_str() {
            saves.insert(Path::new(path));
        }
    }
    for location in details["locations"].as_array().into_iter().flatten() {
        if let Some(path) = location["path"].as_str() {
            saves.insert(Path::new(path));
        }
    }
    for path in saves {
        if path.is_absolute() {
            inputs.add(path)?;
        }
    }
    Some((format!("{:x}", inputs.hash.finalize()), inputs.latest))
}

pub(super) struct Packages {
    scanned: u64,
    paths: BTreeMap<PathBuf, (String, Option<PathBuf>)>,
}

pub(super) fn known_packages(db: &Connection, root: &str) -> Result<Option<Packages>> {
    let Some(scanned) = completed(db, root)? else {
        return Ok(None);
    };
    let mut q = db.prepare(
        "SELECT i.path, coalesce(json_extract(o.details,'$.engine'),''),i.launcher
        FROM installation i LEFT JOIN observation o ON i.id=o.installation
        WHERE i.root=? AND i.available=1",
    )?;
    let paths = q
        .query_map([root], |r| {
            Ok((
                PathBuf::from(r.get::<_, String>(0)?),
                (r.get(1)?, r.get::<_, Option<String>>(2)?.map(PathBuf::from)),
            ))
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Some(Packages { scanned, paths }))
}

// Never traverse engine assets looking for a new install. Manual scans keep
// their original exhaustive behavior, as do roots without a complete baseline.
pub(super) fn skip_assets(
    skip: &mut HashSet<PathBuf>,
    p: &Path,
    engine: &str,
    launcher: Option<&Path>,
) {
    match engine {
        "Unity" => {
            if let Some(name) = launcher.and_then(Path::file_stem).and_then(|s| s.to_str()) {
                skip.insert(p.join(format!("{name}_Data")));
            }
            skip.insert(p.join("MonoBleedingEdge"));
        }
        "RPG Maker" => {
            for child in ["www", "img", "audio", "js", "data", "movies", "fonts"] {
                skip.insert(p.join(child));
            }
        }
        "Electron" => {
            skip.insert(p.join("resources"));
        }
        "Unreal" => {
            skip.insert(p.join("Engine"));
        }
        _ => {}
    }
}

impl Packages {
    pub(super) fn skip_package(
        &self,
        p: &Path,
        skip: &mut HashSet<PathBuf>,
        walk: &mut walkdir::IntoIter,
    ) -> bool {
        let Some((engine, launcher)) = self.paths.get(p) else {
            return false;
        };
        // Look for a new side-by-side build if the package folder itself
        // gained a child. A directory timestamp is never used for its parents.
        if fs::symlink_metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .is_some_and(|t| t.as_secs() < self.scanned)
        {
            walk.skip_current_dir();
        } else {
            for name in ["game", "lib", "renpy"] {
                skip.insert(p.join(name));
            }
            skip_assets(skip, p, engine, launcher.as_deref());
        }
        true
    }
}

// Count the same eligible locations we will inspect, including distinct copies.
const SAVED: &str = "i.available=1
    AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
    AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)";

fn saved_roots(db: &Connection) -> Result<Vec<(String, usize)>> {
    let mut q = db.prepare(&format!(
        "SELECT r.path, (SELECT count(*) FROM installation i WHERE i.root=r.path AND {SAVED})
         FROM root r JOIN scan_state s ON s.path=r.path
         WHERE s.state='complete' AND unixepoch(s.scanned) IS NOT NULL ORDER BY r.path"
    ))?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

struct SavedLocation {
    id: String,
    path: String,
    launcher: Option<String>,
    observation: Option<String>,
}

enum Probe {
    Excluded,
    Reuse(Option<Value>),
    Detect,
}

impl SavedLocation {
    fn inspect(&self, base: &Path, skip: &HashSet<PathBuf>, scanned: u64) -> Result<Probe> {
        let p = Path::new(&self.path);
        if !p.starts_with(base)
            || p.ancestors().any(|dir| {
                skip.contains(dir) || dir.file_name().is_some_and(|n| n == ".omnilist-cleanup")
            })
        {
            return Ok(Probe::Excluded);
        }
        let mut details = self.observation.as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()?
            .unwrap_or_default();
        let launcher = self.launcher.as_deref().map(Path::new);
        let Some((current, latest)) = stamp(p, launcher, &details) else {
            return Ok(Probe::Detect);
        };
        let previous = details["installStamp"].as_str();
        // Older observations can predate package fingerprints or Unity app.info.
        let upgrade = previous.is_none()
            && latest <= scanned
            && (details["fingerprint"].is_string() || details["fileIdentity"]["title"].is_null())
            && !(details["engine"] == "Unity" && details["titleSource"] == "launcher stem")
            && details["fileIdentity"].is_object()
            && launcher.is_some();
        if previous != Some(&current) && !upgrade {
            return Ok(Probe::Detect);
        }
        let sampled = sample_launcher(p, launcher, &mut details);
        if upgrade {
            details["installStamp"] = json!(current);
            details["directoryKey"] = json!(directory_key(p));
        }
        Ok(Probe::Reuse((upgrade || sampled).then_some(details)))
    }
}

// Read a few independent metadata stamps ahead, with a single pending result
// per worker. Detection, progress and writes stay in the original path order.
// On cancellation or error, dropping the receivers releases all workers before
// the caller commits or rolls back the current folder.
fn probe_saved(
    saved: &[SavedLocation],
    home: &Path,
    inspect: impl Fn(&SavedLocation) -> Result<Probe> + Sync,
    mut apply: impl FnMut(&SavedLocation, Probe) -> Result<()>,
) -> Result<bool> {
    use std::{sync::mpsc::sync_channel, thread};
    let workers = thread::available_parallelism().map_or(1, |n| n.get().min(4));
    thread::scope(|scope| {
        let mut readers = Vec::new();
        if saved.len() >= 12 && workers > 1 {
            for offset in 0..workers {
                let (send, receive) = sync_channel(1);
                let inspect = &inspect;
                scope.spawn(move || {
                    for item in saved.iter().skip(offset).step_by(workers) {
                        if organization::cancelled(home) || send.send(inspect(item)).is_err() {
                            break;
                        }
                    }
                });
                readers.push(receive);
            }
        }
        for (index, item) in saved.iter().enumerate() {
            if organization::cancelled(home) {
                return Ok(false);
            }
            let result = if readers.is_empty() {
                inspect(item)
            } else {
                match readers[index % workers].recv() {
                    Ok(result) => result,
                    Err(_) if organization::cancelled(home) => return Ok(false),
                    Err(_) => anyhow::bail!("Installation check stopped unexpectedly"),
                }
            };
            if organization::cancelled(home) {
                return Ok(false);
            }
            apply(item, result?)?;
        }
        Ok(!organization::cancelled(home))
    })
}

impl Library {
    pub(super) fn check_installed(&mut self) -> Result<Value> {
        let job = organization::ScanJob::begin(self)?;
        job.phase("known");
        let result = self.check_saved_paths(&job);
        let _ = job.finish(&self.db);
        result
    }

    fn check_saved_paths(&mut self, job: &organization::ScanJob) -> Result<Value> {
        let roots = saved_roots(&self.db)?;
        let mut total = roots.iter().map(|(_, n)| n).sum::<usize>();
        job.total(total);
        let mut checked = 0;
        let mut changed = 0;
        let mut reused = 0;
        let mut warnings = Vec::new();
        let mut cancelled = false;
        for (root, expected) in roots {
            if organization::cancelled(&self.home) {
                cancelled = true;
                break;
            }
            let Some(scanned) = completed(&self.db, &root)? else {
                // New, offline and incomplete folders need real discovery.
                total -= expected;
                job.total(total);
                continue;
            };
            let base = Path::new(&root);
            if let Err(e) = self.check_volume(&root, None) {
                total -= expected;
                job.total(total);
                warnings.push(format!("{root}: {e}"));
                let tx=database::writer(&self.db,"scan")?;
                tx.execute("UPDATE scan_state SET state=? WHERE path=?",
                    params![indexing::failure(&e), root])?;
                tx.commit()?;
                continue;
            }
            let snapshot = RootView::capture(self, &root)?;
            let mut pending = Vec::new();
            let mut query = self.db.prepare(&format!(
                "SELECT i.id,i.path,i.launcher,o.details FROM installation i
                 LEFT JOIN observation o ON o.installation=i.id
                 WHERE {SAVED} AND i.root=?
                 ORDER BY i.path",
            ))?;
            let saved = query
                .query_map([&root], |r| {
                    Ok(SavedLocation {
                        id: r.get(0)?,
                        path: r.get(1)?,
                        launcher: r.get(2)?,
                        observation: r.get(3)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(query);
            total = total - expected + saved.len();
            job.total(total);
            let skip = snapshot.exclusions();
            let mut partial = false;
            let mut updates = 0;
            organization::progress(&self.home, &root, checked, changed);
            cancelled = !probe_saved(
                &saved,
                &self.home,
                |item| item.inspect(base, skip, scanned),
                |item, probe| {
                    update_barrier::checkpoint()?;
                    let SavedLocation { id, path, .. } = item;
                    match probe {
                        Probe::Reuse(details) => {
                            if let Some(details) = details {
                                pending.push(Change::Resample(id.clone(),details.to_string()));
                            }
                            reused += 1;
                        }
                        Probe::Excluded => {
                            pending.push(Change::Exclude(id.clone()));
                            updates += 1;
                        }
                        Probe::Detect => {
                            // Only the original detector may change identity or history.
                            // A missing installation is never deleted.
                            let p = Path::new(path);
                            let detection = (|| -> Result<_> {
                                if !p.try_exists()? {
                                    return Ok(None);
                                }
                                ordinary(p)?;
                                if !p.is_dir() {
                                    return Ok(None);
                                }
                                engines::detect(p, self.external.as_deref())
                            })();
                            match detection {
                                Ok(Some(game)) => {
                                    pending.push(Change::Redetect(Box::new(Detection::new(path,game))));
                                    updates += 1;
                                }
                                Ok(None) => {
                                    // An incomplete package and an absent directory are different states.
                                    if indexing::confirmed_absent(base, p).unwrap_or(false) {
                                        pending.push(Change::Missing(id.clone()));
                                        updates += 1;
                                    } else {
                                        partial = true;
                                        warnings.push(format!("{path}: Installation could not be verified"));
                                    }
                                }
                                Err(e) => {
                                    partial = true;
                                    warnings.push(format!("{path}: {e}"));
                                }
                            }
                        }
                    }
                    checked += 1;
                    organization::progress(&self.home, &root, checked, changed + updates);
                    Ok(())
                },
            )?;
            if cancelled {
                break;
            }
            if pending.is_empty() && !partial {
                snapshot.verify(self)?;
                continue;
            }
            let tx = snapshot.reserve(self,false)?;
            updates = 0;
            for patch in pending {
                updates += patch.store(&tx,&root)?;
            }
            if organization::cancelled(&self.home) {
                cancelled = true;
                break;
            }
            if partial {
                tx.execute(
                    "UPDATE scan_state SET state='partial' WHERE path=?",
                    [&root],
                )?;
            }
            // A path check cannot advance the time of the last discovery.
            tx.commit()?;
            changed += updates;
        }
        Ok(
            json!({"checked":checked,"changed":changed,"reused":reused,"cancelled":cancelled,"warnings":warnings}),
        )
    }
}
