//! Packaged Win64 Visionaire games with a VIS3 or VIS5 entry archive.
//! File names and shared media libraries alone are not a game identity.
use super::{ordinary_file, Detection};
use crate::{file_identity, lifecycle::safe_component, metadata};
use anyhow::Result;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const RUNTIME: [&str; 6] = [
    "avcodec-56.dll",
    "avformat-56.dll",
    "avutil-54.dll",
    "swscale-3.dll",
    "swresample-1.dll",
    "openal.dll",
];

fn read_at(file: &mut File, offset: u64, len: usize) -> Option<Vec<u8>> {
    if !(1..=16 * 1024).contains(&len) {
        return None;
    }
    let mut buf = vec![0; len];
    file.seek(SeekFrom::Start(offset)).ok()?;
    file.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn word(data: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_le_bytes(data.get(at..)?.get(..2)?.try_into().ok()?) as usize)
}

fn dword(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        data.get(at..)?.get(..4)?.try_into().ok()?,
    ))
}

// Validate PE32+, x64, executable and DLL flags without mapping executable
// code. The player must be a GUI executable, not another renamed DLL.
fn pe(path: &Path, dll: bool) -> Option<(File, u64, Vec<u8>)> {
    if !ordinary_file(path) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let dos = read_at(&mut file, 0, 64)?;
    let offset = u64::from(dword(&dos, 60)?);
    if &dos[..2] != b"MZ" || !(64..=4096).contains(&offset) {
        return None;
    }
    let header = read_at(&mut file, offset, 160)?;
    let flags = word(&header, 22)?;
    if &header[..6] != b"PE\0\0\x64\x86"
        || flags & 2 == 0
        || (flags & 0x2000 != 0) != dll
        || !(1..=64).contains(&word(&header, 6)?)
        || !(136..=512).contains(&word(&header, 20)?)
        || offset + 24 + word(&header, 20)? as u64 + 40 * word(&header, 6)? as u64
            > file.metadata().ok()?.len()
        || word(&header, 24)? != 0x20b
        || (!dll && word(&header, 92)? != 2)
    {
        return None;
    }
    Some((file, offset, header))
}

// Only visit the RT_VERSION subtree (type, name, language). Reject ambiguous
// translations and offsets outside the declared on-disk resource section.
fn version_info(path: &Path) -> Option<Vec<u8>> {
    let (mut file, offset, header) = pe(path, false)?;
    if dword(&header, 132)? < 3 {
        return None;
    }
    let rva = dword(&header, 152)?;
    let size = dword(&header, 156)?;
    let sections = read_at(
        &mut file,
        offset + 24 + word(&header, 20)? as u64,
        word(&header, 6)? * 40,
    )?;
    let mut matching = sections
        .chunks_exact(40)
        .filter(|s| &s[..8] == b".rsrc\0\0\0" && dword(s, 12) == Some(rva));
    let section = matching.next()?;
    let base = u64::from(dword(section, 20)?);
    if matching.next().is_some()
        || size > dword(section, 8)?
        || size > dword(section, 16)?
        || base + u64::from(size) > file.metadata().ok()?.len()
    {
        return None;
    }
    let mut resource = |at: u32, len: usize| {
        if u64::from(at) + len as u64 > u64::from(size) {
            return None;
        }
        read_at(&mut file, base + u64::from(at), len)
    };
    let mut at = 0;
    for depth in 0..3 {
        let dir = resource(at, 16)?;
        let count = word(&dir, 12)? + word(&dir, 14)?;
        if !(1..=64).contains(&count) {
            return None;
        }
        let entries = resource(at.checked_add(16)?, count * 8)?;
        let mut candidates = entries
            .chunks_exact(8)
            .filter(|e| depth != 0 || dword(e, 0) == Some(16));
        let entry = dword(candidates.next()?, 4)?;
        if candidates.next().is_some() || (entry & 0x8000_0000 != 0) != (depth < 2) {
            return None;
        }
        at = entry & 0x7fff_ffff;
    }
    let data = resource(at, 16)?;
    let start = dword(&data, 0)?.checked_sub(rva)?;
    let mut value = resource(start, dword(&data, 4)? as usize)?;
    let length = word(&value, 0)?;
    if length > value.len() || word(&value, 2)? != 52 || word(&value, 4)? != 0 {
        return None;
    }
    value.truncate(length);
    if !value.get(6..)?.starts_with(&wide("VS_VERSION_INFO"))
        || dword(&value, 40)? != 0xfeef04bd
        || !value.get(98..)?.starts_with(&wide("StringFileInfo"))
    {
        return None;
    }
    Some(value)
}

