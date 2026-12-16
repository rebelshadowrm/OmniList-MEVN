use super::*;
use crate::preservation::{copy_new, hash};

use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{File, OpenOptions},
    io::{self, Read},
};
pub(super) fn bundle(path: &Path) -> &Path {
    if path.ends_with("Contents/Resources/autorun") {
        path.ancestors().nth(3).unwrap_or(path)
    } else {
        path
    }
}
// Length-prefix names so distinct trees cannot produce the same digest input.
pub(super) fn tree(root: &Path, destination: Option<&Path>) -> Result<String> {
    directory(root)?;
    let mut digest = Sha256::new();
    for entry in WalkDir::new(root)
        .sort_by_file_name()
        .follow_root_links(false)
        .min_depth(1)
    {
        let entry = entry?;
        let path = entry.path();
        ordinary(path)?;
        let rel = path.strip_prefix(root)?;
        let name = path_text(rel)?.replace(std::path::MAIN_SEPARATOR, "/");
        digest.update((name.len() as u64).to_le_bytes());
        digest.update(name);
        let dest = destination.map(|d| d.join(rel));
        if entry.file_type().is_dir() {
            digest.update([0]);
            if let Some(d) = dest {
                fs::create_dir(d)?;
            }
            continue;
        }
        ensure!(entry.file_type().is_file(), "Unsupported file type");
        digest.update([1]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            digest.update((fs::metadata(path)?.permissions().mode() & 0o111).to_le_bytes());
        }
        digest.update(hash(path)?.1);
        if let Some(d) = dest {
            copy_new(path, &d)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(
                    &d,
                    fs::Permissions::from_mode(fs::metadata(path)?.permissions().mode() & 0o777),
                )?;
            }
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}
pub(super) fn safe_component(s: &str) -> bool {
    let base = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    renpy::leaf(s)
        && !s.chars().any(|c| c.is_control() || "<>\"|?*".contains(c))
        && !matches!(
            base.as_str(),
            "CON" | "NUL" | "AUX" | "PRN" | "CLOCK$" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|prefix| {
            base.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{b9}"
                        | "\u{b2}"
                        | "\u{b3}"
                )
            })
        })
}
const ZIP_ENTRIES: usize = 100_000;
const ZIP_ENTRY_BYTES: u64 = 16 << 30;
const ZIP_TOTAL_BYTES: u64 = 64 << 30;

fn staging_size(input: &Path) -> Result<u64> {
    ordinary(input)?;
    if input.is_dir() {
        return storage_review::size(input);
    }
    let mut archive = zip::ZipArchive::new(File::open(input)?)?;
    ensure!(archive.len() <= ZIP_ENTRIES, "ZIP entry limit exceeded");
    let mut bytes = 0u64;
    for index in 0..archive.len() {
        let item = archive.by_index_raw(index)?;
        ensure!(
            item.size() <= ZIP_ENTRY_BYTES,
            "ZIP unpacked size limit exceeded"
        );
        bytes = bytes
            .checked_add(item.size())
            .context("ZIP size overflow")?;
        ensure!(bytes <= ZIP_TOTAL_BYTES, "ZIP unpacked size limit exceeded");
    }
    Ok(bytes)
}

pub(super) fn staging_receipt(plan: &Value) -> Result<String> {
    let source = Path::new(plan["source"].as_str().context("Missing source package")?);
    let original = Path::new(
        plan["original"]
            .as_str()
            .context("Missing current installation")?,
    );
    let input_digest = if source.is_dir() {
        tree(source, None)?
    } else {
        hash(source)?.1
    };
    let current_digest = if source == bundle(original) {
        input_digest.clone()
    } else {
        tree(bundle(original), None)?
    };
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(plan, input_digest, current_digest))?)
    ))
}

