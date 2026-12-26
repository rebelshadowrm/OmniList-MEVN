use super::*;

pub(crate) fn fixture(copies: usize) -> Result<(tempfile::TempDir, Library)> {
    let dir = tempfile::tempdir()?;
    let db = Library::open_with_external(dir.path(), None)?;
    db.db.execute_batch(
        "INSERT INTO root VALUES('games');
         INSERT INTO scan_state(path,state) VALUES('games','complete');
         INSERT INTO media VALUES('work','Garden Walk');
         INSERT INTO personal VALUES('work',8,'Playing','Episode 2');",
    )?;
    for n in 0..copies {
        let id = format!("copy-{n}");
        let details = json!({
            "engine":"Ren'Py","fingerprint":format!("known-{n}"),
            "fileIdentity":{"title":"Garden Walk","creator":"Green Games","conflictingTitles":[],"hints":["Garden Walk"]}
        });
        db.db.execute("INSERT INTO installation VALUES(?,'work',?,'games','Garden Walk','1.0','GardenWalk.exe',1)",
            params![id,format!("games/{id}")])?;
        db.db.execute(
            "INSERT INTO observation VALUES(?,?)",
            params![id, details.to_string()],
        )?;
        db.db.execute(
            "INSERT INTO save_location VALUES(?,?)",
            params![id, format!("saves/{id}")],
        )?;
    }
    Ok((dir, db))
}

pub(crate) fn reply(row: &Installation, kind: &str) -> Value {
    let first = json!({"id":"314","title":"Garden Walk","creator":"Green Games"});
    json!({
        "reason":kind,"thread":(kind=="file_title_match").then_some(&first),
        "candidates":[first],"failure":null,
        "queries":[{"field":"search","term":"Garden Walk","limited":false,"pages":1,"results":1}],
        "lookupStamp":row.lookup_stamp,"replyReceipt":row.reply_receipt
    })
}

pub(crate) fn submit(db: &mut Library, row: &Installation, response: Value) -> Result<bool> {
    db.f95_record(
        &row.installation,
        &row.evidence,
        &serde_json::from_value(response)?,
    )
}

#[test]
fn compare_full_titles_without_promoting_sequels_or_keyword_hits() -> Result<()> {
    let (_dir, db) = fixture(1)?;
    let mut row = db.f95_queue(false)?.remove(0);
    row.title = "InternalProject".into();
    row.file_identity = json!({});
    row.path = "games/Garden Walk Week 2-0.9-pc".into();
    let mut answer = reply(&row, "competing_threads");
    answer["candidates"] = json!([
        {"id":"314","title":"Garden Walk","creator":"Green Games"},
        {"id":"315","title":"Garden Walk 2","creator":"Green Games"},
        {"id":"316","title":"Garden Walk","creator":"Other Studio"},
        {"id":"317","title":"Through the Garden","creator":"Another Studio"}
    ]);
    let decision: Decision = serde_json::from_value(answer)?;
    assert_eq!(decision.choices(&row), BTreeSet::from(["314","316"]));
    row.path = "games/Garden Walk 2-0.9-pc".into();
    assert_eq!(decision.choices(&row), BTreeSet::from(["315"]));
    assert_eq!(decision.review_list().len(), 4);
    Ok(())
}

#[test]
fn typed_project_prefix_never_discloses_a_namespace() {
    let mut details = json!({"engine":"Ren'Py","namespaceSource":"RPA options.rpy",
        "namespace":"MyGardenWalk-1678952031",
        "fileIdentity":{"title":"Garden Walk","hints":["GardenWalk"],"conflictingTitles":[]}});
    assert_eq!(retry::prefix(&details), Some("My"));
    for name in [
        "PrivateGardenWalk-1678952031",
        "MyGardenWalk-abc",
        "MyGardenWalk2-1678952031",
        "MyGardenWalk-42",
    ] {
        details["namespace"] = json!(name);
        assert_eq!(retry::prefix(&details), None);
    }
    details["namespace"] = json!("TheGardenWalk-1678952031");
    details["fileIdentity"]["hints"] = json!(["Unrelated"]);
    assert_eq!(retry::prefix(&details), None);
}

