use super::*;

fn golden(
    title: &str,
    declared: &str,
    local: &str,
) -> Result<(Connection, Value, Value, std::path::PathBuf)> {
    let db = Connection::open_in_memory()?;
    db.execute(
        "CREATE TABLE listing(thread TEXT,label TEXT,metadata TEXT)",
        [],
    )?;
    let listing =
        json!({"id":"314","title":title,"creator":"Lumen","version":"v0.5.1","prefixes":["7"]});
    db.execute(
        "INSERT INTO listing VALUES('314',?,?)",
        params![metadata::identity_key(title), listing.to_string()],
    )?;
    let folder = Path::new("games").join(format!("{local}-0-5-1-beta-pc"));
    let exe = folder.join(format!("{local}.exe"));
    let file = json!({"title":declared,"creator":null,"hints":[local],"conflictingTitles":[]});
    let thread = json!({"id":"314","title":title,"creator":"Lumen"});
    let details = json!({"fileIdentity":file,"engine":"Ren'Py","launchers":[exe],"fingerprint":"known",
        "namespace":format!("{}-1678923547",metadata::identity_key(title)), "namespaceSource":"RPA options.rpy","versionConfidence":"verified"});
    let row = json!({"thread":thread,"fileIdentity":file,"candidates":[thread],"reason":"file_title_match",
        "queries":[{"limited":false}],"version":"0.5.1","recordedChoices":[],"engine":"Ren'Py","path":folder});
    Ok((db, row, details, exe))
}

#[test]
fn localized_title_needs_project_build_and_verified_release_without_sequel_digits() -> Result<()> {
    let (db, row, details, exe) = golden("Garden Walk", "夜の散歩", "GardenWalk")?;
    assert!(eligible(&row, &details, &exe, &db).is_some());
    for (field, value) in [
        ("namespace", json!("GardenWalk2-1678923547")),
        ("namespaceSource", json!("user")),
        ("versionConfidence", json!("candidate")),
    ] {
        let mut changed = details.clone();
        changed[field] = value;
        assert!(eligible(&row, &changed, &exe, &db).is_none());
    }
    for name in ["夜の散歩 2", "New 夜の散歩", "Unrelated"] {
        let (db, row, details, exe) = golden("Garden Walk", name, "GardenWalk")?;
        assert!(eligible(&row, &details, &exe, &db).is_none());
    }
    db.execute(
        "UPDATE listing SET metadata=json_set(metadata,'$.version','v0.5.10')",
        [],
    )?;
    assert!(eligible(&row, &details, &exe, &db).is_none());
    Ok(())
}

#[test]
fn project_article_is_conditional_on_local_title_and_no_competing_id() -> Result<()> {
    let (db, row, details, exe) = golden("My Garden Walk", "Garden Walk", "GardenWalk")?;
    assert!(eligible(&row, &details, &exe, &db).is_some());
    let mut rival = row.clone();
    rival["candidates"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"315","title":"Garden Walk","creator":"Lumen"}));
    assert!(eligible(&rival, &details, &exe, &db).is_none());
    db.execute("INSERT INTO listing VALUES('315','gardenwalk','{}')", [])?;
    assert!(eligible(&row, &details, &exe, &db).is_none());
    Ok(())
}

#[test]
fn a_launcher_wrapper_is_not_a_preference_or_an_unrelated_executable() -> Result<()> {
    let (db, row, mut details, exe) =
        golden("Garden Promenade", "Garden Promenade", "GardenPromenade")?;
    let wrapper = exe.with_file_name("Garden Promenade Launcher.exe");
    details["launchers"] = json!([wrapper, exe]);
    assert_eq!(paired_launcher(&row, &details), Some(exe.as_path()));
    assert!(eligible(&row, &details, &exe, &db).is_some());
    for name in [
        "Other Game Launcher.exe",
        "Garden Promenade 2 Launcher.exe",
        "Garden Promenade Launcher.bat",
    ] {
        details["launchers"] = json!([exe.with_file_name(name), exe]);
        assert!(paired_launcher(&row, &details).is_none());
        assert!(eligible(&row, &details, &exe, &db).is_none());
    }
    Ok(())
}

