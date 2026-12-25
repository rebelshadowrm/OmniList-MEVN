use super::*;

#[test]
fn reviewed_thread_is_copy_scoped_reversible_and_cannot_replace_a_binding() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Library");
    let data = tmp.path().join("data");
    game(&root.join("One"), "1.0")?;
    let mut db = Library::open_with_external(&data, None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let row = db.f95_discovery()?["rows"][0].clone();
    let id = row["installation"].as_str().unwrap();
    let evidence = row["evidence"].as_str().unwrap();
    let media = row["media"].as_str().unwrap();
    let automatic = serde_json::from_value(json!({"thread":null,"reason":"no_title_candidate",
        "queries":[{"field":"first_words","term":"Winter Harbor","pages":1,"limited":false,"results":1}],
        "candidates":[{"id":"314","title":"Winter Harbor","creator":"Studio"}],"failure":null}))?;
    assert!(db.f95_record(id, evidence, &automatic)?);
    assert_eq!(db.library()?["entries"][0]["f95Reason"], "no_title_candidate");
    let op = |reference: &str, mode: &str| {
        json!({"op":"f95_review_thread","installation":id,
        "evidence":evidence,"reference":reference,"mode":mode})
    };
    assert!(run(&mut db, op("https://example.test/threads/314/", "preview")).is_err());
    assert!(run(&mut db, op("https://vndb.org/v314", "confirm")).is_err());
    let preview = run(
        &mut db,
        op(
            "https://f95zone.to/threads/old-slug.314/page-2?unused=1",
            "preview",
        ),
    )?;
    assert_eq!(preview["thread"]["creator"], "Studio");
    assert!(db.f95_media_thread(media)?.is_none());
    assert!(db.f95_review_thread(id, "stale", "314", "confirm").is_err());
    run(&mut db, op("314", "confirm"))?;
    assert!(!db.f95_record(id, evidence, &automatic)?);
    assert!(run(&mut db, op("315", "confirm")).is_err());
    drop(db);
    let mut db = Library::open_with_external(&data, None)?;
    db.scan()?;
    assert_eq!(db.f95_media_thread(media)?.as_deref(), Some("314"));
    assert_eq!(db.library()?["entries"][0]["f95Work"]["id"], "314");
    assert_eq!(db.library()?["entries"][0]["f95Reason"], "confirmed_thread");
    assert_eq!(db.f95_cover_queue()?[0].thread, "314");
    // Automatic cover repair uses only the observed, still-current thread.
    let catalog = Connection::open(data.join("f95-catalogue.sqlite3"))?;
    catalog.execute_batch("CREATE TABLE listing(thread TEXT, metadata TEXT, seen INTEGER);")?;
    for (thread,url,age) in [
        ("314","https://other.invalid/cover.webp",0),
        ("314","https://preview.f95zone.to/old.webp",604801),
        ("998","https://preview.f95zone.to/other.webp",0),
    ] {
        catalog.execute("INSERT INTO listing VALUES(?,?,unixepoch()-?)",params![thread,json!({"cover":url}).to_string(),age])?;
    }
    assert!(db.cached_f95_covers(false)?.is_empty());
    let url = "https://preview.f95zone.to/current.webp";
    catalog.execute("INSERT INTO listing VALUES('314',?,unixepoch())", [json!({"cover":url}).to_string()])?;
    assert_eq!(db.cached_f95_covers(false)?, vec![("314".into(),url.into())]);
    db.save_f95_artwork("314",Some("test image"))?;
    assert_eq!(db.f95_artwork(media)?.as_deref(),Some("test image"));
    assert!(db.cached_f95_covers(false)?.is_empty());
    db.save_f95_artwork("314",None)?;
    assert_eq!(db.f95_artwork(media)?.as_deref(),Some("test image"));
    assert_eq!(db.f95_discovery()?["rows"][0]["reason"], "confirmed_thread");
    assert!(db.f95_queue(true)?.is_empty());
    run(&mut db, op("314", "undo"))?;
    assert_eq!(
        db.f95_discovery()?["rows"][0]["candidates"][0]["creator"],
        "Studio"
    );
    assert!(db.f95_media_thread(media)?.is_none());
    db.db.execute(
        "INSERT INTO provider_ref VALUES('GAME','F95','42',?)",
        [media],
    )?;
    assert!(run(&mut db, op("314", "confirm")).is_err());
    assert_eq!(db.f95_media_thread(media)?.as_deref(), Some("42"));
    Ok(())
}

#[test]
fn release_reminders_are_local_expire_and_reject_stale_requests() -> Result<()> {
    let tmp = tempdir()?;
    let mut db = Library::open_with_external(tmp.path(), None)?;
    db.db.execute_batch(
        "INSERT INTO media VALUES('one','One');
        INSERT INTO progress_record VALUES('one','caught_up','0.9',1,CURRENT_TIMESTAMP);
        INSERT INTO published_release VALUES('one','F95','42','0.10',0);",
    )?;
    let op =
        |mode: &str| json!({"op":"release_reminder","media":"one","version":"0.10","mode":mode});
    run(&mut db, op("skip"))?;
    drop(db);
    let mut db = Library::open_with_external(tmp.path(), None)?;
    let game = db.library()?["media"][0].clone();
    assert_eq!(game["playedVersion"], "0.9");
    assert_eq!(game["releaseState"], "newer");
    assert_eq!(
        game["releaseReminder"],
        json!({"version":"0.10","resumeAt":null})
    );
    run(&mut db, op("restore"))?;
    assert!(db.library()?["media"][0]["releaseReminder"].is_null());
    run(&mut db, op("week"))?;
    assert!(db.library()?["media"][0]["releaseReminder"]["resumeAt"].is_number());
    db.db
        .execute("UPDATE release_reminder SET resume_at=unixepoch()-1", [])?;
    assert!(db.library()?["media"][0]["releaseReminder"].is_null());
    db.db.execute("UPDATE published_release SET stale=1", [])?;
    assert!(run(&mut db, op("skip")).is_err());
    db.db
        .execute("UPDATE published_release SET version='0.11',stale=0", [])?;
    assert!(run(&mut db, op("tomorrow")).is_err());
    Ok(())
}