#[test]
fn completed_search_stays_completed_across_reopen_and_one_resolver_upgrade() -> Result<()> {
    let (dir, mut db) = fixture(1)?;
    db.db.execute("UPDATE installation SET title='Garden Walk Week 1'", [])?;
    let row = db.f95_queue(false)?.remove(0);
    assert!(submit(&mut db, &row, reply(&row, "no_title_candidate"))?);
    drop(db);
    let mut db = Library::open_with_external(dir.path(), None)?;
    assert!(db.f95_queue(false)?.is_empty());
    assert_eq!(db.f95_queue(true)?.len(), 1);
    db.db
        .execute("UPDATE f95_search_checkpoint SET resolver=resolver-1", [])?;
    let updated = db.f95_queue(false)?.remove(0);
    assert!(updated.cache_replay);
    let late = db.f95_queue(false)?.remove(0);
    assert!(submit(
        &mut db,
        &updated,
        reply(&updated, "no_title_candidate")
    )?);
    assert!(!submit(&mut db, &late, reply(&late, "file_title_match"))?);
    assert!(db.f95_queue(false)?.is_empty());
    db.db
        .execute("UPDATE installation SET title='Garden Walk Chapter 2'", [])?;
    assert_eq!(db.f95_queue(false)?.len(), 1);
    assert!(!submit(
        &mut db,
        &updated,
        reply(&updated, "file_title_match")
    )?);
    Ok(())
}

#[test]
fn undo_without_an_automatic_winner_survives_a_spelling_change_and_late_worker() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    db.f95_review_thread(&row.installation, &row.evidence, "314", "confirm")?;
    db.f95_review_thread(&row.installation, &row.evidence, "314", "undo")?;
    assert!(!submit(&mut db, &row, reply(&row, "file_title_match"))?);
    db.db
        .execute("UPDATE installation SET title='GardenWalk'", [])?;
    assert!(db.f95_queue(false)?.is_empty());
    assert!(db.f95_queue(true)?.is_empty());
    let changed = db.f95_discovery()?["rows"][0].clone();
    db.f95_review_thread(
        &row.installation,
        changed["evidence"].as_str().unwrap(),
        "315",
        "confirm",
    )?;
    assert_eq!(db.f95_discovery()?["rows"][0]["thread"]["id"], "315");
    Ok(())
}

#[test]
fn preserve_an_existing_winner_and_allow_only_that_jobs_tie_revision() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let other = db.f95_queue(false)?.remove(0);
    assert!(submit(&mut db, &row, reply(&row, "file_title_match"))?);
    let mut late = reply(&other, "competing_threads");
    late["lookupStamp"] = json!("revision");
    assert!(!submit(&mut db, &other, late)?);
    let mut wrong = reply(&row, "file_title_match");
    wrong["lookupStamp"] = json!("revision");
    wrong["thread"]["id"] = json!("315");
    assert!(!submit(&mut db, &row, wrong)?);
    assert_eq!(db.f95_discovery()?["rows"][0]["thread"]["id"], "314");
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    assert!(submit(&mut db, &row, reply(&row, "file_title_match"))?);
    let mut tie = reply(&row, "competing_threads");
    tie["lookupStamp"] = json!("revision");
    tie["candidates"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"315","title":"Garden Walk","creator":"Different"}));
    assert!(submit(&mut db, &row, tie.clone())?);
    assert!(!submit(&mut db, &row, tie)?);
    assert_eq!(
        db.f95_discovery()?["rows"][0]["reason"],
        "competing_threads"
    );
    Ok(())
}

