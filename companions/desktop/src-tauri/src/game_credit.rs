//! Optional hints for one open game. Credits are untrusted local text.
//! Never send them to the provider or mix them into the identity used by
//! the scanner. The same publisher may have made a sequel or another game.
use crate::{
    renpy::{directory, ordinary},
    Library,
};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

const LIMIT: u64 = 128 * 1024;

#[derive(Debug)]
pub(crate) struct Credit {
    pub name: String,
    pub source: &'static str,
    pub digest: String,
}

fn name(s: &str) -> Option<&str> {
    let s = s.trim();
    (s.len() <= 72
        && s.chars().filter(char::is_ascii_alphabetic).count() >= 3
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" _-.'&".contains(&b))
        && !s.contains("..")
        && !s.contains("  "))
    .then_some(s)
}

// A packaging runtime's license often names a different company. Require
// an explicit developer declaration as well as its matching credit line.
fn license(text: &str) -> Option<&str> {
    let mut declarations = text.lines().filter_map(|s| {
        s.trim()
            .strip_prefix("This product is developed by ")
            .or_else(|| s.trim().strip_prefix("This game is developed by "))
    });
    let line = declarations.next()?.trim_end_matches('.');
    let declared = name(line.split_once(" for ").map_or(line, |(v, _)| v))?;
    let (author, year) = text
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())?
        .rsplit_once(" - ")?;
    (declarations.next().is_none()
        && year.len() == 4
        && year.bytes().all(|b| b.is_ascii_digit())
        && author == declared)
        .then_some(declared)
}

// Require an exact project header and two different authorship roles.
// Contributors, translators and names in an acknowledgments list do not count.
fn roles<'a>(text: &'a str, title: &str) -> Option<&'a str> {
    let mut lines = text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("# "));
    let header = text.lines().map(str::trim).find(|s| !s.is_empty())?;
    if header != format!("# {title} credits file.") {
        return None;
    }
    let (mut writer, mut lead) = (None, None);
    while let Some(line) = lines.next() {
        match line {
            "== Story & Art ==" if writer.is_none() => {
                writer = Some(name(lines.next()?)?);
            }
            "== Programming & Development ==" if lead.is_none() => {
                lead = Some(name(lines.next()?.strip_suffix(" — Lead Programmer")?)?);
            }
            "== Story & Art ==" | "== Programming & Development ==" => return None,
            _ => {}
        }
    }
    writer.filter(|_| writer == lead)
}

fn read(path: &Path, title: &str) -> Option<Credit> {
    let mut found = None;
    for relative in ["LICENSE.txt", "game/credits.txt"] {
        let doc = path.join(relative);
        let metadata = match fs::symlink_metadata(&doc) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(v) => v,
            Err(_) => return None,
        };
        ordinary(&doc).ok()?;
        if !metadata.is_file() || metadata.len() > LIMIT {
            return None;
        }
        let mut bytes = Vec::new();
        fs::File::open(&doc)
            .ok()?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 != metadata.len() || bytes.contains(&0) {
            return None;
        }
        // A legacy license may use non-UTF-8 punctuation elsewhere. A
        // replacement character inside the name itself fails validation.
        let raw = String::from_utf8_lossy(&bytes);
        let text = raw.trim_start_matches('\u{feff}');
        let (source, author) = if relative == "LICENSE.txt" {
            ("Game license", license(text))
        } else {
            ("Game credits", roles(text, title))
        };
        if let Some(author) = author {
            if found.is_some() {
                return None;
            }
            found = Some(Credit {
                name: author.to_owned(),
                source,
                digest: format!("{:x}", Sha256::digest(&bytes)),
            });
        }
    }
    found
}

impl Credit {
    // One CamelCase component can explain a spelling difference. This is
    // only a prompt to check an alias. It never proves the alias by itself.
    pub(crate) fn possible_alias(&self, publisher: &str) -> bool {
        publisher.len() >= 3
            && publisher.bytes().all(|c| c.is_ascii_alphabetic())
            && publisher.ends_with(|c: char| c.is_ascii_lowercase())
            && self.name.strip_prefix(publisher).is_some_and(|rest| {
                rest.len() >= 3
                    && rest.starts_with(|c: char| c.is_ascii_uppercase())
                    && rest.bytes().all(|b| b.is_ascii_alphabetic())
            })
    }
}