#[test]
fn brand_suffix_does_not_relax_provider_disagreement_on_technical_or_unrelated_names() {
    assert!(evidence::brand("Harbor Games", "Harbor"));
    for brand in [
        "Harbor Games 2",
        "Harbour Games",
        "Different",
        "Harbor Fan Patch",
    ] {
        assert!(!evidence::brand(brand, "Harbor"));
    }
    assert!(!evidence::brand("AB Games", "AB"));
}
#[test]
fn declared_credit_needs_the_full_work_developer_and_an_independent_receipt() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
        CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    let title = "Alice's Garden Walk";
    let creator = "Meadow Works";
    let thread = json!({"id":"314","title":title,"creator":creator});
    let listing =
        json!({"id":"314","title":title,"creator":creator,"version":"v0.7","prefixes":["7"]});
    db.execute(
        "INSERT INTO listing VALUES('314',?,'alicesgardenwalk',?,unixepoch())",
        params![title, listing.to_string()],
    )?;
    let key = Sha256::digest(
        b"/sam/latest_alpha/latest_data.php:games:likes:15:search:alice garden walk",
    );
    db.execute(
        "INSERT INTO receipt VALUES(?, '[\"314\"]',1,(SELECT seen FROM listing))",
        [&key[..]],
    )?;
    for abbreviated in [true, false] {
        let stem = if abbreviated {
            "AGW"
        } else {
            "AlicesGardenWalk"
        };
        let version = if abbreviated {
            "0.7"
        } else {
            "Chapter-II-Part-3"
        };
        let build = if abbreviated {
            "07-pc-crunched"
        } else {
            "Chapter-II-Part-3-pc"
        };
        let folder = Path::new("games").join(format!("AlicesGardenWalk-{build}"));
        let exe = folder.join(format!("{stem}.exe"));
        let identity = json!({"title":"Alice's garden walk by MEADOW WORKS","creator":null,
            "source":"literal config.name","hints":[stem],"conflictingTitles":[]});
        let mut details = json!({"fileIdentity":identity,"engine":"Ren'Py","launchers":[exe],
            "versionConfidence":"verified"});
        let row = json!({"thread":thread,"fileIdentity":identity,"candidates":[thread],"reason":"file_title_match",
            "queries":[{"field":"search","term":"Alice Garden Walk","pages":1,"results":1,"limited":false}],
            "version":version,"recordedChoices":[],"engine":"Ren'Py","path":folder});
        let ok = |row: &Value, details: &Value| eligible(row, details, &exe, &db).is_some();
        assert!(ok(&row, &details));
        for credit in [
            "Alice's Garden Walk by Meadow",
            "Alice's Garden Walk by Someone Else",
            "Alice's Garden Walk 2 by Meadow Works",
            "Alice's Garden Walk Remake by Meadow Works",
            "Alice's Garden Walk by Meadow Works DLC",
            "Alice's Garden Walk - Meadow Works",
        ] {
            let mut edited = row.clone();
            edited["fileIdentity"]["title"] = json!(credit);
            details["fileIdentity"] = edited["fileIdentity"].clone();
            assert!(!ok(&edited, &details), "{credit}");
        }
        details["fileIdentity"] = identity.clone();
        for (pointer, value) in [
            ("/reason", json!("filename_match")),
            ("/queries/0/limited", json!(true)),
            ("/queries/0/results", json!(2)),
            ("/version", json!("another")),
            ("/queries/0/field", json!("keyword")),
            ("/queries/0/term", json!("different")),
        ] {
            let mut edited = row.clone();
            *edited.pointer_mut(pointer).unwrap() = value;
            assert!(!ok(&edited, &details), "{pointer}");
        }
        for field in ["source", "hints"] {
            let mut edited = row.clone();
            edited["fileIdentity"][field] = Value::Null;
            details["fileIdentity"] = edited["fileIdentity"].clone();
            assert_eq!(ok(&edited, &details), field == "hints" && !abbreviated);
        }
        details["fileIdentity"] = identity;
        for sql in [
            "UPDATE receipt SET ids='[\"314\",\"555\"]'",
            "UPDATE receipt SET seen=seen-604801",
            "UPDATE listing SET metadata=json_set(metadata,'$.creator','Other developer')",
            "UPDATE listing SET metadata=json_set(metadata,'$.prefixes[0]','3')",
            "INSERT INTO listing SELECT '315',title,label,metadata,seen FROM listing",
        ] {
            db.execute_batch("SAVEPOINT incomplete")?;
            db.execute(sql, [])?;
            assert!(!ok(&row, &details), "{sql}");
            db.execute_batch("ROLLBACK TO incomplete; RELEASE incomplete")?;
        }
        db.execute_batch(
            "SAVEPOINT release; UPDATE listing SET metadata=json_set(metadata,'$.version','v0.8')",
        )?;
        assert_eq!(ok(&row, &details), !abbreviated);
        db.execute_batch("ROLLBACK TO release; RELEASE release")?;
    }
    Ok(())
}