#[cfg(windows)]
#[test]
fn mixed_root_detects_renamed_godot_packages_and_rpg_maker() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Other");
    let godot = root.join("Distribution folder - 1.4");
    fs::create_dir_all(&godot)?;
    fs::write(godot.join("Voyage.exe"), b"MZ")?;
    let mut pck = b"GDPC".to_vec();
    for field in [2u32, 4, 3, 0] {
        pck.extend(field.to_le_bytes());
    }
    fs::write(godot.join("Voyage.pck"), pck)?;

    let rpg = root.join("Moon Valley distribution");
    fs::create_dir_all(rpg.join("www/js"))?;
    fs::create_dir_all(rpg.join("www/data"))?;
    fs::write(rpg.join("www/index.html"), "<!doctype html>")?;
    fs::write(
        rpg.join("www/js/rpg_core.js"),
        "Utils.RPGMAKER_NAME = 'MV';",
    )?;
    fs::write(
        rpg.join("www/data/System.json"),
        r#"{"gameTitle":"Moon Valley","versionId":12}"#,
    )?;
    let mut exe = [0; 70];
    exe[..2].copy_from_slice(b"MZ");
    exe[60..64].copy_from_slice(&64u32.to_le_bytes());
    exe[64..70].copy_from_slice(b"PE\0\0\x64\x86");
    fs::write(rpg.join("Game.exe"), exe)?;
    fs::write(root.join("Unrelated.exe"), exe)?;

    let mut db = Library::open_with_external(&tmp.path().join("data"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 2);
    let library = db.library()?;
    let media = library["media"].as_array().unwrap();
    assert!(media.iter().any(|m| m["title"] == "Voyage" && m["engine"] == "Godot"));
    let rpg = media.iter().find(|m| m["title"] == "Moon Valley").unwrap();
    assert_eq!(rpg["engine"], "RPG Maker");
    assert!(rpg["version"].is_null());
    Ok(())
}

