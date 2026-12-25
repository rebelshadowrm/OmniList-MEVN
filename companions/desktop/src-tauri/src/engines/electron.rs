//! Electron is a runtime, not a game identity. Read only bounded package
//! metadata. Never evaluate scripts, unpack assets or use a manifest as a path.
use super::*;
use crate::lifecycle::safe_component;
use serde::{de::IgnoredAny, Deserialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const MAX_MANIFEST: usize = 128 * 1024;
const MAX_HEADER: usize = 4 * 1024 * 1024;
const MAX_HTML: usize = 8192;
mod installed;

fn file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0) && ordinary(path).is_ok()
}

fn directory(path: &Path) -> bool {
    ordinary(path).is_ok() && path.is_dir()
}

fn absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

pub(super) fn loose_manifest(root: &Path) -> Option<PathBuf> {
    let resources = root.join("resources");
    let app = resources.join("app");
    let package = app.join("package.json");
    (directory(&resources)
        && absent(&resources.join("app.asar"))
        && directory(&app)
        && file(&package))
    .then_some(package)
}

fn bounded(path: &Path, limit: usize) -> Option<Vec<u8>> {
    if !file(path) {
        return None;
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    (data.len() <= limit).then_some(data)
}

fn not_a_game(name: &str) -> bool {
    let key = metadata::identity_key(name);
    [
        "update",
        "installer",
        "launcher",
        "patcher",
        "uninstall",
        "setup",
        "crashhandler",
        "bootstrap",
        "squirrel",
        "helper",
    ]
    .iter()
    .any(|word| key.contains(word))
        || matches!(
            key.as_str(),
            "electron" | "unins000" | "gameeditor" | "gamemanager" | "gamelibrary"
        )
}

fn valid_name(value: &str) -> bool {
    value == value.trim()
        && value.len() <= 200
        && safe_component(value)
        && value.chars().any(char::is_alphanumeric)
        && !not_a_game(value)
}

#[derive(Deserialize)]
struct Manifest {
    name: Option<String>,
    #[serde(rename = "productName")]
    product: Option<String>,
    version: Option<String>,
    main: Option<String>,
    author: Option<Value>,
    dependencies: Option<Dependencies>,
    #[serde(rename = "buildKey")]
    build_key: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct Dependencies {
    #[serde(rename = "steamworks.js")]
    steamworks: Option<String>,
}

impl Manifest {
    fn parse(raw: &[u8]) -> Option<Self> {
        let m: Self =
            serde_json::from_slice(raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(raw)).ok()?;
        if m.name.iter().chain(&m.product).any(|s| !valid_name(s))
            || !crate::file_identity::meaningful(m.product.as_ref().or(m.name.as_ref())?)
            || m.version.as_ref().is_some_and(|s| {
                s.trim().is_empty() || s.len() > 200 || s.chars().any(char::is_control)
            })
        {
            return None;
        }
        if let Some(main) = m.main.as_deref() {
            let relative = main.strip_prefix("./").unwrap_or(main);
            if relative.len() > 250 || relative.split('/').any(|part| !valid_name(part)) {
                return None;
            }
        }
        Some(m)
    }

    fn game(&self, launchers: Vec<PathBuf>) -> Option<Detection> {
        let title = self.product.as_deref().or(self.name.as_deref())?;
        let source = "Electron package.json";
        let mut file_identity = crate::file_identity::from_title(title, source);
        file_identity.creator = self
            .author
            .as_ref()
            .and_then(|a| a.as_str().or_else(|| a["name"].as_str()))
            .filter(|s| crate::file_identity::meaningful(s) && !s.contains(['@', '<', '>']))
            .map(str::to_owned);
        let version = self.version.clone();
        Some(Detection {
            engine: "Electron",
            title: title.into(),
            title_source: source,
            catalog_title_hint: None,
            file_identity,
            launcher: (launchers.len() == 1).then(|| launchers[0].clone()),
            launchers,
            version_evidence: version.iter()
                .map(|v| json!({"version":v,"source":source,"confidence":"verified"})).collect(),
            version_source: if version.is_some() { source } else { "unresolved" },
            version_confidence: if version.is_some() { "verified" } else { "unresolved" },
            version,
            namespace: None,
            namespace_source: None,
            expected_save: None,
            primary_save: None,
            play_candidate: None,
            fingerprint: None,
            suggestions: vec![],
            saves: vec![],
            evidence: vec![],
            coverage: "Electron save locations are unresolved. Select a save folder manually. Ren’Py save compatibility is unknown.",
        })
    }
}

fn html_title(bytes: &[u8]) -> Option<&str> {
    static TITLE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)<title>\s*([^<>]{1,200}?)\s*</title>").unwrap()
    });
    let mut titles = TITLE.captures_iter(std::str::from_utf8(bytes).ok()?);
    let title = titles.next()?.get(1)?.as_str();
    (titles.next().is_none() && valid_name(title) && crate::file_identity::meaningful(title))
        .then_some(title)
}

