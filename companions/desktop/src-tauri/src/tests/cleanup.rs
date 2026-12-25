use super::*;

fn with_game() -> Result<(tempfile::TempDir, Library, PathBuf, PathBuf, String, String)> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Games");
    let path = root.join("Garden");
    game(&path, "1.0")?;
    fs::write(path.join("game/saves/persistent"), b"persistent fixture")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    db.external = None;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let entry = db.library()?["entries"][0].clone();
    Ok((
        tmp,
        db,
        root,
        path,
        entry["id"].as_str().unwrap().into(),
        entry["media"].as_str().unwrap().into(),
    ))
}
fn approve(db: &mut Library, path: &Path, installation: &str) -> Result<Value> {
    let preview = run(
        db,
        json!({"op":"removal_preview","selections":[{"installation":installation,"path":path}]}),
    )?;
    run(
        db,
        json!({"op":"quarantine","selections":[{"installation":installation,"path":path,"review":preview["rows"][0]["review"]}],"approved":true,"acknowledge":false}),
    )
}

#[test]
fn previews_read_during_a_concurrent_edit_and_import_rechecks_it() -> Result<()> {
    let (tmp, mut db, _, path, _, media) = with_game()?;
    let source = tmp.path().join("selection.json");
    fs::write(&source, json!([{"path":path, "personalTier":"A"}]).to_string())?;
    let rules = json!([{"folder":"A","rating":8.5}]);
    let mut peer = Connection::open(db.home.join("library.sqlite3"))?;
    let tx = peer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute("INSERT INTO personal(media_id,rating) VALUES(?,9)", [&media])?;
    db.db.busy_timeout(std::time::Duration::from_millis(40))?;
    let preview = run(
        &mut db,
        json!({"op":"inspect_import","path":source,"rules":rules}),
    )?;
    assert_eq!(preview["rows"][0]["newRating"], 8.5);
    assert_eq!(db.removal_history()?, json!([]));
    tx.commit()?;

    let applied = run(
        &mut db,
        json!({"op":"apply_import","path":source,"rules":rules,
            "digest":preview["digest"],"approved":true}),
    )?;
    assert!(applied["rows"][0]["newRating"].is_null());
    assert_eq!(applied["rows"][0]["existingRating"], 9.0);
    assert_eq!(db.db.query_row("SELECT rating FROM personal WHERE media_id=?",
        [&media], |r| r.get::<_, f64>(0))?, 9.0);
    Ok(())
}

#[test]
fn cleanup_rejects_stale_files_links_unavailable_backups_and_uncertain_sessions() -> Result<()> {
    let (tmp, mut db, root, path, installation, _) = with_game()?;
    let selected = json!({"installation":installation,"path":path});
    let plan = run(
        &mut db,
        json!({"op":"removal_preview","selections":[selected]}),
    )?;
    let review = &plan["rows"][0]["review"];
    assert!(review.is_string());
    let apply = json!({"op":"quarantine","selections":[{"installation":installation,"path":path,"review":review}],"approved":true,"acknowledge":true});
    let extra = path.join("new.file");
    fs::write(&extra, b"added after preview")?;
    assert!(run(&mut db, apply.clone())?["rows"][0]["error"].is_string());
    assert_eq!(fs::read(&extra)?, b"added after preview");
    fs::remove_file(&extra)?;
    let shared = tmp.path().join("outside");
    fs::hard_link(path.join("game/saves/persistent"), &shared)?;
    assert!(run(&mut db, apply.clone())?["rows"][0]["error"]
        .as_str()
        .unwrap()
        .contains("hard link"));
    assert_eq!(fs::read(&shared)?, b"persistent fixture");
    fs::remove_file(&shared)?;
    db.db.execute(
        "INSERT INTO session(id,installation,state) VALUES('pilot',?,'observer lost')",
        [&installation],
    )?;
    assert!(run(&mut db, apply.clone())?["rows"][0]["error"]
        .as_str()
        .unwrap()
        .contains("Close the game"));
    db.db.execute("DELETE FROM session WHERE id='pilot'", [])?;
    let backup = tmp.path().join("backup");
    fs::create_dir(&backup)?;
    db.save_backup_root(Some(&backup))?;
    fs::rename(&backup, tmp.path().join("unplugged"))?;
    assert!(run(&mut db, apply)?["rows"][0]["error"].is_string());
    assert!(path.is_dir() && root.is_dir());
    assert_eq!(db.removal_history()?, json!([]));
    assert_eq!(
        fs::read(path.join("game/saves/persistent"))?,
        b"persistent fixture"
    );
    Ok(())
}

