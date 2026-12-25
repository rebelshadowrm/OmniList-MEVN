//! A launcher is not sufficient evidence of an installed game. Look for a
//! fixed local handoff to a complete second React package. Never run a
//! script, use an archive path on disk or read application storage.
use super::*;
use serde::de::DeserializeOwned;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Folder<T> {
    files: T,
}
#[derive(Deserialize)]
struct Shell {
    #[serde(rename = "package.json")]
    package: Blob,
    updater: Folder<Startup>,
}
#[derive(Deserialize)]
struct Startup {
    #[serde(rename = "run.js")]
    main: Blob,
    #[serde(rename = "updater.html")]
    html: Blob,
    #[serde(rename = "updater.js")]
    script: Blob,
}
#[derive(Deserialize)]
struct Package {
    name: String,
    main: String,
}
#[derive(Deserialize)]
struct Client {
    #[serde(rename = "index.html")]
    html: Blob,
    #[serde(rename = "manifest.json")]
    manifest: Blob,
    #[serde(rename = "asset-manifest.json")]
    assets: Blob,
    #[serde(rename = "static")]
    resources: Folder<Resources>,
}
#[derive(Deserialize)]
struct Resources {
    js: Directory,
    css: Directory,
    media: Directory,
}
#[derive(Deserialize)]
struct App {
    short_name: String,
    start_url: String,
    display: String,
}
#[derive(Deserialize)]
struct Assets {
    files: BTreeMap<String, String>,
    entrypoints: Vec<String>,
}

struct Bundle {
    file: fs::File,
    base: u64,
    total: u64,
    used: Vec<std::ops::Range<u64>>,
    digest: Sha256,
}

impl Bundle {
    fn open<T: DeserializeOwned>(path: &Path) -> Option<(Self, T)> {
        if !file(path) {
            return None;
        }
        let mut file = fs::File::open(path).ok()?;
        let (base, total, header, n) = archive_header(&mut file)?;
        let index = serde_json::from_slice::<Folder<T>>(&header[..n])
            .ok()?
            .files;
        let digest = Sha256::new()
            .chain_update(total.to_le_bytes())
            .chain_update(&header);
        Some((
            Self {
                file,
                base,
                total,
                used: vec![],
                digest,
            },
            index,
        ))
    }

    fn region(&mut self, blob: &Blob) -> Option<std::ops::Range<u64>> {
        let range = blob.region(self.base, self.total)?;
        if range.is_empty()
            || self
                .used
                .iter()
                .any(|r| range.start < r.end && r.start < range.end)
        {
            return None;
        }
        self.used.push(range.clone());
        Some(range)
    }

    fn metadata(&mut self, blob: &Blob, limit: usize) -> Option<Vec<u8>> {
        let region = self.region(blob)?;
        let size = usize::try_from(region.end - region.start).ok()?;
        if size > limit {
            return None;
        }
        let bytes = read_at(&mut self.file, region.start, size)?;
        self.digest.update(&bytes);
        Some(bytes)
    }
}

// Keep punctuation, identifiers and only the literal parts of the two local
// routes. Comments, log messages and template strings cannot supply calls.
fn tokens(source: &[u8]) -> Option<Vec<&str>> {
    static TOKEN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?s)\s+|//[^\r\n]*|/\*.*?\*/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\x60(?:\\.|[^\x60\\])*\x60|[A-Za-z_$][A-Za-z0-9_$]*|."#).unwrap()
    });
    let source = std::str::from_utf8(source).ok()?;
    let mut result = Vec::new();
    for token in TOKEN.find_iter(source).map(|m| m.as_str()) {
        if token.starts_with(char::is_whitespace)
            || token.starts_with("//")
            || token.starts_with("/*")
            || token == ";"
        {
            continue;
        }
        let value = match token.as_bytes()[0] {
            b'\'' | b'"' | 96 => {
                if token.len() < 2 {
                    return None;
                }
                match &token[1..token.len() - 1] {
                    "ready" => "'ready'",
                    "updater.html" => "'updater.html'",
                    ".." => "'..'",
                    "game" => "'game'",
                    "app.asar" => "'app.asar'",
                    "index.html" => "'index.html'",
                    "file:" => "'file:'",
                    _ => "#",
                }
            }
            _ => token,
        };
        result.push(value);
    }
    Some(result)
}