fn x64_game(root: &Path) -> Option<PathBuf> {
    // Ambiguous launchers are unsafe. Never choose the first executable
    // from a directory that also contains an installer, updater or helper.
    let mut result = None;
    for (index, entry) in fs::read_dir(root).ok()?.take(257).enumerate() {
        if index == 256 {
            return None;
        }
        let path = entry.ok()?.path();
        if path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        {
            if result.is_some()
                || !valid_name(path.file_stem()?.to_str()?)
                || !file(&path)
                || !win64_pe(&path)
            {
                return None;
            }
            result = Some(path.canonicalize().ok()?);
        }
    }
    result
}

fn special_runtime(root: &Path) -> bool {
    cfg!(windows)
        && file(&root.join("resources.pak"))
        && file(&root.join("v8_context_snapshot.bin"))
}

// A title such as "Moon over Harbor II" can agree with both "MoH II"
// and "moh2electron". Initials alone never assign a catalog identity.
fn acronym_title(root: &Path, launcher: &Path, package: &Manifest, title: &str) -> Option<String> {
    let (long, version) = metadata::package(root.file_name()?.to_str()?)?;
    if !valid_name(&long) || package.version.as_ref() != Some(&version) {
        return None;
    }
    let key = metadata::identity_key(title);
    if package
        .product
        .as_deref()
        .is_some_and(|s| metadata::identity_key(s) != key)
        || metadata::identity_key(package.name.as_deref()?).strip_suffix("electron")? != key
    {
        return None;
    }
    let (words, numeral) = long.rsplit_once(' ')?;
    let number = match numeral {
        "II" => 2,
        "III" => 3,
        "IV" => 4,
        "V" => 5,
        "VI" => 6,
        "VII" => 7,
        "VIII" => 8,
        "IX" => 9,
        "X" => 10,
        _ => return None,
    };
    let initials = words
        .split_whitespace()
        .filter_map(|w| w.chars().next())
        .collect::<String>();
    if !(3..=12).contains(&initials.len()) || !initials.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let stem = launcher.file_stem()?.to_str()?;
    (key == format!("{}{number}", initials.to_ascii_lowercase())
        && stem.eq_ignore_ascii_case(&format!("{initials} {numeral}")))
    .then_some(long)
}

fn game_chunks(app: &Path) -> bool {
    static CHUNK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^content_(companions|dungeons|enemies|inventory|quests|combat|levels|characters|skills|encounters)\.[0-9a-f]{8,64}\.js$").unwrap()
    });
    let Ok(entries) = fs::read_dir(app) else {
        return false;
    };
    let mut first = None;
    for item in entries.take(256) {
        let Ok(entry) = item else { return false };
        let path = entry.path();
        let Some(stem) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(m) = CHUNK.captures(stem) else {
            continue;
        };
        if !file(&path) {
            return false;
        }
        if first
            .as_deref()
            .is_some_and(|kind: &str| !m[1].eq_ignore_ascii_case(kind))
        {
            return true;
        }
        first = Some(m.get(1).unwrap().as_str().to_owned());
    }
    false
}

