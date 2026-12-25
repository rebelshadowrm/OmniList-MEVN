//! Packaged Windows libGDX games. Inspect package declarations and the ZIP
//! index only. Never start Java, load classes or unpack game assets.
use super::{
    fs, metadata, ordinary, ordinary_file, sample_files, win64_pe, Detection, Path, Read, Result,
    Seek, SeekFrom,
};
use crate::{file_identity, lifecycle::safe_component};
use serde::Deserialize;
use std::io::BufReader;

const LIMIT: u64 = 16 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Launch {
    jre_path: String,
    class_path: Vec<String>,
    main_class: String,
}

fn read_small(source: impl Read) -> Option<Vec<u8>> {
    let mut bytes = vec![];
    source.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= LIMIT as usize).then_some(bytes)
}

// Bound the allocation before opening a ZIP. Require one unprefixed, non-ZIP64
// archive whose central directory is immediately before the EOCD record.
fn game_jar(path: &Path, main: &str, class: &str) -> Option<Vec<u8>> {
    let mut stream = fs::File::open(path).ok()?;
    let end = stream.seek(SeekFrom::End(-22)).ok()?;
    let mut eocd = [0; 22];
    stream.read_exact(&mut eocd).ok()?;
    if &eocd[..8] != b"PK\x05\x06\0\0\0\0" || eocd[8..10] != eocd[10..12] || eocd[20..] != [0, 0] {
        return None;
    }
    let count = u16::from_le_bytes(eocd[10..12].try_into().ok()?) as usize;
    let size = u32::from_le_bytes(eocd[12..16].try_into().ok()?) as u64;
    let directory = u32::from_le_bytes(eocd[16..20].try_into().ok()?) as u64;
    if !(8..=32768).contains(&count)
        || !(46 * count as u64..=4 * 1024 * 1024).contains(&size)
        || directory.checked_add(size)? != end
        || directory < 30
    {
        return None;
    }
    let mut marker = [0; 4];
    for (at, required) in [(0, b"PK\x03\x04"), (directory, b"PK\x01\x02")] {
        stream.seek(SeekFrom::Start(at)).ok()?;
        stream.read_exact(&mut marker).ok()?;
        if &marker != required {
            return None;
        }
    }
    stream.seek(SeekFrom::Start(end - 20)).ok()?;
    stream.read_exact(&mut marker).ok()?;
    if &marker == b"PK\x06\x07" {
        return None;
    }

    let mut archive = zip::ZipArchive::new(BufReader::with_capacity(65536, stream)).ok()?;
    if archive.len() != count
        || archive.offset() != 0
        || archive.central_directory_start() != directory
        || archive.file_names().any(|name| {
            name.len() > 1024
                || name.contains(['\\', ':', '\0'])
                || name
                    .trim_end_matches('/')
                    .split('/')
                    .any(|part| matches!(part, "" | "." | ".."))
        })
    {
        return None;
    }
    let launcher = format!("{}.class", main.replace('.', "/"));
    let mut regions = Vec::new();
    let mut proof = Vec::new();
    for name in [
        launcher.as_str(),
        class,
        "com/badlogic/gdx/Game.class",
        "com/badlogic/gdx/ApplicationListener.class",
        "com/badlogic/gdx/backends/lwjgl3/Lwjgl3Application.class",
        "windows/x64/org/lwjgl/lwjgl.dll",
        "windows/x64/org/lwjgl/glfw/glfw.dll",
        "META-INF/MANIFEST.MF",
    ] {
        let entry = archive.by_name(name).ok()?;
        let limit = entry.data_start().checked_add(entry.compressed_size())?;
        if !entry.is_file()
            || entry.is_symlink()
            || entry.encrypted()
            || entry.size() == 0
            || entry.compressed_size() == 0
            || limit > directory
            || entry.header_start() >= entry.data_start()
        {
            return None;
        }
        regions.push((entry.header_start(), limit));
        proof.extend(entry.crc32().to_le_bytes());
        proof.extend(entry.size().to_le_bytes());
        if name == "META-INF/MANIFEST.MF" {
            if entry.size() > LIMIT || entry.compressed_size() > LIMIT {
                return None;
            }
            let length = entry.size() as usize;
            let bytes = read_small(entry)?;
            if bytes.len() != length {
                return None;
            }
            // A continuation can change the actual main class. Only support a
            // simple manifest with a single class and no other archives.
            let mut declared = false;
            for line in std::str::from_utf8(&bytes)
                .ok()?
                .lines()
                .take_while(|s| !s.is_empty())
            {
                let (key, value) = line.split_once(": ")?;
                if key.is_empty()
                    || !key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                    || key.eq_ignore_ascii_case("Class-Path")
                    || key.eq_ignore_ascii_case("Launcher-Agent-Class")
                {
                    return None;
                }
                if key.eq_ignore_ascii_case("Main-Class") {
                    if declared || value != main {
                        return None;
                    }
                    declared = true;
                }
            }
            if !declared {
                return None;
            }
            proof.extend(bytes);
        }
    }
    regions.sort_unstable();
    (!regions.windows(2).any(|ranges| ranges[0].1 > ranges[1].0)).then_some(proof)
}

