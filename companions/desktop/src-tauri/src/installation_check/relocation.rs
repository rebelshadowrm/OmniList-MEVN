//! A rename can keep a local installation even when Desktop was closed.
//! Never infer a move from a missing name, matching title or a content hash alone.
use super::*;

#[cfg(windows)]
pub(crate) fn file_id(path: &Path, folder: bool) -> Option<[u64; 3]> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let handle = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: the directory handle stays open and Windows fills info on success.
    if unsafe { GetFileInformationByHandle(handle.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != folder
    {
        return None;
    }
    let file_id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    let created = (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
        | u64::from(info.ftCreationTime.dwLowDateTime);
    Some([info.dwVolumeSerialNumber.into(), file_id, created])
}

#[cfg(unix)]
pub(crate) fn file_id(path: &Path, folder: bool) -> Option<[u64; 3]> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path).ok()?;
    let created = meta
        .created()
        .ok()?
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?;
    (if folder {
        meta.is_dir()
    } else {
        meta.is_file()
    })
    .then_some([meta.dev(), meta.ino(), created.as_nanos() as u64])
}

pub(crate) fn directory_key(path: &Path) -> Option<String> {
    let identity = file_id(path, true)?;
    if identity.contains(&0) {
        return None;
    }
    cleanup::digest(&("local-directory-v1", identity)).ok()
}

pub(crate) struct Moves {
    by_directory: BTreeMap<String, Option<String>>,
    original_paths: BTreeSet<PathBuf>,
}

impl Moves {
    pub(crate) fn load(db: &Connection) -> Result<Self> {
        let mut by_directory = BTreeMap::new();
        let mut original_paths = BTreeSet::new();
        let mut q = db.prepare(
            "SELECT i.id,i.path,json_extract(o.details,'$.directoryKey')
             FROM installation i LEFT JOIN observation o ON i.id=o.installation",
        )?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            original_paths.insert(PathBuf::from(row.get::<_, String>(1)?));
            if let Some(key) = row.get::<_, Option<String>>(2)? {
                by_directory
                    .entry(key)
                    .and_modify(|x| *x = None)
                    .or_insert(Some(row.get(0)?));
            }
        }
        Ok(Self {
            by_directory,
            original_paths,
        })
    }

    pub(crate) fn prepare(
        &self,
        db: &Connection,
        path: &Path,
        d: &renpy::Detection,
        observed: &Value,
    ) -> Result<Option<Relocation>> {
        if self.by_directory.is_empty() || self.original_paths.contains(path) {
            return Ok(None);
        }
        let Some(key) = observed["directoryKey"].as_str().map(str::to_owned) else {
            return Ok(None);
        };
        let Some(Some(id)) = self.by_directory.get(&key) else {
            return Ok(None);
        };
        let prior = movable(db, id, &key, d)?;
        let Some((prior_path, prior_root, prior_launcher, details)) = prior else {
            return Ok(None);
        };
        let old = Path::new(&prior_path);
        if !old.starts_with(&prior_root)
            || indexing::verify_registered(db, &prior_root).is_err()
            || directory(Path::new(&prior_root)).is_err()
            || !matches!(fs::symlink_metadata(old), Err(e) if e.kind() == ErrorKind::NotFound)
            || prior_launcher
                .as_deref()
                .and_then(|exe| Path::new(exe).strip_prefix(old).ok())
                != d.launcher
                    .as_deref()
                    .and_then(|exe| exe.strip_prefix(path).ok())
        {
            return Ok(None);
        }
        let before: Value = serde_json::from_str(&details)?;
        let Some(fingerprint) = observed["fingerprint"].as_str() else {
            return Ok(None);
        };
        if before["fingerprint"] != fingerprint
            || before["engine"] != d.engine
            || before["fileIdentity"] != json!(d.file_identity)
            || before["namespace"] != json!(d.namespace)
            || before["catalogTitleHint"] != json!(d.catalog_title_hint)
        {
            return Ok(None);
        }
        let saves = lifecycle::MappedSaves::inspect(db, id, old, path)?;
        let volume = indexing::registered_key(db, &prior_root)?;
        let previous =
            f95_discovery::key(&prior_path, &d.title, prior_launcher.as_deref(), &before)?;
        let current = f95_discovery::key(
            path_text(path)?,
            &d.title,
            d.launcher.as_deref().map(path_text).transpose()?,
            &before,
        )?;
        let proposal = Relocation {
            id: id.clone(),
            key,
            volume,
            saves,
            previous,
            current,
            fingerprint: fingerprint.to_owned(),
            prior: (prior_path, prior_root, prior_launcher, details),
        };
        proposal.check_files(db, path)?;
        Ok(Some(proposal))
    }
}

