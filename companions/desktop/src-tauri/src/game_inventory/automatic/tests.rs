use super::*;

#[test]
fn free_form_version_fields_and_unconfirmed_claims_are_not_proof() {
    for value in ["v0.9b", "1.2-RC1", "2026.12.01", "1.0 (Beta 2)"] {
        assert_eq!(version(Some(value.into())).as_deref(), Some(value));
    }
    for value in [
        "",
        "1.2 password",
        "C:\\games\\2",
        "https://example.com/1",
        "2.4.zip",
        "3\nsecret",
        "1.0 abc",
    ] {
        assert!(version(Some(value.into())).is_none(), "{value}");
    }
    let reference = json!({"domain":"GAME","provider":"F95","externalId":"99531"});
    let mut row = json!({"media":{"externalRefs":[reference],"workState":"details-under-review"}});
    assert!(companion::verified_game_refs(&row).next().is_none());
    row["media"]["workState"] = json!("identified");
    assert_eq!(companion::verified_game_refs(&row).count(), 1);
    row["media"]["externalRefs"][0]["verification"] = json!("unverified");
    assert!(companion::verified_game_refs(&row).next().is_none());
    row["media"]["externalRefs"] = json!([]);
    row["sourceClaims"] =
        json!([{"provider":"F95","externalId":"99531","verification":"unverified"}]);
    assert!(companion::verified_game_refs(&row).next().is_none());
}

#[test]
fn verified_ids_and_page_completeness_are_independent() {
    let f95 = json!({"domain":"GAME","provider":"F95","externalId":"1002"});
    let mut row = json!({"media":{"externalRefs":[f95],"provisional":false,
        "workState":"details-under-review"},"verifiedProviders":["F95"]});
    let ids = |row: &Value| companion::verified_game_refs(row).collect::<Vec<_>>();
    assert_eq!(ids(&row), vec![("F95".to_owned(),"1002".to_owned())]);
    row["media"]["workState"]=json!("identified");
    row["verifiedProviders"]=json!([]);
    assert!(ids(&row).is_empty());
    row["verifiedProviders"]=json!(["F95"]);
    row["media"]["externalRefs"].as_array_mut().unwrap().push(json!({"provider":"F95","externalId":"1003"}));
    assert!(ids(&row).is_empty());
    row["sourceClaims"]=json!([{"provider":"F95","externalId":"1002","verification":"verified"}]);
    assert_eq!(ids(&row).len(),1);
    row["media"]["provisional"]=json!(true);
    assert!(ids(&row).is_empty());
}

#[test]
fn automatic_refresh_revalidates_disk_and_confirmation_without_changing_the_library() -> Result<()>
{
    let scratch = tempfile::tempdir()?;
    let profile = scratch.path().join("data");
    let db = Library::open_with_external(&profile, None)?;
    assert_eq!(db.desktop_inventory_snapshot()?["complete"], false);
    let root = scratch.path().join("games");
    let game = root.join("synthetic");
    fs::create_dir_all(&game)?;
    let launcher = game.join("game.exe");
    fs::write(&launcher, b"fixture")?;
    let root = directory(&root)?;
    let game = directory(&game)?;
    db.db
        .execute("INSERT INTO root VALUES(?)", [path_text(&root)?])?;
    db.db.execute(
        "INSERT INTO scan_state(path,state) VALUES(?,'complete')",
        [path_text(&root)?],
    )?;
    db.db
        .execute("INSERT INTO media VALUES('m','private')", [])?;
    db.db.execute(
        "INSERT INTO installation VALUES('installed','m',?,?,'private','2.1',?,1)",
        params![path_text(&game)?, path_text(&root)?, path_text(&launcher)?],
    )?;
    db.db.execute(
        "INSERT INTO observation VALUES('installed',?)",
        [json!({"fileIdentity":{"title":"synthetic"}}).to_string()],
    )?;
    let discovery = db.f95_discovery()?;
    let evidence = discovery["rows"][0]["evidence"].as_str().unwrap();
    let thread = json!({"id":"99531","title":"private","creator":"private"});
    db.db.execute(
        "INSERT INTO f95_lookup VALUES('installed',?,?)",
        params![
            evidence,
            json!({"reason":"file_title_match","thread":thread,"queries":[],"candidates":[]})
                .to_string()
        ],
    )?;
    let weak = db.desktop_inventory_snapshot()?;
    assert_eq!(weak["records"], json!([]));
    assert_eq!(weak["complete"], false);
    db.db.execute(
        "INSERT INTO f95_confirmation VALUES('installed',?,?)",
        params![evidence, thread.to_string()],
    )?;
    db.db.execute("INSERT INTO session(id,installation,state,seconds) VALUES('test','installed','process tree exited',5)",[])?;
    let before = db.db.total_changes();
    let current = db.desktop_inventory_snapshot()?;
    assert_eq!(
        current["records"],
        json!([{"externalId":"99531","installed":true,
        "played":true,"saveOnly":false,"ambiguous":false,"version":"2.1"}])
    );
    assert_eq!(current["complete"], true);
    assert_eq!(
        db.exact_local_threads()?.get("99531").map(String::as_str),
        Some("m")
    );
    assert_eq!(db.db.total_changes(), before);
    drop(db);
    let db = Library::open_with_external(&profile, None)?;
    assert_eq!(
        db.desktop_inventory_snapshot()?["records"],
        current["records"]
    );
    db.db.execute("UPDATE scan_state SET state='partial'", [])?;
    assert_eq!(db.desktop_inventory_snapshot()?["complete"], false);
    db.db.execute(
        "UPDATE scan_state SET state='complete',scanned='2000-01-01 00:00:00'",
        [],
    )?;
    assert_eq!(db.desktop_inventory_snapshot()?["complete"], false);
    db.db.execute("INSERT INTO progress_record(media,state,played_version,followed) VALUES('m','completed','0.9',0)",[])?;
    db.db.execute("UPDATE installation SET available=0", [])?;
    let history = db.desktop_inventory_snapshot()?;
    assert_eq!(history["records"][0]["installed"], false);
    assert_eq!(history["records"][0]["playedStatus"], "completed");
    assert_eq!(history["records"][0]["playedVersion"], "0.9");
    assert!(history["records"][0].get("playedAt").is_none());
    db.db.execute("UPDATE installation SET available=1", [])?;
    db.db
        .execute("UPDATE installation SET launcher='missing.exe'", [])?;
    assert_eq!(db.desktop_inventory_snapshot()?["records"], json!([]));
    db.db.execute(
        "INSERT INTO provider_ref VALUES('GAME','F95','99531','m')",
        [],
    )?;
    let missing = db.desktop_inventory_snapshot()?;
    assert_eq!(missing["records"][0]["installed"], false);
    assert_eq!(missing["records"][0]["played"], true);
    assert_eq!(missing["complete"], false);
    Ok(())
}

