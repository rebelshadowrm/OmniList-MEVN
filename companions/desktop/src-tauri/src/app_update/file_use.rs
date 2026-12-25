//! Ask Windows which processes use this installation, after draining our
//! own writes and helper. This is a query only. Never request shutdown.
//! The installer also checks each file, including for older releases and
//! processes that start after the handoff.
use std::{io, os::windows::ffi::OsStrExt, path::Path, ptr::null};
use windows_sys::Win32::{
    Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS},
    System::RestartManager::{
        RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY,
        RM_PROCESS_INFO,
    },
};

struct Query(u32);
impl Drop for Query {
    fn drop(&mut self) {
        // SAFETY: constructed only for a successfully opened session.
        unsafe { RmEndSession(self.0) };
    }
}

fn check(status: u32) -> io::Result<()> {
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status as i32))
    }
}

fn another_owner(exe: &Path) -> io::Result<bool> {
    let parent = exe
        .parent()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut paths = vec![exe.to_path_buf()];
    for name in ["omnilist.exe", "omnilist-f95-worker.exe"] {
        let path = parent.join(name);
        if path.try_exists()? {
            paths.push(path)
        }
    }
    let wide: Vec<Vec<u16>> = paths
        .iter()
        .map(|v| v.as_os_str().encode_wide().chain([0]).collect())
        .collect();
    let names: Vec<*const u16> = wide.iter().map(|v| v.as_ptr()).collect();
    let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    let mut handle = 0;
    // SAFETY: key includes the trailing nul and the handle outlives the call.
    check(unsafe { RmStartSession(&mut handle, 0, key.as_mut_ptr()) })?;
    let query = Query(handle);
    // SAFETY: names points to the live, terminated strings in wide. No
    // services or process IDs are registered.
    check(unsafe {
        RmRegisterResources(
            query.0,
            names.len() as u32,
            names.as_ptr(),
            0,
            null(),
            0,
            null(),
        )
    })?;
    let mut results = [RM_PROCESS_INFO::default(); 8];
    let (mut needed, mut capacity, mut reasons) = (0, results.len() as u32, 0);
    // SAFETY: capacity is the fixed writable size of the results array.
    let rc = unsafe {
        RmGetList(
            query.0,
            &mut needed,
            &mut capacity,
            results.as_mut_ptr(),
            &mut reasons,
        )
    };
    if rc == ERROR_MORE_DATA {
        return Ok(true);
    }
    check(rc)?;
    Ok(results[..capacity as usize]
        .iter()
        .any(|item| item.Process.dwProcessId != std::process::id()))
}

pub(super) async fn check_handoff() -> Result<(), String> {
    let check = tauri::async_runtime::spawn_blocking(|| {
        another_owner(&dunce::canonicalize(std::env::current_exe()?)?)
    });
    match tokio::time::timeout(std::time::Duration::from_millis(1500),check).await {
        Ok(Ok(Ok(false)))=>Ok(()),
        Ok(Ok(Ok(true)))=>Err("Another window or helper is using this installation. Save your work and close the other copy, then retry Restart and install. The download is ready.".into()),
        _=>Err("Windows could not check whether this installation is in use. The update is still downloaded. Try Restart and install again.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_cli_in_this_install_blocks_handoff_without_being_closed() -> anyhow::Result<()> {
        use std::{
            os::windows::process::CommandExt,
            process::{Command, Stdio},
        };
        let root = tempfile::tempdir()?;
        let exe = root.path().join("omnilist-desktop.exe");
        let cli = root.path().join("omnilist.exe");
        let other = root.path().join("other");
        std::fs::create_dir(&other)?;
        let elsewhere = other.join("omnilist-desktop.exe");
        for copy in [&exe, &cli, &elsewhere] {
            std::fs::copy(
                Path::new(&std::env::var_os("SystemRoot").unwrap()).join("System32/sort.exe"),
                copy,
            )?;
        }
        assert!(!another_owner(&std::env::current_exe()?)?);
        assert!(!another_owner(&exe)?);
        let mut holder = Command::new(&cli)
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let blocked = another_owner(&exe);
        let unrelated = another_owner(&elsewhere);
        let alive = holder.try_wait()?.is_none();
        drop(holder.stdin.take());
        holder.wait()?;
        assert!(blocked? && !unrelated? && alive);
        assert!(!another_owner(&exe)?);
        Ok(())
    }
}