#[test]
fn cleanup_checks_external_save_bytes_and_ownership_again_before_purge() -> Result<()> {
    let (tmp, mut db, root, path, installation, _) = with_game()?;
    let external = tmp.path().join("saves");
    let slot = external.join("1-LT1.save");
    fs::create_dir(&external)?;
    fs::write(&slot, b"fixture slot")?;
    db.db.execute(
        "INSERT INTO manual_save VALUES(?,?)",
        params![installation, path_text(&external)?],
    )?;
    let plan = run(
        &mut db,
        json!({"op":"removal_preview","selections":[{"installation":installation,"path":path}]}),
    )?;
    assert_eq!(plan["rows"][0]["saveFiles"], 3);
    fs::write(&slot, b"changed")?;
    let apply = json!({"op":"quarantine","selections":[{"installation":installation,"path":path,"review":plan["rows"][0]["review"]}],"approved":true,"acknowledge":true});
    assert!(run(&mut db, apply)?["rows"][0]["error"].is_string());
    assert!(path.is_dir());
    let response = approve(&mut db, &path, &installation)?;
    let operation = response["rows"][0]["id"]
        .as_str()
        .context("Missing quarantine")?;
    let checked = db.purge_preview(operation)?;
    let purge = |library: &Library| {
        library.finish_removal(
            operation,
            true,
            "PERMANENTLY DELETE",
            checked["review"].as_str(),
        )
    };
    fs::write(&slot, b"new slot")?;
    assert!(purge(&db).is_err());
    fs::write(&slot, b"changed")?;
    db.db
        .execute("INSERT INTO media VALUES('other','Other')", [])?;
    db.db.execute(
        "INSERT INTO historical_save VALUES(?,'other','other','{}')",
        [path_text(&external)?],
    )?;
    assert!(purge(&db).is_err());
    assert_eq!(db.removal_history()?[0]["state"], "quarantined");
    db.finish_removal(operation, false, "", None)?;
    assert!(approve(&mut db, &path, &installation)?["rows"][0]["error"].is_string());
    assert!(root.is_dir() && path.is_dir());
    assert_eq!(fs::read(slot)?, b"changed");
    Ok(())
}

#[test]
fn cleanup_no_saves_does_not_invent_a_play_or_accept_account_proof() -> Result<()> {
    let (_tmp, mut db, _, path, installation, media) = with_game()?;
    fs::remove_file(path.join("game/saves/auto/1-LT1.save"))?;
    fs::remove_file(path.join("game/saves/persistent"))?;
    db.scan()?;
    run(&mut db, json!({"op":"rate_local","media":media,"rating":5}))?;
    let selection = json!({"installation":installation,"path":path});
    let unlinked = run(
        &mut db,
        json!({"op":"removal_preview","selections":[{"installation":installation,"path":path,"archive":true}]}),
    )?;
    assert!(unlinked["rows"][0]["error"].is_string());
    let plan = run(
        &mut db,
        json!({"op":"removal_preview","selections":[selection]}),
    )?;
    assert_eq!(plan["rows"][0]["saveFiles"], 0);
    assert!(approve(&mut db, &path, &installation)?["rows"][0]["error"].is_string());
    let apply = json!({"op":"quarantine","selections":[{"installation":installation,"path":path,"review":plan["rows"][0]["review"]}],"approved":true,"acknowledge":true});
    let moved = run(&mut db, apply)?;
    let operation = moved["rows"][0]["id"]
        .as_str()
        .context("Missing quarantine")?;
    let view = db.library()?;
    let game = &view["media"][0];
    assert_eq!(game["rating"].as_f64(), Some(5.0));
    assert_eq!(game["installState"], "uninstalled");
    assert!(game["lastPlayed"].is_null() && game["playedVersion"].is_null());
    db.finish_removal(operation, false, "", None)?;
    assert!(path.is_dir());
    Ok(())
}

