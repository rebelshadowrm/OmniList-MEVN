//! Identify exported, local Twine 2 / SugarCube games by their container.
//! Inspect bounded HTML windows only. This is not a script sandbox or a
//! decision to run the page, trust its title for matching, or look for saves.
use super::{ordinary_file, sample_files, Detection};
use crate::{file_identity, lifecycle::safe_component, metadata};
use anyhow::Result;
use regex::Regex;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const SOURCE: &str = "Twine story declaration";
const WINDOW: usize = 512 * 1024;
const MAX_SIZE: u64 = 96 * 1024 * 1024;
const LIBRARIES: &str = r#"<script id="script-libraries" type="text/javascript">"#;
const RUNTIME: &str = r#"<script id="script-sugarcube" type="text/javascript">"#;

fn launcher(folder: &Path) -> Result<Option<PathBuf>> {
    let mut selected = None;
    // Don't pick a favourite in an archive of editions, or confuse a web
    // browser's saved page and its companion "_files" directory with a game.
    for (index, item) in fs::read_dir(folder)?.take(129).enumerate() {
        if index == 128 {
            return Ok(None);
        }
        let item = item?;
        let name = item.file_name();
        let Some(name) = name.to_str() else {
            return Ok(None);
        };
        let path = Path::new(name);
        if name
            .rsplit_once('_')
            .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("files"))
        {
            return Ok(None);
        }
        if !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"))
        {
            continue;
        }
        if selected.is_some() || !safe_component(name) || !item.file_type()?.is_file() {
            return Ok(None);
        }
        selected = Some(item.path());
    }
    Ok(selected.filter(|file| ordinary_file(file)))
}

// Read only the double-quoted attributes emitted by Twine and Tweego. Reject
// duplicate fields and inactive examples in documentation or commented markup.
fn declaration(mut attributes: &str) -> Option<&str> {
    if attributes.len() > 2048 || attributes.contains(['<', '>']) {
        return None;
    }
    let mut fields = HashMap::new();
    while attributes != "hidden" {
        let (key, rest) = attributes.split_once("=\"")?;
        if key.is_empty() || !key.bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
            return None;
        }
        let (value, rest) = rest.split_once('"')?;
        if !rest.starts_with(char::is_whitespace) || fields.insert(key, value).is_some() {
            return None;
        }
        attributes = rest.trim_start();
    }
    let id = *fields.get("ifid")?;
    let mut version = fields.get("format-version")?.split('.');
    if fields.get("format") != Some(&"SugarCube")
        || !matches!(*fields.get("creator")?, "Twine" | "Tweego")
        || id.len() != 36
        || uuid::Uuid::parse_str(id).ok()?.is_nil()
        || fields.get("startnode")?.parse::<u32>().ok()? == 0
        || version.next()? != "2"
        || version.next()?.parse::<u16>().is_err()
        || version.next()?.parse::<u16>().is_err()
        || version.next().is_some()
    {
        return None;
    }
    fields.get("name").copied()
}

fn game_title(raw: &str, path: &Path) -> Option<String> {
    let title = raw
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    if !file_identity::meaningful(&title)
        || title.trim() != title
        || !title.chars().any(char::is_alphabetic)
        || title.contains(['<', '>', '@', '\u{fffd}'])
    {
        return None;
    }
    let key = metadata::identity_key(&title);
    let stem = metadata::identity_key(path.file_stem()?.to_str()?);
    // Compiled projects may use a generic launcher (e.g. start_game) and
    // retain a historical story name. Never substitute the directory name.
    let standard = matches!(
        stem.as_str(),
        "start" | "startgame" | "play" | "game" | "story" | "index"
    );
    let named = stem.strip_prefix(&key).is_some_and(|suffix| {
        let version = suffix.strip_prefix('v').unwrap_or(suffix);
        suffix.is_empty() || version.starts_with(|ch: char| ch.is_ascii_digit())
    });
    if !(standard || named)
        || [
            "readme",
            "download",
            "redirect",
            "documentation",
            "walkthrough",
            "tutorial",
            "manual",
            "help",
            "example",
            "template",
        ]
        .iter()
        .any(|s| key == *s || stem == *s)
    {
        return None;
    }
    Some(title)
}