#[test]
fn file_identity_review_keeps_version_copies_and_reports_conflicting_declarations() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Library");
    let v1 = root.join("Misleading folder").join("v1");
    let v2 = root.join("Misleading folder").join("v2");
    let conflict = root.join("Conflicting game");
    for (path, version) in [(&v1, "1.0"), (&v2, "2.0"), (&conflict, "1.0")] {
        game(path, version)?;
        fs::write(path.join("game/options.rpy"), format!(
            "define config.name = 'Book One'\ndefine config.window_title = 'Harbor Lights'\ndefine config.version = '{version}'\n"))?;
    }
    fs::write(conflict.join("game/options.rpy"), "define config.name = 'Harbor Lights'\ndefine config.version = '1.0'\n")?;
    fs::write(conflict.join("game/patch.rpy"), "define config.name = 'Winter Coast'\n")?;
    fs::write(v2.join("game/gui.rpy"), "define gui.about = _p(\"\"\"\nA game by Field Studio.\n\"\"\")\n")?;

    let mut db = Library::open_with_external(&tmp.path().join("data"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let library = db.library()?;
    let entries = library["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    let row = |path: &Path| -> &Value {
        let canonical = path.canonicalize().unwrap();
        entries.iter().find(|entry| entry["path"].as_str() == canonical.to_str()).unwrap()
    };
    let first = row(&v1);
    let second = row(&v2);
    let uncertain = row(&conflict);
    assert_eq!(first["details"]["fileIdentity"]["title"], "Harbor Lights");
    assert_eq!(second["details"]["fileIdentity"]["title"], "Harbor Lights");
    assert_eq!(second["details"]["fileIdentity"]["creator"], "Field Studio");
    assert_ne!(first["id"], second["id"]);
    assert_eq!(uncertain["details"]["fileIdentity"]["conflictingTitles"], json!(["Harbor Lights", "Winter Coast"]));

    let queue = db.f95_queue(false)?;
    assert_eq!(queue.len(), 3);
    for copy in &queue {
        let match_thread = uncertain["id"] != copy.installation;
        let decision = serde_json::from_value(json!({"candidates":[], "queries":[], "failure":null,
            "thread":match_thread.then(|| json!({"id":"101","title":"Harbor Lights","creator":"Field Studio"})),
            "reason":if match_thread { "file_title_match" } else { "conflicting_file_titles" }}))?;
        assert!(db.f95_record(&copy.installation, &copy.evidence, &decision)?);
    }
    let read = db.f95_discovery()?;
    let copies = read["rows"].as_array().unwrap();
    assert_eq!(copies.iter().filter(|copy| copy["thread"]["id"] == "101").count(), 2);
    assert!(copies.iter().any(|copy| copy["reason"] == "conflicting_file_titles"));
    assert_eq!(db.db.query_row("SELECT count(*) FROM provider_ref", [], |r| r.get::<_, i64>(0))?, 0);
    assert!(db.f95_queue(false)?.is_empty());
    assert_eq!(db.f95_queue(true)?.len(), 1);
    let linked = db.library()?;
    for row in linked["entries"].as_array().unwrap() {
        if row["id"] == first["id"] || row["id"] == second["id"] {
            assert_eq!(row["f95Work"]["id"], "101");
        }
    }

    fs::write(v2.join("game/options.rpy"), "define config.name = 'Book One'\ndefine config.window_title = 'Harbor Lights'\ndefine config.version = '2.1'\n")?;
    db.scan()?;
    let changed = db.f95_discovery()?;
    assert!(changed["rows"].as_array().unwrap().iter().any(|copy| copy["path"] == second["path"]
        && copy["version"] == "2.1" && copy["thread"]["id"] == "101"));
    Ok(())
}

#[test]
fn fallback_decoration_is_display_only_and_keeps_existing_identity() -> Result<()> {
    let tmp = tempdir()?;
    let home = tmp.path().join("data");
    let path = tmp.path().join("_Story");
    game(&path, "1")?;
    fs::remove_file(path.join("game/options.rpy"))?;
    fs::write(path.join("game/archive.rpa"), b"opaque archive fixture")?;
    for item in fs::read_dir(&path)?.filter_map(Result::ok) {
        if item.path().file_stem().is_some_and(|stem| stem == "Garden") {
            let mut renamed = path.join("_Story");
            renamed.set_extension(item.path().extension().unwrap());
            fs::rename(item.path(), renamed)?;
        }
    }
    let mut db = Library::open_with_external(&home, None)?;
    run(&mut db, json!({"op":"register","path":path}))?;
    db.scan()?;
    let first = db.library()?["entries"][0].clone();
    assert_eq!(first["title"], "Story");
    let id = first["id"].as_str().unwrap();
    db.db
        .execute("UPDATE installation SET title='_Story' WHERE id=?", [id])?;
    db.db.execute(
        "UPDATE media SET title='_Story' WHERE id=(SELECT media_id FROM installation WHERE id=?)",
        [id],
    )?;
    db.scan()?;
    let migrated = db.library()?["entries"][0].clone();
    assert_eq!(migrated["id"], first["id"]);
    assert_eq!(migrated["media"], first["media"]);
    assert_eq!(migrated["path"], first["path"]);
    assert_eq!(migrated["launcher"], first["launcher"]);
    assert_eq!(migrated["title"], "Story");

    fs::write(
        path.join("game/options.rpy"),
        "define config.name = '_Story'\n",
    )?;
    let declared = renpy::detect_with_env(&path, None, None)?.unwrap();
    assert_eq!(declared.title, "_Story");
    Ok(())
}
use crate::metadata::{compare, package};
use std::{io::Write, time::Instant};

#[cfg(windows)]
#[test]
fn renpy_recovers_a_single_bundled_x86_launcher_without_changing_metadata() -> Result<()> {
    let temp = tempdir()?;
    let path = temp.path().join("NightGarden");
    game(&path, "1.2")?;
    let primary = path.join("Garden.exe");
    let legacy = path.join("Garden-32.exe");
    fs::remove_file(&primary)?;

    fn pe(machine: u16) -> [u8; 70] {
        let mut bytes = [0; 70];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
        bytes[64..68].copy_from_slice(b"PE\0\0");
        bytes[68..70].copy_from_slice(&machine.to_le_bytes());
        bytes
    }

    fs::write(&legacy, pe(0x014c))?;
    let without_stub = renpy::detect_with_env(&path, None, None)?.unwrap();
    assert!(without_stub.launcher.is_none());
    fs::write(
        path.join("Garden.py"),
        "import renpy.bootstrap\nrenpy.bootstrap.bootstrap()\n",
    )?;
    let runtime = path.join("lib/windows-i686");
    fs::create_dir_all(&runtime)?;
    fs::write(runtime.join("python.exe"), pe(0x8664))?;
    assert!(renpy::detect_with_env(&path, None, None)?
        .unwrap()
        .launcher
        .is_none());
    fs::write(runtime.join("python.exe"), pe(0x014c))?;
    let recovered = renpy::detect_with_env(&path, None, None)?.unwrap();
    assert_eq!(recovered.launcher.as_ref(), Some(&legacy));
    assert_eq!(recovered.launchers, [legacy]);
    assert_eq!(recovered.title, without_stub.title);
    assert_eq!(recovered.title_source, without_stub.title_source);
    assert_eq!(recovered.version, without_stub.version);

    fs::write(&primary, pe(0x8664))?;
    assert_eq!(
        renpy::detect_with_env(&path, None, None)?.unwrap().launcher,
        Some(primary)
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn detects_unreal_shipping_layout_only_with_a_matching_pak() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    let pe = || {
        let mut bytes = [0u8; 70];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
        bytes[64..].copy_from_slice(b"PE\0\0\x64\x86");
        bytes
    };
    for (folder, valid_index, shipping) in [
        ("complete", true, true),
        ("bad index", false, true),
        ("no shipping", true, false),
    ] {
        let package = root.join(folder);
        fs::create_dir_all(package.join("Engine"))?;
        fs::create_dir_all(package.join("NightGarden/Binaries/Win64"))?;
        fs::create_dir_all(package.join("NightGarden/Content/Paks"))?;
        fs::write(package.join("NightGarden.exe"), pe())?;
        if shipping {
            fs::write(
                package.join("NightGarden/Binaries/Win64/NightGarden-Win64-Shipping.exe"),
                pe(),
            )?;
        }
        let mut pak = [0u8; 253];
        let at = pak.len() - 204;
        pak[at..at + 4].copy_from_slice(&0x5a6f12e1u32.to_le_bytes());
        pak[at + 4..at + 8].copy_from_slice(&11u32.to_le_bytes());
        pak[at + 8..at + 16].copy_from_slice(&8u64.to_le_bytes());
        pak[at + 16..at + 24]
            .copy_from_slice(&(if valid_index { 8u64 } else { u64::MAX }).to_le_bytes());
        fs::write(package.join("NightGarden/Content/Paks/Game.pak"), pak)?;
    }
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 1);
    let view = db.library()?;
    let row = &view["entries"][0];
    assert_eq!(row["details"]["engine"], "Unreal");
    assert_eq!(row["title"], "NightGarden");
    assert!(row["version"].is_null());
    assert_eq!(row["details"]["locations"], json!([]));
    assert!(row["launcher"]
        .as_str()
        .is_some_and(|path| Path::new(path).ends_with("complete/NightGarden.exe")));
    Ok(())
}

#[cfg(windows)]
#[test]
fn detects_embedded_unity_runtime_with_a_valid_serialized_manager() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    for (folder, valid) in [("complete", true), ("invalid serialized length", false)] {
        let package = root.join(folder);
        let data = package.join("NightGarden_Data");
        fs::create_dir_all(data.join("Managed"))?;
        fs::create_dir_all(data.join("Mono"))?;
        let mut pe = [0u8; 70];
        pe[..2].copy_from_slice(b"MZ");
        pe[60..64].copy_from_slice(&64u32.to_le_bytes());
        pe[64..].copy_from_slice(b"PE\0\0\x64\x86");
        fs::write(package.join("NightGarden.exe"), pe)?;
        fs::write(package.join("Launcher.exe"), pe)?;
        fs::write(data.join("Managed/UnityEngine.dll"), b"MZ")?;
        fs::write(data.join("Mono/mono.dll"), b"MZ")?;
        fs::write(data.join("app.info"), "Garden Studio\nNight Garden\n")?;
        let mut manager = [0u8; 128];
        for (offset, value) in [
            (0, 16u32),
            (4, if valid { 128 } else { 127 }),
            (8, 17),
            (12, 64),
        ] {
            manager[offset..offset + 4].copy_from_slice(&value.to_be_bytes());
        }
        manager[20..27].copy_from_slice(b"5.6.4p2");
        fs::write(data.join("globalgamemanagers"), manager)?;
    }
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 1);
    let view = db.library()?;
    let row = &view["entries"][0];
    assert_eq!(row["title"], "Night Garden");
    assert_eq!(row["details"]["engine"], "Unity");
    assert!(row["version"].is_null());
    assert_eq!(
        row["details"]["versionEvidence"],
        json!([{"source":"Unity serialized assets","version":"5.6.4p2","confidence":"engine"}])
    );
    assert!(row["launcher"]
        .as_str()
        .is_some_and(|path| Path::new(path).ends_with("complete/NightGarden.exe")));
    Ok(())
}