fn scripted_release(episode: bool) -> Result<(Connection, Value, Value, std::path::PathBuf)> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
         CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
    )?;
    let (title, local, version, package, published) = if episode {
        (
            "FMW",
            "FMW",
            "S3-C4-E12-B",
            "FMW-S3-C4-E12-B-pc",
            "S3 Ch.4 Ep.12 B",
        )
    } else {
        (
            "Cedar Harbor",
            "Cedar Harbor .62",
            "Cedar Harbor .62",
            "CedarHarbor-62-pc",
            "v1.05",
        )
    };
    let thread = json!({"id":"61200","title":title,"creator":"River Studio","tags":["Story"]});
    let mut listing = thread.clone();
    listing["version"] = json!(published);
    listing["prefixes"] = json!(["7", "13"]);
    db.execute(
        "INSERT INTO listing VALUES('61200',?,?,?,unixepoch())",
        params![title, metadata::identity_key(title), listing.to_string()],
    )?;
    let key = Sha256::digest(format!(
        "/sam/latest_alpha/latest_data.php:games:likes:15:search:{}",
        title.to_ascii_lowercase()
    ));
    db.execute(
        "INSERT INTO receipt VALUES(?, '[\"61200\"]',1,(SELECT seen FROM listing))",
        [&key[..]],
    )?;
    let folder = Path::new("games").join(package);
    let exe = folder.join(format!("{title}.exe"));
    let identity = json!({"title":local,"source":"RPA options.rpy config.name","hints":[],"conflictingTitles":[]});
    let details = json!({"engine":"Ren'Py","fileIdentity":identity,"launchers":[exe],"fingerprint":"fixture",
        "namespace":format!("{}-1234567890",title.replace(' ',"")),"namespaceSource":"RPA options.rpy",
        "versionConfidence":"verified","versionSource":"RPA options.rpy config.version","versionEvidence":[
        {"confidence":"verified","source":"RPA options.rpy config.version","version":version},
        {"confidence":"candidate","source":"RPA options.rpyc config.version","version":version}]});
    let prior = if episode {
        json!({"field":"catalogue","term":title,"pages":0,"results":1,"limited":false})
    } else {
        json!({"field":"search","term":"Cedar Harbor 62","pages":1,"results":0,"limited":false})
    };
    let row = json!({"thread":thread,"candidates":[thread],"fileIdentity":identity,"recordedChoices":[],
        "engine":"Ren'Py","path":folder,"version":version,"reason":if episode {"filename_match"}else{"file_title_match"},
        "queries":[prior,{"field":if episode {"search"}else{"variant"},"term":title,"pages":1,"results":1,"limited":false}]});
    Ok((db, row, details, exe))
}

#[test]
fn scripted_releases_need_current_single_results_and_independent_matching_fields() -> Result<()> {
    for episode in [false, true] {
        let (db, row, details, exe) = scripted_release(episode)?;
        let check = |r: &Value, d: &Value| eligible(r, d, &exe, &db).is_some();
        assert!(check(&row, &details));
        for (pointer, replacement) in [
            ("/recordedChoices", json!(["315"])),
            ("/queries/0/results", json!(2)),
            ("/queries/1/term", json!("Other")),
            ("/queries/1/field", json!("creator")),
            ("/queries/1/pages", json!(2)),
            ("/queries/1/limited", json!(true)),
            ("/queries/1/results", json!(2)),
            ("/version", json!("1.3")),
            ("/thread/tags", json!(["Other"])),
        ] {
            let mut changed = row.clone();
            *changed.pointer_mut(pointer).unwrap() = replacement;
            assert!(!check(&changed, &details), "{pointer}");
        }
        for (pointer, replacement) in [
            ("/namespace", json!("Another-1234567890")),
            ("/namespaceSource", json!("user")),
            ("/versionSource", json!("folder")),
            ("/versionConfidence", json!("probable")),
            ("/versionEvidence/0/version", json!("disagreement")),
            ("/versionEvidence/1/source", json!("folder")),
            ("/versionEvidence/1/version", json!("disagreement")),
            ("/versionEvidence", json!([])),
        ] {
            let mut changed = details.clone();
            *changed.pointer_mut(pointer).unwrap() = replacement;
            assert!(!check(&row, &changed), "{pointer}");
        }
        for (key, value) in [
            ("creator", json!("Another Studio")),
            ("hints", json!(["Other"])),
            ("source", json!("folder")),
            ("conflictingTitles", json!(["Another"])),
        ] {
            let mut changed = row.clone();
            changed["fileIdentity"][key] = value;
            let mut other = details.clone();
            other["fileIdentity"] = changed["fileIdentity"].clone();
            assert!(!check(&changed, &other), "{key}");
        }
        db.execute_batch("UPDATE receipt SET ids='[\"71200\"]'")?;
        assert!(!check(&row, &details));
        db.execute_batch("UPDATE receipt SET ids='[\"61200\"]',seen=unixepoch()-605000")?;
        assert!(!check(&row, &details));
    }
    Ok(())
}

