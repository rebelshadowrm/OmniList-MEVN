//! A title declared by the game is sometimes a short form. A unique search
//! for that declaration can corroborate one of two narrow spellings. This
//! function only derives a candidate label. No id, score or path leaves here.
use super::*;
use regex::Regex;
use std::sync::OnceLock;

pub(crate) const ARTICLE: &str =
    "Declared title, matching project, build, launcher and unique title search";
pub(crate) const NAMED: &str =
    "Published package name, declared title, project, initials and unique title search";

fn ordinary_words(value: &str) -> bool {
    static WORDS: OnceLock<Regex> = OnceLock::new();
    let label =
        WORDS.get_or_init(|| Regex::new(r"^[A-Za-z]{3,32}(?: [A-Za-z]{3,32}){1,3}$").unwrap());
    let reserved = [
        "demo",
        "part",
        "parts",
        "season",
        "game",
        "games",
        "chapter",
        "epilogue",
        "prologue",
        "episode",
        "episodes",
        "version",
        "edition",
        "build",
        "project",
        "default",
        "test",
        "untitled",
        "unknown",
        "launcher",
        "renpy",
        "standalone",
        "update",
        "bonus",
        "special",
        "remake",
        "remastered",
        "extended",
        "final",
        "deluxe",
        "plus",
        "dlc",
        "prequel",
        "sequel",
        "alpha",
        "beta",
        "trial",
        "week",
        "volume",
        "book",
        "one",
        "two",
        "three",
        "four",
        "five",
        "six",
        "seven",
        "eight",
        "nine",
        "ten",
    ];
    label.is_match(value)
        && value.split(' ').all(|word| {
            let word = word.to_ascii_lowercase();
            !reserved.contains(&word.as_str()) && !word.chars().all(|c| "ivxlcdm".contains(c))
        })
}

pub(crate) fn proposed(
    details: &Value,
    folder: &str,
    launcher: Option<&str>,
    version: Option<&str>,
) -> Option<(String, &'static str)> {
    let file = &details["fileIdentity"];
    let declared = file["title"].as_str()?;
    let key = crate::metadata::identity_key(declared);
    if details["engine"] != "Ren'Py"
        || !file["conflictingTitles"].as_array()?.is_empty()
        || !matches!(
            (
                file["source"].as_str()?,
                details["namespaceSource"].as_str()?,
                details["versionSource"].as_str()?
            ),
            (
                "literal config.name",
                "loose Ren’Py script",
                "literal config.version"
            ) | (
                "RPA options.rpy config.name",
                "RPA options.rpy",
                "RPA options.rpy config.version"
            )
        )
        || details["versionConfidence"] != "verified"
        || key.len() < 8
        || !ordinary_words(declared)
        || !crate::file_identity::meaningful(declared)
        || details["fingerprint"].as_str()?.is_empty()
    {
        return None;
    }
    let (project, stamp) = details["namespace"].as_str()?.rsplit_once('-')?;
    if project.is_empty()
        || !project.bytes().all(|v| v.is_ascii_alphabetic())
        || !project.eq_ignore_ascii_case(&key)
        || stamp.len() != 10
        || !stamp.bytes().all(|v| v.is_ascii_digit())
        || !(1_100_000_000..=2_999_999_999).contains(&stamp.parse::<u32>().ok()?)
    {
        return None;
    }
    let version = version?;
    static RELEASE: OnceLock<Regex> = OnceLock::new();
    if !RELEASE
        .get_or_init(|| Regex::new(r"^\d{1,3}(?:\.\d{1,4}){1,3}$").unwrap())
        .is_match(version)
    {
        return None;
    }
    let evidence = details["versionEvidence"].as_array()?;
    if !evidence
        .iter()
        .any(|d| d["source"] == details["versionSource"] && d["confidence"] == "verified")
        || evidence.iter().any(|d| d["version"] != version)
    {
        return None;
    }
    let dir = Path::new(folder);
    let exe = Path::new(launcher?);
    if exe.parent()? != dir
        || !exe.extension()?.to_str()?.eq_ignore_ascii_case("exe")
        || !matches!(details["launchers"].as_array()?.as_slice(), [p] if Path::new(p.as_str()?)==exe)
    {
        return None;
    }
    let stem = exe.file_stem()?.to_str()?;
    let [hint] = file["hints"].as_array()?.as_slice() else {
        return None;
    };
    if hint.as_str()? != stem {
        return None;
    }
    // Require the same authored version as a distinct suffix. Never strip a
    // bare number, a subtitle, an episode, an edition or a developer credit.
    let packaged = dir.file_name()?.to_str()?;
    let base = packaged
        .strip_suffix("-pc")
        .or_else(|| packaged.strip_suffix("-win"))
        .unwrap_or(packaged)
        .strip_suffix(version)?
        .strip_suffix('-')?;
    if key.len() >= 10
        && stem.eq_ignore_ascii_case(&key)
        && base == stem
        && !matches!(
            declared.split(' ').next()?.to_ascii_lowercase().as_str(),
            "the" | "my" | "our" | "new"
        )
    {
        return Some((format!("The {declared}"), ARTICLE));
    }
    // A possessive two-word character name must be present *in full* in
    // the package, including punctuation. Both independent build names
    // must be the exact initials of the complete title, never the suffix.
    let lead = base.strip_suffix(declared)?.strip_suffix("'s ")?;
    static NAME: OnceLock<Regex> = OnceLock::new();
    if !NAME
        .get_or_init(|| Regex::new(r"^[A-Z][a-z]{2,24} (?:[A-Z]')?[A-Z][a-z]{2,24}$").unwrap())
        .is_match(lead)
        || !ordinary_words(&lead.replace('\'', ""))
        || base.len() < 19
        || !declared
            .split(' ')
            .all(|w| w.as_bytes()[0].is_ascii_uppercase())
    {
        return None;
    }
    let code: String = base
        .split(' ')
        .filter_map(|part| part.chars().next())
        .collect();
    (stem == code && code.len() >= 4).then(|| (base.to_owned(), NAMED))
}