#[cfg(windows)]
#[test]
fn unity_display_title_and_save_path_have_separate_requirements() -> Result<()> {
    let tmp = tempdir()?;
    let package = tmp.path().join("game");
    let data = package.join("Night Garden Redux_Data");
    let external = tmp.path().join("Roaming/RenPy");
    fs::create_dir_all(&data)?;
    fs::write(package.join("Night Garden Redux.exe"), b"MZ")?;
    fs::write(package.join("UnityPlayer.dll"), b"MZ")?;
    fs::write(data.join("globalgamemanagers"), b"fixture")?;

    for (company, product, title, source, save_path) in [
        (
            "Garden Studio",
            "Night Garden: Redux",
            "Night Garden: Redux",
            "Unity app.info",
            None,
        ),
        (
            "../Garden Studio",
            "Night Garden",
            "Night Garden",
            "Unity app.info",
            None,
        ),
        (
            "Garden Studio",
            "Night\0Garden",
            "Night Garden Redux",
            "launcher stem",
            None,
        ),
        (
            "Garden Studio",
            "Night Garden",
            "Night Garden",
            "Unity app.info",
            Some("LocalLow/Garden Studio/Night Garden"),
        ),
    ] {
        fs::write(data.join("app.info"), format!("{company}\n{product}\n"))?;
        let detected = engines::detect(&package, Some(&external))?.unwrap();
        assert_eq!(detected.title, title);
        assert_eq!(detected.title_source, source);
        assert_eq!(
            detected.play_candidate,
            save_path.map(|path| tmp.path().join(path))
        );
    }

    let copy = tmp.path().join("copy");
    fs::create_dir_all(copy.join("Night Garden Redux_Data"))?;
    fs::write(copy.join("Night Garden Redux.exe"), b"MZ")?;
    fs::write(copy.join("UnityPlayer.dll"), b"MZ")?;
    fs::write(
        copy.join("Night Garden Redux_Data/globalgamemanagers"),
        b"fixture",
    )?;
    fs::remove_file(data.join("app.info"))?;
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    for folder in [&package, &copy] {
        run(&mut db, json!({"op":"register","path":folder}))?;
    }
    db.scan()?;
    let before = db.library()?;
    for folder in [&package, &copy] {
        fs::write(
            folder.join("Night Garden Redux_Data/app.info"),
            "Garden Studio\nNight Garden: Redux\n",
        )?;
    }
    db.scan()?;
    let after = db.library()?;
    let before = before["entries"].as_array().unwrap();
    let after = after["entries"].as_array().unwrap();
    assert_eq!(before.len(), 2);
    assert_eq!(after.len(), 2);
    assert_ne!(after[0]["media"], after[1]["media"]);
    for row in after {
        let old = before
            .iter()
            .find(|old| old["path"] == row["path"])
            .unwrap();
        assert_eq!(row["id"], old["id"]);
        assert_eq!(row["media"], old["media"]);
        assert_eq!(row["detectedTitle"], "Night Garden: Redux");
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn detects_kirikiri_only_with_a_valid_data_index_and_one_runtime() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    let mut helper = vec![0u8; 70];
    helper[..2].copy_from_slice(b"MZ");
    helper[60..64].copy_from_slice(&64u32.to_le_bytes());
    helper[64..].copy_from_slice(b"PE\0\0\x4c\x01");
    let mut runtime = helper.clone();
    runtime.extend_from_slice(b"TJS2");
    runtime.extend(
        "Kirikiri\0startup.tjs\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes),
    );
    for (folder, valid_pointer, extra_runtime) in [
        ("complete", true, false),
        ("looping index", false, false),
        ("competing runtime", true, true),
    ] {
        let package = root.join(folder);
        fs::create_dir_all(&package)?;
        fs::write(package.join("Night Garden.exe"), &runtime)?;
        fs::write(
            package.join("Helper.exe"),
            if extra_runtime { &runtime } else { &helper },
        )?;
        let mut archive = Vec::from(&b"XP3\r\n \n\x1a\x8b\x67\x01"[..]);
        archive.extend_from_slice(&19u64.to_le_bytes());
        archive.push(0x80);
        archive.extend_from_slice(&0u64.to_le_bytes());
        archive.extend_from_slice(&(if valid_pointer { 36u64 } else { 19u64 }).to_le_bytes());
        archive.push(1);
        archive.extend_from_slice(&4u64.to_le_bytes());
        archive.extend_from_slice(&4u64.to_le_bytes());
        archive.extend_from_slice(b"File");
        fs::write(package.join("data.xp3"), archive)?;
    }
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 1);
    let view = db.library()?;
    let row = &view["entries"][0];
    assert_eq!(row["details"]["engine"], "KiriKiri");
    assert_eq!(row["title"], "Night Garden");
    assert!(row["version"].is_null());
    assert!(row["launcher"]
        .as_str()
        .is_some_and(|path| Path::new(path).ends_with("complete/Night Garden.exe")));
    Ok(())
}