fn wide(value: &str) -> Vec<u8> {
    value
        .encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn field(data: &[u8], key: &str) -> Option<String> {
    let needle = wide(key);
    let mut offsets = data
        .windows(needle.len())
        .enumerate()
        .filter_map(|(i, raw)| (i % 4 == 2 && raw == needle).then_some(i));
    let start = offsets.next()?.checked_sub(6)?;
    let block = data.get(start..)?;
    let block = block.get(..word(block, 0)?)?;
    let count = word(block, 2)?;
    if offsets.next().is_some() || word(block, 4)? != 1 || !(2..=200).contains(&count) {
        return None;
    }
    let value_at = (6 + needle.len() + 3) & !3;
    let encoded = block.get(value_at..value_at + count * 2)?;
    let units: Vec<_> = encoded
        .chunks_exact(2)
        .map(|u| u16::from_le_bytes([u[0], u[1]]))
        .collect();
    let text = units.strip_suffix(&[0])?;
    if text.contains(&0) {
        return None;
    }
    String::from_utf16(text).ok()
}

fn title(player: &Path, stem: &str) -> Option<(String, &'static str)> {
    let data = version_info(player)?;
    for name in ["OriginalFilename", "InternalName"] {
        let value = field(&data, name)?.to_ascii_lowercase();
        if value != "visplayer" && value != "visplayer.exe" {
            return None;
        }
    }
    // Some publishers put the release label in both filenames. Strip it
    // only when two product fields independently supply the same base title.
    if let Some(product) = field(&data, "ProductName") {
        let suffix = stem.strip_prefix(&product).map(str::trim_start);
        if field(&data, "FileDescription").as_deref() == Some(&product)
            && file_identity::meaningful(&product)
            && suffix.is_some_and(|s| {
                s.len() <= 24
                    && s.starts_with(|c: char| c.is_ascii_digit())
                    && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.')
            })
        {
            return Some((product, "Visionaire product and package"));
        }
    }
    Some((stem.to_owned(), "Visionaire launcher and archive"))
}

fn entry_archive(root: &Path, stem: &str) -> Option<PathBuf> {
    let mut selected = None;
    for base in [root.to_path_buf(), root.join("scenes")] {
        let path = base.join(format!("{stem}.vis"));
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_file() && ordinary_file(&path) && selected.is_none() => {}
            _ => return None,
        }
        let mut file = File::open(&path).ok()?;
        let len = file.metadata().ok()?.len();
        let header = read_at(&mut file, 0, 10)?;
        let count = u32::from_be_bytes(header[4..8].try_into().ok()?);
        if !matches!(&header[..4], b"VIS3" | b"VIS5")
            || &header[8..] != b"||"
            || len < 64 * 1024
            || count == 0
            || u64::from(count) > (len - 10) / 8
        {
            return None;
        }
        selected = Some(path);
    }
    selected
}

fn launcher(path: &Path) -> Result<Option<PathBuf>> {
    let mut found = None;
    for (i, entry) in fs::read_dir(path)?.take(129).enumerate() {
        if i == 128 {
            return Ok(None);
        }
        let entry = entry?;
        let file = entry.path();
        if !file
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("exe"))
        {
            continue;
        }
        if found.is_some() || !entry.file_type()?.is_file() || !ordinary_file(&file) {
            return Ok(None);
        }
        found = Some(file);
    }
    Ok(found)
}