impl Library {
    pub(crate) fn review_credit_file(&self, id: &str, title: &str) -> Option<Credit> {
        // Never hold a write transaction over a package file read.
        if !self.db.is_autocommit() || title.is_empty() {
            return None;
        }
        let (root, path): (String, String) = self
            .db
            .query_row(
                "SELECT i.root,i.path FROM installation i JOIN root r ON r.path=i.root
             JOIN observation o ON o.installation=i.id
             WHERE i.available=1 AND i.id=? AND json_extract(o.details,'$.engine')='Ren''Py'
               AND json_extract(o.details,'$.fileIdentity.title')=?
               AND json_array_length(o.details,'$.fileIdentity.conflictingTitles')=0",
                [id, title],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()??;
        let path = Path::new(&path);
        self.check_volume(&root, Some(path)).ok()?;
        if directory(path).ok()? != path
            || !path.starts_with(Path::new(&root))
            || path == Path::new(&root)
        {
            return None;
        }
        read(path, title)
    }

    pub(crate) fn show_review_credit(&self, entry: &mut Value) {
        let Some(id) = entry["id"].as_str() else {
            return;
        };
        let Some(title) = entry["details"]["fileIdentity"]["title"].as_str() else {
            return;
        };
        if !entry["f95Candidates"].as_array().is_some_and(|v| {
            v.iter()
                .any(|c| c["title"] == title && c["creator"].is_string())
        }) {
            return;
        }
        let Some(credit) = self.review_credit_file(id, title) else {
            return;
        };
        let title = title.to_owned();
        let limited = entry["f95Limited"] == true;
        for candidate in entry["f95Candidates"].as_array_mut().unwrap() {
            if candidate["title"] != title {
                continue;
            }
            let Some(author) = candidate["creator"].as_str() else {
                continue;
            };
            let clue = if credit.name == author {
                format!("{} names {}", credit.source, credit.name)
            } else if credit.possible_alias(author) {
                format!(
                    "{} names {} · check the developer alias",
                    credit.source, credit.name
                )
            } else {
                continue;
            };
            if let Some(clues) = candidate["clues"].as_array_mut() {
                clues.insert(0, json!(clue));
                if limited {
                    clues.push(json!("Search reached its result limit"))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_credits_require_the_game_and_matching_roles() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        fs::create_dir(path.join("game"))?;
        let doc = path.join("game/credits.txt");
        let text="# Moonlight credits file.\n== Story & Art ==\nBlueRabbit\n== Programming & Development ==\nBlueRabbit — Lead Programmer\nGreen — Audio\n";
        fs::write(&doc, text)?;
        let item = read(path, "Moonlight").unwrap();
        assert!(item.possible_alias("Blue"));
        assert!(!item.possible_alias("Blu"));
        assert!(!item.possible_alias("Rabbit"));
        assert!(read(path, "Moonlight 2").is_none());
        fs::write(&doc, text.replace("BlueRabbit —", "Green —"))?;
        assert!(read(path, "Moonlight").is_none());
        fs::write(&doc, vec![b'X'; LIMIT as usize + 1])?;
        assert!(read(path, "Moonlight").is_none());
        Ok(())
    }
    #[test]
    fn license_needs_two_exact_credits_even_for_legacy_encodings() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let doc = dir.path().join("LICENSE.txt");
        let body=b"Studio Green - 2018\r\nThis product is developed by Studio Green for entertainment.\r\n\x81";
        fs::write(&doc, body)?;
        assert_eq!(read(dir.path(), "Games").unwrap().name, "Studio Green");
        for txt in ["Studio Sky - 2020\nThis product is developed by Studio Green.",
            "Studio Sky - 2020\nThis product is developed by Studio Sky.\nThis game is developed by Tea.",
            "Runtime - 2024\nLicensing by Runtime", "This game is developed by Sky."]{
            fs::write(&doc,txt)?;
            assert!(read(dir.path(),"Games").is_none());
        }
        Ok(())
    }
}