#[test]
fn scans_nested_renpy_scripts_with_a_distribution_entry_point() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    for (folder, scripts, entry) in [
        ("First", "scripts", true),
        ("Second", "Script", true),
        ("Third", "Scripts/chapters/intro", true),
        ("Organizer", "scripts", false),
        ("Translation only", "tl", true),
        ("Nested translation only", "scripts/tl/language", true),
    ] {
        let path = root.join(folder);
        game(&path, "1.2")?;
        fs::create_dir_all(path.join("game").join(scripts))?;
        fs::rename(
            path.join("game/options.rpy"),
            path.join("game").join(scripts).join("options.rpy"),
        )?;
        if entry {
            fs::write(
                path.join("Garden.py"),
                "import renpy.bootstrap\nrenpy.bootstrap.bootstrap(renpy_base)\n",
            )?;
        }
    }
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 3);
    let library = db.library()?;
    assert_eq!(library["media"].as_array().unwrap().len(), 3);
    let entries = library["entries"].as_array().unwrap();
    for folder in ["First", "Second", "Third"] {
        assert!(entries.iter().any(|entry| entry["path"]
            .as_str()
            .is_some_and(|path| Path::new(path).ends_with(folder))));
    }
    Ok(())
}

#[test]
fn manifest_title_separates_a_corroborated_release_suffix() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    for (folder, name, version) in [
        ("first", "Harbor v0.22.3d", "0.22.3d"),
        ("second", "Harbor v0.23.0", "0.23.0"),
        ("chapter", "Harbor Chapter 2 v0.22.3d", "0.22.3d"),
        ("mismatch", "Harbor v0.19.0", "0.23.0"),
        ("bare", "Project 2.0", "2.0"),
    ] {
        let path = root.join(folder);
        game(&path, "1")?;
        fs::remove_file(path.join("game/options.rpy"))?;
        fs::write(path.join("game/archive.rpa"), b"opaque archive fixture")?;
        fs::create_dir_all(path.join("game/cache"))?;
        fs::write(
            path.join("game/cache/build_info.json"),
            json!({"name":name,"version":version,"time":1234,"info":{}}).to_string(),
        )?;
    }
    let mut db = Library::open_with_external(&tmp.path().join("db"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 5);
    let library = db.library()?;
    let entries = library["entries"].as_array().unwrap();
    assert_eq!(
        entries
            .iter()
            .filter(|entry| entry["title"] == "Harbor")
            .count(),
        2
    );
    assert_eq!(library["media"].as_array().unwrap().len(), 5);
    for name in ["Harbor Chapter 2", "Harbor v0.19.0", "Project 2.0"] {
        assert!(entries.iter().any(|entry| entry["title"] == name));
    }
    let first = entries
        .iter()
        .find(|entry| entry["version"] == "0.22.3d" && entry["title"] == "Harbor")
        .unwrap();
    let id = first["id"].as_str().unwrap();
    db.db.execute(
        "UPDATE installation SET title='Harbor v0.22.3d' WHERE id=?",
        [id],
    )?;
    db.db.execute("UPDATE media SET title='Harbor v0.22.3d' WHERE id=(SELECT media_id FROM installation WHERE id=?)", [id])?;
    db.scan()?;
    let rescanned = db.library()?;
    let entry = rescanned["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == id)
        .unwrap();
    assert_eq!(entry["media"], first["media"]);
    assert_eq!(entry["version"], first["version"]);
    assert_eq!(entry["title"], "Harbor");
    Ok(())
}

#[test]
fn package_versions_keep_channel_and_title_numbers() {
    for (name, version) in [
        ("23Sisters-0.07c-pc", "0.07c"),
        ("30YearOldVirgin-0.36.dv-pc", "0.36.dv"),
        ("A_Fathers_Sins-Chapter_34_public-pc", "Chapter 34 public"),
        ("AHeartfeltVisit-CHP.2.5-win", "CHP.2.5"),
        ("A Wife And Mother Version 0.130", "0.130"),
        ("Project 2024 Version 1.2.zip", "1.2"),
        ("Forest Story v1.0.2 Extras+Walkthrough", "1.0.2"),
        ("FamilyStory-0.07_extended_supporter-pc", "0.07"),
        ("Story-0.8.12r1-pc", "0.8.12r1"),
        ("Journey-Ch5.5-pc", "Ch5.5"),
        ("Journey-Chapters1-12-pc", "Chapters1-12"),
    ] {
        assert_eq!(package(name).unwrap().1, version, "{name}");
    }
    assert_eq!(package("Project 2024"), None);
    assert_eq!(package("Project 1.2 random extra numbers 99"), None);
    assert_eq!(package("Project 23-0.07c-pc").unwrap().0, "Project 23");
    assert!(compare("0.07c", "0.09d").unwrap().is_lt());
    assert!(compare("0.36.dv", "0.37").is_none());
    assert!(compare("Chapter 34 public", "34.1").is_none());
}

#[test]
fn stock_template_version_is_evidence_and_authored_one_is_preserved() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    let starter = root.join("Starter");
    let authored = root.join("Authored");
    game(&starter, "1.0")?;
    game(&authored, "1.0")?;
    fs::write(starter.join("game/options.rpy"), "define config.name = \"Starter\"\n## The version of the game.\n\ndefine config.version = \"1.0\"\n")?;
    let first = renpy::detect(&starter, None)?.unwrap();
    assert!(first.version.is_none());
    assert!(first
        .version_evidence
        .iter()
        .any(|v| v["version"] == "1.0" && v["confidence"] == "template"));
    let second = renpy::detect(&authored, None)?.unwrap();
    assert_eq!(second.version.as_deref(), Some("1.0"));
    assert_eq!(second.version_confidence, "verified");
    Ok(())
}

