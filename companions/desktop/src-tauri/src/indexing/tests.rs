use super::*;

#[test]
fn a_container_can_become_a_game_while_closed_or_while_watched() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let folder = tmp.path().join("games");
    let staged = folder.join("Staged");
    fs::create_dir_all(&staged)?;
    let mut db = Library::open_with_external(&tmp.path().join("profile"), None)?;
    db.execute(Request::Register {
        path: folder.clone(),
    })?;
    let root = directory(&folder)?;
    let staged = directory(&staged)?;
    db.db.execute(
        "INSERT INTO storage_container(root,path) VALUES(?,?)",
        params![path_text(&root)?, path_text(&staged)?],
    )?;
    let mut state = State::new(&root);
    state.authorize(&db)?;
    state.inspect(&db, true, false, || true)?;
    while state.sweeping() {
        state.sweep(|| true)?;
    }
    assert!(state.candidates.is_empty());
    state.notify(vec![PathBuf::from("Staged/Run.EXE")]);
    assert!(state.candidates.contains_key(&staged));
    state.candidates.clear();
    fs::write(staged.join("Run.EXE"), b"disposable marker")?;
    state.inspect(&db, true, false, || true)?;
    while state.sweeping() {
        state.sweep(|| true)?;
    }
    assert!(state.candidates.contains_key(&staged));
    let partial = staged.join("asset.part");
    fs::write(&partial, b"")?;
    state.candidates.clear();
    let partial_time = std::time::SystemTime::now() - QUIET - Duration::from_secs(1);
    for p in [staged.join("Run.EXE"), partial.clone()] {
        fs::File::options()
            .write(true)
            .open(p)?
            .set_modified(partial_time)?;
    }
    assert!(!state.package_ready(&staged, &|| true)?);
    assert!(state.deferred.contains(&staged) && !state.ready());
    assert!(!state.settled());
    assert!(!confirmed_absent(&root, &staged)?);
    assert!(confirmed_absent(&root, &root.join("Nested/Now missing"))?);
    assert!(!confirmed_absent(&root, &tmp.path().join("Elsewhere"))?);
    Ok(())
}

#[test]
fn burst_overflow_requests_a_gap_after_bounded_drain() {
    let root = PathBuf::from("disk");
    let mut state = State::new(&root);
    state.containers.insert(root.clone());
    for i in 0..LIMIT + 100 {
        state.notify(vec![PathBuf::from(format!("install-{i}"))]);
    }
    assert_eq!(state.candidates.len(), LIMIT);
    assert_eq!(state.status(true), "partial");
    assert!(!state.lost());
    state.candidates.clear();
    assert!(state.lost() && state.ready());
}

#[cfg(windows)]
#[test]
fn changes_are_relative_and_ambiguous_buffers_request_reconciliation() {
    fn packet(s: &str) -> Vec<u8> {
        let mut p = vec![0; 12];
        for ch in s.encode_utf16() {
            p.extend(ch.to_le_bytes());
        }
        let bytes = (p.len() - 12) as u32;
        p[8..12].copy_from_slice(&bytes.to_le_bytes());
        p
    }
    let ok = packet(r"New title\game.exe");
    assert!(
        matches!(windows::decode(&ok),Notice::Paths(paths) if paths==[PathBuf::from(r"New title\game.exe")])
    );
    for bad in [
        packet(r"..\outside"),
        packet(r"D:\absolute"),
        vec![1; 12],
        vec![],
        ok[..ok.len() - 1].to_vec(),
    ] {
        assert!(matches!(windows::decode(&bad), Notice::Lost));
    }
    let mut chain = packet("ab");
    chain[..4].copy_from_slice(&16u32.to_le_bytes());
    let mut full = chain.repeat(256);
    full.extend(packet("cd"));
    assert!(matches!(windows::decode(&full), Notice::Lost));
}