fn position(tokens: &[&str], needle: &[&str]) -> Option<usize> {
    let mut matches = tokens
        .windows(needle.len())
        .enumerate()
        .filter(|(_, part)| *part == needle);
    let (at, _) = matches.next()?;
    matches.next().is_none().then_some(at)
}

// Match const variable = url.format({pathname: path.join(__dirname, ...),
// protocol: 'file:', slashes: true}). The actual loader must use this binding.
fn route<'a>(
    tokens: &'a [&'a str],
    target: &[&'a str],
) -> Option<(&'a [&'a str], &'a str, &'a [&'a str])> {
    let start = [
        "=",
        "url",
        ".",
        "format",
        "(",
        "{",
        "pathname",
        ":",
        "path",
        ".",
        "join",
        "(",
        "__dirname",
        ",",
    ];
    let at = position(tokens, &start)?;
    let decl = at.checked_sub(2)?;
    if tokens[decl] != "const" {
        return None;
    }
    let name = tokens[decl + 1];
    let after = tokens
        .get(at + start.len()..)?
        .strip_prefix(target)?
        .strip_prefix(&[
            ")", ",", "protocol", ":", "'file:'", ",", "slashes", ":", "true", "}", ")",
        ])?;
    Some((&tokens[..decl], name, after))
}

fn local_html(html: &str) -> bool {
    html.matches("<script").count() == 1
        && !["<base", "<iframe", "http-equiv", "<!--", "<form"]
            .iter()
            .any(|tag| html.contains(tag))
}

fn handoff(bootstrap: &[u8], page: &[u8], script: &[u8]) -> Option<()> {
    let main = tokens(bootstrap)?;
    let (before, name, after) = route(&main, &["'updater.html'"])?;
    position(before, &["app", ".", "once", "(", "'ready'", ","])?;
    position(&main, &[".", "loadURL", "("])?;
    if !after.starts_with(&["window", ".", "loadURL", "(", name, ")"]) {
        return None;
    }
    let html = std::str::from_utf8(page).ok()?.to_ascii_lowercase();
    if !local_html(&html)
        || !html.contains(r#"<script type="application/javascript" src="updater.js"></script>"#)
    {
        return None;
    }

    let run = tokens(script)?;
    let (before, destination, after) = route(
        &run,
        &[
            "'..'",
            ",",
            "'..'",
            ",",
            "'..'",
            ",",
            "'game'",
            ",",
            "'app.asar'",
            ",",
            "'index.html'",
        ],
    )?;
    let launch = before.strip_suffix(&["process", ".", "noAsar", "=", "false"])?;
    let (start, body) = launch.strip_suffix(&["(", ")", "{"])?.split_last()?;
    if !body.ends_with(&["finally", "{", start, "(", ")", "}", "}", "function"]) {
        return None;
    }
    let after = after
        .strip_prefix(&["console", ".", "log", "(", "#", ")"])
        .unwrap_or(after);
    let call = after.strip_prefix(&["window", ".", "location", "=", destination, "}"])?;
    let [run_name, "(", ")"] = call else {
        return None;
    };
    position(body, &["async", "function", run_name, "(", ")", "{"])?;
    position(&run, &["window", ".", "location", "="])?;
    Some(())
}

fn local_asset<'a>(
    manifest: &'a Assets,
    directory: &'a Directory,
    kind: &str,
) -> Option<(&'a str, &'a Blob)> {
    let key = format!("main.{kind}");
    let href = manifest.files.get(&key)?;
    let name = href.strip_prefix(&format!("./static/{kind}/"))?;
    let hash = name
        .strip_prefix("main.")?
        .strip_suffix(&format!(".{kind}"))?;
    if !(8..=64).contains(&hash.len())
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        || !manifest
            .entrypoints
            .iter()
            .any(|s| Some(s.as_str()) == href.strip_prefix("./"))
    {
        return None;
    }
    Some((href, directory.files.get(name)?))
}

