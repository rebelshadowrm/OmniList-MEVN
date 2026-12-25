//! An existing search result can be useful even if the game lacks config.name.
//! Verify multiple package signals and the game's engine against the original
//! per-profile listing. This module cannot select a thread or enroll a game.
use super::*;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use std::sync::OnceLock;
mod evidence;
#[cfg(test)]
mod new_tests;
pub(super) mod receipt;
pub(super) mod unity_project;

pub(in crate::desktop_scope) fn open(home: &Path) -> Option<Connection> {
    let path = home.join("f95-catalogue.sqlite3");
    if !path.is_file() || ordinary(&path).is_err() {
        return None;
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(std::time::Duration::ZERO).ok()?;
    Some(db)
}

// Numeric thread prefixes in the F95 game listing. A missing or contradictory
// prefix is insufficient evidence. Tags, release status and VN are not engines.
pub(super) fn engine_matches(listing: &Value, engine: &str) -> bool {
    let expected = match engine {
        "Ren'Py" => "7",
        "Godot" => "116",
        "Unity" => "3",
        _ => return false,
    };
    let Some(prefixes) = listing["prefixes"].as_array() else {
        return false;
    };
    let mut engines = prefixes
        .iter()
        .filter_map(Value::as_str)
        .filter(|value| matches!(*value, "7" | "3" | "116" | "2"));
    engines.next() == Some(expected) && engines.next().is_none()
}

fn listing_matches(db: &Connection, thread: &Value, engine: &str) -> Option<Value> {
    let title = thread["title"].as_str()?;
    let id = thread["id"].as_str()?;
    // The connector indexes base work names, so a numbered part may share
    // its bucket with the original. Compare full metadata on the selected ID.
    let (bucket, raw):(String,String)=db.query_row(
        "SELECT label,metadata FROM listing WHERE thread=? AND json_extract(metadata,'$.title')=?
            ORDER BY label LIMIT 1", params![id,title],|r| Ok((r.get(0)?,r.get(1)?))
    ).ok()?;
    let listing: Value = serde_json::from_str(&raw).ok()?;
    if listing["id"] != id
        || listing["title"] != title
        || listing["creator"] != thread["creator"]
        || !engine_matches(&listing, engine)
    {
        return None;
    }
    let full = metadata::identity_key(title);
    let mut q = db
        .prepare_cached(
            "SELECT thread,label,metadata FROM listing WHERE label IN (?,?) AND thread<>?",
        )
        .ok()?;
    let mut rows = q.query(params![bucket, full, id]).ok()?;
    while let Some(row) = rows.next().ok()? {
        let other: Value = serde_json::from_str(&row.get::<_, String>(2).ok()?).ok()?;
        if row.get::<_, String>(1).ok()? == full
            || name_key(other["title"].as_str()?) == name_key(title)
        {
            return None;
        }
    }
    Some(listing)
}

// Names must agree in full. Ignore only packaging suffixes, never a bare
// number, named part, edition, subtitle or unexplained remainder.
fn name_key(value: &str) -> String {
    metadata::identity_key(&value.replace('&', " and "))
}

fn same_name(local: &str, title: &str) -> bool {
    static RELEASE: OnceLock<Regex> = OnceLock::new();
    let release = RELEASE.get_or_init(|| {
        Regex::new(
            r"(?ix)
        (?:
            (?:[-_\s]+(?:v(?:ersion)?[.\s_-]*(?:[0-9]+(?:[._-][0-9]+)+|\.[0-9]+)
                  |[0-9]*(?:\.[0-9]+)+|0(?:_[0-9]+)+|0(?:-[0-9]+)+)
              | \([v]?[0-9]+(?:\.[0-9]+)+\)
              | [._\s-]+build[._\s-]+[0-9]{5,}
            )
            [a-z]?(?:[._\s-]*(?:public|patreon|beta|final|alpha|dv|full|f[0-9]{1,2}))?
            (?:[-_\s]+(?:pc|win(?:dows)?(?:64)?|x64|market))?
            (?:[-_\s]+compressed)?
          | [-_\s]+(?:pc|win(?:dows)?(?:64)?|x64)
        )$",
        )
        .unwrap()
    });
    let key = name_key(title);
    let local = local.trim();
    name_key(local) == key
        || release
            .find(local)
            .is_some_and(|m| name_key(&local[..m.start()]) == key)
}

fn project_matches(details: &Value, title: &str) -> bool {
    let name = metadata::identity_key(title);
    let build = details["fileIdentity"]["hints"].as_array().is_some_and(
        |hints| matches!(hints.as_slice(), [s] if s.as_str().is_some_and(|v| same_name(v, title))),
    );
    let project = details["namespace"]
        .as_str()
        .and_then(|s| s.rsplit_once('-'))
        .is_some_and(|(project, stamp)| {
            matches!(
                details["namespaceSource"].as_str(),
                Some("RPA options.rpy" | "loose Ren’Py script")
            ) && (4..=20).contains(&stamp.len())
                && stamp.bytes().all(|b| b.is_ascii_digit())
                && metadata::identity_key(project) == name
        });
    build || project
}

// The game and its launcher are two executables in one package. Use
// their shared name for identifying the work. Do not choose a launcher or
// infer any relationship between packages with unrelated executables.
pub(super) fn paired_launcher<'a>(row: &Value, details: &'a Value) -> Option<&'a Path> {
    let title = row["thread"]["title"].as_str()?;
    let name = name_key(title);
    let folder = Path::new(row["path"].as_str()?);
    let paths = details["launchers"].as_array()?;
    if details["engine"] != "Ren'Py"
        || paths.len() != 2
        || name.chars().count() < 10
        || !same_name(folder.file_name()?.to_str()?, title)
        || details["fingerprint"].as_str()?.is_empty()
    {
        return None;
    }
    let mut main = None;
    let mut wrapper = false;
    for file in paths {
        let path = Path::new(file.as_str()?);
        if path.parent() != Some(folder) || !path.extension()?.to_str()?.eq_ignore_ascii_case("exe")
        {
            return None;
        }
        let stem = path.file_stem()?.to_str()?;
        if name_key(stem) == name {
            main = Some(path);
        } else if stem
            .to_ascii_lowercase()
            .strip_suffix(" launcher")
            .is_some_and(|base| name_key(base) == name)
        {
            wrapper = true;
        }
    }
    main.filter(|_| wrapper)
}