#[test]
fn chapter_and_numbered_copies_only_group_by_explicit_choice() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    game(&root.join("Book-Chapters1-12-pc"), "Chapters1-12")?;
    game(&root.join("Book-0.14-pc"), "0.14")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 2);
    let first = db.library()?;
    let copies = first["entries"].as_array().unwrap();
    assert_eq!(first["media"].as_array().unwrap().len(), 2);
    assert_ne!(copies[0]["media"], copies[1]["media"]);
    assert!(compare("Chapters1-12", "0.14").is_none());
    run(
        &mut db,
        json!({"op":"link","installation":copies[1]["id"],"media":copies[0]["media"]}),
    )?;
    db.scan()?;
    let grouped = db.library()?;
    assert_eq!(grouped["media"].as_array().unwrap().len(), 1);
    assert_eq!(
        grouped["media"][0]["installations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for original in copies {
        let found = grouped["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == original["id"])
            .unwrap();
        for key in ["path", "launcher", "version"] {
            assert_eq!(found[key], original[key]);
        }
    }
    run(
        &mut db,
        json!({"op":"unlink","installation":copies[1]["id"]}),
    )?;
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 2);
    Ok(())
}

#[test]
fn nested_platform_duplicate_and_reversible_grouping() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    let top = root.join("Parent-v1.0-pc");
    game(&top, "1.0")?;
    let embedded = top.join("Garden.app/Contents/Resources/autorun");
    game(&embedded, "1.0")?;
    fs::write(embedded.join("Garden.py"), "# launcher")?;
    fs::create_dir_all(embedded.ancestors().nth(2).unwrap().join("MacOS"))?;
    let nested = top.join("Versions/releases/Release");
    game(&nested, "2.0")?;
    let scan_db = tmp.path().join("db");
    let mut db = Library::open(&scan_db)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert!(run(&mut db, json!({"op":"register","path":top})).is_err());
    // Simulate the original scanner's retained record and launcher history.
    db.db.execute(
        "INSERT INTO media VALUES('legacy','Old embedded record')",
        [],
    )?;
    db.db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('legacy','legacy',?,?,'Night Garden',1)",params![path_text(&embedded.canonicalize()?)?,path_text(&root.canonicalize()?)?])?;
    db.db.execute(
        "INSERT INTO launch(installation,pid) VALUES('legacy',42)",
        [],
    )?;
    assert_eq!(db.scan()?["detected"], 2);
    let library = db.library()?;
    assert_eq!(library["media"].as_array().unwrap().len(), 2);
    assert!(library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["id"] == "legacy"
            && i["embeddedIn"].is_string()
            && i["launches"].as_array().unwrap().len() == 1));
    let first = library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["version"] == "1.0")
        .unwrap();
    let second = library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["version"] == "2.0")
        .unwrap();
    run(
        &mut db,
        json!({"op":"link","installation":second["id"],"media":first["media"]}),
    )?;
    run(
        &mut db,
        json!({"op":"set_active","installation":first["id"]}),
    )?;
    let grouped = db.library()?;
    assert_eq!(grouped["media"][0]["active"], first["id"]);
    assert_eq!(grouped["media"][0]["newest"], second["id"]);
    assert_eq!(
        grouped["media"][0]["installations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let plan = run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":true}),
    )?;
    assert_eq!(plan["version"], "2.0");
    let mut outdated = plan.clone();
    outdated["from"] = json!("different installation path");
    assert!(run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":false,"expected":outdated}),
    )
    .is_err());
    run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":false,"expected":plan}),
    )?;
    assert_eq!(db.library()?["media"][0]["active"], second["id"]);
    assert_eq!(
        db.library()?["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == first["id"])
            .unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    run(&mut db, json!({"op":"unlink","installation":second["id"]}))?;
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 2);
    assert!(top.is_dir() && nested.is_dir());
    Ok(())
}

