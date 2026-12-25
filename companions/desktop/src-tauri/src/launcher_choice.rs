//! Validate a specific launcher before acquiring the writer. The database
//! check at commit is deliberately independent of filesystem latency.
use super::*;

#[derive(PartialEq)]
struct Target {
    path: String,
    root: String,
    media: String,
    detected: Option<String>,
    chosen: Option<String>,
    details: String,
    scanned: Option<String>,
}
fn current(db: &Connection, id: &str) -> Result<Target> {
    db.query_row(
        "SELECT i.path,i.root,i.media_id,i.launcher,p.launcher,o.details,s.scanned
         FROM installation i JOIN observation o ON o.installation=i.id
         LEFT JOIN preference p ON p.installation=i.id LEFT JOIN scan_state s ON s.path=i.root
         WHERE i.id=? AND i.available=1
           AND NOT EXISTS(SELECT 1 FROM embedded_copy WHERE installation=i.id)
           AND NOT EXISTS(SELECT 1 FROM removed_installation WHERE installation=i.id)",
        [id],
        |row| {
            Ok(Target {
                path: row.get(0)?,
                root: row.get(1)?,
                media: row.get(2)?,
                detected: row.get(3)?,
                chosen: row.get(4)?,
                details: row.get(5)?,
                scanned: row.get(6)?,
            })
        },
    )
    .context("This installation is no longer available. Refresh its details.")
}

pub(super) struct Choice {
    target: Target,
    selected: Option<String>,
    observation: Option<String>,
}
impl Choice {
    pub(super) fn prepare(
        library: &Library,
        id: &str,
        file: Option<PathBuf>,
        reset: bool,
        expected: Option<&str>,
    ) -> Result<Option<Self>> {
        ensure!(
            !reset || file.is_none(),
            "Select a launcher or restore the default."
        );
        if !reset && file.is_none() {
            return Ok(None);
        }
        let target = current(&library.db, id)?;
        let active = target
            .chosen
            .as_ref()
            .or(target.detected.as_ref())
            .map(String::as_str)
            .unwrap_or("");
        ensure!(
            expected.is_none_or(|v| v == active),
            "Your launcher choice changed. Refresh before saving."
        );
        if reset {
            ensure!(
                target.chosen.is_some(),
                "This installation already uses its original launch settings."
            );
            return Ok(Some(Self {
                target,
                selected: None,
                observation: None,
            }));
        }
        let path = file.context("Choose a launcher.")?;
        let folder = directory(Path::new(&target.path))?;
        ensure!(
            folder == Path::new(&target.path) && folder.starts_with(&target.root),
            "The game folder changed."
        );
        library.check_volume(&target.root, Some(&folder))?;
        ensure!(
            path.is_absolute()
                && path.starts_with(&folder)
                && !path
                    .components()
                    .any(|c| c == std::path::Component::ParentDir),
            "Choose an executable inside this installation."
        );
        ordinary(&path)?;
        let file = path.canonicalize()?;
        let mut info: Value = serde_json::from_str(&target.details)?;
        ensure!(
            info["launchers"]
                .as_array()
                .is_some_and(|items| items.contains(&json!(file))),
            "Choose one of this copy’s detected launchers."
        );
        let selected = path_text(&file)?.to_owned();
        let key = indexing::launcher_key(&file)
            .context("The launcher is unavailable.")?
            .0;
        let detected = engines::detect(&folder, library.external.as_deref())?
            .context("The game folder changed.")?;
        ensure!(
            detected.launchers.contains(&file) && info["engine"] == detected.engine,
            "This launcher no longer belongs to the game. Check the installation."
        );
        indexing::validate_launch(&library.db, id, &folder, &file, &detected)?;
        ensure!(
            indexing::launcher_key(&file).is_some_and(|(now, _)| now == key),
            "The launcher changed while it was being checked. Refresh the installation."
        );
        // Earlier observations can lack file IDs for alternate executables.
        // Adopt only the selected target, after the same validation as Play.
        let observation = if info["launcherKeys"][&selected].is_null() {
            info["launcherKeys"][&selected] = json!(key);
            Some(info.to_string())
        } else {
            None
        };
        Ok(Some(Self {
            target,
            selected: Some(selected),
            observation,
        }))
    }

