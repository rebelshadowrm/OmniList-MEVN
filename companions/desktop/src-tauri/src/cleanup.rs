use super::*;
use crate::lifecycle::bundle;
use std::collections::HashSet;

const QUARANTINE: &str = ".omnilist-cleanup";
#[derive(Deserialize)]
pub struct Selection {
    installation: String,
    path: PathBuf,
    #[serde(default)]
    retained: bool,
}

struct Candidate {
    installation: String,
    media: String,
    root: PathBuf,
    original: PathBuf,
    target: PathBuf,
    title: String,
    retained: bool,
    saves: Vec<PathBuf>,
    coverage: String,
}
fn within(candidate: &Path, parent: &Path) -> bool {
    #[cfg(windows)]
    {
        let norm = |p: &Path| {
            dunce::simplified(p)
                .to_string_lossy()
                .replace('/', "\\")
                .to_lowercase()
        };
        Path::new(&norm(candidate)).starts_with(norm(parent))
    }
    #[cfg(not(windows))]
    candidate.starts_with(parent)
}
fn size_of(target: &Path) -> Result<u64> {
    let mut bytes = 0u64;
    for entry in WalkDir::new(target).follow_root_links(false) {
        let item = entry?;
        ordinary(item.path())?;
        if item.file_type().is_file() {
            bytes = bytes.saturating_add(item.metadata()?.len());
        } else {
            ensure!(item.file_type().is_dir(), "Cleanup found a special file");
        }
    }
    Ok(bytes)
}
fn running(target: &Path) -> bool {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_cwd(UpdateKind::Always),
    );
    system.processes().values().any(|process| {
        [process.exe(), process.cwd()]
            .into_iter()
            .flatten()
            .any(|p| p.is_absolute() && within(p, target))
    })
}
fn present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

impl Library {
    pub(super) fn discard_activated_previous(
        &self,
        installation: &str,
        path: &Path,
        expected: &str,
        approval: &str,
        snapshot: Option<&str>,
    ) -> Result<Value> {
        ensure!(
            approval == "PERMANENTLY DELETE",
            "Approve permanent deletion of the previous installation"
        );
        let selection = Selection {
            installation: installation.to_owned(),
            path: path.to_owned(),
            retained: true,
        };
        let (operation, folder) = {
            let _lock = self.removal_lock()?;
            ensure!(
                crate::lifecycle::tree(bundle(path), None)? == expected,
                "Previous installation changed after review"
            );
            let removed = self.quarantine_one(&selection, false, snapshot)?;
            let operation = removed["id"]
                .as_str()
                .context("Missing quarantine receipt")?
                .to_owned();
            let folder: String = self.db.query_row(
                "SELECT quarantine FROM removal WHERE id=?",
                [&operation],
                |r| r.get(0),
            )?;
            (operation, folder)
        };
        match (|| -> Result<Value> {
            ensure!(
                crate::lifecycle::tree(Path::new(&folder), None)? == expected,
                "Quarantined installation changed after review"
            );
            self.finish_removal(&operation, true, approval)
        })() {
            Ok(purged) => Ok(
                json!({"state":"purged","removedBytes":purged["removedBytes"],"removal":operation}),
            ),
            Err(error) => Ok(
                json!({"state":"check-removal","removedBytes":0,"removal":operation,"message":error.to_string()}),
            ),
        }
    }

