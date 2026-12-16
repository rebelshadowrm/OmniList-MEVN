use crate::{Library, Result};
use anyhow::{ensure, Context};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Thread {
    id: String,
    title: String,
    creator: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub term: String,
    pub field: String,
    pub pages: usize,
    pub results: usize,
    pub limited: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    FileTitleMatch,
    FilenameMatch,
    BundledThread,
    NoTitleCandidate,
    MissingFileTitle,
    ConflictingFileTitles,
    ConflictingBundledThreads,
    CompetingThreads,
    ConflictingTieEvidence,
    DifferentNamedPart,
    SearchLimited,
    LookupIncomplete,
    ScanRequired,
    NotSearched,
    ChangedSinceLookup,
    RecordedLink,
    ConflictingRecordedLinks,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decision {
    thread: Option<Thread>,
    reason: Reason,
    candidates: Vec<Thread>,
    queries: Vec<Query>,
    failure: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub installation: String,
    pub evidence: String,
    pub path: String,
    root: String,
    title: String,
    version: Option<String>,
    launcher_stem: Option<String>,
    catalog_title_hint: Option<String>,
    title_source: Option<String>,
    file_identity: Value,
}

#[derive(Serialize)]
pub struct CoverWork {
    pub thread: String,
    title: String,
}

pub fn public_thread(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 16
        && !id.starts_with('0')
        && id.bytes().all(|b| b.is_ascii_digit())
}

fn key(path: &str, title: &str, launcher: Option<&str>, details: &Value) -> Result<String> {
    let fields = json!([
        path,
        title,
        launcher,
        details["engine"],
        details["catalogTitleHint"],
        details["fileIdentity"],
        // A launcher-only identity is weaker and benefits from the file fingerprint.
        if details["fileIdentity"]["title"].is_null() {
            &details["fingerprint"]
        } else {
            &Value::Null
        },
    ]);
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&fields)?)
    ))
}

impl Decision {
    pub fn accepted_thread(&self) -> Option<&str> {
        self.thread.as_ref().map(|thread| thread.id.as_str())
    }

    fn validate(&self) -> Result<()> {
        let accepted = matches!(
            self.reason,
            Reason::FileTitleMatch | Reason::FilenameMatch | Reason::BundledThread
        );
        ensure!(
            self.thread.is_some() == accepted
                && self.candidates.len() <= 30
                && self.queries.len() <= 8
                && self
                    .thread
                    .iter()
                    .chain(&self.candidates)
                    .all(|thread| public_thread(&thread.id)
                        && !thread.title.trim().is_empty()
                        && thread.title.len() <= 1600
                        && thread.creator.len() <= 1000)
                && self.queries.iter().all(|query| query.term.len() <= 400
                    && matches!(query.field.as_str(), "search" | "creator")
                    && query.pages <= 5),
            "Invalid result from the F95 connector"
        );
        Ok(())
    }
}

struct Row {
    install: Installation,
    media: String,
    engine: Value,
    display_version: Option<String>,
    previous: Option<(String, Decision)>,
    saved: Vec<String>,
}

impl Row {
    fn current(&self) -> Option<&Decision> {
        self.previous.as_ref().and_then(|(evidence, decision)| {
            (evidence == &self.install.evidence).then_some(decision)
        })
    }
}

