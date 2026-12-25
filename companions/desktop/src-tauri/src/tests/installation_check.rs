use super::*;
use std::collections::BTreeMap;

fn inventory(db: &Library) -> Result<BTreeMap<String, (String, String, bool)>> {
    let mut q = db
        .db
        .prepare("SELECT path,id,media_id,available FROM installation ORDER BY path")?;
    let rows = q
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

#[test]
fn stable_packages_are_reused_and_nested_changes_keep_the_same_bindings() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let outer = root.join("Collection/Outer");
    let inner = outer.join("second build");
    let sibling = root.join("Collection/Sibling");
    for path in [&outer, &inner, &sibling] {
        game(path, "1")?;
    }
    // A manual scan used to enumerate these extra art files on every launch.
    let assets = outer.join("art");
    fs::create_dir(&assets)?;
    for i in 0..32 {
        fs::write(assets.join(format!("tile-{i}")), "fixture")?;
    }
    let mut db = Library::open(&temp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    let scan = db.scan()?;
    assert_eq!(scan["detected"], 3);
    let original = inventory(&db)?;
    // Model a previous completed launch; the same-second case is checked separately.
    db.db.execute(
        "UPDATE scan_state SET scanned=datetime('now','+2 seconds')",
        [],
    )?;
    db.db.execute_batch(
        "CREATE TEMP TRIGGER no_observations BEFORE INSERT ON observation
        BEGIN SELECT RAISE(ABORT,'unexpected re-identification'); END;",
    )?;
    let cached = db.execute(Request::CheckInstalled)?;
    assert_eq!(cached["checked"], 3);
    assert_eq!(cached["reused"], 3, "{cached}");
    assert_eq!(cached["changed"], 0);
    let delta = db.execute(Request::ScanChanges)?;
    assert_eq!(delta["changed"], false, "{delta}");
    assert!(delta["visited"].as_u64().unwrap() < 10);
    assert_eq!(inventory(&db)?, original);
    db.db.execute_batch("DROP TRIGGER no_observations")?;
    fs::write(
        inner.join("game/options.rpy"),
        "define config.name = _(\"Night Garden\")\ndefine config.version = \"2.1\"",
    )?;
    let changed = db.execute(Request::CheckInstalled)?;
    assert_eq!(changed["changed"], 1, "{changed}");
    assert_eq!(changed["reused"], 2);
    assert_eq!(inventory(&db)?, original);
    assert_eq!(
        db.db.query_row(
            "SELECT count(*) FROM version_seen WHERE version='2.1'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    assert_eq!(db.execute(Request::CheckInstalled)?["reused"], 3);
    assert_eq!(db.scan()?["visited"], scan["visited"]);
    Ok(())
}

#[test]
fn old_inventory_adopts_metadata_and_rechecks_local_and_external_saves() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let external = temp.path().join("RenPy");
    let path = root.join("Game");
    fs::create_dir(&external)?;
    game(&path, "1")?;
    let mut db = Library::open_with_external(&temp.path().join("db"), Some(external.clone()))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    db.db.execute(
        "UPDATE observation SET details=json_remove(details,'$.installStamp')",
        [],
    )?;
    let before = inventory(&db)?;
    let result = db.execute(Request::CheckInstalled)?;
    assert_eq!(result["reused"], 1, "{result}");
    assert_eq!(
        db.db.query_row(
            "SELECT count(*) FROM observation WHERE json_type(details,'$.installStamp')='text'",
            [],
            |r| r.get::<_, usize>(0)
        )?,
        1
    );
    let saves = external.join("Garden-1699");
    fs::create_dir(&saves)?;
    fs::write(saves.join("1-1-LT1.save"), [1, 2, 3])?;
    assert_eq!(db.execute(Request::CheckInstalled)?["changed"], 1);
    assert!(db.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM save_location WHERE path=?)",
        [path_text(&saves)?],
        |r| r.get::<_, bool>(0)
    )?);
    fs::write(path.join("game/saves/2-1-LT1.save"), [4, 5, 6])?;
    assert_eq!(db.execute(Request::CheckInstalled)?["changed"], 1);
    assert_eq!(db.execute(Request::CheckInstalled)?["reused"], 1);
    assert_eq!(inventory(&db)?, before);
    Ok(())
}

