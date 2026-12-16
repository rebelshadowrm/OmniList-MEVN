use crate::{
    metadata,
    renpy::{self, ordinary, Detection},
    version_audit,
};
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) fn detect(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {
    if let Some(game) = renpy::detect(path, external)? {
        return Ok(Some(game));
    }
    if let Some(game) = electron(path)? {
        return Ok(Some(game));
    }
    if cfg!(windows) {
        return windows_package(path, external);
    }
    Ok(None)
}

fn electron(path: &Path) -> Result<Option<Detection>> {
    let package = path.join("resources/app/package.json");
    if ![
        path.join("chrome_100_percent.pak"),
        path.join("icudtl.dat"),
        package.clone(),
    ]
    .iter()
    .all(|p| p.is_file() && ordinary(p).is_ok())
    {
        return Ok(None);
    }
    const LIMIT: u64 = 128 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(&package)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Ok(None);
    }
    let Ok(info) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(None);
    };
    let field = |key| {
        info[key]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
    };
    let Some(title) = field("productName").or_else(|| field("name")) else {
        return Ok(None);
    };
    let mut launchers = Vec::new();
    for name in [field("productName"), field("name")]
        .into_iter()
        .flatten()
        .filter(|n| renpy::leaf(n))
    {
        let binary = path.join(if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.into()
        });
        if !binary.is_file() || ordinary(&binary).is_err() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if binary.metadata()?.permissions().mode() & 0o111 == 0 {
                continue;
            }
        }
        let binary = binary.canonicalize()?;
        if !launchers.contains(&binary) {
            launchers.push(binary);
        }
    }
    if launchers.is_empty() {
        return Ok(None);
    }
    let source = "Electron package.json";
    let version = field("version").map(str::to_owned);
    Ok(Some(Detection {
        engine: "Electron",
        title: title.into(),
        launcher: (launchers.len() == 1).then(|| launchers[0].clone()),
        launchers,
        version_evidence: version.iter().map(|v| json!({"version":v,"source":source,"confidence":"verified"})).collect(),
        version_source: if version.is_some() { source } else { "unresolved" },
        version_confidence: if version.is_some() { "verified" } else { "unresolved" },
        version,
        expected_save: None,
        play_candidate: None,
        fingerprint: None,
        namespace: None,
        suggestions: vec![],
        saves: vec![],
        evidence: vec![],
        coverage: "Electron save locations are unresolved. Select a save folder manually. Ren’Py save compatibility is unknown.",
        title_source: source,
    }))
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

fn windows_package(path: &Path, external: Option<&Path>) -> Result<Option<Detection>> {
    let unity = ordinary_file(&path.join("UnityPlayer.dll"));
    let project_file = path.join("project.godot");
    let adjacent_pack = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|stem| ordinary_file(&path.join(format!("{stem}.pck"))));
    let project = ordinary_file(&project_file);
    if !unity && !project && !adjacent_pack {
        return Ok(None);
    }
    let mut pairs = Vec::new();
    for (index, entry) in fs::read_dir(path)?.take(513).enumerate() {
        if index == 512 {
            return Ok(None);
        }
        let exe = entry?.path();
        if !exe
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("exe"))
            || !starts_with(&exe, b"MZ")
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
        {
            pairs.push(("Unity", exe, Some(data)));
        } else if (project || adjacent_pack) && godot_pack(&exe.with_extension("pck")) {
            pairs.push(("Godot", exe, None));
        }
    }
    let [(engine, exe, data)] = pairs.as_slice() else {
        return Ok(None);
    };
    let stem = exe.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
    let roaming = external.and_then(Path::parent);
    let mut project_version = None;
    let runtime = if data.is_some() {
        version_audit::product_version(&path.join("UnityPlayer.dll"), None, None)
    } else {
        godot_engine_version(&exe.with_extension("pck"))
    };
    let (title, source, candidate): (String, &str, Option<PathBuf>) = if let Some(data) = data {
        let info = small_text(&data.join("app.info"));
        let pair = info.as_deref().and_then(|text| {
            let mut lines = text.trim_start_matches('\u{feff}').lines().map(str::trim);
            let company = lines
                .next()
                .filter(|v| crate::lifecycle::safe_component(v))?;
            let name = lines
                .next()
                .filter(|v| crate::lifecycle::safe_component(v))?;
            Some((company, name))
        });
        if let Some((company, name)) = pair {
            let base = roaming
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
        let text = small_text(&project_file).unwrap_or_default();
        let (name, default, declared) = godot_project(&text);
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
        .filter(|_| source != "launcher stem")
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
            if data.is_some() {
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
    let exe = exe.canonicalize()?;
    Ok(Some(Detection {
        engine,
        title,
        launcher: Some(exe.clone()),
        launchers: vec![exe],
        expected_save: None,
        play_candidate: candidate.clone(),
        fingerprint: None,
        namespace: None,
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