fn header(prefix: &str) -> Option<&str> {
    static SIGNATURE: OnceLock<Regex> = OnceLock::new();
    let signature = SIGNATURE.get_or_init(|| Regex::new(
        r#"(?i)\A<!DOCTYPE html>\s*<html data-init="no-js">\s*<head>\s*<meta charset="utf-8"\s*/?>\s*<title>([^<>\r\n]{1,200})</title>"#,
    ).unwrap());
    let title = signature
        .captures(prefix.trim_start_matches('\u{feff}'))?
        .get(1)?
        .as_str();
    let (_, first) = prefix.split_once("<script")?;
    first
        .starts_with(&LIBRARIES["<script".len()..])
        .then_some(title)
}

fn unsafe_markup(text: &str) -> bool {
    static REDIRECT: OnceLock<Regex> = OnceLock::new();
    REDIRECT.get_or_init(|| Regex::new(
        r"(?i)<meta\b[^>]{0,512}refresh|<base\b|<iframe\b|<script\b[^>]{0,256}\bsrc\s*=|(?:(?:window|document|top|self)\s*\.\s*|<script\b[^>]{0,128}>\s*)location(?:\s*\.\s*href)?\s*=|location\s*\.\s*(?:replace|assign)\s*\(",
    ).unwrap()).is_match(text)
}

fn inspect(file: &mut fs::File, path: &Path) -> Option<String> {
    let len = file.metadata().ok()?.len();
    if !(128 * 1024..=MAX_SIZE).contains(&len) {
        return None;
    }
    // Fail ordinary web pages after 4 KiB, before allocating either window.
    let mut first = [0; 4096];
    file.read_exact(&mut first).ok()?;
    let first_text = String::from_utf8_lossy(&first);
    let title = header(&first_text)?;
    let bytes = (len as usize).min(2 * WINDOW);
    let mut data = vec![0; bytes];
    data[..first.len()].copy_from_slice(&first);
    file.read_exact(&mut data[first.len()..bytes.min(WINDOW)])
        .ok()?;
    if bytes > WINDOW {
        file.seek(SeekFrom::End(-((bytes - WINDOW) as i64))).ok()?;
        file.read_exact(&mut data[WINDOW..]).ok()?;
    }
    let split = len > bytes as u64;
    let head = String::from_utf8_lossy(if split { &data[..WINDOW] } else { &data });
    let end = split.then(|| String::from_utf8_lossy(&data[WINDOW..]));
    let tail = end.as_deref().unwrap_or(&head);
    if data.contains(&0)
        || unsafe_markup(&head)
        || (split && unsafe_markup(tail))
        || head.matches("<tw-storydata").count() != 1
        || tail.matches("</tw-storydata>").count() != 1
        || (split && (head.contains("</tw-storydata>") || tail.contains("<tw-storydata")))
    {
        return None;
    }
    let (before, story) = head.split_once("<tw-storydata ")?;
    let (_, libraries) = before.split_once(LIBRARIES)?;
    let (_, after_head) = libraries.split_once("</script>")?.1.split_once("</head>")?;
    if !after_head.trim_start().starts_with("<body>")
        || after_head.rfind("<!--") > after_head.rfind("-->")
    {
        return None;
    }
    let (attributes, _) = story.split_once('>')?;
    if declaration(attributes)? != title {
        return None;
    }
    let (passages, script) = tail.split_once("</tw-storydata>")?;
    let (_, last) = passages
        .trim_end()
        .strip_suffix("</tw-passagedata>")?
        .rsplit_once("<tw-passagedata pid=\"")?;
    let (pid, tag) = last.split_once('"')?;
    if pid.parse::<u32>().ok()? == 0 || tag.split_once('>')?.0.contains('<') {
        return None;
    }
    let engine = script
        .trim_start()
        .strip_prefix(RUNTIME)?
        .trim_end()
        .strip_suffix("</html>")?
        .trim_end()
        .strip_suffix("</body>")?
        .trim_end()
        .strip_suffix("</script>")?;
    if !engine.contains("window.SugarCube") || engine.contains("</script>") {
        return None;
    }
    game_title(title, path)
}

