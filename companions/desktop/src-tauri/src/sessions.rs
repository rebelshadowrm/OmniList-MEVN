use super::*;
use std::{fs::OpenOptions, time::Instant};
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
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::{JobObjects::*, Threading::*},
    };
    pub struct Watch {
        process: OwnedHandle,
        job: Option<OwnedHandle>,
        runtime_root: PathBuf,
        pub pid: u32,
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
        pub fn spawn(path: &Path, cwd: &Path) -> Result<Self> {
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
                let resume = ResumeThread(info.hThread);
                CloseHandle(info.hThread);
                ensure!(
                    resume != u32::MAX,
                    "Windows could not resume the newly created launcher"
                );
                Ok(Self {
                    process,
                    runtime_root,
                    job,
                    pid: info.dwProcessId,
                })
            }
        }
        pub fn finish(self) -> Result<bool> {
            unsafe {
                let Some(job) = self.job else {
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
                self.db.execute(
                    "UPDATE session SET state='observer lost' WHERE id=? AND state='observing'",
                    [&s],
                )?;
            }
        }
        Ok(())
    }
    pub(super) fn launch(&self, i: &str, wait: bool) -> Result<Value> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let (path,root,title,exe,engine):(String,String,String,Option<String>,String)=tx.query_row("SELECT path,root,title,coalesce(p.launcher,i.launcher),coalesce(json_extract(o.details,'$.engine'),'Ren''Py') FROM installation i LEFT JOIN preference p ON i.id=p.installation LEFT JOIN observation o ON o.installation=i.id WHERE i.id=? AND available=1",[i],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let path = directory(Path::new(&path))?;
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
        let sid = id();
        let lock_path = self.observer_file(&sid);
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&lock_path)?;
        lock.lock()?;
        let started = Instant::now();
        let child = platform::Watch::spawn(&exe, &path)?;
        let pid = child.pid;
        tx.execute(
            "INSERT INTO launch(installation,pid) VALUES(?,?)",
            params![i, pid],
        )?;
        tx.execute(
            "INSERT INTO session(id,installation,pid,state) VALUES(?,?,?,'observing')",
            params![sid, i, pid],
        )?;
        tx.commit()?;
        let home = self.home.clone();
        let token = sid.clone();
        let i = i.to_string();
        let external = self.external.clone();
        let observe = move || -> Result<()> {
            let confirmed = child.finish().unwrap_or(false);
            let duration = confirmed.then(|| started.elapsed().as_secs());
            let mut db = Library::open(&home)?;
            db.external = external;
            let tx = db.db.unchecked_transaction()?;
            tx.execute(
                "UPDATE session SET state=?,seconds=? WHERE id=?",
                params![
                    if confirmed {
                        "process tree exited"
                    } else {
                        "launcher ended; game exit unknown"
                    },
                    duration,
                    token
                ],
            )?;
            if confirmed && db.active(&i).ok().as_ref() == Some(&path) {
                if let Ok(Some(d)) = renpy::detect(&path, db.external.as_deref()) {
                    let prior =
                        db.strings("SELECT path FROM save_location WHERE installation=?", [&i])?;
                    if prior.iter().all(|p| d.saves.contains(&PathBuf::from(p))) && d.title == title
                    {
                        Self::observe(&tx, &i, &d)?;
                    }
                }
            }
            let enabled: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM preference WHERE installation=? AND post_backup=1)",
                [&i],
                |r| r.get(0),
            )?;
            if confirmed && enabled {
                let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM session WHERE installation=? AND state IN ('observing','observer lost','launcher ended; game exit unknown'))",[&i],|r|r.get(0))?;
                let result = if busy {
                    "Skipped: another session may still be running".into()
                } else if db.active(&i).ok().as_ref() != Some(&path) {
                    "Skipped: active installation changed".into()
                } else {
                    match db.backup(&i) {
                        Ok(v) => format!("Verified {}", v["snapshot"]),
                        Err(e) => format!("Backup incomplete: {e}"),
                    }
                };
                tx.execute(
                    "UPDATE session SET backup=? WHERE id=?",
                    params![result, token],
                )?;
            }
            tx.commit()?;
            drop(lock);
            let _ = fs::remove_file(lock_path);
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