#[test]
fn new_moved_excluded_and_offline_locations_do_not_erase_old_games() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let old = root.join("A/one");
    let nested = root.join("B/C");
    let ignore = root.join("Excluded");
    game(&old, "1")?;
    fs::create_dir_all(&nested)?;
    game(&ignore, "hidden")?;
    let mut db = Library::open(&temp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.db.execute(
        "INSERT INTO excluded_path(path) VALUES(?)",
        [path_text(&directory(&ignore)?)?],
    )?;
    assert_eq!(db.execute(Request::CheckInstalled)?["checked"], 0);
    assert_eq!(db.execute(Request::ScanChanges)?["detected"], 1);
    let before = inventory(&db)?;
    let old_key = before.keys().next().unwrap();
    fs::rename(&old, nested.join("moved"))?;
    game(&nested.join("new"), "2")?;
    let check = db.execute(Request::CheckInstalled)?;
    assert_eq!(check["changed"], 1);
    assert_eq!(
        inventory(&db)?.len(),
        1,
        "known check may not discover new folders"
    );
    assert_eq!(db.execute(Request::ScanChanges)?["detected"], 2);
    let after = inventory(&db)?;
    let new_key = directory(&nested.join("moved"))?;
    assert_eq!(after.len(), 2);
    assert_eq!(after[path_text(&new_key)?], before[old_key]);
    assert!(!after.contains_key(old_key));
    let away = temp.path().join("disconnected");
    fs::rename(&root, &away)?;
    let off = db.execute(Request::CheckInstalled)?;
    assert_eq!(off["changed"], 0);
    assert_eq!(off["warnings"].as_array().unwrap().len(), 1);
    assert_eq!(inventory(&db)?,after);
    let full = db.execute(Request::Scan)?;
    assert_eq!(full["warnings"].as_array().unwrap().len(),1);
    assert_eq!(inventory(&db)?,after);
    fs::rename(&away, &root)?;
    assert_eq!(db.execute(Request::CheckInstalled)?["checked"], 0);
    assert_eq!(db.execute(Request::ScanChanges)?["detected"], 2);
    assert_eq!(inventory(&db)?, after);
    db.db.execute("UPDATE scan_state SET state='partial'", [])?;
    assert_eq!(db.execute(Request::CheckInstalled)?["checked"], 0);
    assert_eq!(db.execute(Request::ScanChanges)?["detected"], 2);
    assert_eq!(inventory(&db)?, after);
    Ok(())
}

#[test]
fn same_title_or_same_folder_without_matching_files_cannot_rebind_history() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let old = root.join("First");
    let next = root.join("Next");
    game(&old, "1")?;
    let mut db = Library::open(&temp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let original = inventory(&db)?.into_values().next().unwrap();
    fs::rename(&old, &next)?;
    // Same directory and display title, different script contents.
    let script = next.join("game/options.rpy");
    fs::write(
        &script,
        fs::read_to_string(&script)? + "\n# changed release",
    )?;
    // Identical title and files, different physical directory.
    game(&root.join("Another"), "1")?;
    db.execute(Request::CheckInstalled)?;
    db.execute(Request::ScanChanges)?;
    let after = inventory(&db)?;
    assert_eq!(after.len(), 3);
    for (id, media, available) in after.values() {
        if *available {
            assert_ne!(id, &original.0);
            assert_ne!(media, &original.1);
        } else {
            assert_eq!(id, &original.0);
        }
    }
    Ok(())
}

#[test]
fn changed_package_failure_rolls_back_the_whole_root() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let a = root.join("A");
    let b = root.join("B");
    game(&a, "1")?;
    game(&b, "1")?;
    let mut db = Library::open(&temp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let before = inventory(&db)?;
    fs::rename(&a, temp.path().join("outside"))?;
    fs::write(
        b.join("game/options.rpy"),
        "define config.name = _(\"Night Garden\")\ndefine config.version = \"2.3\"",
    )?;
    db.db.execute_batch(
        "CREATE TEMP TRIGGER fail BEFORE UPDATE OF version ON installation
        BEGIN SELECT RAISE(ABORT,'interrupted check'); END;",
    )?;
    assert!(db.execute(Request::CheckInstalled).is_err());
    assert_eq!(inventory(&db)?, before);
    assert_eq!(db.execute(Request::ScanStatus)?["running"], false);
    db.db.execute_batch("DROP TRIGGER fail")?;
    assert_eq!(db.execute(Request::CheckInstalled)?["changed"], 2);
    Ok(())
}


#[test]
fn slow_disk_phase_does_not_reserve_sqlite_and_rejects_a_changed_location() -> Result<()> {
    let scratch = tempdir()?;
    let root=scratch.path().join("Games");
    game(&root.join("Unsorted").join("Demo"),"1")?;
    let mut db=Library::open(&scratch.path().join("db"))?;
    run(&mut db,json!({"op":"register","path":root}))?;
    db.scan()?;
    let other=Library::open(&db.home)?;
    let folder=fs::canonicalize(&root)?;
    let name=db.strings("SELECT path FROM root",[])?.pop().unwrap();
    assert_eq!(Path::new(&name).canonicalize()?,folder);
    let read=crate::installation_check::RootView::capture(&db,&name)?;
    // Pause where the user might have disconnected a disk. A different
    // connection must be able to edit before inspection finishes.
    other.db.busy_timeout(std::time::Duration::ZERO)?;
    let changes=database::writer(&other.db,"edit")?;
    changes.execute("UPDATE media SET title='Chosen name'",[])?;
    changes.commit()?;
    read.reserve(&db,false)?.commit()?;
    let movement=database::writer(&other.db,"movement")?;
    movement.execute("UPDATE installation SET available=0",[])?;
    movement.commit()?;
    assert!(read.reserve(&db,false).is_err());
    assert_eq!(db.strings("SELECT title FROM media",[])?,vec!["Chosen name"]);
    Ok(())
}
