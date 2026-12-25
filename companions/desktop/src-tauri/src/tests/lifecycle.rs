use super::*;
use std::io::Write;
#[path = "activation.rs"]
mod activation;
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
fn first_zip_is_hidden_until_approved_and_resumable_after_rollback() -> Result<()> {
    let t = tempdir()?;
    let games = t.path().join("games");
    let downloads = t.path().join("Downloads");
    let storage = t.path().join("data");
    fs::create_dir(&games)?;
    fs::create_dir(&downloads)?;
    let original = downloads.join("Night Garden v1.zip");
    let package = t.path().join("packaged");
    game(&package, "1")?;
    archive(&package,&original)?;
    let initial=crate::preservation::hash(&original)?;
    let mut db=Library::open(&storage)?;
    assert!(db.preview_zip(&original,&games).is_err());
    run(&mut db,json!({"op":"register","path":games}))?;
    let p=db.preview_zip(&original,&games)?;
    let expected=p["reviewDigest"].as_str().unwrap();
    assert!(db.stage_zip(&original,&games,"unapproved").is_err());
    assert_eq!(fs::read_dir(&games)?.count(),0);
    let staged=db.stage_zip(&original,&games,expected)?;
    let op=staged["operation"].as_str().unwrap();
    assert!(db.stage_zip(&original,&games,expected).is_err());
    drop(db);
    let mut db=Library::open(&storage)?;
    assert_eq!(db.scan()?["detected"],0);
    assert!(db.library()?["media"].as_array().unwrap().is_empty());
    assert_eq!(db.zip_installations()?[0]["operation"],op);
    let view=db.review_zip(op)?;
    let proof=view["reviewDigest"].as_str().unwrap();
    assert!(!proof.is_empty());
    assert!(db.install_zip(op,proof,false).is_err());
    assert!(db.install_zip(op,"old review",true).is_err());
    let path=Path::new(view["destination"].as_str().unwrap());
    let changed=path.join("game/extra.rpy");
    fs::write(&changed,b"changed")?;
    assert!(db.install_zip(op,proof,true).is_err());
    fs::remove_file(&changed)?;
    db.db.execute_batch("CREATE TEMP TRIGGER fail_install BEFORE UPDATE OF state ON zip_install
        WHEN new.state='active' BEGIN SELECT RAISE(ABORT, 'simulate interrupted commit'); END;")?;
    assert!(db.install_zip(op,proof,true).is_err());
    assert!(db.library()?["entries"].as_array().unwrap().is_empty());
    db.db.execute_batch("DROP TRIGGER fail_install;")?;
    let accepted=db.install_zip(op,proof,true)?;
    assert!(db.install_zip(op,proof,true).is_err());
    assert!(db.stage_zip(&original,&games,expected).is_err());
    assert_eq!(db.scan()?["detected"],1);
    let library=db.library()?;
    assert_eq!(library["entries"].as_array().unwrap().len(),1);
    assert_eq!(library["entries"][0]["id"],accepted["installation"]);
    assert_eq!(library["media"].as_array().unwrap().len(),1);
    assert_eq!(crate::preservation::hash(&original)?,initial);
    Ok(())
}

#[test]
fn first_zip_preserves_changed_download_and_requires_fresh_external_save_review() -> Result<()> {
    let t=tempdir()?;
    let games=t.path().join("library");
    let namespace=t.path().join("RenPy").join("Garden-1699");
    fs::create_dir_all(&namespace)?;
    fs::write(namespace.join("persistent"),b"original")?;
    fs::create_dir(&games)?;
    let package=t.path().join("package");
    let source=t.path().join("release.zip");
    game(&package,"1")?;
    archive(&package,&source)?;
    let mut db=Library::open_with_external(&t.path().join("data"),Some(t.path().join("RenPy")))?;
    run(&mut db,json!({"op":"register","path":games}))?;
    let p=db.preview_zip(&source,&games)?;
    let staged=db.stage_zip(&source,&games,p["reviewDigest"].as_str().unwrap())?;
    let op=staged["operation"].as_str().unwrap();
    let view=db.review_zip(op)?;
    let proof=view["reviewDigest"].as_str().unwrap();
    fs::write(namespace.join("persistent"),b"modified")?;
    assert!(db.install_zip(op,proof,true).is_err());
    let second=db.review_zip(op)?;
    fs::write(&source,b"replaced in Downloads")?;
    assert!(db.install_zip(op,second["reviewDigest"].as_str().unwrap(),true).is_err());
    db.abandon_zip(op)?;
    assert_eq!(db.scan()?["detected"],0);
    assert_eq!(fs::read(&source)?,b"replaced in Downloads");
    assert!(Path::new(view["destination"].as_str().unwrap()).exists());
    assert_eq!(fs::read(namespace.join("persistent"))?,b"modified");
    Ok(())
}

#[test]
fn first_zip_blocks_unsafe_entries_and_a_short_volume_before_extraction() -> Result<()> {
    use crate::lifecycle::{check_space,staging_size};
    assert!(check_space(100,99).is_err());
    assert!(check_space(100,100).is_ok());
    let t=tempdir()?;
    let zip=t.path().join("download.zip");
    for names in [
        &["../outside"][..], &["/absolute"], &["C:/drive"], &["folder\\..\\elsewhere"],
        &["folder/aux.txt"], &["folder/COM1 .zip"], &["file:stream"], &["folder/name. "],
        &["folder/DATA", "folder/data"],
    ]{
        let mut writer=zip::ZipWriter::new(fs::File::create(&zip)?);
        for name in names {
            writer.start_file(*name,zip::write::SimpleFileOptions::default())?;
            writer.write_all(b"invalid")?;
        }
        writer.finish()?;
        assert!(staging_size(&zip).is_err(),"Invalid archive passed preflight");
    }
    let mut writer=zip::ZipWriter::new(fs::File::create(&zip)?);
    writer.add_symlink("release/link","../out",zip::write::SimpleFileOptions::default())?;
    writer.finish()?;
    assert!(staging_size(&zip).is_err());
    fs::write(&zip,b"corrupt archive")?;
    assert!(staging_size(&zip).is_err());
    assert!(!t.path().join("outside").exists());
    Ok(())
}

#[test]
fn zip_with_lookalike_filename_cannot_replace_a_different_renpy_title() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    let original = root.join("Garden");
    game(&original, "1")?;
    let incoming = tmp.path().join("candidate");
    game(&incoming, "2")?;
    let options = incoming.join("game/options.rpy");
    fs::write(
        &options,
        fs::read_to_string(&options)?.replace("Night Garden", "Night Gardens"),
    )?;
    let archive_path = tmp.path().join("Night Garden v2.zip");
    archive(&incoming, &archive_path)?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let entry = db.library()?["entries"][0].clone();
    let install = entry["id"].as_str().unwrap();
    let before = crate::lifecycle::tree(&original, None)?;
    let preview = run(
        &mut db,
        json!({"op":"plan","installation":install,"root":root,"source":archive_path}),
    )?;
    assert!(preview["stagingBytes"].as_u64().unwrap() > 0);
    let volumes = preview["storage"].as_array().unwrap();
    assert_eq!(
        volumes
            .iter()
            .map(|v| v["staging"].as_u64().unwrap())
            .sum::<u64>(),
        preview["stagingBytes"]
    );
    assert_eq!(
        volumes
            .iter()
            .map(|v| v["input"].as_u64().unwrap())
            .sum::<u64>(),
        fs::metadata(&archive_path)?.len()
    );
    let error = run(
        &mut db,
        json!({"op":"stage","installation":install,"root":root,"source":archive_path}),
    )
    .unwrap_err();
    assert!(error.to_string().contains("Replacement title or edition"));
    assert_eq!(crate::lifecycle::tree(&original, None)?, before);
    assert_eq!(db.library()?["entries"][0]["id"], install);
    assert_eq!(fs::read_dir(&root)?.count(), 1);
    Ok(())
}