fn unpack(src: &Path, target: &Path) -> Result<()> {
    ordinary(src)?;
    let mut archive = zip::ZipArchive::new(File::open(src)?)?;
    ensure!(archive.len() <= ZIP_ENTRIES, "ZIP entry limit exceeded");
    let mut total = 0u64;
    let mut names = HashSet::new();
    for index in 0..archive.len() {
        let mut item = archive.by_index(index)?;
        let name = item.name().trim_end_matches('/');
        ensure!(
            name.split('/').all(safe_component) && names.insert(name.to_lowercase()),
            "Unsafe or duplicate ZIP path"
        );
        let mode = item.unix_mode().unwrap_or(0);
        ensure!(
            matches!(mode & 0o170000, 0 | 0o040000 | 0o100000),
            "Only regular files and directories are supported"
        );
        let out = target.join(name);
        ensure!(out.starts_with(target), "Invalid ZIP destination");
        if item.is_dir() {
            fs::create_dir_all(&out)?;
            continue;
        }
        let size = item.size();
        total = total.checked_add(size).context("ZIP size overflow")?;
        ensure!(
            size <= ZIP_ENTRY_BYTES && total <= ZIP_TOTAL_BYTES,
            "ZIP unpacked size limit exceeded"
        );
        fs::create_dir_all(out.parent().context("Invalid ZIP entry")?)?;
        let mut file = OpenOptions::new().create_new(true).write(true).open(&out)?;
        ensure!(
            io::copy(&mut (&mut item).take(size + 1), &mut file)? == size,
            "ZIP size mismatch"
        );
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if mode & 0o111 != 0 {
                file.set_permissions(fs::Permissions::from_mode(0o755))?;
            }
        }
    }
    Ok(())
}
fn identify(root: &Path, external: Option<&Path>) -> Result<(PathBuf, renpy::Detection)> {
    let mut found = None;
    for e in WalkDir::new(root).follow_root_links(false) {
        let e = e?;
        ordinary(e.path())?;
        if e.file_type().is_dir() {
            if let Some(d) = renpy::detect(e.path(), external)? {
                ensure!(
                    found.is_none(),
                    "Multiple installations inside selection; select a single release"
                );
                found = Some((e.into_path(), d));
            }
        }
    }
    found.context("No supported Ren'Py installation found")
}