fn client_title(bundle: &mut Bundle, client: Client) -> Option<String> {
    let html = bundle.metadata(&client.html, MAX_HTML)?;
    let title = html_title(&html)?;
    let app: App = serde_json::from_slice(&bundle.metadata(&client.manifest, MAX_HTML)?).ok()?;
    if !app.short_name.eq_ignore_ascii_case(title)
        || app.display != "fullscreen"
        || !matches!(app.start_url.as_str(), "." | "./" | "./index.html")
    {
        return None;
    }
    let manifest: Assets =
        serde_json::from_slice(&bundle.metadata(&client.assets, MAX_MANIFEST)?).ok()?;
    let assets = client.resources.files;
    if manifest.entrypoints.len() != 2 || manifest.files.get("index.html")? != "./index.html" {
        return None;
    }
    let (script, js) = local_asset(&manifest, &assets.js, "js")?;
    let (style, css) = local_asset(&manifest, &assets.css, "css")?;
    let markup = std::str::from_utf8(&html).ok()?;
    if !local_html(&markup.to_ascii_lowercase())
        || !markup.contains(r#"<div id="root">"#)
        || !markup.contains(r#"<link rel="manifest" href="./manifest.json""#)
        || !markup.contains(&format!(r#"<script src="{script}"></script>"#))
        || !markup.contains(&format!(r#"href="{style}""#))
        || js.size? < 64 * 1024
        || css.size? < 128
    {
        return None;
    }
    bundle.region(js)?;
    bundle.region(css)?;
    if !(1..=128).contains(&assets.media.files.len()) {
        return None;
    }
    for (name, blob) in &assets.media.files {
        if !safe_component(name) {
            return None;
        }
        bundle.region(blob)?;
    }
    Some(title.to_owned())
}

pub(super) fn detect(root: &Path, archive: &Path, launcher: PathBuf) -> Option<Detection> {
    let game = root.join("game");
    let unpacked = game.join("app.asar.unpacked");
    if !directory(&game)
        || !absent(&game.join("app"))
        || (!absent(&unpacked) && !directory(&unpacked))
    {
        return None;
    }
    let (mut shell, index) = Bundle::open::<Shell>(archive)?;
    let pkg: Package =
        serde_json::from_slice(&shell.metadata(&index.package, MAX_MANIFEST)?).ok()?;
    let stem = launcher.file_stem()?.to_str()?;
    let base = pkg.name.strip_suffix("-updater")?;
    if !valid_name(base)
        || metadata::identity_key(base) != metadata::identity_key(stem)
        || !matches!(pkg.main.as_str(), "updater/run.js" | "./updater/run.js")
    {
        return None;
    }
    let paths = index.updater.files;
    handoff(
        &shell.metadata(&paths.main, 32 * 1024)?,
        &shell.metadata(&paths.html, MAX_HTML)?,
        &shell.metadata(&paths.script, 32 * 1024)?,
    )?;
    let (mut payload, client) = Bundle::open::<Client>(&game.join("app.asar"))?;
    let title = client_title(&mut payload, client)?;
    if !title.eq_ignore_ascii_case(stem) {
        return None;
    }
    let identity = Sha256::new()
        .chain_update(b"electron-installed-app-v1")
        .chain_update(shell.digest.finalize())
        .chain_update(payload.digest.finalize())
        .finalize();
    Some(Detection {
        engine: "Electron",
        title,
        title_source: "Electron installed web game",
        catalog_title_hint: None,
        file_identity: Default::default(),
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
        saves: vec![],
        suggestions: vec![],
        evidence: vec![],
        fingerprint: Some(format!("{identity:x}")),
        coverage: "Electron save locations are unresolved. Select a save folder manually.",
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::super::{
        detect as scan,
        tests::{archive_bytes, runtime},
    };
    use super::*;

    // These are inert byte fixtures. They are never opened by a browser or
    // passed to an executable. The shell version belongs only to the shell.
    const MAIN: &str = r#"app.once("ready", () => {
        const target = url.format({pathname: path.join(__dirname, "updater.html"), protocol: "file:", slashes: true});
        window.loadURL(target);
    });"#;
    const PAGE: &str =
        r#"<html><script type="application/javascript" src="updater.js"></script></html>"#;
    const SCRIPT: &str = r#"async function refresh() {
        try { /* check the current release */ } finally { openLocal() }
    }
    function openLocal() {
        process.noAsar = false;
        const target = url.format({
            pathname: path.join(__dirname, '..', '..', '..', 'game', 'app.asar', 'index.html'),
            protocol: 'file:', slashes: true
        });
        window.location = target;
    }
    refresh();"#;
    const INDEX: &str = r#"<!doctype html><html><head><title>Night Lantern</title><link rel="manifest" href="./manifest.json"/><link href="./static/css/main.aacc0100.css" rel="stylesheet"></head><body><div id="root"></div><script src="./static/js/main.ffbb1200.js"></script></body></html>"#;
    const WEB: &str = r#"{"name":"Generic web template","short_name":"Night Lantern","display":"fullscreen","start_url":"."}"#;
    const MAP: &str = r#"{"files":{"main.css":"./static/css/main.aacc0100.css","main.js":"./static/js/main.ffbb1200.js","index.html":"./index.html"},"entrypoints":["static/js/main.ffbb1200.js","static/css/main.aacc0100.css"]}"#;

    fn part(payload: &mut Vec<u8>, bytes: &[u8]) -> Value {
        let item = json!({"size":bytes.len(),"offset":payload.len().to_string()});
        payload.extend_from_slice(bytes);
        item
    }

    fn shell(change: impl FnOnce(&mut Value)) -> Vec<u8> {
        let mut data = vec![];
        let mut files = json!({
            "package.json":part(&mut data,br#"{"name":"night-lantern-updater","main":"updater/run.js","version":"99.8.7"}"#),
            "updater":{"files":{
                "run.js":part(&mut data,MAIN.as_bytes()),
                "updater.html":part(&mut data,PAGE.as_bytes()),
                "updater.js":part(&mut data,SCRIPT.as_bytes())
            }}
        });
        change(&mut files);
        archive_bytes(files, data)
    }
    fn game(web: &str, html: &str, map: &str, change: impl FnOnce(&mut Value)) -> Vec<u8> {
        let mut data = vec![];
        let mut files = json!({
            "manifest.json":part(&mut data,web.as_bytes()),
            "index.html":part(&mut data,html.as_bytes()),
            "asset-manifest.json":part(&mut data,map.as_bytes()),
            "static":{"files":{
                "css":{"files":{"main.aacc0100.css":part(&mut data,&[1;128])}},
                "js":{"files":{"main.ffbb1200.js":part(&mut data,&vec![2;65536])}},
                "media":{"files":{"level.f0e0aa12.png":part(&mut data,&[3;32])}}
            }}
        });
        change(&mut files);
        archive_bytes(files, data)
    }
    fn layout(root: &Path) -> Result<(PathBuf, PathBuf)> {
        runtime(root, "Night Lantern.exe")?;
        fs::create_dir(root.join("game"))?;
        let updater = root.join("resources/app.asar");
        let installed = root.join("game/app.asar");
        fs::write(&updater, shell(|_| {}))?;
        Ok((updater, installed))
    }

    #[test]
    fn an_updater_alone_is_not_an_installation_or_release() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let (_, installed) = layout(root)?;
        assert!(scan(root).is_none());
        fs::write(&installed, game(WEB, INDEX, MAP, |_| {}))?;
        let row = scan(root).expect("complete local package");
        assert_eq!(row.title, "Night Lantern");
        assert_eq!(
            row.launchers,
            [root.join("Night Lantern.exe").canonicalize()?]
        );
        assert!(
            row.version.is_none()
                && row.version_evidence.is_empty()
                && row.version_confidence == "unresolved"
        );
        assert!(
            row.saves.is_empty() && row.namespace.is_none() && row.file_identity.title.is_none()
        );
        let old = row.fingerprint.expect("package fingerprint");
        fs::write(
            &installed,
            game(
                &WEB.replace("Generic web template", "Other generic template"),
                INDEX,
                MAP,
                |_| {},
            ),
        )?;
        assert_ne!(scan(root).unwrap().fingerprint.unwrap(), old);
        fs::remove_file(&installed)?;
        assert!(scan(root).is_none());
        Ok(())
    }

    #[test]
    fn game_archive_changes_invalidate_the_install_even_when_the_shell_is_unchanged() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let library = dir.path().join("Library");
        let (_, installed) = layout(&library.join("Night Lantern"))?;
        fs::write(&installed, game(WEB, INDEX, MAP, |_| {}))?;
        let mut db = crate::Library::open_with_external(&dir.path().join("db"), None)?;
        db.execute(crate::Request::Register { path: library })?;
        assert_eq!(db.scan()?["detected"], 1);
        assert_eq!(db.execute(crate::Request::CheckInstalled)?["reused"], 1);
        let other = WEB.replace("Generic web template", "Later web build");
        fs::write(&installed, game(&other, INDEX, MAP, |_| {}))?;
        assert_eq!(db.execute(crate::Request::CheckInstalled)?["changed"], 1);
        assert_eq!(db.execute(crate::Request::CheckInstalled)?["reused"], 1);
        let snapshot = db.library()?;
        let rows = snapshot["entries"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0]["version"].is_null());
        assert_eq!(rows[0]["details"]["locations"], json!([]));
        Ok(())
    }

    #[test]
    fn requires_an_active_local_file_handoff_instead_of_a_string_or_download() {
        let check =
            |a: &str, b: &str, c: &str| handoff(a.as_bytes(), b.as_bytes(), c.as_bytes()).is_some();
        assert!(check(MAIN, PAGE, SCRIPT));
        for bad in [
            MAIN.replace("loadURL(target)", "loadURL(remote)"),
            MAIN.replace("updater.html", "other.html"),
            format!("/*{MAIN}*/"),
        ] {
            assert!(!check(&bad, PAGE, SCRIPT));
        }
        assert!(!check(
            MAIN,
            &PAGE.replace("updater.js", "other.js"),
            SCRIPT
        ));
        for bad in [
            SCRIPT.replace("window.location = target", "window.location = remote"),
            SCRIPT.replace("finally { openLocal() }", "finally { close() }"),
            SCRIPT.replace("refresh();", ""),
            SCRIPT.replace("'game'", "'elsewhere'"),
            SCRIPT.replace("'file:'", "'https:'"),
            SCRIPT.replace("'..', '..', '..'", "'..', '..'"),
            SCRIPT.replace("process.noAsar = false", "process.noAsar = true"),
            SCRIPT.replace("window.location = target", "/*window.location = target*/"),
            SCRIPT.replace("window.location = target", "'window.location = target'"),
            SCRIPT.replace("const target", "return; const target"),
        ] {
            assert!(!check(MAIN, PAGE, &bad));
        }
    }

    #[test]
    fn requires_real_nonoverlapping_inside_archive_entrypoints() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let (updater, installed) = layout(root)?;
        for invalid in [
            game(
                &WEB.replace("Night Lantern", "Wrong Name"),
                INDEX,
                MAP,
                |_| {},
            ),
            game(
                WEB,
                &INDEX.replace("Night Lantern", "Wrong Name"),
                MAP,
                |_| {},
            ),
            game(
                WEB,
                &INDEX.replace("./static/js/", "https://example.invalid/"),
                MAP,
                |_| {},
            ),
            game(WEB, INDEX, &MAP.replace("ffbb1200", "00000000"), |_| {}),
            game(WEB, INDEX, MAP, |v| {
                v["manifest.json"]["offset"] = json!(u64::MAX.to_string())
            }),
            game(WEB, INDEX, MAP, |v| {
                v["manifest.json"]["unpacked"] = json!(true)
            }),
            game(WEB, INDEX, MAP, |v| {
                v["static"]["files"]["media"]["files"] = json!({})
            }),
            game(WEB, INDEX, MAP, |v| {
                v["static"]["files"]["js"]["files"]["main.ffbb1200.js"]["offset"] = json!("0")
            }),
            game(WEB, INDEX, MAP, |v| {
                v["index.html"]["size"] = json!(MAX_HTML + 1)
            }),
            game(WEB, INDEX, MAP, |v| {
                v["index.html"]["link"] = json!("other.html")
            }),
        ] {
            fs::write(&installed, invalid)?;
            assert!(scan(root).is_none());
        }
        fs::write(&installed, game(WEB, INDEX, MAP, |_| {}))?;
        for invalid in [
            shell(|v| v["updater"]["files"]["run.js"]["offset"] = json!("0")),
            shell(|v| v["updater"]["files"]["updater.html"]["link"] = json!("other.html")),
            shell(|v| v["updater"]["files"]["updater.js"]["size"] = json!(33 * 1024)),
        ] {
            fs::write(&updater, invalid)?;
            assert!(scan(root).is_none());
        }
        fs::write(&updater, shell(|_| {}))?;
        fs::create_dir(root.join("game/app"))?;
        assert!(scan(root).is_none());
        Ok(())
    }
}