#[test]
fn interrupted_purge_cannot_resume_and_restore_recovers_a_completed_move() -> Result<()> {
    let (tmp, mut db, _, path, installation, _) = with_game()?;
    let response = approve(&mut db, &path, &installation)?;
    let operation = response["rows"][0]["id"]
        .as_str()
        .context("Missing quarantine")?;
    db.db.execute_batch("CREATE TRIGGER fail_restored BEFORE UPDATE OF state ON removal WHEN new.state='restored' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END")?;
    assert!(db.finish_removal(operation, false, "", None).is_err());
    assert!(path.exists());
    db.db.execute_batch("DROP TRIGGER fail_restored")?;
    drop(db);
    let mut db = Library::open(&tmp.path().join("db"))?;
    assert_eq!(db.removal_history()?[0]["state"], "restored");
    let response = approve(&mut db, &path, &installation)?;
    let operation = response["rows"][0]["id"]
        .as_str()
        .context("Missing quarantine")?;
    let preview = db.purge_preview(operation)?;
    db.db
        .execute("UPDATE removal SET state='purging' WHERE id=?", [operation])?;
    drop(db);
    let db = Library::open(&tmp.path().join("db"))?;
    let rows = db.removal_history()?;
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["id"] == operation && r["state"] == "purge interrupted"));
    assert!(db
        .finish_removal(
            operation,
            true,
            "PERMANENTLY DELETE",
            preview["review"].as_str()
        )
        .is_err());
    assert!(Path::new(preview["quarantine"].as_str().unwrap()).exists());
    Ok(())
}

