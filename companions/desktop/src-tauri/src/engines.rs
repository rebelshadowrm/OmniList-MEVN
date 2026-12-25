use crate::{
    metadata,
    renpy::{self, ordinary, Detection},
    version_audit,
};
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

// Keep the original Ren'Py script digest for existing installations. Some
// packaged games have a declared identity but no file from that short list.
// Bind those declarations to the current game files for local revalidation.
// This stamp is not a game ID and is never used to group different builds.
pub(super) fn package_fingerprint(game: &Detection) -> Option<String> {
    if let Some(existing) = &game.fingerprint {
        return Some(existing.clone());
    }
    let identity = &game.file_identity;
    if !crate::file_identity::meaningful(identity.title.as_deref()?)
        || identity.source.is_none()
        || !identity.conflicting_titles.is_empty()
    {
        return None;
    }
    let launcher = game.launcher.as_ref()?;
    let root = launcher.parent()?;
    let stem = launcher.file_stem()?.to_str()?;
    let artifact = match game.engine {
        "Unity" => {
            let data = root.join(format!("{stem}_Data"));
            let managers = data.join("globalgamemanagers");
            if managers.exists() {
                managers
            } else {
                data.join("data.unity3d")
            }
        }
        "RPG Maker" => {
            let system = root.join("data/System.json");
            if system.exists() {
                system
            } else {
                root.join("www/data/System.json")
            }
        }
        "Unreal" => root
            .join(stem)
            .join(format!("Binaries/Win64/{stem}-Win64-Shipping.exe")),
        "Electron" => electron::loose_manifest(root)?,
        "Godot" => root.join("project.godot"),
        "Ren'Py" => {
            let game_dir = root.join("game");
            let manifest = game_dir.join("cache/build_info.json");
            let nested_options = game_dir.join("scripts/options.rpy");
            if ordinary_file(&manifest) {
                manifest
            } else if ordinary_file(&nested_options) {
                nested_options
            } else {
                // A packed game may use code.rpa or another custom archive.
                // Stay in the game directory. Never traverse saves or mods.
                first_script(&game_dir)?
            }
        }
        _ => return None,
    };
    sample_files(
        &serde_json::to_vec(&("declared-package-v1", game.engine, identity)).ok()?,
        &[launcher, &artifact],
    )
}

// A package can contain compiled game data without config.name or a
// standard script filename. Keep this proof separate from the scan identity,
// cover permission and search key. It can only revalidate a provider match.
pub(super) fn launcher_sample(folder: &Path, exe: &Path, engine: &str) -> Option<String> {
    if exe.parent()? != folder || !ordinary_file(exe) {
        return None;
    }
    let artifact = match engine {
        "Ren'Py" => {
            if !ordinary_file(&exe.with_extension("py")) {
                return None;
            }
            let game = folder.join("game");
            first_script(&game)
                .or_else(|| first_script(&game.join("scripts")))
                .or_else(|| first_script(&game.join("script")))?
        }
        "Godot" if godot_pack(&exe.with_extension("pck")) => exe.with_extension("pck"),
        _ => return None,
    };
    let key = serde_json::to_vec(&("game-launch-v1", engine, exe.file_name()?, artifact.file_name()?)).ok()?;
    Some(format!("launch:{}", sample_files(&key, &[exe, &artifact])?))
}

fn first_script(game: &Path) -> Option<PathBuf> {
    ordinary(&game).ok()?;
    let mut files = fs::read_dir(game)
        .ok()?
        .take(513)
        .map(|entry| entry.map(|item| item.path()))
        .collect::<std::io::Result<Vec<_>>>()
        .ok()?;
    if files.len() > 512 {
        return None;
    }
    files.sort();
    files.into_iter().find(|p| {
        matches!(p.extension().and_then(|s| s.to_str()), Some("rpa" | "rpy" | "rpyc"))
            && ordinary_file(p)
    })
}