impl Library {
    pub(super) fn f95_cover_queue(&self) -> Result<Vec<CoverWork>> {
        let mut by_media: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut refs = self.db.prepare(
            "SELECT p.media_id,p.external_id,m.title FROM provider_ref p JOIN media m ON m.id=p.media_id
             WHERE p.domain='GAME' AND lower(p.provider)='f95'",
        )?;
        for row in refs.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })? {
            let (media, thread, title) = row?;
            if public_thread(&thread) {
                by_media.entry(media).or_default().insert(thread, title);
            }
        }
        for row in self.f95_rows()? {
            if row.saved.is_empty() {
                if let Some(thread) = row.current().and_then(|decision| decision.thread.as_ref()) {
                    by_media
                        .entry(row.media.clone())
                        .or_default()
                        .insert(thread.id.clone(), thread.title.clone());
                }
            }
        }
        let mut titles = BTreeMap::new();
        for threads in by_media.into_values().filter(|refs| refs.len() == 1) {
            titles.extend(threads);
        }
        let fresh = self.strings(
            "SELECT thread FROM f95_thumbnail
             WHERE checked >= unixepoch() - CASE WHEN data IS NULL THEN 86400 ELSE 2592000 END",
            [],
        )?;
        for id in fresh {
            titles.remove(&id);
        }
        Ok(titles
            .into_iter()
            .map(|(thread, title)| CoverWork { thread, title })
            .collect())
    }

    pub(super) fn f95_media_thread(&self, media: &str) -> Result<Option<String>> {
        let recorded = self.strings(
            "SELECT DISTINCT external_id FROM provider_ref
             WHERE media_id=? AND domain='GAME' AND lower(provider)='f95'",
            [media],
        )?;
        if !recorded.is_empty() {
            return Ok(match recorded.as_slice() {
                [only] if public_thread(only) => Some(only.clone()),
                _ => None,
            });
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT json_extract(r.decision,'$.thread.id'),r.evidence,i.path,i.title,i.launcher,o.details
             FROM installation i JOIN f95_lookup r ON r.installation=i.id
             JOIN observation o ON o.installation=i.id
             WHERE i.media_id=? AND i.available=1 AND json_type(r.decision,'$.thread')='object'
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation x WHERE x.installation=i.id)",
        )?;
        let mut rows = stmt.query([media])?;
        let mut thread = None;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let evidence: String = row.get(1)?;
            let path: String = row.get(2)?;
            let title: String = row.get(3)?;
            let launcher: Option<String> = row.get(4)?;
            let raw: String = row.get(5)?;
            if !public_thread(&id)
                || key(
                    &path,
                    &title,
                    launcher.as_deref(),
                    &serde_json::from_str(&raw)?,
                )? != evidence
            {
                continue;
            }
            if thread.as_ref().is_some_and(|existing| existing != &id) {
                return Ok(None);
            }
            thread = Some(id);
        }
        Ok(thread)
    }

    fn f95_rows(&self) -> Result<Vec<Row>> {
        let mut stored = self.db.prepare(
            "SELECT DISTINCT media_id,external_id FROM provider_ref WHERE domain='GAME' AND lower(provider)='f95' ORDER BY external_id",
        )?;
        let mut links: HashMap<String, Vec<String>> = HashMap::new();
        for row in stored.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (media, thread) = row?;
            if public_thread(&thread) {
                links.entry(media).or_default().push(thread);
            }
        }
        let mut installed = self.db.prepare(
            "SELECT i.id,i.media_id,i.path,i.root,i.title,i.version,i.launcher,o.details,p.version,d.evidence,d.decision
             FROM installation i LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN f95_lookup d ON d.installation=i.id
             WHERE i.available=1
             AND NOT EXISTS (SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS (SELECT 1 FROM removed_installation r WHERE r.installation=i.id) ORDER BY i.path,i.id",
        )?;
        let mut result = Vec::new();
        let mut rows = installed.query([])?;
        while let Some(row) = rows.next()? {
            let media: String = row.get(1)?;
            let path: String = row.get(2)?;
            let title: String = row.get(4)?;
            let version: Option<String> = row.get(5)?;
            let launcher: Option<String> = row.get(6)?;
            let details = row
                .get::<_, Option<String>>(7)?
                .map(|v| serde_json::from_str::<Value>(&v))
                .transpose()?
                .unwrap_or_default();
            let saved = links.get(&media).cloned().unwrap_or_default();
            let previous = row
                .get::<_, Option<String>>(9)?
                .zip(row.get::<_, Option<String>>(10)?)
                .map(|(evidence, body)| -> Result<_> {
                    Ok((evidence, serde_json::from_str(&body)?))
                })
                .transpose()?;
            result.push(Row {
                install: Installation {
                    installation: row.get(0)?,
                    evidence: key(&path, &title, launcher.as_deref(), &details)?,
                    path,
                    root: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    title,
                    version: version.clone(),
                    launcher_stem: launcher
                        .as_deref()
                        .and_then(|p| Path::new(p).file_stem())
                        .and_then(|v| v.to_str())
                        .map(str::to_owned),
                    catalog_title_hint: details["catalogTitleHint"].as_str().map(str::to_owned),
                    title_source: details["titleSource"].as_str().map(str::to_owned),
                    file_identity: details["fileIdentity"].clone(),
                },
                media,
                engine: details["engine"].clone(),
                display_version: row.get::<_, Option<String>>(8)?.or(version),
                previous,
                saved,
            });
        }
        Ok(result)
    }

    pub(super) fn f95_discovery(&self) -> Result<Value> {
        let rows: Vec<_> = self.f95_rows()?.into_iter().map(|row| {
            let install = &row.install;
            let decision = row.current();
            let reason = match row.saved.as_slice() {
                [_] => Reason::RecordedLink,
                [_, ..] => Reason::ConflictingRecordedLinks,
                [] if install.file_identity.is_null() => Reason::ScanRequired,
                [] if decision.is_some() => decision.unwrap().reason,
                [] if row.previous.is_some() => Reason::ChangedSinceLookup,
                [] => Reason::NotSearched,
            };
            json!({
                "installation":install.installation, "media":row.media, "path":install.path,
                "title":install.file_identity["title"].as_str().unwrap_or(&install.title),
                "version":row.display_version, "engine":row.engine, "fileIdentity":install.file_identity,
                "thread":decision.filter(|_| row.saved.is_empty()).and_then(|d| d.thread.as_ref()),
                "savedThread":match row.saved.as_slice() { [id] => Some(id), _ => None },
                "recordedChoices":row.saved, "reason":reason,
                "candidates":decision.map_or(&[][..], |d| &d.candidates),
                "queries":decision.map_or(&[][..], |d| &d.queries),
                "failure":decision.and_then(|d| d.failure.as_deref()),
            })
        }).collect();
        Ok(json!({"rows":rows}))
    }

    pub(super) fn f95_queue(&self, retry: bool) -> Result<Vec<Installation>> {
        Ok(self
            .f95_rows()?
            .into_iter()
            .filter(|row| row.saved.is_empty() && !row.install.file_identity.is_null())
            .filter(|row| {
                row.current().is_none_or(|decision| {
                    decision.thread.is_none()
                        && (retry || decision.reason == Reason::LookupIncomplete)
                })
            })
            .map(|row| row.install)
            .collect())
    }

    pub(super) fn f95_record(
        &mut self,
        id: &str,
        evidence: &str,
        decision: &Decision,
    ) -> Result<bool> {
        decision.validate()?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: Option<(String, String, Option<String>, String)> = tx.query_row(
            "SELECT i.path,i.title,i.launcher,o.details FROM installation i
             JOIN observation o ON o.installation=i.id WHERE i.id=? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id AND p.domain='GAME' AND lower(p.provider)='f95')",
            [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).optional()?;
        let Some((path, title, launcher, details)) = current else {
            return Ok(false);
        };
        if key(
            &path,
            &title,
            launcher.as_deref(),
            &serde_json::from_str(&details)?,
        )? != evidence
        {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO f95_lookup(installation,evidence,decision) VALUES(?,?,?)
             ON CONFLICT(installation) DO UPDATE SET evidence=excluded.evidence,decision=excluded.decision",
            params![id, evidence, serde_json::to_string(decision)?],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub(super) fn f95_entry(
        &self,
        id: &str,
        path: &str,
        title: &str,
        launcher: Option<&str>,
        details: &Value,
    ) -> Result<Option<Value>> {
        let evidence = key(path, title, launcher, details)?;
        self.db.query_row(
            "SELECT json_extract(decision,'$.thread') FROM f95_lookup WHERE installation=? AND evidence=?
             AND json_type(decision,'$.thread')='object'
             AND NOT EXISTS (SELECT 1 FROM installation i JOIN provider_ref p ON p.media_id=i.media_id
                             WHERE i.id=? AND p.domain='GAME' AND lower(p.provider)='f95')",
            params![id, evidence, id], |row| row.get::<_, String>(0),
        ).optional()?.map(|body| serde_json::from_str(&body).context("Invalid saved F95 link")).transpose()
    }
}
