use super::*;
use regex::Regex;
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::ErrorKind,
    sync::OnceLock,
};

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Files {
    pub slots: usize,
    pub persistent: bool,
    pub opaque_slot: bool,
    config_files: usize,
    unverified_files: usize,
    pub incomplete: bool,
}

pub(super) fn renpy_slot(name: &str) -> bool {
    static SLOT: OnceLock<Regex> = OnceLock::new();
    SLOT.get_or_init(|| {
        Regex::new(r"(?i)^(?:[0-9]+|auto|quick|timeline_[a-z0-9_-]+)-[0-9]+(?:-LT[0-9]+)?\.save$")
            .unwrap()
    })
    .is_match(name)
}

pub(super) fn inspect(path: &Path, renpy: bool) -> Files {
    let mut result = Files::default();
    let Ok(path) = directory(path) else {
        result.incomplete = true;
        if fs::symlink_metadata(path).is_err_and(|e| e.kind() == ErrorKind::NotFound) {
            let parent = path.ancestors().skip(1).find(|p| {
                !p.as_os_str().is_empty()
                    && !fs::symlink_metadata(p).is_err_and(|e| e.kind() == ErrorKind::NotFound)
            });
            result.incomplete = parent.is_none_or(|p| directory(p).is_err());
        }
        return result;
    };
    let Ok(children) = fs::read_dir(path) else {
        result.incomplete = true;
        return result;
    };
    for (i, entry) in children.enumerate() {
        if i == 512 {
            result.incomplete = true;
            break;
        }
        let Ok(entry) = entry else {
            result.incomplete = true;
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            result.incomplete = true;
            continue;
        };
        if meta.is_dir() && ordinary(&entry.path()).is_ok() {
            continue;
        }
        if ordinary(&entry.path()).is_err() {
            result.incomplete = true;
            continue;
        }
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if renpy && renpy_slot(&name) {
            result.slots += 1;
        } else if renpy && name.eq_ignore_ascii_case("persistent") {
            result.persistent = true;
        } else if renpy
            && entry
                .path()
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("save"))
        {
            result.opaque_slot = true;
            result.unverified_files += 1;
        } else if entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "cfg" | "ini" | "log"))
        {
            result.config_files += 1;
        } else {
            result.unverified_files += 1;
        }
    }
    result
}