fn sample_files(key: &[u8], files: &[&Path]) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut sum = Sha256::new();
    sum.update(key);
    for &path in files {
        if !ordinary_file(path) {
            return None;
        }
        let mut file = fs::File::open(path).ok()?;
        let len = file.metadata().ok()?.len();
        if len == 0 {
            return None;
        }
        sum.update(len.to_le_bytes());
        let mut block = [0u8; 4096];
        let size = len.min(block.len() as u64) as usize;
        file.read_exact(&mut block[..size]).ok()?;
        sum.update(&block[..size]);
        if len > size as u64 {
            file.seek(SeekFrom::End(-(size as i64))).ok()?;
            file.read_exact(&mut block).ok()?;
            sum.update(block);
        }
    }
    Some(format!("{:x}", sum.finalize()))
}

mod tyrano;
mod air;
mod jar;
mod vis;
mod story;
#[cfg(all(test, windows))]
pub(crate) use story::story_fixture;

pub(super) fn detect(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {
    if let Some(game) = renpy::detect(path, external)? {
        return Ok(Some(game));
    }
    if cfg!(windows) {
        if let Some(game) = rpg_maker(path)? {
            return Ok(Some(game));
        }
    }
    if let Some(game) = electron(path)? {
        return Ok(Some(game));
    }
    if cfg!(windows) {
        if let Some(game) = windows_package(path, external)? {
            return Ok(Some(game));
        }
        if let Some(game) = unreal_windows_package(path)? {
            return Ok(Some(game));
        }
        if let Some(game) = tyrano::detect(path)? {
            return Ok(Some(game));
        }
        if let Some(game) = kirikiri_windows_package(path)? {
            return Ok(Some(game));
        }
        if let Some(game) = vis::detect(path)? {
            return Ok(Some(game));
        }
        if let Some(game) = air::detect(path)? {
            return Ok(Some(game));
        }
        if let Some(game) = jar::detect(path)? {
            return Ok(Some(game));
        }
        return story::detect(path);
    }
    Ok(None)
}

fn rpg_maker(path: &Path) -> Result<Option<Detection>> {
    for layout in [path.to_path_buf(), path.join("www")] {
        let core = [("MV", "rpg_core.js"), ("MZ", "rmmz_core.js")]
            .into_iter()
            .find(|(_, name)| ordinary_file(&layout.join("js").join(name)));
        let Some((generation, core)) = core else {
            continue;
        };
        if !ordinary_file(&layout.join("index.html")) {
            continue;
        }
        let Some(system) = version_audit::bounded_text(&layout.join("data/System.json"), 512 * 1024)
        else {
            continue;
        };
        let Ok(info) = serde_json::from_str::<Value>(system.trim_start_matches('\u{feff}')) else {
            continue;
        };
        let Some(title) = info["gameTitle"]
            .as_str()
            .filter(|title| crate::file_identity::meaningful(title))
        else {
            continue;
        };
        let mut code = Vec::new();
        fs::File::open(layout.join("js").join(core))?
            .take(32 * 1024)
            .read_to_end(&mut code)?;
        let code = String::from_utf8_lossy(&code);
        let Some(name) = code
            .split_once("Utils.RPGMAKER_NAME")
            .and_then(|(_, tail)| tail.trim_start().strip_prefix('='))
            .and_then(|tail| tail.split(';').next())
        else {
            continue;
        };
        if name.trim().trim_matches(['\'', '"']) != generation {
            continue;
        }
        let executable = path.join("Game.exe");
        let executable = if pe_machine(&executable).is_some() {
            Some(executable)
        } else if crate::lifecycle::safe_component(title) {
            let executable = path.join(format!("{title}.exe"));
            pe_machine(&executable).is_some().then_some(executable)
        } else {
            None
        };
        let Some(exe) = executable else {
            continue;
        };
        let exe = exe.canonicalize()?;
        let source = "RPG Maker System.json";
        return Ok(Some(Detection {
            engine: "RPG Maker",
            title: title.to_owned(),
            catalog_title_hint: None,
            file_identity: crate::file_identity::from_title(title, source),
            version: None,
            launcher: Some(exe.clone()),
            expected_save: None,
            primary_save: None,
            play_candidate: None,
            fingerprint: None,
            namespace: None,
            namespace_source: None,
            version_evidence: vec![],
            version_source: "unresolved",
            version_confidence: "unresolved",
            suggestions: vec![],
            saves: vec![],
            evidence: vec![],
            launchers: vec![exe],
            coverage: "RPG Maker save locations are unresolved. Select a save folder manually.",
            title_source: source,
        }));
    }
    Ok(None)
}

mod electron;

fn electron(path: &Path) -> Result<Option<Detection>> {
    Ok(electron::detect(path))
}

fn ordinary_file(p: &Path) -> bool {
    p.is_file() && ordinary(p).is_ok()
}

fn small_text(path: &Path) -> Option<String> {
    version_audit::bounded_text(path, 64 * 1024)
}

fn starts_with(path: &Path, wanted: &[u8]) -> bool {
    if !ordinary_file(path) {
        return false;
    }
    let mut bytes = vec![0; wanted.len()];
    fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut bytes))
        .is_ok()
        && bytes == wanted
}

