//! A closed-window reconciliation is a list of saved containers, never a
//! recursive walk. Yield the disk between small slices, including mid-folder.
//! New folders go through the usual quiet period before they can be traversed.
use super::*;
use std::collections::VecDeque;

const FOLDERS: usize = 20;
const ENTRIES: usize = 512;
const SLICE: Duration = Duration::from_millis(12);

struct Cursor {
    folder: PathBuf,
    markers: bool,
    entries: fs::ReadDir,
    stamp: Option<String>,
    count: usize,
}

#[derive(Default)]
pub(super) struct Discovery {
    queue: VecDeque<(PathBuf, bool)>,
    held: BTreeMap<PathBuf, Vec<(PathBuf, bool)>>,
    current: Option<Cursor>,
    pub(super) assets: assets::Cache,
}

impl State {
    pub(super) fn start_sweep(&mut self, db: &Library, lost: bool) -> Result<()> {
        let mut folders: Vec<_> = self.containers.iter().cloned().collect();
        // See the bootstrap before a previously unknown game's asset tree.
        folders.sort_by_cached_key(|p| p.components().count());
        self.discovery = Discovery {
            queue: folders
                .into_iter()
                .map(|p| {
                    let markers = !self.known.contains_key(&p);
                    (p, markers)
                })
                .collect(),
            assets: assets::Cache::read(db, &self.root, lost)?,
            ..Discovery::default()
        };
        Ok(())
    }

    pub(super) fn schedule_children(&mut self, path: &Path) {
        // A completed negative detection has already inspected this folder's
        // own markers. Only consider newly present subdirectories here.
        self.discovery.queue.push_front((path.to_owned(), false));
    }

    pub(in crate::indexing) fn sweeping(&self) -> bool {
        self.discovery.current.is_some() || !self.discovery.queue.is_empty()
    }
    pub(super) fn discovering(&self) -> bool {
        self.sweeping() || !self.discovery.held.is_empty()
    }

    // Do not crawl thousands of assets below a possible game while waiting
    // for its quiet period. A rejected candidate releases every saved child.
    pub(super) fn release_children(&mut self) {
        let held = &mut self.discovery.held;
        let resolved: Vec<_> = held
            .keys()
            .filter(|p| !self.candidates.contains_key(*p) && !self.deferred.contains(*p))
            .cloned()
            .collect();
        for path in resolved {
            if let Some(paths) = held.remove(&path) {
                if !self.known.get(&path).is_some_and(|item| item.available) {
                    self.discovery.queue.extend(paths);
                }
            }
        }
    }

    fn open_folder(&self, folder: &Path, markers: bool) -> Result<Option<Cursor>> {
        ensure!(directory(folder)? == folder, "Container changed");
        let stamp = if markers && folder != self.root {
            self.discovery.assets.start(folder)
        } else {
            None
        };
        if self.discovery.assets.unchanged(folder, stamp.as_ref()) {
            return Ok(None);
        }
        let entries = fs::read_dir(folder)?;
        Ok(Some(Cursor {
            folder: folder.to_owned(),
            markers,
            entries,
            stamp,
            count: 0,
        }))
    }

    fn child(&mut self, folder: &Path, item: fs::DirEntry, markers: bool) -> Result<bool> {
        let kind = item.file_type()?;
        if kind.is_file() {
            if !markers {
                return Ok(false);
            }
            if marker(&item.path()) {
                if markers && folder != self.root && !self.candidates.contains_key(folder) {
                    self.enqueue(folder.to_owned());
                }
                return Ok(false);
            }
            return Ok(item.metadata().is_ok_and(|info| !safety::linked(&info)));
        }
        if kind.is_dir() && !kind.is_symlink() {
            let path = item.path();
            if !self.containers.contains(&path)
                && !self.known.get(&path).is_some_and(|v| v.available)
                && !self.candidates.contains_key(&path)
                && self.allowed_candidate(&path)
            {
                self.enqueue(path);
            }
        }
        Ok(false)
    }

    pub(super) fn sweep(&mut self, live: impl Fn() -> bool) -> Result<()> {
        if !self.sweeping() {
            return Ok(());
        }
        let started = Instant::now();
        self.same()?;
        let mut left = ENTRIES;
        for turn in 0..FOLDERS {
            ensure!(live(), "Session changed");
            if turn != 0 && (started.elapsed() >= SLICE || left == 0) {
                break;
            }
            let mut cursor = if let Some(active) = self.discovery.current.take() {
                active
            } else {
                let Some((folder, markers)) = self.discovery.queue.pop_front() else {
                    break;
                };
                if !self.can_sweep(&folder) {
                    continue;
                }
                if let Some(parent) = folder
                    .ancestors()
                    .skip(1)
                    .find(|p| {
                        (self.candidates.contains_key(*p) || self.deferred.contains(*p))
                            && !self.known.contains_key(*p)
                    })
                    .map(Path::to_owned)
                {
                    self.discovery
                        .held
                        .entry(parent)
                        .or_default()
                        .push((folder, markers));
                    continue;
                }
                match self.open_folder(&folder, markers) {
                    Ok(Some(active)) => active,
                    Ok(None) => continue,
                    Err(error) if folder == self.root => return Err(error),
                    Err(error) => {
                        if !error
                            .downcast_ref::<std::io::Error>()
                            .is_some_and(|e| e.kind() == ErrorKind::NotFound)
                        {
                            self.partial = true;
                        }
                        continue;
                    }
                }
            };
            let folder = &cursor.folder;
            if !self.can_sweep(folder) {
                continue;
            }
            // Retain the iterator, never restart an oversized folder at entry 0.
            // No candidate can write until it rechecks the path and volume.
            loop {
                if left == 0 || (left < ENTRIES && left % 32 == 0 && started.elapsed() >= SLICE) {
                    self.discovery.current = Some(cursor);
                    return Ok(());
                }
                if left % 32 == 0 {
                    ensure!(live(), "Session changed");
                }
                let Some(item) = cursor.entries.next() else {
                    self.discovery
                        .assets
                        .finish(cursor.folder, cursor.count, cursor.stamp);
                    break;
                };
                left -= 1;
                cursor.count += 1;
                match item
                    .map_err(anyhow::Error::from)
                    .and_then(|item| self.child(folder, item, cursor.markers))
                {
                    Ok(true) => (),
                    Ok(false) => cursor.stamp = None,
                    Err(error) if folder == &self.root => return Err(error),
                    Err(_) => {
                        self.partial = true;
                        break;
                    }
                }
            }
        }
        Ok(())
    }
}