#[test]
fn import_rate_play_quarantine_purge_reinstall_and_restore() -> Result<()> {
    let (tmp, mut db, root, path, installation, media) = with_game()?;
    let store = tmp.path().join("Backup Drive");
    fs::create_dir(&store)?;
    run(&mut db, json!({"op":"save_backup_root","path":store}))?;
    let source = tmp.path().join("existing.json");
    fs::write(&source,json!({"items":[{"title":"Night Garden","path":path,"personalTier":"A","local":{"gradeFolder":"_A"},
        "lookup":{"provider":"F95","externalId":"1337"}},{"title":"Browser game","url":"https://f95zone.to/threads/browser-game.1234/"}]}).to_string())?;
    let rules = json!([{"folder":"A","rating":8.5,"category":"Visual novels","collection":"Keep following"}]);
    let preview = run(
        &mut db,
        json!({"op":"inspect_import","path":source,"rules":rules}),
    )?;
    assert_eq!(preview["matched"], 1);
    assert_eq!(db.library()?["media"][0]["rating"], Value::Null);
    run(
        &mut db,
        json!({"op":"apply_import","path":source,"rules":rules,"digest":preview["digest"],"approved":true}),
    )?;
    assert_eq!(db.library()?["media"][0]["rating"], 8.5);
    assert_eq!(
        run(&mut db, json!({"op":"import_queue"}))?[0]["externalId"],
        "1234"
    );
    run(
        &mut db,
        json!({"op":"progress","media":media,"state":"caught_up","played_version":"1.0","followed":true}),
    )?;
    let first = db.backup(&installation)?;
    assert_eq!(fs::read_dir(store.join("objects"))?.count(), 2);
    let repeated = db.backup(&installation)?;
    assert_eq!(fs::read_dir(store.join("objects"))?.count(), 2);
    assert_ne!(repeated["snapshot"], first["snapshot"]);
    let selections = json!([{"installation":installation,"path":path}]);
    let plan = run(
        &mut db,
        json!({"op":"removal_preview","selections":selections}),
    )?;
    assert!(plan["bytes"].as_u64().unwrap() > 0);
    assert!(run(
        &mut db,
        json!({"op":"quarantine","selections":selections,"approved":false,"acknowledge":false})
    )
    .is_err());
    let response = approve(&mut db, &path, &installation)?;
    let row = response["rows"][0].clone();
    assert_eq!(row["state"], "quarantined", "{response}");
    let removal = row["id"].as_str().unwrap();
    assert!(!path.exists());
    assert_eq!(db.library()?["media"][0]["installState"], "uninstalled");
    assert!(db.finish_removal(removal, true, "", None).is_err());
    let measured = db.purge_preview(removal)?;
    let review = measured["review"].as_str();
    assert!(db
        .finish_removal(removal, true, "PERMANENTLY DELETE", None)
        .is_err());
    let history = run(&mut db, json!({"op":"removal_history"}))?;
    let quarantine = PathBuf::from(history[0]["quarantine"].as_str().unwrap());
    assert!(quarantine.is_dir());
    let persisted = quarantine.join("game/saves/persistent");
    fs::write(&persisted, b"changed after quarantine")?;
    assert!(db
        .finish_removal(removal, true, "PERMANENTLY DELETE", review)
        .is_err());
    fs::write(&persisted, b"persistent fixture")?;
    db.finish_removal(removal, true, "PERMANENTLY DELETE", review)?;
    assert!(!quarantine.exists());
    db.scan()?;
    db.db.execute(
        "INSERT INTO published_release VALUES(?,'F95','1337','1.1',0)",
        [&media],
    )?;
    let state = db.library()?["media"][0].clone();
    assert_eq!(state["installState"], "uninstalled");
    assert_eq!(state["releaseState"], "newer");
    assert_eq!(state["personalState"], "caught_up");
    assert_eq!(state["playedVersion"], "1.0");
    assert_eq!(state["rating"], 8.5);
    assert_eq!(state["id"], media);
    game(&path, "1.1")?;
    db.scan()?;
    assert_eq!(db.library()?["entries"][0]["id"], installation);
    fs::rename(&root, tmp.path().join("offline"))?;
    db.scan()?;
    assert_eq!(db.library()?["media"][0]["installState"], "unavailable");
    let offline = db.read_library(true, None)?;
    assert_eq!(offline["media"][0]["installState"], "unavailable");
    assert_eq!(offline["entries"][0]["storageUnavailable"], true);
    assert_eq!(offline["entries"][0]["available"], false);
    assert!(db.db.query_row(
        "SELECT available FROM installation WHERE id=?",
        [&installation],
        |row| row.get::<_, bool>(0)
    )?);
    fs::rename(tmp.path().join("offline"), &root)?;
    db.scan()?;
    let online = db.read_library(true, None)?;
    assert_eq!(online["media"][0]["installState"], "installed");
    assert_eq!(online["media"][0]["rating"], 8.5);
    assert_eq!(online["entries"][0]["id"], installation);
    assert_eq!(online["entries"][0]["available"], true);
    // Keep the original unavailable-drive recovery path under test below.
    fs::rename(&root, tmp.path().join("offline"))?;
    db.scan()?;
    let sid = row["snapshot"].as_str().unwrap();
    // A clean database can verify the off-drive snapshot without any original game folders.
    let fresh_dir = tmp.path().join("fresh");
    let mut fresh = Library::open(&fresh_dir)?;
    fresh
        .db
        .execute("INSERT INTO media VALUES('fresh','Fresh profile')", [])?;
    run(
        &mut fresh,
        json!({"op":"import_snapshot","path":store.join("snapshots").join(sid),"media":"fresh"}),
    )?;
    for (mode, name, expected) in [
        ("persistent", "persistent", b"persistent fixture".as_slice()),
        ("slots", "auto/1-LT1.save", [0x80, 0x04, 0x00].as_slice()),
    ] {
        let r = run(
            &mut fresh,
            json!({"op":"recover_files","snapshot":sid,"mode":mode,"preview":false}),
        )?;
        assert_eq!(r["count"], 1);
        let recovered = Path::new(r["recovery"].as_str().unwrap());
        assert_eq!(fs::read(recovered.join("0").join(name))?, expected);
    }
    Ok(())
}