// ASAR consists of two Chromium pickles, then the payload. Offsets in
// the index are relative to the payload, never to the start of the file.
// Only selected root entries are decoded. No archive path is followed.
#[derive(Deserialize)]
struct Archive {
    files: Contents,
}
#[derive(Deserialize)]
struct Contents {
    #[serde(rename = "package.json")]
    manifest: Blob,
    #[serde(rename = "index.html")]
    html: Blob,
    #[serde(rename = "electron-main.js")]
    electron_main: Option<Blob>,
    #[serde(rename = "main.js")]
    main: Option<Blob>,
    #[serde(rename = "index.js")]
    index: Option<Blob>,
    game: Directory,
    assets: Directory,
    #[serde(alias = "maps", alias = "levels", alias = "scenes")]
    map: Directory,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Directory {
    files: BTreeMap<String, Blob>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Blob {
    offset: Option<String>,
    size: Option<u64>,
    files: Option<BTreeMap<String, IgnoredAny>>,
    #[serde(rename = "integrity")]
    _integrity: Option<IgnoredAny>,
    #[serde(rename = "executable")]
    _executable: Option<bool>,
}

impl Blob {
    fn region(&self, base: u64, total: u64) -> Option<std::ops::Range<u64>> {
        let offset = self.offset.as_deref()?;
        let size = self.size?;
        if self.files.is_some()
            || offset.len() > 20
            || !offset.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        let start = base.checked_add(offset.parse::<u64>().ok()?)?;
        let end = start.checked_add(size)?;
        (end <= total).then_some(start..end)
    }
}

fn read_at(handle: &mut fs::File, at: u64, len: usize) -> Option<Vec<u8>> {
    handle.seek(SeekFrom::Start(at)).ok()?;
    let mut bytes = vec![0; len];
    handle.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

// Keep the exact aligned bytes for the package fingerprint. Decode only the
// unpadded JSON after verifying both pickle lengths and the padding.
fn archive_header(handle: &mut fs::File) -> Option<(u64, u64, Vec<u8>, usize)> {
    let total = handle.metadata().ok()?.len();
    let prefix = read_at(handle, 0, 16)?;
    let word = |at| u32::from_le_bytes(prefix[at..at + 4].try_into().unwrap()) as usize;
    let n = word(12);
    if !(2..=MAX_HEADER).contains(&n)
        || word(0) != 4
        || word(4) != 8 + n.next_multiple_of(4)
        || word(8) != 4 + n.next_multiple_of(4)
    {
        return None;
    }
    let base = 16 + n.next_multiple_of(4) as u64;
    if base >= total {
        return None;
    }
    let header = read_at(handle, 16, n.next_multiple_of(4))?;
    if header[n..].iter().any(|b| *b != 0) {
        return None;
    }
    Some((base, total, header, n))
}

fn packed(path: &Path, launcher: PathBuf) -> Option<Detection> {
    let mut handle = fs::File::open(path).ok()?;
    let (base, total, header, n) = archive_header(&mut handle)?;
    let entries = serde_json::from_slice::<Archive>(&header[..n]).ok()?.files;
    let manifest = entries.manifest.region(base, total)?;
    let html = entries.html.region(base, total)?;
    if !(1..=MAX_MANIFEST as u64).contains(&entries.manifest.size?)
        || !(1..=MAX_HTML as u64).contains(&entries.html.size?)
    {
        return None;
    }
    let bytes = read_at(&mut handle, manifest.start, entries.manifest.size? as usize)?;
    let package = Manifest::parse(&bytes)?;
    let main = package.main.as_deref()?;
    let main = match main.strip_prefix("./").unwrap_or(main) {
        "electron-main.js" => entries.electron_main?,
        "main.js" => entries.main?,
        "index.js" => entries.index?,
        _ => return None,
    }
    .region(base, total)?;
    if main.is_empty() {
        return None;
    }
    let mut regions = vec![manifest, html.clone(), main];
    for dir in [&entries.game, &entries.assets, &entries.map] {
        if !(1..=4096).contains(&dir.files.len()) {
            return None;
        }
        let mut populated = false;
        for (name, entry) in &dir.files {
            if !safe_component(name) {
                return None;
            }
            if let Some(files) = &entry.files {
                if entry.offset.is_some()
                    || entry.size.is_some()
                    || files.is_empty()
                    || !files.keys().all(|name| safe_component(name))
                {
                    return None;
                }
            } else {
                // Empty placeholders in an asset folder are legal. Their
                // offsets must still be valid and they supply no evidence.
                let region = entry.region(base, total)?;
                if region.is_empty() {
                    continue;
                }
                regions.push(region);
            }
            populated = true;
        }
        if !populated {
            return None;
        }
    }
    regions.sort_by_key(|r| r.start);
    if regions.windows(2).any(|pair| pair[0].end > pair[1].start) {
        return None;
    }
    let preview = read_at(&mut handle, html.start, entries.html.size? as usize)?;
    let product = package.product.as_deref()?;
    if !launcher
        .file_stem()?
        .to_str()?
        .eq_ignore_ascii_case(product)
        || !html_title(&preview)?.eq_ignore_ascii_case(product)
        || metadata::identity_key(package.name.as_deref()?) != metadata::identity_key(product)
    {
        return None;
    }
    // Bind revalidation to the metadata actually read, without sampling
    // archive assets or hashing a multi-gigabyte file during discovery.
    let digest = Sha256::new()
        .chain_update(b"electron-asar-v1")
        .chain_update(total.to_le_bytes())
        .chain_update(&header)
        .chain_update(&bytes)
        .chain_update(&preview)
        .finalize();
    let fingerprint = sample_files(&digest, &[&launcher])?;
    let mut game = package.game(vec![launcher])?;
    game.fingerprint = Some(fingerprint);
    package_version(&mut game, None, "Electron app.asar package.json");
    Some(game)
}

// The shell's npm version may be independent of the game. Keep its
// declaration in evidence without marking it as a verified game release.
fn package_version(game: &mut Detection, folder: Option<&str>, source: &'static str) {
    let Some(version) = game.version.as_deref() else {
        return;
    };
    game.version_source = source;
    game.version_confidence = "probable";
    game.version_evidence =
        vec![json!({"version":version,"source":source,"confidence":"probable"})];
    if let Some(raw) =
        folder.filter(|s| s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.'))
    {
        let Some((_, value)) = metadata::package(&format!("Package-{raw}")) else {
            return;
        };
        game.version_evidence
            .push(json!({"version":raw,"source":"folder name","confidence":"probable"}));
        if value != version {
            game.version = None;
            game.version_source = "conflicting installed metadata";
            game.version_confidence = "unresolved";
        }
    }
}

fn direct(root: &Path, package: &Manifest) -> Option<Detection> {
    let mut launchers = Vec::new();
    for name in package.product.iter().chain(&package.name) {
        let binary = if cfg!(windows) {
            root.join(format!("{name}.exe"))
        } else {
            root.join(name)
        };
        if !file(&binary) {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if binary.metadata().ok()?.permissions().mode() & 0o111 == 0 {
                continue;
            }
        }
        let binary = binary.canonicalize().ok()?;
        if !launchers.contains(&binary) {
            launchers.push(binary);
        }
    }
    if launchers.is_empty() {
        return None;
    }
    package.game(launchers)
}

// Some distributions use the same acronym for the package and executable.
// Keep that identity stable and supply the spelled-out HTML title as a hint.
fn corroborates_acronym(root: &Path, package: &Manifest, title: &str, steam: bool) -> bool {
    let initials = title
        .split_whitespace()
        .filter_map(|w| w.chars().next())
        .collect::<String>();
    if !(3..=12).contains(&initials.len())
        || !initials.chars().all(|c| c.is_ascii_alphabetic())
        || !package
            .name
            .as_deref()
            .is_some_and(|name| initials.eq_ignore_ascii_case(name))
        || package
            .product
            .as_ref()
            .is_some_and(|s| !initials.eq_ignore_ascii_case(s))
    {
        return false;
    }
    if steam {
        return package
            .dependencies
            .as_ref()
            .and_then(|d| d.steamworks.as_ref())
            .is_some_and(|s| !s.trim().is_empty());
    }
    if package.build_key.is_none() {
        return false;
    }
    let Some((name, version)) = root
        .file_name()
        .and_then(|f| f.to_str())
        .and_then(metadata::package)
    else {
        return false;
    };
    ["-backer", "-supporter", "-patreon"].iter().any(|suffix| {
        name.strip_suffix(suffix)
            .is_some_and(|s| s.eq_ignore_ascii_case(title))
    }) && package.version.as_ref() == Some(&version)
}

pub(super) fn detect(root: &Path) -> Option<Detection> {
    if !file(&root.join("chrome_100_percent.pak")) || !file(&root.join("icudtl.dat")) {
        return None;
    }
    let resources = root.join("resources");
    if !directory(&resources) {
        return None;
    }
    let archive = resources.join("app.asar");
    if !absent(&archive) {
        if !file(&archive) || !absent(&resources.join("app")) || !special_runtime(root) {
            return None;
        }
        let launcher = x64_game(root)?;
        if !absent(&root.join("game/app.asar")) {
            return installed::detect(root, &archive, launcher);
        }
        return packed(&archive, launcher);
    }

    let manifest = loose_manifest(root)?;
    let package = Manifest::parse(&bounded(&manifest, MAX_MANIFEST)?)?;
    if !cfg!(windows) {
        return direct(root, &package);
    }
    let app = manifest.parent()?;
    let Some(main) = package.main.as_deref() else {
        // Older loose releases can have only a name, version and product.
        // Retain that form when the versioned game folder corroborates it.
        let (title, version) = metadata::package(root.file_name()?.to_str()?)?;
        let key = metadata::identity_key(&title);
        if package.version.as_ref() != Some(&version)
            || key != metadata::identity_key(package.product.as_deref()?)
            || key != metadata::identity_key(package.name.as_deref()?)
        {
            return None;
        }
        return direct(root, &package);
    };
    let main = main.strip_prefix("./").unwrap_or(main);
    if !special_runtime(root) {
        return None;
    }
    let (entry, index, steam) = match main {
        "main.js" => (app.join("main.js"), app.join("index.html"), false),
        "dist/main/index.js" => {
            let dist = app.join("dist");
            if !directory(&dist) || !directory(&dist.join("main")) {
                return None;
            }
            (dist.join("main/index.js"), dist.join("index.html"), true)
        }
        _ => return None,
    };
    if !file(&entry) {
        return None;
    }
    let launcher = x64_game(root)?;
    let preview = bounded(&index, MAX_HTML)?;
    let title = html_title(&preview)?;
    if let Some(mut game) = direct(root, &package) {
        if game.launcher.as_ref() != Some(&launcher) {
            return None;
        }
        if corroborates_acronym(root, &package, title, steam) {
            game.file_identity.hints.push(title.to_owned());
            game.catalog_title_hint = Some(title.to_owned());
            if steam {
                package_version(
                    &mut game,
                    root.file_name()?.to_str(),
                    "Electron package.json",
                );
            }
            return Some(game);
        }
        if !steam && title.eq_ignore_ascii_case(&game.title) && game_chunks(app) {
            package_version(&mut game, None, "Electron package.json");
            return Some(game);
        }
        return None;
    }
    if steam || !game_chunks(app) {
        return None;
    }
    let long = acronym_title(root, &launcher, &package, title)?;
    let mut game = package.game(vec![launcher])?;
    game.title = long;
    game.title_source = "Versioned package folder and Electron title initials";
    game.file_identity.hints.push(title.to_owned());
    Some(game)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    pub(super) fn runtime(root: &Path, binary: &str) -> Result<()> {
        fs::create_dir_all(root.join("resources"))?;
        for marker in [
            "chrome_100_percent.pak",
            "icudtl.dat",
            "resources.pak",
            "v8_context_snapshot.bin",
        ] {
            fs::write(root.join(marker), "fixture")?;
        }
        let mut exe = vec![0u8; 1024];
        exe[..2].copy_from_slice(b"MZ");
        exe[60] = 128;
        exe[128..134].copy_from_slice(b"PE\0\0\x64\x86");
        fs::write(root.join(binary), exe)?;
        Ok(())
    }

    fn loose(root: &Path, manifest: Value, title: &str) -> Result<PathBuf> {
        let app = root.join("resources/app");
        fs::create_dir_all(&app)?;
        fs::write(app.join("package.json"), serde_json::to_vec(&manifest)?)?;
        fs::write(app.join("index.html"), format!("<title>{title}</title>"))?;
        fs::write(app.join("main.js"), "fixture")?;
        Ok(app)
    }

    #[test]
    fn game_chunks_initials_version_and_launcher_must_all_agree() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp
            .path()
            .canonicalize()?
            .join("Moon_over_Harbor_II-0.8.5-win");
        runtime(&root, "MoH II.exe")?;
        let manifest = json!({"name":"moh2electron","version":"0.8.5","main":"main.js"});
        let app = loose(&root, manifest.clone(), "MoH2")?;
        for name in ["levels", "quests"] {
            assert!(detect(&root).is_none());
            fs::write(app.join(format!("Content_{name}.12345abc.js")), "fixture")?;
        }
        let game = super::super::detect(&root, None)?.unwrap();
        assert_eq!(game.title, "Moon over Harbor II");
        assert_eq!(game.launcher, Some(root.join("MoH II.exe")));
        assert_eq!(game.version.as_deref(), Some("0.8.5"));
        assert_eq!(game.file_identity.title.as_deref(), Some("moh2electron"));
        assert_eq!(game.file_identity.hints, ["MoH2"]);
        let details = crate::Library::observed_details(&game, &root);
        assert!(details["fingerprint"].is_string() && details["installStamp"].is_string());
        assert!(game.saves.is_empty());
        loose(&root, manifest.clone(), "MoH3")?;
        assert!(detect(&root).is_none());
        let mut bad = manifest.clone();
        bad["version"] = json!("0.8.6");
        loose(&root, bad, "MoH2")?;
        assert!(detect(&root).is_none());
        loose(&root, manifest, "MoH2")?;
        fs::copy(root.join("MoH II.exe"), root.join("Updater.exe"))?;
        assert!(detect(&root).is_none());
        Ok(())
    }

    #[test]
    fn existing_acronyms_keep_launcher_and_evidence_when_wrapper_version_disagrees() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let root = base.join("Moon Over Harbor-backer-0.2.3-win");
        runtime(&root, "MoH.exe")?;
        loose(
            &root,
            json!({"name":"moh","version":"0.2.3","main":"main.js","buildKey":{}}),
            "Moon Over Harbor",
        )?;
        let game = detect(&root).unwrap();
        assert_eq!(game.title, "moh");
        assert_eq!(game.catalog_title_hint.as_deref(), Some("Moon Over Harbor"));
        assert_eq!(game.launcher, Some(root.join("MoH.exe")));
        let root = base.join("V0.23b");
        runtime(&root, "MoH.exe")?;
        let app = root.join("resources/app");
        fs::create_dir_all(app.join("dist/main"))?;
        fs::write(app.join("dist/main/index.js"), "fixture")?;
        fs::write(
            app.join("dist/index.html"),
            "<title>Moon Over Harbor</title>",
        )?;
        let mut pkg =
            json!({"name":"moh","productName":"moh","version":"1.0.0","main":"dist/main/index.js"});
        fs::write(app.join("package.json"), serde_json::to_vec(&pkg)?)?;
        assert!(detect(&root).is_none());
        pkg["dependencies"] = json!({"steamworks.js":"1.0.1"});
        fs::write(app.join("package.json"), serde_json::to_vec(&pkg)?)?;
        let game = detect(&root).unwrap();
        assert!(game.version.is_none());
        assert_eq!(game.version_confidence, "unresolved");
        assert_eq!(game.version_evidence[0]["version"], "1.0.0");
        assert_eq!(game.version_evidence[1]["version"], "V0.23b");
        assert_eq!(game.launcher, Some(root.join("MoH.exe")));
        Ok(())
    }

    fn asar(manifest: Value, change: impl FnOnce(&mut Value)) -> Vec<u8> {
        let mut payload = serde_json::to_vec(&manifest).unwrap();
        let html = b"<title>Sky Garden</title>";
        let offset = payload.len();
        payload.extend_from_slice(html);
        let mut files = json!({
            "package.json":{"offset":"0","size":offset},
            "index.html":{"offset":offset.to_string(),"size":html.len()},
            "electron-main.js":{"offset":payload.len().to_string(),"size":1},
            "game":{"files":{"story":{"offset":(payload.len()+1).to_string(),"size":1}}},
            "map":{"files":{"harbor":{"offset":(payload.len()+2).to_string(),"size":1}}},
            "assets":{"files":{"models":{"offset":(payload.len()+3).to_string(),"size":1},
                               "placeholder":{"offset":(payload.len()+3).to_string(),"size":0}}}
        });
        change(&mut files);
        payload.extend([1, 2, 3, 4]);
        archive_bytes(files, payload)
    }
    pub(super) fn archive_bytes(files: Value, payload: Vec<u8>) -> Vec<u8> {
        let header = serde_json::to_vec(&json!({"files":files})).unwrap();
        let n = header.len() as u32;
        let aligned = n.next_multiple_of(4);
        let mut result: Vec<_> = [4, aligned + 8, aligned + 4, n]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        result.extend(header);
        result.resize(16 + aligned as usize, 0);
        result.extend(payload);
        result
    }

    fn manifest() -> Value {
        json!({"name":"sky-garden","productName":"Sky Garden","version":"0.4.5","main":"./electron-main.js","author":"Moonlight"})
    }
    #[test]
    fn packed_game_binds_identity_and_app_metadata_to_fingerprint() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        runtime(&root, "Sky Garden.exe")?;
        let path = root.join("resources/app.asar");
        fs::write(&path, asar(manifest(), |_| {}))?;
        let game = super::super::detect(&root, None)?.unwrap();
        assert_eq!(game.title, "Sky Garden");
        assert_eq!(game.launcher, Some(root.join("Sky Garden.exe")));
        assert_eq!(game.file_identity.creator.as_deref(), Some("Moonlight"));
        assert_eq!(game.version_confidence, "probable");
        assert!(game.saves.is_empty());
        let stamp = package_fingerprint(&game).unwrap();
        assert_eq!(stamp.len(), 64);
        let mut pkg = manifest();
        pkg["version"] = json!("0.4.6");
        fs::write(&path, asar(pkg, |_| {}))?;
        assert_ne!(package_fingerprint(&detect(&root).unwrap()).unwrap(), stamp);
        fs::write(root.join("Sky Garden.exe"), "plain text")?;
        assert!(detect(&root).is_none());
        Ok(())
    }

    #[test]
    fn rejects_bad_pickles_offsets_links_missing_content_and_competing_layouts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        runtime(&root, "Sky Garden.exe")?;
        let path = root.join("resources/app.asar");
        for archive in [
            vec![0xff; 16],
            asar(manifest(), |f| {
                f["package.json"]["offset"] = json!("18446744073709551615")
            }),
            asar(manifest(), |f| f["index.html"]["offset"] = json!("0")),
            asar(manifest(), |f| f["package.json"]["size"] = json!(0)),
            asar(manifest(), |f| {
                f["package.json"]["size"] = json!(MAX_MANIFEST + 1)
            }),
            asar(manifest(), |f| f["index.html"]["unpacked"] = json!(true)),
            asar(manifest(), |f| {
                f["package.json"]["link"] = json!("../package.json")
            }),
            asar(manifest(), |f| {
                f["electron-main.js"]["link"] = json!("main.js")
            }),
            asar(manifest(), |f| f["map"]["files"] = json!({})),
            asar(manifest(), |f| {
                f["assets"]["files"]["models"]["size"] = json!(0)
            }),
            asar(manifest(), |f| f["electron-main.js"]["size"] = json!(0)),
            asar(manifest(), |f| {
                f["map"]["files"]["harbor"] = json!({"link":"../main.js"})
            }),
            asar(manifest(), |f| {
                f["map"]["files"]["harbor"]["offset"] = json!("0")
            }),
            asar(manifest(), |f| f["game"]["files"] = json!({"..":{}})),
            asar(manifest(), |f| f["game"] = Value::Null),
        ] {
            fs::write(&path, archive)?;
            assert!(detect(&root).is_none());
        }
        let mut bytes = asar(manifest(), |_| {});
        bytes.pop();
        fs::write(&path, bytes)?;
        assert!(detect(&root).is_none());
        fs::write(&path, asar(manifest(), |_| {}))?;
        fs::create_dir(root.join("resources/app"))?;
        assert!(detect(&root).is_none());
        Ok(())
    }

