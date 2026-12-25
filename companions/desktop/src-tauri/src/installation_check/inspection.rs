//! A scan is interruptible while it reads the disk. Only the small database
//! patch needs to complete as a unit. Do not keep a read transaction open
//! across a slow drive either (it can prevent a WAL checkpoint).
use super::relocation::Relocation;
use super::*;

// Automatic discovery cannot retire an installation still needed for session
// recovery or a managed operation. Evaluate this again under the writer.
const IDLE: &str = "NOT EXISTS(SELECT 1 FROM session s WHERE s.installation=i.id
    AND s.state IN ('observing','observer lost','launcher ended; game exit unknown'))";
// An abandoned or failed stage never took ownership of the original.
// Its historical row must not pin a missing folder as installed forever.
// Leave unknown states protected alongside active and pending operations.
const UNMANAGED: &str = "NOT EXISTS(SELECT 1 FROM managed m WHERE m.installation=i.id
        AND coalesce(m.status,'') NOT IN ('abandoned','failed','rolled back'))
    AND NOT EXISTS(SELECT 1 FROM zip_install z WHERE z.installation=i.id)";

impl Library {
    // A row may predate these guards and already be marked unavailable.
    // Do not reactivate a protected historical ID just because its title fits.
    pub(crate) fn prior_scan_matches(db: &Connection) -> rusqlite::Result<rusqlite::CachedStatement<'_>> {
        db.prepare_cached(&format!(
            "SELECT i.id,i.title,json_extract(o.details,'$.fingerprint'),
                json_extract(o.details,'$.titleSource'),i.launcher
             FROM installation i LEFT JOIN observation o ON o.installation=i.id
             WHERE i.path=? AND coalesce(json_extract(o.details,'$.engine'),'Ren''Py')=?
             AND (i.available=1 OR ({IDLE} AND {UNMANAGED}))
             ORDER BY i.available DESC,i.rowid DESC"
        ))
    }

    pub(crate) fn mark_scan_absence(db: &Connection, root: &str, id: Option<&str>) -> Result<usize> {
        let target = if id.is_some() {
            "i.id=?2"
        } else {
            "i.id NOT IN (SELECT id FROM seen)"
        };
        let mut mark = db.prepare_cached(&format!(
            "UPDATE installation AS i SET available=0 WHERE i.root=?1 AND i.available=1
             AND {target} AND {IDLE} AND {UNMANAGED}"
        ))?;
        Ok(match id {
            Some(id) => mark.execute(params![root, id])?,
            None => mark.execute([root])?,
        })
    }

    pub(crate) fn protected_scan_path(
        db: &Connection,
        path: &str,
        game: &renpy::Detection,
        details: &Value,
    ) -> Result<Option<String>> {
        let mut query = db.prepare_cached(&format!(
            "SELECT i.id, {IDLE} AND i.title IS ?2 AND i.version IS ?3
                AND i.launcher IS NOT NULL AND i.launcher=?4, o.details
             FROM installation i LEFT JOIN observation o ON o.installation=i.id
             WHERE i.path=?1 AND i.available=1 AND NOT ({IDLE} AND {UNMANAGED})
             UNION ALL
             SELECT i.id,0,NULL FROM installation i
             WHERE NOT EXISTS(SELECT 1 FROM installation WHERE path=?1 AND available=1)
             AND i.path=?1 AND i.available=0 AND NOT ({IDLE} AND {UNMANAGED})
             LIMIT 1"
        ))?;
        let launcher = game.launcher.as_deref().map(path_text).transpose()?;
        let row: Option<(String, Option<bool>, Option<String>)> = query
            .query_row(params![path, game.title, game.version, launcher], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        let Some((id, unchanged, prior)) = row else {
            return Ok(None);
        };
        // A session must retain the exact launch observation, even if the
        // package still looks identical. A managed copy can refresh metadata
        // only when all its installation and save bindings still agree.
        if unchanged != Some(true) || !details["directoryKey"].is_string() {
            return Ok(Some(id));
        }
        let Some(before) = prior.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
            return Ok(Some(id));
        };
        let bindings = ["directoryKey", "engine", "fingerprint", "fileIdentity", "launchers",
            "launcherKeys", "namespace", "expectedSave", "primarySave", "playCandidate"];
        if bindings.iter().any(|key| before[*key] != details[*key]) {
            return Ok(Some(id));
        }
        let mut saves = db.prepare_cached("SELECT path FROM save_location WHERE installation=?")?;
        let paths = saves.query_map([&id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        let observed = game.saves.iter().map(|p| path_text(p)).collect::<Result<HashSet<_>>>()?;
        Ok(paths.iter().any(|p| !observed.contains(p.as_str())).then_some(id))
    }
}

#[derive(Eq, PartialEq)]
struct Inventory {
    state: Option<(String, Option<String>)>,
    registered: Option<String>,
    excluded: HashSet<PathBuf>,
    rows: Vec<(String, Option<String>)>,
}

impl Inventory {
    fn read(db: &Connection, root: &str) -> Result<Self> {
        ensure!(
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM root WHERE path=?)",
                [root],
                |r| r.get::<_, bool>(0)
            )?,
            "Folder registration changed. Check the folder again."
        );
        let registered = indexing::registered_key(db, root)?;
        let state = db
            .query_row(
                "SELECT state,scanned FROM scan_state WHERE path=?",
                [root],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        // Include the old path, saves evidence and active session. Do not
        // invalidate an unrelated scan because a title or rating was edited.
        let mut q = db.prepare_cached(&format!(
            "SELECT json_array(i.id,i.path,i.title,i.version,i.launcher,i.available,e.package,
               {IDLE}, {UNMANAGED}),
               o.details
             FROM installation i LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN embedded_copy e ON e.installation=i.id WHERE i.root=? ORDER BY i.id",
        ))?;
        let rows = q
            .query_map([root], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self {
            state,
            registered,
            excluded: Library::scan_exclusions(db)?,
            rows,
        })
    }
}