#[test]
fn same_title_rejects_contradictory_authors_episodes_and_internal_names() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    let original = root.join("Garden");
    let next = tmp.path().join("incoming");
    let incoming = tmp.path().join("release.zip");
    let package = |path: &Path, version: &str, season: &str, creator: &str| -> Result<()> {
        game(path, version)?;
        let options = path.join("game/options.rpy");
        let config = fs::read_to_string(&options)?.replace("Garden-1699", season);
        fs::write(options, format!("{config}\ndefine gui.about = _p(\"\"\"Created by {creator}\"\"\")\n"))?;
        Ok(())
    };
    package(&original, "1", "Garden_Season_1", "Sample Studio")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let id = db.library()?["entries"][0]["id"].as_str().unwrap().to_owned();
    let before = crate::lifecycle::tree(&original, None)?;
    for (season, creator, conflict, warning) in [
        ("Garden_Season_2", "Sample Studio", false, "Replacement title or edition"),
        ("Garden_Season_1", "Another Studio", false, "creator credits"),
        ("Garden_Season_1", "Sample Studio", true, "Conflicting game titles"),
    ] {
        package(&next, "2", season, creator)?;
        if conflict {
            fs::write(next.join("game/gui.rpy"), "define config.name = _(\"Different Work\")\n")?;
        }
        archive(&next, &incoming)?;
        let saved = crate::preservation::hash(&incoming)?;
        let message = db.stage(&id, &root, Some(&incoming)).unwrap_err();
        assert!(message.to_string().contains(warning), "{message}");
        assert_eq!(crate::preservation::hash(&incoming)?, saved);
        assert_eq!(crate::lifecycle::tree(&original, None)?, before);
        assert_eq!(fs::read_dir(&root)?.count(), 1);
    }
    Ok(())
}

