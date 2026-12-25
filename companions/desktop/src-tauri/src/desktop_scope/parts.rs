//! Local display and launch choices, never account associations.
//! Each row follows the installation ID across moves. Do not infer a file
//! identity from a folder or from an executable name, length or hash alone.
use super::*;

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    family: Option<String>,
    label: Option<String>,
    preferred: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role: Option<CopyRole>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum CopyRole {
    Independent,
    Update,
    Duplicate,
}

impl CopyRole {
    fn value(&self) -> &'static str {
        match self {
            Self::Independent => "independent",
            Self::Update => "update",
            Self::Duplicate => "duplicate",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PartEdit {
    installation: String,
    media: String,
    before: Option<Choice>,
    after: Option<Choice>,
}

impl Choice {
    fn has_view(&self) -> bool {
        self.label.is_some() || self.family.is_some() || self.preferred
    }

    fn checked(&self) -> bool {
        (self.has_view() || self.role.is_some())
            && self.label.as_ref().is_none_or(|label| {
                label.trim() == label
                    && !label.is_empty()
                    && label.chars().count() <= 100
                    && !label.chars().any(char::is_control)
            })
            && self.family.as_deref().is_none_or(|family| {
                family == "separate"
                    || uuid::Uuid::parse_str(family)
                        .is_ok_and(|id| !id.is_nil() && id.to_string() == family)
            })
    }
}

fn choice(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Choice>> {
    let preferred: Option<bool> = row.get(1)?;
    let role = match row.get::<_, Option<String>>("role")?.as_deref() {
        Some("independent") => Some(CopyRole::Independent),
        Some("update") => Some(CopyRole::Update),
        Some("duplicate") => Some(CopyRole::Duplicate),
        _ => None,
    };
    if preferred.is_none() && role.is_none() {
        return Ok(None);
    }
    Ok(Some(Choice {
        preferred: preferred.unwrap_or(false),
        family: row.get(2)?,
        label: row.get(3)?,
        role,
    }))
}

// The existing launch check records Some([volume, file index, creation time])
// followed by size and write time. Use only a complete ID to count aliases.
// Never use this display token to authorize a launch or a filesystem change.
fn launcher_id(stamp: &str) -> Option<String> {
    let raw = stamp.strip_prefix("Some(")?.split_once(")/")?.0;
    let identity: [u64; 3] = serde_json::from_str(raw).ok()?;
    if identity.contains(&0) {
        return None;
    }
    cleanup::digest(&("launcher-v1", identity))
        .ok()
        .map(|id| id[..32].to_owned())
}

impl Library {
    pub(super) fn part_views(&self, view: &mut Value) -> Result<()> {
        let Some(entries) = view["entries"].as_array_mut() else {
            return Ok(());
        };
        if entries.is_empty() {
            return Ok(());
        }
        // Use one bounded query for either list or detail. A disk probe here
        // would make a disconnected library block opening unrelated games.
        let ids = entries.iter().map(|e| &e["id"]).collect::<Vec<_>>();
        let ids = serde_json::to_string(&ids)?;
        let mut statement = self.db.prepare(
            "SELECT k.key, v.preferred, v.family, v.label,
                (SELECT s.value FROM json_each(o.details,'$.launcherKeys') s
                  WHERE s.key=coalesce(p.launcher,i.launcher) LIMIT 1),
                json_extract(o.details,'$.fileIdentity.creator'),
                coalesce(length(trim(json_extract(o.details,'$.fileIdentity.title')))>0,0),
                CASE WHEN json_extract(o.details,'$.engine')='Adobe AIR' THEN json_extract(o.details,'$.titleSource') END, c.role
             FROM json_each(?1) k JOIN installation i ON k.value=i.id
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN desktop_part_view v ON v.installation=i.id
             LEFT JOIN desktop_copy_role c ON c.installation=i.id",
        )?;
        let mut rows = statement.query([ids])?;
        while let Some(row) = rows.next()? {
            let item = &mut entries[row.get::<_, usize>(0)?];
            if let Some(choice) = choice(row)? {
                item["partView"] = json!(choice);
            }
            if let Some(token) = row
                .get::<_, Option<String>>(4)?
                .as_deref()
                .and_then(launcher_id)
            {
                item["launchIdentity"] = json!(token);
            }
            if let Some(creator) = row.get::<_, Option<String>>(5)? {
                item["packageCreator"] = json!(creator);
            }
            if row.get::<_, bool>(6)? {
                item["packageTitleDeclared"] = json!(true);
            }
            if let Some(mode) = row.get::<_,Option<String>>(7)? {
                item["details"]["titleSource"]=json!(mode);
            }
        }
        Ok(())
    }

    pub(super) fn choose_parts(&self, edits: &[PartEdit]) -> Result<Value> {
        ensure!(
            !edits.is_empty() && edits.len() <= 256,
            "Choose up to 256 installations."
        );
        let mut ids = BTreeSet::new();
        for edit in edits {
            ensure!(
                ids.insert(edit.installation.as_str()),
                "Duplicate installation."
            );
            ensure!(
                edit.after.as_ref().is_none_or(Choice::checked),
                "Invalid part label or group."
            );
        }
        // Compare the original per-copy display choice and local owner. An
        // account refresh, split or concurrent edit must not be overwritten.
        let tx = crate::database::writer(&self.db, "library_part")?;
        for edit in edits {
            let prior = tx.query_row(
                "SELECT i.media_id,v.preferred,v.family,v.label,c.role FROM installation i
                 LEFT JOIN desktop_part_view v ON v.installation=i.id
                 LEFT JOIN desktop_copy_role c ON c.installation=i.id
                 WHERE i.id=?1 AND i.media_id=?2 AND i.id NOT IN (SELECT installation FROM embedded_copy)",
                params![edit.installation,edit.media],choice).optional()?;
            let prior = prior.context("The installation changed. Refresh and try again.")?;
            if prior == edit.after {
                continue;
            }
            ensure!(
                prior == edit.before,
                "The part changed. Refresh and review your edit."
            );
            if let Some(next) = edit.after.as_ref().filter(|choice| choice.has_view()) {
                tx.execute(
                    "INSERT INTO desktop_part_view(installation,family,label,preferred)
                     VALUES(?1,?2,?3,?4) ON CONFLICT(installation) DO UPDATE SET
                     family=excluded.family,label=excluded.label,preferred=excluded.preferred",
                    params![edit.installation, next.family, next.label, next.preferred],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM desktop_part_view WHERE installation=?1",
                    [&edit.installation],
                )?;
            }
            if let Some(role) = edit.after.as_ref().and_then(|choice| choice.role.as_ref()) {
                tx.execute(
                    "INSERT INTO desktop_copy_role VALUES(?1,?2)
                     ON CONFLICT(installation) DO UPDATE SET role=excluded.role",
                    params![edit.installation, role.value()],
                )?;
            } else {
                tx.execute("DELETE FROM desktop_copy_role WHERE installation=?1", [&edit.installation])?;
            }
        }
        tx.commit()?;
        Ok(json!(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(id: &str, before: Value, after: Value) -> PartEdit {
        serde_json::from_value(json!({
            "installation": id, "media": "owner", "before": before, "after": after
        }))
        .unwrap()
    }

    #[test]
    fn complete_launcher_identity_counts_once_even_if_a_path_or_stamp_changes() {
        let key = launcher_id("Some([12, 35, 999])/1024/345").unwrap();
        assert_eq!(launcher_id("Some([12,35,999])/100/656").unwrap(), key);
        assert_ne!(launcher_id("Some([12,36,999])/1024/345").unwrap(), key);
        for absent in [
            "None/1024/345",
            "Some([12,0,999])/1024/345",
            "Some([12,35])/1024/345",
        ] {
            assert!(launcher_id(absent).is_none());
        }
    }

    #[cfg(windows)]
    #[test]
    fn selected_secondary_copy_receives_the_windows_launch_and_session() -> Result<()> {
        // Exercise the real Windows process observer with an original tiny
        // fixture. Nothing outside this disposable folder is scanned.
        use std::{fs, process::Command};
        let temp = tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)?;
        let home = temp.path().join("profile");
        let saves = temp.path().join("saves");
        let root = temp.path().join("fixtures");
        fs::create_dir(&saves)?;
        let source = temp.path().join("fixture.rs");
        let program = temp.path().join("Harbor.exe");
        fs::write(
            &source,
            r#"#![windows_subsystem="windows"]
fn main() {
    if std::env::args().len() == 1 {
        assert!(std::process::Command::new("lib/runtime/Harbor.exe")
            .arg("session").status().unwrap().success());
    } else {
        std::fs::write("fixture-receipt",b"selected").unwrap();
        std::fs::write("game/saves/1-1-LT1.save",b"selected part").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(480));
    }
}"#,
        )?;
        ensure!(
            Command::new("rustc")
                .arg(&source)
                .arg("-o")
                .arg(&program)
                .status()?
                .success(),
            "Unable to compile the synthetic launcher"
        );
        let first = root.join("Unstarted/Harbor");
        let second = root.join("Unsorted/Harbor");
        for (folder, version) in [(&first, "1.0"), (&second, "2.0")] {
            for sub in ["game", "renpy", "lib/runtime"] {
                fs::create_dir_all(folder.join(sub))?;
            }
            fs::write(folder.join("renpy/bootstrap.py"), "# controlled app")?;
            fs::create_dir_all(folder.join("game/saves"))?;
            fs::write(folder.join("game/options.rpy"),format!(
                "define config.name = \"Synthetic Harbor\"\ndefine config.version = \"{version}\"\ndefine config.save_directory = \"Fixture{}\"", id()))?;
            fs::copy(&program, folder.join("Harbor.exe"))?;
            fs::copy(&program, folder.join("lib/runtime/Harbor.exe"))?;
        }
        let mut lib = Library::open_with_external(&home, Some(directory(&saves)?))?;
        lib.execute(Request::Register {
            path: directory(&root)?,
        })?;
        lib.execute(Request::Scan)?;
        let row = |path: &Path| -> Result<(String, String)> {
            Ok(lib.db.query_row(
                "SELECT id,media_id FROM installation WHERE path=?",
                [directory(path)?.to_string_lossy()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        };
        let (primary, owner) = row(&first)?;
        let (secondary, other) = row(&second)?;
        if other != owner {
            lib.group(&secondary, Some(&owner))?;
        }
        lib.set_active(&primary)?;
        lib.execute(Request::Configure {
            installation: secondary.clone(),
            launcher: None,
            expected_launcher: None,
            reset_launcher:false,
            title: None,
            version: None,
            post_backup: Some(true),
        })?;
        let receipt = lib.execute(Request::Launch {
            installation: secondary.clone(),
            wait: false,
        })?;
        // A detached observer must keep the selected ID through detection,
        // backup and final commit, even while more writes are accepted.
        let session = receipt["session"].as_str().unwrap();
        lib.choose_parts(&[PartEdit {
            installation: secondary.clone(),
            media: owner.clone(),
            before: None,
            after: Some(Choice {
                label: Some("Bonus".into()),
                family: None,
                preferred: true,
                role: None,
            }),
        }])?;
        let timeout = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            let (state, backup): (String, Option<String>) = lib.db.query_row(
                "SELECT state,backup FROM session WHERE id=?",
                [session],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if state != "observing" {
                assert_eq!(state, "process tree exited");
                assert!(
                    backup
                        .as_deref()
                        .is_some_and(|status| status.starts_with("Verified ")),
                    "{backup:?}"
                );
                break;
            }
            ensure!(
                std::time::Instant::now() < timeout,
                "Detached observer did not finish: {backup:?}"
            );
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        assert!(!first.join("fixture-receipt").exists());
        assert_eq!(fs::read(second.join("fixture-receipt"))?, b"selected");
        drop(lib);
        let reopened = Library::open_with_external(&home, Some(directory(&saves)?))?;
        let ok = reopened.db.query_row("SELECT
            (SELECT count(*) FROM launch WHERE installation=?1)=1 AND
            (SELECT count(*) FROM session WHERE installation=?1 AND id=?2 AND seconds IS NOT NULL)=1 AND
            (SELECT count(*) FROM session WHERE installation=?3)=0 AND
            (SELECT count(*) FROM snapshot WHERE installation=?1)=1 AND
            (SELECT count(*) FROM snapshot WHERE installation=?3)=0 AND
            (SELECT preferred FROM desktop_part_view WHERE installation=?1)=1 AND
            (SELECT installation FROM active_installation WHERE media=?4)=?3",
            params![secondary,session,primary,owner],|r|r.get::<_,bool>(0))?;
        assert!(ok);
        Ok(())
    }

    #[test]
    fn independent_part_labels_survive_reopen_and_stale_edits_roll_back_the_batch() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let lib = Library::open(dir.path())?;
        lib.db.execute_batch(r#"INSERT INTO media VALUES('owner','Project');
            INSERT INTO installation VALUES('A','owner','one',NULL,'First',NULL,'one.exe',1);
            INSERT INTO installation VALUES('B','owner','two',NULL,'Second','r2','two.exe',1);
            INSERT INTO personal VALUES('owner',8,'played',NULL);
            INSERT INTO launch(installation,pid) VALUES('B',42);
            INSERT INTO active_installation VALUES('owner','A');
            INSERT INTO save_location VALUES('B','Save');
            INSERT INTO observation VALUES('A','{"launcherKeys":{"one.exe":"Some([1,2,3])/84/999"}}');"#)?;
        let group = id();
        let a = json!({"label":"Part A","family":group,"preferred":false});
        let b = json!({"label":null,"family":group,"preferred":true,"role":"duplicate"});
        let edits = [
            edit("A", Value::Null, a.clone()),
            edit("B", Value::Null, b.clone()),
        ];
        lib.choose_parts(&edits)?;
        lib.choose_parts(&edits)?;
        drop(lib);
        let lib = Library::open(dir.path())?;
        let mut view = json!({"entries":[{"id":"B"},{"id":"A"}]});
        lib.part_views(&mut view)?;
        assert_eq!(view["entries"][0]["partView"], b);
        assert_eq!(view["entries"][1]["partView"], a);
        assert!(view["entries"][1]["launchIdentity"].is_string());
        assert!(lib
            .choose_parts(&[
                edit("A", a.clone(), Value::Null),
                edit("B", Value::Null, Value::Null)
            ])
            .is_err());
        assert!(lib
            .choose_parts(&[edit(
                "A",
                a.clone(),
                json!({"family":"bad","preferred":false})
            )])
            .is_err());
        assert_eq!(
            lib.db
                .query_row("SELECT count(*) FROM desktop_part_view", [], |r| r
                    .get::<_, usize>(0))?,
            2
        );
        lib.choose_parts(&[edit("A", a, Value::Null), edit("B", b, Value::Null)])?;
        assert_eq!(
            lib.db
                .query_row("SELECT count(*) FROM desktop_part_view", [], |r| r
                    .get::<_, usize>(0))?,
            0
        );
        assert_eq!(
            lib.db.query_row(
                "SELECT rating=8 AND status='played'
            AND (SELECT installation FROM active_installation)='A'
            AND (SELECT installation FROM save_location)='B'
            AND (SELECT installation FROM launch)='B'
            AND (SELECT count(*) FROM installation)=2 FROM personal",
                [],
                |r| r.get::<_, bool>(0)
            )?,
            true
        );
        Ok(())
    }
}
