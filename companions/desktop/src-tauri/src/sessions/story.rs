//! A local web game has no dedicated process observer. Open only the validated
//! document selected in the Library. Never spawn the HTML as a program, ask the
//! WebView to execute it, or count a browser's lifetime as playtime.
use super::*;

fn local_document(path: &Path) -> bool {
    path.extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("html") || s.eq_ignore_ascii_case("htm"))
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(lifecycle::safe_component)
}

#[cfg(windows)]
fn shell_target(file: &Path) -> Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};
    ensure!(
        local_document(file) && file.is_absolute(),
        "Expected a local HTML game."
    );
    let mut components = file.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        anyhow::bail!("Expected a drive path.")
    };
    ensure!(matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        && matches!(components.next(), Some(Component::RootDir))
        && components.all(|c| matches!(c, Component::Normal(s) if s.to_str().is_some_and(lifecycle::safe_component))),
        "Choose a game on a local Windows drive.");
    // Canonical disk paths carry a Win32 verbatim prefix. The shell accepts
    // the drive path. Supply no command line, arguments, verb from a game or URL.
    let target: Vec<u16> = file.as_os_str().encode_wide().collect();
    let path = target.strip_prefix(&[92u16, 92, 63, 92]).unwrap_or(&target);
    ensure!(!path.contains(&0), "Invalid document name.");
    Ok(path.iter().copied().chain([0]).collect())
}

#[cfg(windows)]
pub(super) fn open(file: &Path) -> Result<()> {
    use std::ptr::{null, null_mut};
    use windows_sys::{
        w,
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    let target = shell_target(file)?;
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            w!("open"),
            target.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    ensure!(
        result as isize > 32,
        "Windows could not open this game. Set the default app for HTML files and try again."
    );
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn open(_: &Path) -> Result<()> {
    anyhow::bail!("Opening local browser games is available on Windows.")
}

impl Library {
    pub(super) fn play_story(
        &self,
        id: &str,
        folder: &Path,
        file: &Path,
        selected: impl Fn(&Connection) -> Result<()>,
        verify: impl Fn() -> Result<()>,
        open: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<Value> {
        ensure!(
            file.parent() == Some(folder) && local_document(file),
            "This game needs one local HTML file."
        );
        let _guard = update_barrier::critical("opening the selected game")?;
        ordinary(file)?;
        #[cfg(windows)]
        let _pinned = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            };
            OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(file)
                .context("Close the editor or download using this game file, then try again.")?
        };
        // The entry is read again under the non-write-sharing file handle.
        ensure!(
            file.canonicalize()? == file
                && engines::detect(folder, None)?.is_some_and(|d| d.engine == "Twine"
                    && d.launcher.as_deref() == Some(file)
                    && d.launchers.len() == 1),
            "The browser game changed. Check it again."
        );
        verify()?;
        selected(&self.db)?;
        open(file)?;
        // A browser may reuse an existing tab or start another process.
        // Never create a synthetic process, duration, observer or save backup.
        let save = || -> Result<()> {
            verify()?;
            let tx = database::writer(&self.db, "record_browser_game")?;
            selected(&tx)?;
            tx.execute("INSERT INTO launch(installation,pid) VALUES(?,NULL)", [id])?;
            tx.commit()?;
            Ok(())
        };
        save().context("Windows accepted the game. Its launch could not be recorded. Check whether it is open before trying again.")?;
        Ok(json!({"opened":true,"browser":true,"installation":id,"observed":false}))
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;

    #[test]
    fn shell_target_accepts_only_a_local_html_document() -> Result<()> {
        let target = shell_target(Path::new(r"\\?\E:\Example folder\Winter & Spring.html"))?;
        assert_eq!(
            String::from_utf16(&target[..target.len() - 1])?,
            r"E:\Example folder\Winter & Spring.html"
        );
        for bad in [
            r"\\host\files\game.html",
            r"\\?\UNC\host\example\index.htm",
            r"C:\a\..\game.html",
            r"game.html",
            r"C:\a\game.html.exe",
            r"C:\a\game.html:music.htm",
            r"C:\a\CON.htm",
            "https://example.org/index.html",
            "file:///C:/games/test.htm",
        ] {
            assert!(shell_target(Path::new(bad)).is_err(), "{bad}");
        }
        Ok(())
    }

    #[test]
    fn user_selected_story_uses_only_its_validated_file_and_records_no_duration() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let folder = temp.path().join("Library");
        let package = folder.join("Winter and Spring");
        let file = package.join("game.html");
        fs::create_dir_all(&package)?;
        fs::write(&file, engines::story_fixture())?;
        let mut db = Library::open_with_external(&temp.path().join("Profile"), None)?;
        db.execute(Request::Register { path: folder })?;
        assert_eq!(db.execute(Request::Scan)?["detected"], 1);
        let ids = db.strings("SELECT id FROM installation WHERE available=1", [])?;
        let [id] = ids.as_slice() else {
            panic!("one game")
        };
        assert!(db
            .launch_with(id, true, |_| panic!("never wait for a browser"))
            .is_err());
        let failure = db.launch_with(id, false, |_| anyhow::bail!("no handler"));
        assert_eq!(failure.unwrap_err().to_string(), "no handler");
        assert!(db
            .strings("SELECT installation FROM launch", [])?
            .is_empty());
        let res = db.launch_with(id, false, |selected| {
            assert_eq!(selected, file.canonicalize()?);
            // A separate SQLite writer can commit during the external handoff.
            let other = Connection::open(db.home.join("library.sqlite3"))?;
            other.execute_batch("BEGIN IMMEDIATE; COMMIT;")?;
            assert!(fs::write(selected, "replacement").is_err());
            Ok(())
        })?;
        assert_eq!(res["observed"], false);
        assert_eq!(
            db.strings("SELECT installation FROM launch WHERE pid IS NULL", [])?,
            ids
        );
        assert!(db
            .strings("SELECT installation FROM session", [])?
            .is_empty());
        fs::write(&file, "ordinary document")?;
        assert!(db
            .launch_with(id, false, |_| panic!("invalid document"))
            .is_err());
        assert_eq!(db.strings("SELECT installation FROM launch", [])?, ids);
        Ok(())
    }
}
