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
fn unpack(src: &Path, target: &Path) -> Result<()> {
    ordinary(src)?;
    let mut archive = zip::ZipArchive::new(File::open(src)?)?;
    ensure!(archive.len() <= 100_000, "ZIP entry limit exceeded");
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
            size <= 16 << 30 && total <= 64 << 30,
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
impl Library {
    pub(super) fn active(&self, id: &str) -> Result<PathBuf> {
        let path: String = self.db.query_row(
            "SELECT path FROM installation WHERE id=? AND available=1",
            [id],
            |r| r.get(0),
        )?;
        directory(Path::new(&path))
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
        for game in self.strings("SELECT path FROM installation WHERE available=1", [])? {
            ensure!(
                !root.starts_with(bundle(Path::new(&game))),
                "Destination root is inside a game"
            );
        }
        let proposed = if input.is_dir() {
            let (_, d) = identify(&input, self.external.as_deref())?;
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
        Ok(
            json!({"original":active,"source":input,"root":root,"kind":if source.is_some(){"update"}else{"move"},"proposed":proposed,"currentSaves":self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1",[id])?,"warning":"Activation preserves the old tree. Save compatibility and previously-read state depend on the game version. No migration will be applied."}),
        )
    }
    pub(super) fn stage(&self, id_: &str, root: &Path, source: Option<&Path>) -> Result<Value> {
        let plan = self.plan(id_, root, source)?;
        let input = Path::new(plan["source"].as_str().unwrap());
        let root = Path::new(plan["root"].as_str().unwrap());
        let op = id();
        let dest = root.join(format!("OmniList-{op}"));
        self.db.execute("INSERT INTO managed(id,installation,kind,original,source,container,root,status) VALUES(?,?,?,?,?,?,?,'staging')",params![op,id_,plan["kind"].as_str(),plan["original"].as_str(),path_text(input)?,path_text(&dest)?,path_text(root)?])?;
        let work = || -> Result<Value> {
            ordinary(root)?;
            fs::create_dir(&dest)?;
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
            let digest = tree(bundle(&path), None)?;
            ensure!(self.db.execute("UPDATE managed SET status='ready',destination=?,digest=? WHERE id=? AND status='staging'",params![path_text(&path)?,digest,op])?==1,"Operation abandoned");
            let _ = staging.keep();
            Ok(
                json!({"operation":op,"destination":path,"title":d.title,"version":d.version,"saves":d.saves,"coverage":d.coverage,"plan":plan}),
            )
        };
        let result = work();
        if result.is_err() {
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
            self.backup(i)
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
        let (i, old, new, status): (String, String, String, String) = self.db.query_row(
            "SELECT installation,original,destination,status FROM managed WHERE id=?",
            [op],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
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
            json!({"title":d.title,"version":d.version,"from":from,"to":to,"mapping":migration,"currentSaves":current,"proposedSaves":d.saves,"coverage":d.coverage,"saveNamespace":d.namespace,"migration":"Compare the save locations. If they differ, use snapshot preview and a separate recovery copy. Confirm version compatibility before applying any files."}),
        )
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
        self.reconcile_observers()?;
        let open:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM session WHERE installation=? AND state IN ('observing','observer lost','launcher ended; game exit unknown'))",[&i],|r|r.get(0))?;
        ensure!(
            !open,
            "Wait for the session to end, or confirm an unobserved exit after closing the game"
        );
        let active = self.active(&i)?;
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
        let backup = self.protect(&i)?;
        let d = renpy::detect(&path, self.external.as_deref())?
            .context("Release is no longer recognized")?;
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
        Ok(json!({"installation":i,"path":path,"backup":backup}))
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
