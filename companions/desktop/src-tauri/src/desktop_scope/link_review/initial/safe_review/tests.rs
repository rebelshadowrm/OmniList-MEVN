use super::super::ownership_tests::queued;
use super::*;

fn no_check(_: &str, _: &str, _: &str) -> Result<VerificationBatch> {
    panic!("no verification was expected")
}

#[test]
fn authentication_scope_receipt_and_reservations_survive_interruption() -> Result<()> {
    let (dir, mut db) = queued(2)?;
    let request = serde_json::from_value(json!({"op":"desktop_link_safe","mode":"preview"}))?;
    assert!(db.execute(request).is_err());
    assert!(db.safe_matches("preview", None, None).is_err());
    let view = db.run_review("site", "owner", "preview", None, None, no_check)?;
    assert_eq!(
        (view["count"].as_u64(), view["copies"].as_u64()),
        (Some(1), Some(2))
    );
    assert!(db
        .run_review("site", "owner", "apply", Some("wrong"), None, no_check)
        .is_err());
    let digest = view["digest"].as_str();
    assert!(db
        .run_review("site", "other", "apply", digest, None, no_check)
        .is_err());
    db.db
        .execute("UPDATE companion_change SET revision=8", [])?;
    assert!(db
        .run_review("site", "owner", "apply", digest, None, no_check)
        .is_err());
    db.db
        .execute("UPDATE companion_change SET revision=7", [])?;
    let denied = db.run_review("site", "owner", "apply", digest, None, |_, _, _| {
        anyhow::bail!("simulated interruption")
    });
    assert!(denied.is_err());
    drop(db);
    let db = Library::open_with_external(dir.path(), None)?;
    let resumed = db.run_review("site", "owner", "preview", None, None, no_check)?;
    assert_eq!(resumed["pending"], 1);
    let receipt = resumed["receipt"].as_str();
    assert!(receipt.is_some());
    assert!(db
        .run_review("site", "other", "resume", None, receipt, no_check)
        .is_err());
    assert!(db
        .run_review("site", "other", "undo", None, receipt, no_check)
        .is_err());
    assert!(db
        .run_review("site", "owner", "apply", digest, None, no_check)
        .is_err());
    assert!(!db.reservation_permits("site", "owner", "314", None)?);
    assert!(db.reservation_permits("site", "owner", "314", receipt)?);
    assert_eq!(db.reserved_ids("site", "owner", None)?, vec!["314"]);
    assert!(db.reserved_ids("site", "owner", receipt)?.is_empty());
    let blocked = db.run_review("site", "owner", "resume", None, receipt, |id, key, _| {
        Ok(VerificationBatch {
            cooldown_ms: millis() + 45000,
            queue: vec![(id.to_owned(), key.to_owned())],
            ..Default::default()
        })
    })?;
    assert!(blocked["retryAt"].as_f64().unwrap() > requests::now() as f64 + 30.);
    assert_eq!(
        db.run_review("site", "owner", "resume", None, receipt, no_check)?,
        blocked
    );
    assert_eq!(
        db.run_review("site", "owner", "undo", None, receipt, no_check)?["cancelled"],
        1
    );
    assert!(db.reservation_permits("site", "owner", "314", None)?);
    assert_eq!(
        db.run_review("site", "owner", "preview", None, None, no_check)?,
        view
    );
    Ok(())
}

