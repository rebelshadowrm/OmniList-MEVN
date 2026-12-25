use super::*;
fn tempdir() -> std::io::Result<tempfile::TempDir> {
    tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)
}
fn game(path: &Path, version: &str) -> Result<()> {
    fs::create_dir_all(path.join("renpy"))?;
    fs::write(path.join("renpy/bootstrap.py"), "# engine fixture")?;
    fs::create_dir_all(path.join("game/saves/auto"))?;
    fs::write(path.join("game/saves/auto/1-LT1.save"), [0x80, 0x04, 0x00])?;
    fs::write(path.join("game/options.rpy"),format!("define config.name = _(\"Night Garden\")\ndefine config.version = \"{version}\"\ndefine config.save_directory = \"Garden-1699\""))?;
    #[cfg(windows)]
    fs::copy(
        PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/hostname.exe"),
        path.join("Garden.exe"),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path.join("Garden.sh"), "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(path.join("Garden.sh"), fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}
fn run(db: &mut Library, request: Value) -> Result<Value> {
    db.execute(serde_json::from_value(request)?)
}

#[test]
fn storage_moves_are_owned_by_folder_and_require_a_current_preview() -> Result<()> {
    let t = tempdir()?;
    let source = t.path().join("Library");
    let nested = source.join("Different root");
    let similar = t.path().join("Library Extra");
    let destination = t.path().join("Archive");
    let backup = t.path().join("Backups");
    let first = source.join("First");
    let second = source.join("Second");
    let inner = first.join("Inside a game");
    for (path, version) in [
        (first.clone(), "1.1"),
        (second.clone(), "2.2"),
        (nested.join("Owned here"), "3.3"),
        (similar.join("Other root"), "4.4"),
    ] {
        game(&path, version)?;
    }
    for path in [&destination, &backup, &inner] {
        fs::create_dir(path)?;
    }
    let home = t.path().join("profile");
    let mut db = Library::open_with_external(&home, None)?;
    for path in [&source, &similar, &destination, &backup] {
        run(&mut db, json!({"op":"register","path":path}))?;
    }
    // Older databases can have overlapping roots from before registration blocked them.
    for path in [&nested, &inner] {
        db.db.execute(
            "INSERT INTO root VALUES(?)",
            [path_text(&directory(path)?)?],
        )?;
    }
    for path in [&nested, &source, &similar, &destination, &backup, &inner] {
        run(&mut db, json!({"op":"scan_root","path":path}))?;
    }
    run(
        &mut db,
        json!({"op":"root_settings","path":backup,"name":"Backups","role":"backup"}),
    )?;
    let library = db.library()?;
    let entries = library["entries"].as_array().unwrap();
    let version = |v: &str| entries.iter().find(|e| e["version"] == v).unwrap();
    let old = version("1.1");
    let new = version("2.2");
    let nested_install = version("3.3");
    let lookalike = version("4.4");
    assert_eq!(nested_install["root"], json!(directory(&nested)?));
    assert_eq!(lookalike["root"], json!(directory(&similar)?));
    run(
        &mut db,
        json!({"op":"link","installation":new["id"],"media":old["media"]}),
    )?;
    let storage = db.storage()?;
    let folders = storage["directories"].as_array().unwrap();
    let folder = |p: &Path| {
        folders
            .iter()
            .find(|r| r["path"] == json!(p.canonicalize().unwrap()))
            .unwrap()
    };
    assert_eq!(folder(&source)["installed"], 2);
    assert_eq!(folder(&nested)["installed"], 1);
    assert_eq!(folder(&destination)["installed"], 0);
    assert_eq!(folder(&destination)["moveDestination"], true);
    assert_eq!(folder(&inner)["moveDestination"], false);
    assert_eq!(folder(&backup)["moveDestination"], false);
    assert!(folder(&source)["freeOnVolume"].is_number());

    let preview = |dst: &Path, ids: Value| {
        json!({
            "op":"storage_move","source":source,"destination":dst,"installations":ids
        })
    };
    let single = json!([old["id"]]);
    assert!(run(&mut db, preview(&source, single.clone())).is_err());
    assert!(run(&mut db, preview(&backup, single.clone())).is_err());
    assert!(
        run(&mut db, preview(&inner, json!([new["id"]])))?["rows"][0]["error"]
            .as_str()
            .unwrap()
            .contains("inside a game")
    );
    assert_eq!(
        run(&mut db, preview(&destination, single))?["rows"][0]["version"],
        "1.1"
    );
    let mut request = preview(
        &destination,
        json!([old["id"], new["id"], nested_install["id"], lookalike["id"]]),
    );
    let review = run(&mut db, request.clone())?;
    assert_eq!(review["fits"], true);
    assert_eq!(review["rows"][0]["version"], "1.1");
    assert_eq!(review["rows"][1]["version"], "2.2");
    assert!(review["rows"][2]["error"].is_string());
    assert!(review["rows"][3]["error"].is_string());
    assert_eq!(fs::read_dir(&destination)?.count(), 0);
    let ids = vec![old["id"].as_str().unwrap().to_owned()];
    let small = db.storage_move(&source, &destination, &ids, None, |_| Some(0))?;
    assert_eq!(small["fits"], false);
    assert!(db
        .storage_move(
            &source,
            &destination,
            &ids,
            small["digest"].as_str(),
            |_| Some(0)
        )
        .unwrap_err()
        .to_string()
        .contains("Insufficient free space"));
    let unmeasured = db.storage_move(&source, &destination, &ids, None, |_| None)?;
    assert!(unmeasured["fits"].is_null());
    assert_eq!(fs::read_dir(&destination)?.count(), 0);
    request["digest"] = review["digest"].clone();
    fs::write(first.join("changed.txt"), "make the copy estimate stale")?;
    assert!(run(&mut db, request.clone())
        .unwrap_err()
        .to_string()
        .contains("Preview it again"));
    assert_eq!(fs::read_dir(&destination)?.count(), 0);
    request.as_object_mut().unwrap().remove("digest");
    request["digest"] = run(&mut db, request.clone())?["digest"].clone();
    let staged = run(&mut db, request.clone())?;
    assert_eq!(staged["staged"], 2);
    assert!(run(&mut db, request).is_err());
    let reopened = Library::open_with_external(&home, None)?.library()?;
    for previous in [old, new] {
        let row = reopened["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == previous["id"])
            .unwrap();
        assert_eq!(row["media"], old["media"]);
        assert_eq!(row["path"], previous["path"]);
        assert_eq!(row["version"], previous["version"]);
        assert_eq!(row["operations"][0]["status"], "ready");
        assert_eq!(
            fs::read(Path::new(row["path"].as_str().unwrap()).join("game/saves/auto/1-LT1.save"))?,
            [0x80, 0x04, 0x00]
        );
    }
    fs::rename(&destination, t.path().join("Disconnected"))?;
    let storage = db.storage()?;
    let missing_path = json!(t.path().join("Archive"));
    let disconnected = storage["directories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["path"] == missing_path)
        .unwrap();
    assert_eq!(disconnected["available"], false);
    assert!(disconnected["freeOnVolume"].is_null());
    assert!(run(&mut db, preview(&destination, json!([old["id"]]))).is_err());
    Ok(())
}
fn archived_options(path: &Path, source: &str) -> Result<()> {
    use std::io::Write;
    let key = 0x42424242_u32;
    let mut index = b"\x80\x02}q\0X\x0b\0\0\0options.rpyq\x01]q\x02J".to_vec();
    index.extend((34 ^ key).to_le_bytes());
    index.push(b'J');
    index.extend((source.len() as u32 ^ key).to_le_bytes());
    index.extend(b"U\0\x87q\x03as.");
    let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    zlib.write_all(&index)?;
    let mut archive = fs::File::create(path)?;
    writeln!(archive, "RPA-3.0 {:016x} {:08x}", 34 + source.len(), key)?;
    archive.write_all(source.as_bytes())?;
    archive.write_all(&zlib.finish()?)?;
    Ok(())
}
#[test]
fn acceptance() -> Result<()> {
    let tmp = tempdir()?;
    let base = tmp.path();
    let a = base.join("drive-a");
    let b = base.join("drive-b");
    let ext = base.join("RenPy");
    let second = b.join("deep/copy");
    game(&a, "1.0")?;
    game(&second, "2.0")?;
    fs::create_dir_all(ext.join("Garden-1699"))?;
    fs::write(ext.join("Garden-1699/persistent"), b"read-history")?;
    let home = base.join("data");
    let mut db = Library::open(&home)?;
    db.external = Some(ext);
    for p in [&a, &b] {
        run(&mut db, json!({"op":"register","path":p}))?;
    }
    assert_eq!(run(&mut db, json!({"op":"scan"}))?["detected"], 2);
    let library = db.library()?;
    let entries = library["entries"].as_array().unwrap();
    let first = entries.iter().find(|e| e["version"] == "1.0").unwrap();
    let other = entries.iter().find(|e| e["version"] == "2.0").unwrap();
    assert_ne!(first["media"], other["media"]);
    assert_eq!(first["candidates"][0]["confidence"], 0.65);
    assert_eq!(first["saves"].as_array().unwrap().len(), 2);
    let inst = &first["id"];
    run(
        &mut db,
        json!({"op":"dismiss","installation":inst,"media":other["media"]}),
    )?;
    assert!(db.library()?["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| &e["id"] == inst)
        .unwrap()["candidates"]
        .as_array()
        .unwrap()
        .is_empty());
    run(
        &mut db,
        json!({"op":"link","installation":other["id"],"media":first["media"]}),
    )?;
    let backup = run(&mut db, json!({"op":"backup","installation":inst}))?;
    let sid = &backup["snapshot"];
    assert_eq!(backup["files"], 2);
    let preview = run(&mut db, json!({"op":"preview","snapshot":sid}))?;
    assert_eq!(preview["verified"], true);
    fs::write(a.join("game/saves/auto/1-LT1.save"), "later")?;
    let restored = run(&mut db, json!({"op":"restore","snapshot":sid}))?;
    let recovery = Path::new(restored["recovery"].as_str().unwrap());
    for f in preview["manifest"]["files"].as_array().unwrap() {
        let rel = f["relative"].as_str().unwrap();
        let content = fs::read(recovery.join(f["location"].to_string()).join(rel))?;
        if rel == "persistent" {
            assert_eq!(content, b"read-history")
        } else {
            assert_eq!(content, [0x80, 0x04, 0x00])
        }
    }
    assert_eq!(fs::read(a.join("game/saves/auto/1-LT1.save"))?, b"later");
    assert!(run(&mut db, json!({"op":"launch","installation":inst}))?["pid"].is_number());
    fs::rename(&b, base.join("unplugged"))?;
    assert_eq!(
        run(&mut db, json!({"op":"scan"}))?["warnings"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let reopened = Library::open(&home)?.library()?;
    let records = reopened["entries"].as_array().unwrap();
    assert_eq!(records.len(), 2);
    assert!(records.iter().all(|e| e["media"] == first["media"]));
    assert_eq!(
        records.iter().find(|e| e["id"] == other["id"]).unwrap()["available"],
        false
    );
    assert_eq!(
        records.iter().find(|e| &e["id"] == inst).unwrap()["launches"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    fs::rename(base.join("unplugged"), &b)?;
    run(&mut db, json!({"op":"scan"}))?;
    assert!(db.library()?["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["available"] == true));
    fs::write(
        home.join("snapshots").join(sid.as_str().unwrap()).join("0"),
        "corrupt",
    )?;
    for op in ["verify", "preview", "restore"] {
        assert!(run(&mut db, json!({"op":op,"snapshot":sid})).is_err())
    }
    Ok(())
}
#[test]
fn dynamic_metadata_and_traversal() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("install");
    game(&root, "1")?;
    fs::write(
        root.join("game/options.rpy"),
        "define config.name = get_name()\ndefine config.save_directory = \"../escape\"",
    )?;
    fs::create_dir(tmp.path().join("RenPy"))?;
    fs::create_dir(tmp.path().join("escape"))?;
    let d = renpy::detect(&root, Some(&tmp.path().join("RenPy")))?.unwrap();
    assert_eq!(d.title, "Garden");
    assert_eq!(d.saves.len(), 1);
    Ok(())
}
#[test]
fn nested_installs_and_linked_trees() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("root");
    let nested = root.join("archives/old");
    game(&root, "2")?;
    game(&nested, "1")?;
    let outside = temp.path().join("outside");
    game(&outside, "3")?;
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(root.join("linked"))
            .arg(&outside)
            .status()?;
        assert!(status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("linked"))?;
    let mut db = Library::open(&temp.path().join("data"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    assert_eq!(run(&mut db, json!({"op":"scan"}))?["detected"], 2);
    Ok(())
}

#[test]
fn failed_scan_rolls_back_and_retry_observes_new_version() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("root");
    game(&root, "1")?;
    let mut db = Library::open(&temp.path().join("data"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let before = db.library()?;
    let options = root.join("game/options.rpy");
    fs::write(
        &options,
        fs::read_to_string(&options)?.replace("version = \"1\"", "version = \"2\""),
    )?;
    db.db.execute_batch("CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF version ON installation BEGIN SELECT RAISE(ABORT,'simulated interruption'); END;")?;
    assert!(db.scan().is_err());
    assert_eq!(db.library()?, before);
    db.db.execute_batch("DROP TRIGGER interrupt")?;
    db.scan()?;
    let after = db.library()?;
    assert_eq!(after["entries"][0]["id"], before["entries"][0]["id"]);
    assert_eq!(after["entries"][0]["versions"], json!(["1", "2"]));
    Ok(())
}

mod lifecycle;

mod library;

mod installation_check;

mod catalog;

mod cleanup;