fn replacement_matches(current: &renpy::Detection, next: &renpy::Detection) -> Result<bool> {
    let authored = |d: &renpy::Detection| {
        d.title_source.ends_with("config.name")
            || d.title_source == "Ren'Py packaged build manifest"
    };
    let key = metadata::identity_key(&current.title);
    if !authored(current) || !authored(next) || key.is_empty() || key == "thenewgame" {
        return Ok(false);
    }
    ensure!(
        key == metadata::identity_key(&next.title)
            && updates::same_installment(
                [
                    &current.title,
                    "",
                    current.version.as_deref().unwrap_or_default()
                ],
                [&next.title, "", next.version.as_deref().unwrap_or_default()],
            ),
        "Replacement title or edition could not be verified for this Ren'Py game"
    );
    Ok(true)
}
impl Library {
    pub(super) fn active(&self, id: &str) -> Result<PathBuf> {
        let path: String = self.db.query_row(
            "SELECT path FROM installation WHERE id=? AND available=1",
            [id],
            |r| r.get(0),
        )?;
        directory(Path::new(&path))
    }
    fn reveal_save_path(&self, id: &str, installation: &Path) -> Result<PathBuf> {
        let manual = self.strings("SELECT path FROM manual_save WHERE installation=?", [id])?;
        let path = match manual.as_slice() {
            [path] => directory(Path::new(path))?,
            [] => renpy::detect(installation, self.external.as_deref())?
                .and_then(|detection| detection.primary_save)
                .context("No verified main save folder. Review save locations first.")?,
            _ => anyhow::bail!("Multiple selected save folders. Review save locations first."),
        };
        let evidence = super::play_evidence::inspect(&path, true);
        ensure!(
            !evidence.incomplete && (evidence.slots > 0 || evidence.persistent),
            "The selected folder could not be verified from save filenames."
        );
        Ok(path)
    }
    pub(super) fn reveal_installation(&self, id: &str, saves: bool) -> Result<Value> {
        let path = self.active(id)?;
        let path = if saves {
            self.reveal_save_path(id, &path)?
        } else {
            path
        };
        #[cfg(windows)]
        let program = "explorer.exe";
        #[cfg(target_os = "macos")]
        let program = "open";
        #[cfg(all(unix, not(target_os = "macos")))]
        let program = "xdg-open";
        let mut child = std::process::Command::new(program)
            .arg(dunce::simplified(&path))
            .spawn()?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(json!({"revealed":true}))
    }
    pub(super) fn plan(&self, id: &str, root: &Path, source: Option<&Path>) -> Result<Value> {
        let active = self.active(id)?;
        let root = directory(root)?;
        ensure!(
            self.strings("SELECT path FROM root", [])?
                .contains(&path_text(&root)?.to_owned()),
            "Choose a registered destination root"
        );
        let input = source.unwrap_or(bundle(&active));
        ordinary(input)?;
        let input = input.canonicalize()?;
        ensure!(
            !root.starts_with(&input)
                && !root.starts_with(bundle(&active))
                && !input.starts_with(&self.home)
                && !self.home.starts_with(&input),
            "Overlapping source, game, destination or application storage"
        );
        ensure!(
            !self.inside_installation(&root)?,
            "Destination root is inside a game"
        );
        let proposed = if input.is_dir() {
            let (_, d) = identify(&input, self.external.as_deref())?;
            if source.is_some() {
                let current = renpy::detect(&active, self.external.as_deref())?
                    .context("Current game is not supported")?;
                replacement_matches(&current, &d)?;
            }
            json!({"title":d.title,"version":d.version,"saves":d.saves,"coverage":d.coverage})
        } else {
            ensure!(
                input
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("zip")),
                "Select a directory or ZIP"
            );
            let hint = input
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(metadata::package);
            if let Some((title, version)) = hint {
                json!(format!("{title} {version} (ZIP filename estimate)"))
            } else {
                json!("ZIP metadata will be shown after staging")
            }
        };
        let staging_bytes = staging_size(&input)?;
        let saves = self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1 ORDER BY path",[id])?;
        let store = self.backup_root()?.unwrap_or_else(|| self.home.clone());
        let storage = storage_review::staging_volumes(
            bundle(&active),
            &input,
            &root,
            staging_bytes,
            &store,
            &saves,
        )?;
        Ok(
            json!({"original":active,"source":input,"root":root,"kind":if source.is_some(){"update"}else{"move"},"proposed":proposed,"stagingBytes":staging_bytes,"storage":storage,"currentSaves":saves,"warning":"Activation retains the existing installation. Review the save locations before activating the new copy."}),
        )
    }
    pub(super) fn inside_installation(&self, directory: &Path) -> Result<bool> {
        Ok(self
            .strings("SELECT path FROM installation WHERE available=1", [])?
            .iter()
            .any(|path| directory.starts_with(bundle(Path::new(path)))))
    }
    pub(super) fn stage(&self, id_: &str, root: &Path, source: Option<&Path>) -> Result<Value> {
        let plan = self.plan(id_, root, source)?;
        self.stage_plan(id_, plan, None)
    }
    pub(super) fn stage_plan(
        &self,
        id_: &str,
        plan: Value,
        owned_by: Option<&str>,
    ) -> Result<Value> {
        let input = Path::new(plan["source"].as_str().unwrap());
        let root = Path::new(plan["root"].as_str().unwrap());
        let staging_bytes = staging_size(input)?;
        ensure!(
            staging_bytes == plan["stagingBytes"],
            "Source package size changed. Preview it again."
        );
        ensure!(
            fs2::available_space(root)? >= staging_bytes,
            "Insufficient free space on the staging volume"
        );
        let op = id();
        let dest = root.join(format!("OmniList-{op}"));
        let inserted = self.db.execute("INSERT INTO managed(id,installation,kind,original,source,container,root,status)
            SELECT ?1,?2,?3,?4,?5,?6,?7,'staging' WHERE ?8 IS NULL OR (
                EXISTS(SELECT 1 FROM installation WHERE id=?2 AND path=?4 AND root=?8 AND available=1
                    AND id NOT IN (SELECT installation FROM embedded_copy)
                    AND id NOT IN (SELECT installation FROM removed_installation))
                AND EXISTS(SELECT 1 FROM root WHERE path=?7 AND NOT EXISTS(SELECT 1 FROM root_settings WHERE path=?7 AND role='backup'))
                AND NOT EXISTS(SELECT 1 FROM managed WHERE installation=?2 AND status IN ('staging','ready')))",
            params![op,id_,plan["kind"].as_str(),plan["original"].as_str(),path_text(input)?,path_text(&dest)?,path_text(root)?,owned_by])?;
        ensure!(
            inserted == 1,
            "Installation or destination changed, or a copy is already pending"
        );
        let mut container_created = false;
        let mut work = || -> Result<Value> {
            ordinary(root)?;
            fs::create_dir(&dest)?;
            container_created = true;
            // Retain the package basename, including a macOS .app suffix.
            let staging = tempfile::Builder::new()
                .prefix("release-")
                .tempdir_in(&dest)?;
            let payload = staging.path().join(if input.is_dir() {
                input.file_name().context("Select a package directory")?
            } else {
                input
                    .file_stem()
                    .filter(|name| name.to_str().is_some_and(safe_component))
                    .unwrap_or_else(|| std::ffi::OsStr::new("release"))
            });
            fs::create_dir(&payload)?;
            if input.is_dir() {
                let initial = tree(input, Some(&payload))?;
                ensure!(
                    tree(&payload, None)? == initial && tree(input, None)? == initial,
                    "Copy or source verification failed"
                );
            } else {
                unpack(input, &payload)?;
            }
            let (path, d) = identify(&payload, self.external.as_deref())?;
            if plan["kind"] == "update" {
                let current = renpy::detect(&self.active(id_)?, self.external.as_deref())?
                    .context("Current game is not supported")?;
                replacement_matches(&current, &d)?;
            }
            let digest = tree(bundle(&path), None)?;
            ensure!(self.db.execute("UPDATE managed SET status='ready',destination=?,digest=? WHERE id=? AND status='staging'",params![path_text(&path)?,digest,op])?==1,"Operation abandoned");
            let _ = staging.keep();
            Ok(
                json!({"operation":op,"destination":path,"title":d.title,"version":d.version,"saves":d.saves,"coverage":d.coverage,"plan":plan}),
            )
        };
        let result = work();
        if result.is_err() {
            // A failed attempt may have created its empty container before staging.
            if container_created {
                let _ = fs::remove_dir(&dest);
            }
            self.db.execute(
                "UPDATE managed SET status='failed' WHERE id=? AND status='staging'",
                [op],
            )?;
        }
        result
    }
    pub(super) fn protect(&self, i: &str) -> Result<Value> {
        let paths=self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1",[i])?;
        let d =
            renpy::detect(&self.active(i)?, self.external.as_deref())?.context("Game missing")?;
        let known = self.strings("SELECT path FROM save_location WHERE installation=?", [i])?;
        ensure!(
            d.saves.len() == known.len()
                && d.saves
                    .iter()
                    .all(|p| known.contains(&p.to_string_lossy().to_string())),
            "Save locations changed. Scan before activation."
        );
        let mut any = false;
        for path in paths {
            let path = directory(Path::new(&path))?;
            for e in WalkDir::new(path) {
                let e = e?;
                ordinary(e.path())?;
                any |= !e.file_type().is_dir();
            }
        }
        if any {
            self.backup_preoperation(i)
        } else {
            Ok(json!({"files":0,"coverage":d.coverage}))
        }
    }
    fn set_path(
        db: &Connection,
        i: &str,
        old: &Path,
        path: &Path,
        root: &Path,
        d: &renpy::Detection,
        same_release: bool,
    ) -> Result<()> {
        let old = path_text(old)?;
        let new = path_text(path)?;
        db.execute("UPDATE installation SET path=?,root=?,title=?,version=?,launcher=?,available=1 WHERE id=?",params![new,path_text(root)?,d.title,d.version,d.launcher.as_deref().map(path_text).transpose()?,i])?;
        let previous: Option<String> = db
            .query_row(
                "SELECT launcher FROM preference WHERE installation=?",
                [i],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let selected = previous
            .as_deref()
            .and_then(|p| Path::new(p).strip_prefix(bundle(Path::new(old))).ok())
            .map(|rel| bundle(path).join(rel))
            .filter(|p| d.launchers.contains(p));
        db.execute("UPDATE preference SET launcher=?,version=CASE WHEN ? THEN version ELSE NULL END WHERE installation=?",params![selected.as_deref().map(path_text).transpose()?,same_release,i])?;
        let mut stmt = db.prepare("SELECT path FROM manual_save WHERE installation=?")?;
        let manual = stmt
            .query_map([i], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for prior in manual {
            if let Ok(rel) = Path::new(&prior).strip_prefix(old) {
                let candidate = path.join(rel);
                // Keep the original override when a new release has no equivalent directory.
                if candidate.is_dir() {
                    let next = directory(&candidate)?;
                    db.execute(
                        "DELETE FROM manual_save WHERE installation=? AND path=?",
                        params![i, prior],
                    )?;
                    db.execute(
                        "INSERT OR IGNORE INTO manual_save VALUES(?,?)",
                        params![i, path_text(&next)?],
                    )?;
                }
            }
        }
        Self::observe(db, i, d)
    }
    pub(super) fn review(&self, op: &str) -> Result<Value> {
        let (i, old, new, status, kind): (String, String, String, String, String) =
            self.db.query_row(
                "SELECT installation,original,destination,status,kind FROM managed WHERE id=?",
                [op],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
        ensure!(
            status == "ready" || status == "active",
            "Only ready or active operations can be reviewed"
        );
        let (from, to) = if status == "active" {
            (new, old)
        } else {
            (old, new)
        };
        ensure!(
            self.active(&i)? == Path::new(&from),
            "Another version is active"
        );
        let d = renpy::detect(&directory(Path::new(&to))?, self.external.as_deref())?
            .context("Release unavailable")?;
        let can_activate = if kind == "update" && status == "ready" {
            let current = renpy::detect(Path::new(&from), self.external.as_deref())?
                .context("Current game is not supported")?;
            replacement_matches(&current, &d)?
        } else {
            true
        };
        let current = bundle(Path::new(&from));
        let previous_bytes = storage_review::size(current)?;
        let previous_digest = if kind == "update" && status == "ready" && can_activate {
            Some(tree(current, None)?)
        } else {
            None
        };
        let current=self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1",[&i])?;
        let migration:Vec<_>=current.iter().map(|s|{
            let source=Path::new(s);
            let target=if let Ok(rel)=source.strip_prefix(&from){Some(Path::new(&to).join(rel))}
                else if d.saves.iter().any(|p|p==source){Some(source.to_owned())}
                else {d.expected_save.clone()};
            let shared=target.as_deref()==Some(source);
            let persistent_conflict=!shared && source.join("persistent").is_file() && target.as_ref().is_some_and(|p|p.join("persistent").is_file());
            json!({"source":source,"destination":target,"shared":shared,"persistentConflict":persistent_conflict})
        }).collect();
        Ok(
            json!({"title":d.title,"version":d.version,"canActivate":can_activate,"previousBytes":previous_bytes,"previousDigest":previous_digest,"from":from,"to":to,"mapping":migration,"currentSaves":current,"proposedSaves":d.saves,"coverage":d.coverage,"saveNamespace":d.namespace,"migration":"Compare the save locations. If they differ, use snapshot preview and a separate recovery copy. Confirm version compatibility before applying any files."}),
        )
    }
    pub(super) fn activate_reviewed(
        &self,
        operation: &str,
        discard: Option<&str>,
        expected: Option<&str>,
    ) -> Result<Value> {
        let Some(approval) = discard else {
            return self.switch(operation, false);
        };
        ensure!(
            approval == "PERMANENTLY DELETE",
            "Approve permanent deletion of the previous installation"
        );
        let (installation, original, kind, status): (String, String, String, String) =
            self.db.query_row(
                "SELECT installation,original,kind,status FROM managed WHERE id=?",
                [operation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
        let path = Path::new(&original);
        ensure!(
            kind == "update" && status == "ready" && expected.is_some(),
            "Review the previous game before choosing save-only activation"
        );
        let previous = tree(bundle(path), None)?;
        ensure!(
            expected == Some(&previous),
            "The previous installation changed. Preview it again."
        );
        let mut result = self.switch(operation, false)?;
        result["previous"] = match self.discard_activated_previous(
            &installation,
            path,
            &previous,
            approval,
            result["backup"]["snapshot"].as_str(),
        ) {
            Ok(state) => state,
            Err(error) => {
                json!({"state":"retained","removedBytes":0,"message":error.to_string()})
            }
        };
        Ok(result)
    }
    pub(super) fn review_cleanup(&self, op: &str, reveal: bool) -> Result<Value> {
        let (i,old,new,original_digest,staged_digest):(String,String,String,String,String)=self.db.query_row("SELECT installation,original,destination,prior_digest,digest FROM managed WHERE id=? AND kind='move' AND status='active'",[op],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let source = directory(Path::new(&old))?;
        ensure!(
            self.active(&i)? == Path::new(&new),
            "Another version is active"
        );
        ensure!(
            tree(bundle(&source), None)? == original_digest
                && tree(bundle(Path::new(&new)), None)? == staged_digest,
            "Copies have diverged; retain both and review their changes"
        );
        let source = bundle(&source);
        if reveal {
            #[cfg(windows)]
            let mut command = {
                let mut c = std::process::Command::new("explorer.exe");
                c.arg("/select,").arg(source);
                c
            };
            #[cfg(target_os = "macos")]
            let mut command = {
                let mut c = std::process::Command::new("open");
                c.arg("-R").arg(source);
                c
            };
            #[cfg(all(unix, not(target_os = "macos")))]
            let mut command = {
                let mut c = std::process::Command::new("xdg-open");
                c.arg(source.parent().context("Missing parent")?);
                c
            };
            let mut child = command.spawn()?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Ok(
            json!({"retained":source,"active":new,"verified":true,"recovery":"Keep this copy for immediate rollback. For OS-managed cleanup, close all game instances and use Trash or Recycle Bin only if supported on this volume. Restore to the displayed original path before rollback. Cancel any permanent deletion prompt."}),
        )
    }
    pub(super) fn switch(&self, op: &str, rollback: bool) -> Result<Value> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let (i,kind,original,dest,status,digest,prior):(String,String,String,String,String,String,Option<String>)=tx.query_row("SELECT installation,kind,original,destination,status,digest,prior_digest FROM managed WHERE id=?",[op],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?)))?;
        let (old, target, expected) = if rollback {
            ensure!(status == "active", "Operation is not active");
            (
                &dest,
                &original,
                prior.as_deref().context("Missing rollback manifest")?,
            )
        } else {
            ensure!(status == "ready", "Operation is not staged");
            (&original, &dest, digest.as_str())
        };
        let active = self.active(&i)?;
        let media: String =
            tx.query_row("SELECT media_id FROM installation WHERE id=?", [&i], |r| {
                r.get(0)
            })?;
        self.check_closed(&media, bundle(&active))?;
        ensure!(
            active == Path::new(old),
            "Installation changed since preview"
        );
        let path = directory(Path::new(target))?;
        ensure!(
            tree(bundle(&path), None)? == expected,
            "Destination changed; integrity verification failed"
        );
        let previous = tree(bundle(&active), None)?;
        if kind == "move" && !rollback {
            ensure!(
                previous == digest,
                "Source changed after staging; stage a fresh move"
            );
        }
        let d = renpy::detect(&path, self.external.as_deref())?
            .context("Release is no longer recognized")?;
        if kind == "update" && !rollback {
            let current = renpy::detect(&active, self.external.as_deref())?
                .context("Current game is not supported")?;
            ensure!(
                replacement_matches(&current, &d)?,
                "An authored title is required before activating this replacement"
            );
        }
        let backup = self.protect(&i)?;
        let root = self
            .strings("SELECT path FROM root", [])?
            .into_iter()
            .find(|r| path.starts_with(Path::new(r)))
            .context("Destination outside registered roots")?;
        Self::set_path(
            &tx,
            &i,
            &active,
            &path,
            Path::new(&root),
            &d,
            kind == "move",
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO retained VALUES(?,?)",
            params![old, i],
        )?;
        tx.execute("DELETE FROM retained WHERE path=?", [target])?;
        tx.execute(
            "UPDATE managed SET status=?,prior_digest=? WHERE id=?",
            params![
                if rollback { "rolled back" } else { "active" },
                previous,
                op
            ],
        )?;
        tx.commit()?;
        let retention = self.rotate_preoperation(&backup);
        Ok(json!({"installation":i,"path":path,"backup":backup,"retention":retention}))
    }
    pub(super) fn reassociate(&self, i: &str, found: &str) -> Result<Value> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let (old, engine): (String, String) = tx.query_row(
            "SELECT i.path, coalesce(json_extract(o.details,'$.engine'),'Ren''Py') FROM installation i
             LEFT JOIN observation o ON o.installation=i.id WHERE i.id=? AND i.available=0",
            [i],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        ensure!(!Path::new(&old).try_exists()?, "Old path is still present");
        let path = self.active(found)?;
        let root: String =
            tx.query_row("SELECT root FROM installation WHERE id=?", [found], |r| {
                r.get(0)
            })?;
        let provisional:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM discovery_origin o JOIN installation i ON i.id=o.installation WHERE i.id=? AND o.media=i.media_id AND 1=(SELECT count(*) FROM installation x WHERE x.media_id=i.media_id))",[found],|r|r.get(0))?;
        ensure!(
            provisional,
            "Choose an unlinked, newly discovered installation"
        );
        for table in [
            "launch",
            "snapshot",
            "managed",
            "preference",
            "manual_save",
            "retained",
            "decision",
        ] {
            ensure!(
                self.strings(
                    &format!("SELECT installation FROM {table} WHERE installation=? LIMIT 1"),
                    [found]
                )?
                .is_empty(),
                "Selected discovery has independent history"
            );
        }
        let d =
            engines::detect(&path, self.external.as_deref())?.context("New path is not a game")?;
        ensure!(
            d.engine == engine,
            "The engines differ. Keep these installation records separate."
        );
        for table in [
            "observation",
            "save_location",
            "version_seen",
            "discovery_origin",
        ] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE installation=?"),
                [found],
            )?;
        }
        tx.execute("DELETE FROM installation WHERE id=?", [found])?;
        Self::set_path(&tx, i, Path::new(&old), &path, Path::new(&root), &d, true)?;
        tx.commit()?;
        Ok(json!({"installation":i,"path":path}))
    }
}
