use super::*;
use crate::metadata::{compare, package};
use std::{io::Write, time::Instant};

#[test]
fn package_versions_keep_channel_and_title_numbers() {
    for (name, version) in [
        ("23Sisters-0.07c-pc", "0.07c"),
        ("30YearOldVirgin-0.36.dv-pc", "0.36.dv"),
        ("A_Fathers_Sins-Chapter_34_public-pc", "Chapter 34 public"),
        ("AHeartfeltVisit-CHP.2.5-win", "CHP.2.5"),
        ("A Wife And Mother Version 0.130", "0.130"),
        ("Project 2024 Version 1.2.zip", "1.2"),
        ("Forest Story v1.0.2 Extras+Walkthrough", "1.0.2"),
        ("FamilyStory-0.07_extended_supporter-pc", "0.07"),
        ("Story-0.8.12r1-pc", "0.8.12r1"),
        ("Journey-Ch5.5-pc", "Ch5.5"),
        ("Journey-Chapters1-12-pc", "Chapters1-12"),
    ] {
        assert_eq!(package(name).unwrap().1, version, "{name}");
    }
    assert_eq!(package("Project 2024"), None);
    assert_eq!(package("Project 1.2 random extra numbers 99"), None);
    assert_eq!(package("Project 23-0.07c-pc").unwrap().0, "Project 23");
    assert!(compare("0.07c", "0.09d").unwrap().is_lt());
    assert!(compare("0.36.dv", "0.37").is_none());
    assert!(compare("Chapter 34 public", "34.1").is_none());
}

#[test]
fn stock_template_version_is_evidence_and_authored_one_is_preserved() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    let starter = root.join("Starter");
    let authored = root.join("Authored");
    game(&starter, "1.0")?;
    game(&authored, "1.0")?;
    fs::write(starter.join("game/options.rpy"), "define config.name = \"Starter\"\n## The version of the game.\n\ndefine config.version = \"1.0\"\n")?;
    let first = renpy::detect(&starter, None)?.unwrap();
    assert!(first.version.is_none());
    assert!(first
        .version_evidence
        .iter()
        .any(|v| v["version"] == "1.0" && v["confidence"] == "template"));
    let second = renpy::detect(&authored, None)?.unwrap();
    assert_eq!(second.version.as_deref(), Some("1.0"));
    assert_eq!(second.version_confidence, "verified");
    Ok(())
}

#[test]
fn chapter_and_numbered_copies_only_group_by_explicit_choice() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    game(&root.join("Book-Chapters1-12-pc"), "Chapters1-12")?;
    game(&root.join("Book-0.14-pc"), "0.14")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(db.scan()?["detected"], 2);
    let first = db.library()?;
    let copies = first["entries"].as_array().unwrap();
    assert_eq!(first["media"].as_array().unwrap().len(), 2);
    assert_ne!(copies[0]["media"], copies[1]["media"]);
    assert!(compare("Chapters1-12", "0.14").is_none());
    run(
        &mut db,
        json!({"op":"link","installation":copies[1]["id"],"media":copies[0]["media"]}),
    )?;
    db.scan()?;
    let grouped = db.library()?;
    assert_eq!(grouped["media"].as_array().unwrap().len(), 1);
    assert_eq!(
        grouped["media"][0]["installations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for original in copies {
        let found = grouped["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == original["id"])
            .unwrap();
        for key in ["path", "launcher", "version"] {
            assert_eq!(found[key], original[key]);
        }
    }
    run(
        &mut db,
        json!({"op":"unlink","installation":copies[1]["id"]}),
    )?;
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 2);
    Ok(())
}