#[test]
fn metadata_reconciliation_keeps_historical_evidence_separate() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Other-5.0-pc");
    game(&root, "0.07c")?;
    fs::write(root.join("log.txt"), "Game version: 0.06b\n")?;
    let mut zip = zip::ZipWriter::new(fs::File::create(root.join("game/saves/prior.save"))?);
    zip.start_file("json", zip::write::SimpleFileOptions::default())?;
    zip.write_all(br#"{"_version":"0.05a","_ctime":10}"#)?;
    zip.start_file("log", zip::write::SimpleFileOptions::default())?;
    zip.write_all(&[0x80, 0xff])?;
    zip.finish()?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    db.external = None;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let original = db.library()?["entries"][0].clone();
    assert_eq!(original["version"], "0.07c");
    let evidence = original["details"]["versionEvidence"].as_array().unwrap();
    assert_eq!(evidence.len(), 3);
    assert!(evidence
        .iter()
        .any(|item| item["version"] == "0.06b" && item["confidence"] == "historical"));
    assert!(evidence.iter().all(|item| item["version"] != "0.05a"));
    assert_eq!(
        db.play_preview(0, true)?["rows"][0]["saveEvidence"],
        "unverified_files"
    );
    run(
        &mut db,
        json!({"op":"configure","installation":original["id"],"version":"User release"}),
    )?;
    db.scan()?;
    let refreshed = db.library()?["entries"][0].clone();
    assert_eq!(refreshed["id"], original["id"]);
    assert_eq!(refreshed["version"], "User release");
    Ok(())
}

#[test]
fn thousand_installation_discovery_and_non_mutating_preview() -> Result<()> {
    let tmp = tempdir()?;
    let base = tmp.path().join("discovery");
    let left = base.join("left");
    let right = base.join("right");
    for n in 0..1000 {
        let dir = (if n < 500 { &left } else { &right }).join(format!("Title {n:04}-1.2-pc"));
        fs::create_dir_all(dir.join("renpy"))?;
        fs::create_dir(dir.join("game"))?;
        fs::write(dir.join("game/script.rpyc"), "opaque script fixture")?;
        fs::write(dir.join("renpy/bootstrap.py"), "fixture")?;
    }
    let mut db = Library::open(&tmp.path().join("db"))?;
    let preview = db.discover(Some(&base))?;
    assert_eq!(preview["recommendations"].as_array().unwrap().len(), 2);
    assert!(db.library()?["entries"].as_array().unwrap().is_empty());
    let now = Instant::now();
    run(&mut db, json!({"op":"register","path":left}))?;
    let uncovered = db.discover(Some(&base))?;
    assert_eq!(uncovered["recommendations"].as_array().unwrap().len(), 1);
    run(&mut db, json!({"op":"register","path":right}))?;
    assert_eq!(db.scan()?["detected"], 1000);
    let scanned = now.elapsed();
    let now = Instant::now();
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 1000);
    eprintln!(
        "1000 games: scan and preview {scanned:?}, library {:?}",
        now.elapsed()
    );
    Ok(())
}

#[test]
fn improved_package_title_retains_a_legacy_installation_id() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let install = root.join("Bangcity Version 0.11c");
    fs::create_dir_all(install.join("game"))?;
    fs::write(install.join("game/script.rpyc"), "opaque script fixture")?;
    fs::create_dir_all(install.join("renpy"))?;
    fs::write(install.join("renpy/bootstrap.py"), "# fixture")?;
    let path = install.canonicalize()?;
    let mut db = Library::open(&tmp.path().join("data"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.db
        .execute("INSERT INTO media VALUES('old','Custom library title')", [])?;
    db.db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('legacy','old',?,?,'Bangcity Version 0.11c',1)",params![path_text(&path)?,path_text(&root.canonicalize()?)?])?;
    db.db.execute(
        "INSERT INTO preference(installation,version) VALUES('legacy','My release')",
        [],
    )?;
    db.scan()?;
    let lib = db.library()?;
    assert_eq!(lib["entries"].as_array().unwrap().len(), 1);
    assert_eq!(lib["entries"][0]["id"], "legacy");
    assert_eq!(lib["entries"][0]["title"], "Custom library title");
    assert_eq!(lib["entries"][0]["version"], "My release");
    Ok(())
}

#[test]
fn zip_filename_provides_probable_version_for_unnamed_wrappers() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let original = root.join("game");
    game(&original, "1.0")?;
    let source = tmp.path().join("Game-Chapter_34_public-pc.zip");
    let mut writer = zip::ZipWriter::new(fs::File::create(&source)?);
    for (name, contents) in [
        ("wrapper/game/scripts.rpa", "archive fixture"),
        ("wrapper/renpy/bootstrap.py", "# fixture"),
    ] {
        writer.start_file(name, zip::write::SimpleFileOptions::default())?;
        writer.write_all(contents.as_bytes())?;
    }
    writer.finish()?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let id = db.library()?["entries"][0]["id"].clone();
    let result = run(
        &mut db,
        json!({"op":"stage","installation":id,"root":root,"source":source}),
    )?;
    assert_eq!(result["version"], "Chapter 34 public");
    let operation = &result["operation"];
    let review = run(&mut db, json!({"op":"review","operation":operation}))?;
    assert_eq!(review["canActivate"], false);
    assert!(run(&mut db, json!({"op":"activate","operation":operation})).is_err());
    Ok(())
}

