//! An inventory upload can assert absence only when the saved scan is still
//! complete. Uploading must never turn into discovery. Inspect the children
//! of known containers only. The background index owns every unknown subtree.
use super::*;
use std::time::{Duration, Instant};

const MAX_CONTAINERS: usize = 512;
const MAX_CHILDREN: usize = 8192;

struct Budget {
    directories: usize,
    children: usize,
    deadline: Instant,
}

impl Budget {
    fn new() -> Self {
        Self {
            directories: MAX_CONTAINERS,
            children: MAX_CHILDREN,
            deadline: Instant::now() + Duration::from_millis(400),
        }
    }
}

pub(super) fn unchanged(
    db: &Library,
    scans: &[(PathBuf, u64)],
    packages: &BTreeSet<PathBuf>,
) -> Result<bool> {
    let mut budget = Budget::new();
    let mut containers = BTreeSet::new();
    for path in packages {
        containers.extend(path.ancestors().skip(1).map(Path::to_owned));
    }
    let mut statement = db
        .db
        .prepare("SELECT path FROM storage_container WHERE root=? ORDER BY path LIMIT ?")?;
    for (root, scanned) in scans {
        crate::update_barrier::checkpoint()?;
        let mut rows = statement.query(params![path_text(root)?, (MAX_CONTAINERS + 1) as i64])?;
        let mut paths = containers.clone();
        let mut count = 0;
        while let Some(row) = rows.next()? {
            count += 1;
            if count > MAX_CONTAINERS {
                return Ok(false);
            }
            paths.insert(PathBuf::from(row.get::<_, String>(0)?));
        }
        drop(rows);
        if !verify(root, *scanned, packages, &paths, &mut budget)? {
            return Ok(false);
        }
    }
    Ok(!scans.is_empty())
}

fn verify(
    root: &Path,
    scanned: u64,
    packages: &BTreeSet<PathBuf>,
    containers: &BTreeSet<PathBuf>,
    budget: &mut Budget,
) -> Result<bool> {
    let mut folders = vec![root.to_owned()];
    while let Some(path) = folders.pop() {
        crate::update_barrier::checkpoint()?;
        if budget.directories == 0 || Instant::now() > budget.deadline {
            return Ok(false);
        }
        budget.directories -= 1;
        if ordinary(&path).is_err()
            || !fs::metadata(&path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|v| v.duration_since(SystemTime::UNIX_EPOCH).ok())
                .is_some_and(|age| age.as_secs() <= scanned)
        {
            return Ok(false);
        }
        let Ok(entries) = fs::read_dir(&path) else {
            return Ok(false);
        };
        for entry in entries {
            if budget.children == 0 || Instant::now() > budget.deadline {
                return Ok(false);
            }
            budget.children -= 1;
            if budget.children % 64 == 0 {
                crate::update_barrier::checkpoint()?;
            }
            let Ok(entry) = entry else { return Ok(false) };
            let Ok(kind) = entry.file_type() else {
                return Ok(false);
            };
            if kind.is_symlink() {
                return Ok(false);
            }
            if !kind.is_dir() || entry.file_name() == ".omnilist-cleanup" {
                continue;
            }
            let child = entry.path();
            if packages.contains(&child) {
                continue;
            }
            if !containers.contains(&child) {
                // The timestamp may still be in the scan's one-second bucket.
                // Never enter a newly copied game to prove that it is absent.
                return Ok(false);
            }
            folders.push(child);
        }
    }
    Ok(Instant::now() <= budget.deadline)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coverage_never_enters_a_new_sibling_or_descends_into_a_known_package() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().join("Library");
        let container = root.join("Sorted");
        let package = container.join("Installed");
        fs::create_dir_all(package.join("game/scripts/images"))?;
        let packages = BTreeSet::from([package]);
        let mut containers = BTreeSet::from([container.clone()]);
        let mut budget = Budget::new();
        assert!(verify(
            &root,
            u64::MAX,
            &packages,
            &containers,
            &mut budget
        )?);
        assert_eq!(MAX_CONTAINERS - budget.directories, 2);
        assert_eq!(MAX_CHILDREN - budget.children, 2);
        fs::create_dir_all(container.join("New copy/game/assets/deep"))?;
        let mut budget = Budget::new();
        assert!(!verify(
            &root,
            u64::MAX,
            &packages,
            &containers,
            &mut budget
        )?);
        assert_eq!(MAX_CONTAINERS - budget.directories, 2);
        containers.insert(container.join("New copy"));
        assert!(!verify(
            &root,
            u64::MAX,
            &packages,
            &containers,
            &mut Budget::new()
        )?);
        Ok(())
    }

    #[test]
    fn a_saved_container_and_work_bounds_are_conservative() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let library = Library::open_with_external(&scratch.path().join("data"), None)?;
        let root = scratch.path().join("Library");
        let nested = root.join("Extra");
        fs::create_dir_all(&nested)?;
        let scans = [(root.clone(), u64::MAX)];
        let packages = BTreeSet::new();
        assert!(!unchanged(&library, &scans, &packages)?);
        library
            .db
            .execute("INSERT INTO root VALUES(?)", [path_text(&root)?])?;
        library.db.execute(
            "INSERT INTO storage_container(root,path) VALUES(?,?)",
            params![path_text(&root)?, path_text(&nested)?],
        )?;
        assert!(unchanged(&library, &scans, &packages)?);
        let containers = BTreeSet::from([nested]);
        for mut budget in [
            Budget {
                directories: 1,
                ..Budget::new()
            },
            Budget {
                children: 0,
                ..Budget::new()
            },
            Budget {
                deadline: Instant::now() - Duration::from_secs(1),
                ..Budget::new()
            },
        ] {
            assert!(!verify(
                &root,
                u64::MAX,
                &packages,
                &containers,
                &mut budget
            )?);
        }
        Ok(())
    }
}