#[test]
fn no_inference_across_season_chapter_episode_branch_or_edition() -> Result<()> {
    for (episode, invalid) in [
        (
            true,
            vec![
                "S4 Ch.4 Ep.12 B",
                "S3 Ch.5 Ep.12 B",
                "S3 Ch.4 Ep.13 B",
                "S3 Ch.4 Ep.12 A",
                "S3 Ch.4 Ep.12",
                "S3 Ch.4 Ep.12 B Epilogue",
                "S3 Ch.4 Ep.12 B + DLC",
            ],
        ),
        (
            false,
            vec![
                "v1.05 - Chapter 2",
                "v1.05 Special Edition",
                "Version unknown",
                "",
            ],
        ),
    ] {
        let (db, row, details, exe) = scripted_release(episode)?;
        assert!(eligible(&row, &details, &exe, &db).is_some());
        for remote in invalid {
            db.execute(
                "UPDATE listing SET metadata=json_set(metadata,'$.version',?)",
                [remote],
            )?;
            assert!(eligible(&row, &details, &exe, &db).is_none(), "{remote}");
        }
    }
    let (db, row, details, exe) = scripted_release(false)?;
    for (folder, file) in [
        ("CedarHarbor-62-pc-fixed", "Cedar Harbor.exe"),
        ("CedarHarbor-2-62-pc", "Cedar Harbor.exe"),
        ("CedarHarbor-62-pc", "CH.exe"),
        ("CedarHarbor-62-pc", "Cedar Harbor DLC.exe"),
    ] {
        let mut changed = row.clone();
        let mut info = details.clone();
        let path = Path::new("games").join(folder);
        let launcher = path.join(file);
        changed["path"] = json!(path);
        info["launchers"] = json!([launcher]);
        assert!(
            eligible(&changed, &info, &launcher, &db).is_none(),
            "{folder}/{file}"
        );
    }
    for name in [
        "Cedar Harbor 62",
        "Cedar Harbor 2",
        "Cedar Harbor .62 Deluxe",
        "Cedar Harbor Epilogue .62",
        "Cedar Harbor Chapter 2 .62",
        "Cedar Harbor .63",
    ] {
        let mut changed = row.clone();
        let mut info = details.clone();
        changed["fileIdentity"]["title"] = json!(name);
        changed["version"] = json!(name);
        info["fileIdentity"] = changed["fileIdentity"].clone();
        for e in info["versionEvidence"].as_array_mut().unwrap() {
            e["version"] = json!(name);
        }
        assert!(eligible(&changed, &info, &exe, &db).is_none(), "{name}");
    }
    Ok(())
}

