//! Bounded identification of packaged Unreal Win64 games. Never launch a binary,
//! unpack assets, enumerate Content recursively, or inspect a Saved directory.
use super::{ordinary, ordinary_file, small_text, starts_with, win64_pe};
use crate::lifecycle::safe_component;
use anyhow::Result;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const ENTRY_LIMIT: usize = 128;

// These revisions share the long FPakInfo layout. Older v8 variants with a
// shorter compression table are deliberately left unsupported. Secondary indexes
// may follow the primary index, so the range need not abut the footer.
fn archive_revision(path: &Path) -> Option<u32> {
    if !ordinary_file(path) {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let payload_end = file.metadata().ok()?.len().checked_sub(221)?;
    file.seek(SeekFrom::End(-205)).ok()?;
    let mut header = [0; 25];
    file.read_exact(&mut header).ok()?;
    let magic = u32::from_le_bytes(header[1..5].try_into().unwrap());
    let version = u32::from_le_bytes(header[5..9].try_into().unwrap());
    let offset = u64::from_le_bytes(header[9..17].try_into().unwrap());
    let size = u64::from_le_bytes(header[17..25].try_into().unwrap());
    (header[0] <= 1
        && magic == 0x5a6f12e1
        && matches!(version, 8 | 11 | 12)
        && offset > 0
        && size >= 8
        && offset.checked_add(size)? <= payload_end)
        .then_some(version)
}

fn packed(paks: &Path, project: &str) -> Result<bool> {
    if !paks.is_dir() || ordinary(paks).is_err() {
        return Ok(false);
    }
    let project = project.to_ascii_lowercase();
    let mut revision = None;
    for (idx, entry) in fs::read_dir(paks)?.take(ENTRY_LIMIT + 1).enumerate() {
        if idx == ENTRY_LIMIT {
            return Ok(false);
        }
        let file = entry?.path();
        if !file
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pak"))
        {
            continue;
        }
        let Some(stem) = file.file_stem().and_then(|s| s.to_str()) else {
            return Ok(false);
        };
        let stem = stem.to_ascii_lowercase();
        let named = stem.strip_prefix(&project).is_some_and(|suffix| {
            matches!(
                suffix,
                "" | "-windows" | "-windowsnoeditor" | "-windowsclient"
            )
        });
        // Keep support for legacy generic v11 packages, including cooked chunks.
        let legacy = stem == "game"
            || stem.strip_prefix("pakchunk").is_some_and(|chunk| {
                let (number, platform) = chunk.split_once('-').unwrap_or((chunk, ""));
                !number.is_empty()
                    && number.bytes().all(|b| b.is_ascii_digit())
                    && matches!(
                        platform,
                        "" | "windows" | "windowsnoeditor" | "windowsclient"
                    )
            });
        if !named && !legacy {
            // Ignore patch data, but a second base package is ambiguous.
            if stem.ends_with("-windows")
                || stem.ends_with("-windowsnoeditor")
                || stem.ends_with("-windowsclient")
            {
                return Ok(false);
            }
            continue;
        }
        let Some(version) = archive_revision(&file) else {
            return Ok(false);
        };
        if !named && version != 11 {
            continue;
        }
        if revision.is_some_and(|prev| prev != version) {
            return Ok(false);
        }
        revision = Some(version);
    }
    Ok(revision.is_some())
}

fn runtime_project(path: &Path, project: &str) -> bool {
    let Some(text) = small_text(path) else {
        return false;
    };
    let Ok(data) = serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))
    else {
        return false;
    };
    data["FileVersion"] == 3
        && data["Modules"].as_array().is_some_and(|modules| {
            modules.iter().any(|m| {
                m["Name"]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(project))
                    && m["Type"] == "Runtime"
            })
        })
}

