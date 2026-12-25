//! Narrow support for paired Windows AIR distributions. Neither a Flash
//! movie nor an AIR runtime by itself identifies a game.
use super::{
    fs, json, metadata, ordinary, ordinary_file, sample_files, win64_pe, Detection, Path, Read,
    Result,
};
use crate::{file_identity, lifecycle::safe_component};
use quick_xml::{events::Event, Reader};
use std::collections::{BTreeMap, BTreeSet};

const VIBRATION: &str = "com.tuarua.VibrationANE";
const MOVIE: &str = "META-INF/AIR/padding.blob";
const MIME: &[u8] = b"application/vnd.adobe.air-application-installer-package+zip";

fn small(path: &Path, limit: u64) -> Option<Vec<u8>> {
    if !ordinary_file(path) {
        return None;
    }
    let mut buf = vec![];
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut buf)
        .ok()?;
    (buf.len() as u64 <= limit).then_some(buf)
}

struct Descriptor {
    title: String,
    version: String,
    software: bool,
}

fn descriptor(xml: &[u8]) -> Option<Descriptor> {
    let mut reader = Reader::from_str(
        std::str::from_utf8(xml)
            .ok()?
            .trim_start_matches('\u{feff}'),
    );
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let mut stack: Vec<String> = vec![];
    let mut fields = BTreeMap::new();
    let (mut started, mut haptics, mut permission) = (false, false, false);
    // Only simple, unique fields at the specified depth have meaning.
    // No entity expansion, external references or embedded XML parsing.
    loop {
        match reader.read_event().ok()? {
            Event::Start(e) => {
                if stack.len() >= 12 {
                    return None;
                }
                let name = e.name().as_ref().to_owned();
                if name.is_empty()
                    || name.len() > 80
                    || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    return None;
                }
                let mut attrs = e.attributes();
                if stack.is_empty() {
                    if started || name != "application" {
                        return None;
                    }
                    let ns = attrs.next()?.ok()?;
                    let version = ns
                        .value
                        .as_ref()
                        .strip_prefix("http://ns.adobe.com/air/application/")?;
                    if ns.key.as_ref() != "xmlns"
                        || !version.split_once('.').is_some_and(|(v, n)| {
                            v.parse::<u16>().is_ok() && n.parse::<u16>().is_ok()
                        })
                    {
                        return None;
                    }
                    started = true;
                }
                if attrs.next().is_some() {
                    return None;
                }
                stack.push(name);
            }
            Event::End(_) => {
                stack.pop()?;
            }
            Event::Text(text) => {
                let value = text.as_ref().trim();
                if value.is_empty() {
                    continue;
                }
                if stack.is_empty() {
                    return None;
                }
                let key = stack[1..].join("/");
                match key.as_str() {
                    "extensions/extensionID" => haptics |= value == VIBRATION,
                    "id"
                    | "name"
                    | "filename"
                    | "versionNumber"
                    | "architecture"
                    | "gpuPreference"
                    | "initialWindow/renderMode"
                    | "initialWindow/content"
                    | "initialWindow/aspectRatio" => {
                        if value.len() > 200 || fields.insert(key, value.to_owned()).is_some() {
                            return None;
                        }
                    }
                    _ => {}
                }
            }
            Event::CData(body)
                if stack == ["application", "android", "manifestAdditions"] && !permission =>
            {
                permission = body
                    .as_ref()
                    .contains(r#"<uses-permission android:name="android.permission.VIBRATE""#);
            }
            Event::Decl(_) if !started => {}
            Event::Comment(_) => {}
            Event::Eof if started && stack.is_empty() => break,
            _ => return None,
        }
    }
    let field = |key: &str| fields.get(key).map(String::as_str);
    let title = field("name")?;
    let version = field("versionNumber")?;
    let id = field("id")?;
    let key = metadata::identity_key(title);
    if !safe_component(title)
        || !file_identity::meaningful(title)
        || title.trim() != title
        || !title.chars().any(char::is_alphabetic)
        || title.contains(['@', '<', '>'])
        || [
            "update", "install", "launcher", "patcher", "setup", "manager", "editor", "helper",
            "runtime", "unins",
        ]
        .iter()
        .any(|s| key.contains(s))
        || field("filename")? != title
        || id.split('.').count() < 3
        || id
            .split('.')
            .any(|s| s.is_empty() || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
        || metadata::identity_key(id.rsplit('.').next()?) != key
        || version.len() > 24
        || version.split('.').count() > 4
        || version
            .split('.')
            .any(|s| s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()))
        || field("architecture")? != "64"
        || field("gpuPreference")? != "discrete"
        || field("initialWindow/content")? != MOVIE
        || field("initialWindow/aspectRatio")? != "landscape"
        || !haptics
        || !permission
    {
        return None;
    }
    let software = match field("initialWindow/renderMode")? {
        "direct" => false,
        "cpu" => true,
        _ => return None,
    };
    Some(Descriptor {
        title: title.to_owned(),
        version: version.to_owned(),
        software,
    })
}

