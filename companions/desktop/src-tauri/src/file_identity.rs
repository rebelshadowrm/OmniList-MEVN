use crate::{metadata, version_audit::StaticMetadata};
use regex::Regex;
use serde::Serialize;
use std::{collections::BTreeSet, sync::OnceLock};

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileIdentity {
    pub title: Option<String>,
    pub source: Option<&'static str>,
    pub creator: Option<String>,
    pub hints: Vec<String>,
    pub conflicting_titles: Vec<String>,
}

pub(super) fn meaningful(value: &str) -> bool {
    static GENERIC: OnceLock<Regex> = OnceLock::new();
    let key = metadata::identity_key(value);
    (3..=200).contains(&value.trim().len())
        && !value.chars().any(char::is_control)
        && !value.contains(['/', '\\'])
        && !GENERIC.get_or_init(|| Regex::new(r"^(?:(?:book|season|chapter|episode|part|volume|act|version|v|build)?(?:\d+|one|two|three|four|five|i|ii|iii)|thenewgame|newgame|mygame|game|gamename|project|untitled|renpy|unity|godotengine|launcher|defaultcompany)$").unwrap()).is_match(&key)
}

fn unique(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut keys = BTreeSet::new();
    values
        .into_iter()
        .filter(|value| meaningful(value) && keys.insert(metadata::identity_key(value)))
        .collect()
}

pub(super) fn from_title(title: &str, source: &'static str) -> FileIdentity {
    let declared = matches!(
        source,
        "Unity app.info"
            | "Electron package.json"
            | "Godot project.godot"
            | "RPG Maker System.json"
            | "TyranoScript window title"
            | "Unreal packaged project name"
            | "Ren'Py packaged build manifest"
            | "literal config.name"
            | "RPA options.rpy config.name"
            | "loose options.rpyc config.name"
            | "RPA options.rpyc config.name"
            | "RPA nested options.rpyc config.name"
            | "RPA gui.rpyc config.name"
    ) && meaningful(title);
    FileIdentity {
        title: declared.then(|| title.to_owned()),
        source: declared.then_some(source),
        ..FileIdentity::default()
    }
}

pub(super) fn renpy(
    title: &str,
    source: &'static str,
    local: StaticMetadata,
    packed: Option<&str>,
) -> FileIdentity {
    let mut identity = from_title(title, source);
    let mut names = unique(identity.title.iter().cloned().chain(local.identity_names));
    if names.len() > 1 {
        identity.title = None;
        identity.source = None;
        identity.conflicting_titles = names;
    } else if identity.title.is_none() {
        if let Some(name) = names.pop() {
            identity.title = Some(name);
            identity.source = Some("Ren'Py package config.name");
        } else {
            let mut window = unique(local.window_titles);
            if window.len() == 1 {
                identity.title = window.pop();
                identity.source = Some("Ren'Py config.window_title");
            } else {
                identity.conflicting_titles = window;
            }
        }
    }
    identity.hints = unique(local.build_names);
    let mut creators = local.creators;
    if let Some(source) = packed {
        creators.extend(credits(source));
    }
    let mut creators = unique(creators);
    if creators.len() == 1 {
        identity.creator = creators.pop();
    }
    identity
}

pub(super) fn credits(source: &str) -> BTreeSet<String> {
    static ABOUT: OnceLock<Regex> = OnceLock::new();
    static BY: OnceLock<Regex> = OnceLock::new();
    let about = ABOUT.get_or_init(|| Regex::new("(?m)^define[ \\t]+gui\\.about[ \\t]*=[ \\t]*_p\\(\\s*\"\"\"([^\"]{1,4096})\"\"\"\\s*\\)[ \\t]*$").unwrap());
    let by = BY.get_or_init(|| {
        Regex::new(
            r"(?i)^\s*(?:a game|game|created|developed|made) by ([^{}<>\[\]]{2,90}?)\s*[.!]?\s*$",
        )
        .unwrap()
    });
    about
        .captures_iter(source)
        .flat_map(|block| {
            let body = block.get(1).unwrap().as_str();
            body.lines()
                .filter_map(|line| by.captures(line).map(|m| m[1].trim().to_owned()))
        })
        .filter(|name| meaningful(name))
        .collect()
}