pub(super) fn eligible(
    row: &Value,
    details: &Value,
    launcher: &Path,
    db: &Connection,
) -> Option<&'static str> {
    eligible_with_receipt(row, details, launcher, db).map(|(basis, _)| basis)
}

pub(super) fn eligible_with_receipt(
    row: &Value,
    details: &Value,
    launcher: &Path,
    db: &Connection,
) -> Option<(&'static str, Option<String>)> {
    let thread = &row["thread"];
    let id = thread["id"].as_str()?;
    let title = thread["title"].as_str()?.trim();
    let creator = thread["creator"].as_str()?.trim();
    let identity = &row["fileIdentity"];
    let engine = details["engine"].as_str()?;
    let folder = Path::new(row["path"].as_str()?);
    if !matches!(
        row["reason"].as_str(),
        Some("filename_match" | "file_title_match")
    ) || !row["failure"].is_null()
        || !f95_discovery::public_thread(id)
        || !row["recordedChoices"].as_array()?.is_empty()
        || row["queries"].as_array()?.is_empty()
        || row["queries"]
            .as_array()?
            .iter()
            .any(|q| q["limited"] != false)
        || !identity["conflictingTitles"].as_array()?.is_empty()
        || details["fileIdentity"] != *identity
        || row["engine"] != engine
        || !file_identity::meaningful(title)
        || !creator
            .split('/')
            .all(|s| file_identity::meaningful(s.trim()))
        || launcher.parent()? != folder
        || !((details["launchers"].as_array()?.len() == 1
            && Path::new(details["launchers"][0].as_str()?) == launcher)
            || paired_launcher(row, details) == Some(launcher))
    {
        return None;
    }
    let stem = launcher.file_stem()?.to_str()?;
    let stem = stem.strip_suffix("-32").unwrap_or(stem);
    let folder = folder.file_name()?.to_str()?;
    let mut selected = false;
    for other in row["candidates"].as_array()? {
        if other["id"] == id {
            if selected || other["title"] != title || other["creator"] != creator {
                return None;
            }
            selected = true;
        } else if same_name(other["title"].as_str()?, title)
            || link_evidence::title_matches(title, other["title"].as_str()?)
        {
            return None;
        }
    }
    if !selected {
        return None;
    }
    let listing = listing_matches(db, thread, engine)?;
    if let Some(receipt) = unity_project::verify(row, launcher, &listing, db) {
        return Some((unity_project::BASIS, Some(receipt)));
    }
    let basis = evidence::package(row, details, &listing, folder, stem, db)?;
    if details["launchers"].as_array()?.len() == 2 {
        Some((
            "Package, main executable, companion launcher and listing",
            None,
        ))
    } else {
        Some((basis, None))
    }
}