fn block<const N: usize>(stream: &mut impl Read) -> Option<[u8; N]> {
    let mut buf = [0; N];
    stream.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn movie(path: &Path) -> Option<()> {
    if !ordinary_file(path) {
        return None;
    }
    let mut stream = fs::File::open(path).ok()?;
    let header = block::<8>(&mut stream)?;
    let size = u32::from_le_bytes(header[4..].try_into().ok()?) as u64;
    if &header[..3] != b"CWS"
        || !(10..=64).contains(&header[3])
        || !(256..=512 * 1024 * 1024).contains(&size)
    {
        return None;
    }
    // Limit both compressed and expanded input. Read the frame and tag
    // metadata only, discarding the intervening bytes. No asset extraction.
    const LIMIT: u64 = 1024 * 1024;
    let mut body = flate2::read::ZlibDecoder::new(stream.take(LIMIT)).take((size - 8).min(LIMIT));
    let width = block::<1>(&mut body)?[0] >> 3;
    if !(2..=31).contains(&width) {
        return None;
    }
    let rect = (5 + 4 * width as usize).div_ceil(8);
    body.read_exact(&mut [0u8; 16][..rect - 1]).ok()?;
    let rate = u16::from_le_bytes(block(&mut body)?);
    if !(12 * 256..=144 * 256).contains(&rate) || u16::from_le_bytes(block(&mut body)?) != 1 {
        return None;
    }
    let mut ids = BTreeSet::new();
    for i in 0..24 {
        let tag = u16::from_le_bytes(block(&mut body)?);
        let mut len = if tag & 63 == 63 {
            u32::from_le_bytes(block(&mut body)?) as u64
        } else {
            (tag & 63) as u64
        };
        if len > body.limit() {
            return None;
        }
        match tag >> 6 {
            69 if i == 0 && len == 4 => {
                if block::<4>(&mut body)?[0] & 8 == 0 {
                    return None;
                } // ActionScript 3
                continue;
            }
            9 | 24 | 86 if i > 0 => {} // background, protection or scene metadata
            14 if i > 0 && len > 7 => {
                let id = u16::from_le_bytes(block(&mut body)?);
                let codec = block::<1>(&mut body)?[0] >> 4;
                if id == 0
                    || !ids.insert(id)
                    || codec != 2
                    || u32::from_le_bytes(block(&mut body)?) == 0
                {
                    return None;
                }
                len -= 7;
            }
            _ => return None,
        }
        if std::io::copy(&mut body.by_ref().take(len), &mut std::io::sink()).ok()? != len {
            return None;
        }
        if ids.len() == 4 {
            return Some(());
        }
    }
    None
}

fn package(root: &Path) -> Option<Detection> {
    // Require the versioned release and renderer-specific package label.
    // Never inspect a sibling folder, even for the alternate renderer.
    let folder = root.file_name()?.to_str()?;
    if !folder.ends_with(" - Windows") && !folder.ends_with(" - Windows (Software Mode)") {
        return None;
    }
    let mime = root.join("mimetype");
    if small(&mime, 128)?.as_slice() != MIME {
        return None;
    }
    let app = root.join("META-INF/AIR");
    if ordinary(&app).is_err() {
        return None;
    }
    let manifest = app.join("application.xml");
    let bytes = small(&manifest, 64 * 1024)?;
    let Descriptor {
        title,
        version,
        software,
    } = descriptor(&bytes)?;
    let mode = if software { " (Software Mode)" } else { "" };
    if !folder.eq_ignore_ascii_case(&format!("{title} - Windows{mode}"))
        || !root
            .parent()?
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case(&format!("{title}-{version}-WINDOWS"))
    {
        return None;
    }

    let mut launcher = None;
    for (index, item) in fs::read_dir(root).ok()?.take(129).enumerate() {
        if index == 128 {
            return None;
        }
        let path = item.ok()?.path();
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            if launcher.is_some()
                || !path.file_stem()?.to_str()?.eq_ignore_ascii_case(&title)
                || !win64_pe(&path)
            {
                return None;
            }
            launcher = Some(path.canonicalize().ok()?);
        }
    }
    let launcher = launcher?;
    let runtime = root.join("Adobe AIR/Versions/1.0/Adobe AIR.dll");
    let extension = app.join("extensions").join(VIBRATION).join("library.swf");
    if !win64_pe(&runtime) || !ordinary_file(&extension) {
        return None;
    }
    let swf = block::<8>(&mut fs::File::open(&extension).ok()?)?;
    if &swf[..3] != b"CWS" || swf[3] < 10 || u32::from_le_bytes(swf[4..].try_into().ok()?) <= 8 {
        return None;
    }
    let payload = root.join(MOVIE);
    movie(&payload)?;
    let fingerprint = sample_files(&bytes, &[&launcher, &runtime, &extension, &payload])?;
    let (source, coverage) = if software {
        (
            "Adobe AIR application descriptor · software",
            "Adobe AIR software rendering. Select a save folder manually.",
        )
    } else {
        (
            "Adobe AIR application descriptor · direct",
            "Adobe AIR direct rendering. Select a save folder manually.",
        )
    };
    Some(Detection {
        engine: "Adobe AIR",
        title: title.clone(),
        title_source: source,
        catalog_title_hint: None,
        file_identity: file_identity::FileIdentity {
            hints: vec![title],
            ..Default::default()
        },
        launcher: Some(launcher.clone()),
        launchers: vec![launcher],
        fingerprint: Some(fingerprint),
        version: None,
        version_source: "unresolved",
        version_confidence: "unresolved",
        version_evidence: vec![
            json!({"version":version,"source":"Adobe AIR descriptor versionNumber","confidence":"probable"}),
        ],
        saves: vec![],
        expected_save: None,
        primary_save: None,
        play_candidate: None,
        namespace: None,
        namespace_source: None,
        evidence: vec![],
        suggestions: vec![],
        coverage,
    })
}