fn package(root: &Path) -> Option<Detection> {
    // The enclosing distribution, executable, archive and two Java classes
    // must all name the same game. A JRE alone also appears in desktop tools.
    let title = root.file_name()?.to_str()?.strip_suffix(" Win64")?.trim();
    if !safe_component(title) || !file_identity::meaningful(title) {
        return None;
    }
    let key = metadata::identity_key(title);
    if [
        "setup", "install", "updater", "launcher", "editor", "manager", "server", "runtime",
        "patcher", "helper", "unins",
    ]
    .iter()
    .any(|term| key.contains(term))
    {
        return None;
    }
    let jre = root.join("jre");
    if !jre.is_dir() || ordinary(&jre).is_err() {
        return None;
    }
    let jvm = jre.join("bin/server/jvm.dll");
    if !win64_pe(&jvm) {
        return None;
    }
    let mut launcher = None;
    for (idx, item) in fs::read_dir(root).ok()?.take(129).enumerate() {
        if idx == 128 {
            return None;
        }
        let path = item.ok()?.path();
        if path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
        {
            if launcher.is_some() || !win64_pe(&path) {
                return None;
            }
            launcher = Some(path.canonicalize().ok()?);
        }
    }
    let launcher = launcher?;
    let stem = launcher.file_stem()?.to_str()?;
    if !stem.eq_ignore_ascii_case(&key) || !stem.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let jar = launcher.with_extension("jar");
    let json = launcher.with_extension("json");
    if !ordinary_file(&jar) || !ordinary_file(&json) {
        return None;
    }
    let bytes = read_small(fs::File::open(&json).ok()?)?;
    let launch: Launch = serde_json::from_slice(&bytes).ok()?;
    if launch.jre_path != "jre"
        || launch.class_path != [format!("{stem}.jar")]
        || launch.main_class.len() > 240
    {
        return None;
    }
    let package = launch.main_class.strip_suffix(".desktop.DesktopLauncher")?;
    if package.split('.').count() < 3
        || package.rsplit('.').next()? != key
        || package.split('.').any(|part| {
            part.is_empty() || !part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
    {
        return None;
    }
    let class = format!("{}/{stem}.class", package.replace('.', "/"));
    let proof = game_jar(&jar, &launch.main_class, &class)?;
    let fingerprint = sample_files(&proof, &[&launcher, &json, &jvm])?;
    let source = "libGDX desktop package";
    Some(Detection {
        engine: "libGDX",
        title: title.to_owned(),
        title_source: source,
        catalog_title_hint: None,
        file_identity: file_identity::FileIdentity {
            hints: vec![title.to_owned(), stem.to_owned()],
            ..Default::default()
        },
        launcher: Some(launcher.clone()),
        launchers: vec![launcher],
        fingerprint: Some(fingerprint),
        version: None,
        version_source: "unresolved",
        version_confidence: "unresolved",
        version_evidence: vec![],
        saves: vec![],
        expected_save: None,
        primary_save: None,
        play_candidate: None,
        namespace: None,
        namespace_source: None,
        evidence: vec![],
        suggestions: vec![],
        coverage: "libGDX desktop game. Select a save folder manually.",
    })
}

pub(super) fn detect(path: &Path) -> Result<Option<Detection>> {
    Ok(package(path))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    const MAIN: &str = "org.sample.moonharbor.desktop.DesktopLauncher";
    fn fixture(root: &Path) -> Result<()> {
        fs::create_dir_all(root.join("jre/bin/server"))?;
        let mut pe = vec![0u8; 512];
        pe[..2].copy_from_slice(b"MZ");
        pe[60] = 128;
        pe[128..134].copy_from_slice(b"PE\0\0\x64\x86");
        fs::write(root.join("MoonHarbor.exe"), &pe)?;
        fs::write(root.join("jre/bin/server/jvm.dll"), pe)?;
        fs::write(
            root.join("MoonHarbor.json"),
            serde_json::to_vec(&serde_json::json!({
                "jrePath":"jre", "classPath":["MoonHarbor.jar"], "mainClass":MAIN
            }))?,
        )?;
        Ok(())
    }

    fn jar(root: &Path, main: &str, exclude: &str) -> Result<()> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for item in [
            "org/sample/moonharbor/desktop/DesktopLauncher.class",
            "org/sample/moonharbor/MoonHarbor.class",
            "com/badlogic/gdx/Game.class",
            "com/badlogic/gdx/ApplicationListener.class",
            "com/badlogic/gdx/backends/lwjgl3/Lwjgl3Application.class",
            "windows/x64/org/lwjgl/lwjgl.dll",
            "windows/x64/org/lwjgl/glfw/glfw.dll",
            "META-INF/MANIFEST.MF",
            "unrelated.class",
        ] {
            if item == exclude {
                continue;
            }
            writer.start_file(item, zip::write::SimpleFileOptions::default())?;
            if item == "META-INF/MANIFEST.MF" {
                write!(
                    writer,
                    "Manifest-Version: 1.0\r\nMain-Class: {main}\r\n\r\n"
                )?;
            } else {
                writer.write_all(b"fixture")?;
            }
        }
        fs::write(root.join("MoonHarbor.jar"), writer.finish()?.into_inner())?;
        Ok(())
    }

    #[test]
    fn corroborated_game_has_launcher_but_no_claim_of_release_or_saves() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp
            .path()
            .canonicalize()?
            .join("Moon Harbor-0.75")
            .join("Moon Harbor Win64");
        fixture(&root)?;
        jar(&root, MAIN, "")?;
        let game = detect(&root)?.unwrap();
        assert_eq!(game.engine, "libGDX");
        assert_eq!(game.title, "Moon Harbor");
        assert_eq!(game.launcher, Some(root.join("MoonHarbor.exe")));
        assert_eq!(game.launchers.len(), 1);
        assert!(
            game.version.is_none() && game.file_identity.title.is_none() && game.saves.is_empty()
        );
        assert_eq!(game.fingerprint.unwrap().len(), 64);
        fs::copy(root.join("MoonHarbor.exe"), root.join("Setup.exe"))?;
        assert!(detect(&root)?.is_none());
        Ok(())
    }

    #[test]
    fn rejects_tools_disagreement_oversized_manifest_and_bad_zip_directory() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("Moon Harbor Win64");
        fixture(&root)?;
        for exclude in [
            "com/badlogic/gdx/Game.class",
            "org/sample/moonharbor/MoonHarbor.class",
            "windows/x64/org/lwjgl/lwjgl.dll",
        ] {
            jar(&root, MAIN, exclude)?;
            assert!(detect(&root)?.is_none());
        }
        for invalid in [
            "DesktopLauncher",
            "org.tool.Utility",
            &format!("{MAIN}\r\n Tool"),
            &format!("{MAIN}\r\nClass-Path: ../Extra.jar"),
            &"x".repeat(LIMIT as usize),
        ] {
            jar(&root, invalid, "")?;
            assert!(detect(&root)?.is_none());
        }
        jar(&root, MAIN, "")?;
        let path = root.join("MoonHarbor.jar");
        let mut data = fs::read(&path)?;
        let n = data.len();
        data[n - 10..n - 6].fill(255);
        fs::write(path, data)?;
        assert!(detect(&root)?.is_none());
        Ok(())
    }

    #[test]
    fn rejects_escaping_classpaths_extra_archives_and_non_pe_launcher() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("Moon Harbor Win64");
        fixture(&root)?;
        jar(&root, MAIN, "")?;
        for class_path in [
            vec!["../MoonHarbor.jar"],
            vec!["MoonHarbor.jar", "Extra.jar"],
            vec![r"C:\MoonHarbor.jar"],
        ] {
            fs::write(
                root.join("MoonHarbor.json"),
                serde_json::to_vec(&serde_json::json!({
                    "jrePath":"jre","classPath":class_path,"mainClass":MAIN
                }))?,
            )?;
            assert!(detect(&root)?.is_none());
        }
        fixture(&root)?;
        fs::write(root.join("MoonHarbor.exe"), "fixture")?;
        assert!(detect(&root)?.is_none());
        Ok(())
    }
}