#[cfg(windows)]
fn games() -> Result<(tempfile::TempDir, Library)> {
    // A real package scan on a private synthetic tree. The executable is never run.
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("games");
    for (name, version) in [
        ("Garden Lanterns", "0.8.3"),
        ("Garden Lanterns", "0.8.4"),
        ("River Harbor", "1.0.0"),
    ] {
        let folder = root.join(format!("{name}-{version}-pc"));
        fs::create_dir_all(folder.join("renpy"))?;
        fs::write(folder.join("renpy/bootstrap.py"), "# fixture")?;
        fs::create_dir_all(folder.join("game"))?;
        fs::write(
            folder.join("game/options.rpy"),
            format!("define config.name = _(\"{name}\")\ndefine config.version = \"{version}\"\n"),
        )?;
        fs::copy(
            PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/hostname.exe"),
            folder.join(format!("{name}.exe")),
        )?;
    }
    let mut db = Library::open_with_external(&dir.path().join("data"), None)?;
    db.execute(serde_json::from_value(
        json!({"op":"register","path":root}),
    )?)?;
    db.scan()?;
    let discovery = db.f95_discovery()?;
    let rows = discovery["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    let mut first = None;
    let catalog = rusqlite::Connection::open(db.home.join("f95-catalogue.sqlite3"))?;
    catalog.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
        CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    for row in rows {
        let title = row["title"].as_str().unwrap();
        let river = title == "River Harbor";
        let id = if river { "555" } else { "314" };
        let install = row["installation"].as_str().unwrap();
        if !river {
            let group = first.get_or_insert_with(|| row["media"].as_str().unwrap().to_owned());
            db.db.execute(
                "UPDATE installation SET media_id=? WHERE id=?",
                params![group.as_str(), install],
            )?;
        }
        let thread = json!({"id":id,"title":title,"creator":"Green Studio"});
        let decision = json!({"reason":if river{"no_title_candidate"}else{"file_title_match"},
            "thread":(!river).then_some(&thread),"failure":null,"candidates":[thread],
            "queries":[{"field":"search","term":title,"limited":false,"pages":1,"results":1}]});
        db.db.execute(
            "INSERT INTO f95_lookup VALUES(?,?,?)",
            params![install, row["evidence"].as_str(), decision.to_string()],
        )?;
        db.db.execute(
            "INSERT OR IGNORE INTO save_location VALUES(?,?)",
            params![install, format!("save-{install}")],
        )?;
        if river {
            let mut listing = thread;
            listing["prefixes"] = json!(["7"]);
            listing["tags"] = json!(["Story", "Adventure"]);
            catalog.execute(
                "INSERT INTO listing VALUES('555','River Harbor','riverharbor',?,unixepoch())",
                [listing.to_string()],
            )?;
            let key = Sha256::digest(
                b"/sam/latest_alpha/latest_data.php:games:likes:15:search:river harbor",
            );
            catalog.execute(
                "INSERT INTO receipt VALUES(?, '[\"555\"]',1,(SELECT max(seen) FROM listing))",
                [&key[..]],
            )?;
        }
    }
    db.db.execute(
        "INSERT INTO personal VALUES(?,8,'Playing','Chapter 2')",
        [first.unwrap()],
    )?;
    Ok((dir, db))
}

#[cfg(windows)]
fn account_fixture(db: &Library, id: &str, snapshot: &str, job: &str) -> Result<VerificationBatch> {
    // The synthetic response supplies only the independent page evidence. All
    // selection, live file checks, confirmation and receipt code is shared.
    let stamp = db.discovery_stamp()?;
    let discovery = db.review_discovery("site", "owner", true, Some(id))?;
    let groups = db.discovery_candidates(
        discovery["rows"].as_array().unwrap(),
        Some(id),
        "site",
        "owner",
    )?;
    let Some(copies) = groups.get(id) else {
        return Ok(VerificationBatch::default());
    };
    let title = if id == "314" {
        "Garden Lanterns"
    } else {
        "River Harbor"
    };
    let page = json!({"state":"available","title":title,"creator":"Green Studio"});
    let matched = history_migration::digest(copies)? == snapshot
        && copies.iter().all(|copy| copy.binding.permits(&page))
        && matches_listing(copies, &page["title"], &page["creator"])
        && db.verified_files(copies);
    assert!(!matches_listing(
        copies,
        &json!("Different Edition"),
        &page["creator"]
    ));
    assert!(!matches_listing(
        copies,
        &page["title"],
        &json!("Another publisher")
    ));
    let confirmed = if matched {
        db.confirm_discovery("site", "owner", id, copies, stamp, Some(job))?
    } else {
        0
    };
    Ok(VerificationBatch {
        confirmed,
        ..Default::default()
    })
}

#[cfg(windows)]
fn preservation(db: &Library) -> Result<Vec<String>> {
    db.strings("SELECT body FROM (
       SELECT json_array('personal',media_id,rating,status,progress) body FROM personal
       UNION ALL SELECT json_array('save',installation,path) FROM save_location
       UNION ALL SELECT json_array('lookup',installation,evidence,decision) FROM f95_lookup
       UNION ALL SELECT json_array('install',id,media_id,path,launcher,version) FROM installation
       UNION ALL SELECT json_array('choices',installation,launcher,version,post_backup) FROM preference)
       ORDER BY body",[])
}

#[cfg(windows)]
#[test]
fn signed_group_and_cached_proposal_resume_then_undo_without_changing_searches_or_files(
) -> Result<()> {
    let (dir, db) = games()?;
    let before = preservation(&db)?;
    let plan = db.run_review("site", "owner", "preview", None, None, no_check)?;
    assert_eq!(plan["copies"], 3, "{plan}");
    assert_eq!(plan["count"], 2);
    assert_eq!(plan["candidates"][0]["thread"], "314");
    assert_eq!(plan["candidates"][1]["thread"], "555");
    assert_eq!(before, preservation(&db)?);
    let first = db.run_review(
        "site",
        "owner",
        "apply",
        plan["digest"].as_str(),
        None,
        |id, key, job| account_fixture(&db, id, key, job),
    )?;
    assert_eq!(first["pending"], 1);
    assert_eq!(first["confirmed"], 2, "{first}");
    drop(db);
    let db = Library::open_with_external(&dir.path().join("data"), None)?;
    assert_eq!(db.review_state("site", "owner")?, first);
    let receipt = first["receipt"].as_str();
    let done = db.run_review("site", "owner", "resume", None, receipt, |id, key, job| {
        account_fixture(&db, id, key, job)
    })?;
    assert_eq!(done["pending"], 0);
    assert_eq!(done["confirmed"], 3, "{done}");
    assert_eq!(db.exact_installation_threads()?.len(), 3);
    assert_eq!(
        db.strings(
            "SELECT json_extract(thread,'$.tags[1]') FROM f95_confirmation
        WHERE json_extract(thread,'$.id')='555'",
            []
        )?,
        vec!["Adventure"]
    );
    assert_eq!(
        db.run_review("site", "owner", "resume", None, receipt, no_check)?,
        done
    );
    let next = db.review_state("site", "owner")?;
    assert_eq!(next["count"], 0);
    assert_eq!(next["undoCount"], 3);
    assert_eq!(next["undoReceipt"].as_str(), receipt);
    assert_eq!(before, preservation(&db)?);
    assert_eq!(
        db.strings("SELECT installation FROM f95_confirmation", [])?
            .len(),
        3
    );
    let restored = db.run_review("site", "owner", "undo", None, receipt, no_check)?;
    assert_eq!(restored["undone"], 3, "{restored}");
    assert_eq!(db.review_state("site", "owner")?["count"], 0);
    assert!(db
        .strings("SELECT installation FROM f95_confirmation", [])?
        .is_empty());
    assert_eq!(
        db.strings(
            "SELECT installation FROM desktop_link_candidate WHERE approved=0",
            []
        )?
        .len(),
        3
    );
    assert_eq!(
        db.run_review("site", "owner", "undo", None, receipt, no_check)?["undone"],
        0
    );
    assert_eq!(before, preservation(&db)?);
    Ok(())
}
#[cfg(windows)]
#[test]
fn stale_candidate_file_or_catalogue_is_held_without_a_partial_group() -> Result<()> {
    let (dir, db) = games()?;
    let view = db.review_state("site", "owner")?;
    let check = |id: &str, snapshot: &str, job: &str| account_fixture(&db, id, snapshot, job);
    let stale = dir
        .path()
        .join("games/Garden Lanterns-0.8.3-pc/game/options.rpy");
    let old = fs::read(&stale)?;
    let other = "define config.name = _(\"A Different Game\")\n";
    fs::write(&stale, other)?;
    let blocked = db.review_state("site", "owner")?;
    assert_eq!(blocked["count"], 1);
    assert_eq!(blocked["holds"][0]["thread"], "314");
    assert!(db
        .run_review(
            "site",
            "owner",
            "apply",
            view["digest"].as_str(),
            None,
            no_check
        )
        .is_err());
    fs::write(&stale, old)?;
    let refreshed = db.review_state("site", "owner")?;
    assert_eq!(refreshed["count"], 2);
    let result = db.run_review(
        "site",
        "owner",
        "apply",
        refreshed["digest"].as_str(),
        None,
        |id, key, job| {
            fs::write(&stale, other)?;
            check(id, key, job)
        },
    )?;
    assert_eq!(result["held"], 1);
    assert_eq!(result["confirmed"], 0);
    let receipt = result["receipt"].as_str();
    let catalog = rusqlite::Connection::open(db.home.join("f95-catalogue.sqlite3"))?;
    catalog.execute("UPDATE receipt SET ids='[\"555\",\"556\"]'", [])?;
    let finished = db.run_review("site", "owner", "resume", None, receipt, check)?;
    assert_eq!(finished["held"], 2);
    assert_eq!(finished["confirmed"], 0);
    assert!(db.exact_installation_threads()?.is_empty());
    assert!(db
        .strings("SELECT installation FROM desktop_link_candidate", [])?
        .is_empty());
    Ok(())
}

#[cfg(windows)]
#[test]
fn interruption_at_receipt_commit_rolls_back_all_copies_and_undo_keeps_later_choices() -> Result<()>
{
    let (_dir, db) = games()?;
    let view = db.review_state("site", "owner")?;
    let check = |id: &str, snapshot: &str, job: &str| account_fixture(&db, id, snapshot, job);
    db.db.execute_batch(
        "CREATE TRIGGER drop_receipt BEFORE UPDATE OF state ON desktop_safe_match
        WHEN NEW.state='linked' BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
    )?;
    assert!(db
        .run_review(
            "site",
            "owner",
            "apply",
            view["digest"].as_str(),
            None,
            check
        )
        .is_err());
    assert!(db.exact_installation_threads()?.is_empty());
    assert!(db
        .strings("SELECT installation FROM desktop_link_candidate", [])?
        .is_empty());
    db.db.execute_batch("DROP TRIGGER drop_receipt")?;
    let paused = db.review_state("site", "owner")?;
    assert_eq!(paused["pending"], 2);
    let receipt = paused["receipt"].as_str();
    let first = db.run_review("site", "owner", "resume", None, receipt, check)?;
    assert_eq!(first["confirmed"], 2);
    let completed = db.run_review("site", "owner", "resume", None, receipt, check)?;
    assert_eq!(completed["confirmed"], 3);
    let edited = view["candidates"][0]["installations"][0]["installation"].as_str();
    db.db.execute(
        "UPDATE desktop_link_candidate SET reason='manual_review' WHERE installation=?",
        [edited],
    )?;
    db.db
        .execute("UPDATE personal SET rating=9,progress='Chapter 3'", [])?;
    let before = preservation(&db)?;
    let undo = db.run_review("site", "owner", "undo", None, receipt, no_check)?;
    assert_eq!(undo["protected"], 2);
    assert_eq!(undo["undone"], 1);
    assert_eq!(db.exact_installation_threads()?.len(), 2);
    assert_eq!(before, preservation(&db)?);
    assert_eq!(
        db.strings(
            "SELECT reason FROM desktop_link_candidate WHERE installation=?",
            [edited]
        )?,
        vec!["manual_review"]
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn undo_restores_existing_same_id_decision_and_rejects_the_new_one() -> Result<()> {
    let (_dir, db) = games()?;
    let draft = db.review_state("site", "owner")?;
    let install = draft["candidates"][0]["installations"][0]["installation"].as_str();
    db.db.execute("INSERT INTO desktop_link_candidate VALUES(?,'earlier','prior fingerprint',?,'manual_review',1)",
        params![install,json!({"id":"314","title":"Earlier metadata","creator":"Green Studio"}).to_string()])?;
    let original = || {
        db.strings(
            "SELECT json_array(evidence,fingerprint,thread,reason,approved)
        FROM desktop_link_candidate WHERE installation=?",
            [install],
        )
    };
    let saved = original()?;
    let plan = db.review_state("site", "owner")?;
    assert_eq!(plan["copies"], 3);
    assert_ne!(draft["digest"], plan["digest"]);
    assert!(db
        .run_review(
            "site",
            "owner",
            "apply",
            draft["digest"].as_str(),
            None,
            no_check
        )
        .is_err());
    let job = db.run_review(
        "site",
        "owner",
        "apply",
        plan["digest"].as_str(),
        None,
        |id, snapshot, job| account_fixture(&db, id, snapshot, job),
    )?;
    assert_eq!(job["confirmed"], 2);
    assert_ne!(original()?, saved);
    let restored = db.run_review(
        "site",
        "owner",
        "undo",
        None,
        job["receipt"].as_str(),
        no_check,
    )?;
    assert_eq!(restored["undone"], 2);
    assert_eq!(restored["cancelled"], 1);
    assert_eq!(original()?, saved);
    assert!(db.exact_installation_threads()?.is_empty());
    Ok(())
}
#[cfg(windows)]
#[test]
fn known_provider_disagreement_is_held_before_the_next_lookup() -> Result<()> {
    let (dir, db) = games()?;
    let account = catalog::Account {
        origin: catalog::origin("https://fixture.invalid/")?,
        id: "owner".into(),
        name: String::new(),
        generation: String::new(),
        access: String::new(),
        refresh: String::new(),
        device: None,
    };
    let origin = account.origin.as_str();
    let discovery = db.review_discovery(origin, "owner", true, Some("314"))?;
    let groups = db.discovery_candidates(
        discovery["rows"].as_array().unwrap(),
        Some("314"),
        origin,
        "owner",
    )?;
    let copies = &groups["314"];
    let page = json!({"thread":"314","state":"missing","cachedProvider":{"externalId":"314","title":"Wrong Work","developer":"Green Studio"}});
    let (title, credit) = cached_identity(&page, "314").unwrap();
    assert!(!matches_listing(copies, title, credit));
    db.hold_mismatch(&account, "314", copies)?;
    let snapshot = history_migration::digest(copies)?;
    assert!(db
        .ineligible_match(origin, "owner", "314", &snapshot, copies)?
        .is_some());
    let held = db.pending_discovery_preview(origin, "owner")?;
    assert_eq!(held["count"], 1);
    assert_eq!(held["holds"][0]["thread"], "314");
    assert!(held["holds"][0]["reason"]
        .as_str()
        .unwrap()
        .contains("different title"));
    assert!(db.link_attempt(&account, "314")?.is_null());
    drop(db);
    let db = Library::open_with_external(&dir.path().join("data"), None)?;
    assert_eq!(db.pending_discovery_preview(origin, "owner")?, held);
    db.db.execute_batch(
        "SAVEPOINT changed;
        UPDATE f95_lookup SET decision=json_set(decision,'$.queries[0].term','GardenLanterns')
        WHERE json_extract(decision,'$.thread.id')='314';",
    )?;
    assert_eq!(db.pending_discovery_preview(origin, "owner")?["count"], 2);
    db.db
        .execute_batch("ROLLBACK TO changed; RELEASE changed")?;
    assert_eq!(db.pending_discovery_preview(origin, "owner")?, held);
    db.db.execute(
        "UPDATE desktop_link_attempt SET retry_at=0 WHERE state='mismatch'",
        [],
    )?;
    assert_eq!(db.pending_discovery_preview(origin, "owner")?["count"], 2);
    Ok(())
}