#[test]
fn interrupted_root_scan_drops_uncommitted_discoveries() -> Result<()> {
    use std::thread;
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    for i in 0..300 {
        let p = root.join(format!("Story {i}"));
        fs::create_dir_all(p.join("renpy"))?;
        fs::create_dir(p.join("game"))?;
        fs::write(p.join("game/script.rpyc"), "opaque script fixture")?;
        fs::write(p.join("renpy/bootstrap.py"), "# fixture")?;
    }
    let mut ui = Library::open(&tmp.path().join("db"))?;
    run(&mut ui, json!({"op":"register","path":root}))?;
    let home = ui.home.clone();
    let worker = thread::spawn(move || Library::open(&home)?.scan());
    let started = Instant::now();
    while run(&mut ui, json!({"op":"scan_status"}))?["running"] != true {
        ensure!(
            started.elapsed() < Duration::from_secs(5),
            "Scan never started"
        );
        thread::sleep(Duration::from_millis(5));
    }
    run(&mut ui, json!({"op":"cancel_scan"}))?;
    assert_eq!(worker.join().unwrap()?["cancelled"], true);
    assert!(ui.library()?["entries"].as_array().unwrap().is_empty());
    assert_eq!(
        run(&mut ui, json!({"op":"scan_root","path":root}))?["detected"],
        300
    );
    Ok(())
}
#[test]
fn organizing_parent_and_cross_engine_copy_keep_launch_targets() -> Result<()> {
    let scratch = tempdir()?;
    let root = scratch.path().join("library");
    let other = root.join("Other");
    fs::create_dir_all(other.join("renpy"))?;
    fs::create_dir_all(other.join("game/saves"))?;
    fs::write(other.join("renpy/bootstrap.py"), "runtime only")?;
    let original = other.join("Night Garden-1.0");
    game(&original, "1.0")?;
    let download = root.join("Downloads/Night Garden-2.0");
    fs::create_dir_all(download.join("resources/app"))?;
    for marker in ["chrome_100_percent.pak", "icudtl.dat"] {
        fs::write(download.join(marker), "layout fixture")?;
    }
    fs::write(
        download.join("resources/app/package.json"),
        r#"{"productName":"Night Garden","name":"night-garden","version":"2.0"}"#,
    )?;
    let electron = download.join(if cfg!(windows) {
        "Night Garden.exe"
    } else {
        "Night Garden"
    });
    fs::write(&electron, "launcher fixture; never executed")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&electron, fs::Permissions::from_mode(0o755))?;
    }

    let mut db = Library::open_with_external(&scratch.path().join("data"), None)?;
    assert_eq!(
        run(&mut db, json!({"op":"detect","path":other}))?,
        Value::Null
    );
    let preview = run(&mut db, json!({"op":"discover","path":root}))?;
    assert_eq!(preview["entries"].as_array().unwrap().len(), 2);
    assert!(db.library()?["entries"].as_array().unwrap().is_empty());
    run(&mut db, json!({"op":"register","path":root}))?;
    let scanned = run(&mut db, json!({"op":"scan"}))?;
    assert_eq!(scanned["detected"], 2);
    let view = db.library()?;
    let entries = view["entries"].as_array().unwrap();
    let old = entries
        .iter()
        .find(|e| e["details"]["engine"] == "Ren'Py")
        .unwrap();
    let new = entries
        .iter()
        .find(|e| e["details"]["engine"] == "Electron")
        .unwrap();
    assert_ne!(old["media"], new["media"]);
    assert_ne!(old["launcher"], new["launcher"]);
    assert_eq!(new["launcher"], json!(electron.canonicalize()?));
    assert!(new["saves"].as_array().unwrap().is_empty());
    assert!(new["details"]["coverage"]
        .as_str()
        .unwrap()
        .contains("compatibility is unknown"));
    db.group(new["id"].as_str().unwrap(), old["media"].as_str())?;
    let summary = db.library()?;
    let item = &summary["media"][0];
    assert_eq!(item["active"], old["id"]);
    assert_eq!(item["update"], Value::Null);
    assert!(db
        .local_replacement(new["id"].as_str().unwrap(), true, None)
        .unwrap_err()
        .to_string()
        .contains("compatibility is unknown"));
    fs::rename(&original, scratch.path().join("unavailable-copy"))?;
    run(&mut db, json!({"op":"scan"}))?;
    assert_eq!(db.library()?["media"][0]["active"], old["id"]);
    Ok(())
}
