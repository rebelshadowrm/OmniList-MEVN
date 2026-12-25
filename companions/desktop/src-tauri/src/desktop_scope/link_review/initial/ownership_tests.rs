use super::*;
use crate::f95_discovery::tests::{fixture, reply, submit};

pub(super) fn queued(copies: usize) -> Result<(tempfile::TempDir, Library)> {
    let (dir, mut db) = fixture(copies)?;
    let root = dir.path().join("games");
    fs::create_dir_all(&root)?;
    let root = directory(&root)?;
    db.db
        .execute("INSERT INTO root VALUES(?)", [root.to_str()])?;
    db.db.execute(
        "INSERT INTO scan_state(path,state) VALUES(?,'complete')",
        [root.to_str()],
    )?;
    for n in 0..copies {
        let id = format!("copy-{n}");
        let folder = root.join(&id);
        fs::create_dir_all(folder.join("renpy"))?;
        fs::create_dir_all(folder.join("game"))?;
        fs::write(folder.join("GardenWalk.exe"), "MZ synthetic binary")?;
        fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
        fs::write(
            folder.join("game/options.rpy"),
            "define config.name = _(\"Garden Walk\")\ndefine config.version = \"1.0\"\n",
        )?;
        let detected = engines::detect(&folder, None)?.context("missing test package")?;
        let details = json!({"engine":detected.engine,"fileIdentity":detected.file_identity,
            "launchers":detected.launchers,"fingerprint":engines::package_fingerprint(&detected)});
        db.db.execute(
            "UPDATE installation SET root=?,path=?,launcher=? WHERE id=?",
            params![
                root.to_str(),
                folder.to_str(),
                detected.launcher.as_deref().and_then(Path::to_str),
                id
            ],
        )?;
        db.db.execute(
            "UPDATE observation SET details=? WHERE installation=?",
            params![details.to_string(), id],
        )?;
    }
    for row in db.f95_queue(false)? {
        assert!(submit(&mut db, &row, reply(&row, "file_title_match"))?);
    }
    let value = json!({"visibility":"public","savedWorkRevision":1,"verifiedProviders":[],
        "media":{"id":"page","workState":"details-under-review","externalRefs":[]}});
    db.db.execute(
        "INSERT INTO companion_change VALUES('site','owner','tracking','track',7,?)",
        [value.to_string()],
    )?;
    db.db.execute_batch(
        "INSERT INTO desktop_account_media VALUES('work','page');
        INSERT INTO desktop_enrollment VALUES('work','track');",
    )?;
    Ok((dir, db))
}

#[test]
fn approval_requires_identical_account_page_revision_and_source_ownership() -> Result<()> {
    let (_dir, db) = queued(1)?;
    let view = || db.pending_discovery_preview("site", "owner");
    let before = view()?;
    assert_eq!(before["count"], 1);
    assert_eq!(before["copies"], 1);
    assert_eq!(before, view()?);
    assert_eq!(db.pending_discovery_preview("site", "other")?["count"], 0);
    let stamp = db.discovery_stamp()?;
    let discovery = db.f95_discovery()?;
    let groups =
        db.discovery_candidates(discovery["rows"].as_array().unwrap(), None, "site", "owner")?;
    let copies = &groups["314"];
    let permits = |state: Value| copies[0].binding.permits(&state);
    assert!(permits(
        json!({"state":"tracked","mediaId":"page","trackingId":"track","trackingRevision":7})
    ));
    assert!(!permits(
        json!({"state":"tracked","mediaId":"page","trackingId":"track","trackingRevision":8})
    ));
    assert!(!permits(
        json!({"state":"tracked","mediaId":"other","trackingId":"track","trackingRevision":7})
    ));
    assert!(!permits(json!({"state":"available","mediaId":"other"})));
    db.db
        .execute("UPDATE companion_change SET revision=8", [])?;
    assert_ne!(before["digest"], view()?["digest"]);
    assert_eq!(
        db.confirm_discovery("site", "owner", "314", copies, stamp, None)?,
        0
    );
    // A conflicting interest, a held edit, and a previous choice are each
    // a separate reason not to publish an automatic confirmation.
    for sql in [
        "INSERT INTO companion_interest VALUES('site','owner','F95','314','{\"conflict\":true}')",
        "INSERT INTO decision VALUES('copy-0','work')",
        "INSERT INTO desktop_link_candidate VALUES('copy-0','earlier','known-0','{\"id\":\"314\"}','manual_review',0)",
        "INSERT INTO desktop_link_candidate VALUES('copy-0','earlier','known-0','{\"id\":\"3140\"}','manual_review',1)",
        "INSERT INTO f95_confirmation VALUES('copy-0','earlier','{\"id\":\"3140\"}')",
        "UPDATE desktop_enrollment SET entity='other'",
        "UPDATE companion_change SET value=json_set(value,'$.visibility','private')",
        "UPDATE companion_change SET value=json_set(value,'$.media.externalRefs',json('[{\"provider\":\"F95\",\"externalId\":\"315\"}]'))",
        "INSERT INTO desktop_link_attempt VALUES('site','owner','314','conflict','',0,NULL,NULL)",
        "INSERT INTO desktop_link_attempt VALUES('site','owner','314','pending','',0,'held',NULL)"
    ] {
        db.db.execute_batch("SAVEPOINT blocked")?;
        db.db.execute(sql,[])?;
        assert_eq!(view()?["count"],0,"{sql}");
        db.db.execute_batch("ROLLBACK TO blocked; RELEASE blocked")?;
    }
    Ok(())
}

