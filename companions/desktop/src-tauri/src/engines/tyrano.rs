//! NW.js distributions with a TyranoScript game appended to a Windows
//! launcher. Open only the small manifest. Never evaluate or extract scripts.
use super::{
    fs, ordinary, ordinary_file, pe_machine, Detection, Path, Read, Result, Seek, SeekFrom, Value,
};
use crate::file_identity;

// The supported layout has one ordinary single-disk ZIP ending at EOF.
// Cap directory size and entry count before allowing the ZIP reader to
// allocate an index. Do not search a large executable for magic bytes.
fn manifest(exe: &Path) -> Option<String> {
    if !matches!(pe_machine(exe), Some(0x14c | 0x8664)) {
        return None;
    }
    let mut stream = fs::File::open(exe).ok()?;
    let end = stream.seek(SeekFrom::End(-22)).ok()?;
    let mut tail = [0; 22];
    stream.read_exact(&mut tail).ok()?;
    if &tail[..8] != b"PK\x05\x06\0\0\0\0" || tail[8..10] != tail[10..12] || tail[20..] != [0, 0] {
        return None;
    }
    let count = u16::from_le_bytes(tail[10..12].try_into().ok()?) as usize;
    let bytes = u32::from_le_bytes(tail[12..16].try_into().ok()?) as u64;
    let offset = u32::from_le_bytes(tail[16..20].try_into().ok()?) as u64;
    let directory = end.checked_sub(bytes)?;
    let prefix = directory.checked_sub(offset)?;
    if !(4..=8192).contains(&count)
        || !(46 * count as u64..=2 * 1024 * 1024).contains(&bytes)
        || prefix < 64 * 1024
    {
        return None;
    }
    let mut mark = [0; 4];
    for (location, expected) in [(prefix, b"PK\x03\x04"), (directory, b"PK\x01\x02")] {
        stream.seek(SeekFrom::Start(location)).ok()?;
        stream.read_exact(&mut mark).ok()?;
        if &mark != expected {
            return None;
        }
    }
    // Reject a ZIP64 locator rather than trusting different directory limits.
    stream.seek(SeekFrom::Start(end - 20)).ok()?;
    stream.read_exact(&mut mark).ok()?;
    if &mark == b"PK\x06\x07" {
        return None;
    }
    let mut archive = zip::ZipArchive::new(stream).ok()?;
    if archive.offset() != prefix
        || archive.central_directory_start() != directory
        || archive.len() != count
    {
        return None;
    }
    for marker in [
        "index.html",
        "tyrano/tyrano.js",
        "data/system/Config.tjs",
        "package.json",
    ] {
        let entry = archive.by_name(marker).ok()?;
        if !entry.is_file()
            || entry.is_symlink()
            || entry.encrypted()
            || entry.size() == 0
            || entry.header_start() < prefix
            || entry.data_start().checked_add(entry.compressed_size())? > directory
        {
            return None;
        }
    }
    const LIMIT: u64 = 32 * 1024;
    let info = archive.by_name("package.json").ok()?;
    if info.size() > LIMIT || info.compressed_size() > LIMIT {
        return None;
    }
    let length = info.size() as usize;
    let mut raw = vec![];
    info.take(LIMIT + 1).read_to_end(&mut raw).ok()?;
    if raw.len() != length {
        return None;
    }
    let parsed: Value =
        serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw)).ok()?;
    if !parsed["name"]
        .as_str()?
        .eq_ignore_ascii_case("tyranoscript")
        || !matches!(
            parsed["main"].as_str()?,
            "app://./index.html" | "index.html" | "./index.html"
        )
    {
        return None;
    }
    let title = parsed["window"]["title"].as_str()?.trim();
    let stem = exe.file_stem()?.to_str()?;
    if !file_identity::meaningful(title)
        || !file_identity::meaningful(stem)
        || !title.chars().any(char::is_alphabetic)
        || title.contains(['<', '>', '@'])
        || title.to_ascii_lowercase().contains("tyranoscript")
        || ["setup", "install", "unins", "updater"]
            .iter()
            .any(|t| stem.to_ascii_lowercase().starts_with(t))
    {
        return None;
    }
    Some(title.to_owned())
}