#[test]
fn provider_cooldown_survives_restart_and_retries_are_bounded_per_row() -> Result<()> {
    let (dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let mut failed = reply(&row, "lookup_incomplete");
    failed["failure"] = json!("rate_limited");
    failed["retryAfter"] = json!(1200);
    assert!(submit(&mut db, &row, failed)?);
    drop(db);
    let mut db = Library::open_with_external(dir.path(), None)?;
    assert!(db.f95_search_resume_at()? > 0);
    assert!(db.f95_queue(true)?.is_empty());
    assert!(db.f95_queue(false)?.is_empty());
    db.db
        .execute("UPDATE f95_search_checkpoint SET provider_until=0", [])?;
    assert_eq!(db.f95_queue(true)?.len(), 1);
    assert!(db.f95_queue(false)?.is_empty());
    for _ in 0..2 {
        db.db
            .execute("UPDATE f95_search_checkpoint SET retry_at=0", [])?;
        let row = db.f95_queue(false)?.remove(0);
        let other = db.f95_queue(false)?.remove(0);
        let mut failed = reply(&row, "lookup_incomplete");
        failed["failure"] = json!("timeout");
        assert!(submit(&mut db, &row, failed)?);
        assert!(!submit(
            &mut db,
            &other,
            reply(&other, "no_title_candidate")
        )?);
    }
    db.db
        .execute("UPDATE f95_search_checkpoint SET retry_at=0", [])?;
    assert!(db.f95_queue(false)?.is_empty());
    let explicit = db.f95_queue(true)?.remove(0);
    assert!(submit(
        &mut db,
        &explicit,
        reply(&explicit, "no_title_candidate")
    )?);
    assert_eq!(db.f95_search_resume_at()?, 0);
    Ok(())
}

#[test]
fn interrupted_retry_does_not_erase_review_clues_or_change_old_release_format() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    assert!(submit(&mut db, &row, reply(&row, "similar_titles"))?);
    let row = db.f95_queue(true)?.remove(0);
    let mut failed = reply(&row, "lookup_incomplete");
    failed["failure"] = json!("timeout");
    assert!(!submit(&mut db, &row, failed)?);
    assert_eq!(db.f95_discovery()?["rows"][0]["reason"], "similar_titles");
    let body: String = db
        .db
        .query_row("SELECT decision FROM f95_lookup", [], |r| r.get(0))?;
    let stored: Value = serde_json::from_str(&body)?;
    assert_eq!(stored["reason"], "no_title_candidate");
    assert_eq!(stored.as_object().unwrap().len(), 5);
    assert_eq!(stored["candidates"][0]["id"], "314");
    Ok(())
}
#[test]
fn reviewed_winner_keeps_its_title_and_creator_without_a_duplicate_candidate() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let mut answer = reply(&row, "filename_match");
    answer["candidates"] = json!([]);
    answer["thread"] =
        json!({"id":"314","title":"Garden Walk Deluxe","creator":"Garden Works","tags":["Puzzle"]});
    assert!(submit(&mut db, &row, answer.clone())?);
    let preview = db.f95_review_thread(&row.installation, &row.evidence, "314", "preview")?;
    assert_eq!(preview["fromSearch"], true);
    assert_eq!(preview["thread"], answer["thread"]);
    let accepted = db.f95_review_thread(&row.installation, &row.evidence, "314", "confirm")?;
    assert_eq!(accepted, answer["thread"]);
    assert_eq!(db.f95_discovery()?["rows"][0]["thread"], answer["thread"]);
    assert!(db
        .f95_review_thread(&row.installation, &row.evidence, "315", "confirm")
        .is_err());
    db.f95_review_thread(&row.installation, &row.evidence, "314", "undo")?;
    db.f95_review_thread(&row.installation, &row.evidence, "315", "confirm")?;
    db.f95_review_thread(&row.installation, &row.evidence, "315", "undo")?;
    assert_eq!(
        db.db.query_row(
            "SELECT json_extract(thread,'$.id') FROM desktop_link_candidate WHERE approved=0",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "314"
    );
    db.db.execute(
        "INSERT INTO f95_confirmation VALUES('copy-0','previous','{\"id\":\"315\"}')",
        [],
    )?;
    assert!(db
        .f95_review_thread(&row.installation, &row.evidence, "314", "confirm")
        .is_err());
    Ok(())
}