pub(crate) struct RootView {
    root: String,
    identity: Option<String>,
    inventory: Inventory,
}
impl RootView {
    pub(crate) fn capture(library: &Library, root: &str) -> Result<Self> {
        update_barrier::checkpoint()?;
        indexing::same_owner(library, root)?;
        let identity = directory_key(Path::new(root));
        let read = library.db.unchecked_transaction()?;
        let inventory = Inventory::read(&read, root)?;
        read.commit()?;
        ensure!(
            inventory.registered.is_none() || inventory.registered == identity,
            "The registered storage volume changed."
        );
        Ok(Self {
            root: root.into(),
            identity,
            inventory,
        })
    }
    pub(crate) fn exclusions(&self) -> &HashSet<PathBuf> {
        &self.inventory.excluded
    }

    pub(crate) fn verify(&self, library: &Library) -> Result<()> {
        update_barrier::checkpoint()?;
        indexing::same_owner(library, &self.root)?;
        let root = Path::new(&self.root);
        ensure!(
            directory(root)? == root && directory_key(root) == self.identity,
            "The storage folder changed. Check it again."
        );
        Ok(())
    }

    pub(crate) fn reserve<'a>(
        &self,
        library: &'a Library,
        anchor: bool,
    ) -> Result<database::Write<'a>> {
        self.verify(library)?;
        let tx = database::writer(&library.db, "scan")?;
        ensure!(
            Inventory::read(&tx, &self.root)? == self.inventory,
            "Installation or folder settings changed while scanning. Check this folder again."
        );
        if anchor {
            indexing::record_anchor(&tx, &self.root, self.identity.as_ref())?;
        }
        Ok(tx)
    }
}

pub(crate) struct Detection {
    path: String,
    game: renpy::Detection,
    details: Value,
    relocation: Option<Relocation>,
}
impl Detection {
    pub(crate) fn new(path: &str, game: renpy::Detection) -> Self {
        let details = Library::observed_details(&game, Path::new(path));
        Self {
            path: path.into(),
            game,
            details,
            relocation: None,
        }
    }
    pub(crate) fn prepare(&mut self, db: &Connection, moves: &Moves) -> Result<()> {
        self.relocation = moves.prepare(db, Path::new(&self.path), &self.game, &self.details)?;
        Ok(())
    }
    fn store(self, db: &Connection, root: &str) -> Result<(String, bool)> {
        let id = if let Some(plan) = self.relocation {
            plan.apply(db, root, Path::new(&self.path), &self.game, &self.details)?
        } else if let Some(id) = Library::protected_scan_path(db, &self.path, &self.game, &self.details)? {
            return Ok((id, false));
        } else {
            Library::store_checked_detection(db, root, &self.path, &self.game, &self.details)?
        };
        Ok((id, true))
    }
}