#[cfg(windows)]
#[test]
fn lost_events_check_beyond_the_audit_slice_and_respect_an_active_session() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let folder = tmp.path().join("games");
    let mut db = Library::open_with_external(&tmp.path().join("profile"), None)?;
    for i in 0..(PROBES + 2) {
        let path = folder.join(format!("Folder-{i:03}"));
        fs::create_dir_all(path.join("game"))?;
        fs::create_dir(path.join("renpy"))?;
        fs::write(
            path.join("game/options.rpy"),
            "define config.name = 'Fixture Garden'\ndefine config.version='1'",
        )?;
        fs::write(path.join("renpy/bootstrap.py"), "# fixture")?;
        fs::write(path.join("Garden.exe"), b"MZ fixture, never executed")?;
    }
    db.execute(Request::Register {
        path: folder.clone(),
    })?;
    let count = db.execute(Request::Scan)?["detected"].as_u64().unwrap() as usize;
    assert_eq!(count, PROBES + 2);
    let root = directory(&folder)?;
    let mut state = State::new(&root);
    state.authorize(&db)?;
    state.inspect(&db, true, false, || true)?;
    assert!(state.probing() && state.verified().is_empty());
    state.process(&mut db, || true, &mut None)?;
    assert!(state.checked > 0 && state.checked <= PROBES);
    assert!(state.probing() && !state.settled());
    assert_eq!(state.verified().len(), state.checked);
    while state.probing() {
        state.check_launchers(&db, || true)?;
    }
    assert_eq!(state.verified().len(), count);
    let first = root.join("Folder-000");
    let affected = state.known[&first].id.clone();
    fs::write(
        first.join("game/options.rpy"),
        "define config.name = 'Fixture Garden'\ndefine config.version='1.7'",
    )?;
    // Start just after this game. A regular bounded audit misses it on this pass.
    db.db.execute(
        "UPDATE storage_identity SET audit_after=?",
        [path_text(&first)?],
    )?;
    state.inspect(&db, false, false, || true)?;
    while state.probing() {
        state.check_launchers(&db, || true)?;
    }
    assert_eq!(state.checked, AUDIT);
    assert!(state.candidates.is_empty());
    state.uncertain = true;
    state.inspect(&db, false, false, || true)?;
    while state.probing() {
        state.check_launchers(&db, || true)?;
    }
    assert_eq!(state.checked, count);
    assert!(state.candidates.contains_key(&first));
    assert!(!state.verified().contains_key(&affected));
    db.db.execute(
        "INSERT INTO session(id,installation,pid,state) VALUES('session',?,0,'observing')",
        [&affected],
    )?;
    fs::rename(&first, tmp.path().join("moved"))?;
    state
        .candidates
        .insert(first.clone(), Instant::now() - QUIET);
    state.process(&mut db, || true, &mut None)?;
    assert!(db.db.query_row(
        "SELECT available FROM installation WHERE id=?",
        [&affected],
        |r| r.get::<_, bool>(0)
    )?);
    assert!(state.changed.is_empty());
    db.db
        .execute("UPDATE session SET state='process tree exited'", [])?;
    state.candidates.insert(first, Instant::now() - QUIET);
    state.process(&mut db, || true, &mut None)?;
    assert!(!db.db.query_row(
        "SELECT available FROM installation WHERE id=?",
        [&affected],
        |r| r.get::<_, bool>(0)
    )?);
    assert_eq!(state.changed.len(), 1);
    fs::rename(&root, tmp.path().join("original-root"))?;
    fs::create_dir(&root)?;
    assert_eq!(failure(&state.authorize(&db).unwrap_err()), "wrong_volume");
    assert!(db.execute(Request::Scan)?["warnings"]
        .as_array()
        .is_some_and(|rows| rows.len() == 1));
    assert_eq!(
        db.db.query_row(
            "SELECT count(*) FROM installation WHERE available=1",
            [],
            |r| r.get::<_, usize>(0)
        )?,
        count - 1
    );
    Ok(())
}

#[test]
fn errors_remain_distinct() {
    assert_eq!(
        failure(&std::io::Error::from(ErrorKind::NotFound).into()),
        "offline"
    );
    assert_eq!(
        failure(&std::io::Error::from(ErrorKind::PermissionDenied).into()),
        "denied"
    );
    assert_eq!(
        failure(&std::io::Error::from(ErrorKind::InvalidData).into()),
        "partial"
    );
    assert_eq!(
        failure(&anyhow::anyhow!("wrong_volume").context("choose storage")),
        "wrong_volume"
    );
    assert_eq!(failure(&anyhow::anyhow!("unverified")), "unverified");
}

#[test]
fn oversized_container_yields_and_resumes_without_rescanning_the_prefix() -> Result<()> {
    let scratch = tempfile::tempdir()?;
    let folder = scratch.path().join("games");
    fs::create_dir(&folder)?;
    let mut db = Library::open_with_external(&scratch.path().join("profile"), None)?;
    let root = directory(&folder)?;
    db.execute(Request::Register { path: root.clone() })?;
    for n in 0..620 {
        fs::create_dir(root.join(format!("new-{n}")))?;
    }
    let mut state = State::new(&root);
    state.authorize(&db)?;
    state.inspect(&db, true, false, || true)?;
    assert!(state.candidates.is_empty() && state.ready() && !state.settled());
    state.sweep(|| true)?;
    assert!(state.sweeping());
    assert!(state.candidates.len() <= 512 && !state.candidates.is_empty());
    assert!(state.republish());
    let first = state.candidates.clone();
    let mut work = 1;
    while state.sweeping() {
        state.sweep(|| true)?;
        work += 1;
        assert!(work < 32);
    }
    assert_eq!(state.candidates.len(), 620);
    // No duplicate timer resets when resuming a directory.
    for (path, at) in first {
        assert_eq!(state.candidates[&path], at);
    }
    state.inspect(&db, true, false, || true)?;
    assert!(state.sweep(|| false).is_err());
    Ok(())
}