    #[test]
    fn rejects_desktop_apps_updaters_tools_and_path_confusion() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        runtime(&root, "Sky Garden.exe")?;
        let app = loose(
            &root,
            json!({"name":"sky-garden","productName":"Sky Garden","version":"1.0","main":"main.js"}),
            "Sky Garden",
        )?;
        assert!(detect(&root).is_none());
        for name in [
            "Desktop Updater",
            "setup",
            "Installer",
            "Helper",
            "Launcher",
            "Uninstall",
            "..",
            "../game",
            r"..\game",
            "C:share",
            "COM1",
            "NUL.txt",
            "Game.",
        ] {
            assert!(Manifest::parse(&serde_json::to_vec(
                &json!({"name":name,"productName":"Sky Garden"})
            )?)
            .is_none());
        }
        for main in [
            "updater/run.js",
            "../main.js",
            r"dist\main.js",
            "C:/main.js",
            "/remote",
            "app://index.js",
            "./../index.js",
        ] {
            assert!(Manifest::parse(&serde_json::to_vec(
                &json!({"name":"sky-garden","main":main})
            )?)
            .is_none());
        }
        fs::write(app.join("package.json"), vec![b' '; MAX_MANIFEST + 1])?;
        assert!(detect(&root).is_none());
        Ok(())
    }
}
