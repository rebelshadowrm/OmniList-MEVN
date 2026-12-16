use super::*;
use std::io::Write;
fn archive(src: &Path, dest: &Path) -> Result<()> {
    let mut writer = zip::ZipWriter::new(fs::File::create(dest)?);
    for e in WalkDir::new(src) {
        let e = e?;
        if !e.file_type().is_file() {
            continue;
        }
        let name = e
            .path()
            .strip_prefix(src)?
            .to_str()
            .unwrap()
            .replace('\\', "/");
        writer.start_file(
            format!("release/{name}"),
            zip::write::SimpleFileOptions::default().unix_permissions(0o755),
        )?;
        writer.write_all(&fs::read(e.path())?)?;
    }
    writer.finish()?;
    Ok(())
}
#[test]
fn move_zip_update_reopen_and_rollback() -> Result<()> {
    let tmp = tempdir()?;
    let a = tmp.path().join("one");
    let b = tmp.path().join("two");
    fs::create_dir(&b)?;
    let original = a.join("Garden");
    game(&original, "1")?;
    let next = tmp.path().join("new");
    game(&next, "2")?;
    let options = next.join("game/options.rpy");
    fs::write(
        &options,
        fs::read_to_string(&options)?.replace("Garden-1699", "New-Saves"),
    )?;
    let zip = tmp.path().join("release.zip");
    archive(&next, &zip)?;
    let data = tmp.path().join("data");
    let mut db = Library::open(&data)?;
    for p in [&a, &b] {
        run(&mut db, json!({"op":"register","path":p}))?;
    }
    db.scan()?;
    let first = db.library()?["entries"][0].clone();
    let i = first["id"].as_str().unwrap();
    run(&mut db, json!({"op":"launch","installation":i,"wait":true}))?;
    let session = db.library()?["entries"][0]["sessions"][0].clone();
    if session["seconds"].is_null() {
        run(
            &mut db,
            json!({"op":"acknowledge_exit","session":session["id"]}),
        )?;
    }
    let snapshot = db.backup(i)?["snapshot"].as_str().unwrap().to_owned();
    let staged = db.stage(i, &b, None)?;
    let op = staged["operation"].as_str().unwrap();
    db.scan()?;
    assert_eq!(db.library()?["entries"].as_array().unwrap().len(), 1);
    db.switch(op, false)?;
    assert!(original.is_dir());
    let update = db.stage(i, &a, Some(&zip))?;
    let up = update["operation"].as_str().unwrap();
    assert_eq!(db.review(up)?["saveNamespace"], "New-Saves");
    let mut db = Library::open(&data)?;
    db.db.execute_batch("CREATE TEMP TRIGGER fail_activation BEFORE UPDATE OF status ON managed BEGIN SELECT RAISE(ABORT,'interrupted activation'); END;")?;
    assert!(db.switch(up, false).is_err());
    assert_eq!(
        db.active(i)?,
        Path::new(staged["destination"].as_str().unwrap())
    );
    db.db.execute_batch("DROP TRIGGER fail_activation")?;
    db.switch(up, false)?;
    db.scan()?;
    let after = db.library()?;
    let entries = after["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], i);
    assert_eq!(entries[0]["media"], first["media"]);
    assert_eq!(entries[0]["version"], "2");
    assert_eq!(entries[0]["versions"], json!(["1", "2"]));
    assert_eq!(entries[0]["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(
        db.check_snapshot(&snapshot, false, false)?["verified"],
        true
    );
    db.switch(up, true)?;
    db.switch(op, true)?;
    db.scan()?;
    let restored = db.library()?;
    assert_eq!(restored["entries"][0]["path"], first["path"]);
    assert_eq!(restored["entries"].as_array().unwrap().len(), 1);
    Ok(())
}
#[test]
fn stage_corruption_failure_and_reassociation() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let original = root.join("a");
    game(&original, "1")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let first = db.library()?["entries"][0].clone();
    let i = first["id"].as_str().unwrap();
    db.backup(i)?;
    let op = db.stage(i, &root, None)?;
    let target = Path::new(op["destination"].as_str().unwrap());
    fs::write(target.join("unexpected"), "changed")?;
    assert!(db.switch(op["operation"].as_str().unwrap(), false).is_err());
    assert_eq!(db.active(i)?, original.canonicalize()?);
    run(&mut db, json!({"op":"abandon","operation":op["operation"]}))?;
    let input = tmp.path().join("bad.zip");
    let mut writer = zip::ZipWriter::new(fs::File::create(&input)?);
    writer.start_file("../outside", zip::write::SimpleFileOptions::default())?;
    writer.write_all(b"unexpected")?;
    writer.finish()?;
    assert!(db.stage(i, &root, Some(&input)).is_err());
    assert!(!root.join("outside").exists());
    fs::rename(&original, root.join("renamed"))?;
    db.scan()?;
    let entries = db.library()?["entries"].as_array().unwrap().clone();
    assert_eq!(entries.len(), 2);
    let found = entries.iter().find(|e| e["available"] == true).unwrap();
    db.reassociate(i, found["id"].as_str().unwrap())?;
    db.scan()?;
    let entries = db.library()?["entries"].as_array().unwrap().clone();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], i);
    assert_eq!(entries[0]["snapshots"].as_array().unwrap().len(), 1);
    Ok(())
}
#[test]
fn portable_and_archived_manual_saves() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    let install = root.join("Unrelated-v2.4-pc");
    game(&install, "1")?;
    let portable = root.join("Ren'Py Data/Garden-1699");
    fs::create_dir_all(&portable)?;
    fs::write(portable.join("persistent"), "history")?;
    let d = renpy::detect(&install, None)?.unwrap();
    assert!(d
        .evidence
        .iter()
        .any(|e| e.provenance == "portable namespace" && e.persistent));
    fs::remove_file(install.join("game/options.rpy"))?;
    fs::write(install.join("game/scripts.rpa"), "opaque")?;
    fs::write(install.join("Garden.py"), "# launcher companion")?;
    let other = install.join(if cfg!(windows) {
        "Helper.exe"
    } else {
        "Helper.sh"
    });
    fs::write(other, "auxiliary")?;
    let manual = install.join("unusual");
    fs::create_dir(&manual)?;
    fs::write(manual.join("persistent"), [0x80, 0xff])?;
    let data = tmp.path().join("db");
    let mut db = Library::open(&data)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let entry = db.library()?["entries"][0].clone();
    assert_eq!(entry["version"], "2.4");
    assert_eq!(entry["detectedTitle"], "Garden");
    assert_eq!(
        entry["details"]["saveSuggestions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(entry["details"]["coverage"]
        .as_str()
        .unwrap()
        .contains("unresolved"));
    run(
        &mut db,
        json!({"op":"add_save","installation":entry["id"],"path":manual}),
    )?;
    let mut db = Library::open(&data)?;
    db.scan()?;
    let r = db.backup(entry["id"].as_str().unwrap())?;
    assert_eq!(r["files"], 2);
    Ok(())
}
#[cfg(windows)]
#[test]
fn detached_child_delays_post_session_snapshot() -> Result<()> {
    let tmp = tempdir()?;
    let path = tmp.path().join("game");
    game(&path, "1")?;
    let src = tmp.path().join("launcher.rs");
    fs::write(
        &src,
        r#"use std::{env,fs,process::Command,thread,time::Duration};
fn main(){if env::args().len()==1{Command::new("lib/runtime/Garden.exe").arg("runtime").spawn().unwrap();}
else{thread::sleep(Duration::from_millis(1250));fs::write("game/saves/persistent",b"final history").unwrap();}}"#,
    )?;
    assert!(std::process::Command::new("rustc")
        .arg(src)
        .arg("-o")
        .arg(path.join("Garden.exe"))
        .status()?
        .success());
    fs::create_dir_all(path.join("lib/runtime"))?;
    fs::copy(path.join("Garden.exe"), path.join("lib/runtime/Garden.exe"))?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":path}))?;
    db.scan()?;
    let i = db.library()?["entries"][0]["id"].clone();
    run(
        &mut db,
        json!({"op":"configure","installation":i,"post_backup":true}),
    )?;
    run(&mut db, json!({"op":"launch","installation":i}))?;
    run(&mut db, json!({"op":"launch","installation":i,"wait":true}))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let library = db.library()?;
        if library["entries"][0]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["state"] != "observing")
        {
            break;
        }
        ensure!(
            std::time::Instant::now() < deadline,
            "Session observer timed out"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let entry = db.library()?["entries"][0].clone();
    assert_eq!(entry["sessions"][0]["state"], "process tree exited");
    assert!(entry["sessions"][0]["seconds"].as_u64().unwrap() >= 1);
    assert_eq!(entry["sessions"].as_array().unwrap().len(), 2);
    assert!(entry["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .all(|s| s["state"] == "process tree exited"));
    let manifest = db.check_snapshot(entry["snapshots"][0]["id"].as_str().unwrap(), true, false)?;
    assert!(manifest["manifest"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["relative"] == "persistent"));
    Ok(())
}

#[test]
fn save_base_precedence_and_dynamic_savedir() -> Result<()> {
    let tmp = tempdir()?;
    let install = tmp.path().join("release");
    game(&install, "1")?;
    let env = tmp.path().join("environment");
    let platform = tmp.path().join("default");
    for base in [&env, &platform, &tmp.path().join("Ren'Py Data")] {
        fs::create_dir_all(base.join("Garden-1699"))?;
    }
    let d = renpy::detect_with_env(&install, Some(&platform), Some(&env))?.unwrap();
    assert_eq!(d.saves.len(), 4);
    assert_eq!(d.expected_save, Some(env.join("Garden-1699")));
    let file = install.join("game/options.rpy");
    let mut opt = fs::read_to_string(&file)?;
    opt.push_str("\ndefine config.savedir = custom_path()\n");
    fs::write(file, opt)?;
    let d = renpy::detect_with_env(&install, Some(&platform), Some(&env))?.unwrap();
    assert!(d.coverage.contains("unresolved"));
    assert!(d.expected_save.is_none());
    Ok(())
}
#[test]
fn mac_bundle_layout_keeps_launcher_outside_resources() -> Result<()> {
    let tmp = tempdir()?;
    let bundle = tmp.path().join("Story.app/Contents");
    let path = bundle.join("Resources/autorun");
    game(&path, "3")?;
    fs::create_dir_all(bundle.join("MacOS"))?;
    fs::write(bundle.join("MacOS/Story"), "fixture")?;
    let d = renpy::detect(&path, None)?.unwrap();
    assert_eq!(d.version.as_deref(), Some("3"));
    #[cfg(target_os = "macos")]
    assert_eq!(d.launcher, Some(bundle.join("MacOS/Story").canonicalize()?));
    Ok(())
}

#[test]
fn phase_one_database_and_snapshot_survive_upgrade() -> Result<()> {
    let tmp = tempdir()?;
    let home = tmp.path().join("database");
    let game_dir = tmp.path().join("release");
    game(&game_dir, "1")?;
    fs::create_dir(&home)?;
    let db = Connection::open(home.join("library.sqlite3"))?;
    db.execute_batch(include_str!("../../tests/fixtures/library-v1.sql"))?;
    let canonical = game_dir.canonicalize()?;
    let path = path_text(&canonical)?;
    db.execute("INSERT INTO root VALUES(?)", [path])?;
    db.execute("INSERT INTO media VALUES('media','Night Garden')", [])?;
    db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES('original','media',?1,?1,'Night Garden',1)",[path])?;
    db.execute(
        "INSERT INTO launch(installation,pid) VALUES('original',42)",
        [],
    )?;
    let folder = home.join("snapshots/legacy");
    fs::create_dir_all(&folder)?;
    let blob = folder.join("0");
    fs::write(&blob, b"history")?;
    let manifest=json!({"locations":[path],"files":[{"location":0,"relative":"persistent","bytes":7,"sha256":crate::preservation::hash(&blob)?.1}]}).to_string();
    fs::write(folder.join("manifest.json"), &manifest)?;
    db.execute(
        "INSERT INTO snapshot(id,installation,manifest) VALUES('legacy','original',?)",
        [manifest],
    )?;
    drop(db);
    let mut db = Library::open(&home)?;
    db.scan()?;
    let entry = db.library()?["entries"][0].clone();
    assert_eq!(entry["id"], "original");
    assert_eq!(entry["launches"].as_array().unwrap().len(), 1);
    assert_eq!(db.check_snapshot("legacy", true, false)?["verified"], true);
    Ok(())
}