#[test]
fn unknown_parent_releases_queued_children_after_a_negative_detection() -> Result<()> {
    let scratch = tempfile::tempdir()?;
    let folder = scratch.path().join("games");
    let tools = folder.join("tools");
    let nested = tools.join("nested");
    fs::create_dir_all(&nested)?;
    fs::write(tools.join("support.exe"), b"never run")?;
    fs::write(nested.join("other.exe"), b"never run")?;
    let mut db = Library::open_with_external(&scratch.path().join("profile"), None)?;
    let root = directory(&folder)?;
    let tools = directory(&tools)?;
    let nested = directory(&nested)?;
    db.execute(Request::Register { path: root.clone() })?;
    for p in [&tools, &nested] {
        db.db.execute(
            "INSERT INTO storage_container(root,path) VALUES(?,?)",
            params![path_text(&root)?, path_text(p)?],
        )?;
    }
    let mut state = State::new(&root);
    state.authorize(&db)?;
    state.inspect(&db, true, false, || true)?;
    while state.sweeping() {
        state.sweep(|| true)?;
    }
    assert!(state.discovering() && !state.settled());
    assert!(state.candidates.contains_key(&tools) && !state.candidates.contains_key(&nested));
    state.candidates.remove(&tools);
    state.release_children();
    while state.sweeping() {
        state.sweep(|| true)?;
    }
    assert!(state.candidates.contains_key(&nested) && !state.discovering());
    Ok(())
}

#[cfg(windows)]
#[test]
fn game_found_inside_a_saved_container_prunes_only_its_own_discovery_hints() -> Result<()> {
    let scratch = tempfile::tempdir()?;
    let folder = scratch.path().join("games");
    let game = folder.join("Example_%");
    let assets = game.join("game");
    let sibling = folder.join("Example_x");
    fs::create_dir_all(&assets)?;
    fs::create_dir_all(&sibling)?;
    fs::create_dir(game.join("renpy"))?;
    fs::write(game.join("renpy/bootstrap.py"), "# fixture")?;
    fs::write(game.join("Garden.exe"), b"MZ fixture, never executed")?;
    fs::write(
        assets.join("options.rpy"),
        "define config.name = 'Fixture Garden'\ndefine config.version='1'",
    )?;
    let mut db = Library::open_with_external(&scratch.path().join("profile"), None)?;
    let root = directory(&folder)?;
    let game = directory(&game)?;
    let assets = directory(&assets)?;
    let sibling = directory(&sibling)?;
    db.execute(Request::Register { path: root.clone() })?;
    for p in [&game, &assets, &sibling] {
        db.db.execute(
            "INSERT INTO storage_container(root,path) VALUES(?,?)",
            params![path_text(&root)?, path_text(p)?],
        )?;
    }
    let mut state = State::new(&root);
    state.authorize(&db)?;
    state.inspect(&db, true, false, || true)?;
    while state.sweeping() {
        state.sweep(|| true)?;
    }
    assert!(state.candidates.contains_key(&game) && state.discovering());
    std::thread::sleep(QUIET + Duration::from_millis(80));
    state.process(&mut db, || true, &mut None)?;
    // A newly detected parent gets one bounded pass for independent chapters.
    assert!(state.sweeping());
    while state.sweeping() {
        state.process(&mut db, || true, &mut None)?;
    }
    assert!(state.settled() && !state.sweeping());
    assert_eq!(state.verified().len(), 1);
    assert_eq!(
        db.strings(
            "SELECT path FROM storage_container WHERE root=?",
            [path_text(&root)?]
        )?,
        vec![path_text(&sibling)?]
    );
    assert!(assets.join("options.rpy").is_file());
    state.inspect(&db, true, false, || true)?;
    while state.sweeping() || state.probing() {
        state.process(&mut db, || true, &mut None)?;
    }
    assert!(state.candidates.is_empty() && state.settled());
    assert_eq!(state.verified().len(), 1);
    Ok(())
}