    pub(super) fn save(&self, tx: &Connection, installation: &str) -> Result<()> {
        ensure!(
            current(tx, installation)? == self.target,
            "The installation or launcher choice changed. Refresh its details and try again."
        );
        if let Some(details) = &self.observation {
            ensure!(
                tx.execute(
                    "UPDATE observation SET details=? WHERE installation=?",
                    params![details, installation]
                )? == 1,
                "The installation changed."
            );
        }
        ensure!(
            tx.execute(
                "UPDATE preference SET launcher=? WHERE installation=?",
                params![self.selected, installation]
            )? == 1,
            "The installation changed."
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alternate_launcher_is_per_copy_checked_reversible_and_stale_safe() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("games");
        let game = root.join("Garden");
        fs::create_dir_all(game.join("game"))?;
        fs::create_dir_all(game.join("renpy"))?;
        fs::write(game.join("renpy/bootstrap.py"), "# fixture")?;
        fs::write(
            game.join("game/options.rpy"),
            "define config.name = 'Garden'\ndefine config.version = '1'",
        )?;
        for name in ["Garden.exe", "Garden Launcher.exe"] {
            fs::write(game.join(name), b"MZ sample, never run")?;
        }
        let profile = tmp.path().join("profile");
        let mut db = Library::open_with_external(&profile, None)?;
        db.execute(Request::Register { path: root })?;
        db.execute(Request::Scan)?;
        let id = db
            .strings("SELECT id FROM installation WHERE available=1", [])?
            .remove(0);
        let path = directory(&game)?.join("Garden Launcher.exe");
        let exe = directory(&game)?.join("Garden.exe");
        let snapshot = current(&db.db, &id)?;
        let before: Value = serde_json::from_str(&snapshot.details)?;
        assert_eq!(before["launchers"].as_array().unwrap().len(), 2);
        let start = snapshot.detected.as_deref().unwrap_or("");
        db.db.execute(
            "UPDATE observation SET details=json_remove(details,'$.launcherKeys')",
            [],
        )?;
        let outside = tmp.path().join("Garden.exe");
        fs::write(&outside, b"unrelated")?;
        assert!(Choice::prepare(&db, &id, Some(outside), false, None).is_err());
        assert!(Choice::prepare(&db, &id, Some(path.clone()), true, None).is_err());
        assert!(Choice::prepare(&db, &id, Some(path.clone()), false, Some("stale")).is_err());
        let delayed = Choice::prepare(&db, &id, Some(exe.clone()), false, Some(start))?.unwrap();
        assert!(db.db.is_autocommit());
        // A distinct process can commit a choice between preparation and
        // the final write reservation. The stale proposal must not replace it.
        let mut second = Library::open_with_external(&profile, None)?;
        let picked = json!({"op":"configure","installation":id,"launcher":path,
            "expected_launcher":start,"post_backup":true,"version":"1a"});
        second.execute(serde_json::from_value(picked.clone())?)?;
        drop(second);
        {
            let tx = database::writer(&db.db, "preferences")?;
            assert!(delayed.save(&tx, &id).is_err());
        }
        drop(db);
        let mut reopened = Library::open_with_external(&profile, None)?;
        let saved = current(&reopened.db, &id)?;
        let chosen = path_text(&path)?;
        assert_eq!(saved.chosen.as_deref(), Some(chosen));
        let info: Value = serde_json::from_str(&saved.details)?;
        assert_eq!(
            info["launcherKeys"][chosen],
            indexing::launcher_key(&path).unwrap().0
        );
        assert_eq!(info["fingerprint"], before["fingerprint"]);
        let preference = |library: &Library| -> Result<bool> {
            Ok(library.db.query_row(
                "SELECT version='1a' AND post_backup=1 FROM preference WHERE installation=?",
                [&id],
                |r| r.get(0),
            )?)
        };
        assert!(preference(&reopened)?);
        let undo = json!({"op":"configure","installation":id,"reset_launcher":true,"expected_launcher":chosen});
        reopened.execute(serde_json::from_value(undo.clone())?)?;
        let restored = current(&reopened.db, &id)?;
        assert_eq!(restored.chosen, None);
        assert_eq!(restored.detected, snapshot.detected);
        assert!(preference(&reopened)?);
        assert!(reopened.execute(serde_json::from_value(undo)?).is_err());
        fs::write(&path, b"different binary")?;
        assert!(reopened.execute(serde_json::from_value(picked)?).is_err());
        assert_eq!(current(&reopened.db, &id)?.chosen, None);
        assert!(preference(&reopened)?);
        assert_eq!(
            reopened
                .db
                .query_row("SELECT count(*) FROM launch", [], |r| r.get::<_, u64>(0))?,
            0
        );
        Ok(())
    }
}