impl Library {
    // A completed scan already checked the files, including size and slot
    // names. Count evidence once per game, even with mirrored Ren'Py saves.
    // A folder claimed by different games cannot identify which was played.
    pub(crate) fn scanned_slots(&self) -> Result<BTreeSet<String>> {
        let mut paths = BTreeMap::<String, (BTreeSet<String>, bool)>::new();
        let mut q = self.db.prepare(
            "SELECT i.media_id,json_extract(l.value,'$.path'),
                    i.available=1 AND json_extract(o.details,'$.engine')='Ren''Py'
                    AND json_extract(l.value,'$.state')='observed'
                    AND coalesce(json_extract(l.value,'$.slots'),0)>0
                    AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
                    AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             FROM installation i JOIN observation o ON o.installation=i.id,
                  json_each(o.details,'$.locations') l
             UNION ALL SELECT i.media_id,s.path,0 FROM save_location s JOIN installation i ON s.installation=i.id
             UNION ALL SELECT i.media_id,s.path,0 FROM manual_save s JOIN installation i ON s.installation=i.id
             UNION ALL SELECT i.media_id,json_extract(o.details,'$.expectedSave'),0
                       FROM installation i JOIN observation o ON o.installation=i.id
             UNION ALL SELECT media,path,0 FROM historical_save"
        )?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let Some(path) = row.get::<_, Option<String>>(1)? else {
                continue;
            };
            let (owners, slots) = paths.entry(reconcile::path_key(&path)).or_default();
            owners.insert(row.get::<_, Option<String>>(0)?.unwrap_or_default());
            *slots |= row.get::<_, Option<bool>>(2)?.unwrap_or(false);
        }
        Ok(paths
            .into_values()
            .filter_map(|(owners, slots)| {
                if !slots || owners.len() != 1 {
                    return None;
                }
                owners.into_iter().next().filter(|owner| !owner.is_empty())
            })
            .collect())
    }

    pub(super) fn play_preview(&self, offset: u32, suggest: bool) -> Result<Value> {
        let scope = catalog::review_scope(&self.home);
        let (origin, account) = scope
            .as_ref()
            .map_or(("", ""), |(o, a)| (o.as_str(), a.as_str()));
        let complete: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM companion_coverage WHERE origin=?1 AND account=?2 AND complete=1
            AND coalesce((SELECT complete FROM companion_claim_coverage WHERE origin=?1 AND account=?2),1))", params![origin, account], |r| r.get(0))?;
        let mut owners = BTreeMap::<String, Option<String>>::new();
        let mut ownership = self.db.prepare("SELECT s.path,i.media_id FROM save_location s JOIN installation i ON i.id=s.installation
            UNION ALL SELECT s.path,i.media_id FROM manual_save s JOIN installation i ON i.id=s.installation
            UNION ALL SELECT path,media FROM historical_save WHERE media IS NOT NULL
            UNION ALL SELECT json_extract(o.details,'$.expectedSave'),i.media_id FROM observation o JOIN installation i ON i.id=o.installation WHERE json_extract(o.details,'$.expectedSave') IS NOT NULL")?;
        let mut seen = ownership.query([])?;
        while let Some(row) = seen.next()? {
            let key = reconcile::path_key(&row.get::<_, String>(0)?);
            let owner = Some(row.get::<_, String>(1)?);
            owners
                .entry(key)
                .and_modify(|prior| {
                    if *prior != owner {
                        *prior = None;
                    }
                })
                .or_insert(owner);
        }
        let mut query = self.db.prepare("WITH links(media,entity) AS (
            SELECT media,entity FROM desktop_account_media
            UNION SELECT media,entity FROM catalog_cache WHERE origin=?1
            UNION SELECT media,entity FROM localgen_catalog_link WHERE origin=?1
            UNION SELECT media,entity FROM companion_link WHERE origin=?1
            ) SELECT m.id,m.title,r.state,p.status,
            EXISTS(SELECT 1 FROM links l JOIN desktop_account_media a ON a.entity=l.entity WHERE l.media=m.id),
            EXISTS(SELECT 1 FROM installation WHERE media_id=m.id),
            EXISTS(SELECT 1 FROM browser_inbox WHERE media=m.id AND decision='linked') AND EXISTS(SELECT 1 FROM catalog_cache WHERE media=m.id AND origin=?1),
            (SELECT CASE WHEN count(DISTINCT l.entity)=1 THEN max(json_extract(c.value,'$.status')) ELSE NULL END
              FROM companion_change c JOIN links l ON l.entity=json_extract(c.value,'$.media.id')
              WHERE l.media=m.id AND c.origin=?1 AND c.account=?2 AND c.kind='tracking' AND c.value!='null')
            FROM media m LEFT JOIN progress_record r ON r.media=m.id LEFT JOIN personal p ON p.media_id=m.id
            WHERE EXISTS(SELECT 1 FROM installation WHERE media_id=m.id) OR EXISTS(SELECT 1 FROM historical_save WHERE media=m.id)
                OR EXISTS(SELECT 1 FROM browser_inbox WHERE media=m.id AND decision='linked')
            ORDER BY m.title COLLATE NOCASE,m.id LIMIT 51 OFFSET ?3")?;
        let mut input = query.query(params![origin, account, offset])?;
        let mut output = Vec::new();
        let mut directory_budget = 128;
        while let Some(row) = input.next()? {
            if output.len() == 50 {
                return Ok(json!({"rows":output,"next":offset.saturating_add(50)}));
            }
            let media: String = row.get(0)?;
            let title: String = row.get(1)?;
            let local: Option<String> = row.get::<_, Option<String>>(2)?.or(row.get(3)?);
            let tracked: bool = row.get(4)?;
            let has_installation: bool = row.get(5)?;
            let discovery: bool = row.get(6)?;
            let remote: Option<String> = row.get(7)?;
            let mut paths = BTreeMap::<String, (String, bool)>::new();
            let mut installed = false;
            let mut unresolved = false;
            let mut installs = self.db.prepare("SELECT i.id,i.available,coalesce(json_extract(o.details,'$.engine'),'Ren''Py'),
              coalesce(json_extract(o.details,'$.coverage'),''),coalesce(json_extract(o.details,'$.playCandidate'),json_extract(o.details,'$.expectedSave'))
              FROM installation i LEFT JOIN observation o ON o.installation=i.id WHERE i.media_id=?
                AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id) LIMIT 65")?;
            let mut copies = installs.query([&media])?;
            let mut count = 0;
            while let Some(copy) = copies.next()? {
                if count == 64 {
                    unresolved = true;
                    break;
                }
                count += 1;
                let available: bool = copy.get(1)?;
                installed |= available;
                if !available {
                    unresolved = true;
                    continue;
                }
                let engine: String = copy.get(2)?;
                let coverage: String = copy.get(3)?;
                let inst: String = copy.get(0)?;
                let mut observed = self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1 LIMIT 65",[&inst])?;
                if let Some(expected) = copy.get::<_, Option<String>>(4)? {
                    observed.push(expected);
                }
                unresolved |= observed.is_empty()
                    || !coverage.starts_with("Known static locations")
                    || observed.len() > 64;
                for path in observed.into_iter().take(64) {
                    paths
                        .entry(reconcile::path_key(&path))
                        .and_modify(|old| old.1 |= engine == "Ren'Py")
                        .or_insert((path, engine == "Ren'Py"));
                }
            }
            let history = self.strings(
                "SELECT path FROM historical_save WHERE media=? LIMIT 65",
                [&media],
            )?;
            let history_found = !history.is_empty();
            unresolved |= history.len() > 64 || paths.len() > 64;
            for path in history.into_iter().take(64) {
                paths
                    .entry(reconcile::path_key(&path))
                    .or_insert((path, true));
            }
            let mut files = Files::default();
            let mut owned_slots = 0;
            let mut shared = false;
            for (i, (key, (p, renpy))) in paths.into_iter().enumerate() {
                if i >= 12 || directory_budget == 0 {
                    unresolved = true;
                    break;
                }
                directory_budget -= 1;
                let found = inspect(Path::new(&p), renpy);
                if found.slots > 0 {
                    if owners.get(&key).is_some_and(Option::is_none) {
                        shared = true;
                        unresolved = true;
                    } else {
                        owned_slots += found.slots;
                    }
                }
                files.slots += found.slots;
                files.persistent |= found.persistent;
                files.unverified_files += found.unverified_files;
                files.config_files += found.config_files;
                files.incomplete |= found.incomplete;
            }
            let incomplete = unresolved || files.incomplete;
            let evidence = if files.slots > 0 {
                "slots"
            } else if files.persistent {
                "persistent_only"
            } else if files.unverified_files > 0 {
                "unverified_files"
            } else if files.config_files > 0 {
                "config_only"
            } else if incomplete || !installed {
                "unknown"
            } else {
                "none_found"
            };
            let can_suggest = suggest && local.is_none() && remote.is_none() && !tracked;
            let proposal = if can_suggest && owned_slots > 0 {
                Some("playing")
            } else if can_suggest && complete && discovery && !has_installation && !history_found {
                Some("planning")
            } else {
                None
            };
            output.push(json!({"media":media,"title":title,"installed":installed,"saveEvidence":evidence,
                "slots":files.slots,"incomplete":incomplete,"sharedLocation":shared,"suggestedStatus":proposal,"existingStatus":remote.or(local),"accountTracked":tracked}));
        }
        Ok(json!({"rows":output,"next":null}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, bytes: &[u8]) -> Result<()> {
        fs::create_dir_all(path.parent().unwrap())?;
        Ok(fs::write(path, bytes)?)
    }

    #[test]
    fn scanner_preview_uses_slot_names_and_keeps_statuses_and_unverified_files_separate(
    ) -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("games");
        let appdata = temp.path().join("AppData");
        let external = appdata.join("Roaming/RenPy");
        let mut library = Library::open_with_external(&temp.path().join("app"), Some(external))?;
        for (title, config, file) in [
            ("Slotted", "None", Some("1-1-LT1.save")),
            ("Persistent", "None", Some("persistent")),
            ("Absent", "None", None),
            ("Custom", "runtime_value", None),
            ("Explicit", "None", Some("auto-2-LT1.save")),
        ] {
            let game = root.join(title);
            write(&game.join("renpy/bootstrap.py"), b"unused fixture")?;
            write(
                &game.join("game/options.rpy"),
                format!(
                    "define config.name = \"{title}\"\ndefine config.save_directory = {config}\n"
                )
                .as_bytes(),
            )?;
            if let Some(name) = file {
                write(
                    &game.join("game/saves").join(name),
                    b"opaque non-archive fixture",
                )?;
            }
        }
        if cfg!(windows) {
            let unity = root.join("Renamed Unity Directory");
            write(&unity.join("UnityGame.exe"), b"MZ fake")?;
            write(&unity.join("UnityPlayer.dll"), b"fixture")?;
            write(&unity.join("UnityGame_Data/globalgamemanagers"), b"fixture")?;
            write(
                &unity.join("UnityGame_Data/app.info"),
                b"Fixture Studio\nUnity Example\n",
            )?;
            write(
                &appdata.join("LocalLow/Fixture Studio/Unity Example/settings.ini"),
                b"configuration",
            )?;
            let godot = root.join("Renamed Godot Directory");
            write(&godot.join("GodotGame.exe"), b"MZ fake")?;
            write(
                &godot.join("GodotGame.pck"),
                b"GDPC\x02\0\0\0\x04\0\0\0\0\0\0\0",
            )?;
            write(
                &godot.join("project.godot"),
                b"[application]\nconfig/name=\"Godot Example\"\n",
            )?;
            write(
                &appdata.join("Roaming/Godot/app_userdata/Godot Example/game-state.dat"),
                b"unknown format",
            )?;
        }
        library.execute(Request::Register { path: root.clone() })?;
        assert_eq!(
            library.execute(Request::Scan)?["detected"],
            if cfg!(windows) { 7 } else { 5 }
        );
        library.db.execute("INSERT INTO personal(media_id,status) SELECT id,'dropped' FROM media WHERE title='Explicit'",[])?;
        let slotted: String =
            library
                .db
                .query_row("SELECT id FROM media WHERE title='Slotted'", [], |r| {
                    r.get(0)
                })?;
        let explicit: String =
            library
                .db
                .query_row("SELECT id FROM media WHERE title='Explicit'", [], |r| {
                    r.get(0)
                })?;
        assert_eq!(
            library.scanned_slots()?,
            BTreeSet::from([slotted, explicit.clone()])
        );
        let preview = library.execute(Request::PlayPreview {
            offset: 0,
            suggest: true,
        })?;
        let find = |title| {
            preview["rows"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["title"] == title)
                .unwrap()
        };
        assert_eq!(find("Slotted")["suggestedStatus"], "playing");
        assert_eq!(find("Persistent")["saveEvidence"], "persistent_only");
        assert!(find("Persistent")["suggestedStatus"].is_null());
        assert_eq!(find("Absent")["saveEvidence"], "none_found");
        assert_eq!(find("Custom")["saveEvidence"], "unknown");
        assert_eq!(find("Explicit")["existingStatus"], "dropped");
        assert!(find("Explicit")["suggestedStatus"].is_null());
        if cfg!(windows) {
            assert_eq!(find("Unity Example")["saveEvidence"], "config_only");
            assert_eq!(find("Godot Example")["saveEvidence"], "unverified_files");
            assert!(find("Godot Example")["suggestedStatus"].is_null());
        }
        library.db.execute("INSERT INTO manual_save SELECT i.id,s.path FROM installation i,save_location s JOIN installation owner ON owner.id=s.installation WHERE i.title='Absent' AND owner.title='Slotted'",[])?;
        assert_eq!(library.scanned_slots()?, BTreeSet::from([explicit]));
        let shared = library.play_preview(0, true)?;
        for row in shared["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| matches!(r["title"].as_str(), Some("Slotted" | "Absent")))
        {
            assert!(row["suggestedStatus"].is_null() && row["incomplete"] == true);
        }
        assert_eq!(
            library
                .db
                .query_row("SELECT count(*) FROM personal", [], |r| r
                    .get::<_, usize>(0))?,
            1
        );
        Ok(())
    }
}