#[test]
fn reviewed_stage_requires_the_same_source_bytes() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("games");
    game(&root.join("Night Garden"), "1")?;
    let incoming = tmp.path().join("incoming");
    game(&incoming, "2")?;
    let mut db = Library::open(&tmp.path().join("db"))?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let install = db.library()?["entries"][0]["id"].clone();
    let preview = run(
        &mut db,
        json!({"op":"plan","installation":install,"root":root,"source":incoming}),
    )?;
    let options = incoming.join("game/options.rpy");
    fs::write(
        &options,
        fs::read_to_string(&options)?.replace("\"2\"", "\"3\""),
    )?;
    let stale = run(&mut db, json!({"op":"stage","installation":install,"root":root,"source":incoming,"expected":preview["reviewDigest"]})).unwrap_err();
    assert!(stale.to_string().contains("Preview it again"));
    assert_eq!(fs::read_dir(&root)?.count(), 1);
    Ok(())
}

#[test]
fn operation_backup_rotation_keeps_the_latest_verified_copy_and_pins() -> Result<()> {
    let tmp = tempdir()?;
    let games = tmp.path().join("games");
    let path = games.join("Garden");
    game(&path, "1")?;
    let data = tmp.path().join("data");
    let mut db = Library::open_with_external(&data, None)?;
    run(&mut db, json!({"op":"register","path":games}))?;
    db.scan()?;
    let row = db.library()?["entries"][0].clone();
    let installation = row["id"].as_str().unwrap();
    let manual = db.backup(installation)?;
    let pinned = db.backup_preoperation(installation)?;
    db.pin_preoperation_snapshot(pinned["snapshot"].as_str().unwrap(), true)?;
    let old = db.backup_preoperation(installation)?;
    fs::write(path.join("game/saves/persistent"), b"later save fixture")?;
    let latest = db.backup_preoperation(installation)?;
    let latest_id = latest["snapshot"].as_str().unwrap();
    let latest_payload = data.join("snapshots").join(latest_id).join("1");
    let content = fs::read(&latest_payload)?;
    fs::write(&latest_payload, b"corrupted save fixture")?;
    assert_eq!(db.rotate_preoperation(&latest)["state"], "deferred");
    assert!(data
        .join("snapshots")
        .join(old["snapshot"].as_str().unwrap())
        .is_dir());
    fs::write(&latest_payload, content)?;
    assert_eq!(db.rotate_preoperation(&latest)["retired"], 1);
    assert!(!data
        .join("snapshots")
        .join(old["snapshot"].as_str().unwrap())
        .exists());
    for backup in [manual, pinned, latest] {
        assert_eq!(
            db.check_snapshot(backup["snapshot"].as_str().unwrap(), false, false)?["verified"],
            true
        );
    }
    Ok(())
}

