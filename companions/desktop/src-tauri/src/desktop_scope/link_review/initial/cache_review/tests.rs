use super::*;
use std::fs;

fn run(
    db: &mut Library,
    profile: &str,
    mode: &str,
    rows: &[Value],
    approval: Option<&str>,
) -> Result<Value> {
    db.execute(serde_json::from_value(
        json!({"op":"f95_cache_review","mode":mode,
        "profile":profile,"rows":rows,"approval":approval}),
    )?)
}

// Real package detection against disposable files. Neither executable runs.
// The older release's exact raw decision must survive an entire round trip.
#[cfg(windows)]
#[test]
fn offline_proposals_require_live_files_and_undo_exactly() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let origin = "https://profile.test/";
    let owner = "0123456789abcdef01234567";
    let profile = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
    let home = dir.path().join("profiles").join(&profile);
    let root = dir.path().join("games");
    let folder = root.join("Garden_Lanterns-0-8-4-beta-pc");
    fs::create_dir_all(folder.join("renpy"))?;
    fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
    fs::create_dir_all(folder.join("game"))?;
    fs::write(
        folder.join("game/options.rpy"),
        "define config.name = _(\"Garden Lanterns\")\ndefine config.version = \"0.8.4\"\n",
    )?;
    let pair = folder.join("Garden Lanterns Launcher.exe");
    for file in [folder.join("Garden Lanterns.exe"), pair.clone()] {
        fs::copy(
            PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/hostname.exe"),
            file,
        )?;
    }
    let mut db = Library::open_with_external(&home, None)?;
    db.execute(serde_json::from_value(
        json!({"op":"register","path":root}),
    )?)?;
    db.scan()?;
    db.db.execute(
        "INSERT INTO companion_cursor VALUES(?,?,1)",
        params![origin, owner],
    )?;
    let catalog = Connection::open(home.join("f95-catalogue.sqlite3"))?;
    // Never convert a previously unsearched package into a proposal.
    assert_eq!(
        run(&mut db, &profile, "queue", &[], None)?["rows"],
        json!([])
    );
    let copy = db.f95_discovery()?["rows"][0].clone();
    let title = "Garden Lanterns";
    let thread = json!({"id":"987654","title":title,"creator":"Green Studio"});
    let prior = json!({"reason":"no_title_candidate","thread":null,"failure":null,
        "candidates":[thread,{"id":"987655","title":"River Lanterns","creator":"Other"}],
        "queries":[{"field":"search","term":title,"limited":false,"results":1,"pages":1}]});
    let original = serde_json::to_string_pretty(&prior)?;
    db.db.execute(
        "INSERT INTO f95_lookup VALUES(?,?,?)",
        params![
            copy["installation"].as_str(),
            copy["evidence"].as_str(),
            original
        ],
    )?;
    catalog.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
        CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    let mut listing = thread.clone();
    listing["prefixes"] = json!(["7"]);
    catalog.execute(
        "INSERT INTO listing VALUES('987654','Garden Lanterns','gardenlanterns',?,unixepoch())",
        [listing.to_string()],
    )?;
    let key =
        Sha256::digest(b"/sam/latest_alpha/latest_data.php:games:likes:15:search:garden lanterns");
    catalog.execute(
        "INSERT INTO receipt VALUES(?, '[\"987654\"]',1,(SELECT max(seen) FROM listing))",
        [&key[..]],
    )?;
    let queue = run(&mut db, &profile, "queue", &[], None)?;
    let row = &queue["rows"][0];
    let messages = [
        json!({"event":"row","installation":row["installation"],"decision":{
        "lookupStamp":row["lookupStamp"], "replyReceipt":row["replyReceipt"],
        "thread":thread,"candidates":[thread],"failure":null,"reason":"file_title_match",
        "queries":[{"field":"catalogue","term":title,"limited":false,"results":1,"pages":0}]}}),
    ];
    let view = run(&mut db, &profile, "preview", &messages, None)?;
    let digest = view["digest"].as_str();
    assert_eq!(view["count"], 1);
    assert!(run(&mut db, "wrong-profile", "preview", &messages, None).is_err());
    assert!(run(&mut db, &profile, "apply", &messages, Some("forged")).is_err());
    let mut forged = messages.clone();
    forged[0]["decision"]["thread"]["creator"] = json!("A different studio");
    assert_eq!(
        run(&mut db, &profile, "preview", &forged, None)?["count"],
        0
    );
    catalog.execute("UPDATE receipt SET ids='[\"987654\",\"987655\"]'", [])?;
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    catalog.execute("UPDATE receipt SET ids='[\"987654\"]'", [])?;
    catalog.execute(
        "UPDATE listing SET metadata=json_set(metadata,'$.creator','New developer')",
        [],
    )?;
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    catalog.execute("UPDATE listing SET metadata=?", [listing.to_string()])?;
    let hidden = pair.with_extension("bak");
    fs::rename(&pair, &hidden)?;
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    fs::rename(&hidden, &pair)?;
    let applied = run(&mut db, &profile, "apply", &messages, digest)?;
    assert_eq!(applied["count"], 1);
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    assert_eq!(
        run(&mut db, &profile, "preview", &messages, None)?["count"],
        0
    );
    let review = db.f95_discovery()?["rows"][0].clone();
    assert_eq!(review["reason"], "file_title_match");
    assert_eq!(review["candidates"], prior["candidates"]);
    assert!(db
        .f95_media_thread(copy["media"].as_str().unwrap())?
        .is_none());
    assert!(db.exact_installation_threads()?.is_empty());
    assert_eq!(
        db.f95_cover_hint(copy["media"].as_str().unwrap())?
            .as_deref(),
        Some("987654")
    );
    drop(db);
    let mut db = Library::open_with_external(&home, None)?;
    let receipt = applied["receipt"].as_str();
    db.db.execute(
        "INSERT INTO personal VALUES(?,9,'Playing','Chapter 3')",
        [copy["media"].as_str()],
    )?;
    assert!(run(&mut db, &profile, "undo", &[], receipt).is_err());
    db.db.execute(
        "DELETE FROM personal WHERE media_id=?",
        [copy["media"].as_str()],
    )?;
    assert_eq!(run(&mut db, &profile, "undo", &[], receipt)?["count"], 1);
    assert!(run(&mut db, &profile, "undo", &[], receipt).is_err());
    let restored: String = db
        .db
        .query_row("SELECT decision FROM f95_lookup", [], |r| r.get(0))?;
    assert_eq!(restored, original);
    assert_eq!(run(&mut db, &profile, "preview", &messages, None)?, view);
    Ok(())
}
#[test]
fn unity_project_uses_the_whole_receipt_in_cache_and_signed_previews() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let origin = "https://profile.test/";
    let owner = "0123456789abcdef01234567";
    let profile = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
    let home = dir.path().join("profiles").join(&profile);
    let root = dir.path().join("games");
    let folder = root.join("Lantern_Harbor_Stories_v1.10");
    let data = folder.join("Lantern_Data");
    fs::create_dir_all(&data)?;
    fs::write(folder.join("Lantern.exe"), b"MZ")?;
    fs::write(folder.join("UnityPlayer.dll"), b"MZ")?;
    fs::write(data.join("globalgamemanagers"), b"fixture")?;
    fs::write(data.join("app.info"), "GardenShoreGames\nLantern\n")?;
    let mut db = Library::open_with_external(&home, None)?;
    db.execute(serde_json::from_value(
        json!({"op":"register","path":root}),
    )?)?;
    db.scan()?;
    db.db.execute(
        "INSERT INTO companion_cursor VALUES(?,?,1)",
        params![origin, owner],
    )?;
    let copy = db.f95_discovery()?["rows"][0].clone();
    assert_eq!(copy["fileIdentity"]["source"], "Unity app.info");
    let install = copy["installation"].as_str().unwrap();
    let catalog = Connection::open(home.join("f95-catalogue.sqlite3"))?;
    catalog.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
         CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    let stamp: i64 = catalog.query_row("SELECT unixepoch()-95000", [], |r| r.get(0))?;
    let mut choices = vec![];
    let mut ids = vec![];
    for n in 0..8 {
        let id = (5100 + n).to_string();
        let mut listing = if n == 1 {
            json!({"id":id,"title":"Lantern Harbor Stories","creator":"Garden Shore Games"})
        } else {
            json!({"id":id,"title":format!("Lantern Neighbor {n}"),"creator":"Other Studio"})
        };
        ids.push(id.clone());
        choices.push(listing.clone());
        listing["version"] = json!("v1.6");
        listing["tags"] = json!(["Adventure"]);
        listing["prefixes"] = if n == 1 { json!(["3"]) } else { json!(["7"]) };
        let name = listing["title"].as_str().unwrap();
        catalog.execute(
            "INSERT INTO listing VALUES(?,?,?,?,?)",
            params![
                id,
                name,
                metadata::identity_key(name),
                listing.to_string(),
                stamp
            ],
        )?;
    }
    let key = Sha256::digest(b"/sam/latest_alpha/latest_data.php:games:likes:15:search:lantern");
    catalog.execute(
        "INSERT INTO receipt VALUES(?,?,1,?)",
        params![&key[..], json!(ids).to_string(), stamp],
    )?;
    let prior = json!({"reason":"no_title_candidate","thread":null,"failure":null,"candidates":choices,
        "queries":[{"field":"search","term":"Lantern","pages":1,"results":8,"limited":false},
            {"field":"creator","term":"GardenShoreGames","pages":1,"results":0,"limited":false}]});
    let before = serde_json::to_string_pretty(&prior)?;
    db.db.execute(
        "INSERT INTO f95_lookup VALUES(?,?,?)",
        params![install, copy["evidence"].as_str(), before],
    )?;
    let queued = run(&mut db, &profile, "queue", &[], None)?;
    let row = &queued["rows"][0];
    let mut selected = choices[1].clone();
    selected["tags"] = json!(["Adventure"]);
    let message = json!({"event":"row","installation":install,"decision":{
        "lookupStamp":row["lookupStamp"],"replyReceipt":row["replyReceipt"],
        "thread":selected,"candidates":choices,"failure":null,"reason":"filename_match",
        "queries":[{"field":"catalogue","term":"Lantern","limited":false,"results":8,"pages":0}]}});
    let rows = std::slice::from_ref(&message);
    let plan = run(&mut db, &profile, "preview", rows, None)?;
    assert_eq!(plan["count"], 1, "{plan}");
    let signed = db.pending_discovery_preview(origin, owner)?;
    assert_eq!(signed["count"], 1, "{signed}");
    assert_eq!(signed["candidates"][0]["thread"], "5101");
    assert_eq!(
        signed["candidates"][0]["installations"][0]["kind"],
        "package_name_match"
    );
    let discovery = db.review_discovery(origin, owner, true, Some("5101"))?;
    let groups = db.discovery_candidates(
        discovery["rows"].as_array().unwrap(),
        Some("5101"),
        origin,
        owner,
    )?;
    let proposals = &groups["5101"];
    let title = &selected["title"];
    assert!(matches_listing(
        proposals,
        title,
        &json!("GardenShoreGames")
    ));
    for (other, publisher) in [
        (title.clone(), json!("Garden-Shore Games")),
        (title.clone(), json!("Garden Shore Games Plus")),
        (title.clone(), Value::Null),
        (
            json!("Lantern Harbor Stories 2"),
            selected["creator"].clone(),
        ),
        (
            json!("Lantern Harbor Stories - Deluxe"),
            selected["creator"].clone(),
        ),
        (
            json!("Lantern Harbor: Stories"),
            selected["creator"].clone(),
        ),
    ] {
        assert!(!matches_listing(proposals, &other, &publisher));
    }
    assert_eq!(
        db.f95_discovery()?["rows"][0]["reason"],
        "no_title_candidate"
    );
    let approval = plan["digest"].as_str();
    for (key, value) in [
        ("/thread/id", json!("5100")),
        ("/thread/creator", json!("Another studio")),
        ("/thread/tags", json!(["Injected"])),
        ("/queries/0/results", json!(1)),
        ("/queries/0/term", json!("Lantern Harbor Stories")),
        ("/candidates/6/title", json!("Different")),
        ("/candidates", json!([choices[1]])),
        ("/reason", json!("file_title_match")),
    ] {
        let mut forged = message.clone();
        *forged["decision"].pointer_mut(key).unwrap() = value;
        assert_eq!(
            run(&mut db, &profile, "preview", &[forged], None)?["count"],
            0,
            "{key}"
        );
    }
    catalog.execute_batch(
        "CREATE TEMP TABLE original_listing AS SELECT * FROM listing;
        CREATE TEMP TABLE original_receipt AS SELECT * FROM receipt;",
    )?;
    for sql in [
        "UPDATE receipt SET pages=2",
        "INSERT INTO receipt SELECT * FROM receipt",
        "UPDATE receipt SET seen=unixepoch()-604801; UPDATE listing SET seen=(SELECT seen FROM receipt)",
        "UPDATE receipt SET ids='[\"5101\"]'",
        "UPDATE receipt SET ids=json_set(ids,'$[4]','5103')",
        "UPDATE listing SET seen=seen+1 WHERE thread='5102'",
        "DELETE FROM listing WHERE thread='5107'",
        "UPDATE listing SET metadata=json_set(metadata,'$.creator','Another') WHERE thread='5106'",
        "UPDATE listing SET metadata=json_set(metadata,'$.prefixes[0]','7') WHERE thread='5101'",
        "UPDATE listing SET metadata=json_set(metadata,'$.engine','Godot') WHERE thread='5101'",
        "UPDATE listing SET metadata=json_set(metadata,'$.version','Ch. 2') WHERE thread='5101'",
        "INSERT INTO listing SELECT '5555',title,label,metadata,seen FROM listing WHERE thread='5101'",
    ] {
        catalog.execute_batch("BEGIN")?;
        catalog.execute_batch(sql)?;
        catalog.execute_batch("COMMIT")?;
        assert!(run(&mut db,&profile,"apply",rows,approval).is_err(),"{sql}");
        assert_eq!(db.pending_discovery_preview(origin,owner)?["count"],0,"{sql}");
        catalog.execute_batch("DELETE FROM listing; DELETE FROM receipt;
            INSERT INTO listing SELECT * FROM original_listing;
            INSERT INTO receipt SELECT * FROM original_receipt;")?;
    }
    let decline="INSERT INTO f95_declined_match VALUES(?,'5101','earlier','fingerprint','{}','manual_review')";
    db.db.execute(decline, [install])?;
    assert_eq!(run(&mut db, &profile, "preview", rows, None)?["count"], 0);
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
    db.db.execute("DELETE FROM f95_declined_match", [])?;
    let applied = run(&mut db, &profile, "apply", rows, approval)?;
    assert_eq!(applied["count"], 1);
    assert!(db.exact_installation_threads()?.is_empty());
    drop(db);
    let mut db = Library::open_with_external(&home, None)?;
    let saved = &db.f95_discovery()?["rows"][0];
    assert_eq!(saved["thread"], selected);
    assert_eq!(saved["candidates"], prior["candidates"]);
    assert_eq!(saved["queries"], prior["queries"]);
    assert!(saved["version"].is_null());
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 1);
    db.db.execute(decline, [install])?;
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
    db.db.execute("DELETE FROM f95_declined_match", [])?;
    let receipt = applied["receipt"].as_str();
    assert_eq!(run(&mut db, &profile, "undo", &[], receipt)?["count"], 1);
    let restored: String = db
        .db
        .query_row("SELECT decision FROM f95_lookup", [], |r| r.get(0))?;
    assert_eq!(restored, before);
    assert_eq!(run(&mut db, &profile, "preview", rows, None)?, plan);
    let original_info = fs::read(data.join("app.info"))?;
    fs::write(data.join("app.info"), "Changed Manufacturer\nLantern\n")?;
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
    assert_eq!(run(&mut db, &profile, "preview", rows, None)?["count"], 0);
    fs::write(data.join("app.info"), original_info)?;
    // Restoring text still changes the inventory timestamp. Revalidate
    // the real folder before asking for a fresh enrollment.
    db.scan()?;
    // A normal warm discovery goes through the same native package and receipt
    // checks even after its worker result is persisted. It never confirms an ID.
    let answer: f95_discovery::Decision = serde_json::from_value(message["decision"].clone())?;
    assert!(db.f95_record(install, copy["evidence"].as_str().unwrap(), &answer)?);
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 1);
    assert!(db.exact_installation_threads()?.is_empty());
    catalog.execute_batch("DELETE FROM listing WHERE thread='5106'")?;
    assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
    catalog
        .execute_batch("INSERT INTO listing SELECT * FROM original_listing WHERE thread='5106'")?;
    // An approved package match is still insufficient by itself. Reopen
    // the real scanned package, then require the full proof for publication.
    let stamp = db.discovery_stamp()?;
    let discovery = db.review_discovery(origin, owner, false, Some("5101"))?;
    let groups = db.discovery_candidates(
        discovery["rows"].as_array().unwrap(),
        Some("5101"),
        origin,
        owner,
    )?;
    let proposals = &groups["5101"];
    assert!(matches_listing(proposals, title, &selected["creator"]));
    assert!(db.verified_files(proposals));
    assert_eq!(
        db.confirm_discovery(origin, owner, "5101", proposals, stamp, None)?,
        1
    );
    drop(db);
    let db = Library::open_with_external(&home, None)?;
    let mut works = db.local_links(None)?;
    assert_eq!(works.len(), 1);
    let work = &mut works[0];
    assert_eq!(
        work.row["copies"], 1,
        "Restored package needs current scan evidence"
    );
    work.row["entity"] = json!("0123456789abcdef01234567");
    let page = json!("Lantern");
    let proof = db.reviewed_match_for_test(work, &page)?;
    assert_eq!(
        proof,
        json!({"pageId":work.row["entity"], "localKey":proof["localKey"],
        "title":title, "developer":selected["creator"], "projectAlias":true})
    );
    assert!(proof["localKey"]
        .as_str()
        .unwrap()
        .starts_with("desktop-install:"));
    assert!(db.reviewed_match_for_test(work, &json!("Different"))?["projectAlias"].is_null());
    work.row["copies"] = json!(2);
    assert!(db.reviewed_match_for_test(work, &page).is_err());
    work.row["copies"] = json!(1);
    work.checked[0].hint["creator"] = json!("Garden Shore");
    assert!(db.reviewed_match_for_test(work, &page).is_err());
    work.checked[0].hint = selected.clone();
    db.db.execute(decline, [install])?;
    assert!(db.reviewed_match_for_test(work, &page).is_err());
    db.db.execute("DELETE FROM f95_declined_match", [])?;
    for (blocked, restored) in [
        (
            "UPDATE desktop_link_candidate SET approved=0",
            "UPDATE desktop_link_candidate SET approved=1",
        ),
        (
            "UPDATE desktop_link_candidate SET reason='manual_review'",
            "UPDATE desktop_link_candidate SET reason='package_name_match'",
        ),
        (
            "UPDATE f95_confirmation SET thread='{}'",
            "UPDATE f95_confirmation SET thread=(SELECT thread FROM desktop_link_candidate)",
        ),
        (
            "UPDATE scan_state SET state='cancelled'",
            "UPDATE scan_state SET state='complete'",
        ),
    ] {
        db.db.execute_batch(blocked)?;
        assert!(
            db.reviewed_match_for_test(work, &page).is_err(),
            "{blocked}"
        );
        db.db.execute_batch(restored)?;
        assert_eq!(db.reviewed_match_for_test(work, &page)?, proof);
    }
    // Signed cache-only approval can preserve the original complete lookup.
    db.db
        .execute("UPDATE f95_lookup SET decision=?", [&before])?;
    assert_eq!(db.reviewed_match_for_test(work, &page)?, proof);
    fs::write(data.join("app.info"), "Different Developer\nLantern\n")?;
    assert!(db.reviewed_match_for_test(work, &page).is_err());
    fs::write(data.join("app.info"), "GardenShoreGames\nLantern\n")?;
    assert_eq!(db.reviewed_match_for_test(work, &page)?, proof);
    catalog.execute_batch("DELETE FROM listing WHERE thread='5106'")?;
    assert!(db.reviewed_match_for_test(work, &page).is_err());
    Ok(())
}
#[test]
fn declared_aliases_share_authoritative_cache_and_signed_checks() -> Result<()> {
    use f95_discovery::declared::{ARTICLE, NAMED};
    let title = "Silent Harbor";
    for (full, build, basis, id) in [
        ("Mira O'Lake's Silent Harbor", "MOSH", NAMED, "7201"),
        ("The Silent Harbor", "SilentHarbor", ARTICLE, "7202"),
    ] {
        let dir = tempfile::tempdir()?;
        let origin = "https://profile.test/";
        let owner = "0123456789abcdef01234567";
        let profile = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
        let home = dir.path().join("profiles").join(&profile);
        let root = dir.path().join("games");
        let base = if basis == NAMED { full } else { build };
        let folder = root.join(format!("{base}-1.23-pc"));
        fs::create_dir_all(folder.join("game"))?;
        fs::create_dir_all(folder.join("renpy"))?;
        fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
        fs::write(folder.join(format!("{build}.exe")), b"MZ synthetic binary")?;
        // Signature sampling prefers this file, so editing the separate
        // declaration must still invalidate the approval.
        fs::write(folder.join("game/script.rpyc"), b"unchanged package sample")?;
        let options = folder.join("game/options.rpy");
        let script = format!("define config.name = _(\"{title}\")\ndefine config.version = \"1.23\"\n\
            define config.save_directory = \"SilentHarbor-1601123400\"\ndefine build.name = \"{build}\"\n");
        fs::write(&options, &script)?;
        let mut db = Library::open_with_external(&home, None)?;
        db.execute(serde_json::from_value(
            json!({"op":"register","path":root}),
        )?)?;
        db.scan()?;
        db.db.execute(
            "INSERT INTO companion_cursor VALUES(?,?,1)",
            params![origin, owner],
        )?;
        let discovery = db.f95_discovery()?;
        let row = &discovery["rows"][0];
        let install = row["installation"].as_str().context("Missing package")?;
        let thread = json!({"id":id,"title":full,"creator":"Green Studio"});
        let mut listing = thread.clone();
        listing["prefixes"] = json!(["7"]);
        let catalog = Connection::open(home.join("f95-catalogue.sqlite3"))?;
        catalog.execute_batch(
            "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
             CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
        )?;
        catalog.execute(
            "INSERT INTO listing VALUES(?,?,?,?,unixepoch())",
            params![id, full, metadata::identity_key(full), listing.to_string()],
        )?;
        let lookup = Sha256::digest(
            b"/sam/latest_alpha/latest_data.php:games:likes:15:search:silent harbor",
        );
        catalog.execute(
            "INSERT INTO receipt VALUES(?,?,1,(SELECT max(seen) FROM listing))",
            params![&lookup[..], json!([id]).to_string()],
        )?;
        let prior = json!({"reason":"no_title_candidate","thread":null,"failure":null,
            "candidates":[thread,{"id":"7299","title":"River Lanterns","creator":"Third Studio"}],
            "queries":[{"field":"search","term":title,"limited":false,"results":1,"pages":1},
                {"field":"keyword","term":"Harbor","limited":false,"results":4,"pages":1}]});
        db.db.execute(
            "INSERT INTO f95_lookup VALUES(?,?,?)",
            params![install, row["evidence"].as_str(), prior.to_string()],
        )?;
        let queue = run(&mut db, &profile, "queue", &[], None)?;
        let q = &queue["rows"][0];
        assert_eq!(q["declarationAlias"], full, "{row}");
        let messages = [json!({"event":"row","installation":install,"decision":{
            "lookupStamp":q["lookupStamp"], "replyReceipt":q["replyReceipt"],
            "thread":thread, "candidates":[thread], "reason":"file_title_match", "failure":null,
            "queries":[{"field":"catalogue","term":title,"limited":false,"results":1,"pages":0}]}})];
        let preview = run(&mut db, &profile, "preview", &messages, None)?;
        assert_eq!(preview["candidates"][0]["basis"], basis, "{preview}");
        let signed = db.pending_discovery_preview(origin, owner)?;
        assert_eq!(
            signed["candidates"][0]["installations"][0]["basis"], basis,
            "{signed}"
        );
        for stale in [
            script.replace("1.23", "1.24"),
            script.replace("1601123400", "1601123401"),
        ] {
            fs::write(&options, stale)?;
            assert_eq!(
                db.pending_discovery_preview(origin, owner)?["count"],
                0,
                "stale declaration"
            );
            assert!(run(
                &mut db,
                &profile,
                "apply",
                &messages,
                preview["digest"].as_str()
            )
            .is_err());
        }
        fs::write(&options, &script)?;
        db.scan()?;
        let preview = run(&mut db, &profile, "preview", &messages, None)?;
        assert_eq!(preview["count"], 1);
        // Neither path may hide a second result, a capped lookup or a previous rejection.
        for (field, value) in [
            ("/queries/0/term", json!(full)),
            ("/queries/1/limited", json!(true)),
            ("/candidates/1/title", json!(title)),
        ] {
            let mut invalid = prior.clone();
            *invalid.pointer_mut(field).unwrap() = value;
            db.db
                .execute("UPDATE f95_lookup SET decision=?", [invalid.to_string()])?;
            assert_eq!(
                db.pending_discovery_preview(origin, owner)?["count"],
                0,
                "{field}"
            );
        }
        db.db
            .execute("UPDATE f95_lookup SET decision=?", [prior.to_string()])?;
        let declined =
            "INSERT INTO f95_declined_match VALUES(?,?,'prior','print','{}','manual_review')";
        db.db.execute(declined, params![install, id])?;
        assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
        db.db.execute("DELETE FROM f95_declined_match", [])?;
        let applied = run(
            &mut db,
            &profile,
            "apply",
            &messages,
            preview["digest"].as_str(),
        )?;
        assert_eq!(applied["count"], 1);
        assert_eq!(
            run(&mut db, &profile, "undo", &[], applied["receipt"].as_str())?["count"],
            1
        );
        let restored: String = db
            .db
            .query_row("SELECT decision FROM f95_lookup", [], |r| r.get(0))?;
        assert_eq!(restored, prior.to_string());
        assert_eq!(
            run(
                &mut db,
                &profile,
                "apply",
                &messages,
                preview["digest"].as_str()
            )?["count"],
            1
        );
        let current = db.f95_discovery()?;
        assert_eq!(current["rows"][0]["queries"], prior["queries"]);
        let stamp = db.discovery_stamp()?;
        let groups =
            db.discovery_candidates(current["rows"].as_array().unwrap(), Some(id), origin, owner)?;
        let proposals = &groups[id];
        assert!(matches_listing(proposals, &json!(full), &thread["creator"]));
        if basis == NAMED {
            assert!(!matches_listing(
                proposals,
                &json!(full.replace('\'', "")),
                &thread["creator"]
            ));
        }
        assert!(!matches_listing(proposals, &json!(full), &json!("Green")));
        assert!(!matches_listing(
            proposals,
            &json!(full.to_lowercase()),
            &thread["creator"]
        ));
        assert!(db.verified_files(proposals));
        assert_eq!(
            db.confirm_discovery(origin, owner, id, proposals, stamp, None)?,
            1
        );
        drop(db);
        let db = Library::open_with_external(&home, None)?;
        let works = db.local_links(None)?;
        let work = &works[0];
        assert_eq!(
            work.row["copies"], 1,
            "Restored declaration needs current scan evidence"
        );
        let proof = db.reviewed_match_for_test(work, &json!(title))?;
        assert_eq!(proof["title"], full);
        assert_eq!(proof["developer"], thread["creator"]);
        if basis == ARTICLE {
            assert!(proof["projectAlias"].is_null());
            continue;
        }
        assert_eq!(proof["projectAlias"], true);
        assert_eq!(proof.as_object().unwrap().len(), 5);
        assert!(db.reviewed_match_for_test(work, &json!("Harbor"))?["projectAlias"].is_null());
        // The signed overlay can leave its complete unselected search on disk.
        db.db
            .execute("UPDATE f95_lookup SET decision=?", [prior.to_string()])?;
        assert_eq!(db.reviewed_match_for_test(work, &json!(title))?, proof);
        db.db.execute(declined, params![install, id])?;
        assert!(db.reviewed_match_for_test(work, &json!(title)).is_err());
        db.db.execute("DELETE FROM f95_declined_match", [])?;
        for stale in [
            script.replace("MOSH", "SHOP"),
            script.replace("1.23", "1.24"),
            script.replace("1601123400", "1601123401"),
        ] {
            fs::write(&options, stale)?;
            assert!(db.reviewed_match_for_test(work, &json!(title)).is_err());
        }
        fs::write(&options, script)?;
        assert_eq!(db.reviewed_match_for_test(work, &json!(title))?, proof);
        catalog.execute_batch("UPDATE receipt SET pages=2")?;
        assert!(db.reviewed_match_for_test(work, &json!(title)).is_err());
    }
    Ok(())
}

