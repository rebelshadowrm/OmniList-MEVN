use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io,
    path::Component,
};
#[derive(Serialize, Deserialize)]
struct Item {
    location: usize,
    relative: PathBuf,
    bytes: u64,
    sha256: String,
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    #[serde(default)]
    coverage: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    cas: bool,
    locations: Vec<PathBuf>,
    files: Vec<Item>,
}
fn is_false(value: &bool) -> bool {
    !*value
}
pub(super) fn hash(p: &Path) -> Result<(u64, String)> {
    ordinary(p)?;
    ensure!(p.is_file(), "Expected regular file");
    let mut h = Sha256::new();
    let n = io::copy(&mut File::open(p)?, &mut h)?;
    Ok((n, format!("{:x}", h.finalize())))
}
pub(super) fn copy_new(src: &Path, dst: &Path) -> Result<()> {
    ordinary(src)?;
    ensure!(src.is_file(), "Expected regular file");
    let mut out = OpenOptions::new().write(true).create_new(true).open(dst)?;
    io::copy(&mut File::open(src)?, &mut out)?;
    out.sync_all()?;
    Ok(())
}
fn inventory(roots: &[PathBuf]) -> Result<BTreeMap<(usize, PathBuf), (u64, String)>> {
    let mut found = BTreeMap::new();
    for (i, root) in roots.iter().enumerate() {
        directory(root)?;
        for item in WalkDir::new(root).follow_root_links(false) {
            let item = item?;
            ordinary(item.path())?;
            if item.file_type().is_dir() {
                continue;
            }
            found.insert(
                (i, item.path().strip_prefix(root)?.to_owned()),
                hash(item.path())?,
            );
        }
    }
    Ok(found)
}
impl Library {
    pub(super) fn backup(&self, installation: &str) -> Result<Value> {
        let (path, title): (String, String) = self.db.query_row(
            "SELECT path,title FROM installation WHERE id=? AND available=1",
            [installation],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let d = renpy::detect(&directory(Path::new(&path))?, self.external.as_deref())?
            .context("Game missing")?;
        ensure!(d.title == title, "Game changed. Scan again.");
        let mut roots = d.saves;
        roots.sort();
        let recorded = self.strings(
            "SELECT path FROM save_location WHERE installation=?",
            [installation],
        )?;
        ensure!(
            roots.len() == recorded.len()
                && recorded.iter().all(|p| roots.contains(&PathBuf::from(p))),
            "Save locations changed. Scan again."
        );
        for raw in self.strings(
            "SELECT path FROM manual_save WHERE installation=?",
            [installation],
        )? {
            let path = directory(Path::new(&raw))?;
            if !roots.contains(&path) {
                roots.push(path)
            }
        }
        ensure!(
            roots
                .iter()
                .all(|p| !self.home.starts_with(p) && !p.starts_with(&self.home)),
            "Save location overlaps app data"
        );
        self.backup_roots(Some(installation), None, roots, d.coverage, false)
    }
    pub(super) fn save_backup_root(&self, path: Option<&Path>) -> Result<Value> {
        if let Some(path) = path {
            let path = directory(path)?;
            self.check_store_overlap(&path)?;
            self.db.execute(
                "INSERT OR REPLACE INTO backup_setting VALUES(1,?)",
                [path_text(&path)?],
            )?;
        }
        let stored = self.backup_root()?;
        let destination = stored.as_deref().unwrap_or(&self.home).join("snapshots");
        Ok(
            json!({"path":stored,"destination":destination,"available":stored.as_ref().is_none_or(|p|directory(p).is_ok())}),
        )
    }
    fn backup_root(&self) -> Result<Option<PathBuf>> {
        Ok(self
            .db
            .query_row("SELECT root FROM backup_setting WHERE slot=1", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .map(PathBuf::from))
    }
    fn check_store_overlap(&self, path: &Path) -> Result<()> {
        for raw in self.strings("SELECT path FROM root UNION SELECT path FROM save_location UNION SELECT path FROM manual_save UNION SELECT path FROM historical_save",[])?{
            let raw=Path::new(&raw);
            ensure!(!path.starts_with(raw)&&!raw.starts_with(path),"Backup storage must be outside registered game and save directories");
        }
        ensure!(
            !path.starts_with(&self.home) && !self.home.starts_with(path),
            "Choose a folder separate from application data"
        );
        Ok(())
    }
    pub(super) fn backup_historical(&self, media: &str) -> Result<Value> {
        let roots = self
            .strings(
                "SELECT path FROM historical_save WHERE media=? ORDER BY path",
                [media],
            )?
            .into_iter()
            .map(PathBuf::from)
            .collect();
        self.backup_roots(
            None,
            Some(media),
            roots,
            "Selected historical save locations",
            false,
        )
    }
    pub(super) fn backup_roots(
        &self,
        installation: Option<&str>,
        media: Option<&str>,
        mut roots: Vec<PathBuf>,
        coverage: &str,
        allow_empty: bool,
    ) -> Result<Value> {
        roots.sort();
        roots.dedup();
        ensure!(
            roots
                .iter()
                .all(|p| !self.home.starts_with(p) && !p.starts_with(&self.home)),
            "Save location overlaps app data"
        );
        let configured = self.backup_root()?;
        if let Some(root) = &configured {
            directory(root)?;
            self.check_store_overlap(root)?;
            ensure!(
                roots
                    .iter()
                    .all(|p| !root.starts_with(p) && !p.starts_with(root)),
                "Backup store overlaps a save directory"
            );
        }
        let storage = configured.as_ref().unwrap_or(&self.home);
        let before = inventory(&roots)?;
        ensure!(allow_empty || !before.is_empty(), "No save files found");
        let sid = id();
        let snapshots = storage.join("snapshots");
        fs::create_dir_all(&snapshots)?;
        ordinary(&snapshots)?;
        let blob_dir = storage.join("objects");
        if configured.is_some() {
            fs::create_dir_all(&blob_dir)?;
            ordinary(&blob_dir)?;
        }
        let stage = tempfile::tempdir_in(&snapshots)?;
        let mut files = vec![];
        for ((index, rel), (bytes, digest)) in &before {
            let source = roots[*index].join(rel);
            if configured.is_some() {
                let dst = blob_dir.join(digest);
                if !dst.try_exists()? {
                    let temp = tempfile::tempdir_in(&blob_dir)?;
                    let pending = temp.path().join("payload");
                    copy_new(&source, &pending)?;
                    ensure!(
                        hash(&pending)? == (*bytes, digest.clone()),
                        "Source changed during snapshot"
                    );
                    match fs::rename(&pending, &dst) {
                        Ok(()) => {}
                        Err(_) if dst.try_exists()? => {}
                        Err(e) => return Err(e.into()),
                    }
                }
                ensure!(
                    hash(&dst)? == (*bytes, digest.clone()),
                    "Stored save object failed verification"
                );
            } else {
                let dst = stage.path().join(files.len().to_string());
                copy_new(&source, &dst)?;
                ensure!(
                    hash(&dst)? == (*bytes, digest.clone()),
                    "Source changed during backup"
                );
            }
            files.push(Item {
                location: *index,
                relative: rel.clone(),
                bytes: *bytes,
                sha256: digest.clone(),
            });
        }
        ensure!(
            before == inventory(&roots)?,
            "Save set changed during backup. Close the game and retry."
        );
        let manifest = Manifest {
            locations: roots,
            files,
            coverage: Some(coverage.into()),
            cas: configured.is_some(),
        };
        let encoded = serde_json::to_string_pretty(&manifest)?;
        fs::write(stage.path().join("manifest.json"), &encoded)?;
        fs::rename(stage.path(), snapshots.join(&sid))?;
        self.db.execute(
            "INSERT INTO snapshot(id,installation,manifest) VALUES(?,?,?)",
            params![sid, installation, encoded],
        )?;
        if let Some(root) = configured {
            self.db.execute(
                "INSERT INTO snapshot_store VALUES(?,?)",
                params![sid, path_text(&root)?],
            )?;
        }
        if let Some(media) = media {
            self.db.execute(
                "INSERT INTO snapshot_owner VALUES(?,?)",
                params![sid, media],
            )?;
        }
        Ok(json!({"snapshot":sid,"files":manifest.files.len(),"coverage":manifest.coverage}))
    }
    pub(super) fn check_quarantined_saves(
        &self,
        snapshot: &str,
        original: &Path,
        quarantine: &Path,
        allow_missing: bool,
    ) -> Result<()> {
        let manifest: String = self.db.query_row(
            "SELECT manifest FROM snapshot WHERE id=?",
            [snapshot],
            |r| r.get(0),
        )?;
        let manifest: Manifest = serde_json::from_str(&manifest)?;
        for (location, root) in manifest.locations.iter().enumerate() {
            let Ok(relative) = root.strip_prefix(original) else {
                continue;
            };
            let moved = quarantine.join(relative);
            let present = if allow_missing && !moved.try_exists()? {
                BTreeMap::new()
            } else {
                inventory(&[moved])?
            };
            let expected = manifest
                .files
                .iter()
                .filter(|i| i.location == location)
                .map(|i| ((0, i.relative.clone()), (i.bytes, i.sha256.clone())))
                .collect::<BTreeMap<_, _>>();
            ensure!(present==expected,"Saves in quarantine changed since backup. Restore the installation and back it up again.");
        }
        Ok(())
    }
    pub(super) fn import_snapshot(&self, path: &Path, media: &str) -> Result<Value> {
        let path = directory(path)?;
        let sid = path
            .file_name()
            .and_then(|s| s.to_str())
            .context("Select a snapshot directory")?;
        uuid::Uuid::parse_str(sid)?;
        let parent = path
            .parent()
            .filter(|p| p.ends_with("snapshots"))
            .context("Expected a snapshot under the store's snapshots folder")?;
        let root = parent.parent().context("Missing save store")?;
        let encoded = read_manifest(&path)?;
        let m: Manifest = serde_json::from_str(&encoded)?;
        ensure!(m.cas, "Choose a portable save-only snapshot");
        verified(root, &path, &m)?;
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO snapshot(id,manifest) VALUES(?,?)",
            params![sid, encoded],
        )?;
        tx.execute(
            "INSERT INTO snapshot_store VALUES(?,?)",
            params![sid, path_text(root)?],
        )?;
        tx.execute(
            "INSERT INTO snapshot_owner VALUES(?,?)",
            params![sid, media],
        )?;
        tx.commit()?;
        Ok(json!({"snapshot":sid,"count":m.files.len()}))
    }
    pub(super) fn check_snapshot(&self, sid: &str, preview: bool, restore: bool) -> Result<Value> {
        let expected: String =
            self.db
                .query_row("SELECT manifest FROM snapshot WHERE id=?", [sid], |r| {
                    r.get(0)
                })?;
        self.recovery_selection(sid, expected, preview, restore, "all", None)
    }
    pub(super) fn recover_files(
        &self,
        sid: &str,
        mode: &str,
        to: Option<&Path>,
        preview: bool,
    ) -> Result<Value> {
        let expected: String =
            self.db
                .query_row("SELECT manifest FROM snapshot WHERE id=?", [sid], |r| {
                    r.get(0)
                })?;
        self.recovery_selection(sid, expected, true, !preview, mode, to)
    }
    fn recovery_selection(
        &self,
        sid: &str,
        expected: String,
        preview: bool,
        restore: bool,
        mode: &str,
        to: Option<&Path>,
    ) -> Result<Value> {
        ensure!(
            matches!(mode, "all" | "slots" | "persistent"),
            "Unknown file selection"
        );
        let store: Option<String> = self
            .db
            .query_row(
                "SELECT root FROM snapshot_store WHERE snapshot=?",
                [sid],
                |r| r.get(0),
            )
            .optional()?;
        let storage = store.as_deref().map(Path::new).unwrap_or(&self.home);
        let src = directory(&storage.join("snapshots").join(sid))?;
        ensure!(read_manifest(&src)? == expected, "Manifest mismatch");
        let m: Manifest = serde_json::from_str(&expected)?;
        verified(storage, &src, &m)?;
        let keep = |item: &Item| {
            let persistent = item
                .relative
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|v| {
                    v.eq_ignore_ascii_case("persistent")
                        || v.to_ascii_lowercase().starts_with("persistent.")
                });
            mode == "all"
                || (mode == "persistent" && persistent)
                || (mode == "slots"
                    && item
                        .relative
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("save")))
        };
        let count = m.files.iter().filter(|f| keep(f)).count();
        let mut destination = None;
        if restore {
            let parent = if let Some(to) = to {
                let path = directory(to)?;
                self.check_store_overlap(&path)?;
                path
            } else {
                self.home.join("recovery")
            };
            fs::create_dir_all(&parent)?;
            ordinary(&parent)?;
            let dest = parent.join(id());
            let stage = tempfile::tempdir_in(&parent)?;
            for (index, item) in m.files.iter().enumerate().filter(|(_, f)| keep(f)) {
                let out = stage
                    .path()
                    .join(item.location.to_string())
                    .join(&item.relative);
                fs::create_dir_all(out.parent().unwrap())?;
                ordinary(out.parent().unwrap())?;
                copy_new(&payload(storage, &src, &m, index, item)?, &out)?;
                ensure!(
                    hash(&out)? == (item.bytes, item.sha256.clone()),
                    "Recovery copy failed verification"
                );
            }
            fs::rename(stage.path(), &dest)?;
            destination = Some(dest)
        }
        Ok(
            json!({"verified":true,"count":count,"manifest":preview.then_some(m),"mode":mode,"recovery":destination,"snapshotLocation":src,"defaultRecoveryFolder":self.home.join("recovery")}),
        )
    }
}