// Resolve a literal /Game/Folders/Map[.Map] only inside this project's Content.
// In particular no other mount, traversal, object path or drive name is valid.
// Return the configured path even when the map was removed, so discovery can
// track its presence. Callers still check ordinary files before reading data.
pub(crate) fn default_map(root: &Path) -> Option<PathBuf> {
    let text = small_text(&root.join("Config/DefaultEngine.ini"))?;
    let mut maps = false;
    let mut found = None;
    for line in text.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if line.starts_with('[') {
            maps = line.eq_ignore_ascii_case("[/Script/EngineSettings.GameMapsSettings]");
        }
        if maps {
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            if key.trim().eq_ignore_ascii_case("GameDefaultMap") {
                if found.is_some() {
                    return None;
                }
                found = Some(value.trim());
            }
        }
    }
    let value = found?;
    let value = value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .unwrap_or(value);
    let asset = value.strip_prefix("/Game/")?;
    if asset.len() > 512 {
        return None;
    }
    let asset = match asset.split_once('.') {
        Some((path, object)) if path.rsplit('/').next()? == object => path,
        Some(_) => return None,
        None => asset,
    };
    let mut path = root.join("Content");
    for (idx, component) in asset.split('/').enumerate() {
        if idx >= 16 || !safe_component(component) {
            return None;
        }
        path.push(component);
    }
    Some(path.with_extension("umap"))
}

fn loose(root: &Path) -> bool {
    const REGISTRY: &[u8] = b"\xe7\x9e\x7f\x71\x3a\x49\xb0\xe9\x32\x91\xb3\x88\x07\x81\x38\x1b";
    let has_header = |path: &Path, magic: &[u8]| {
        starts_with(path, magic)
            && fs::metadata(path).is_ok_and(|m| m.len() >= magic.len() as u64 + 4)
    };
    has_header(&root.join("AssetRegistry.bin"), REGISTRY)
        && default_map(root).is_some_and(|map| has_header(&map, &0x9e2a83c1u32.to_le_bytes()))
}

fn game_name(name: &str) -> bool {
    if !safe_component(name) || !crate::file_identity::meaningful(name) {
        return false;
    }
    let key = crate::metadata::identity_key(name);
    !matches!(
        key.as_str(),
        "engine"
            | "ue4game"
            | "ue5game"
            | "crashreportclient"
            | "tool"
            | "save"
            | "saved"
            | "saves"
            | "install"
            | "update"
            | "helper"
    ) && ![
        "setup",
        "installer",
        "unins",
        "prereq",
        "ue4prereq",
        "ue5prereq",
    ]
    .iter()
    .any(|s| key.starts_with(s))
        && ![
            "updater",
            "launcher",
            "server",
            "editor",
            "patcher",
            "setup",
            "installer",
            "crashhandler",
        ]
        .iter()
        .any(|s| key.ends_with(s))
}

