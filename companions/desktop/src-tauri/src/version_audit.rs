use super::*;
use regex::Regex;
use std::{collections::BTreeSet, io::Read, sync::OnceLock};

#[derive(Default)]
pub struct StaticMetadata {
    pub version: Option<String>,
    pub title: Option<String>,
    pub about: Option<String>,
    pub conflict: bool,
    pub dynamic: bool,
    pub save_directories: BTreeSet<Option<String>>,
    pub custom_save: bool,
    pub(super) identity_names: BTreeSet<String>,
    pub(super) window_titles: BTreeSet<String>,
    pub(super) build_names: BTreeSet<String>,
    pub(super) creators: BTreeSet<String>,
}

impl StaticMetadata {
    pub(super) fn observe_save_config(&mut self, line: &str) {
        let Some((lhs, rhs)) = line.split_once('=') else {
            return;
        };
        match lhs.trim() {
            "define config.save_directory" if !line.starts_with(char::is_whitespace) => {
                if rhs
                    .split('#')
                    .next()
                    .is_some_and(|value| value.trim() == "None")
                {
                    self.save_directories.insert(None);
                } else if let Some(value) = declared_literal(line, "define config.save_directory")
                    .filter(|value| rhs.trim_start().starts_with(['\'', '"']) && renpy::leaf(value))
                {
                    self.save_directories.insert(Some(value.to_owned()));
                } else {
                    self.custom_save = true;
                }
            }
            "config.save_directory"
            | "define config.save_directory"
            | "config.savedir"
            | "define config.savedir"
            | "$ config.save_directory"
            | "$ config.savedir" => {
                self.custom_save = true;
            }
            _ => {}
        }
    }
}

pub(super) fn bounded_text(path: &Path, limit: usize) -> Option<String> {
    if !path.is_file() || ordinary(path).is_err() {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= limit)
        .then(|| String::from_utf8(bytes).ok())
        .flatten()
}

pub(super) fn release_label(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()
        && value.len() <= 120
        && !value.contains(['/', '\\'])
        && !value.chars().any(char::is_control)
        && value.bytes().any(|c| c.is_ascii_digit()))
    .then_some(value)
}

pub(super) fn packaged(game: &Path) -> Option<(String, String)> {
    let manifest = bounded_text(&game.join("cache/build_info.json"), 64 * 1024)?;
    build_manifest(&manifest)
}

pub(super) fn build_manifest(manifest: &str) -> Option<(String, String)> {
    let data: Value = serde_json::from_str(manifest.trim_start_matches('\u{feff}')).ok()?;
    // These fields are emitted together by Ren'Py's distribution builder.
    // A patcher's own version, engine identifier or custom build.info value is separate.
    if !data["info"].is_object()
        || !data["time"]
            .as_f64()
            .is_some_and(|t| t.is_finite() && t > 0.0)
    {
        return None;
    }
    let name = data["name"].as_str()?.trim();
    if name.is_empty() || name.len() > 240 || name.chars().any(char::is_control) {
        return None;
    }
    let version = release_label(data["version"].as_str()?)?;
    Some((name.to_owned(), version.to_owned()))
}

pub(super) fn packaged_receipt(root: &Path) -> Value {
    let game = root.join("game");
    let path = game.join("cache/build_info.json");
    match packaged(&game) {
        Some((name, version)) => {
            let loose = loose(&game);
            let script = if loose.title.is_some_and(|known| {
                metadata::identity_key(&known) != metadata::identity_key(&name)
            }) {
                "different_title"
            } else if loose.conflict {
                "conflicting_declarations"
            } else if let Some(local) = loose.version {
                if metadata::compare(&version, &local) == Some(std::cmp::Ordering::Equal) {
                    "agrees"
                } else {
                    "disagrees"
                }
            } else {
                "no_literal_version"
            };
            json!({"state":"declaration","version":version,"looseScript":script})
        }
        None if ordinary(&path).is_ok() => json!({"state":"unsupported_manifest"}),
        None => json!({"state":"missing_or_unreadable"}),
    }
}

pub(super) fn declared(source: &str, key: &str) -> Option<String> {
    declared_literal(source, key).map(|value| value.trim().to_owned())
}

