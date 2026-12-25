use super::*;
use std::fs;

#[cfg(windows)]
#[test]
fn developer_credit_shortlist_keeps_the_cap_competitors_and_manual_holds() -> Result<()> {
    for limited in [true, false] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("games");
        let origin = "https://profile.test/";
        let owner = "0123456789abcdef01234567";
        let profile = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
        let home = dir.path().join("profiles").join(&profile);
        let folder = root.join("Skylark-1.23-pc");
        fs::create_dir_all(folder.join("game"))?;
        fs::create_dir_all(folder.join("renpy"))?;
        fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
        fs::copy(
            PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/hostname.exe"),
            folder.join("Skylark.exe"),
        )?;
        fs::write(
            folder.join("game/options.rpy"),
            "define config.name = _(\"Skylark\")\ndefine config.version = \"1.23\"\n",
        )?;
        let (document, credit, author, source, reason) = if limited {
            (
                "LICENSE.txt",
                "Studio Green - 2008\nThis game is developed by Studio Green.",
                "Studio Green",
                Value::Null,
                "search_limited",
            )
        } else {
            ("game/credits.txt","# Skylark credits file.\n== Story & Art ==\nBlueRabbit\n== Programming & Development ==\nBlueRabbit — Lead Programmer","Blue",json!("https://developer.test/credits"),"competing_threads")
        };
        let doc = folder.join(document);
        fs::write(&doc, credit)?;
        let mut db = Library::open_with_external(&home, None)?;
        db.execute(serde_json::from_value(
            json!({"op":"register","path":root}),
        )?)?;
        db.scan()?;
        db.db.execute(
            "INSERT INTO companion_cursor VALUES(?,?,1)",
            params![origin, owner],
        )?;
        let row = db.f95_discovery()?["rows"][0].clone();
        let install = row["installation"].as_str().context("Missing package")?;
        let thread = json!({"id":"7102","title":"Skylark","creator":author});
        let alt =
            json!({"id":"7103","title":if limited{"Skylark 2"}else{"Skylark"},"creator":"Sunrise"});
        let catalog = Connection::open(home.join("f95-catalogue.sqlite3"))?;
        catalog.execute_batch(
            "CREATE TABLE listing(thread TEXT,title TEXT,label TEXT,metadata TEXT,seen INTEGER);
              CREATE TABLE receipt(lookup BLOB,ids TEXT,pages INTEGER,seen INTEGER);",
        )?;
        for (value, release) in [(&thread, "S1 v1.23"), (&alt, "v2.23")] {
            let mut item = value.clone();
            item["prefixes"] = json!(["7"]);
            item["version"] = json!(release);
            catalog.execute(
                "INSERT INTO listing VALUES(?,?,?,?,unixepoch())",
                params![
                    value["id"].as_str(),
                    value["title"].as_str(),
                    metadata::identity_key(value["title"].as_str().unwrap()),
                    item.to_string()
                ],
            )?;
        }
        let prior = json!({"thread":null,"reason":reason,"candidates":[alt,thread],"failure":null,
            "queries":[{"field":"search","term":"Skylark","pages":if limited{3}else{1},
                "results":if limited{45}else{2},"limited":limited}]});
        let prior_text = serde_json::to_string_pretty(&prior)?;
        db.db.execute(
            "INSERT INTO f95_lookup VALUES(?,?,?)",
            params![install, row["evidence"].as_str(), prior_text],
        )?;
        let entries = [
            json!({"event":"credit","installation":install,"media":row["media"],"evidence":row["evidence"],
            "thread":"7102","title":"Skylark","creator":author,"version":"1.23",
            "credit":if limited{author}else{"BlueRabbit"},"aliasSource":source}),
        ];
        let selected = db.f95_selection(Some(&[row["media"].as_str().unwrap().to_owned()]))?;
        let clues = &selected["rows"][0]["rankedCandidates"];
        assert!(
            clues
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["id"] == "7102" && c["clues"].to_string().contains(" names ")),
            "{clues}"
        );
        let preview = run(&mut db, &profile, "preview", &entries, None)?;
        assert_eq!(preview["count"], 1, "{preview} row {row}");
        assert_eq!(preview["candidates"][0]["reviewOnly"], true);
        let digest = preview["digest"].as_str();
        db.db.execute(
            "INSERT INTO companion_interest_coverage VALUES(?,?,0)",
            params![origin, owner],
        )?;
        assert!(run(&mut db, &profile, "apply", &entries, digest)
            .unwrap_err()
            .to_string()
            .contains("refreshing"));
        assert!(run(&mut db, &profile, "preview", &entries, None).is_err());
        db.db
            .execute("UPDATE companion_interest_coverage SET complete=1", [])?;
        for (name, stale) in [
            ("credit", json!("Wrong developer")),
            ("version", json!("2.23")),
            ("creator", json!("Unknown")),
            ("media", json!("changed")),
            ("thread", json!("7103")),
            ("aliasSource", json!("file:///not-valid")),
        ] {
            let mut wrong = entries.clone();
            wrong[0][name] = stale;
            assert_eq!(run(&mut db, &profile, "preview", &wrong, None)?["count"], 0);
        }
        fs::write(&doc, format!("{credit}\n# Edited"))?;
        assert!(run(&mut db, &profile, "apply", &entries, digest).is_err());
        fs::write(&doc, credit)?;
        catalog.execute(
            "UPDATE listing SET seen=unixepoch()-605000 WHERE thread='7102'",
            [],
        )?;
        assert_eq!(
            run(&mut db, &profile, "preview", &entries, None)?["count"],
            0
        );
        catalog.execute(
            "UPDATE listing SET seen=unixepoch() WHERE thread='7102'",
            [],
        )?;
        if !limited {
            catalog.execute("UPDATE listing SET metadata=json_set(metadata,'$.version','v1.23') WHERE thread='7103'",[])?;
            assert_eq!(
                run(&mut db, &profile, "preview", &entries, None)?["count"],
                0
            );
            catalog.execute("UPDATE listing SET metadata=json_set(metadata,'$.version','v2.23') WHERE thread='7103'",[])?;
        }
        db.db.execute(
            "INSERT INTO f95_declined_match VALUES(?,'7102','earlier','old','{}','manual_review')",
            [install],
        )?;
        assert_eq!(
            run(&mut db, &profile, "preview", &entries, None)?["count"],
            0
        );
        db.db.execute("DELETE FROM f95_declined_match", [])?;
        let applied = run(&mut db, &profile, "apply", &entries, digest)?;
        drop(db);
        let mut db = Library::open_with_external(&home, None)?;
        assert_eq!(
            run(&mut db, &profile, "preview", &entries, None)?["count"],
            0
        );
        let stored = db.f95_discovery()?["rows"][0].clone();
        assert_eq!(stored["candidates"], prior["candidates"]);
        assert_eq!(stored["queries"], prior["queries"]);
        assert_eq!(stored["thread"]["id"], "7102");
        for include_details in [false, true] {
            let mut summary = BTreeMap::new();
            let detail = if include_details {
                BTreeSet::from([install.to_owned()])
            } else {
                BTreeSet::new()
            };
            db.f95_lookup_states(&mut summary, &detail)?;
            assert_eq!(summary[install]["limited"] == true, limited);
            assert_eq!(summary[install]["sameTitle"] == true, !limited);
            assert_eq!(summary[install]["candidates"].is_array(), include_details);
        }
        assert!(db.exact_installation_threads()?.is_empty());
        assert_eq!(db.pending_discovery_preview(origin, owner)?["count"], 0);
        assert_eq!(
            run(&mut db, &profile, "undo", &[], applied["receipt"].as_str())?["count"],
            1
        );
        assert_eq!(
            db.db
                .query_row("SELECT decision FROM f95_lookup", [], |r| r
                    .get::<_, String>(0))?,
            prior_text
        );
    }
    Ok(())
}