fn acronym(label: &str, title: &str) -> bool {
    let initials: String = title
        .split_whitespace()
        .filter_map(|w| w.chars().next())
        .collect();
    initials.chars().count() >= 2 && label.eq_ignore_ascii_case(&initials)
}

pub(super) fn provider_matches(hint: &Value, title: &Value, creator: &Value) -> bool {
    hint["title"]
        .as_str()
        .zip(title.as_str())
        .is_some_and(|(expected, actual)| {
            metadata::identity_key(expected) == metadata::identity_key(actual)
                && !library_review::different_edition(expected, actual)
                && link_evidence::compatible_credit(hint["creator"].as_str(), creator.as_str())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<(Connection, Value, Value, std::path::PathBuf)> {
        let db = Connection::open_in_memory()?;
        db.execute(
            "CREATE TABLE listing(thread TEXT,label TEXT,metadata TEXT)",
            [],
        )?;
        let listing = json!({"id":"88330","title":"Garden Lanterns","creator":"Harbor Works","prefixes":["13","7"]});
        db.execute(
            "INSERT INTO listing VALUES('88330','gardenlanterns',?)",
            [listing.to_string()],
        )?;
        let folder = Path::new("games").join("Garden_Lanterns-1.2.3-pc");
        let exe = folder.join("GardenLanterns.exe");
        let thread = json!({"id":"88330","title":"Garden Lanterns","creator":"Harbor Works"});
        let file = json!({"title":null,"creator":null,"hints":[],"conflictingTitles":[]});
        let details = json!({"fileIdentity":file,"engine":"Ren'Py","launchers":[exe]});
        let row = json!({"thread":thread,"candidates":[thread],"reason":"filename_match",
            "failure":null,"queries":[{"limited":false}],"fileIdentity":file,"recordedChoices":[],
            "path":folder,"engine":"Ren'Py"});
        Ok((db, row, details, exe))
    }

    #[test]
    fn release_spelling_does_not_erase_a_sequel_or_edition() {
        for label in [
            "Garden_Lanterns-v1.3a-win",
            "GardenLanterns (0.5)-pc",
            "Garden Lanterns 1.2.4",
            "Garden Lanterns_0_3",
            "Garden Lanterns-0-4-5-beta-pc",
            "GardenLanterns.Build.1234567",
            "Garden Lanterns-pc",
        ] {
            assert!(same_name(label, "Garden Lanterns"), "{label}");
        }
        for label in [
            "Garden Lanterns 2",
            "Garden Lanterns 2_1.4",
            "Garden Lanterns-2-1-4-pc",
            "Garden Lanterns 2-1.4",
            "GardenLanterns-2-pc",
            "Garden Lanterns - Season 2",
            "Garden Lanterns Remake v2.0",
            "Garden Lanterns Deluxe",
            "Garden Lanterns: A New Story",
            "Garden Lanterns v1.4-Part2",
            "Garden Lanterns Extra Edition",
        ] {
            assert!(!same_name(label, "Garden Lanterns"), "{label}");
        }
        assert!(same_name("RiverAndValley-0.15-pc", "River & Valley"));
        assert!(!same_name("Garden Lanterns", "Garden Lanterns 2"));
    }

    #[test]
    fn complete_unique_listing_requires_matching_package_and_engine() -> Result<()> {
        let (db, base, details, exe) = fixture()?;
        let accepted = |row: &Value, obs: &Value| eligible(row, obs, &exe, &db).is_some();
        assert!(accepted(&base, &details));
        for (field, value) in [
            ("reason", json!("competing_threads")),
            ("failure", json!("rate_limited")),
            ("recordedChoices", json!(["88331"])),
            ("queries", json!([])),
            ("queries", json!([{"limited":true}])),
            ("candidates", json!([])),
            (
                "candidates",
                json!([base["thread"],{"id":"88331","title":"Garden Lanterns","creator":"Other"}]),
            ),
            ("path", json!("Other Game")),
            ("engine", json!("Godot")),
        ] {
            let mut row = base.clone();
            row[field] = value;
            assert!(!accepted(&row, &details), "{field}");
        }
        for (key, value) in [
            ("title", json!("Garden Lanterns 2")),
            ("creator", json!("Other Studio")),
            ("conflictingTitles", json!(["Another Game"])),
        ] {
            let (mut row, mut obs) = (base.clone(), details.clone());
            row["fileIdentity"][key] = value;
            obs["fileIdentity"] = row["fileIdentity"].clone();
            assert!(!accepted(&row, &obs), "{key}");
        }
        let mut multi = details.clone();
        multi["launchers"] = json!([exe, exe.with_file_name("Other.exe")]);
        assert!(!accepted(&base, &multi));
        let other = exe.with_file_name("Game.exe");
        let mut obs = details.clone();
        obs["launchers"] = json!([other]);
        assert!(eligible(&base, &obs, &other, &db).is_none());
        db.execute(
            "INSERT INTO listing SELECT '99123',label,metadata FROM listing",
            [],
        )?;
        assert!(!accepted(&base, &details));
        db.execute("DELETE FROM listing WHERE thread='99123'", [])?;
        let initial: String = db.query_row("SELECT metadata FROM listing", [], |r| r.get(0))?;
        for change in [
            "{\"prefixes\":[\"3\"]}",
            "{\"prefixes\":[\"3\",\"7\"]}",
            "{\"prefixes\":[]}",
            "{\"creator\":\"Other\"}",
            "{\"id\":\"5555\"}",
        ] {
            db.execute(
                "UPDATE listing SET metadata=json_patch(?,?)",
                [initial.as_str(), change],
            )?;
            assert!(!accepted(&base, &details), "{change}");
        }
        db.execute("DELETE FROM listing", [])?;
        assert!(!accepted(&base, &details));
        Ok(())
    }

    #[test]
    fn title_search_does_not_override_an_exact_provider_disagreement() -> Result<()> {
        let (_, row, _, _) = fixture()?;
        let hint = &row["thread"];
        assert!(provider_matches(
            hint,
            &json!("Garden Lanterns"),
            &json!("Harbor Works")
        ));
        assert!(provider_matches(
            hint,
            &json!("Garden Lanterns"),
            &Value::Null
        ));
        assert!(!provider_matches(
            hint,
            &json!("Garden Lanterns 2"),
            &Value::Null
        ));
        assert!(!provider_matches(
            hint,
            &json!("Garden Lanterns"),
            &json!("Other")
        ));
        Ok(())
    }
}
