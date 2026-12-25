use super::*;

struct Fixture {
    temp: tempfile::TempDir,
    db: Library,
    media: String,
    first: String,
    second: String,
    destination: PathBuf,
}

fn copies() -> Result<Fixture> {
    let temp = tempdir()?;
    let root = temp.path().join("Games");
    let destination = temp.path().join("Archive");
    fs::create_dir_all(&destination)?;
    game(&root.join("GardenA"), "1.0")?;
    game(&root.join("GardenB"), "2.0")?;
    let mut db = Library::open_with_external(&temp.path().join("profile"), None)?;
    for path in [&root, &destination] {
        run(&mut db, json!({"op":"register","path":path}))?;
    }
    db.scan()?;
    let ids = db.strings("SELECT id FROM installation ORDER BY version", [])?;
    assert_eq!(ids.len(), 2);
    let first = ids[0].clone();
    let second = ids[1].clone();
    let media: String = db.db.query_row(
        "SELECT media_id FROM installation WHERE id=?",
        [&first],
        |r| r.get(0),
    )?;
    db.group(&second, Some(&media))?;
    db.set_active(&first)?;
    Ok(Fixture {
        temp,
        db,
        media,
        first,
        second,
        destination,
    })
}

fn hold_writer(fixture: &Fixture) -> Result<Connection> {
    fixture.db.db.busy_timeout(std::time::Duration::ZERO)?;
    let peer = Connection::open(fixture.db.home.join("library.sqlite3"))?;
    peer.execute_batch("BEGIN IMMEDIATE")?;
    peer.execute(
        "INSERT INTO desktop_title VALUES(?, 'Local choice')",
        [&fixture.media],
    )?;
    Ok(peer)
}