#[test]
fn nested_platform_duplicate_and_reversible_grouping() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("library");
    let top = root.join("Parent-v1.0-pc");
    game(&top, "1.0")?;
    let embedded = top.join("Garden.app/Contents/Resources/autorun");
    game(&embedded, "1.0")?;
    fs::write(embedded.join("Garden.py"), "# launcher")?;
    fs::create_dir_all(embedded.ancestors().nth(2).unwrap().join("MacOS"))?;
    let nested = top.join("Versions/releases/Release");
    game(&nested, "2.0")?;
    let scan_db = tmp.path().join("db");
    let mut db = Library::open(&scan_db)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert!(run(&mut db, json!({"op":"register","path":top})).is_err());
    // Simulate the original scanner's retained record and launcher history.
    db.db.execute(
        "INSERT INTO media VALUES('legacy','Old embedded record')",
        [],
    )?;
    db.db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('legacy','legacy',?,?,'Night Garden',1)",params![path_text(&embedded.canonicalize()?)?,path_text(&root.canonicalize()?)?])?;
    db.db.execute(
        "INSERT INTO launch(installation,pid) VALUES('legacy',42)",
        [],
    )?;
    assert_eq!(db.scan()?["detected"], 2);
    let library = db.library()?;
    assert_eq!(library["media"].as_array().unwrap().len(), 2);
    assert!(library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["id"] == "legacy"
            && i["embeddedIn"].is_string()
            && i["launches"].as_array().unwrap().len() == 1));
    let first = library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["version"] == "1.0")
        .unwrap();
    let second = library["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["version"] == "2.0")
        .unwrap();
    run(
        &mut db,
        json!({"op":"link","installation":second["id"],"media":first["media"]}),
    )?;
    run(
        &mut db,
        json!({"op":"set_active","installation":first["id"]}),
    )?;
    let grouped = db.library()?;
    assert_eq!(grouped["media"][0]["active"], first["id"]);
    assert_eq!(grouped["media"][0]["newest"], second["id"]);
    assert_eq!(
        grouped["media"][0]["installations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let plan = run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":true}),
    )?;
    assert_eq!(plan["version"], "2.0");
    let mut outdated = plan.clone();
    outdated["from"] = json!("different installation path");
    assert!(run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":false,"expected":outdated}),
    )
    .is_err());
    run(
        &mut db,
        json!({"op":"local_replacement","installation":second["id"],"preview":false,"expected":plan}),
    )?;
    assert_eq!(db.library()?["media"][0]["active"], second["id"]);
    assert_eq!(
        db.library()?["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == first["id"])
            .unwrap()["snapshots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    run(&mut db, json!({"op":"unlink","installation":second["id"]}))?;
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 2);
    assert!(top.is_dir() && nested.is_dir());
    Ok(())
}

#[test]
fn metadata_reconciliation_keeps_historical_evidence_separate() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("Other-5.0-pc");
    game(&root, "0.07c")?;
    fs::write(root.join("log.txt"), "Game version: 0.06b\n")?;
    let mut zip = zip::ZipWriter::new(fs::File::create(root.join("game/saves/prior.save"))?);
    zip.start_file("json", zip::write::SimpleFileOptions::default())?;
    zip.write_all(br#"{"_version":"0.05a","_ctime":10}"#)?;
    zip.start_file("log", zip::write::SimpleFileOptions::default())?;
    zip.write_all(&[0x80, 0xff])?;
    zip.finish()?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    db.external = None;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let original = db.library()?["entries"][0].clone();
    assert_eq!(original["version"], "0.07c");
    let evidence = original["details"]["versionEvidence"].as_array().unwrap();
    assert_eq!(evidence.len(), 3);
    assert!(evidence
        .iter()
        .any(|item| item["version"] == "0.06b" && item["confidence"] == "historical"));
    assert!(evidence.iter().all(|item| item["version"] != "0.05a"));
    assert_eq!(
        db.play_preview(0, true)?["rows"][0]["saveEvidence"],
        "unverified_files"
    );
    run(
        &mut db,
        json!({"op":"configure","installation":original["id"],"version":"User release"}),
    )?;
    db.scan()?;
    let refreshed = db.library()?["entries"][0].clone();
    assert_eq!(refreshed["id"], original["id"]);
    assert_eq!(refreshed["version"], "User release");
    Ok(())
}

#[test]
fn thousand_installation_discovery_and_non_mutating_preview() -> Result<()> {
    let tmp = tempdir()?;
    let base = tmp.path().join("discovery");
    let left = base.join("left");
    let right = base.join("right");
    for n in 0..1000 {
        let dir = (if n < 500 { &left } else { &right }).join(format!("Title {n:04}-1.2-pc"));
        fs::create_dir_all(dir.join("renpy"))?;
        fs::create_dir(dir.join("game"))?;
        fs::write(dir.join("game/script.rpyc"), "opaque script fixture")?;
        fs::write(dir.join("renpy/bootstrap.py"), "fixture")?;
    }
    let mut db = Library::open(&tmp.path().join("db"))?;
    let preview = db.discover(Some(&base))?;
    assert_eq!(preview["recommendations"].as_array().unwrap().len(), 2);
    assert!(db.library()?["entries"].as_array().unwrap().is_empty());
    let now = Instant::now();
    run(&mut db, json!({"op":"register","path":left}))?;
    let uncovered = db.discover(Some(&base))?;
    assert_eq!(uncovered["recommendations"].as_array().unwrap().len(), 1);
    run(&mut db, json!({"op":"register","path":right}))?;
    assert_eq!(db.scan()?["detected"], 1000);
    let scanned = now.elapsed();
    let now = Instant::now();
    assert_eq!(db.library()?["media"].as_array().unwrap().len(), 1000);
    eprintln!(
        "1000 games: scan and preview {scanned:?}, library {:?}",
        now.elapsed()
    );
    Ok(())
}

#[test]
fn improved_package_title_retains_a_legacy_installation_id() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let install = root.join("Bangcity Version 0.11c");
    fs::create_dir_all(install.join("game"))?;
    fs::write(install.join("game/script.rpyc"), "opaque script fixture")?;
    fs::create_dir_all(install.join("renpy"))?;
    fs::write(install.join("renpy/bootstrap.py"), "# fixture")?;
    let path = install.canonicalize()?;
    let mut db = Library::open(&tmp.path().join("data"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.db
        .execute("INSERT INTO media VALUES('old','Custom library title')", [])?;
    db.db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('legacy','old',?,?,'Bangcity Version 0.11c',1)",params![path_text(&path)?,path_text(&root.canonicalize()?)?])?;
    db.db.execute(
        "INSERT INTO preference(installation,version) VALUES('legacy','My release')",
        [],
    )?;
    db.scan()?;
    let lib = db.library()?;
    assert_eq!(lib["entries"].as_array().unwrap().len(), 1);
    assert_eq!(lib["entries"][0]["id"], "legacy");
    assert_eq!(lib["entries"][0]["title"], "Custom library title");
    assert_eq!(lib["entries"][0]["version"], "My release");
    Ok(())
}

#[test]
fn zip_filename_provides_probable_version_for_unnamed_wrappers() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let original = root.join("game");
    game(&original, "1.0")?;
    let source = tmp.path().join("Game-Chapter_34_public-pc.zip");
    let mut writer = zip::ZipWriter::new(fs::File::create(&source)?);
    for (name, contents) in [
        ("wrapper/game/scripts.rpa", "archive fixture"),
        ("wrapper/renpy/bootstrap.py", "# fixture"),
    ] {
        writer.start_file(name, zip::write::SimpleFileOptions::default())?;
        writer.write_all(contents.as_bytes())?;
    }
    writer.finish()?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let id = db.library()?["entries"][0]["id"].clone();
    let result = run(
        &mut db,
        json!({"op":"stage","installation":id,"root":root,"source":source}),
    )?;
    assert_eq!(result["version"], "Chapter 34 public");
    Ok(())
}

#[test]
fn interrupted_root_scan_drops_uncommitted_discoveries() -> Result<()> {
    use std::thread;
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    for i in 0..300 {
        let p = root.join(format!("Story {i}"));
        fs::create_dir_all(p.join("renpy"))?;
        fs::create_dir(p.join("game"))?;
        fs::write(p.join("game/script.rpyc"), "opaque script fixture")?;
        fs::write(p.join("renpy/bootstrap.py"), "# fixture")?;
    }
    let mut ui = Library::open(&tmp.path().join("db"))?;
    run(&mut ui, json!({"op":"register","path":root}))?;
    let home = ui.home.clone();
    let worker = thread::spawn(move || Library::open(&home)?.scan());
    let started = Instant::now();
    while run(&mut ui, json!({"op":"scan_status"}))?["running"] != true {
        ensure!(
            started.elapsed() < Duration::from_secs(5),
            "Scan never started"
        );
        thread::sleep(Duration::from_millis(5));
    }
    run(&mut ui, json!({"op":"cancel_scan"}))?;
    assert_eq!(worker.join().unwrap()?["cancelled"], true);
    assert!(ui.library()?["entries"].as_array().unwrap().is_empty());
    assert_eq!(
        run(&mut ui, json!({"op":"scan_root","path":root}))?["detected"],
        300
    );
    Ok(())
}
#[test]
fn organizing_parent_and_cross_engine_copy_keep_launch_targets() -> Result<()> {
    let scratch = tempdir()?;
    let root = scratch.path().join("library");
    let other = root.join("Other");
    fs::create_dir_all(other.join("renpy"))?;
    fs::create_dir_all(other.join("game/saves"))?;
    fs::write(other.join("renpy/bootstrap.py"), "runtime only")?;
    let original = other.join("Night Garden-1.0");
    game(&original, "1.0")?;
    let download = root.join("Downloads/Night Garden-2.0");
    fs::create_dir_all(download.join("resources/app"))?;
    for marker in ["chrome_100_percent.pak", "icudtl.dat"] {
        fs::write(download.join(marker), "layout fixture")?;
    }
    fs::write(
        download.join("resources/app/package.json"),
        r#"{"productName":"Night Garden","name":"night-garden","version":"2.0"}"#,
    )?;
    let electron = download.join(if cfg!(windows) {
        "Night Garden.exe"
    } else {
        "Night Garden"
    });
    fs::write(&electron, "launcher fixture; never executed")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&electron, fs::Permissions::from_mode(0o755))?;
    }

    let mut db = Library::open_with_external(&scratch.path().join("data"), None)?;
    assert_eq!(
        run(&mut db, json!({"op":"detect","path":other}))?,
        Value::Null
    );
    let preview = run(&mut db, json!({"op":"discover","path":root}))?;
    assert_eq!(preview["entries"].as_array().unwrap().len(), 2);
    assert!(db.library()?["entries"].as_array().unwrap().is_empty());
    run(&mut db, json!({"op":"register","path":root}))?;
    let scanned = run(&mut db, json!({"op":"scan"}))?;
    assert_eq!(scanned["detected"], 2);
    let view = db.library()?;
    let entries = view["entries"].as_array().unwrap();
    let old = entries
        .iter()
        .find(|e| e["details"]["engine"] == "Ren'Py")
        .unwrap();
    let new = entries
        .iter()
        .find(|e| e["details"]["engine"] == "Electron")
        .unwrap();
    assert_ne!(old["media"], new["media"]);
    assert_ne!(old["launcher"], new["launcher"]);
    assert_eq!(new["launcher"], json!(electron.canonicalize()?));
    assert!(new["saves"].as_array().unwrap().is_empty());
    assert!(new["details"]["coverage"]
        .as_str()
        .unwrap()
        .contains("compatibility is unknown"));
    db.group(new["id"].as_str().unwrap(), old["media"].as_str())?;
    let summary = db.library()?;
    let item = &summary["media"][0];
    assert_eq!(item["active"], old["id"]);
    assert_eq!(item["update"], Value::Null);
    assert!(db
        .local_replacement(new["id"].as_str().unwrap(), true, None)
        .unwrap_err()
        .to_string()
        .contains("compatibility is unknown"));
    fs::rename(&original, scratch.path().join("unavailable-copy"))?;
    run(&mut db, json!({"op":"scan"}))?;
    assert_eq!(db.library()?["media"][0]["active"], old["id"]);
    Ok(())
}