fn read_manifest(src: &Path) -> Result<String> {
    use std::io::Read;
    let path = src.join("manifest.json");
    ordinary(&path)?;
    ensure!(path.is_file(), "Missing snapshot manifest");
    let mut out = String::new();
    File::open(path)?
        .take(32 * 1024 * 1024 + 1)
        .read_to_string(&mut out)?;
    ensure!(
        out.len() <= 32 * 1024 * 1024,
        "Snapshot manifest exceeds size limit"
    );
    Ok(out)
}
fn payload(storage: &Path, src: &Path, m: &Manifest, index: usize, item: &Item) -> Result<PathBuf> {
    if m.cas {
        ensure!(
            item.sha256.len() == 64 && item.sha256.bytes().all(|c| c.is_ascii_hexdigit()),
            "Invalid snapshot hash"
        );
        Ok(storage.join("objects").join(&item.sha256))
    } else {
        Ok(src.join(index.to_string()))
    }
}
fn verified(storage: &Path, src: &Path, m: &Manifest) -> Result<()> {
    for (index, item) in m.files.iter().enumerate() {
        ensure!(
            item.location < m.locations.len()
                && !item.relative.as_os_str().is_empty()
                && item
                    .relative
                    .components()
                    .all(|c| matches!(c, Component::Normal(v) if v.to_str().is_some_and(crate::lifecycle::safe_component))),
            "Invalid snapshot path"
        );
        ensure!(
            hash(&payload(storage, src, m, index, item)?)? == (item.bytes, item.sha256.clone()),
            "Hash mismatch for {}",
            item.relative.display()
        );
    }
    Ok(())
}