fn declared_literal<'a>(source: &'a str, key: &str) -> Option<&'a str> {
    if source.starts_with(char::is_whitespace) {
        return None;
    }
    let (lhs, rhs) = source.split_once('=')?;
    if lhs.trim() != key {
        return None;
    }
    let rhs = rhs.trim();
    let wrapped = rhs.strip_prefix("_(").or_else(|| {
        if key == "define config.name" {
            rhs.strip_prefix('(')
        } else {
            None
        }
    });
    let (wrapped, rhs) = wrapped.map_or((false, rhs), |value| (true, value.trim_start()));
    let quote = rhs.chars().next()?;
    if !matches!(quote, '\'' | '"') {
        return None;
    }
    let (value, tail) = rhs[1..].split_once(quote)?;
    let tail = tail.trim_start();
    let tail = if wrapped {
        tail.strip_prefix(')')?.trim_start()
    } else {
        tail
    };
    (!value.trim().is_empty()
        && value.len() <= 240
        && !value.contains('\\')
        && (tail.is_empty() || tail.starts_with('#')))
    .then_some(value)
}

pub(super) fn inside_text(line: &str, delimiter: &mut Option<&'static str>) -> bool {
    if let Some(quote) = *delimiter {
        if line.contains(quote) {
            *delimiter = None;
        }
        return true;
    }
    if line.trim_start().starts_with('#') {
        return true;
    }
    let opener = ["\"\"\"", "'''"]
        .into_iter()
        .filter_map(|s| line.find(s).map(|n| (n, s)))
        .min();
    if let Some((at, quote)) = opener {
        if !line[at + 3..].contains(quote) {
            *delimiter = Some(quote);
        }
        return true;
    }
    false
}

pub fn loose(game: &Path) -> StaticMetadata {
    let mut metadata = StaticMetadata::default();
    let mut versions = BTreeSet::new();
    let mut names = BTreeSet::new();
    let mut about = BTreeSet::new();
    let mut budget = 2 * 1024 * 1024;
    let prioritized = ["options.rpy", "about.rpy", "gui.rpy"];
    let walk = WalkDir::new(game)
        .max_depth(2)
        .min_depth(1)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| !matches!(e.file_name().to_str(), Some("tl" | "saves" | "cache")))
        .take(400)
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_type().is_file()
                && e.path()
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("rpy"))
                && !(e.depth() == 1 && prioritized.iter().any(|v| e.file_name() == *v))
        })
        .map(|e| e.into_path());
    for path in prioritized
        .into_iter()
        .map(|p| game.join(p))
        .chain(walk)
        .take(64)
    {
        if budget == 0 || ordinary(&path).is_err() || !path.is_file() {
            continue;
        }
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        let mut bytes = vec![];
        if file
            .take(budget.min(128 * 1024) as u64)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        budget -= bytes.len();
        let text = String::from_utf8_lossy(&bytes);
        if prioritized.iter().any(|name| path.file_name().is_some_and(|value| value == *name)) {
            metadata.creators.extend(file_identity::credits(&text.replace("\r\n", "\n")));
        }
        let may_be_truncated = bytes.len() == 128 * 1024 || budget == 0;
        let mut delimiter = None;
        for line in text.trim_start_matches('\u{feff}').split_inclusive('\n') {
            // The final partial line might be cut off by the safety limit.
            if !line.ends_with('\n') && may_be_truncated {
                continue;
            }
            let line = line.trim_end();
            if inside_text(line, &mut delimiter) {
                continue;
            }
            metadata.observe_save_config(line);
            if line.starts_with(char::is_whitespace) {
                metadata.dynamic |=
                    line.trim_start().starts_with("config.version ") && line.contains('=');
                continue;
            }
            if let Some(value) = declared(line, "define config.version") {
                versions.insert(value);
            } else if line.starts_with("define config.version ") && line.contains('=') {
                metadata.dynamic = true;
            }
            if let Some(value) = declared(line, "define config.name") {
                names.insert(value);
            }
            if let Some(value) = declared(line, "define config.window_title") {
                metadata.window_titles.insert(value);
            }
            if let Some(value) = declared(line, "define build.name") {
                metadata.build_names.insert(value);
            }
            if let Some(value) = declared(line, "define gui.about") {
                if let Some(value) = about_label(&value) {
                    about.insert(value);
                }
            }
        }
    }
    metadata.conflict = versions.len() > 1 || (versions.len() == 1 && metadata.dynamic);
    metadata.version = (versions.len() == 1 && !metadata.conflict)
        .then(|| versions.pop_first())
        .flatten();
    metadata.title = (names.len() == 1).then(|| names.first().unwrap().clone());
    metadata.identity_names = names;
    metadata.about = (about.len() == 1).then(|| about.pop_first()).flatten();
    metadata
}