pub(super) fn detect(path: &Path) -> Result<Option<Detection>> {
    Ok(package(path))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{io::Write, path::PathBuf};

    fn xml(mode: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
        <application xmlns="http://ns.adobe.com/air/application/50.2">
            <id>org.sample.MoonHarbor</id>
            <name>Moon Harbor</name><filename>Moon Harbor</filename>
            <versionNumber>213</versionNumber>
            <architecture>64</architecture><gpuPreference>discrete</gpuPreference>
            <initialWindow><content>{MOVIE}</content><renderMode>{mode}</renderMode>
            <aspectRatio>landscape</aspectRatio></initialWindow>
            <extensions><extensionID>{VIBRATION}</extensionID></extensions>
            <android><manifestAdditions><![CDATA[<uses-permission android:name="android.permission.VIBRATE"/>]]></manifestAdditions></android>
        </application>"#
        )
    }

    fn flash(ids: &[u16]) -> Result<Vec<u8>> {
        let mut raw = vec![0x80, 0, 3, 32, 0, 0, 1, 194, 0]; // 1280 by 720 twips rectangle
        raw.extend((30u16 * 256).to_le_bytes());
        raw.extend(1u16.to_le_bytes());
        raw.extend((69u16 << 6 | 4).to_le_bytes());
        raw.extend(8u32.to_le_bytes());
        for id in ids {
            raw.extend((14u16 << 6 | 63).to_le_bytes());
            raw.extend(107u32.to_le_bytes());
            raw.extend(id.to_le_bytes());
            raw.push(0x2f);
            raw.extend(48000u32.to_le_bytes());
            raw.extend([0; 100]);
        }
        let mut bytes = b"CWS\x32".to_vec();
        bytes.extend((8 + raw.len() as u32).to_le_bytes());
        let mut encoder = flate2::write::ZlibEncoder::new(bytes, flate2::Compression::fast());
        encoder.write_all(&raw)?;
        Ok(encoder.finish()?)
    }

    fn build(parent: &Path, software: bool) -> Result<PathBuf> {
        let mode = if software { "cpu" } else { "direct" };
        let name = if software {
            "Moon Harbor - Windows (Software Mode)"
        } else {
            "Moon Harbor - Windows"
        };
        let root = parent.join("Moon Harbor-213-WINDOWS").join(name);
        let air = root.join("META-INF/AIR");
        let ext = air.join("extensions").join(VIBRATION);
        let runtime = root.join("Adobe AIR/Versions/1.0");
        fs::create_dir_all(&ext)?;
        fs::create_dir_all(&runtime)?;
        fs::write(root.join("mimetype"), MIME)?;
        fs::write(air.join("application.xml"), xml(mode))?;
        let mut pe = vec![0u8; 512];
        pe[..2].copy_from_slice(b"MZ");
        pe[60] = 128;
        pe[128..134].copy_from_slice(b"PE\0\0\x64\x86");
        fs::write(root.join("Moon Harbor.exe"), &pe)?;
        fs::write(runtime.join("Adobe AIR.dll"), pe)?;
        let stream = flash(&[1, 2, 3, 4])?;
        fs::write(root.join(MOVIE), &stream)?;
        fs::write(ext.join("library.swf"), stream)?;
        Ok(root)
    }

    #[test]
    fn renderers_are_independent_copies_with_one_title_and_no_verified_release() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().canonicalize()?;
        let direct = build(&base, false)?;
        let a = detect(&direct)?.unwrap();
        let software = build(&base, true)?;
        let b = detect(&software)?.unwrap();
        assert_eq!(a.title, "Moon Harbor");
        assert_eq!(a.title, b.title);
        assert_eq!(a.launcher, Some(direct.join("Moon Harbor.exe")));
        assert_eq!(b.launcher, Some(software.join("Moon Harbor.exe")));
        assert!(a.title_source.ends_with("· direct") && b.title_source.ends_with("· software"));
        assert!(a.fingerprint.is_some() && a.fingerprint != b.fingerprint);
        assert!(b.version.is_none() && a.version.is_none() && a.file_identity.title.is_none());
        assert_eq!(a.version_evidence[0]["version"], "213");
        assert_eq!(a.version_evidence[0]["confidence"], "probable");
        assert!(a.saves.is_empty() && b.saves.is_empty());
        Ok(())
    }

    #[test]
    fn refuses_conflicting_renderers_unsafe_fields_and_generic_app_descriptors() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = build(temp.path(), false)?;
        let good = xml("direct");
        for bad in [
            xml("cpu"),
            xml("gpu"),
            good.replace("213", "212"),
            good.replace("org.sample.MoonHarbor", "org.sample.Different"),
            good.replace("discrete", "integrated"),
            good.replace(MOVIE, "../padding.blob"),
            good.replace(VIBRATION, "org.example.Tool"),
            good.replace("android.permission.VIBRATE", "android.permission.INTERNET"),
            good.replace("<name>", "<name>another</name><name>"),
            good.replace(
                "<application ",
                r#"<!DOCTYPE application [<!ENTITY x SYSTEM "file:///not-read">]><application "#,
            ),
            good.replace("Moon Harbor", "&x;"),
            good.replace("Moon Harbor", "Installer"),
            good.repeat(2),
            " ".repeat(65537),
        ] {
            fs::write(root.join("META-INF/AIR/application.xml"), bad)?;
            assert!(detect(&root)?.is_none());
        }
        Ok(())
    }

    #[test]
    fn refuses_truncated_duplicate_or_insufficient_game_tables_and_ambiguous_launchers(
    ) -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = build(temp.path(), false)?;
        let good = flash(&[1, 2, 3, 4])?;
        for bad in [
            good[..15].to_vec(),
            flash(&[1, 2, 3, 1])?,
            flash(&[1, 2, 3])?,
            vec![255; 8],
        ] {
            fs::write(root.join(MOVIE), bad)?;
            assert!(detect(&root)?.is_none());
        }
        fs::write(root.join(MOVIE), good)?;
        fs::copy(root.join("Moon Harbor.exe"), root.join("Update.exe"))?;
        assert!(detect(&root)?.is_none());
        Ok(())
    }
}