#[test]
fn shortened_declarations_need_exact_project_and_one_fresh_receipt() -> Result<()> {
    for (local, full, code, base, expected) in [
        (
            "Garden Cities",
            "The Garden Cities",
            "GardenCities",
            "GardenCities",
            f95_discovery::declared::ARTICLE,
        ),
        (
            "Paper Trails",
            "Penny O'Neil's Paper Trails",
            "POPT",
            "Penny O'Neil's Paper Trails",
            f95_discovery::declared::NAMED,
        ),
    ] {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
            CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
        )?;
        let thread = json!({"id":"314","title":full,"creator":"Lumen Projects","tags":["drama"]});
        let mut listing = thread.clone();
        listing["prefixes"] = json!(["7"]);
        listing["version"] = json!("v2.2"); // newer release, never inferred as the local version
        db.execute(
            "INSERT INTO listing VALUES('314',?,?,?,unixepoch())",
            params![full, metadata::identity_key(full), listing.to_string()],
        )?;
        let lookup = receipt::search_key("search", local);
        db.execute(
            "INSERT INTO receipt VALUES(?,'[\"314\"]',1,(SELECT max(seen) FROM listing))",
            [&lookup[..]],
        )?;
        let folder = Path::new("games").join(format!("{base}-1.03-pc"));
        let exe = folder.join(format!("{code}.exe"));
        let file = json!({"title":local,"creator":null,"hints":[code],"source":"literal config.name","conflictingTitles":[]});
        let data = json!({"fileIdentity":file,"engine":"Ren'Py","launchers":[exe],"fingerprint":"observed",
            "namespace":format!("{}-1678923547",local.replace(' ',"")), "namespaceSource":"loose Ren’Py script",
            "versionSource":"literal config.version","versionConfidence":"verified",
            "versionEvidence":[{"version":"1.03","source":"literal config.version","confidence":"verified"}]});
        let row = json!({"thread":thread,"fileIdentity":file,"candidates":[thread],"reason":"file_title_match",
            "queries":[{"field":"catalogue","pages":0,"results":1,"term":local,"limited":false}],
            "version":"1.03","recordedChoices":[],"engine":"Ren'Py","path":folder});
        let proof = |r: &Value, o: &Value, l: &Path| eligible_with_receipt(r, o, l, &db);
        assert_eq!(proof(&row, &data, &exe), Some((expected, None)));
        let mut fresh = row.clone();
        fresh["queries"][0]["field"] = json!("search");
        fresh["queries"][0]["pages"] = json!(1);
        assert_eq!(proof(&fresh, &data, &exe), Some((expected, None)));
        for (field, value) in [
            ("namespace", json!("Original-1678923547")),
            (
                "namespace",
                json!(format!("{}-0000000000", local.replace(' ', ""))),
            ),
            ("namespaceSource", json!("save directory")),
            ("versionConfidence", json!("probable")),
            ("versionSource", json!("file name")),
            ("launchers", json!([exe, folder.join("other.exe")])),
            ("versionEvidence", json!([])),
            (
                "versionEvidence",
                json!([{"version":"1.04","source":"literal config.version","confidence":"verified"}]),
            ),
        ] {
            let mut changed = data.clone();
            changed[field] = value;
            assert!(proof(&row, &changed, &exe).is_none(), "{field}");
        }
        for (field, value) in [
            ("title", json!("Season Two")),
            ("creator", json!("Different Studio")),
            ("hints", json!([])),
            ("hints", json!(["Launcher"])),
            ("hints", json!([code, code])),
            ("source", json!("save directory")),
            ("conflictingTitles", json!(["Another Game"])),
        ] {
            let mut changed = row.clone();
            changed["fileIdentity"][field] = value;
            let mut alternate = data.clone();
            alternate["fileIdentity"] = changed["fileIdentity"].clone();
            assert!(proof(&changed, &alternate, &exe).is_none(), "{field}");
        }
        let mut other = row.clone();
        other["version"] = json!("1.04");
        assert!(proof(&other, &data, &exe).is_none());
        for other in [
            format!("{base}-1.04-pc"),
            format!("{base} 2-1.03-pc"),
            format!("{base}-1.03-remake"),
            format!("{base}-1.03-pc-modded"),
        ] {
            let alternative = Path::new("games").join(other);
            let alternate = alternative.join(exe.file_name().unwrap());
            let mut changed = row.clone();
            changed["path"] = json!(alternative);
            let mut obs = data.clone();
            obs["launchers"] = json!([alternate]);
            assert!(proof(&changed, &obs, &alternate).is_none());
        }
        let mut conflict = row.clone();
        conflict["candidates"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"361","title":local,"creator":"Other"}));
        assert!(proof(&conflict, &data, &exe).is_none());
        for (field, value) in [
            ("field", json!("keyword")),
            ("term", json!("Garden")),
            ("results", json!(2)),
            ("limited", json!(true)),
        ] {
            let mut stale = row.clone();
            stale["queries"][0][field] = value;
            assert!(proof(&stale, &data, &exe).is_none());
        }
        db.execute(
            "INSERT INTO listing VALUES('361',?,?,'{}',unixepoch())",
            params![local, metadata::identity_key(local)],
        )?;
        assert!(proof(&row, &data, &exe).is_none());
        db.execute("DELETE FROM listing WHERE thread='361'", [])?;
        for edit in [
            "ids='[\"314\",\"361\"]'",
            "ids='[\"361\"]'",
            "ids='[\"314\"]',pages=2",
            "pages=1,seen=unixepoch()-604900",
        ] {
            db.execute(&format!("UPDATE receipt SET {edit}"), [])?;
            assert!(proof(&row, &data, &exe).is_none(), "{edit}");
        }
    }
    Ok(())
}
