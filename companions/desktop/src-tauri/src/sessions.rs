use super::*;
use std::{fs::OpenOptions, time::Instant};
mod story;

struct ObserverLock {
    path: PathBuf,
    file: Option<fs::File>,
}

impl ObserverLock {
    fn acquire(path: PathBuf) -> Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)?;
        let lock = Self {
            path,
            file: Some(file),
        };
        lock.file.as_ref().unwrap().lock()?;
        Ok(lock)
    }
}

impl Drop for ObserverLock {
    fn drop(&mut self) {
        // Close the handle before removing the file on Windows. Include
        // failed starts and interrupted observer writes in this cleanup.
        drop(self.file.take());
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        io,
        mem::{size_of, zeroed},
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::{JobObjects::*, Threading::*},
    };
    pub struct Watch {
        process: OwnedHandle,
        suspended: Option<OwnedHandle>,
        job: Option<OwnedHandle>,
        runtime_root: PathBuf,
        pub pid: u32,
    }
    impl Drop for Watch {
        fn drop(&mut self) {
            if self.suspended.is_some() {
                // SAFETY: this handle belongs to the child we just created
                // suspended. Never terminate a resumed process or use a PID
                // to look one up. A failed commit must never run the game.
                unsafe {
                    if TerminateProcess(self.process.as_raw_handle(), 1) != 0 {
                        WaitForSingleObject(self.process.as_raw_handle(), 5_000);
                    }
                }
            }
        }
    }
    fn embedded_runtime(pid: u32, root: &Path) -> bool {
        use windows_sys::Win32::{
            Foundation::INVALID_HANDLE_VALUE, System::Diagnostics::ToolHelp::*,
        };
        // The SDK's top-level executable can load librenpython in-process.
        unsafe {
            let raw = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
            if raw == INVALID_HANDLE_VALUE {
                return false;
            }
            let snapshot = OwnedHandle::from_raw_handle(raw);
            let mut entry: MODULEENTRY32W = zeroed();
            entry.dwSize = size_of::<MODULEENTRY32W>() as u32;
            let mut next = Module32FirstW(snapshot.as_raw_handle(), &mut entry);
            while next != 0 {
                let end = entry
                    .szExePath
                    .iter()
                    .position(|x| *x == 0)
                    .unwrap_or(entry.szExePath.len());
                let file = PathBuf::from(std::ffi::OsString::from_wide(&entry.szExePath[..end]));
                if file
                    .file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case("librenpython.dll"))
                    && file.canonicalize().is_ok_and(|p| p.starts_with(root))
                {
                    return true;
                }
                next = Module32NextW(snapshot.as_raw_handle(), &mut entry);
            }
            false
        }
    }
    impl Watch {
        pub fn prepare(path: &Path, cwd: &Path) -> Result<Self> {
            // Ren'Py joins paths with forward slashes, which Win32 verbatim paths cannot accept.
            let path = dunce::simplified(path);
            let exe: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            let mut cmd: Vec<u16> = [34]
                .into_iter()
                .chain(path.as_os_str().encode_wide())
                .chain([34, 0])
                .collect();
            let runtime_root = cwd.join("lib");
            let cwd: Vec<u16> = dunce::simplified(cwd)
                .as_os_str()
                .encode_wide()
                .chain([0])
                .collect();
            // All pointers below refer to owned, NUL-terminated buffers. Own each successful handle exactly once.
            unsafe {
                let mut startup: STARTUPINFOW = zeroed();
                startup.cb = size_of::<STARTUPINFOW>() as u32;
                let mut info: PROCESS_INFORMATION = zeroed();
                let raw = CreateJobObjectW(null(), null());
                let job = (!raw.is_null()).then(|| OwnedHandle::from_raw_handle(raw));
                if CreateProcessW(
                    exe.as_ptr(),
                    cmd.as_mut_ptr(),
                    null(),
                    null(),
                    0,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW,
                    null(),
                    cwd.as_ptr(),
                    &startup,
                    &mut info,
                ) == 0
                {
                    return Err(io::Error::last_os_error().into());
                }
                let process = OwnedHandle::from_raw_handle(info.hProcess);
                let job =
                    job.filter(|j| AssignProcessToJobObject(j.as_raw_handle(), info.hProcess) != 0);
                Ok(Self {
                    process,
                    suspended: Some(OwnedHandle::from_raw_handle(info.hThread)),
                    runtime_root,
                    job,
                    pid: info.dwProcessId,
                })
            }
        }

        pub fn start(&mut self) -> Result<()> {
            let thread = self
                .suspended
                .as_ref()
                .context("Launcher already started")?;
            // SAFETY: our initial thread handle is live until the call returns.
            ensure!(
                unsafe { ResumeThread(thread.as_raw_handle()) } != u32::MAX,
                "Windows could not resume the newly created launcher"
            );
            drop(self.suspended.take());
            Ok(())
        }

        pub fn finish(self) -> Result<bool> {
            unsafe {
                let Some(job) = self.job.as_ref() else {
                    ensure!(
                        WaitForSingleObject(self.process.as_raw_handle(), INFINITE)
                            == WAIT_OBJECT_0,
                        "Launcher wait failed"
                    );
                    return Ok(false);
                };
                let mut observed_runtime = false;
                loop {
                    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
                    if QueryInformationJobObject(
                        job.as_raw_handle(),
                        JobObjectBasicAccountingInformation,
                        (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                        size_of_val(&info) as u32,
                        null_mut(),
                    ) == 0
                    {
                        return Ok(false);
                    }
                    if info.ActiveProcesses == 0 {
                        return Ok(observed_runtime);
                    }
                    if !observed_runtime {
                        // The Windows job list begins with two ULONG counts followed by ULONG_PTR PIDs.
                        #[repr(C)]
                        struct Members {
                            assigned: u32,
                            listed: u32,
                            ids: [usize; 128],
                        }
                        let mut members: Members = zeroed();
                        if QueryInformationJobObject(
                            job.as_raw_handle(),
                            JobObjectBasicProcessIdList,
                            (&mut members as *mut Members).cast(),
                            size_of_val(&members) as u32,
                            null_mut(),
                        ) != 0
                        {
                            for pid in members.ids.iter().take(members.listed as usize) {
                                let raw =
                                    OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, *pid as u32);
                                if raw.is_null() {
                                    continue;
                                }
                                let handle = OwnedHandle::from_raw_handle(raw);
                                let mut member = 0;
                                if IsProcessInJob(
                                    handle.as_raw_handle(),
                                    job.as_raw_handle(),
                                    &mut member,
                                ) == 0
                                    || member == 0
                                {
                                    continue;
                                }
                                let mut buffer = vec![0u16; 32768];
                                let mut len = buffer.len() as u32;
                                if QueryFullProcessImageNameW(
                                    handle.as_raw_handle(),
                                    0,
                                    buffer.as_mut_ptr(),
                                    &mut len,
                                ) != 0
                                {
                                    let path = PathBuf::from(std::ffi::OsString::from_wide(
                                        &buffer[..len as usize],
                                    ));
                                    if path
                                        .canonicalize()
                                        .is_ok_and(|p| p.starts_with(&self.runtime_root))
                                        || embedded_runtime(*pid as u32, &self.runtime_root)
                                    {
                                        observed_runtime = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
    }
}
#[cfg(not(windows))]
mod platform {
    use super::*;
    pub struct Watch {
        child: std::process::Child,
        pub pid: u32,
    }
    impl Watch {
        pub fn spawn(path: &Path, cwd: &Path) -> Result<Self> {
            let child = std::process::Command::new(path)
                .current_dir(cwd)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()?;
            Ok(Self {
                pid: child.id(),
                child,
            })
        }
        pub fn finish(mut self) -> Result<bool> {
            self.child.wait()?;
            Ok(false)
        }
    }
}
impl Library {
    fn observer_file(&self, s: &str) -> PathBuf {
        self.home.join(format!("observer-{s}.lock"))
    }
    pub(super) fn reconcile_observers(&self) -> Result<()> {
        for s in self.strings("SELECT id FROM session WHERE state='observing'", [])? {
            let path = self.observer_file(&s);
            let gone = match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(f) => f.try_lock().is_ok(),
                Err(e) => e.kind() == std::io::ErrorKind::NotFound,
            };
            if gone {
                let tx = crate::database::writer(&self.db,"recover_session")?;
                tx.execute(
                    "UPDATE session SET
                     state=CASE WHEN backup='Backing up' THEN 'process tree exited' ELSE 'observer lost' END,
                     backup=CASE WHEN backup='Backing up' THEN 'Backup interrupted. Check your snapshots.' ELSE backup END
                     WHERE id=? AND state='observing'",
                    [&s],
                )?;
                tx.commit()?;
            }
        }
        Ok(())
    }
    pub(super) fn launch(&self, i: &str, wait: bool) -> Result<Value> {
        self.launch_with(i, wait, story::open)
    }

    fn launch_with(
        &self, i: &str, wait: bool, open_story: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<Value> {
        // A slow detector or a disconnected drive must not hold SQLite's writer.
        let selected = |db:&Connection| db.query_row(
            "SELECT i.path,i.root,i.title,coalesce(p.launcher,i.launcher),
             coalesce(json_extract(o.details,'$.engine'),'Ren''Py'),i.media_id,o.details,s.scanned
             FROM installation i LEFT JOIN preference p ON i.id=p.installation
             LEFT JOIN observation o ON o.installation=i.id LEFT JOIN scan_state s ON s.path=i.root
             WHERE i.id=? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation x WHERE x.installation=i.id)",
            [i], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,
                r.get::<_,Option<String>>(6)?,r.get::<_,Option<String>>(7)?)));
        let chosen = selected(&self.db)?;
        let (path,root,title,exe,engine,_,_,_) = chosen.clone();
        let path = directory(Path::new(&path))?;
        self.check_volume(&root, Some(&path))?;
        ensure!(
            path.starts_with(directory(Path::new(&root))?),
            "Path outside root"
        );
        let d = engines::detect(&path, self.external.as_deref())?.context("Game missing")?;
        let exe = PathBuf::from(exe.context("Select a launcher first")?);
        ensure!(
            d.engine == engine && d.title == title && d.launchers.contains(&exe),
            "Selection changed; scan again"
        );
        // Verify package hashes and storage before reserving a writer. The
        // small, final launch boundary still checks the actual file and the
        // same selected installation, observation and preferred launcher.
        indexing::validate_launch(&self.db, i, &path, &exe, &d)?;
        let verified = indexing::launcher_key(&exe).context("This launcher is no longer available")?;
        self.check_volume(&root, Some(&path))?;
        if engine == "Twine" {
            ensure!(!wait, "A browser game cannot be tracked as a running process.");
            // Reopening the browser is an external side effect. Reserve the
            // selected file while checking the existing observation, release
            // SQLite during handoff, then record only a successful dispatch.
            return self.play_story(i, &path, &exe, |db| {
                ensure!(selected(db)? == chosen, "The selected copy changed.");
                Ok(())
            }, || {
                indexing::verify_registered(&self.db, &root)?;
                ensure!(indexing::launcher_key(&exe).as_ref() == Some(&verified),
                    "The browser game changed. Check it again.");
                Ok(())
            }, open_story);
        }
        let sid = id();
        let lock = ObserverLock::acquire(self.observer_file(&sid))?;
        let observation = update_barrier::observe_game()?;
        let verify = || -> Result<()> {
            ordinary(&exe)?;
            ensure!(
                exe.canonicalize()?.starts_with(&path)
                    && indexing::launcher_key(&exe).as_ref() == Some(&verified),
                "The launcher changed. Check the installation again."
            );
            Ok(())
        };
        // Windows can open the image without running it. Keep that potentially
        // slow OS call out of the writer, then check the selected copy again.
        #[cfg(windows)]
        let mut child = {
            verify()?;
            platform::Watch::prepare(&exe, &path)?
        };
        let tx = database::writer(&self.db, "launch")?;
        ensure!(
            selected(&tx)? == chosen,
            "Installation changed. Choose the game again."
        );
        ensure!(!tx.query_row("SELECT EXISTS(SELECT 1 FROM session WHERE installation=? AND state='observing' AND backup='Backing up')",
            [i], |r|r.get::<_,bool>(0))?, "Your previous session is backing up. Wait for it to finish.");
        indexing::verify_registered(&tx, &root)?;
        verify()?;
        #[cfg(not(windows))]
        let child = platform::Watch::spawn(&exe, &path)?;
        let pid = child.pid;
        ensure!(
            tx.execute(
                "INSERT INTO launch(installation,pid) VALUES(?,?)",
                params![i, pid],
            )? == 1,
            "Could not register this launch."
        );
        #[cfg(windows)]
        let launch_row = tx.last_insert_rowid();
        ensure!(
            tx.execute(
                "INSERT INTO session(id,installation,pid,state) VALUES(?,?,?,'observing')",
                params![sid, i, pid],
            )? == 1,
            "Could not register this play session."
        );
        tx.commit()?;
        let started = Instant::now();
        #[cfg(windows)]
        if let Err(error) = child.start() {
            drop(child);
            let tx = database::writer(&self.db, "cancel_launch")?;
            tx.execute(
                "DELETE FROM session WHERE id=? AND installation=? AND pid=? AND state='observing'",
                params![sid, i, pid],
            )?;
            tx.execute(
                "DELETE FROM launch WHERE rowid=? AND installation=? AND pid=?",
                params![launch_row, i, pid],
            )?;
            tx.commit()?;
            return Err(error);
        }
        let home = self.home.clone();
        let token = sid.clone();
        let i = i.to_string();
        let external = self.external.clone();
        let observe = move || -> Result<()> {
            let confirmed = child.finish().unwrap_or(false);
            let duration = confirmed.then(|| started.elapsed().as_secs());
            let _save = observation.finish()?;
            let db = Library::open_with_external(&home, external)?;
            // Leave the observer record and file lock active while reading
            // storage so another operation cannot move this installation.
            let prepared = if confirmed && db.active(&i).ok().as_ref()==Some(&path) {
                renpy::detect(&path, db.external.as_deref()).ok().flatten().filter(|d|d.title==title)
                    .map(|d| {let details=Self::observed_details(&d,&path); (d,details)})
            } else { None };
            let tx=database::writer(&db.db,"record_play")?;
            let same = tx.query_row("SELECT EXISTS(SELECT 1 FROM installation WHERE id=? AND path=? AND available=1 AND title=?)",
                params![i,path_text(&path)?,title], |r|r.get::<_,bool>(0))?;
            if let (true,Some((d,details))) = (same, prepared) {
                let prior=db.strings("SELECT path FROM save_location WHERE installation=?", [&i])?;
                if prior.iter().all(|p|d.saves.contains(&PathBuf::from(p))) {
                    Self::store_observation(&tx,&i,&d,&details)?;
                }
            }
            let backup = confirmed && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM preference WHERE installation=? AND post_backup=1)",
                [&i],|r|r.get::<_,bool>(0))?;
            let busy = backup && tx.query_row("SELECT EXISTS(SELECT 1 FROM session WHERE installation=? AND id!=?
                AND state IN ('observing','observer lost','launcher ended; game exit unknown'))",
                params![i,token],|r|r.get::<_,bool>(0))?;
            let post = backup && same && !busy;
            let backup_status = if !backup {None}
                else if busy {Some("Skipped: another session may still be running")}
                else if !same {Some("Skipped: active installation changed")}
                else {Some("Backing up")};
            let state = if post {"observing"} else if confirmed {"process tree exited"}
                else {"launcher ended; game exit unknown"};
            ensure!(tx.execute("UPDATE session SET state=?,seconds=?,backup=? WHERE id=? AND state='observing'",
                params![state,duration,backup_status,token])? == 1, "Session was already recorded.");
            tx.commit()?;
            if post {
                let result = if db.active(&i).ok().as_ref() != Some(&path) {
                    "Skipped: active installation changed".into()
                } else {
                    match db.backup(&i) {
                        Ok(v) => format!("Verified {}", v["snapshot"]),
                        Err(e) => format!("Backup incomplete: {e}"),
                    }
                };
                let tx=database::writer(&db.db,"backup_receipt")?;
                tx.execute("UPDATE session SET state='process tree exited',backup=? WHERE id=? AND state='observing' AND backup='Backing up'",
                    params![result,token])?;
                tx.commit()?;
            }
            drop(lock);
            Ok(())
        };
        if wait {
            observe()?;
        } else {
            std::thread::spawn(observe);
        }
        Ok(json!({"session":sid,"pid":pid}))
    }
}