#[test]
fn activation_requires_separate_acceptance_quarantine_and_purge_of_previous_game() -> Result<()> {
    let dir = tempdir()?;
    let root = dir.path().join("games");
    let original = root.join("Garden");
    let next = dir.path().join("next");
    game(&original, "1")?;
    game(&next, "2")?;
    let slot = original.join("game/saves/auto/1-LT1.save");
    let persistent = original.join("game/saves/persistent");
    fs::write(&persistent, b"old persistent data")?;
    let expected_saves = [fs::read(&slot)?, fs::read(&persistent)?];
    let data = dir.path().join("data");
    let mut db = Library::open_with_external(&data, None)?;
    run(&mut db, json!({"op":"register","path":root}))?;
    db.scan()?;
    let entry = db.library()?["entries"][0].clone();
    let id = entry["id"].as_str().unwrap();
    run(
        &mut db,
        json!({"op":"rate_local","media":entry["media"],"rating":9}),
    )?;
    run(
        &mut db,
        json!({"op":"progress","media":entry["media"],"state":"caught_up","played_version":"1","followed":true}),
    )?;
    let staged = db.stage(id, &root, Some(&next))?;
    let operation = &staged["operation"];
    let preview = run(&mut db, json!({"op":"review","operation":operation}))?;
    assert!(run(
        &mut db,
        json!({"op":"activate","operation":operation,"discard_previous":"PERMANENTLY DELETE","reviewed_previous":preview["previousDigest"]}),
    ).is_err());
    let result = run(&mut db, json!({"op":"activate","operation":operation}))?;
    assert!(original.exists());
    let mut selection = json!({"installation":id,"path":original,"retained":true});
    let measured = run(
        &mut db,
        json!({"op":"removal_preview","selections":[selection]}),
    )?;
    selection["review"] = measured["rows"][0]["review"].clone();
    let quarantine = |selection: &Value| json!({"op":"quarantine","approved":true,"acknowledge":false,"selections":[selection]});
    assert!(run(&mut db, quarantine(&selection))?["rows"][0]["error"].is_string());
    assert!(original.exists());
    selection["accept_replacement"] = json!(true);
    let dependency = original.join("game/saves");
    let use_original = |db: &Library| db.db.execute(
        "INSERT INTO manual_save VALUES(?,?)", params![id, dependency.to_str().unwrap()]
    );
    use_original(&db)?;
    let blocked = run(&mut db, quarantine(&selection))?;
    assert!(blocked["rows"][0]["error"].as_str().unwrap().contains("active replacement"));
    assert!(original.exists());
    db.db.execute("DELETE FROM manual_save WHERE installation=?", [id])?;
    let quarantined = run(&mut db, quarantine(&selection))?;
    assert_eq!(
        quarantined["rows"][0]["state"], "quarantined",
        "{quarantined}"
    );
    assert_eq!(quarantined["reclaimed"], 0);
    let removal = quarantined["rows"][0]["id"].as_str().unwrap();
    let checked = db.purge_preview(removal)?;
    use_original(&db)?;
    assert!(db.finish_removal(removal, true, "PERMANENTLY DELETE", checked["review"].as_str()).is_err());
    db.db.execute("DELETE FROM manual_save WHERE installation=?", [id])?;
    let replacement = db.active(id)?;
    let changed = replacement.join("changed-after-preview");
    fs::write(&changed,b"new data")?;
    assert!(db.finish_removal(removal,true,"PERMANENTLY DELETE",checked["review"].as_str()).is_err());
    fs::remove_file(&changed)?;
    let unavailable=dir.path().join("disconnected");
    fs::rename(&replacement,&unavailable)?;
    assert!(db.finish_removal(removal,true,"PERMANENTLY DELETE",checked["review"].as_str()).is_err());
    fs::rename(&unavailable,&replacement)?;
    assert_eq!(db.cleanup_candidates()?.as_array().unwrap().len(),1);
    let purged = db.finish_removal(
        removal,
        true,
        "PERMANENTLY DELETE",
        checked["review"].as_str(),
    )?;
    assert_eq!(purged["removedBytes"], preview["previousBytes"]);
    assert!(!original.exists());
    let db = Library::open_with_external(&data, None)?;
    let view = db.library()?;
    assert_eq!(view["entries"][0]["id"], entry["id"]);
    assert_eq!(view["media"][0]["id"], entry["media"]);
    assert_eq!(view["media"][0]["rating"].as_f64(), Some(9.0));
    assert_eq!(view["media"][0]["playedVersion"], "1");
    let backup = result["backup"]["snapshot"].as_str().unwrap();
    let restored = db.check_snapshot(backup, true, true)?;
    let recovery = PathBuf::from(
        restored["recovery"]
            .as_str()
            .context("Missing restore destination")?,
    );
    assert_eq!(
        fs::read(recovery.join("0/auto/1-LT1.save"))?,
        expected_saves[0]
    );
    assert_eq!(fs::read(recovery.join("0/persistent"))?, expected_saves[1]);
    println!(
        "save-only fixture removed {} logical game bytes and recovered {} save bytes",
        purged["removedBytes"],
        expected_saves.iter().map(Vec::len).sum::<usize>()
    );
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
    assert_ne!(found["id"], i, "closed stages cannot pin an obsolete location");
    assert_eq!(entries.iter().find(|row| row["id"] == i).unwrap()["available"], false);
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
fn main_save_requires_exact_populated_namespace_and_unambiguous_evidence() -> Result<()> {
    let tmp = tempdir()?;
    let install = tmp.path().join("releases/Night Garden");
    game(&install, "1")?;
    let game_data = install.join("game");
    fs::write(
        game_data.join("options.rpy"),
        "define config.version = '1.0'\n",
    )?;
    fs::write(
        game_data.join("save_config.rpy"),
        "define config.save_directory = '_Garden.[memories]' # namespace\n",
    )?;
    let platform = tmp.path().join("AppData/Roaming/RenPy");
    let exact = platform.join("_Garden.[memories]");
    let similar = platform.join("_Garden-Other");
    for dir in [&exact, &similar] {
        fs::create_dir_all(dir)?;
        fs::write(dir.join("persistent"), b"opaque")?;
        fs::write(dir.join("1-2-LT1.save"), b"opaque")?;
    }

    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert_eq!(d.primary_save, Some(exact.canonicalize()?));
    assert_eq!(d.evidence[0].slots, 1);
    assert!(d.evidence[0].persistent);
    assert_eq!(d.evidence[1].state, "no save data found");
    assert_eq!(d.saves.len(), 2);
    assert!(!d.saves.contains(&similar.canonicalize()?));
    fs::write(game_data.join("saves/2-1.save"), b"local opaque slot")?;
    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert_eq!(d.primary_save, Some(exact.canonicalize()?));

    let parked = platform.join("fixture parked");
    fs::rename(&exact, &parked)?;
    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert!(d.primary_save.is_none());
    assert_eq!(d.expected_save, Some(exact.clone()));
    assert_eq!(d.saves, vec![game_data.join("saves").canonicalize()?]);
    fs::rename(&parked, &exact)?;

    let portable = tmp.path().join("Ren'Py Data/_Garden.[memories]");
    fs::create_dir_all(&portable)?;
    fs::write(portable.join("persistent"), b"independent opaque data")?;
    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert!(d.primary_save.is_none());
    assert!(d.coverage.contains("Multiple external"));
    assert_eq!(d.saves.len(), 3);

    fs::write(
        game_data.join("patch.rpy"),
        "$ config.savedir = choose_a_folder()\n",
    )?;
    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert!(d.primary_save.is_none());
    assert!(d.coverage.contains("unresolved"));
    assert_eq!(d.saves, vec![game_data.join("saves").canonicalize()?]);

    fs::remove_file(game_data.join("patch.rpy"))?;
    fs::write(
        game_data.join("save_config.rpy"),
        "define config.save_directory = None\n",
    )?;
    let d = renpy::detect_with_env(&install, Some(&platform), None)?.unwrap();
    assert_eq!(
        d.primary_save,
        Some(game_data.join("saves").canonicalize()?)
    );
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