fn about_label(value: &str) -> Option<String> {
    static FORMAT: OnceLock<Regex> = OnceLock::new();
    FORMAT
        .get_or_init(|| {
            Regex::new(r"(?i)^version\s*:\s*(v?[0-9]+(?:\.[0-9]+)+(?:[a-z]|[- ][a-z]+)?)$").unwrap()
        })
        .captures(value)
        .map(|v| v[1].to_owned())
}

#[cfg(not(windows))]
pub fn launcher_version(_launcher: &Path, _title: &str) -> Option<String> {
    None
}

#[cfg(windows)]
pub fn launcher_version(launcher: &Path, title: &str) -> Option<String> {
    let stem = launcher.file_stem()?.to_str()?;
    product_version(launcher, Some(title), Some(stem))
}

#[cfg(not(windows))]
pub(super) fn product_version(_: &Path, _: Option<&str>, _: Option<&str>) -> Option<String> {
    None
}

#[cfg(windows)]
pub(super) fn product_version(
    launcher: &Path,
    title: Option<&str>,
    stem: Option<&str>,
) -> Option<String> {
    resource_version(launcher, title, stem, None)
}

#[cfg(not(windows))]
pub(super) fn godot_launcher_version(_: &Path) -> Option<String> {
    None
}

#[cfg(windows)]
pub(super) fn godot_launcher_version(launcher: &Path) -> Option<String> {
    resource_version(launcher, None, None, Some("godotengine"))
}

