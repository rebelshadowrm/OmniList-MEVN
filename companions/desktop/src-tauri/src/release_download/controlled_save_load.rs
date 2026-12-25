//! Controlled Windows game for save compatibility. It uses the package layout
//! of a Ren'Py game, with an original, deterministic runtime and save format.
//! Success requires loading game state and continuing play in the second build.
use super::*;
use std::{io::Write, process::Command};

fn game_runtime(folder: &Path, slot: &Path) -> Result<Vec<u8>> {
    let source = folder.join("fixture.rs");
    let binary = folder.join("SH.exe");
    let mut code = fs::File::create(&source)?;
    writeln!(code, "const SLOT:&str={slot:?};")?;
    writeln!(code, "const RECEIPT:&str={:?};", folder.join("loaded"))?;
    code.write_all(
        br#"
use std::{env,fs,process::Command,time::Duration};
fn main() {
    if env::args().len()==1 {
        assert!(Command::new("lib/runtime/SH.exe").arg("play").status().unwrap().success());
        return;
    }
    // Give Desktop's game observer time to see the child runtime.
    std::thread::sleep(Duration::from_millis(480));
    let manifest=fs::read_to_string("game/options.rpy").unwrap();
    if manifest.contains("version = \"0.9\"") {
        // Three moves, the player found a lantern and a brass key.
        let room=3u8;
        let items=0b11;
        let turns=3;
        fs::write(SLOT,[b'S',b'H',1,room,items,turns]).unwrap();
        return;
    }
    assert!(manifest.contains("version = \"0.10\""));
    let file=fs::read(SLOT).unwrap();
    let [b'S',b'H',1,room,items,turns]=file.as_slice() else {return};
    // Only a player who reached the harbor with both items can unlock the gate.
    if *room==3 && items & 0b11 == 0b11 {
        let next=[b'S',b'H',1,room+1,items & !0b10,turns+1];
        fs::write(SLOT,next).unwrap();
        fs::write(RECEIPT,b"harbor gate opened").unwrap();
    }
}
"#,
    )?;
    drop(code);
    ensure!(
        Command::new("rustc")
            .arg(&source)
            .arg("-o")
            .arg(&binary)
            .status()?
            .success(),
        "Could not compile controlled game"
    );
    Ok(fs::read(binary)?)
}

fn create_release(path: &Path, runtime: &[u8], version: &str, namespace: &str) -> Result<()> {
    let mut archive = zip::ZipWriter::new(fs::File::create(path)?);
    let options = zip::write::SimpleFileOptions::default();
    archive.start_file("SH/renpy/bootstrap.py", options)?;
    archive.write_all(b"# controlled compatibility fixture")?;
    archive.start_file("SH/game/options.rpy", options)?;
    writeln!(archive,"define config.name = \"Synthetic Harbor Game\"\ndefine config.version = \"{version}\"\ndefine config.save_directory = \"{namespace}\"\n# https://f95zone.to/threads/example.99101/")?;
    for exe in ["SH/SH.exe", "SH/lib/runtime/SH.exe"] {
        archive.start_file(exe, options)?;
        archive.write_all(runtime)?;
    }
    archive.finish()?;
    Ok(())
}

fn stage(
    lib: &Library,
    root: &Path,
    source: &Path,
    version: &str,
    installed: Option<&str>,
) -> Result<String> {
    let pending = lib.begin_release("99101", Some(version))?;
    let key = pending["id"].as_str().unwrap();
    let checked = lib.attach_download(key, source, root, installed)?;
    let staged = lib.stage_download(key, checked["attachment"]["review"].as_str().unwrap())?;
    Ok(staged["operation"].as_str().unwrap().to_owned())
}

#[test]
fn controlled_game_loads_prior_state_and_continues_after_zip_update() -> Result<()> {
    let temp = tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)?;
    let root = temp.path().join("games");
    let saves = temp.path().join("isolated-saves");
    let data = temp.path().join("data");
    let namespace = format!("SyntheticHarbor-{}", id());
    fs::create_dir_all(saves.join(&namespace))?;
    fs::create_dir(&root)?;
    let root = directory(&root)?;
    let saves = directory(&saves)?;
    let slot = saves.join(&namespace).join("1-1-LT1.save");
    let loaded = temp.path().join("loaded");
    let runtime = game_runtime(temp.path(), &slot)?;
    let initial = temp.path().join("redirect-1.zip");
    let next = temp.path().join("redirect-2.zip");
    create_release(&initial, &runtime, "0.9", &namespace)?;
    create_release(&next, &runtime, "0.10", &namespace)?;
    let mut lib = Library::open_with_external(&data, Some(saves.clone()))?;
    lib.execute(Request::Register { path: root.clone() })?;
    lib.import_watched(vec![("99101".into(), "Synthetic Harbor Game".into())])?;
    let first = stage(&lib, &root, &initial, "0.9", None)?;
    let review = lib.review_zip(&first)?;
    let installed = lib.install_zip(&first, review["reviewDigest"].as_str().unwrap(), true)?;
    let installation = installed["installation"].as_str().unwrap();
    let previous = lib.active(installation)?;
    lib.launch(installation, true)?;
    assert_eq!(fs::read(&slot)?, [b'S', b'H', 1, 3, 3, 3]);
    assert!(!loaded.exists());
    lib.scan()?;
    let update = stage(&lib, &root, &next, "0.10", Some(installation))?;
    let result = lib.activate_reviewed(&update, None, None)?;
    assert_eq!(result["backup"]["files"], 1);
    assert!(previous.is_dir() && !loaded.exists());
    let snapshot = result["backup"]["snapshot"].as_str().unwrap();
    let recovery = lib.check_snapshot(snapshot, false, true)?;
    let recovered = directory(Path::new(recovery["recovery"].as_str().unwrap()))?;
    let recovered_slot = recovered.join("0/1-1-LT1.save");
    assert_eq!(fs::read(&recovered_slot)?, fs::read(&slot)?);
    // A process can run successfully and still reject an incompatible slot.
    fs::write(&slot, b"invalid save")?;
    lib.launch(installation, true)?;
    assert!(!loaded.exists() && previous.is_dir());
    let refusal = lib.execute(serde_json::from_value(
        json!({"op":"quarantine","approved":true,
        "acknowledge":true,"selections":[{"installation":installation,"path":previous,
        "retained":true,"accept_replacement":false}]}),
    )?)?;
    assert!(refusal["rows"][0]["error"]
        .as_str()
        .unwrap()
        .contains("accept"));
    assert!(previous.is_dir());
    fs::copy(&recovered_slot, &slot)?;
    drop(lib);
    let lib = Library::open_with_external(&data, Some(saves))?;
    lib.launch(installation, true)?;
    assert_eq!(fs::read(&loaded)?, b"harbor gate opened");
    assert_eq!(fs::read(&slot)?, [b'S', b'H', 1, 4, 1, 4]);
    assert_eq!(fs::read(&recovered_slot)?, [b'S', b'H', 1, 3, 3, 3]);
    lib.switch(&update, true)?;
    assert_eq!(lib.active(installation)?, previous);
    Ok(())
}