pub(crate) enum Found {
    Package(Box<Detection>),
    Embedded { path: String, parent: String },
}
impl Found {
    pub(crate) fn store(self, db: &Connection, root: &str) -> Result<Option<String>> {
        match self {
            Self::Package(item) => Ok(Some(item.store(db, root)?.0)),
            Self::Embedded { path, parent } => {
                let package: Option<String> = db.query_row(
                    &format!("SELECT i.id FROM installation i WHERE i.path=? AND i.available=1
                              AND {IDLE} AND {UNMANAGED}"),
                    [parent], |r| r.get(0),
                ).optional()?;
                let Some(package) = package else {
                    // Parent replacement was held. Keep the child's old
                    // binding until a subsequent check can verify the pair.
                    return Ok(db.query_row(
                        "SELECT id FROM installation WHERE path=? AND available=1",
                        [path], |r| r.get(0),
                    ).optional()?);
                };
                db.execute(&format!(
                    "INSERT OR REPLACE INTO embedded_copy SELECT i.id,? FROM installation i
                     WHERE i.path=? AND {IDLE} AND {UNMANAGED}"
                ), params![package,path])?;
                db.execute(&format!(
                    "UPDATE installation AS i SET available=0 WHERE i.path=? AND {IDLE} AND {UNMANAGED}"
                ), [path])?;
                Ok(None)
            }
        }
    }
}

pub(super) enum Change {
    Resample(String, String),
    Missing(String),
    Exclude(String),
    Redetect(Box<Detection>),
}

impl Change {
    pub(super) fn store(self, db: &Connection, root: &str) -> Result<usize> {
        match self {
            Self::Resample(id, details) => {
                db.prepare_cached(&format!(
                    "UPDATE observation SET details=?1 WHERE installation=?2
                     AND EXISTS(SELECT 1 FROM installation i WHERE i.id=?2 AND {IDLE} AND {UNMANAGED})"
                ))?.execute(params![details,id])?;
                Ok(0)
            }
            Self::Exclude(id) | Self::Missing(id) => Library::mark_scan_absence(db, root, Some(&id)),
            Self::Redetect(item) => Ok(usize::from(item.store(db, root)?.1)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(folder: &Path, title: &str, launcher: &str) -> Result<()> {
        fs::create_dir_all(folder.join("game/saves"))?;
        fs::create_dir_all(folder.join("renpy"))?;
        fs::write(folder.join("renpy/bootstrap.py"), "# fixture")?;
        let exe = folder.join(launcher).with_extension(if cfg!(windows) { "exe" } else { "sh" });
        fs::write(exe, "MZ fixture, never executed")?;
        fs::write(
            folder.join("game/options.rpy"),
            format!("define config.name = '{title}'\ndefine config.version = '1.0'"),
        )?;
        Ok(())
    }

    fn fixture(base: &Path) -> Result<(Library, PathBuf)> {
        let root = base.join("games");
        for n in 0..6 {
            package(
                &root.join(n.to_string()),
                &format!("Garden {n}"),
                "Game.exe",
            )?;
        }
        let mut db = Library::open_with_external(&base.join("profile"), None)?;
        db.execute(Request::Register { path: root.clone() })?;
        assert_eq!(db.execute(Request::Scan)?["detected"], 6);
        let root = directory(&root)?;
        for (n, state) in [
            (0, "observing"),
            (1, "observer lost"),
            (2, "launcher ended; game exit unknown"),
            (5, "process tree exited"),
        ] {
            assert_eq!(
                db.db.execute(
                    "INSERT INTO session(id,installation,pid,state)
                SELECT id,id,0,? FROM installation WHERE path=?",
                    params![state, path_text(&root.join(n.to_string()))?]
                )?,
                1
            );
        }
        db.db.execute("INSERT INTO managed(id,installation,container,status) SELECT 'managed',id,path,'active' FROM installation WHERE path=?",[path_text(&root.join("3"))?])?;
        db.db.execute(
            "INSERT INTO zip_install(id,root,source,source_digest,container,installation,state)
            SELECT 'zip',root,'source','digest',path,id,'active' FROM installation WHERE path=?",
            [path_text(&root.join("4"))?],
        )?;
        db.db.execute(
            "INSERT INTO manual_save SELECT id,path||'.manual' FROM installation",
            [],
        )?;
        db.db.execute(
            "INSERT INTO preference(installation,launcher) SELECT id,launcher FROM installation",
            [],
        )?;
        Ok((db, root))
    }

    fn protected(db: &Library) -> Result<Vec<String>> {
        db.strings(
            "SELECT json_array(i.id,i.media_id,i.path,i.root,i.title,i.launcher,i.available,
                        o.details, m.path, p.launcher, e.package,
                        (SELECT json_group_array(path) FROM save_location WHERE installation=i.id))
                  FROM installation i JOIN observation o ON o.installation=i.id
                  JOIN manual_save m ON m.installation=i.id JOIN preference p ON p.installation=i.id
                  LEFT JOIN embedded_copy e ON e.installation=i.id
                  WHERE i.title!='Garden 5' ORDER BY i.id",
            [],
        )
    }

    #[test]
    fn unavailable_excluded_or_embedded_copies_keep_session_and_storage_ownership() -> Result<()> {
        for request in [Request::CheckInstalled, Request::Scan] {
            let tmp = tempfile::tempdir()?;
            let (mut db, root) = fixture(tmp.path())?;
            let before = protected(&db)?;
            assert_eq!(before.len(), 5);
            for n in 0..6 {
                let child = root.join(n.to_string());
                if n == 1 || n == 4 {
                    db.db
                        .execute("INSERT INTO excluded_path VALUES(?)", [path_text(&child)?])?;
                } else {
                    fs::rename(child, tmp.path().join(n.to_string()))?;
                }
            }
            db.execute(request)?;
            assert_eq!(protected(&db)?, before);
            assert_eq!(
                db.strings("SELECT title FROM installation WHERE available=0", [])?,
                ["Garden 5"]
            );
            Found::Embedded {
                path: path_text(&root.join("1"))?.into(),
                parent: path_text(&root.join("4"))?.into(),
            }
            .store(&db.db, path_text(&root)?)?;
            assert_eq!(protected(&db)?, before);
        }
        Ok(())
    }

    #[test]
    fn legacy_missing_rows_or_late_metadata_cannot_overwrite_recovery_records() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (mut db, root) = fixture(tmp.path())?;
        let path = root.join("1");
        let id: String = db.db.query_row(
            "SELECT id FROM installation WHERE path=?",
            [path_text(&path)?],
            |r| r.get(0),
        )?;
        let original = protected(&db)?;
        Change::Resample(id.clone(), "{}".into()).store(&db.db, path_text(&root)?)?;
        assert_eq!(protected(&db)?, original);
        db.db.execute("UPDATE installation SET available=0 WHERE id=?", [&id])?;
        let held = protected(&db)?;
        db.execute(Request::Scan)?;
        assert_eq!(protected(&db)?, held);
        assert_eq!(db.strings("SELECT id FROM installation", [])?.len(), 6);
        assert_eq!(
            db.db.query_row("SELECT available FROM installation WHERE id=?", [&id], |r| r.get::<_,i64>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn a_replaced_package_cannot_take_an_active_or_managed_installation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (mut db, root) = fixture(tmp.path())?;
        let before = protected(&db)?;
        for n in 0..5 {
            let old = root.join(n.to_string());
            fs::rename(&old, tmp.path().join(n.to_string()))?;
            let title = if n % 2 == 0 {
                format!("Garden {n}")
            } else {
                format!("Replacement {n}")
            };
            package(&old, &title, "New.exe")?;
        }
        assert_eq!(db.execute(Request::CheckInstalled)?["changed"], 0);
        assert_eq!(protected(&db)?, before);
        db.execute(Request::Scan)?;
        assert_eq!(protected(&db)?, before);
        assert_eq!(db.strings("SELECT id FROM installation", [])?.len(), 6);
        db.db
            .execute("UPDATE session SET state='process tree exited'", [])?;
        db.execute(Request::Scan)?;
        assert_eq!(
            db.strings("SELECT title FROM installation WHERE launcher LIKE '%New.%' AND available=1 ORDER BY title", [])?,
            ["Garden 0", "Garden 2", "Replacement 1"]
        );
        Ok(())
    }
}