#[test]
fn scoped_review_is_read_only_and_confirmation_is_bound_to_the_listing() -> Result<()> {
    let (dir, mut db) = fixture(2)?;
    let row = db.f95_queue(false)?.remove(0);
    assert!(submit(&mut db, &row, reply(&row, "similar_titles"))?);
    let second = if row.installation == "copy-0" {
        "copy-1"
    } else {
        "copy-0"
    };
    db.db.execute(
        "INSERT INTO media VALUES('other','Garden Walk Elsewhere')",
        [],
    )?;
    db.db.execute(
        "UPDATE installation SET media_id='other' WHERE id=?",
        [second],
    )?;
    let all = db.f95_discovery()?;
    assert_eq!(all["rows"].as_array().unwrap().len(), 2);
    let one = db.f95_selection(Some(&["work".to_string()]))?;
    assert_eq!(one["rows"].as_array().unwrap().len(), 1);
    assert_eq!(one["rows"][0]["installation"], row.installation);
    assert_eq!(db.f95_selection(Some(&[]))?["rows"], json!([]));
    let other = Library::open_with_external(dir.path(), None)?;
    let active = crate::database::writer(&other.db, "test-sync")?;
    let preview = db.f95_review_thread(&row.installation, &row.evidence, "314", "preview")?;
    assert_eq!(preview["canEnrich"], true);
    let token = preview["reviewToken"].as_str().unwrap();
    active.execute("UPDATE f95_lookup SET decision=json_set(decision,'$.candidates[0].creator','Blue Games') WHERE installation=?", [&row.installation])?;
    active.commit()?;
    assert!(db
        .f95_review_choice(
            &row.installation,
            &row.evidence,
            "314",
            "confirm",
            Some(token)
        )
        .unwrap_err()
        .to_string()
        .contains("Preview it again"));
    let changed = db.f95_review_thread(&row.installation, &row.evidence, "314", "preview")?;
    assert_ne!(preview["reviewToken"], changed["reviewToken"]);
    db.db.execute("UPDATE observation SET details=json_set(details,'$.fingerprint','changed') WHERE installation=?", [&row.installation])?;
    assert!(db
        .f95_review_choice(
            &row.installation,
            &row.evidence,
            "314",
            "confirm",
            changed["reviewToken"].as_str()
        )
        .is_err());
    let manual = db.f95_review_thread(&row.installation, &row.evidence, "315", "preview")?;
    assert_eq!(manual["canEnrich"], false);
    assert!(db
        .f95_review_choice(
            &row.installation,
            &row.evidence,
            "314",
            "confirm",
            manual["reviewToken"].as_str()
        )
        .is_err());
    let approved = db.f95_review_thread(&row.installation, &row.evidence, "314", "preview")?;
    db.f95_review_choice(
        &row.installation,
        &row.evidence,
        "314",
        "confirm",
        approved["reviewToken"].as_str(),
    )?;
    assert_eq!(db.db.query_row("SELECT count(*) FROM desktop_link_candidate WHERE reason='manual_review' AND fingerprint='changed' AND approved=1",[], |r|r.get::<_,i64>(0))?,1);
    db.f95_review_thread(&row.installation, &row.evidence, "314", "undo")?;
    let rejected = db.f95_review_thread(&row.installation, &row.evidence, "314", "preview")?;
    assert_eq!(rejected["canEnrich"], false);
    assert!(db
        .f95_review_choice(
            &row.installation,
            &row.evidence,
            "314",
            "confirm",
            approved["reviewToken"].as_str()
        )
        .is_err());
    Ok(())
}

#[test]
fn rejecting_one_result_keeps_proof_for_a_different_explicit_choice() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let mut result = reply(&row, "competing_threads");
    result["candidates"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"315","title":"Garden Walk","creator":"Other Games"}));
    result["queries"][0]["results"] = json!(2);
    assert!(submit(&mut db, &row, result)?);
    for id in ["315", "314"] {
        let p = db.f95_review_thread(&row.installation, &row.evidence, id, "preview")?;
        assert_eq!(p["canEnrich"], true);
        db.f95_review_choice(
            &row.installation,
            &row.evidence,
            id,
            "confirm",
            p["reviewToken"].as_str(),
        )?;
        assert_eq!(db.db.query_row("SELECT json_extract(thread,'$.id') FROM desktop_link_candidate WHERE approved=1 AND reason='manual_review'",[],|r|r.get::<_,String>(0))?,id);
        db.f95_review_thread(&row.installation, &row.evidence, id, "undo")?;
    }
    assert_eq!(
        db.db.query_row(
            "SELECT count(*) FROM f95_declined_match WHERE reason='manual_review'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        2
    );
    for id in ["314", "315"] {
        let p = db.f95_review_thread(&row.installation, &row.evidence, id, "preview")?;
        assert_eq!(p["canEnrich"], false);
    }
    assert!(db.f95_queue(true)?.is_empty());
    Ok(())
}