type Prior = (String, String, Option<String>, String);

fn movable(db: &Connection, id: &str, key: &str, d: &renpy::Detection) -> Result<Option<Prior>> {
    Ok(db
        .query_row(
            "SELECT i.path,i.root,i.launcher,o.details FROM installation i
             JOIN observation o ON o.installation=i.id JOIN scan_state s ON s.path=i.root
             WHERE i.id=?1 AND json_extract(o.details,'$.directoryKey')=?2
             AND i.title=?3 AND i.version IS ?4 AND s.state='complete'
             AND NOT EXISTS(SELECT 1 FROM embedded_copy WHERE installation=?1)
             AND NOT EXISTS(SELECT 1 FROM removed_installation WHERE installation=?1)
             AND NOT EXISTS(SELECT 1 FROM managed WHERE installation=?1)
             AND NOT EXISTS(SELECT 1 FROM zip_install WHERE installation=?1)
             AND NOT EXISTS(SELECT 1 FROM session WHERE installation=?1
                AND state IN ('observing','observer lost','launcher ended; game exit unknown'))",
            params![id, key, d.title, d.version],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?)
}

pub(crate) struct Relocation {
    id: String,
    key: String,
    prior: Prior,
    volume: Option<String>,
    previous: String,
    current: String,
    fingerprint: String,
    saves: lifecycle::MappedSaves,
}
impl Relocation {
    pub(crate) fn check_files(&self, db: &Connection, path: &Path) -> Result<()> {
        indexing::verify_registered(db, &self.prior.1)?;
        directory(Path::new(&self.prior.1))?;
        ensure!(
            directory_key(path).as_ref() == Some(&self.key)
                && matches!(fs::symlink_metadata(&self.prior.0), Err(e) if e.kind()==ErrorKind::NotFound),
            "The installation moved during discovery. Check the folder again."
        );
        Ok(())
    }

    pub(crate) fn apply(
        self,
        db: &Connection,
        root: &str,
        path: &Path,
        d: &renpy::Detection,
        observed: &Value,
    ) -> Result<String> {
        // Read these again inside the reservation. A concurrent session, user edit,
        // new destination or storage action invalidates the mapping.
        let Self {
            id,
            key,
            volume,
            prior,
            previous,
            current,
            saves,
            fingerprint,
        } = self;
        ensure!(movable(db,&id,&key,d)?.as_ref() == Some(&prior)
            && indexing::registered_key(db, &prior.1)? == volume
            && !db.query_row("SELECT EXISTS(SELECT 1 FROM installation WHERE path=?1 OR
             (id!=?2 AND id IN (SELECT installation FROM observation WHERE json_extract(details,'$.directoryKey')=?3)))",
                     params![path_text(path)?,id,key], |r| r.get::<_,bool>(0))?,
            "The installation changed during discovery. Check the folder again.");
        Library::store_path(
            db,
            &id,
            Path::new(&prior.0),
            path,
            Path::new(root),
            d,
            true,
            &saves,
            observed,
        )?;
        // Never carry a different build's evidence or change a previous answer.
        db.execute(
            "UPDATE OR IGNORE f95_confirmation SET evidence=? WHERE installation=? AND evidence=?",
            params![current, id, previous],
        )?;
        db.execute(
            "UPDATE f95_lookup SET evidence=? WHERE installation=? AND evidence=?",
            params![current, id, previous],
        )?;
        db.execute("UPDATE desktop_link_candidate SET evidence=? WHERE installation=? AND evidence=? AND fingerprint=?",
            params![current,id,previous,fingerprint])?;
        Ok(id)
    }
}