#[path = "credit_tests.rs"]
mod credit_tests;

#[test]
fn public_number_keeps_the_empty_search_and_is_reversible() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let origin = "https://profile.test/";
    let owner = "0123456789abcdef01234567";
    let profile = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
    let home = dir.path().join("profiles").join(&profile);
    let root = dir.path().join("games");
    let folder = root.join("AtRS_v19_win");
    let data = folder.join("AtRS_Data");
    fs::create_dir_all(&data)?;
    fs::write(folder.join("AtRS.exe"), b"MZ")?;
    fs::write(folder.join("UnityPlayer.dll"), b"MZ")?;
    fs::write(data.join("globalgamemanagers"), b"fixture")?;
    let product = data.join("app.info");
    fs::write(&product, "Copper Ridge\nAtRS\n")?;
    let mut db = Library::open_with_external(&home, None)?;
    db.execute(serde_json::from_value(
        json!({"op":"register","path":root}),
    )?)?;
    db.scan()?;
    db.db.execute(
        "INSERT INTO companion_cursor VALUES(?,?,1)",
        params![origin, owner],
    )?;
    let copy = db.f95_discovery()?["rows"][0].clone();
    let install = copy["installation"].as_str().unwrap();
    let catalog = Connection::open(home.join("f95-catalogue.sqlite3"))?;
    catalog.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
       CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    let now: i64 = catalog.query_row("SELECT unixepoch()", [], |r| r.get(0))?;
    let previous = json!({"reason":"no_title_candidate","thread":null,"failure":null,
        "candidates":[{"id":"910","title":"After Sunrise","creator":"Elsewhere"}],
        "queries":[{"term":"AtRS","field":"search","pages":1,"results":1,"limited":false},
         {"term":"Copper Ridge","field":"creator","pages":1,"results":0,"limited":false}]});
    let original = serde_json::to_string_pretty(&previous)?;
    db.db.execute(
        "INSERT INTO f95_lookup VALUES(?,?,?)",
        params![install, copy["evidence"].as_str(), original],
    )?;
    let proposed = json!({"event":"reference","installation":install,"media":copy["media"],"evidence":copy["evidence"],
        "thread":"12345","listing":{"via":"checker-cache","threadId":"12345","title":"Across the Red Sea",
        "developer":"Copper Ridge","currentVersion":"v25","observed":now,"changeToken":(now-15).to_string()}});
    let messages = [proposed.clone()];
    let view = run(&mut db, &profile, "preview", &messages, None)?;
    assert_eq!(view["count"], 1, "{view}");
    assert_eq!(view["candidates"][0]["reviewOnly"], true);
    let digest = view["digest"].as_str();
    for (key, value) in [
        ("title", json!("Across the Red Sea 2")),
        ("developer", json!("New")),
        ("threadId", json!("987")),
        ("currentVersion", json!("file://invalid")),
        ("observed", json!(now - 90_000)),
        ("observed", json!(now + 3600)),
        ("via", json!("unknown")),
        ("changeToken", json!("99bad")),
    ] {
        let mut other = proposed.clone();
        other["listing"][key] = value;
        assert_eq!(
            run(&mut db, &profile, "preview", &[other], None)?["count"],
            0,
            "{key}"
        );
    }
    for (key, value) in [
        ("media", json!("another")),
        ("evidence", json!("changed")),
        ("thread", json!("829")),
    ] {
        let mut other = proposed.clone();
        other[key] = value;
        assert_eq!(
            run(&mut db, &profile, "preview", &[other], None)?["count"],
            0,
            "{key}"
        );
    }
    let mut refreshed = proposed.clone();
    refreshed["listing"]["changeToken"] = json!((now - 1).to_string());
    assert!(run(&mut db, &profile, "apply", &[refreshed], digest).is_err());
    catalog.execute(
        "INSERT INTO listing VALUES('1','Across the Red Sea','acrosstheredsea','{}',unixepoch())",
        [],
    )?;
    assert_eq!(
        run(&mut db, &profile, "preview", &messages, None)?["count"],
        0
    );
    catalog.execute("DELETE FROM listing", [])?;
    db.db.execute(
        "INSERT INTO f95_declined_match VALUES(?,'12345','test','sample','{}','manual_review')",
        [install],
    )?;
    assert_eq!(
        run(&mut db, &profile, "preview", &messages, None)?["count"],
        0
    );
    db.db.execute("DELETE FROM f95_declined_match", [])?;
    fs::write(&product, "Other studio\nAtRS\n")?;
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    fs::write(&product, "Copper Ridge\nAtRS\n")?;
    let applied = run(&mut db, &profile, "apply", &messages, digest)?;
    assert_eq!(applied["count"], 1);
    drop(db);
    let mut db = Library::open_with_external(&home, None)?;
    let row = db.f95_discovery()?["rows"][0].clone();
    assert_eq!(row["queries"][0], previous["queries"][0]);
    assert_eq!(row["queries"][1], previous["queries"][1]);
    assert_eq!(row["queries"], previous["queries"]);
    assert_eq!(
        db.strings("SELECT decision FROM f95_lookup", [])?,
        vec![original.clone()]
    );
    let detail = db.f95_selection(Some(&[copy["media"].as_str().unwrap().to_owned()]))?;
    assert!(detail["rows"][0]["rankedCandidates"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["id"] == "12345" && v["byId"] == true));
    assert_eq!(row["candidates"][1], previous["candidates"][0]);
    assert!(row["thread"].is_null());
    assert_eq!(row["reason"], "forum_suggestions");
    assert!(discovered_id(&row).is_none());
    assert_eq!(db.f95_queue(false)?.len(), 1);
    let replay = run(&mut db, &profile, "queue", &[], None)?;
    assert_eq!(replay["rows"].as_array().unwrap().len(), 1);
    let raw = db.f95_search_results()?["rows"][0].clone();
    assert_eq!(raw["reason"], previous["reason"]);
    assert_eq!(raw["candidates"], previous["candidates"]);
    assert_eq!(raw["queries"], previous["queries"]);
    assert!(db
        .strings("SELECT installation FROM f95_confirmation", [])?
        .is_empty());
    assert!(db
        .strings("SELECT installation FROM desktop_link_candidate", [])?
        .is_empty());
    assert_eq!(
        run(&mut db, &profile, "preview", &messages, None)?["count"],
        0
    );
    assert!(run(&mut db, &profile, "apply", &messages, digest).is_err());
    let receipt = applied["receipt"].as_str();
    assert_eq!(run(&mut db, &profile, "undo", &[], receipt)?["count"], 1);
    assert_eq!(
        db.strings("SELECT decision FROM f95_lookup", [])?,
        vec![original]
    );
    assert!(run(&mut db, &profile, "undo", &[], receipt).is_err());
    // A subsequent full search supersedes the display hint. Undo must
    // remove only the supplemental record, even after an unrelated edit.
    let view = run(&mut db, &profile, "preview", &messages, None)?;
    let again = run(
        &mut db,
        &profile,
        "apply",
        &messages,
        view["digest"].as_str(),
    )?;
    let mut later = previous.clone();
    later["reason"] = json!("file_title_match");
    later["thread"] = json!({"id":"910","title":"After Sunrise","creator":"Elsewhere"});
    db.db
        .execute("UPDATE f95_lookup SET decision=?", [later.to_string()])?;
    assert_eq!(db.f95_discovery()?["rows"][0]["thread"]["id"], "910");
    assert_eq!(
        run(&mut db, &profile, "undo", &[], again["receipt"].as_str())?["count"],
        1
    );
    assert_eq!(
        db.strings("SELECT decision FROM f95_lookup", [])?,
        vec![later.to_string()]
    );
    Ok(())
}