#[test]
fn copies_commit_atomically_and_undo_keeps_the_suggestion_held() -> Result<()> {
    let (_dir, db) = queued(2)?;
    let plan = db.f95_discovery()?;
    let groups =
        db.discovery_candidates(plan["rows"].as_array().unwrap(), None, "site", "owner")?;
    let copies = &groups["314"];
    assert_eq!(copies.len(), 2);
    db.db.execute_batch(
        "CREATE TRIGGER skip_second BEFORE INSERT ON f95_confirmation
        WHEN NEW.installation='copy-1' BEGIN SELECT RAISE(IGNORE); END;",
    )?;
    let count = |sql| -> Result<usize> { Ok(db.db.query_row(sql, [], |r| r.get(0))?) };
    assert_eq!(
        db.confirm_discovery("site", "owner", "314", copies, db.discovery_stamp()?, None)?,
        0
    );
    assert_eq!(count("SELECT count(*) FROM f95_confirmation")?, 0);
    assert_eq!(count("SELECT count(*) FROM desktop_link_candidate")?, 0);
    db.db.execute_batch("DROP TRIGGER skip_second")?;
    assert_eq!(
        db.confirm_discovery("site", "owner", "314", copies, db.discovery_stamp()?, None)?,
        2
    );
    assert_eq!(db.pending_discovery_preview("site", "owner")?["count"], 0);
    for copy in copies {
        db.f95_review_thread(
            copy.row["installation"].as_str().unwrap(),
            copy.row["evidence"].as_str().unwrap(),
            "314",
            "undo",
        )?;
    }
    assert_eq!(db.pending_discovery_preview("site", "owner")?["count"], 0);
    assert_eq!(count("SELECT count(*) FROM f95_confirmation")?, 0);
    assert_eq!(
        count("SELECT count(*) FROM desktop_link_candidate WHERE approved=0")?,
        2
    );
    assert_eq!(count("SELECT count(*) FROM save_location")?, 2);
    assert_eq!(
        count("SELECT count(*) FROM personal WHERE rating=8 AND progress='Episode 2'")?,
        1
    );
    assert_eq!(
        count("SELECT count(*) FROM desktop_account_media WHERE entity='page'")?,
        1
    );
    assert_eq!(count("SELECT count(*) FROM f95_lookup")?, 2);
    Ok(())
}


#[test]
fn verified_source_can_confirm_an_installation_with_an_unidentified_page() -> Result<()> {
    let (_dir, db) = queued(1)?;
    let source = json!({"visibility":"public","savedWorkRevision":1,"verifiedProviders":["F95"],
        "media":{"id":"canonical","workState":"identified","externalRefs":[{"provider":"F95","externalId":"314"}]}});
    db.db.execute(
        "INSERT INTO companion_change VALUES('site','owner','tracking','canonical-tracking',2,?)",
        [source.to_string()],
    )?;
    let rows = db.f95_discovery()?;
    let candidates = db.discovery_candidates(rows["rows"].as_array().unwrap(), None, "site", "owner")?;
    let copies = &candidates["314"];
    assert!(copies[0].binding.permits(
        &json!({"state":"tracked","mediaId":"canonical","trackingId":"canonical-tracking","trackingRevision":2})
    ));
    assert!(!copies[0].binding.permits(
        &json!({"state":"tracked","mediaId":"page","trackingId":"track","trackingRevision":7})
    ));
    assert_eq!(db.confirm_discovery("site","owner","314",copies,db.discovery_stamp()?,None)?,1);
    assert_eq!(db.strings("SELECT entity FROM desktop_enrollment WHERE media='work'", [])?, ["track"]);
    assert_eq!(db.pending_discovery_preview("site","owner")?["count"],0);
    Ok(())
}
