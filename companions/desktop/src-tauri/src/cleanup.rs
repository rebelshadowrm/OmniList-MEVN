use super::*;
use crate::lifecycle::{bundle, tree};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const QUARANTINE: &str = ".omnilist-cleanup";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    installation: String,
    path: PathBuf,
    #[serde(default)]
    retained: bool,
    #[serde(default)]
    archive: bool,
    review: Option<String>,
    #[serde(default)]
    accept_replacement: bool,
}

#[derive(serde::Serialize)]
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
pub(super) fn digest(value: &impl serde::Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

#[cfg(windows)]
pub(super) fn single_link(path: &Path) -> Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = fs::File::open(path)?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(unsafe { info.assume_init() }.nNumberOfLinks == 1)
}
#[cfg(unix)]
pub(super) fn single_link(path: &Path) -> Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(fs::metadata(path)?.nlink() == 1)
}
pub(super) fn within(candidate: &Path, parent: &Path) -> bool {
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
pub(super) fn size_of(target: &Path) -> Result<u64> {
    let mut bytes = 0u64;
    for entry in WalkDir::new(target).follow_root_links(false) {
        let item = entry?;
        ordinary(item.path())?;
        if item.file_type().is_file() {
            ensure!(
                single_link(item.path())?,
                "A file is shared through a hard link"
            );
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
    fn discard_activated_previous(
        &self,
        selection: &Selection,
        acknowledge: bool,
    ) -> Result<Value> {
        ensure!(
            selection.retained && selection.accept_replacement,
            "Try the active version and accept it before setting aside your rollback copy"
        );
        // A second, independent purge review is mandatory even for an accepted update.
        self.quarantine_one(selection, acknowledge)
    }

    pub(super) fn removal_lock(&self) -> Result<fs::File> {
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
        fs2::FileExt::try_lock_exclusive(&file).context("Another cleanup or release operation is running")?;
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
                self.active(&selection.installation)? == current,
                "The active installation is no longer available"
            );
            self.check_closed(&media, bundle(&current))?;
            let previous: Option<String> = self
                .db
                .query_row(
                    "SELECT CASE WHEN original=?1 THEN prior_digest ELSE digest END FROM managed
                 WHERE installation=?2 AND ((original=?1 AND status='active') OR
                    (destination=?1 AND status='rolled back')) ORDER BY rowid DESC LIMIT 1",
                    params![path_text(&original)?, selection.installation],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            ensure!(
                previous.as_deref() == Some(&tree(bundle(&original), None)?),
                "Retained installation changed or lacks a verified operation. Keep it for review."
            );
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
            self.strings("SELECT path FROM root WHERE path=?", [path_text(&root)?])?
                .len()
                == 1,
            "The registered drive or game root has changed"
        );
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
                !(within(&target, bundle(&other)) || within(bundle(&other), &target)),
                "Directory overlaps another registered installation"
            );
        }
        let pending = self.strings(
            "SELECT container FROM managed WHERE status IN ('ready','staging')
             UNION SELECT container FROM zip_install WHERE state IN ('ready','staging')",
            [],
        )?;
        ensure!(
            pending
                .iter()
                .all(|p| !within(&target, Path::new(p)) && !within(Path::new(p), &target)),
            "Directory overlaps a pending update"
        );
        if selection.retained {
            self.check_replacement_saves(&selection.installation, &target)?;
        }
        let detection = renpy::detect(&original, self.external.as_deref())?
            .context("No game could be verified at this location")?;
        ensure!(
            !detection.coverage.contains("incomplete") && !detection.coverage.contains("uncertain"),
            "Save discovery is incomplete or ambiguous. Review the save locations first."
        );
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
        self.check_save_ownership(&selection.installation, &media, &target, &saves)?;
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
    fn check_replacement_saves(&self, installation: &str, target: &Path) -> Result<()> {
        // An update preserves the old manual override when the replacement
        // has no equivalent save folder. Both copies share one installation ID.
        let active = self.strings(
            "SELECT path FROM save_location WHERE installation=?1
             UNION SELECT path FROM manual_save WHERE installation=?1",
            [installation],
        )?;
        ensure!(
            active.iter().all(|raw| {
                let path = Path::new(raw);
                !within(path, target) && !within(target, path)
            }),
            "The active replacement still uses saves in this copy. Review its save locations first."
        );
        Ok(())
    }
    pub(super) fn check_save_ownership(
        &self,
        installation: &str,
        media: &str,
        target: &Path,
        saves: &[PathBuf],
    ) -> Result<()> {
        for raw in self.strings("SELECT path FROM save_location WHERE installation!=?1 AND installation NOT IN (SELECT installation FROM embedded_copy WHERE package=?1)
            UNION SELECT path FROM manual_save WHERE installation!=?1 AND installation NOT IN (SELECT installation FROM embedded_copy WHERE package=?1)
            UNION SELECT path FROM historical_save WHERE media!=?2",params![installation,media])?{
            let path=Path::new(&raw);
            ensure!(!within(path,target) && !within(target,path),"Another game uses saves inside this directory");
            ensure!(!saves.iter().any(|save| within(path,save) || within(save,path)),
                "A selected save folder is shared with another installation. Review its ownership first.");
        }
        Ok(())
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
        let mut library = self.library()?;
        if self.scoped {
            self.desktop_overlay(&mut library)?;
        }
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
            let rating = if game["accountTracked"] == true { &game["accountRating"] } else { &game["rating"] };
            candidates.push(json!({"installation":line["id"],"path":line["path"],"title":game["title"],"rating":rating,
                "playedVersion":game["playedVersion"],"version":line["version"],"reason":reason,"retained":false,"accountTracked":game["accountTracked"]==true,
                "coverage":line["details"]["coverage"],"previousSnapshots":line["snapshots"].as_array().map(Vec::len)}));
            for path in self.strings(
                "SELECT path FROM retained WHERE installation=? AND NOT EXISTS(
                    SELECT 1 FROM removal q WHERE q.original=retained.path AND q.state IN
                    ('prepared','quarantined','purging','restoring','purge interrupted'))",
                [line["id"].as_str().unwrap()],
            )? {
                candidates.push(json!({"installation":line["id"],"path":path,"title":game["title"],"rating":rating,
                    "playedVersion":game["playedVersion"],"version":null,"reason":"Retained rollback copy","retained":true,"accountTracked":game["accountTracked"]==true,"coverage":"Verify before removal"}));
            }
        }
        Ok(json!(candidates))
    }
    fn copies_to_keep(
        &self,
        media: &str,
        installation: &str,
        original: &Path,
        retained: bool,
    ) -> Result<(Vec<String>, String)> {
        let copies = self.strings("SELECT path FROM installation WHERE media_id=?1 AND available=1 AND path!=?2
            AND id NOT IN (SELECT installation FROM embedded_copy)
            UNION SELECT r.path FROM retained r JOIN installation i ON i.id=r.installation
            WHERE i.media_id=?1 AND r.path!=?2 AND NOT EXISTS(SELECT 1 FROM removal q WHERE q.original=r.path
              AND q.state IN ('prepared','quarantined','purging','restoring','purge interrupted')) ORDER BY path",
            params![media,path_text(original)?])?;
        for path in &copies {
            let other = directory(Path::new(path))
                .context("Another copy is unavailable. Check its drive and scan again.")?;
            ensure!(
                other == Path::new(path)
                    && !within(bundle(&other), bundle(original))
                    && !within(bundle(original), bundle(&other)),
                "A copy to keep overlaps this installation or has moved"
            );
        }
        let replacement = if retained {
            let active = self.active(installation)?;
            ensure!(
                copies.iter().any(|p| Path::new(p) == active)
                    && renpy::detect(&active, self.external.as_deref())?.is_some(),
                "Check the active replacement before removing your rollback copy."
            );
            self.check_closed(media, bundle(&active))?;
            Some(tree(bundle(&active), None)?)
        } else {
            None
        };
        let proof = digest(&(&copies, replacement))?;
        Ok((copies, proof))
    }
    fn review_candidate(&self, c: &Candidate, archive: bool) -> Result<Value> {
        ensure!(!self.scoped || archive,
            "Verify the signed-in Website record and history before quarantine.");
        ensure!(
            !archive || !c.coverage.contains("unresolved"),
            "Resolve save ownership before archiving with the account."
        );
        let (copies, copy_digest) =
            self.copies_to_keep(&c.media, &c.installation, &c.original, c.retained)?;
        let account = if archive {
            self.archive_record(&c.media)?
        } else {
            Value::Null
        };
        let bytes = size_of(&c.target)?;
        let tree_digest = tree(&c.target, None)?;
        let mut external = vec![];
        let mut saves = 0;
        for save in &c.saves {
            if !within(save, &c.target) {
                external.push(tree(save, None)?);
            }
            for file in WalkDir::new(save).follow_root_links(false) {
                let file = file?;
                ordinary(file.path())?;
                if file.file_type().is_file() {
                    ensure!(
                        single_link(file.path())?,
                        "A save is shared through a hard link"
                    );
                    saves += 1;
                }
            }
        }
        let review = digest(&(c, &copy_digest, &tree_digest, &external, &account["digest"]))?;
        let account_summary = archive.then(||json!({"rating":account["tracking"]["rating"],
            "playedVersion":account["tracking"]["lastPlayedVersion"]["value"], "lastPlay":account["lastPlay"],
            "status":account["tracking"]["status"], "notes":account["tracking"]["notes"].is_string(),
            "events":account["events"].as_array().map(Vec::len)}));
        Ok(
            json!({"installation":c.installation,"path":c.original,"target":c.target,"title":c.title,
            "retained":c.retained,"bytes":bytes,"saves":c.saves,"saveFiles":saves,"coverage":c.coverage,
            "unresolved":c.coverage.contains("unresolved"),"copies":copies,"archive":archive,
            "account":account_summary,"review":review,"tree":tree_digest,"accountDigest":account["digest"],
            "copyDigest":copy_digest,"external":external}),
        )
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
                let review = self.review_candidate(&c, selection.archive)?;
                bytes = bytes.saturating_add(review["bytes"].as_u64().unwrap_or_default());
                Ok::<_, anyhow::Error>(review)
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
            let result = if s.retained {
                self.discard_activated_previous(s, acknowledge)
            } else {
                self.quarantine_one(s, acknowledge)
            };
            rows.push(result.unwrap_or_else(|e| json!({"path":s.path,"error":e.to_string()})));
        }
        Ok(json!({"rows":rows,"reclaimed":0}))
    }
    fn quarantine_one(&self, selection: &Selection, acknowledge: bool) -> Result<Value> {
        // Network reads must not hold a SQLite write lock.
        let candidate = self.cleanup_candidate(selection)?;
        self.check_closed(&candidate.media, &candidate.target)?;
        let proof = self.review_candidate(&candidate, selection.archive)?;
        ensure!(
            selection.review.is_some() && selection.review.as_deref() == proof["review"].as_str(),
            "Installation, saves, copies or account changed. Measure the selection again."
        );
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let c = self.cleanup_candidate(selection)?;
        ensure!(
            digest(&c)? == digest(&candidate)?,
            "Installation changed after review"
        );
        self.check_closed(&c.media, &c.target)?;
        ensure!(
            acknowledge
                || (!c.coverage.contains("unresolved")
                    && proof["saveFiles"].as_u64().is_some_and(|count| count > 0)),
            "Review unresolved or absent saves and acknowledge the remaining uncertainty"
        );
        let bytes = proof["bytes"].as_u64().context("Missing size review")?;
        let backup = self.backup_roots(
            Some(&c.installation),
            None,
            c.saves.clone(),
            &c.coverage,
            true,
        )?;
        let sid = backup["snapshot"]
            .as_str()
            .context("Missing backup receipt")?;
        // A valid manifest alone cannot demonstrate that its contents can be
        // restored. Recover each selected save to a new independent directory
        // and retain that verified copy after restore or purge.
        let recover = selection.archive && proof["saveFiles"].as_u64().is_some_and(|count|count>0);
        let recovered = self.check_snapshot(sid, false, recover)?;
        ensure!(recovered["verified"]==true && recovered["count"]==proof["saveFiles"],
            "The independent recovery does not cover the reviewed saves.");
        self.check_quarantined_saves(sid, &c.target, &c.target, false)?;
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
        if recover {
            let location = recovered["recovery"].as_str().context("Missing independent save recovery")?;
            let path=directory(Path::new(location))?;
            ensure!(path.parent()==Some(&*self.home.join("recovery")) && !within(&path,&c.target),
                "Save recovery must be outside the installation.");
            tx.execute("INSERT INTO removal_recovery VALUES(?,?,?)",
                params![operation,location,tree(&path,None)?])?;
        }
        tx.execute(
            "INSERT INTO removal_guard VALUES(?,?,?,?,?,?,?)",
            params![
                operation,
                c.media,
                proof["tree"].as_str(),
                proof["accountDigest"].as_str(),
                proof["copyDigest"].as_str(),
                serde_json::to_string(&c.saves)?,
                c.coverage
            ],
        )?;
        tx.commit()?;
        if selection.archive {
            ensure!(
                self.archive_record(&c.media)?["digest"] == proof["accountDigest"],
                "Account history changed during backup. Measure the installation again."
            );
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.check_closed(&c.media, &c.target)?;
        let external = c
            .saves
            .iter()
            .filter(|p| !within(p, &c.target))
            .map(|p| tree(p, None))
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            proof["external"] == json!(external)
                && proof["copyDigest"]
                    == self
                        .copies_to_keep(&c.media, &c.installation, &c.original, c.retained)?
                        .1,
            "The saves or copies you wanted to keep changed during backup. Review again."
        );
        ensure!(
            digest(&self.cleanup_candidate(selection)?)? == digest(&c)?
                && tree(&c.target, None)?
                    == proof["tree"]
                        .as_str()
                        .context("Missing installation digest")?
                && size_of(&c.target)? == bytes,
            "Installation changed during backup"
        );
        self.check_quarantined_saves(sid, &c.target, &c.target, false)?;
        ensure!(
            directory(&pending)? == pending && !present(&destination)?,
            "Quarantine location changed"
        );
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
            json!({"id":operation,"path":c.original,"bytes":bytes,"snapshot":sid,"state":"quarantined",
                "archive":selection.archive, "verifiedFiles":backup["files"],"recovery":recovered["recovery"]}),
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
        // The caller owns the cleanup lock. Reading ordinary history doesn't
        // need a SQLite writer. Inspect interrupted operations before taking
        // one, as even a directory check can stall on a disconnected drive.
        let pending = self.strings(
            "SELECT id FROM removal WHERE state IN ('prepared','restoring','purging')",
            [],
        )?;
        let mut observed = Vec::new();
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
            if state == "purging" || target != destination {
                observed.push((operation, state, target, destination));
            }
        }
        if observed.is_empty() {
            return Ok(());
        }
        // finish_removal already owns an explicit transaction. History
        // recovery takes a short reservation only when it found a change.
        let recovery = self.db.is_autocommit()
            .then(|| crate::database::writer(&self.db, "removal_recovery"))
            .transpose()?;
        for (operation, state, target, destination) in observed {
            ensure!(self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM removal WHERE id=? AND state=?)",
                params![operation, state], |r| r.get::<_, bool>(0),
            )?, "Cleanup changed while checking its history. Refresh and try again.");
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
        if let Some(tx) = recovery {
            tx.commit()?;
        }
        Ok(())
    }
    pub(super) fn removal_history(&self) -> Result<Value> {
        let _lock = self.removal_lock()?;
        self.reconcile_removals()?;
        let rows=self.strings("SELECT json_object('id',r.id,'installation',r.installation,'title',m.title,'path',r.original,'target',r.target,'quarantine',r.quarantine,'state',r.state,'snapshot',r.snapshot,'fileCount',(SELECT json_array_length(s.manifest,'$.files') FROM snapshot s WHERE s.id=r.snapshot),'bytes',r.bytes,'estimatedBytes',r.bytes,'retained',r.retained,'created',r.created,
            'recovery',(SELECT path FROM removal_recovery WHERE operation=r.id)) FROM removal r JOIN installation i ON i.id=r.installation JOIN media m ON m.id=i.media_id ORDER BY r.created DESC",[])?;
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
    fn check_purge_ownership(&self, id: &str, media: &str, target: &Path) -> Result<()> {
        let (installation,original,retained,copy_digest,saves,coverage):(String,String,bool,String,String,String)=self.db.query_row(
            "SELECT r.installation,r.original,r.retained,g.copy_digest,g.save_paths,g.coverage FROM removal r JOIN removal_guard g ON g.operation=r.id
             JOIN installation i ON i.id=r.installation AND i.media_id=g.media JOIN root ON root.path=r.root
             WHERE r.id=? AND r.state='quarantined' AND g.media=?",
            params![id,media], |row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?)))?;
        ensure!(
            !coverage.contains("unresolved"),
            "Unknown save locations. Restore and review them before permanent deletion."
        );
        ensure!(
            !present(target)? && bundle(Path::new(&original)) == target,
            "The original location changed. Review the replacement first."
        );
        if retained {
            self.check_replacement_saves(&installation, target)?;
        }
        self.check_save_ownership(
            &installation,
            media,
            target,
            &serde_json::from_str::<Vec<PathBuf>>(&saves)?,
        )?;
        ensure!(
            copy_digest
                == self
                    .copies_to_keep(media, &installation, Path::new(&original), retained)?
                    .1,
            "The copies you chose to keep have changed. Restore and review before deleting."
        );
        Ok(())
    }
    pub(super) fn purge_preview(&self, id: &str) -> Result<Value> {
        ensure!(
            uuid::Uuid::parse_str(id)?.to_string() == id,
            "Invalid removal ID"
        );
        let (root,target,quarantine,snapshot,media,tree_digest,account_digest,bytes):
            (String,String,String,String,String,String,Option<String>,u64) = self.db.query_row(
            "SELECT r.root,r.target,r.quarantine,r.snapshot,g.media,g.tree_digest,g.account_digest,r.bytes
             FROM removal r JOIN removal_guard g ON g.operation=r.id
             JOIN installation i ON i.id=r.installation AND i.media_id=g.media
             JOIN root ON root.path=r.root WHERE r.id=? AND r.state='quarantined'
             AND (r.retained=0 OR (i.available=1 AND EXISTS(SELECT 1 FROM retained
                 WHERE installation=i.id AND path=r.original)))",
             [id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?)))
             .context("No complete quarantine receipt for this copy. Keep or restore it.")?;
        let root = directory(Path::new(&root))?;
        let folder = directory(Path::new(&quarantine))?;
        let target = Path::new(&target);
        ensure!(
            folder == root.join(QUARANTINE).join(id)
                && target.starts_with(&root)
                && target != root
                && !target.starts_with(root.join(QUARANTINE)),
            "Invalid quarantine location"
        );
        ensure!(!self.scoped || account_digest.is_some(),
            "Restore this copy first and verify the signed-in account before quarantine.");
        self.check_purge_ownership(id, &media, target)?;
        for path in self.strings(
            "SELECT path FROM root UNION SELECT path FROM installation
            UNION SELECT path FROM save_location UNION SELECT path FROM historical_save
            UNION SELECT path FROM manual_save UNION SELECT path FROM retained",
            [],
        )? {
            ensure!(
                !within(Path::new(&path), &folder),
                "Another record uses a path inside quarantine"
            );
        }
        self.check_closed(&media, &folder)?;
        let verified = self.check_snapshot(&snapshot, false, false)?;
        if account_digest.is_some() && verified["count"].as_u64().is_some_and(|count|count>0) {
            let (path,expected):(String,String)=self.db.query_row(
                "SELECT path,digest FROM removal_recovery WHERE operation=?",[id],|r|Ok((r.get(0)?,r.get(1)?)))
                .optional()?.context("Restore and verify an independent save recovery before permanent deletion.")?;
            let path=directory(Path::new(&path))?;
            ensure!(path.parent()==Some(&*self.home.join("recovery")) && tree(&path,None)?==expected,
                "The separate recovery changed. Keep this copy and verify the saves.");
        }
        self.check_quarantined_saves(&snapshot, target, &folder, false)?;
        ensure!(
            tree(&folder, None)? == tree_digest && size_of(&folder)? == bytes,
            "Files changed in quarantine. Keep the files and review the backup."
        );
        if let Some(expected) = &account_digest {
            ensure!(
                self.archive_record(&media)?["digest"] == *expected,
                "Account history changed after quarantine. Restore and review the installation."
            );
        }
        let review = digest(&(
            id,
            &root,
            target,
            &folder,
            &snapshot,
            &media,
            &tree_digest,
            &account_digest,
            bytes,
        ))?;
        Ok(
            json!({"id":id,"quarantine":folder,"path":target,"snapshot":snapshot,"fileCount":verified["count"],
            "archive":account_digest.is_some(),"review":review,"tree":tree_digest,"bytes":bytes}),
        )
    }
    pub(super) fn finish_removal(
        &self,
        id: &str,
        purge: bool,
        confirmation: &str,
        review: Option<&str>,
    ) -> Result<Value> {
        let uuid = uuid::Uuid::parse_str(id)?;
        ensure!(uuid.to_string() == id, "Invalid removal ID");
        let _lock = self.removal_lock()?;
        let proof = if purge {
            ensure!(
                confirmation == "PERMANENTLY DELETE" && review.is_some(),
                "Review and approve permanent deletion separately"
            );
            let proof = self.purge_preview(id)?;
            ensure!(
                proof["review"].as_str() == review,
                "Purge selection changed. Review again."
            );
            proof
        } else {
            Value::Null
        };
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
        ensure!(state == "quarantined", "Removal is not eligible");
        self.check_closed(&media, &folder)?;
        if purge {
            let snapshot = snapshot.as_deref().context("No backup receipt")?;
            self.check_snapshot(snapshot, false, false)?;
            self.check_quarantined_saves(snapshot, target, &folder, false)?;
            let bytes = size_of(&folder)?;
            ensure!(
                proof["snapshot"] == snapshot
                    && proof["bytes"] == bytes
                    && proof["quarantine"] == quarantine
                    && proof["tree"] == tree(&folder, None)?,
                "Quarantine changed during deletion review"
            );
            self.check_closed(&media, &folder)?;
            ensure!(!self.scoped || proof["archive"] == true,
                "Restore this copy first and verify the signed-in account before quarantine.");
            self.check_purge_ownership(id, &media, target)?;
            tx.execute("UPDATE removal SET state='purging' WHERE id=?", [id])?;
            tx.commit()?;
            let before = fs2::available_space(&root).ok();
            ensure!(
                directory(&folder)? == root.join(QUARANTINE).join(id),
                "Quarantine path changed"
            );
            if let Err(e) = fs::remove_dir_all(&folder) {
                self.db.execute(
                    "UPDATE removal SET state='purge interrupted' WHERE id=?",
                    [id],
                )?;
                return Err(e).context("Permanent removal was interrupted");
            }
            let free_delta = before.zip(fs2::available_space(&root).ok()).map(|(a, b)| {
                (b as i128 - a as i128).clamp(i64::MIN as i128, i64::MAX as i128) as i64
            });
            let tx = self.db.unchecked_transaction()?;
            self.record_purged(id)?;
            tx.commit()?;
            Ok(
                json!({"purged":true,"removedBytes":bytes,"freeSpaceDelta":free_delta,"path":original}),
            )
        } else {
            ensure!(!present(target)?, "Original location is occupied");
            let parent = target.parent().context("Missing original parent")?;
            ensure!(
                directory(parent)? == parent && !target.starts_with(root.join(QUARANTINE)),
                "Original path changed. Review the registered root."
            );
            if let Some(expected) = self
                .db
                .query_row(
                    "SELECT tree_digest FROM removal_guard WHERE operation=?",
                    [id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                ensure!(
                    tree(&folder, None)? == expected,
                    "Quarantined files changed. Keep the folder for manual recovery."
                );
            }
            tx.execute("UPDATE removal SET state='restoring' WHERE id=?", [id])?;
            tx.commit()?;
            fs::rename(&folder, target)?;
            self.record_restored(id)?;
            Ok(json!({"restored":true,"path":original}))
        }
    }
}