#[test]
fn interrupted_quarantine_replays_and_offline_drive_blocks_removal() -> Result<()> {
    let (tmp, mut db, root, path, installation, _) = with_game()?;
    db.db.execute_batch("CREATE TRIGGER fail_quarantine BEFORE UPDATE OF state ON removal WHEN new.state='quarantined' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END")?;
    let response = approve(&mut db, &path, &installation)?;
    assert!(response["rows"][0]["error"].is_string());
    assert!(!path.exists());
    db.db.execute_batch("DROP TRIGGER fail_quarantine")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    db.external = None;
    let rows = run(&mut db, json!({"op":"removal_history"}))?;
    let id = rows[0]["id"].as_str().unwrap();
    assert_eq!(rows[0]["state"], "quarantined");
    let measured = db.purge_preview(id)?;
    fs::rename(&root, tmp.path().join("disconnected"))?;
    assert!(db
        .finish_removal(id, true, "PERMANENTLY DELETE", measured["review"].as_str())
        .is_err());
    fs::rename(tmp.path().join("disconnected"), &root)?;
    fs::create_dir(&path)?;
    assert!(db.finish_removal(id, false, "", None).is_err());
    assert!(Path::new(rows[0]["quarantine"].as_str().unwrap()).is_dir());
    fs::remove_dir(&path)?;
    db.finish_removal(id, false, "", None)?;
    assert_eq!(
        fs::read(path.join("game/saves/persistent"))?,
        b"persistent fixture"
    );
    Ok(())
}

#[test]
fn cleanup_blocks_shared_registered_and_unreviewed_save_paths() -> Result<()> {
    let (tmp, mut db, _, path, installation, _) = with_game()?;
    let nested = path.join("independent");
    game(&nested, "2.0")?;
    db.scan()?;
    let selections = json!([{"path":path,"installation":installation}]);
    let preview = run(
        &mut db,
        json!({"op":"removal_preview","selections":selections}),
    )?;
    assert!(preview["rows"][0]["error"]
        .as_str()
        .unwrap()
        .contains("overlaps"));
    fs::rename(nested, tmp.path().join("separated"))?;
    let unknown = path.join("unusual");
    fs::create_dir(&unknown)?;
    fs::write(unknown.join("persistent"), b"do not delete")?;
    let result = approve(&mut db, &path, &installation)?;
    assert!(result["rows"][0]["error"].is_string());
    assert_eq!(fs::read(unknown.join("persistent"))?, b"do not delete");
    Ok(())
}

#[test]
fn historical_save_inventory_and_backup_without_installation() -> Result<()> {
    let (tmp, mut db, _, _, _, media) = with_game()?;
    let external = tmp.path().join("external");
    let standalone = external.join("UninstalledStory");
    let linked = external.join("OlderNightGarden");
    for path in [&standalone, &linked] {
        fs::create_dir_all(path)?;
        fs::write(path.join("1-1-LT1.save"), b"opaque slot")?;
        fs::write(path.join("persistent"), b"opaque persistent")?;
    }
    db.external = Some(external);
    let before = db.save_inventory()?;
    assert_eq!(before["unmatched"], 2);
    run(
        &mut db,
        json!({"op":"attach_history","path":linked,"media":media}),
    )?;
    let saved = run(
        &mut db,
        json!({"op":"keep_history","path":standalone,"title":"Uninstalled Story"}),
    )?;
    let historical = saved["media"].as_str().unwrap();
    // A delayed assignment must not take the folder from another game.
    db.attach_history(&linked, &media)?;
    assert!(db.attach_history(&linked, historical).is_err());
    assert!(db.keep_history(&linked, "Duplicate").is_err());
    assert_eq!(
        db.strings(
            "SELECT media FROM historical_save WHERE path=?",
            [path_text(&directory(&linked)?)?],
        )?,
        [media]
    );
    assert!(db.strings("SELECT id FROM media WHERE title='Duplicate'", [])?.is_empty());
    let snapshot = db.backup_historical(historical)?;
    let id = snapshot["snapshot"].as_str().unwrap();
    db.check_snapshot(id, false, false)?;
    let after = db.save_inventory()?;
    assert_eq!(after["unmatched"], 0);
    let record = after["locations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["owners"] == json!([historical]))
        .unwrap();
    assert_eq!(record["persistent"], 1);
    assert_eq!(record["slots"], 1);
    assert_eq!(record["snapshotRecorded"], true);
    let library = db.library()?;
    let game = library["media"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == historical)
        .unwrap();
    assert_eq!(game["installState"], "uninstalled");
    assert_eq!(game["historicalSnapshots"][0]["id"], id);
    Ok(())
}