pub(super) fn detect(folder: &Path) -> Result<Option<Detection>> {
    if !ordinary_file(&folder.join("nw.pak")) || !ordinary_file(&folder.join("icudtl.dat")) {
        return Ok(None);
    }
    ordinary(folder)?;
    let mut launcher = None;
    for (i, item) in fs::read_dir(folder)?.take(257).enumerate() {
        if i == 256 {
            return Ok(None);
        }
        let file = item?.path();
        if !file
            .extension()
            .is_some_and(|name| name.eq_ignore_ascii_case("exe"))
        {
            continue;
        }
        if launcher.is_some() || !ordinary_file(&file) {
            return Ok(None);
        }
        launcher = Some(file);
    }
    let Some(launcher) = launcher else {
        return Ok(None);
    };
    let Some(title) = manifest(&launcher) else {
        return Ok(None);
    };
    let launcher = launcher.canonicalize()?;
    let source = "TyranoScript window title";
    let runtime = folder.join("nw.pak");
    let fingerprint = super::sample_files(b"tyrano-nw-v1", &[&launcher, &runtime]);
    Ok(Some(Detection {
        engine: "TyranoScript",
        file_identity: file_identity::from_title(&title, source),
        title,
        title_source: source,
        catalog_title_hint: None,
        launcher: Some(launcher.clone()),
        launchers: vec![launcher],
        version: None,
        version_source: "unresolved",
        version_confidence: "unresolved",
        version_evidence: vec![],
        namespace: None,
        namespace_source: None,
        expected_save: None,
        primary_save: None,
        play_candidate: None,
        suggestions: vec![],
        saves: vec![],
        evidence: vec![],
        fingerprint,
        coverage: "Save location unknown or custom. Choose a save folder manually.",
    }))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    fn build(root: &Path, entry: &str, include_engine: bool) -> Result<()> {
        fs::write(root.join("nw.pak"), b"test")?;
        fs::write(root.join("icudtl.dat"), b"test")?;
        let mut file = vec![0; 65536];
        file[..2].copy_from_slice(b"MZ");
        file[60] = 64;
        file[64..70].copy_from_slice(b"PE\0\0\x64\x86");
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for label in [
            "index.html",
            "data/system/Config.tjs",
            "tyrano/tyrano.js",
            "package.json",
        ] {
            if label == "tyrano/tyrano.js" && !include_engine {
                continue;
            }
            writer.start_file(label, options)?;
            if label == "package.json" {
                writer.write_all(serde_json::to_string(&serde_json::json!({"main":entry,"name":"tyranoscript","window":{"title":"North Harbour Deluxe"}}))?.as_bytes())?;
            } else {
                writer.write_all(b"fixture")?;
            }
        }
        file.extend(writer.finish()?.into_inner());
        fs::write(root.join("Harbour.exe"), file)?;
        Ok(())
    }
    #[test]
    fn packaged_window_title_is_preserved_without_guessing_saves_or_versions() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        build(&root, "app://./index.html", true)?;
        let found = super::super::detect(&root, None)?.unwrap();
        assert_eq!(found.engine, "TyranoScript");
        assert_eq!(found.title, "North Harbour Deluxe");
        assert_eq!(found.file_identity.title.as_ref(), Some(&found.title));
        assert!(found.saves.is_empty() && found.version.is_none());
        let details = crate::Library::observed_details(&found, &root);
        assert!(details["installStamp"].is_string() && details["fingerprint"].is_string());
        Ok(())
    }
    #[test]
    fn rejects_remote_apps_missing_markers_multiple_launchers_and_bad_sizes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        build(&root, "https://example.test", true)?;
        assert!(detect(&root)?.is_none());
        build(&root, "index.html", false)?;
        assert!(detect(&root)?.is_none());
        build(&root, "index.html", true)?;
        fs::copy(root.join("Harbour.exe"), root.join("setup.exe"))?;
        assert!(detect(&root)?.is_none());
        fs::remove_file(root.join("setup.exe"))?;
        let file = root.join("Harbour.exe");
        let mut data = fs::read(&file)?;
        let len = data.len();
        data[len - 10..len - 6].fill(255);
        fs::write(file, data)?;
        assert!(detect(&root)?.is_none());
        Ok(())
    }
}