#[cfg(windows)]
fn resource_version(
    launcher: &Path,
    title: Option<&str>,
    stem: Option<&str>,
    engine: Option<&str>,
) -> Option<String> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    ordinary(launcher).ok()?;
    let filename = dunce::simplified(launcher)
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    // The version APIs read resources from disk. They do not start the executable.
    let mut ignored = 0;
    let length = unsafe { GetFileVersionInfoSizeW(filename.as_ptr(), &mut ignored) };
    if !(1..=65536).contains(&length) {
        return None;
    }
    let mut data = vec![0u8; length as usize];
    if unsafe { GetFileVersionInfoW(filename.as_ptr(), 0, length, data.as_mut_ptr().cast()) } == 0 {
        return None;
    }
    let query = |field: &str, unit: usize| -> Option<&[u8]> {
        let field = field.encode_utf16().chain([0]).collect::<Vec<_>>();
        let mut value = ptr::null_mut();
        let mut count = 0;
        // VerQueryValueW returns a borrowed pointer into data. Validate its full range.
        if unsafe { VerQueryValueW(data.as_ptr().cast(), field.as_ptr(), &mut value, &mut count) }
            == 0
        {
            return None;
        }
        let start = (value as usize).checked_sub(data.as_ptr() as usize)?;
        let end = start.checked_add((count as usize).checked_mul(unit)?)?;
        data.get(start..end)
    };
    let mut languages = query(r"\VarFileInfo\Translation", 1)
        .into_iter()
        .flat_map(|v| v.chunks_exact(4))
        .take(8)
        .map(|x| {
            (
                u16::from_le_bytes([x[0], x[1]]),
                u16::from_le_bytes([x[2], x[3]]),
            )
        })
        .collect::<Vec<_>>();
    languages.push((0x0409, 0x04b0));
    let local = title.map(metadata::identity_key);
    let stem = stem.map(metadata::identity_key);
    let mut versions = BTreeSet::new();
    for (language, page) in languages {
        let field = |name: &str| -> Option<String> {
            let value = query(
                &format!(r"\StringFileInfo\{language:04x}{page:04x}\{name}"),
                2,
            )?;
            let chars = value
                .chunks_exact(2)
                .map(|p| u16::from_le_bytes([p[0], p[1]]))
                .take_while(|&v| v != 0)
                .take(256)
                .collect::<Vec<_>>();
            String::from_utf16(&chars).ok()
        };
        if let Some(engine) = engine {
            if ["ProductName", "FileDescription"]
                .iter()
                .any(|name| field(name).is_none_or(|s| metadata::identity_key(&s) != engine))
            {
                continue;
            }
        } else if title.is_some() {
            let Some(name) = field("ProductName").map(|s| metadata::identity_key(&s)) else {
                continue;
            };
            if name.len() < 3
                || ["renpy", "godotengine", "unityengine"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
                || Some(&name) != local.as_ref() && Some(&name) != stem.as_ref()
                || field("FileDescription").is_some_and(|s| {
                    s.split(|c: char| !c.is_alphanumeric()).any(|word| {
                        ["patcher", "installer", "updater", "crashhandler"]
                            .iter()
                            .any(|v| word.eq_ignore_ascii_case(v))
                    })
                })
            {
                continue;
            }
        }
        let raw = field("ProductVersion").or_else(|| {
            if title.is_none() {
                field("FileVersion")
            } else {
                None
            }
        });
        if let Some(version) = raw.and_then(|s| {
            if title.is_none() {
                release_label(&s).map(str::to_owned)
            } else {
                about_label(&format!("Version: {}", s.trim()))
            }
        }) {
            let default = ["0.0", "1.0"]
                .iter()
                .any(|d| metadata::compare(&version, d) == Some(std::cmp::Ordering::Equal));
            if !default || title.is_none() {
                versions.insert(version);
            }
        }
    }
    (versions.len() == 1)
        .then(|| versions.pop_first())
        .flatten()
}

fn archive_header(path: &Path) -> &'static str {
    if ordinary(path).is_err() {
        return "unreadable";
    }
    let Ok(file) = fs::File::open(path) else {
        return "unreadable";
    };
    let Ok(meta) = file.metadata() else {
        return "unreadable";
    };
    if !meta.is_file() {
        return "unreadable";
    }
    let mut bytes = vec![];
    if file.take(80).read_to_end(&mut bytes).is_err() {
        return "unreadable";
    }
    let header = bytes.split(|b| *b == b'\n').next().unwrap_or(&[]);
    let Ok(text) = std::str::from_utf8(header) else {
        return "unknown_header";
    };
    let mut fields = text.split_ascii_whitespace();
    match (
        fields.next(),
        fields.next().and_then(|v| u64::from_str_radix(v, 16).ok()),
    ) {
        (Some("RPA-2.0" | "RPA-3.0"), Some(offset))
            if offset >= header.len() as u64 && offset < meta.len() =>
        {
            "index_opaque"
        }
        _ => "unknown_header",
    }
}

pub fn evidence(path: &Path) -> Result<Value> {
    let game = path.join("game");
    let info = loose(&game);
    let mut archives = std::collections::BTreeMap::new();
    let mut compiled = 0;
    for entry in fs::read_dir(&game)?
        .take(200)
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
    {
        match entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "rpa" if archives.values().sum::<usize>() < 24 => {
                *archives.entry(archive_header(&entry.path())).or_insert(0) += 1
            }
            "rpyc" => compiled += 1,
            _ => {}
        }
    }
    Ok(
        json!({"looseOptions":ordinary(&game.join("options.rpy")).is_ok(),
        "compiledOptions":ordinary(&game.join("options.rpyc")).is_ok(),"compiledFiles":compiled,"archiveHeaders":archives,
        "dynamicDeclaration":info.dynamic,"conflictingDeclarations":info.conflict,
        "looseVersion":info.version.is_some(),"aboutLabel":info.about.is_some(),
        "packagedBuildDeclaration":packaged(&game).is_some()}),
    )
}