#[test]
fn scoped_review_shows_winner_and_competitors_without_changing_receipts() -> Result<()> {
    let (_dir, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let mut result = reply(&row, "file_title_match");
    result["candidates"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"315","title":"Garden Walk Deluxe","creator":"Other Works"}));
    assert!(submit(&mut db, &row, result)?);
    let original = db.f95_discovery()?;
    assert!(original["rows"][0].get("rankedCandidates").is_none());
    let scope = db.f95_selection(Some(&["work".into()]))?;
    let ranked = &scope["rows"][0]["rankedCandidates"];
    assert_eq!(ranked.as_array().unwrap().len(), 2);
    assert_eq!(ranked[0]["id"], "314");
    assert_eq!(
        ranked[0]["clues"],
        json!(["Exact title", "Developer matches the package"])
    );
    let mut detail = BTreeMap::new();
    db.f95_lookup_states(&mut detail, &BTreeSet::from([row.installation.clone()]))?;
    assert_eq!(
        detail[&row.installation]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let mut summary = BTreeMap::new();
    db.f95_lookup_states(&mut summary, &BTreeSet::new())?;
    assert!(summary[&row.installation].get("candidates").is_none());
    assert_eq!(db.f95_discovery()?, original);
    Ok(())
}


#[test]
fn limited_title_is_actionable_but_never_selected_or_reinstated() -> Result<()> {
    let (_home, mut db) = fixture(1)?;
    let row = db.f95_queue(false)?.remove(0);
    let mut response = reply(&row, "search_limited");
    response["queries"][0]["limited"] = json!(true);
    response["queries"][0]["pages"] = json!(3);
    response["queries"][0]["results"] = json!(45);
    let shaped = |v: &Value, install: &Installation| {
        serde_json::from_value::<Decision>(v.clone()).unwrap()
            .partial_hit(install).map(|thread| thread.id.clone())
    };
    assert_eq!(shaped(&response,&row).as_deref(),Some("314"));
    for (field,changed) in [
        ("/candidates/0/title",json!("Garden Walk 2")),
        ("/candidates/0/title",json!("Garden Walk - Origins")),
        ("/candidates/0/creator",json!("")),
        ("/queries/0/limited",json!(false)),
        ("/failure",json!("timeout")),
    ] {
        let mut other=response.clone();
        *other.pointer_mut(field).unwrap()=changed;
        assert_eq!(shaped(&other,&row),None);
    }
    let mut tie=response.clone();
    tie["candidates"].as_array_mut().unwrap().push(json!({"id":"997","title":"GardenWalk","creator":"Another"}));
    assert_eq!(shaped(&tie,&row),None);
    assert!(submit(&mut db,&row,response)?);
    let key=row.installation.as_str();
    let state=|db:&Library,detail:bool|->Result<Value>{
        let mut threads=BTreeMap::new();
        let ids=if detail{BTreeSet::from([key.to_owned()])}else{BTreeSet::new()};
        let states=db.f95_lookup_states(&mut threads,&ids)?;
        assert_eq!(states["work"].1,"interrupted");
        let observed=threads.remove(key).unwrap();
        assert!(observed["work"].is_null());
        assert_eq!(observed["reason"],"search_limited");
        Ok(observed["partial"].to_owned())
    };
    assert_eq!(state(&db,false)?["id"],"314");
    assert_eq!(state(&db,true)?,state(&db,false)?);
    assert!(db.exact_installation_threads()?.is_empty());
    let raw=db.f95_discovery()?;
    assert!(raw["rows"][0]["thread"].is_null());
    assert_eq!(raw["rows"][0]["queries"][0]["limited"],true);
    db.db.execute("INSERT INTO f95_declined_match VALUES(?,'314','prior','file','{}','manual_review')",[key])?;
    assert!(state(&db,true)?.is_null());
    assert!(state(&db,false)?.is_null());
    Ok(())
}
