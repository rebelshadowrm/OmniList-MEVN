//! Check a package's top-level extraction state incrementally. Never keep
//! a write transaction, game selection or watcher notification across I/O.
use super::*;
const SLICE: usize = 128;
const OPEN: usize = 4;

pub(super) struct Cursor {
    entries: fs::ReadDir,
    key: String,
    modified: std::time::SystemTime,
}

fn partial(item: &fs::DirEntry) -> bool {
    let name = item.file_name().to_string_lossy().to_ascii_lowercase();
    [
        ".partial",
        ".part",
        ".tmp",
        ".crdownload",
        ".download",
        ".!qb",
    ]
    .iter()
    .any(|s| name.ends_with(s))
}

impl State {
    pub(super) fn package_ready(&mut self, path: &Path, live: &impl Fn() -> bool) -> Result<bool> {
        ensure!(live(), "Session changed");
        let key = installation_check::directory_key(path).context("Unverified folder")?;
        let modified = fs::symlink_metadata(path)?.modified()?;
        let mut cursor = if let Some(prior) = self.reading.remove(path) {
            if prior.key != key || prior.modified != modified {
                self.enqueue(path.to_owned());
                return Ok(false);
            }
            prior
        } else {
            if self.reading.len() >= OPEN {
                self.enqueue(path.to_owned());
                return Ok(false);
            }
            Cursor {
                entries: fs::read_dir(path)?,
                key,
                modified,
            }
        };
        let begin = Instant::now();
        for n in 0..SLICE {
            if n > 0 && begin.elapsed() >= Duration::from_millis(10) {
                break;
            }
            ensure!(live(), "Session changed");
            let Some(entry) = cursor.entries.next() else {
                // A replacement between slices invalidates the prior directory handle.
                if installation_check::directory_key(path).as_ref() != Some(&cursor.key)
                    || fs::symlink_metadata(path)?.modified()? != cursor.modified
                {
                    self.enqueue(path.to_owned());
                    return Ok(false);
                }
                return Ok(true);
            };
            let item = entry?;
            if partial(&item) {
                // Wait for a change notice or the scheduled audit. Do not
                // rescan a permanently abandoned download every two seconds.
                self.deferred.insert(path.to_owned());
                return Ok(false);
            }
            let meta = item.metadata()?;
            if !safety::linked(&meta) && meta.modified()?.elapsed().is_ok_and(|age| age < QUIET) {
                self.enqueue(path.to_owned());
                return Ok(false);
            }
        }
        // Continue the same handle on the next turn. Enqueueing another
        // live notice resets both this handle and the quiet timer.
        self.candidates
            .insert(path.to_owned(), Instant::now() - QUIET);
        self.reading.insert(path.to_owned(), cursor);
        Ok(false)
    }
}
