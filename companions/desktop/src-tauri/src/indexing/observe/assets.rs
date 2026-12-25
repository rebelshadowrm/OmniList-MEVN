//! Negative hints only. An observed directory of ordinary assets can skip one
//! enumeration on a local NTFS drive while its file ID and change times agree.
//! No installation, launcher, save, disappearance or permission is inferred.
use super::*;

pub(super) const MIN_FILES: usize = 16;
const FLUSH: usize = 64;

#[derive(Default)]
pub(super) struct Cache {
    enabled: bool,
    known: BTreeMap<PathBuf, String>,
    pending: Vec<(PathBuf, String)>,
}

impl Cache {
    pub(super) fn read(db: &Library, root: &Path, lost: bool) -> Result<Self> {
        let mut this = Self {
            enabled: platform::supported(root),
            ..Self::default()
        };
        if this.enabled && !lost {
            let mut s = db.db.prepare(
                "SELECT path,stamp FROM storage_leaf WHERE root=?
                 AND checked BETWEEN unixepoch()-86400 AND unixepoch()",
            )?;
            let mut rows = s.query([path_text(root)?])?;
            while let Some(row) = rows.next()? {
                this.known
                    .insert(PathBuf::from(row.get::<_, String>(0)?), row.get(1)?);
            }
        }
        Ok(this)
    }

    pub(super) fn start(&self, folder: &Path) -> Option<String> {
        if !self.enabled {
            return None;
        }
        platform::stamp(folder)
    }

    pub(super) fn unchanged(&self, folder: &Path, before: Option<&String>) -> bool {
        before.is_some_and(|key| self.known.get(folder) == Some(key))
    }

    pub(super) fn finish(&mut self, folder: PathBuf, n: usize, stamp: Option<String>) {
        if n < MIN_FILES {
            return;
        }
        let Some(before) = stamp else { return };
        if platform::stamp(&folder).as_ref() == Some(&before) {
            self.pending.push((folder, before));
        }
    }