pub(super) fn project(path: &Path) -> Result<Option<(String, PathBuf)>> {
    let engine = path.join("Engine");
    if !engine.is_dir() || ordinary(&engine).is_err() {
        return Ok(None);
    }
    let mut candidate = None;
    for (idx, entry) in fs::read_dir(path)?.take(ENTRY_LIMIT + 1).enumerate() {
        if idx == ENTRY_LIMIT {
            return Ok(None);
        }
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(project) = name.to_str().filter(|name| game_name(name)) else {
            continue;
        };
        let root = entry.path();
        let launcher = path.join(format!("{project}.exe"));
        if !win64_pe(&launcher)
            || ordinary(&root).is_err()
            || !win64_pe(&root.join(format!("Binaries/Win64/{project}-Win64-Shipping.exe")))
        {
            continue;
        }
        // A root with two independent launcher pairs cannot safely identify one game.
        if candidate.is_some() {
            return Ok(None);
        }
        candidate = Some((project.to_owned(), launcher));
    }
    let Some((project, launcher)) = candidate else {
        return Ok(None);
    };
    let root = path.join(&project);
    let descriptor = root.join(format!("{project}.uproject"));
    let has_descriptor = match fs::symlink_metadata(&descriptor) {
        Ok(_) if runtime_project(&descriptor, &project) => true,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    let paks = root.join("Content/Paks");
    let verified = match fs::symlink_metadata(&paks) {
        Ok(_) => packed(&paks, &project)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => has_descriptor && loose(&root),
        Err(e) => return Err(e.into()),
    };
    Ok(verified.then_some((project, launcher)))
}

#[cfg(test)]
mod tests {
    use super::super::unreal_windows_package;
    use super::*;
    use tempfile::tempdir;

    const PROJECT: &str = "GardenWalk";
    const REGISTRY: &[u8] =
        b"\xe7\x9e\x7f\x71\x3a\x49\xb0\xe9\x32\x91\xb3\x88\x07\x81\x38\x1b\x05\0\0\0";
    const MAPS: &str = "[/Script/EngineSettings.GameMapsSettings]\nGameDefaultMap=";

    fn pe(machine: u16) -> [u8; 70] {
        let mut bytes = [0; 70];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
        bytes[64..68].copy_from_slice(b"PE\0\0");
        bytes[68..].copy_from_slice(&machine.to_le_bytes());
        bytes
    }

    fn pair(path: &Path, name: &str) -> Result<PathBuf> {
        let root = path.join(name);
        fs::create_dir_all(path.join("Engine"))?;
        fs::create_dir_all(root.join("Binaries/Win64"))?;
        fs::write(path.join(format!("{name}.exe")), pe(0x8664))?;
        fs::write(
            root.join(format!("Binaries/Win64/{name}-Win64-Shipping.exe")),
            pe(0x8664),
        )?;
        Ok(root)
    }

    fn pak(root: &Path, name: &str, version: u32) -> Result<PathBuf> {
        let paks = root.join("Content/Paks");
        fs::create_dir_all(&paks)?;
        let mut data = [0; 320];
        let footer = data.len() - 204;
        data[footer..footer + 4].copy_from_slice(&0x5a6f12e1u32.to_le_bytes());
        data[footer + 4..footer + 8].copy_from_slice(&version.to_le_bytes());
        data[footer + 8..footer + 16].copy_from_slice(&8u64.to_le_bytes());
        data[footer + 16..footer + 24].copy_from_slice(&50u64.to_le_bytes());
        let path = paks.join(name);
        fs::write(&path, data)?;
        Ok(path)
    }

    fn loose_package(path: &Path) -> Result<PathBuf> {
        let root = pair(path, PROJECT)?;
        fs::create_dir_all(root.join("Content/Levels"))?;
        fs::create_dir_all(root.join("Config"))?;
        fs::write(
            root.join("GardenWalk.uproject"),
            r#"{"FileVersion":3,"Modules":[{"Name":"GardenWalk","Type":"Runtime"}]}"#,
        )?;
        fs::write(root.join("AssetRegistry.bin"), REGISTRY)?;
        fs::write(
            root.join("Config/DefaultEngine.ini"),
            format!("{MAPS}/Game/Levels/Home.Home\n"),
        )?;
        fs::write(
            root.join("Content/Levels/Home.umap"),
            b"\xc1\x83\x2a\x9e\xf9\xff\xff\xff",
        )?;
        Ok(root)
    }

    #[cfg(windows)]
    #[test]
    fn full_scan_finds_nested_bootstraps_once_without_counting_shipping_binaries() -> Result<()> {
        let dir = tempdir()?;
        let root = dir.path().join("Library");
        pak(
            &pair(&root.join("First/WindowsNoEditor"), "QuietDays")?,
            "QuietDays-WindowsNoEditor.pak",
            8,
        )?;
        pak(
            &pair(&root.join("Second/Windows"), "EveningAir")?,
            "EveningAir-Windows.pak",
            12,
        )?;
        loose_package(&root.join("Third"))?;
        pak(
            &pair(&root.join("Extras"), "Installer")?,
            "Installer-Windows.pak",
            12,
        )?;
        let mut db = crate::Library::open_with_external(&dir.path().join("db"), None)?;
        db.execute(crate::Request::Register { path: root })?;
        assert_eq!(db.scan()?["detected"], 3);
        assert_eq!(db.scan()?["detected"], 3);
        let snapshot = db.library()?;
        let entries = snapshot["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        for title in ["QuietDays", "EveningAir", "GardenWalk"] {
            let row = entries
                .iter()
                .find(|r| r["title"] == title)
                .expect("project title");
            assert_eq!(row["details"]["engine"], "Unreal");
            assert!(Path::new(row["launcher"].as_str().unwrap()).ends_with(format!("{title}.exe")));
            assert_eq!(row["details"]["locations"], serde_json::json!([]));
        }
        Ok(())
    }

    #[test]
    fn packed_and_loose_preserve_one_bootstrap_and_project_identity() -> Result<()> {
        for (version, file) in [
            (8, "GardenWalk-WindowsNoEditor.pak"),
            (11, "Game.pak"),
            (11, "pakchunk0-Windows.pak"),
            (12, "GardenWalk-Windows.pak"),
            (0, ""),
        ] {
            let dir = tempdir()?;
            let path = dir.path();
            if version == 0 {
                loose_package(path)?;
            } else {
                pak(&pair(path, PROJECT)?, file, version)?;
            }
            let row = unreal_windows_package(path)?.expect("coherent package");
            assert_eq!(row.title, PROJECT);
            assert_eq!(row.file_identity.title.as_deref(), Some(PROJECT));
            assert_eq!(
                row.file_identity.source,
                Some("Unreal packaged project name")
            );
            assert_eq!(row.launchers, [path.join("GardenWalk.exe").canonicalize()?]);
            assert!(row.saves.is_empty() && row.version.is_none());
        }
        Ok(())
    }

    #[test]
    fn rejects_wrong_project_wrong_platform_or_unknown_revision() -> Result<()> {
        for (file, version) in [
            ("Other-Windows.pak", 8),
            ("Other.pak", 11),
            ("GardenWalk-Linux.pak", 12),
            ("pakchunk0-Linux.pak", 11),
            ("GardenWalk-Windows.pak", 9),
            ("GardenWalk-Windows.pak", 13),
            ("Game.pak", 8),
        ] {
            let dir = tempdir()?;
            pak(&pair(dir.path(), PROJECT)?, file, version)?;
            assert!(project(dir.path())?.is_none());
        }
        Ok(())
    }

    #[test]
    fn rejects_truncated_and_invalid_index_bounds() -> Result<()> {
        let dir = tempdir()?;
        for version in [8, 11, 12] {
            let file = pak(
                &pair(dir.path(), PROJECT)?,
                "GardenWalk-Windows.pak",
                version,
            )?;
            let mut bytes = fs::read(&file)?;
            let pos = bytes.len() - 204;
            for size in [u64::MAX, 0, 1, 92] {
                bytes[pos + 16..pos + 24].copy_from_slice(&size.to_le_bytes());
                fs::write(&file, &bytes)?;
                assert!(project(dir.path())?.is_none());
            }
            fs::write(&file, &bytes[..220])?;
            assert!(project(dir.path())?.is_none());
        }
        Ok(())
    }

    #[test]
    fn rejects_helpers_wrong_pe_and_competing_launch_pairs() -> Result<()> {
        for helper in [
            "Setup",
            "ToolSetup",
            "Install",
            "GamePatcher",
            "Installer",
            "Uninstall",
            "UE4PrereqSetup",
            "CrashReportClient",
            "LevelEditor",
        ] {
            let dir = tempdir()?;
            pak(
                &pair(dir.path(), helper)?,
                &format!("{helper}-Windows.pak"),
                8,
            )?;
            assert!(project(dir.path())?.is_none());
        }
        for binary in [
            "GardenWalk.exe",
            "GardenWalk/Binaries/Win64/GardenWalk-Win64-Shipping.exe",
        ] {
            let dir = tempdir()?;
            loose_package(dir.path())?;
            fs::write(dir.path().join(binary), pe(0x014c))?;
            assert!(project(dir.path())?.is_none());
        }
        for packed_first in [true, false] {
            let dir = tempdir()?;
            if !packed_first {
                loose_package(dir.path())?;
            }
            pak(&pair(dir.path(), "Dawn")?, "Dawn-Windows.pak", 12)?;
            if packed_first {
                loose_package(dir.path())?;
            }
            assert!(project(dir.path())?.is_none());
        }
        Ok(())
    }

    #[test]
    fn loose_requires_runtime_registry_and_actual_default_level() -> Result<()> {
        let dir = tempdir()?;
        for (file, invalid) in [
            (
                "GardenWalk.uproject",
                r#"{"FileVersion":3,"Modules":[{"Name":"Other","Type":"Runtime"}]}"#,
            ),
            (
                "GardenWalk.uproject",
                r#"{"FileVersion":3,"Modules":[{"Name":"GardenWalk","Type":"Editor"}]}"#,
            ),
            ("AssetRegistry.bin", "placeholder"),
            (
                "Config/DefaultEngine.ini",
                "[Unrelated]\nGameDefaultMap=/Game/Levels/Home",
            ),
            ("Content/Levels/Home.umap", "placeholder"),
        ] {
            let root = loose_package(dir.path())?;
            fs::write(root.join(file), invalid)?;
            assert!(project(dir.path())?.is_none());
        }
        let root = loose_package(dir.path())?;
        fs::write(
            root.join("Content/Levels/Home.umap"),
            0x9e2a83c1u32.to_le_bytes(),
        )?;
        assert!(project(dir.path())?.is_none());
        let root = loose_package(dir.path())?;
        fs::write(root.join("GardenWalk.uproject"), vec![b' '; 65_537])?;
        assert!(project(dir.path())?.is_none());
        Ok(())
    }

    #[test]
    fn map_resolver_never_follows_another_mount_unsafe_or_ambiguous_object() -> Result<()> {
        let dir = tempdir()?;
        let root = loose_package(dir.path())?;
        let config = root.join("Config/DefaultEngine.ini");
        for bad in [
            "/Engine/Levels/Home",
            "/Game/../Levels/Home",
            "/Game/Levels\\Home",
            "/Game/C:/Home",
            "/Game//Home",
            "/Game/NUL",
            "/Game/Levels/Home.Other",
            "/Game/Levels/Home\nGameDefaultMap=/Game/Levels/Home",
        ] {
            fs::write(&config, format!("{MAPS}{bad}"))?;
            assert!(default_map(&root).is_none(), "accepted {bad}");
        }
        fs::write(config, format!("{MAPS}\"/Game/Levels/Home\""))?;
        assert!(project(dir.path())?.is_some());
        Ok(())
    }

    #[test]
    fn packed_marker_blocks_damaged_fallback_and_mixed_revisions() -> Result<()> {
        let dir = tempdir()?;
        let root = loose_package(dir.path())?;
        let damaged = pak(&root, "GardenWalk-Windows.pak", 8)?;
        fs::write(damaged, b"damaged")?;
        assert!(project(dir.path())?.is_none());
        pak(&root, "GardenWalk-Windows.pak", 8)?;
        assert!(project(dir.path())?.is_some());
        pak(&root, "GardenWalk-WindowsNoEditor.pak", 12)?;
        assert!(project(dir.path())?.is_none());
        Ok(())
    }

    #[test]
    fn directory_limits_do_not_depend_on_enumeration_order() -> Result<()> {
        for root_limit in [true, false] {
            let dir = tempdir()?;
            let root = pair(dir.path(), PROJECT)?;
            pak(&root, "GardenWalk-Windows.pak", 8)?;
            let folder = if root_limit {
                dir.path().to_owned()
            } else {
                root.join("Content/Paks")
            };
            for i in 0..ENTRY_LIMIT {
                fs::write(folder.join(format!("{i}.dat")), [])?;
            }
            assert!(project(dir.path())?.is_none());
        }
        Ok(())
    }
}
