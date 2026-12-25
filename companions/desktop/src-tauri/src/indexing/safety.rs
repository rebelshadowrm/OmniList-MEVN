use super::*;
use std::time::UNIX_EPOCH;

pub(crate) fn same_owner(library: &Library, root: &str) -> Result<()> {
    if let Some((base, generation)) = &library.scan_session {
        desktop_scope::check_root_claim(base, generation, root)?;
    }
    Ok(())
}

pub(crate) fn registered_key(db: &Connection, root: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT identity FROM storage_identity WHERE path=?",
            [root],
            |r| r.get(0),
        )
        .optional()?)
}

pub(crate) fn verify_registered(db: &Connection, root: &str) -> Result<()> {
    if let Some(expected) = registered_key(db, root)? {
        ensure!(
            installation_check::directory_key(Path::new(root)).as_ref() == Some(&expected),
            "wrong_volume"
        );
    }
    Ok(())
}

// Require a complete and readable enumeration of the actual parent.
pub(crate) fn confirmed_absent(root: &Path, child: &Path) -> Result<bool> {
    let mut absent = child;
    let parent = loop {
        let parent = absent.parent().context("No parent directory")?;
        if !parent.starts_with(root) {
            return Ok(false);
        }
        match fs::symlink_metadata(parent) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && parent != root => absent = parent,
            Err(e) => return Err(e.into()),
            Ok(_) => break parent,
        }
    };
    if directory(parent)? != parent {
        return Ok(false);
    }
    for item in fs::read_dir(parent)? {
        if item?.path() == absent {
            return Ok(false);
        }
    }
    Ok(matches!(fs::symlink_metadata(child),Err(v) if v.kind()==std::io::ErrorKind::NotFound))
}

// Register records a new root. For upgrades the identity must be corroborated
// by a previous, exact directory identity, or explicitly scanned by the user.
// Never adopt a replacement volume just because its letter was reused.
pub(crate) fn anchor(db: &Connection, root: &str) -> Result<()> {
    let key = installation_check::directory_key(Path::new(root));
    let _write = update_barrier::critical("saving the storage identity")?;
    record_anchor(db, root, key.as_ref())
}

pub(crate) fn record_anchor(db: &Connection, root: &str, identity: Option<&String>) -> Result<()> {
    if let Some(key) = identity {
        db.execute(
            "INSERT OR IGNORE INTO storage_identity(path,identity) VALUES(?,?)",
            params![root, key],
        )?;
        ensure!(
            registered_key(db, root)?.as_ref() == Some(key),
            "The registered storage volume changed"
        );
    } else {
        ensure!(
            registered_key(db, root)?.is_none(),
            "Could not verify this storage volume"
        );
    }
    Ok(())
}

pub(super) fn confirmed(db: &Connection, root: &str, path: &Path) -> Result<bool> {
    let prior: Option<String> = db.query_row(
        "SELECT json_extract(o.details,'$.directoryKey') FROM installation i JOIN observation o ON o.installation=i.id
        WHERE i.path=?1 AND i.root=?2 ORDER BY i.available DESC LIMIT 1",params![path_text(path)?,root],
        |r| r.get(0)).optional()?.flatten();
    Ok(prior.is_some() && prior == installation_check::directory_key(path))
}

impl Library {
    pub(crate) fn check_volume(&self, root: &str, selected: Option<&Path>) -> Result<()> {
        self.check_volume_with(root, selected, desktop_scope::check_root_claim)
    }

    pub(crate) fn check_volume_with(
        &self,
        root: &str,
        selected: Option<&Path>,
        claim: impl FnOnce(&Path, &str, &str) -> Result<()>,
    ) -> Result<()> {
        if let Some((base, generation)) = &self.scan_session {
            claim(base, generation, root)?;
        }
        let path = Path::new(root);
        ensure!(directory(path)? == path, "The root folder changed");
        if registered_key(&self.db, root)?.is_some() {
            verify_registered(&self.db, root)
                .context("Storage volume or root changed. Verify the original drive in Storage.")?;
        } else if self.scoped {
            let mut matched = false;
            if let Some(known) = selected {
                matched = confirmed(&self.db, root, known)?;
            }
            if !matched {
                // A legacy destination may be empty. Until the user verifies it,
                // do not use this path as the target of a move or installation.
                for entry in self.strings(
                    "SELECT path FROM installation WHERE root=? AND available=1 LIMIT 8",
                    [root],
                )? {
                    if confirmed(&self.db, root, Path::new(&entry))? {
                        matched = true;
                        break;
                    }
                }
            }
            ensure!(matched, "Check this folder in Storage before using it.");
        }
        Ok(())
    }

    pub(crate) fn check_target(&self, path: &Path) -> Result<()> {
        let root = self
            .strings("SELECT path FROM root", [])?
            .into_iter()
            .find(|r| path.starts_with(r))
            .context("Target outside registered storage")?;
        self.check_volume(&root, None)
    }
}

// Read attributes and the filesystem's file ID, never contents. File ID detects
// an atomic replacement even when size and LastWriteTime have been preserved.
pub(crate) fn launcher_key(path: &Path) -> Option<(String, u64)> {
    let m = fs::symlink_metadata(path).ok()?;
    if !m.is_file() || linked(&m) {
        return None;
    }
    let modified = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let identity = installation_check::file_id(path, false);
    let key = format!("{:?}/{}/{}", identity, m.len(), modified.as_nanos());
    Some((key, modified.as_secs()))
}

pub(super) fn linked(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    m.file_type().is_symlink()
}

pub(crate) fn validate_launch(
    db: &Connection,
    id: &str,
    folder: &Path,
    exe: &Path,
    detected: &renpy::Detection,
) -> Result<()> {
    ordinary(exe)?;
    ensure!(
        exe.starts_with(folder) && exe.canonicalize()?.starts_with(folder),
        "Launcher outside game folder"
    );
    let (raw, scanned): (Option<String>, Option<u64>) = db.query_row(
        "SELECT o.details,unixepoch(s.scanned) FROM installation i
         LEFT JOIN observation o ON i.id=o.installation LEFT JOIN scan_state s ON i.root=s.path
         WHERE i.id=? AND i.available=1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let details: Value = raw
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?
        .unwrap_or_default();
    if let Some(expected) = details["directoryKey"].as_str() {
        ensure!(
            installation_check::directory_key(folder).as_deref() == Some(expected),
            "This game folder was replaced. Check the installation before launching."
        );
    }
    let (now, modified) = launcher_key(exe).context("This launcher is no longer available")?;
    if let Some(expected) = details["launcherKeys"][path_text(exe)?].as_str() {
        ensure!(
            now == expected,
            "This launcher changed. Check the installation before launching."
        );
    } else {
        // An alternate launcher from an old scan needs the same live evidence
        // as the default launcher. Re-check a newly added executable first.
        ensure!(
            details["launcherKeys"]
                .as_object()
                .is_none_or(|keys| keys.is_empty())
                || details["launchers"]
                    .as_array()
                    .is_some_and(|list| list.contains(&json!(exe))),
            "This launcher was not verified. Check the installation before launching."
        );
        ensure!(
            scanned.is_none_or(|s| modified <= s)
                && (details["fingerprint"].is_null()
                    || details["fingerprint"] == json!(engines::package_fingerprint(detected))),
            "This installation changed. Verify the game folder before launching."
        );
    }
    Ok(())
}