#[test]
fn reassociation_never_discards_a_newly_edited_or_linked_copy() -> Result<()> {
    for choice in [
        "INSERT INTO desktop_part_view VALUES(?1,'separate','My chapter',1)",
        r#"INSERT INTO f95_confirmation VALUES(?1,'observed','{"id":"123"}')"#,
        r#"INSERT INTO desktop_link_candidate VALUES(?1,'observed','fixture','{"id":"123"}','reviewed',0)"#,
        r#"INSERT INTO f95_lookup VALUES(?1,'observed','{"thread":{"id":"123"}}')"#,
        "INSERT INTO installation_source VALUES(?1,'F95','123')",
        "INSERT INTO desktop_account_media SELECT media_id,'page' FROM installation WHERE id=?1",
        "INSERT INTO desktop_title SELECT media_id,'My release' FROM installation WHERE id=?1",
        "INSERT INTO personal(media_id,rating) SELECT media_id,9 FROM installation WHERE id=?1",
    ] {
        let temp = tempdir()?;
        let root = temp.path().join("Games");
        game(&root.join("Garden"), "1.0")?;
        game(&root.join("Renamed"), "1.1")?;
        let mut db = Library::open_with_external(&temp.path().join("profile"), None)?;
        run(&mut db, json!({"op":"register","path":root}))?;
        db.scan()?;
        // A direct rename can be followed automatically by file ID. Use
        // two real discoveries and simulate a previously absent location.
        fs::rename(root.join("Garden"), temp.path().join("Offline"))?;
        db.db.execute(
            "UPDATE installation SET available=0 WHERE version='1.0'",
            [],
        )?;
        let originals = db.strings("SELECT id FROM installation ORDER BY available", [])?;
        assert_eq!(originals.len(), 2);
        let peer = Connection::open(db.home.join("library.sqlite3"))?;
        peer.execute(choice, [&originals[1]])?;
        let result = db.reassociate(&originals[0], &originals[1]);
        assert!(result.is_err(), "{choice} was silently discarded");
        let message = result.unwrap_err().to_string();
        assert!(message.contains("Review"), "{choice}: {message}");
        assert_eq!(
            db.strings("SELECT id FROM installation ORDER BY available", [])?,
            originals
        );
        assert!(root.join("Renamed/game/saves/auto/1-LT1.save").is_file());
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn a_failed_session_commit_cannot_start_an_untracked_process() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("Library");
    let garden = root.join("Garden");
    game(&garden, "1.0")?;
    let source = temp.path().join("write_marker.rs");
    fs::write(
        &source,
        r#"#![windows_subsystem="windows"]
fn main() {
    let marker = format!("ran-{}", std::process::id());
    std::fs::write(marker, b"only the approved process should run").unwrap();
}"#,
    )?;
    ensure!(std::process::Command::new("rustc")
        .arg(&source)
        .arg("-o")
        .arg(garden.join("Garden.exe"))
        .status()?
        .success());
    let mut db = Library::open_with_external(&temp.path().join("profile"), None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let ids = db.strings("SELECT id FROM installation", [])?;
    let installation = &ids[0];
    db.db.execute_batch(
        "CREATE TABLE fault_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fault_child(id INTEGER REFERENCES fault_parent DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER interrupt_commit AFTER INSERT ON session
        BEGIN INSERT INTO fault_child VALUES(1); END;",
    )?;
    let failed = db.launch(installation, true).unwrap_err();
    assert!(
        format!("{failed:#}").contains("FOREIGN KEY constraint failed"),
        "{failed:#}"
    );
    db.db.execute_batch(
        "DROP TRIGGER interrupt_commit;
        CREATE TEMP TRIGGER interrupt_registration BEFORE INSERT ON session
        BEGIN SELECT RAISE(ABORT, 'Session refused'); END;",
    )?;
    let failed = db.launch(installation, true).unwrap_err();
    assert!(
        format!("{failed:#}").contains("Session refused"),
        "{failed:#}"
    );
    db.db.execute_batch(
        "DROP TRIGGER interrupt_registration;
        CREATE TEMP TRIGGER skip_registration BEFORE INSERT ON session
        BEGIN SELECT RAISE(IGNORE); END;",
    )?;
    let failed = db.launch(installation, true).unwrap_err();
    assert!(
        format!("{failed:#}").contains("Could not register"),
        "{failed:#}"
    );
    db.db.execute_batch("DROP TRIGGER skip_registration")?;
    let started = db.launch(installation, true)?;
    let markers: Vec<_> = fs::read_dir(&garden)?
        .filter_map(|v| v.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("ran-"))
        .collect();
    assert_eq!(markers, [format!("ran-{}", started["pid"])]);
    assert_eq!(db.strings("SELECT installation FROM launch", [])?, ids);
    assert_eq!(db.strings("SELECT installation FROM session", [])?, ids);
    assert!(!fs::read_dir(&db.home)?
        .filter_map(|entry| entry.ok())
        .any(|e| e.file_name().to_string_lossy().starts_with("observer-")));
    Ok(())
}

#[test]
fn independent_edits_commit_during_activation_and_survive_rollback() -> Result<()> {
    use std::time::{Duration, Instant};
    let f = copies()?;
    let original = f.db.active(&f.first)?;
    let save = original.join("game/saves/persistent");
    let payload = vec![0x37; 2 * 1024 * 1024];
    fs::write(&save, &payload)?;
    let stage = f.db.stage(&f.first, &f.destination, None)?;
    let op = stage["operation"].as_str().unwrap();
    let peer = Connection::open(f.db.home.join("library.sqlite3"))?;
    let media = f.media.clone();
    let (held, receiver) = std::sync::mpsc::sync_channel(0);
    let edits = std::thread::spawn(move || -> Result<_> {
        let mut completed = Vec::new();
        for number in 1..=32 {
            let tx = database::writer(&peer, "local_title")?;
            if number == 1 {
                held.send(())?;
            }
            tx.execute("INSERT INTO desktop_title VALUES(?,?) ON CONFLICT(media) DO UPDATE SET title=excluded.title",
                params![media,format!("Choice {number}")])?;
            Library::write_rating(&tx, &media, Some(9.0))?;
            tx.commit()?;
            completed.push(Instant::now());
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(completed)
    });
    receiver.recv_timeout(Duration::from_secs(5))?;
    let started = Instant::now();
    let switched = f.db.switch(op, false);
    let finished = Instant::now();
    let completed = edits.join().expect("title edits")?;
    let result = switched?;
    let concurrent = completed.iter().filter(|t| **t < finished).count();
    assert!(
        concurrent >= 2,
        "Other edits were blocked until activation finished."
    );
    let observer = database::diagnostics(&f.db.db)?;
    let max_wait = observer["recent"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["operation"] == "local_title")
        .filter_map(|row| Some(row["queueUs"].as_u64()? + row["sqliteWaitUs"].as_u64()?))
        .max();
    let writes: Vec<_> = observer["recent"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| {
            matches!(
                r["operation"].as_str(),
                Some("activate_installation" | "snapshot")
            )
        })
        .map(|r| (&r["operation"], &r["transactionUs"]))
        .collect();
    eprintln!(
        "activation-check {}",
        json!({"switchUs":(finished-started).as_micros(),
        "editsBeforeReturn":concurrent,"maxEditWaitUs":max_wait,"writerUs":writes})
    );
    assert_eq!(
        f.db.check_snapshot(result["backup"]["snapshot"].as_str().unwrap(), false, false)?
            ["verified"],
        true
    );
    f.db.switch(op, true)?;
    assert_eq!(f.db.active(&f.first)?, original);
    assert_eq!(fs::read(&save)?, payload);
    assert_eq!(
        f.db.strings("SELECT title FROM desktop_title", [])?,
        ["Choice 32"]
    );
    assert_eq!(
        f.db.db.query_row(
            "SELECT rating FROM personal WHERE media_id=?",
            [&f.media],
            |r| r.get::<_, f64>(0)
        )?,
        9.0
    );
    Ok(())
}

#[test]
fn activation_revalidates_the_selected_copy_and_keeps_unrelated_edits() -> Result<()> {
    let f = copies()?;
    let prepare = || -> Result<_> {
        let view = f.db.db.unchecked_transaction()?;
        let activation = f.db.prepare_activation(&f.media)?;
        view.commit()?;
        Ok(activation)
    };
    let activation = prepare()?;
    let peer = hold_writer(&f)?;
    peer.execute_batch("COMMIT")?;
    activation.begin()?.commit()?;
    assert_eq!(
        f.db.strings("SELECT title FROM desktop_title", [])?,
        ["Local choice"]
    );

    for sql in [
        "UPDATE active_installation SET installation=?",
        "INSERT INTO preference(installation,version) VALUES(?,'Reviewed copy')",
        "INSERT INTO manual_save(installation,path) VALUES(?,'new-user-choice')",
        "INSERT INTO desktop_part_view(installation,family) VALUES(?,'separate')",
        "INSERT INTO session(id,installation,state) VALUES('concurrent-play',?,'observing')",
    ] {
        let activation = prepare()?;
        peer.execute(sql, [&f.second])?;
        assert!(activation.begin().is_err(), "{sql}");
    }
    assert!(prepare().is_err());
    assert_eq!(
        f.db.strings("SELECT installation FROM active_installation", [])?,
        [f.second]
    );
    assert_eq!(
        f.db.strings("SELECT path FROM manual_save", [])?,
        ["new-user-choice"]
    );
    Ok(())
}

#[test]
fn retention_keeps_the_old_payload_when_bookkeeping_fails() -> Result<()> {
    let f = copies()?;
    let before = f.db.backup_preoperation(&f.first)?;
    let after = f.db.backup_preoperation(&f.first)?;
    f.db.db.execute_batch(
        "CREATE TEMP TRIGGER interrupt_retention BEFORE DELETE ON snapshot
        BEGIN SELECT RAISE(ABORT,'interrupted retention'); END;",
    )?;
    assert_eq!(f.db.rotate_preoperation(&after)["state"], "deferred");
    for backup in [before, after] {
        assert_eq!(
            f.db.check_snapshot(backup["snapshot"].as_str().unwrap(), false, false)?["verified"],
            true
        );
    }
    Ok(())
}

#[test]
fn preview_is_read_only_while_a_local_save_is_in_flight() -> Result<()> {
    let f = copies()?;
    let peer = hold_writer(&f)?;
    let preview = f.db.local_replacement(&f.second, true, None)?;
    assert_eq!(preview["version"], "2.0");
    assert!(f.db.strings("SELECT id FROM snapshot", [])?.is_empty());
    peer.execute_batch("COMMIT")?;
    assert_eq!(
        f.db.strings("SELECT title FROM desktop_title", [])?,
        ["Local choice"]
    );
    Ok(())
}

#[test]
fn switch_integrity_check_does_not_wait_for_the_sqlite_writer() -> Result<()> {
    let f = copies()?;
    let staged = f.db.stage(&f.first, &f.destination, None)?;
    let target = Path::new(staged["destination"].as_str().unwrap());
    fs::write(target.join("unexpected"), b"changed")?;
    let peer = hold_writer(&f)?;
    let failed =
        f.db.switch(staged["operation"].as_str().unwrap(), false)
            .unwrap_err();
    assert!(
        failed.to_string().contains("integrity verification failed"),
        "{failed:#}"
    );
    peer.execute_batch("COMMIT")?;
    assert_eq!(f.db.strings("SELECT status FROM managed", [])?, ["ready"]);
    Ok(())
}

#[test]
fn backup_integrity_check_runs_before_reserving_the_database() -> Result<()> {
    let f = copies()?;
    let old = f.db.backup_preoperation(&f.first)?;
    let newest = f.db.backup_preoperation(&f.first)?;
    let path =
        f.db.home
            .join("snapshots")
            .join(newest["snapshot"].as_str().unwrap())
            .join("0");
    fs::write(path, b"corrupt fixture")?;
    let peer = hold_writer(&f)?;
    let result = f.db.rotate_preoperation(&newest);
    assert!(
        result["message"]
            .as_str()
            .is_some_and(|s| s.contains("Hash mismatch")),
        "{result}"
    );
    peer.execute_batch("COMMIT")?;
    assert_eq!(
        f.db.check_snapshot(old["snapshot"].as_str().unwrap(), false, false)?["verified"],
        true
    );
    Ok(())
}

#[test]
fn failed_activation_leaves_a_recoverable_backup_and_the_original_launch_target() -> Result<()> {
    let f = copies()?;
    let staged = f.db.stage(&f.first, &f.destination, None)?;
    let op = staged["operation"].as_str().unwrap();
    let original = f.db.active(&f.first)?;
    f.db.db.execute_batch(
        "CREATE TEMP TRIGGER interrupt_switch BEFORE UPDATE OF status ON managed
        WHEN new.status='active' BEGIN SELECT RAISE(ABORT,'interrupted activation'); END;",
    )?;
    let failed = f.db.switch(op, false).unwrap_err();
    assert!(
        failed.to_string().contains("interrupted activation"),
        "{failed:#}"
    );
    drop(f.db);
    let profile = f.temp.path().join("profile");
    let reopened = Library::open_with_external(&profile, None)?;
    assert_eq!(reopened.active(&f.first)?, original);
    assert_eq!(
        reopened.strings("SELECT status FROM managed", [])?,
        ["ready"]
    );
    let registered = reopened.strings("SELECT id FROM snapshot", [])?;
    assert_eq!(registered.len(), 1);
    assert_eq!(
        fs::read_dir(profile.join("snapshots"))?.count(),
        registered.len()
    );
    assert!(reopened
        .strings("SELECT snapshot FROM snapshot_preoperation", [])?
        .is_empty());
    reopened.switch(op, false)?;
    reopened.switch(op, true)?;
    assert_eq!(reopened.active(&f.first)?, original);
    assert_eq!(
        reopened.check_snapshot(&registered[0], false, false)?["verified"],
        true
    );
    assert_eq!(
        fs::read(original.join("game/saves/auto/1-LT1.save"))?,
        [0x80, 0x04, 0x00]
    );
    Ok(())
}