    fn removal_lock(&self) -> Result<fs::File> {
        let lock = self.home.join("removal.lock");
        if lock.exists() {
            ordinary(&lock)?;
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        fs2::FileExt::try_lock_exclusive(&file).context("Another cleanup operation is running")?;
        Ok(file)
    }

    fn cleanup_candidate(&self, selection: &Selection) -> Result<Candidate> {
        let (media,root,original,title):(String,String,String,String)=self.db.query_row(
            "SELECT media_id,root,path,title FROM installation WHERE id=? AND id NOT IN (SELECT installation FROM embedded_copy)",
            [&selection.installation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        let root = directory(Path::new(&root))?;
        let current = PathBuf::from(original);
        let original = directory(&selection.path)?;
        let root = if selection.retained {
            ensure!(original != current, "Retained copy is currently active");
            ensure!(
                self.strings(
                    "SELECT path FROM retained WHERE path=? AND installation=?",
                    params![path_text(&original)?, selection.installation]
                )?
                .len()
                    == 1,
                "Unknown retained copy"
            );
            let roots = self.strings("SELECT path FROM root", [])?;
            let path = roots
                .iter()
                .find(|root| original.starts_with(root))
                .context("Retained copy is outside the registered roots")?;
            directory(Path::new(path))?
        } else {
            ensure!(
                original == current,
                "Selected path no longer belongs to the installation"
            );
            ensure!(
                self.strings(
                    "SELECT id FROM installation WHERE id=? AND available=1",
                    [&selection.installation]
                )?
                .len()
                    == 1,
                "Installation is unavailable"
            );
            root
        };
        let target = directory(bundle(&original))?;
        ensure!(
            target.starts_with(&root)
                && target != root
                && !target.starts_with(root.join(QUARANTINE)),
            "Cleanup requires a game directory inside its registered root"
        );
        ensure!(
            self.strings("SELECT path FROM root", [])?
                .iter()
                .all(|path| !within(Path::new(path), &target)),
            "Directory overlaps a registered library root"
        );
        let others=self.strings("SELECT path FROM installation WHERE id!=? AND id NOT IN (SELECT installation FROM embedded_copy)",[&selection.installation])?;
        for other in others.into_iter().map(PathBuf::from) {
            ensure!(
                !(target.starts_with(bundle(&other)) || bundle(&other).starts_with(&target)),
                "Directory overlaps another registered installation"
            );
        }
        let pending = self.strings(
            "SELECT container FROM managed WHERE status IN ('ready','staging')",
            [],
        )?;
        ensure!(
            pending
                .iter()
                .all(|p| !target.starts_with(p) && !Path::new(p).starts_with(&target)),
            "Directory overlaps a pending update"
        );
        let detection = renpy::detect(&original, self.external.as_deref())?
            .context("No game could be verified at this location")?;
        if !selection.retained {
            ensure!(
                detection.title == title,
                "Installation changed. Scan and review it again."
            );
        }
        let recorded = self.strings(
            "SELECT path FROM save_location WHERE installation=?",
            [&selection.installation],
        )?;
        if !selection.retained {
            ensure!(recorded.iter().all(|p|detection.saves.contains(&PathBuf::from(p))),"A previously detected save location is missing. Review the location before cleanup.");
        }
        let mut saves = detection.saves;
        for raw in self.strings(
            "SELECT path FROM manual_save WHERE installation=?",
            [&selection.installation],
        )? {
            let manual = PathBuf::from(raw);
            let path = if selection.retained {
                manual
                    .strip_prefix(&current)
                    .map(|r| original.join(r))
                    .unwrap_or(manual)
            } else {
                manual
            };
            saves.push(directory(&path)?);
        }
        for raw in self.strings("SELECT path FROM historical_save WHERE media=?", [&media])? {
            saves.push(directory(Path::new(&raw))?);
        }
        if !selection.retained {
            for raw in self.strings("SELECT s.path FROM save_location s JOIN embedded_copy e ON e.installation=s.installation WHERE e.package=?1 UNION SELECT s.path FROM manual_save s JOIN embedded_copy e ON e.installation=s.installation WHERE e.package=?1",[&selection.installation])?{
                saves.push(directory(Path::new(&raw))?);
            }
        }
        saves.sort();
        saves.dedup();
        for raw in &saves {
            ensure!(
                !target.starts_with(raw),
                "Save directory contains the installation"
            );
        }
        for raw in detection.suggestions {
            ensure!(saves.contains(&raw),"An unreviewed directory with persistent data was found. Add it to the game's selected saves first.");
        }
        // Compare known save paths across installations, including manually attached paths.
        for raw in self.strings("SELECT path FROM save_location WHERE installation!=?1 AND installation NOT IN (SELECT installation FROM embedded_copy WHERE package=?1) UNION SELECT path FROM manual_save WHERE installation!=?1 AND installation NOT IN (SELECT installation FROM embedded_copy WHERE package=?1) UNION SELECT path FROM historical_save WHERE media!=?2",params![selection.installation,media])?{
            let path=Path::new(&raw);
            ensure!(!within(path,&target),"Another game uses saves inside this directory");
        }
        Ok(Candidate {
            installation: selection.installation.clone(),
            media,
            root,
            original,
            target,
            title,
            retained: selection.retained,
            saves,
            coverage: detection.coverage.into(),
        })
    }
    pub(super) fn check_closed(&self, media: &str, target: &Path) -> Result<()> {
        self.reconcile_observers()?;
        let open:bool=self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM session s JOIN installation i ON i.id=s.installation WHERE i.media_id=? AND s.state IN ('observing','observer lost','launcher ended; game exit unknown'))",
            [media],|r|r.get(0))?;
        ensure!(
            !open,
            "Close the game and acknowledge any unobserved exits in History"
        );
        ensure!(!running(target), "A process is using this installation");
        Ok(())
    }
    pub(super) fn cleanup_candidates(&self) -> Result<Value> {
        let library = self.library()?;
        let media = library["media"].as_array().context("Missing media list")?;
        let rows = library["entries"]
            .as_array()
            .context("Missing installation list")?;
        let by_id: std::collections::HashMap<_, _> = media
            .iter()
            .filter_map(|m| Some((m["id"].as_str()?, m)))
            .collect();
        let mut candidates = vec![];
        for line in rows
            .iter()
            .filter(|e| e["available"] == true && e["embeddedIn"].is_null())
        {
            let Some(game) = line["media"].as_str().and_then(|m| by_id.get(m)) else {
                continue;
            };
            let superseded = game["active"] != line["id"]
                && game["trustedInstalledVersion"] == true
                && metadata::trusted_version(&line["details"])
                && line["version"]
                    .as_str()
                    .zip(game["version"].as_str())
                    .and_then(|(older, active)| metadata::compare(older, active))
                    .is_some_and(|order| order.is_lt());
            let reason = if superseded {
                "Superseded by active version"
            } else if game["newest"] != line["id"] && game["update"].is_string() {
                "Newer local copy"
            } else if game["installations"]
                .as_array()
                .is_some_and(|i| i.len() > 1)
            {
                "Multiple local copies"
            } else if game["personalState"] == "caught_up" {
                "Caught up"
            } else if game["personalState"] == "completed" {
                "Completed"
            } else {
                "Explicit selection"
            };
            candidates.push(json!({"installation":line["id"],"path":line["path"],"title":game["title"],"rating":game["rating"],
                "playedVersion":game["playedVersion"],"version":line["version"],"reason":reason,"retained":false,
                "coverage":line["details"]["coverage"],"previousSnapshots":line["snapshots"].as_array().map(Vec::len)}));
            for path in self.strings(
                "SELECT path FROM retained WHERE installation=?",
                [line["id"].as_str().unwrap()],
            )? {
                candidates.push(json!({"installation":line["id"],"path":path,"title":game["title"],"rating":game["rating"],
                    "playedVersion":game["playedVersion"],"version":null,"reason":"Retained rollback copy","retained":true,"coverage":"Verify before removal"}));
            }
        }
        Ok(json!(candidates))
    }
    pub(super) fn removal_preview(&self, selections: &[Selection]) -> Result<Value> {
        ensure!(
            !selections.is_empty() && selections.len() <= 250,
            "Select 1 to 250 installations"
        );
        let mut rows = vec![];
        let mut seen = HashSet::new();
        let mut bytes = 0u64;
        for selection in selections {
            ensure!(seen.insert(&selection.path), "Duplicate cleanup selection");
            let row = (|| {
                let c = self.cleanup_candidate(selection)?;
                self.check_closed(&c.media, &c.target)?;
                let size = size_of(&c.target)?;
                bytes = bytes.saturating_add(size);
                Ok::<_, anyhow::Error>(
                    json!({"installation":c.installation,"path":c.original,"target":c.target,"title":c.title,
                    "retained":c.retained,"bytes":size,"saves":c.saves,"coverage":c.coverage,"unresolved":c.coverage.contains("unresolved")}),
                )
            })();
            rows.push(row.unwrap_or_else(|e|json!({"installation":selection.installation,"path":selection.path,"retained":selection.retained,"error":e.to_string()})));
        }
        Ok(json!({"rows":rows,"bytes":bytes,"reclaimed":0}))
    }
    pub(super) fn quarantine(
        &self,
        selections: &[Selection],
        approved: bool,
        acknowledge: bool,
    ) -> Result<Value> {
        let _lock = self.removal_lock()?;
        ensure!(
            approved,
            "Explicitly approve the exact paths in the removal preview"
        );
        ensure!(
            !selections.is_empty() && selections.len() <= 250,
            "Select 1 to 250 installations"
        );
        let mut rows = vec![];
        for s in selections {
            let result = self.quarantine_one(s, acknowledge, None);
            rows.push(result.unwrap_or_else(|e| json!({"path":s.path,"error":e.to_string()})));
        }
        Ok(json!({"rows":rows,"reclaimed":0}))
    }
    fn quarantine_one(
        &self,
        selection: &Selection,
        acknowledge: bool,
        prior_snapshot: Option<&str>,
    ) -> Result<Value> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let c = self.cleanup_candidate(selection)?;
        self.check_closed(&c.media, &c.target)?;
        ensure!(
            acknowledge || (!c.coverage.contains("unresolved") && !c.saves.is_empty()),
            "Review unresolved or absent saves and acknowledge the remaining uncertainty"
        );
        let bytes = size_of(&c.target)?;
        let sid = if let Some(sid) = prior_snapshot {
            let verified = self.check_snapshot(sid, true, false)?;
            let locations: Vec<PathBuf> =
                serde_json::from_value(verified["manifest"]["locations"].clone())?;
            ensure!(
                c.saves.iter().all(|path| locations.contains(path)),
                "The save locations changed after the activation backup"
            );
            sid.to_owned()
        } else {
            let backup =
                self.backup_roots(Some(&c.installation), None, c.saves, &c.coverage, true)?;
            let sid = backup["snapshot"]
                .as_str()
                .context("Missing backup receipt")?;
            self.check_snapshot(sid, false, false)?;
            sid.to_owned()
        };
        let pending = c.root.join(QUARANTINE);
        fs::create_dir_all(&pending)?;
        ordinary(&pending)?;
        let operation = id();
        let destination = pending.join(&operation);
        ensure!(
            !present(&destination)?,
            "Quarantine destination already exists"
        );
        tx.execute("INSERT INTO removal(id,installation,root,original,target,quarantine,state,snapshot,bytes,retained) VALUES(?,?,?,?,?,?,'prepared',?,?,?)",
            params![operation,c.installation,path_text(&c.root)?,path_text(&c.original)?,path_text(&c.target)?,path_text(&destination)?,sid,bytes,c.retained])?;
        tx.commit()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.check_closed(&c.media, &c.target)?;
        let failure = fs::rename(&c.target, &destination).err();
        if let Some(e) = failure {
            tx.execute("UPDATE removal SET state='failed' WHERE id=?", [&operation])?;
            tx.commit()?;
            return Err(e)
                .context("Could not move the installation into quarantine; backup retained");
        }
        self.record_quarantine(&operation)?;
        tx.commit()?;
        Ok(
            json!({"id":operation,"path":c.original,"bytes":bytes,"snapshot":sid,"state":"quarantined"}),
        )
    }
    fn record_quarantine(&self, operation: &str) -> Result<()> {
        self.db.execute("UPDATE installation SET available=0 WHERE id=(SELECT installation FROM removal WHERE id=?1 AND retained=0) AND path=(SELECT original FROM removal WHERE id=?1)",[operation])?;
        self.db.execute("INSERT OR REPLACE INTO removed_installation SELECT r.installation,r.id FROM removal r JOIN installation i ON i.id=r.installation AND i.path=r.original WHERE r.id=? AND r.retained=0",[operation])?;
        self.db.execute(
            "UPDATE removal SET state='quarantined' WHERE id=?",
            [operation],
        )?;
        Ok(())
    }
    fn reconcile_removals(&self) -> Result<()> {
        let pending = self.strings(
            "SELECT id FROM removal WHERE state IN ('prepared','restoring','purging')",
            [],
        )?;
        for operation in pending {
            let (root, target, destination, state): (String, String, String, String) =
                self.db.query_row(
                    "SELECT root,target,quarantine,state FROM removal WHERE id=?",
                    [&operation],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
            if directory(Path::new(&root)).is_err() {
                continue;
            }
            let target = present(Path::new(&target))?;
            let destination = present(Path::new(&destination))?;
            match (state.as_str(), target, destination) {
                ("prepared", false, true) => self.record_quarantine(&operation)?,
                ("prepared", true, false) => {
                    self.db
                        .execute("UPDATE removal SET state='failed' WHERE id=?", [&operation])?;
                }
                ("restoring", true, false) => self.record_restored(&operation)?,
                ("restoring", false, true) => {
                    self.db.execute(
                        "UPDATE removal SET state='quarantined' WHERE id=?",
                        [&operation],
                    )?;
                }
                ("purging", _, false) => {
                    self.record_purged(&operation)?;
                }
                ("purging", _, true) => {
                    self.db.execute(
                        "UPDATE removal SET state='purge interrupted' WHERE id=?",
                        [&operation],
                    )?;
                }
                _ => {}
            }
        }
        Ok(())
    }
    pub(super) fn removal_history(&self) -> Result<Value> {
        let _lock = self.removal_lock()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.reconcile_removals()?;
        let rows=self.strings("SELECT json_object('id',r.id,'installation',r.installation,'title',m.title,'path',r.original,'target',r.target,'quarantine',r.quarantine,'state',r.state,'snapshot',r.snapshot,'fileCount',(SELECT json_array_length(s.manifest,'$.files') FROM snapshot s WHERE s.id=r.snapshot),'bytes',r.bytes,'estimatedBytes',r.bytes,'retained',r.retained,'created',r.created) FROM removal r JOIN installation i ON i.id=r.installation JOIN media m ON m.id=i.media_id ORDER BY r.created DESC",[])?;
        tx.commit()?;
        Ok(json!(rows
            .iter()
            .map(|row| serde_json::from_str::<Value>(row))
            .collect::<serde_json::Result<Vec<_>>>()?))
    }
    fn record_purged(&self, id: &str) -> Result<()> {
        self.db.execute("DELETE FROM retained WHERE path=(SELECT original FROM removal WHERE id=? AND retained=1)",[id])?;
        self.db
            .execute("UPDATE removal SET state='purged' WHERE id=?", [id])?;
        Ok(())
    }
    fn record_restored(&self, id: &str) -> Result<()> {
        self.db.execute("UPDATE installation SET available=1 WHERE id=(SELECT installation FROM removal WHERE id=?1 AND retained=0) AND path=(SELECT original FROM removal WHERE id=?1) AND NOT EXISTS(SELECT 1 FROM installation other WHERE other.path=installation.path AND other.available=1 AND other.id!=installation.id)",[id])?;
        self.db
            .execute("UPDATE removal SET state='restored' WHERE id=?", [id])?;
        Ok(())
    }
    pub(super) fn finish_removal(
        &self,
        id: &str,
        purge: bool,
        confirmation: &str,
    ) -> Result<Value> {
        let uuid = uuid::Uuid::parse_str(id)?;
        ensure!(uuid.to_string() == id, "Invalid removal ID");
        let _lock = self.removal_lock()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.reconcile_removals()?;
        let (root,original,target,quarantine,state,snapshot,media):(String,String,String,String,String,Option<String>,String)=tx.query_row(
            "SELECT r.root,r.original,r.target,r.quarantine,r.state,r.snapshot,i.media_id FROM removal r JOIN installation i ON i.id=r.installation WHERE r.id=?",
            [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?)))?;
        let root = directory(Path::new(&root))?;
        let folder = directory(Path::new(&quarantine))?;
        ensure!(
            folder == root.join(QUARANTINE).join(id),
            "Invalid quarantine path"
        );
        let target = Path::new(&target);
        ensure!(
            target.starts_with(&root) && target != root,
            "Invalid original path"
        );
        ensure!(
            state == "quarantined" || (purge && state == "purge interrupted"),
            "Removal is not eligible"
        );
        self.check_closed(&media, &folder)?;
        if purge {
            ensure!(
                confirmation == "PERMANENTLY DELETE",
                "Approve permanent deletion separately"
            );
            let snapshot = snapshot.as_deref().context("No backup receipt")?;
            self.check_snapshot(snapshot, false, false)?;
            self.check_quarantined_saves(snapshot, target, &folder, state == "purge interrupted")?;
            let bytes = size_of(&folder)?;
            tx.execute("UPDATE removal SET state='purging' WHERE id=?", [id])?;
            tx.commit()?;
            if let Err(e) = fs::remove_dir_all(&folder) {
                self.db.execute(
                    "UPDATE removal SET state='purge interrupted' WHERE id=?",
                    [id],
                )?;
                return Err(e).context("Permanent removal was interrupted");
            }
            let tx = self.db.unchecked_transaction()?;
            self.record_purged(id)?;
            tx.commit()?;
            Ok(json!({"purged":true,"removedBytes":bytes,"path":original}))
        } else {
            ensure!(!present(target)?, "Original location is occupied");
            directory(target.parent().context("Missing original parent")?)?;
            tx.execute("UPDATE removal SET state='restoring' WHERE id=?", [id])?;
            tx.commit()?;
            fs::rename(&folder, target)?;
            self.record_restored(id)?;
            Ok(json!({"restored":true,"path":original}))
        }
    }
}