    pub(super) fn flush(
        &mut self,
        db: &Library,
        root: &Path,
        identity: &str,
        done: bool,
    ) -> Result<()> {
        if self.pending.is_empty() || !done && self.pending.len() < FLUSH {
            return Ok(());
        }
        let root = path_text(root)?;
        let tx = crate::database::writer(&db.db, "cache_assets")?;
        {
            // A scan or a new detector may already have removed the hint's
            // parent. Never create a new container to make the cache fit.
            let mut add=tx.prepare(
                "INSERT INTO storage_leaf(root,path,stamp,checked)
                 SELECT c.root,c.path,?3,unixepoch()
                 FROM storage_container c JOIN storage_identity d ON d.path=c.root
                 WHERE c.root=?1 AND c.path=?2 AND d.identity=?4
                 ON CONFLICT(root,path) DO UPDATE SET stamp=excluded.stamp,checked=excluded.checked")?;
            for (folder, stamp) in &self.pending {
                add.execute(params![root, path_text(folder)?, stamp, identity])?;
            }
        }
        tx.commit()?;
        self.pending.clear();
        Ok(())
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
        ptr::null_mut,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        GetVolumeInformationByHandleW, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };

    fn handle(path: &Path) -> Option<fs::File> {
        fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .ok()
    }

    pub(super) fn supported(root: &Path) -> bool {
        if !crate::database::local_disk(root) {
            return false;
        }
        let Some(handle) = handle(root) else {
            return false;
        };
        let mut name = [0u16; 32];
        // SAFETY: the directory handle and writable buffer outlive the call.
        let status = unsafe {
            GetVolumeInformationByHandleW(
                handle.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                null_mut(),
                null_mut(),
                name.as_mut_ptr(),
                name.len() as u32,
            )
        };
        status != 0 && name.starts_with(&[78, 84, 70, 83, 0]) // NTFS
    }

    pub(super) fn stamp(path: &Path) -> Option<String> {
        let file = handle(path)?;
        let handle = file.as_raw_handle();
        let mut id = BY_HANDLE_FILE_INFORMATION::default();
        let mut details = FILE_BASIC_INFO::default();
        // SAFETY: both queries refer to one open handle. The output structures
        // are correctly sized and initialized, and ignored on either failure.
        if unsafe { GetFileInformationByHandle(handle, &mut id) } == 0
            || unsafe {
                GetFileInformationByHandleEx(
                    handle,
                    FileBasicInfo,
                    std::ptr::from_mut(&mut details).cast(),
                    std::mem::size_of_val(&details) as u32,
                )
            } == 0
            || details.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                != FILE_ATTRIBUTE_DIRECTORY
            || details.CreationTime <= 0
            || details.LastWriteTime <= 0
            || details.ChangeTime <= 0
            || (id.nFileIndexHigh | id.nFileIndexLow) == 0
        {
            return None;
        }
        Some(format!(
            "1/{}/{}/{}/{}/{}/{}",
            id.dwVolumeSerialNumber,
            id.nFileIndexHigh,
            id.nFileIndexLow,
            details.CreationTime,
            details.LastWriteTime,
            details.ChangeTime
        ))
    }
}
#[cfg(not(windows))]
mod platform {
    use super::*;
    pub(super) fn supported(_: &Path) -> bool {
        false
    }
    pub(super) fn stamp(_: &Path) -> Option<String> {
        None
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
    #[test]
    fn only_an_unchanged_local_asset_directory_can_skip_enumeration() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let folder = tmp.path().join("Games");
        let assets = folder.join("Assets");
        fs::create_dir_all(&assets)?;
        for n in 0..40 {
            fs::write(assets.join(format!("leaf{n}.dat")), b"x")?;
        }
        let root = directory(&folder)?;
        let assets = directory(&assets)?;
        let mut db = Library::open_with_external(&tmp.path().join("Profile"), None)?;
        db.execute(Request::Register { path: root.clone() })?;
        db.db.execute(
            "INSERT INTO storage_container(root,path) VALUES(?,?)",
            params![path_text(&root)?, path_text(&assets)?],
        )?;
        let mut state = State::new(&root);
        state.authorize(&db)?;
        let refresh = |state: &mut State, db: &mut Library, lost| -> Result<()> {
            state.inspect(db, true, lost, || true)?;
            while state.sweeping() {
                state.process(db, || true, &mut None)?
            }
            Ok(())
        };
        refresh(&mut state, &mut db, false)?;
        let hints = Cache::read(&db, &root, false)?;
        if !platform::supported(&root) {
            assert!(!hints.enabled && hints.known.is_empty());
            return Ok(());
        }
        let key = hints.start(&assets).context("NTFS metadata")?;
        assert!(hints.unchanged(&assets, Some(&key)));
        assert!(!hints.unchanged(&root, Some(&key)));
        assert!(!Cache::read(&db, &root, true)?.unchanged(&assets, Some(&key)));
        db.db
            .execute("UPDATE storage_leaf SET checked=checked-90000", [])?;
        assert!(!Cache::read(&db, &root, false)?.unchanged(&assets, Some(&key)));
        refresh(&mut state, &mut db, false)?;
        let mtime = fs::metadata(&assets)?.modified()?;
        std::thread::sleep(Duration::from_millis(30));
        fs::write(assets.join("NewGame.exe"), b"inert")?;
        // Preserve the directory LastWriteTime as some extraction tools do.
        fs::OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&assets)?
            .set_modified(mtime)?;
        assert_eq!(fs::metadata(&assets)?.modified()?, mtime);
        assert!(!hints.unchanged(&assets, hints.start(&assets).as_ref()));
        refresh(&mut state, &mut db, false)?;
        assert!(state.candidates.contains_key(&assets));
        fs::rename(&assets, root.join("Moved"))?;
        fs::create_dir(&assets)?;
        assert!(!hints.unchanged(&assets, hints.start(&assets).as_ref()));
        db.db.execute("DELETE FROM storage_container", [])?;
        assert!(Cache::read(&db, &root, false)?.known.is_empty());
        Ok(())
    }
    #[test]
    fn a_marker_subfolder_or_partial_read_cannot_seed_an_asset_hint() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let folder = tmp.path().join("Root");
        fs::create_dir_all(&folder)?;
        let root = directory(&folder)?;
        let mut db = Library::open_with_external(&tmp.path().join("Profile"), None)?;
        db.execute(Request::Register { path: root.clone() })?;
        for name in ["new", "tool", "leaf"] {
            let dir = root.join(name);
            fs::create_dir(&dir)?;
            db.db.execute(
                "INSERT INTO storage_container(root,path) VALUES(?,?)",
                params![path_text(&root)?, path_text(&dir)?],
            )?;
            for i in 0..32 {
                fs::write(dir.join(format!("{i}.bin")), b"x")?;
            }
        }
        fs::create_dir(root.join("new/inner"))?;
        fs::write(root.join("tool/story.htm"), "ordinary HTML")?;
        let mut state = State::new(&root);
        state.authorize(&db)?;
        state.inspect(&db, true, false, || true)?;
        while state.sweeping() {
            state.process(&mut db, || true, &mut None)?
        }
        let hints = Cache::read(&db, &root, false)?;
        assert!(
            !hints.known.contains_key(&root.join("new"))
                && !hints.known.contains_key(&root.join("tool"))
        );
        assert!(state.candidates.contains_key(&root.join("new/inner")));
        assert!(state.candidates.contains_key(&root.join("tool")));
        if hints.enabled {
            assert_eq!(hints.known.len(), 1);
            assert!(hints.known.contains_key(&root.join("leaf")));
        }
        Ok(())
    }
}
