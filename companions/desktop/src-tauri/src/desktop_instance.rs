//! One interactive window per desktop data directory. A second GUI used to
//! fail the account lock but could still start an installer over the first.
//! The ordinary CLI, backup reader and separate test homes are independent.
use sha2::{Digest, Sha256};
use std::{
    io,
    marker::PhantomData,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::Path,
    ptr::null,
    rc::Rc,
};
use tauri::Manager;
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{
        CreateEventW, CreateMutexW, ReleaseMutex, ResetEvent, SetEvent, WaitForMultipleObjects,
        WaitForSingleObject, INFINITE,
    },
};

// A mutex belongs to the thread which acquired it. Keep it on main until
// the runtime returns, including during installer preparation and shutdown.
pub(crate) struct Owner(OwnedHandle, PhantomData<Rc<()>>);

impl Drop for Owner {
    fn drop(&mut self) {
        // SAFETY: claim only returns an Owner for an acquired mutex.
        unsafe { ReleaseMutex(self.0.as_raw_handle()) };
    }
}

pub(crate) struct Activation {
    requested: OwnedHandle,
    shown: OwnedHandle,
}

fn object(name: &str, mutex: bool) -> io::Result<OwnedHandle> {
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    // SAFETY: each call gets a live nul-terminated name and returns one
    // non-inheritable handle, with the current user's default access rules.
    let raw = unsafe {
        if mutex {
            CreateMutexW(null(), 0, wide.as_ptr())
        } else {
            CreateEventW(null(), 0, 0, wide.as_ptr())
        }
    };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the sole owner of this successful handle is the return value.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(crate) fn claim(home: &Path) -> io::Result<Option<(Owner, Activation)>> {
    std::fs::create_dir_all(home)?;
    let path = dunce::canonicalize(home)?;
    let id = Sha256::digest(path.to_string_lossy().to_lowercase().as_bytes());
    let prefix = format!(r"Local\OmniListDesktop-{id:x}");
    // Create the auto-reset events before taking ownership. Requests made
    // before the WebView is ready remain signalled until setup consumes one.
    let signals = Activation {
        requested: object(&format!("{prefix}-show"), false)?,
        shown: object(&format!("{prefix}-shown"), false)?,
    };
    let lock = object(&prefix, true)?;
    // SAFETY: each wait uses a valid owned handle for the entire operation.
    let mut status = unsafe { WaitForSingleObject(lock.as_raw_handle(), 0) };
    if status == WAIT_TIMEOUT {
        let waiting: [HANDLE; 2] = [lock.as_raw_handle(), signals.shown.as_raw_handle()];
        // SAFETY: both events and both entries in waiting live until this
        // returns. Prefer ownership if the predecessor exits during launch.
        status = unsafe {
            if ResetEvent(signals.shown.as_raw_handle()) == 0
                || SetEvent(signals.requested.as_raw_handle()) == 0
            {
                return Err(io::Error::last_os_error());
            }
            WaitForMultipleObjects(2, waiting.as_ptr(), 0, 4000)
        };
    }
    match status {
        WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Some((Owner(lock, PhantomData), signals))),
        WAIT_TIMEOUT => Ok(None), // still starting, the signal is latched
        other if other == WAIT_OBJECT_0 + 1 => Ok(None),
        _ => Err(io::Error::last_os_error()),
    }
}

impl Activation {
    pub(crate) fn listen(self, app: tauri::AppHandle) -> io::Result<()> {
        std::thread::Builder::new()
            .name("desktop-activation".into())
            .spawn(move || {
                // SAFETY: the process owns both events for this listener's lifetime.
                while unsafe { WaitForSingleObject(self.requested.as_raw_handle(), INFINITE) }
                    == WAIT_OBJECT_0
                {
                    // A request during handoff should take over when this app exits,
                    // or focus this window if handoff fails and the gate reopens.
                    while omnilist_desktop::update_barrier::restart_pending() {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    if let Some(window) = app.get_webview_window("main") {
                        if window.is_minimized().unwrap_or(false) {
                            let _ = window.unminimize();
                        }
                        if !window.is_visible().unwrap_or(false) {
                            let _ = window.show();
                        }
                        let _ = window.set_focus();
                        unsafe { SetEvent(self.shown.as_raw_handle()) };
                    }
                }
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_early_relaunch_is_latched_and_another_profile_is_independent() {
        let home = tempfile::tempdir().unwrap();
        let (_owner, signals) = claim(home.path()).unwrap().unwrap();
        std::thread::scope(|threads| {
            let peer = threads.spawn(|| claim(home.path()).unwrap().is_none());
            // SAFETY: both signals are owned until this test ends.
            assert_eq!(
                unsafe { WaitForSingleObject(signals.requested.as_raw_handle(), 2000) },
                WAIT_OBJECT_0
            );
            assert!(claim(&home.path().join("other")).unwrap().is_some());
            assert_ne!(unsafe { SetEvent(signals.shown.as_raw_handle()) }, 0);
            assert!(peer.join().unwrap());
        });
    }

    #[test]
    fn a_relaunch_during_shutdown_takes_over_instead_of_disappearing() {
        let home = tempfile::tempdir().unwrap();
        let (owner, signals) = claim(home.path()).unwrap().unwrap();
        std::thread::scope(|threads| {
            let peer = threads.spawn(|| claim(home.path()).unwrap().is_some());
            // SAFETY: the request event remains owned during this wait.
            assert_eq!(
                unsafe { WaitForSingleObject(signals.requested.as_raw_handle(), 2000) },
                WAIT_OBJECT_0
            );
            drop(owner);
            assert!(peer.join().unwrap());
        });
    }
}