#[test]
fn collisions_partial_coverage_and_copy_versions_are_conservative() -> Result<()> {
    let mut works = Works::new();
    let first = works.entry("private-1".into()).or_default();
    first.threads.insert("99103".into());
    first.versions.insert(Some("1.0".into()));
    first.versions.insert(Some("1.1".into()));
    let different = snapshot(&works, true)?;
    assert_eq!(different["records"][0]["installed"], true);
    assert!(different["records"][0].get("version").is_none());
    let second = works.entry("private-2".into()).or_default();
    second.threads.insert("99103".into());
    second.played = true;
    second.played_version = Some("0.9".into());
    let collision = snapshot(&works, true)?;
    assert_eq!(collision["complete"], false);
    assert_eq!(collision["records"][0]["ambiguous"], true);
    assert!(collision["records"][0].get("playedVersion").is_none());
    for (key, state) in [("private-1", "completed"), ("private-2", "playing")] {
        let work = works.get_mut(key).unwrap();
        work.confirmed_copies.insert(key.to_owned());
        work.played = true;
        work.played_status = Some(state);
    }
    let status_collision = snapshot(&works, true)?;
    assert_eq!(status_collision["records"][0]["ambiguous"], true);
    assert!(status_collision["records"][0].get("playedStatus").is_none());
    for id in 1..=MAX_RECORDS {
        let w = works.entry(format!("private-item-{id}")).or_default();
        w.threads.insert(id.to_string());
        w.versions.insert(Some("1.0".into()));
    }
    let overflow = snapshot(&works, true)?;
    assert_eq!(overflow["records"].as_array().unwrap().len(), MAX_RECORDS);
    assert_eq!(overflow["complete"], false);
    assert!(serde_json::to_vec(&overflow)?.len() <= MAX_BYTES);
    Ok(())
}