pub(super) fn pe_machine(path: &Path) -> Option<u16> {
    if !ordinary_file(path) {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut dos = [0; 64];
    file.read_exact(&mut dos).ok()?;
    let offset = u32::from_le_bytes(dos[60..].try_into().unwrap());
    if &dos[..2] != b"MZ" || !(64..=4096).contains(&offset) {
        return None;
    }
    file.seek(SeekFrom::Start(offset.into())).ok()?;
    let mut header = [0; 6];
    file.read_exact(&mut header).ok()?;
    (&header[..4] == b"PE\0\0").then(|| u16::from_le_bytes(header[4..].try_into().unwrap()))
}

fn win64_pe(path: &Path) -> bool {
    pe_machine(path) == Some(0x8664)
}

fn xp3_index(path: &Path) -> Option<()> {
    if !ordinary_file(path) {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let mut header = [0u8; 19];
    file.read_exact(&mut header).ok()?;
    if &header[..11] != b"XP3\r\n \n\x1a\x8b\x67\x01" {
        return None;
    }
    let mut offset = u64::from_le_bytes(header[11..].try_into().unwrap());
    if !(19..size).contains(&offset) {
        return None;
    }
    let read_index = |file: &mut fs::File, offset: u64| -> Option<(u8, u64)> {
        let mut fields = [0u8; 9];
        file.seek(SeekFrom::Start(offset)).ok()?;
        file.read_exact(&mut fields).ok()?;
        Some((
            fields[0],
            u64::from_le_bytes(fields[1..].try_into().unwrap()),
        ))
    };
    let (mut method, mut length) = read_index(&mut file, offset)?;
    // A Kirikiri data archive can start with an empty raw index pointing at the real index.
    if (method, length) == (0x80, 0) {
        let mut next = [0u8; 8];
        file.read_exact(&mut next).ok()?;
        let next = u64::from_le_bytes(next);
        if !(offset.checked_add(17)?..size).contains(&next) {
            return None;
        }
        offset = next;
        (method, length) = read_index(&mut file, offset)?;
    }
    let header_size = match method {
        0 => 9,
        1 => 17,
        _ => return None,
    };
    (length > 0 && offset.checked_add(header_size)?.checked_add(length)? <= size).then_some(())
}

fn kirikiri_runtime(exe: &Path) -> bool {
    if !matches!(pe_machine(exe), Some(0x014c | 0x8664)) {
        return false;
    }
    const LIMIT: u64 = 8 * 1024 * 1024;
    let mut prefix = Vec::new();
    if fs::File::open(exe)
        .and_then(|file| file.take(LIMIT).read_to_end(&mut prefix))
        .is_err()
    {
        return false;
    }
    let contains = |marker: &[u8]| prefix.windows(marker.len()).any(|window| window == marker);
    let wide = |marker: &str| {
        contains(
            &marker
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )
    };
    contains(b"TJS2") && wide("startup.tjs") && (wide("Kirikiri") || wide("KiriKiri"))
}

fn kirikiri_windows_package(path: &Path) -> Result<Option<Detection>> {
    if xp3_index(&path.join("data.xp3")).is_none() {
        return Ok(None);
    }
    let mut launcher = None;
    let mut exe_count = 0;
    for (index, entry) in fs::read_dir(path)?.take(513).enumerate() {
        if index == 512 {
            return Ok(None);
        }
        let exe = entry?.path();
        if !exe
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            continue;
        }
        exe_count += 1;
        if exe_count > 16 {
            return Ok(None);
        }
        if kirikiri_runtime(&exe) {
            if launcher.is_some() {
                return Ok(None);
            }
            launcher = Some(exe);
        }
    }
    let Some(launcher) = launcher else {
        return Ok(None);
    };
    let Some(title) = launcher.file_stem().and_then(|stem| stem.to_str()) else {
        return Ok(None);
    };
    let title = title.to_owned();
    let launcher = launcher.canonicalize()?;
    Ok(Some(Detection {
        engine: "KiriKiri",
        catalog_title_hint: None,
        file_identity: Default::default(),
        title,
        launcher: Some(launcher.clone()),
        launchers: vec![launcher],
        version: None,
        version_source: "unresolved",
        version_confidence: "unresolved",
        version_evidence: vec![],
        namespace: None,
        namespace_source: None,
        suggestions: vec![],
        saves: vec![],
        evidence: vec![],
        fingerprint: None,
        expected_save: None,
        primary_save: None,
        play_candidate: None,
        title_source: "launcher stem",
        coverage: "Save location unknown or custom; choose a save folder manually",
    }))
}

mod unreal;
pub(super) use unreal::default_map as unreal_default_map;

fn unreal_windows_package(path: &Path) -> Result<Option<Detection>> {
    let Some((title, launcher)) = unreal::project(path)? else {
        return Ok(None);
    };
    let launcher = launcher.canonicalize()?;
    Ok(Some(Detection {
        engine: "Unreal",
        catalog_title_hint: None,
        file_identity: crate::file_identity::from_title(&title, "Unreal packaged project name"),
        title,
        launcher: Some(launcher.clone()),
        launchers: vec![launcher],
        version: None,
        version_source: "unresolved",
        version_confidence: "unresolved",
        version_evidence: vec![],
        namespace: None,
        namespace_source: None,
        fingerprint: None,
        expected_save: None,
        primary_save: None,
        play_candidate: None,
        suggestions: vec![],
        saves: vec![],
        evidence: vec![],
        title_source: "Unreal packaged project name",
        coverage: "Save location unknown or custom; choose a save folder manually",
    }))
}

fn godot_pack(path: &Path) -> bool {
    if !ordinary_file(path) {
        return false;
    }
    let mut header = [0; 16];
    if fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_err()
    {
        return false;
    }
    let version = u32::from_le_bytes(header[4..8].try_into().unwrap());
    let engine = u32::from_le_bytes(header[8..12].try_into().unwrap());
    &header[..4] == b"GDPC" && (1..=4).contains(&version) && matches!(engine, 3 | 4)
}

fn godot_project(project: &str) -> (Option<&str>, bool, Option<&str>) {
    let mut application = false;
    let mut name = None;
    let mut default = true;
    let mut version = None;
    let mut version_conflict = false;
    for line in project.lines().map(str::trim) {
        if line.starts_with('[') {
            application = line == "[application]";
            continue;
        }
        if !application {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key == "config/name" {
            name = value.strip_prefix('"').and_then(|s| s.strip_suffix('"'));
        }
        if key == "config/version" {
            let parsed = value
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .and_then(version_audit::release_label);
            version_conflict |= parsed.is_none() || version.is_some_and(|old| Some(old) != parsed);
            version = parsed;
        } else if key.starts_with("config/version.") || key == "config/project_settings_override" {
            version_conflict = true;
        }
        if key.starts_with("config/name.")
            || key.starts_with("config/use_custom_user_dir.")
            || (key == "config/use_custom_user_dir" && value != "false")
        {
            default = false;
        }
    }
    (
        name.filter(|v| crate::lifecycle::safe_component(v)),
        default,
        version.filter(|_| !version_conflict),
    )
}

fn godot_loose_scene(path: &Path, project: &str) -> bool {
    project.lines().map(str::trim).any(|line| {
        let Some((key, value)) = line.split_once('=') else {
            return false;
        };
        let Some(scene) = value
            .trim()
            .strip_prefix("\"res://")
            .and_then(|v| v.strip_suffix('"'))
        else {
            return false;
        };
        key.trim() == "run/main_scene"
            && !scene.is_empty()
            && !scene.contains(['\\', ':'])
            && Path::new(scene)
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
            && ordinary_file(&path.join(scene))
    })
}

fn godot_engine_version(path: &Path) -> Option<String> {
    if !ordinary_file(path) {
        return None;
    }
    let mut header = [0; 20];
    fs::File::open(path).ok()?.read_exact(&mut header).ok()?;
    let part = |offset| u32::from_le_bytes(header[offset..offset + 4].try_into().unwrap());
    Some(format!("{}.{}.{}", part(8), part(12), part(16)))
}

fn engine_matches(version: &str, engine: &str) -> bool {
    let numeric = engine
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .next()
        .unwrap_or_default();
    metadata::compare(version, numeric) == Some(std::cmp::Ordering::Equal)
}

fn legacy_unity_runtime(exe: &Path, data: &Path) -> Option<String> {
    let assets = data.join("globalgamemanagers");
    if !ordinary_file(&assets)
        || !ordinary_file(&data.join("app.info"))
        || !starts_with(&data.join("Managed/UnityEngine.dll"), b"MZ")
        || !starts_with(&data.join("Mono/mono.dll"), b"MZ")
        || !win64_pe(exe)
    {
        return None;
    }
    let mut file = fs::File::open(assets).ok()?;
    let mut header = [0u8; 52];
    file.read_exact(&mut header).ok()?;
    let field = |offset| u32::from_be_bytes(header[offset..offset + 4].try_into().unwrap());
    let metadata_size = field(0);
    let data_offset = field(12);
    if field(8) != 17
        || u64::from(field(4)) != file.metadata().ok()?.len()
        || data_offset > field(4)
        || metadata_size == 0
        || data_offset
            .checked_sub(20)
            .is_none_or(|end| metadata_size > end)
    {
        return None;
    }
    let end = header[20..].iter().position(|&byte| byte == 0)?;
    let version = std::str::from_utf8(&header[20..20 + end]).ok()?;
    let numeric = version.split(['f', 'p', 'a', 'b']).next()?;
    let fields: Vec<_> = numeric.split('.').collect();
    (fields.len() == 3
        && fields[0] == "5"
        && fields.iter().all(|field| field.parse::<u16>().is_ok()))
    .then(|| version.to_owned())
}

fn windows_package(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {
    let unity = ordinary_file(&path.join("UnityPlayer.dll"));
    let project_file = path.join("project.godot");
    let adjacent_pack = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|stem| ordinary_file(&path.join(format!("{stem}.pck"))));
    let project = ordinary_file(&project_file);
    let project_text = small_text(&project_file).unwrap_or_default();
    let loose_project =
        godot_project(&project_text).0.is_some() && godot_loose_scene(path, &project_text);
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if unity || project || adjacent_pack => return Err(error.into()),
        Err(_) => return Ok(None),
    };
    let mut pairs = Vec::new();
    for (index, entry) in entries.take(513).enumerate() {
        if index == 512 {
            return Ok(None);
        }
        let exe = entry?.path();
        if !exe
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("exe"))
        {
            continue;
        }
        let Some(stem) = exe
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| crate::lifecycle::safe_component(s))
        else {
            continue;
        };
        let data = path.join(format!("{stem}_Data"));
        if unity
            && (ordinary_file(&data.join("globalgamemanagers"))
                || ordinary_file(&data.join("data.unity3d")))
            && starts_with(&exe, b"MZ")
        {
            pairs.push(("Unity", exe, Some(data), None));
        } else if godot_pack(&exe.with_extension("pck")) && starts_with(&exe, b"MZ") {
            pairs.push(("Godot", exe, None, None));
        } else if let Some(runtime) = loose_project
            .then(|| version_audit::godot_launcher_version(&exe))
            .flatten()
        {
            pairs.push((
                "Godot",
                exe,
                None,
                Some((runtime, "Godot launcher resource")),
            ));
        } else if !unity {
            if let Some(runtime) = legacy_unity_runtime(&exe, &data) {
                pairs.push(("Unity", exe, Some(data), Some((runtime, "Unity serialized assets"))));
            }
        }
    }
    let [(engine, exe, data, runtime_hint)] = pairs.as_slice() else {
        return Ok(None);
    };
    let stem = exe.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
    let roaming = external.and_then(Path::parent);
    let mut project_version = None;
    let runtime = runtime_hint
        .as_ref()
        .map(|(runtime, _)| runtime.clone())
        .or_else(|| {
            if data.is_some() {
                version_audit::product_version(&path.join("UnityPlayer.dll"), None, None)
            } else {
                godot_engine_version(&exe.with_extension("pck"))
            }
        });
    let (title, source, candidate): (String, &str, Option<PathBuf>) = if let Some(data) = data {
        let info = small_text(&data.join("app.info"));
        let pair = info.as_deref().and_then(|text| {
            let mut lines = text.trim_start_matches('\u{feff}').lines().map(str::trim);
            let company = lines.next()?;
            let name = lines
                .next()
                .filter(|v| !v.is_empty() && !v.chars().any(char::is_control))?;
            Some((company, name))
        });
        if let Some((company, name)) = pair {
            // A product name is display text. Only use it as a path component when both names are safe.
            let base = roaming
                .filter(|_| {
                    crate::lifecycle::safe_component(company)
                        && crate::lifecycle::safe_component(name)
                })
                .filter(|r| {
                    r.file_name()
                        .is_some_and(|n| n.eq_ignore_ascii_case("Roaming"))
                })
                .and_then(Path::parent);
            (
                name.into(),
                "Unity app.info",
                base.map(|p| p.join("LocalLow").join(company).join(name)),
            )
        } else {
            (stem.into(), "launcher stem", None)
        }
    } else {
        let (name, default, declared) = godot_project(&project_text);
        if name.is_some()
            && !path.join("override.cfg").exists()
            && !path.join("project.binary").exists()
        {
            project_version = declared.map(str::to_owned);
        }
        let candidate = name
            .filter(|_| default)
            .zip(roaming)
            .map(|(name, base)| base.join("Godot/app_userdata").join(name));
        (
            name.unwrap_or(stem).into(),
            if name.is_some() {
                "Godot project.godot"
            } else {
                "launcher stem"
            },
            candidate,
        )
    };
    // ProductVersion may repeat the renderer/template version. Require an
    // independently named game and a distinct, observed engine version.
    let product = runtime
        .as_deref()
        .filter(|_| runtime_hint.is_none() && source != "launcher stem")
        .and_then(|engine| {
            version_audit::product_version(exe, Some(&title), None)
                .filter(|value| !engine_matches(value, engine))
        });
    let mut version_evidence = Vec::new();
    let project_source = "Godot project.godot application version";
    let product_source = "launcher product version";
    for (version, source, confidence) in [
        (&project_version, project_source, "probable"),
        (&product, product_source, "probable"),
        (
            &runtime,
            if let Some((_, source)) = runtime_hint {
                *source
            } else if data.is_some() {
                "UnityPlayer resource"
            } else {
                "Godot pack header"
            },
            "engine",
        ),
    ] {
        if let Some(version) = version {
            version_evidence
                .push(json!({"version":version,"source":source,"confidence":confidence}));
        }
    }
    let conflict = project_version
        .as_ref()
        .zip(product.as_ref())
        .is_some_and(|(a, b)| metadata::compare(a, b) != Some(std::cmp::Ordering::Equal));
    let (version, version_source, version_confidence) = if conflict {
        (None, "conflicting installed metadata", "unresolved")
    } else if project_version.is_some() {
        (project_version, project_source, "probable")
    } else if product.is_some() {
        (product, product_source, "probable")
    } else {
        (None, "unresolved", "unresolved")
    };
    let mut file_identity = crate::file_identity::from_title(&title, source);
    if let Some(info) = data.as_ref().and_then(|data| small_text(&data.join("app.info"))) {
        file_identity.creator = info.trim_start_matches('\u{feff}').lines().next().map(str::trim)
            .filter(|name| crate::file_identity::meaningful(name)).map(str::to_owned);
    }
    let exe = exe.canonicalize()?;
    Ok(Some(Detection {
        engine,
        catalog_title_hint: None,
        file_identity,
        title,
        launcher: Some(exe.clone()),
        launchers: vec![exe],
        expected_save: None,
        primary_save: None,
        play_candidate: candidate.clone(),
        fingerprint: None,
        namespace: None,
        namespace_source: None,
        version,
        version_evidence,
        version_source,
        version_confidence,
        suggestions: vec![],
        saves: vec![],
        evidence: vec![],
        title_source: source,
        coverage: if candidate.is_some() {
            "Known static locations; game-specific save files remain unverified"
        } else {
            "Save location unknown or custom; choose a save folder manually"
        },
    }))
}
