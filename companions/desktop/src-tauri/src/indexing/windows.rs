//! One pending, bounded, subtree notification per registered root. No USN
//! privileges, polling traversal or dependency on a root directory timestamp.
use super::Notice;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::{
    ffi::OsStringExt,
    fs::OpenOptionsExt,
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    Storage::FileSystem::*,
    System::{
        Ioctl::{IOCTL_STORAGE_GET_DEVICE_NUMBER, STORAGE_DEVICE_NUMBER},
        Threading::{CreateEventW, ResetEvent, WaitForSingleObject},
        IO::{CancelIoEx, DeviceIoControl, GetOverlappedResult, OVERLAPPED},
    },
};

// Volumes on the same physical device share the same work budget. Drivers
// that don't expose a device number use the conservative fallback queue.
pub(super) fn disk(path: &Path) -> Option<u32> {
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return None;
    };
    let handle = OpenOptions::new()
        .access_mode(0)
        .open(format!(r"\\.\{}:", char::from(letter)))
        .ok()?;
    let mut data = STORAGE_DEVICE_NUMBER::default();
    let mut count = 0;
    // SAFETY: valid device handle, synchronous call, no input and the exact
    // typed output allocation. No control that writes to a volume is issued.
    let ok = unsafe {
        DeviceIoControl(
            handle.as_raw_handle(),
            IOCTL_STORAGE_GET_DEVICE_NUMBER,
            null(),
            0,
            (&mut data as *mut STORAGE_DEVICE_NUMBER).cast(),
            size_of_val(&data) as u32,
            &mut count,
            null_mut(),
        )
    };
    (ok != 0 && count as usize == size_of_val(&data) && data.DeviceNumber != u32::MAX)
        .then_some(data.DeviceNumber)
}

pub(super) struct Watch {
    dir: File,
    event: OwnedHandle,
    job: Box<OVERLAPPED>,
    // Win32 requires DWORD alignment. The allocation and job are stable while
    // outstanding, including when this RAII wrapper is moved.
    buffer: Box<[u32; 8192]>,
    pending: bool,
}

impl Watch {
    pub fn open(root: &Path) -> io::Result<Self> {
        let dir = OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OVERLAPPED,
            )
            .open(root)?;
        // SAFETY: unnamed manual reset event, private handle closed on Drop.
        let raw = unsafe { CreateEventW(null(), 1, 0, null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let event = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut watch = Self {
            dir,
            event,
            job: Box::default(),
            buffer: Box::new([0; 8192]),
            pending: false,
        };
        watch.arm()?;
        Ok(watch)
    }

    fn arm(&mut self) -> io::Result<()> {
        debug_assert!(!self.pending);
        *self.job = OVERLAPPED::default();
        self.job.hEvent = self.event.as_raw_handle();
        // SAFETY: the buffers are exclusive to this request until completion.
        // Drop cancels and drains any outstanding request before freeing them.
        let ok = unsafe {
            ResetEvent(self.job.hEvent);
            ReadDirectoryChangesW(
                self.dir.as_raw_handle(),
                self.buffer.as_mut_ptr().cast(),
                size_of_val(&*self.buffer) as u32,
                1,
                FILE_NOTIFY_CHANGE_DIR_NAME
                    | FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_SIZE,
                null_mut(),
                &mut *self.job,
                None,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        self.pending = true;
        Ok(())
    }

    pub fn wait(&mut self, ms: u32) -> Notice {
        // SAFETY: event belongs to this pending overlapped I/O.
        match unsafe { WaitForSingleObject(self.event.as_raw_handle(), ms) } {
            WAIT_TIMEOUT => return Notice::Quiet,
            WAIT_OBJECT_0 => (),
            _ => return Notice::Closed,
        }
        let mut bytes = 0;
        // SAFETY: completion event was signalled. No other reader of this job.
        let ok =
            unsafe { GetOverlappedResult(self.dir.as_raw_handle(), &*self.job, &mut bytes, 1) };
        self.pending = false;
        if ok == 0 {
            return Notice::Closed;
        }
        let n = bytes as usize;
        let result = if n == 0 || n > size_of_val(&*self.buffer) {
            Notice::Lost
        } else {
            // SAFETY: only the initialized range returned by Win32 is read.
            decode(unsafe { std::slice::from_raw_parts(self.buffer.as_ptr().cast::<u8>(), n) })
        };
        if self.arm().is_err() {
            return Notice::Closed;
        }
        result
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if self.pending {
            // SAFETY: wait out cancellation, including a race with normal completion.
            let mut bytes = 0;
            unsafe {
                CancelIoEx(self.dir.as_raw_handle(), &*self.job);
                GetOverlappedResult(self.dir.as_raw_handle(), &*self.job, &mut bytes, 1);
            }
        }
    }
}

pub(super) fn decode(mut buf: &[u8]) -> Notice {
    let mut paths = Vec::new();
    while buf.len() >= 12 && paths.len() < 256 {
        let word =
            |offset| u32::from_le_bytes(buf[offset..offset + 4].try_into().unwrap()) as usize;
        let next = word(0);
        let len = word(8);
        if len == 0 || len % 2 != 0 || len > buf.len() - 12 {
            return Notice::Lost;
        }
        let words: Vec<_> = buf[12..12 + len]
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        let relative = PathBuf::from(std::ffi::OsString::from_wide(&words));
        if relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Notice::Lost;
        }
        paths.push(relative);
        if next == 0 {
            return Notice::Paths(paths);
        }
        if next < 12 + len || next >= buf.len() || next % 4 != 0 {
            return Notice::Lost;
        }
        buf = &buf[next..];
    }
    Notice::Lost
}