#[test]
fn targeted_verification_keeps_shared_owners_and_checks_only_the_requested_work() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let db = Library::open_with_external(&tmp.path().join("db"), None)?;
    let mut paths = Vec::new();
    for id in ["primary", "other-copy", "different"] {
        let root = tmp.path().join(id);
        let folder = root.join("Game");
        fs::create_dir_all(&folder)?;
        let exe = folder.join("run.exe");
        fs::write(&exe, b"synthetic")?;
        paths.push(exe.clone());
        let root = path_text(&directory(&root)?)?.to_owned();
        db.db.execute("INSERT INTO root VALUES(?)", [&root])?;
        db.db.execute("INSERT INTO scan_state(path,state) VALUES(?,'complete')", [&root])?;
        db.db.execute("INSERT INTO media VALUES(?,'One')", [id])?;
        db.db.execute("INSERT INTO installation VALUES(?1,?1,?2,?3,'One','2.1',?4,1)",
            params![id, path_text(&directory(&folder)?)?, root, path_text(&exe)?])?;
        db.db.execute("INSERT INTO observation VALUES(?,?)",
            params![id, json!({"fileIdentity":{"title":"One"}}).to_string()])?;
    }
    let discovery = db.f95_discovery()?;
    for row in discovery["rows"].as_array().unwrap() {
        let k = if row["installation"]=="different" {"95521"} else {"95520"};
        db.db.execute("INSERT INTO f95_confirmation VALUES(?,?,?)",
            params![row["installation"].as_str(),row["evidence"].as_str(),
                json!({"id":k,"title":"One","creator":"Test"}).to_string()])?;
    }
    let selected = BTreeSet::from(["primary".to_owned()]);
    let (works, complete) = db.observe_inventory(false,false,Some(&selected))?;
    assert!(!complete);
    assert_eq!(works["other-copy"].current.len(),1);
    assert_eq!(works["primary"].current.len(),1);
    assert!(works["different"].current.is_empty());
    assert!(works["different"].threads.contains("95521"));
    fs::remove_file(&paths[1])?;
    let checked = db.installed_selection(&selected)?;
    assert!(checked["other-copy"].current.is_empty());
    assert_eq!(checked["primary"].current.len(),1);
    assert_eq!(db.inventory_observations(false)?.0["different"].current.len(),1);
    Ok(())
}

#[test]
fn changed_folder_and_selected_launcher_cannot_publish_a_stale_provider() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("games");
    let path = root.join("Copy");
    let executable =
        |stem: &str| Path::new(stem).with_extension(if cfg!(windows) { "exe" } else { "sh" });
    let setup = |title: &str| -> Result<()> {
        fs::create_dir_all(path.join("game/saves"))?;
        fs::create_dir_all(path.join("renpy"))?;
        fs::write(path.join("renpy/bootstrap.py"), "# fixture")?;
        fs::write(path.join(executable("Game")), "fixture")?;
        fs::write(path.join("Game.py"), "# primary")?;
        fs::write(path.join(executable("Alternate")), "alternate")?;
        fs::write(
            path.join("game/options.rpy"),
            format!("define config.name = '{title}'\ndefine config.version = '1.0'"),
        )?;
        Ok(())
    };
    setup("Original")?;
    let mut db = Library::open_with_external(&tmp.path().join("profile"), None)?;
    db.execute(Request::Register { path: root })?;
    db.execute(Request::Scan)?;
    let alternate = directory(&path)?.join(executable("Alternate"));
    db.db.execute(
        "INSERT INTO preference(installation,launcher) SELECT id,? FROM installation",
        [path_text(&alternate)?],
    )?;
    db.db.execute(
        "INSERT INTO provider_ref SELECT 'GAME','F95','99771',media_id FROM installation",
        [],
    )?;
    db.scoped = true;
    let media = db
        .strings("SELECT media_id FROM installation", [])?
        .remove(0);
    let selected = BTreeSet::from([media.clone()]);
    let verified = |db: &Library, current: bool| -> Result<()> {
        let before = db.db.total_changes();
        let works = db.installed_selection(&selected)?;
        assert_eq!(!works[&media].current.is_empty(), current);
        let snapshot = db.desktop_inventory_snapshot()?;
        if current {
            assert_eq!(snapshot["records"][0]["installed"], true, "{snapshot}");
            assert_eq!(snapshot["records"][0]["version"], "1.0");
        } else {
            assert_eq!(snapshot["complete"], false, "{snapshot}");
            assert_eq!(snapshot["records"], json!([]), "{snapshot}");
        }
        assert_eq!(db.db.total_changes(), before);
        Ok(())
    };
    verified(&db, true)?;
    // The directory and both launcher identities still match after this edit.
    fs::write(
        path.join("game/options.rpy"),
        "define config.name = 'Original'\ndefine config.version = '1.0'\n# changed release",
    )?;
    verified(&db, false)?;
    db.execute(Request::Scan)?;
    verified(&db, true)?;
    // A non-default launcher is changed in place without replacing the folder.
    fs::write(&alternate, "other executable")?;
    verified(&db, false)?;
    fs::rename(&path, tmp.path().join("held"))?;
    setup("Other game")?;
    fs::write(path.join("game/saves/1-1-LT1.save"), "fixture")?;
    verified(&db, false)?;
    // Independent saves remain visible even when the replacement cannot be used.
    let external = tmp.path().join("RenPy");
    fs::create_dir(&external)?;
    fs::write(external.join("1-2-LT1.save"), "fixture")?;
    db.db.execute(
        "INSERT INTO manual_save SELECT id,? FROM installation",
        [path_text(&external)?],
    )?;
    let snapshot = db.desktop_inventory_snapshot()?;
    assert_eq!(snapshot["records"][0]["installed"], false, "{snapshot}");
    assert_eq!(snapshot["records"][0]["saveOnly"], true, "{snapshot}");
    Ok(())
}
