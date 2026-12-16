use regex::Regex;
use serde_json::Value;
use std::{cmp::Ordering, fs, io::Read, path::Path, sync::OnceLock};

pub fn package(name: &str) -> Option<(String, String)> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let name = name
        .rsplit_once('.')
        .filter(|(_, ext)| {
            ["app", "exe", "zip", "rar", "7z", "sh"]
                .iter()
                .any(|suffix| ext.eq_ignore_ascii_case(suffix))
        })
        .map_or(name, |(stem, _)| stem);
    let pattern = PATTERN.get_or_init(|| {
        Regex::new(
            r"(?ix)
            ^ (.+?) [-_\s]+ (?:version[-_\s]+)?
            ((?: chapters?[-_\s]*[0-9]+(?:\.[0-9]+)*(?:-[0-9]+)?
               | ch(?:p\.)?[-_\s]*[0-9]+(?:\.[0-9]+)*
               | v?[0-9]+(?:\.[0-9]+)+(?:r[0-9]{1,4}|[a-z]{1,4}|\.[a-z]{1,4})?
            )(?:[-_\s]+(?:public|patreon|beta|demo|final))?)
            (?:[-_\s]+(?:extended[-_\s]+supporter | extras(?:\s*\+\s*walkthrough)? | walkthrough))*
            (?:[-_\s]+(?:pc|win(?:dows)?(?:64)?|linux|mac(?:os)?|x64))* $",
        )
        .unwrap()
    });
    let captures = pattern.captures(name)?;
    let title = captures[1].replace('_', " ");
    let raw = &captures[2];
    let version = raw
        .strip_prefix('v')
        .or_else(|| raw.strip_prefix('V'))
        .unwrap_or(raw)
        .replace('_', " ");
    Some((title, version))
}

pub fn identity_key(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

pub(super) fn part_markers(value: &str) -> impl Iterator<Item = String> + '_ {
    static PART: OnceLock<Regex> = OnceLock::new();
    let pattern = PART.get_or_init(|| Regex::new(
        r"(?i)\b(?:chapter|chp\.?|episode|season|part)[-_ .]*\d+(?:[.-]\d+)*|\b(?:prologue|epilogue)\b"
    ).unwrap());
    pattern.find_iter(value).map(|m| identity_key(m.as_str()))
}

pub fn trusted_version(details: &Value) -> bool {
    matches!(
        details["versionConfidence"].as_str(),
        Some("verified" | "manual")
    ) || (details["versionConfidence"].is_null()
        && details["versionSource"] == "literal config.version")
}

pub fn compare(left: &str, right: &str) -> Option<Ordering> {
    fn key(s: &str) -> Option<(Vec<u32>, Option<u8>)> {
        let s = s.strip_prefix('v').unwrap_or(s);
        let end = s.bytes().last()?;
        let (digits, letter) = if end.is_ascii_lowercase() {
            (&s[..s.len() - 1], Some(end))
        } else {
            (s, None)
        };
        let mut digits = digits
            .split('.')
            .map(str::parse)
            .collect::<Result<Vec<u32>, _>>()
            .ok()?;
        if digits.len() < 2 {
            return None;
        }
        while digits.len() > 2 && digits.last() == Some(&0) {
            digits.pop();
        }
        Some((digits, letter))
    }
    if left == right {
        return Some(Ordering::Equal);
    }
    let (a, al) = key(left)?;
    let (b, bl) = key(right)?;
    if al.is_some() != bl.is_some() {
        return None;
    }
    Some((a, al).cmp(&(b, bl)))
}

pub fn log_version(root: &Path) -> Option<String> {
    let path = root.join("log.txt");
    super::ordinary(&path).ok()?;
    let mut source = String::new();
    fs::File::open(path)
        .ok()?
        .take(32 * 1024)
        .read_to_string(&mut source)
        .ok()?;
    source.lines().find_map(|line| {
        let text = line.trim().strip_prefix("Game version:")?.trim();
        (!text.is_empty() && text.len() <= 120).then(|| text.to_owned())
    })
}