fn sample_game(folder: &Path, title: &str, version: &str) -> Result<()> {
    fs::create_dir_all(folder.join("game"))?;
    fs::create_dir_all(folder.join("renpy"))?;
    fs::write(folder.join("Garden.exe"), b"MZ inert sample")?;
    fs::write(folder.join("renpy/bootstrap.py"), "# empty")?;
    fs::write(
        folder.join("game/options.rpy"),
        format!("define config.name = '{title}'\ndefine config.version = '{version}'"),
    )?;
    Ok(())
}

fn observed_sample(home: &Path, n: usize) -> Result<(Library, PathBuf)> {
    let root = home.join("games");
    for i in 0..n {
        sample_game(
            &root.join(format!("Garden{i:03}")),
            &format!("Garden release {i}"),
            "1.0",
        )?;
    }
    let mut db = Library::open_with_external(&home.join("profile"), None)?;
    db.execute(Request::Register { path: root.clone() })?;
    assert_eq!(db.execute(Request::Scan)?["detected"], n);
    Ok((db, directory(&root)?))
}
fn initial_pass(root: &Path, db: &mut Library) -> Result<State> {
    let mut s = State::new(root);
    s.authorize(db)?;
    s.inspect(db, true, false, || true)?;
    for _ in 0..128 {
        if !s.probing() && !s.sweeping() {
            return Ok(s);
        }
        s.process(db, || true, &mut None)?;
    }
    anyhow::bail!("enumeration did not yield")
}
fn finish_pass(state: &mut State, db: &mut Library) -> Result<()> {
    for _ in 0..128 {
        for t in state.candidates.values_mut() {
            *t = Instant::now() - QUIET;
        }
        if !state.ready() {
            return Ok(());
        }
        state.process(db, || true, &mut None)?;
        ensure!(!state.lost(), "Unexpected watch gap");
    }
    anyhow::bail!("watcher did not settle")
}
#[test]
fn an_interrupted_change_outside_the_rotating_slice_is_checked_before_reuse() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (mut db, root) = observed_sample(tmp.path(), AUDIT + 2)?;
    let mut handler = initial_pass(&root, &mut db)?;
    let path = root.join("Garden010");
    let id = handler.known[&path].id.clone();
    fs::write(
        path.join("game/options.rpy"),
        "define config.name = 'Garden release 10'\ndefine config.version = '1.1'",
    )?;
    let notice = vec![PathBuf::from("Garden010/game/options.rpy")];
    handler.notice(&db, notice.clone())?;
    let receipt = handler.pending[&id].clone();
    handler.notice(&db, notice)?;
    assert_eq!(handler.pending.len(), 1);
    assert_eq!(handler.pending[&id], receipt);
    assert!(!handler.verified().contains_key(&id));
    drop(handler);
    drop(db);
    let mut db = Library::open_with_external(&tmp.path().join("profile"), None)?;
    let mut resumed = initial_pass(&root, &mut db)?;
    assert_eq!(resumed.verified().len(), AUDIT + 1);
    assert!(!resumed.verified().contains_key(&id));
    assert!(resumed.candidates.contains_key(&path));
    assert_eq!(resumed.pending[&id], receipt);
    assert_eq!(
        db.strings("SELECT version FROM installation WHERE id=?", [&id])?,
        ["1.0"]
    );
    std::thread::sleep(QUIET + Duration::from_millis(80));
    finish_pass(&mut resumed, &mut db)?;
    assert!(resumed.settled() && resumed.pending.is_empty());
    assert!(resumed.verified().contains_key(&id));
    assert_eq!(
        db.strings("SELECT version FROM installation WHERE id=?", [&id])?,
        ["1.1"]
    );
    assert_eq!(
        db.db
            .query_row("SELECT count(*) FROM storage_recheck", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    Ok(())
}
#[test]
fn new_chapters_are_found_in_packages_without_crawling_their_game_files() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (mut db, root) = observed_sample(tmp.path(), 1)?;
    let mut handler = initial_pass(&root, &mut db)?;
    let parent = root.join("Garden000");
    let child = parent.join("Second Chapter");
    sample_game(&child, "Another Garden", "2.0")?;
    // A folder of actual engine payload should never cause its own entry.
    sample_game(&parent.join("game/images/Fake"), "Fake", "7.0")?;
    handler.notice(
        &db,
        vec![
            PathBuf::from("Garden000/Second Chapter/Garden.exe"),
            PathBuf::from("Garden000/game/images/Fake/Garden.exe"),
        ],
    )?;
    assert_eq!(handler.candidates.len(), 2);
    assert!(handler.candidates.contains_key(&child));
    std::thread::sleep(QUIET + Duration::from_millis(100));
    finish_pass(&mut handler, &mut db)?;
    assert!(handler.settled());
    assert_eq!(handler.verified().len(), 2);
    assert!(handler.known.contains_key(&child));
    // Added while closed. A shallow sweep finds this one even without a notice.
    drop(handler);
    let side = parent.join("Third Chapter");
    sample_game(&side, "Third Garden", "3.0")?;
    let mut resumed = initial_pass(&root, &mut db)?;
    assert!(resumed.candidates.contains_key(&side));
    std::thread::sleep(QUIET + Duration::from_millis(100));
    finish_pass(&mut resumed, &mut db)?;
    assert_eq!(resumed.verified().len(), 3);
    assert!(resumed.known.contains_key(&side));
    // One rename notice covers both parent and independently playable children.
    fs::rename(parent, tmp.path().join("relocated"))?;
    resumed.notice(&db, vec![PathBuf::from("Garden000")])?;
    finish_pass(&mut resumed, &mut db)?;
    assert!(resumed.settled());
    assert!(resumed.verified().is_empty());
    assert_eq!(
        db.db.query_row(
            "SELECT count(*) FROM installation WHERE available=0",
            [],
            |r| r.get::<_, u64>(0)
        )?,
        3
    );
    assert!(tmp
        .path()
        .join("relocated/Third Chapter/Garden.exe")
        .is_file());
    Ok(())
}