pub(super) fn detect(path: &Path) -> Result<Option<Detection>> {
    if !ordinary_file(&path.join(RUNTIME[0])) {
        return Ok(None);
    }
    let Some(player) = launcher(path)? else {
        return Ok(None);
    };
    let Some(stem) = player.file_stem().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    let key = metadata::identity_key(stem);
    if !safe_component(stem)
        || !file_identity::meaningful(stem)
        || !stem.chars().any(char::is_alphabetic)
        || [
            "visplayer",
            "visionaire",
            "setup",
            "install",
            "unins",
            "updater",
            "patcher",
            "crashhandler",
        ]
        .iter()
        .any(|p| key.starts_with(p))
        || [
            "setup",
            "installer",
            "uninstaller",
            "updater",
            "patcher",
            "crashhandler",
        ]
        .iter()
        .any(|s| key.ends_with(s))
        || entry_archive(path, stem).is_none()
        || !RUNTIME
            .iter()
            .all(|name| pe(&path.join(name), true).is_some())
    {
        return Ok(None);
    }
    let Some((title, source)) = title(&player, stem) else {
        return Ok(None);
    };
    let player = player.canonicalize()?;
    Ok(Some(Detection {
        engine: "Visionaire",
        file_identity: Default::default(),
        title,
        title_source: source,
        catalog_title_hint: None,
        launcher: Some(player.clone()),
        launchers: vec![player],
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
        fingerprint: None,
        coverage: "Save location unknown or custom. Choose a save folder manually.",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const PE: usize = 64;
    const RESOURCE: usize = 512;
    const PROJECT: &str = "Winter Grove";
    fn set_word(data: &mut [u8], at: usize, value: u16) {
        data[at..at + 2].copy_from_slice(&value.to_le_bytes());
    }
    fn set_dword(data: &mut [u8], at: usize, value: u32) {
        data[at..at + 4].copy_from_slice(&value.to_le_bytes());
    }
    fn version_block(key: &str, value: &[u8], children: Vec<Vec<u8>>) -> Vec<u8> {
        let mut data = vec![0u8; 6];
        let root = key == "VS_VERSION_INFO";
        set_word(
            &mut data,
            2,
            (if root { value.len() } else { value.len() / 2 }) as u16,
        );
        set_word(&mut data, 4, (!root) as u16);
        data.extend(wide(key));
        data.resize((data.len() + 3) & !3, 0);
        data.extend(value);
        for child in children {
            data.resize((data.len() + 3) & !3, 0);
            data.extend(child);
        }
        let len = data.len() as u16;
        set_word(&mut data, 0, len);
        data
    }

    fn image(dll: bool) -> Vec<u8> {
        let mut data = vec![0u8; RESOURCE + 2048];
        data[..2].copy_from_slice(b"MZ");
        set_dword(&mut data, 60, PE as u32);
        data[PE..PE + 6].copy_from_slice(b"PE\0\0\x64\x86");
        set_word(&mut data, PE + 6, 1);
        set_word(&mut data, PE + 20, 240);
        set_word(&mut data, PE + 22, if dll { 0x2022 } else { 0x22 });
        set_word(&mut data, PE + 24, 0x20b);
        set_word(&mut data, PE + 92, 2);
        if dll {
            return data;
        }
        set_dword(&mut data, PE + 132, 16);
        set_dword(&mut data, PE + 152, 0x1000);
        set_dword(&mut data, PE + 156, 2048);
        let section = PE + 24 + 240;
        data[section..section + 5].copy_from_slice(b".rsrc");
        for (pos, value) in [(8, 2048), (12, 0x1000), (16, 2048), (20, RESOURCE as u32)] {
            set_dword(&mut data, section + pos, value);
        }
        for (pos, id, next) in [(0, 16, 0x80000020), (32, 1, 0x80000040), (64, 1033, 96)] {
            set_word(&mut data, RESOURCE + pos + 14, 1);
            set_dword(&mut data, RESOURCE + pos + 16, id);
            set_dword(&mut data, RESOURCE + pos + 20, next);
        }
        let names = [
            ("InternalName", "visplayer"),
            ("OriginalFilename", "visplayer.exe"),
            ("ProductName", PROJECT),
            ("FileDescription", PROJECT),
        ];
        let fields = names
            .into_iter()
            .map(|(key, val)| version_block(key, &wide(val), vec![]))
            .collect();
        let table = version_block("040904b0", &[], fields);
        let strings = version_block("StringFileInfo", &[], vec![table]);
        let mut version = [0u8; 52];
        set_dword(&mut version, 0, 0xfeef04bd);
        let block = version_block("VS_VERSION_INFO", &version, vec![strings]);
        set_dword(&mut data, RESOURCE + 96, 0x1000 + 128);
        set_dword(&mut data, RESOURCE + 100, block.len() as u32);
        data[RESOURCE + 128..RESOURCE + 128 + block.len()].copy_from_slice(&block);
        data
    }

    fn package(root: &Path, stem: &str, scenes: bool) -> Result<(PathBuf, PathBuf)> {
        let player = root.join(format!("{stem}.exe"));
        let data = if scenes {
            root.join("scenes")
        } else {
            root.to_path_buf()
        };
        fs::create_dir_all(&data)?;
        let archive = data.join(format!("{stem}.vis"));
        fs::write(&player, image(false))?;
        for dependency in RUNTIME {
            fs::write(root.join(dependency), image(true))?;
        }
        let magic = if scenes { b"VIS3" } else { b"VIS5" };
        let mut header = vec![0; 64 * 1024];
        header[..4].copy_from_slice(magic);
        header[4..8].copy_from_slice(&123u32.to_be_bytes());
        header[8..10].copy_from_slice(b"||");
        fs::write(&archive, &header)?;
        Ok((player, archive))
    }

    #[test]
    fn vis_identifies_both_layouts_without_inferring_game_release_or_saves() -> Result<()> {
        for (scenes, stem) in [(true, PROJECT), (false, "Winter Grove 009B")] {
            let dir = tempdir()?;
            let (player, _) = package(dir.path(), stem, scenes)?;
            let row = detect(dir.path())?.expect("supported Visionaire layout");
            assert_eq!(row.engine, "Visionaire");
            assert_eq!(row.title, PROJECT);
            assert_eq!(row.launcher, Some(player.canonicalize()?));
            assert_eq!(row.launchers.len(), 1);
            assert!(
                row.saves.is_empty()
                    && row.file_identity.title.is_none()
                    && row.version.is_none()
                    && row.namespace.is_none()
            );
        }
        Ok(())
    }

    #[test]
    #[cfg(windows)]
    fn vis_registration_reuses_the_exact_package_and_rechecks_changed_markers() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path().join("Library");
        let (_, scenes) = package(&root.join("First"), PROJECT, true)?;
        let (_, entry) = package(&root.join("Second"), "Garden Walk", false)?;
        let mut db = crate::Library::open_with_external(&dir.path().join("db"), None)?;
        db.execute(crate::Request::Register { path: root.clone() })?;
        assert_eq!(db.scan()?["detected"], 2);
        assert_eq!(db.execute(crate::Request::CheckInstalled)?["reused"], 2);
        for file in [scenes, entry, root.join("Second").join(RUNTIME[0])] {
            let len = fs::metadata(&file)?.len();
            fs::OpenOptions::new()
                .write(true)
                .open(&file)?
                .set_len(len + 8)?;
            let check = db.execute(crate::Request::CheckInstalled)?;
            assert_eq!(check["changed"], 1, "{check}");
            assert_eq!(check["reused"], 1, "{check}");
            assert_eq!(db.execute(crate::Request::CheckInstalled)?["reused"], 2);
        }
        assert_eq!(db.library()?["entries"].as_array().unwrap().len(), 2);
        Ok(())
    }

    #[test]
    fn vis_rejects_ambiguous_or_unrelated_archives_and_helpers() -> Result<()> {
        let dir = tempdir()?;
        let (player, archive) = package(dir.path(), PROJECT, true)?;
        let extra = dir.path().join("Winter Grove.vis");
        fs::copy(&archive, &extra)?;
        assert!(detect(dir.path())?.is_none());
        fs::remove_file(&extra)?;
        fs::rename(&archive, dir.path().join("scenes/Other.vis"))?;
        assert!(detect(dir.path())?.is_none());
        let (_, archive) = package(dir.path(), PROJECT, true)?;
        let second = dir.path().join("Another.exe");
        fs::copy(&player, &second)?;
        assert!(detect(dir.path())?.is_none());
        fs::remove_file(&second)?;
        fs::rename(&player, dir.path().join("Setup.exe"))?;
        fs::rename(&archive, dir.path().join("scenes/Setup.vis"))?;
        assert!(detect(dir.path())?.is_none());
        Ok(())
    }

    #[test]
    fn vis_rejects_bad_magic_empty_or_impossible_archive_tables() -> Result<()> {
        let dir = tempdir()?;
        let (_, archive) = package(dir.path(), PROJECT, false)?;
        let bytes = fs::read(&archive)?;
        for (from, replacement) in [
            (3, b"7".as_slice()),
            (4, b"\0\0\0\0"),
            (4, b"\xff\xff\xff\xff"),
            (8, b"!!"),
        ] {
            let mut invalid = bytes.clone();
            invalid[from..from + replacement.len()].copy_from_slice(replacement);
            fs::write(&archive, invalid)?;
            assert!(detect(dir.path())?.is_none());
        }
        fs::write(archive, &bytes[..10])?;
        assert!(detect(dir.path())?.is_none());
        Ok(())
    }

    #[test]
    fn vis_requires_compatible_libraries_and_player_identity() -> Result<()> {
        let dir = tempdir()?;
        let (player, _) = package(dir.path(), PROJECT, false)?;
        let dll = dir.path().join(RUNTIME[2]);
        fs::remove_file(&dll)?;
        assert!(detect(dir.path())?.is_none());
        fs::write(&dll, image(false))?;
        assert!(detect(dir.path())?.is_none());
        fs::write(&dll, &image(true)[..224])?;
        assert!(detect(dir.path())?.is_none());
        let mut wrong_machine = image(true);
        set_word(&mut wrong_machine, PE + 4, 0x14c);
        fs::write(&dll, wrong_machine)?;
        assert!(detect(dir.path())?.is_none());
        fs::write(&dll, image(true))?;
        for key in ["visplayer", "visplayer.exe"] {
            let mut data = image(false);
            let pattern = wide(key);
            let field = data
                .windows(pattern.len())
                .position(|slice| slice == pattern)
                .unwrap();
            data[field] = b'x';
            fs::write(&player, data)?;
            assert!(detect(dir.path())?.is_none());
        }
        Ok(())
    }

    #[test]
    fn vis_rejects_corrupt_or_out_of_range_resource_entries() -> Result<()> {
        let dir = tempdir()?;
        let (player, _) = package(dir.path(), PROJECT, false)?;
        for (offset, value) in [
            (60, u32::MAX),
            (PE + 92, 3),
            (PE + 156, u32::MAX),
            (RESOURCE + 20, u32::MAX),
            (RESOURCE + 32 + 20, 0),
            (RESOURCE + 64 + 20, 2050),
            (RESOURCE + 96, 0),
            (RESOURCE + 100, u32::MAX),
        ] {
            let mut data = image(false);
            set_dword(&mut data, offset, value);
            fs::write(&player, data)?;
            assert!(detect(dir.path())?.is_none());
        }
        Ok(())
    }
}