pub(super) fn detect(folder: &Path) -> Result<Option<Detection>> {
    let Some(path) = launcher(folder)? else {
        return Ok(None);
    };
    let Some(title) = fs::File::open(&path)
        .ok()
        .and_then(|mut f| inspect(&mut f, &path))
    else {
        return Ok(None);
    };
    let launcher = path.canonicalize()?;
    let fingerprint = sample_files(b"twine-html-v1", &[&launcher]);
    Ok(Some(Detection {
        engine: "Twine",
        file_identity: file_identity::from_title(&title, SOURCE),
        title,
        title_source: SOURCE,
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
        coverage: "This browser game has no detected save folder.",
    }))
}

// A recognisable, inert export for isolated discovery and launch tests.
#[cfg(test)]
pub(crate) fn story_fixture() -> String {
    tests::story(140_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    pub(super) fn story(filler: usize) -> String {
        format!(
            r#"<!DOCTYPE html>
<html data-init="no-js"><head><meta charset="UTF-8" />
<title>Winter &amp; Spring</title>
{LIBRARIES}</script></head><body>
<!-- generated package -->
<tw-storydata name="Winter &amp; Spring" startnode="1" creator="Tweego" creator-version="2.2.0" ifid="8DC100B6-EBAF-4A7D-AB4A-3636AB663450" format="SugarCube" format-version="2.37.3" options="" hidden>
<tw-passagedata pid="1" name="Intro">{}</tw-passagedata>
<tw-passagedata pid="2" name="End">End</tw-passagedata></tw-storydata>
{RUNTIME}/* window.SugarCube */</script></body></html>"#,
            " ".repeat(filler)
        )
    }

    #[test]
    fn story_header_is_the_title_and_engine_versions_are_never_game_versions() -> Result<()> {
        for (filename, payload) in [
            ("Winter & Spring v1.2.html", 135_000),
            ("start_game.html", 3 * WINDOW),
            ("index.html", 140_000),
        ] {
            let dir = tempdir()?;
            let file = dir.path().join(filename);
            fs::write(&file, story(payload))?;
            let row = detect(dir.path())?.expect("a single complete local story");
            assert_eq!(row.engine, "Twine");
            assert_eq!(row.title, "Winter & Spring");
            assert_eq!(row.title_source, SOURCE);
            assert!(row.file_identity.title.is_none());
            assert!(row.launcher == Some(file.canonicalize()?) && row.launchers.len() == 1);
            assert!(row.version.is_none() && row.namespace.is_none() && row.saves.is_empty());
            assert!(row.fingerprint.is_some());
        }
        Ok(())
    }

    #[test]
    fn story_rejects_a_second_game_or_a_nonordinary_launcher() -> Result<()> {
        let dir = tempdir()?;
        let story = story_fixture();
        let first = dir.path().join("game.html");
        let second = dir.path().join("play.HTM");
        fs::write(&first, &story)?;
        assert!(detect(dir.path())?.is_some());
        fs::write(&second, &story)?;
        assert!(detect(dir.path())?.is_none());
        fs::remove_file(&first)?;
        assert!(detect(dir.path())?.is_some());
        fs::remove_file(&second)?;
        fs::create_dir(&second)?;
        assert!(detect(dir.path())?.is_none());
        Ok(())
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn story_never_follows_a_linked_file() -> Result<()> {
        let dir = tempdir()?;
        let src = dir.path().join("source.html");
        let folder = dir.path().join("Package");
        fs::create_dir(&folder)?;
        fs::write(&src, story(140_000))?;
        let linked = folder.join("play.html");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&src, &linked)?;
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_file(&src, &linked) {
            if e.raw_os_error() != Some(1314) {
                return Err(e.into());
            }
            // Use the ordinary-file guard on locked-down Windows systems.
            fs::create_dir(&linked)?;
        }
        assert!(!ordinary_file(&linked));
        assert!(detect(&folder)?.is_none());
        Ok(())
    }

    #[test]
    fn story_rejects_incomplete_spoofed_and_conflicting_declarations() -> Result<()> {
        let dir = tempdir()?;
        let file = dir.path().join("game.html");
        let original = story(140_000);
        for (from, to) in [
            ("<title>Winter", "<title>Other"),
            ("<tw-storydata ", "<!-- <tw-storydata "),
            ("<tw-storydata ", "<tw-storydata name=\"Example\" "),
            (
                "<tw-storydata ",
                "<tw-storydata></tw-storydata><tw-storydata ",
            ),
            ("startnode=\"1\"", "startnode=\"0\""),
            ("8DC100B6", "invalid"),
            ("format=\"SugarCube\"", "format=\"Other\""),
            ("</tw-passagedata></tw-storydata>", "</tw-storydata>"),
            ("window.SugarCube", "runtimeMissing"),
            ("</script></body></html>", "</script></body>"),
        ] {
            let invalid = original.replacen(from, to, 1);
            assert_ne!(invalid, original);
            fs::write(&file, invalid)?;
            assert!(detect(dir.path())?.is_none(), "accepted invalid {from}");
        }
        Ok(())
    }

    #[test]
    fn story_rejects_downloads_redirects_saved_pages_and_documentation() -> Result<()> {
        let dir = tempdir()?;
        let file = dir.path().join("index.html");
        let original = story(140_000);
        for extra in [
            r#"<meta http-equiv="refresh" content="0;url=https://example.invalid/">"#,
            r#"<base href="https://example.invalid/">"#,
            r#"<script src="https://example.invalid/main.js"></script>"#,
            "<script>window.location.href='elsewhere'</script>",
            "<script>location='elsewhere'</script>",
            "<iframe src=\"elsewhere\"></iframe>",
        ] {
            fs::write(
                &file,
                original.replace("</head>", &format!("{extra}</head>")),
            )?;
            assert!(detect(dir.path())?.is_none(), "accepted {extra}");
        }
        fs::write(
            &file,
            format!("<html><title>Manual</title>{}</html>", " ".repeat(150_000)),
        )?;
        assert!(detect(dir.path())?.is_none());
        fs::write(&file, original)?;
        for name in ["help.html", "download.html", "unrelated.html"] {
            let wrong = dir.path().join(name);
            fs::rename(&file, &wrong)?;
            assert!(detect(dir.path())?.is_none());
            fs::rename(&wrong, &file)?;
        }
        fs::create_dir(dir.path().join("index_files"))?;
        assert!(detect(dir.path())?.is_none());
        Ok(())
    }

    #[test]
    fn story_requires_bounded_input_and_an_unambiguous_directory() -> Result<()> {
        let dir = tempdir()?;
        let file = dir.path().join("index.html");
        fs::write(&file, story(0))?;
        assert!(detect(dir.path())?.is_none());
        fs::OpenOptions::new()
            .write(true)
            .open(&file)?
            .set_len(MAX_SIZE + 1)?;
        assert!(detect(dir.path())?.is_none());
        fs::write(&file, story(140_000))?;
        for n in 0..128 {
            fs::write(dir.path().join(format!("sample{n}.txt")), [])?;
        }
        assert!(detect(dir.path())?.is_none());
        Ok(())
    }
}