#[test]
fn a_replayed_check_cannot_acknowledge_a_newer_notice() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (mut db, root) = observed_sample(tmp.path(), 1)?;
    let mut earlier = initial_pass(&root, &mut db)?;
    let mut later = initial_pass(&root, &mut db)?;
    let notice = vec![PathBuf::from("Garden000/game/options.rpy")];
    earlier.notice(&db, notice.clone())?;
    later.notice(&db, notice)?;
    assert_ne!(earlier.pending, later.pending);
    earlier.candidates.clear();
    earlier.finish_checks(&db)?;
    earlier.recall_checks(&db)?;
    assert_eq!(earlier.pending, later.pending);
    later.overflow(&db)?;
    assert!(later.pending.contains_key(""));
    drop(later);
    let again = initial_pass(&root, &mut db)?;
    assert!(again.pending.is_empty() && again.settled());
    Ok(())
}

#[test]
fn wide_extractions_resume_at_their_cursor_and_notifications_reset_it() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = directory(tmp.path())?;
    let game = root.join("Pack");
    fs::create_dir(&game)?;
    let normal = std::time::SystemTime::now() - QUIET - Duration::from_secs(1);
    for i in 0..395 {
        fs::File::create(game.join(format!("unit{i}")))?.set_modified(normal)?;
    }
    let mut s = State::new(&root);
    assert!(!s.package_ready(&game, &|| true)?);
    assert!(s.reading.contains_key(&game) && s.ready());
    s.containers.insert(root.clone());
    s.notify(vec![PathBuf::from("Pack/update.part")]);
    assert!(s.reading.is_empty() && !s.ready());
    let polls = std::cell::Cell::new(0);
    assert!(s
        .package_ready(&game, &|| {
            polls.set(polls.get() + 1);
            polls.get() < 6
        })
        .is_err());
    assert!(s.reading.is_empty());
    let mut visits = 0;
    for _ in 0..64 {
        visits += 1;
        s.candidates.remove(&game);
        if s.package_ready(&game, &|| true)? {
            break;
        }
    }
    assert!((4..64).contains(&visits));
    assert!(s.reading.is_empty() && s.candidates.is_empty());
    Ok(())
}

#[test]
fn an_abandoned_partial_download_restores_on_notice_without_spinning() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (mut db, root) = observed_sample(tmp.path(), 1)?;
    let mut h = initial_pass(&root, &mut db)?;
    let folder = root.join("Garden000");
    let marker = folder.join("payload.zip.part");
    fs::write(&marker, b"partial")?;
    h.notice(&db, vec![PathBuf::from("Garden000/payload.zip.part")])?;
    std::thread::sleep(QUIET + Duration::from_millis(100));
    finish_pass(&mut h, &mut db)?;
    assert!(h.deferred.contains(&folder) && !h.ready() && !h.settled() && h.verified().is_empty());
    assert_eq!(h.status(true), "partial");
    fs::remove_file(marker)?;
    h.notice(&db, vec![PathBuf::from("Garden000/payload.zip.part")])?;
    assert!(h.deferred.is_empty());
    finish_pass(&mut h, &mut db)?;
    assert!(h.settled());
    assert_eq!(h.verified().len(), 1);
    Ok(())
}
