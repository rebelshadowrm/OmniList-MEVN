use crate::{Library, Result};
use anyhow::{ensure, Context};
use rusqlite::{params, OptionalExtension};
mod public_listing;
pub(crate) use public_listing::package as check_review_package;
pub(crate) const DIFFERENT_LISTING: &str = "The provider title or creator changed. Check the ID manually.";
mod retry;
pub(crate) mod declared;
#[cfg(test)]
pub(crate) mod tests;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::Path,
};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Thread {
    id: String,
    title: String,
    creator: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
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
    ConfirmedThread,
    NoTitleCandidate,
    ForumSuggestions,
    SimilarTitles,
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
    // Set only on a local review projection. An external response cannot
    // assert this field or turn a separate ID review into a search receipt.
    #[serde(skip)]
    reference_id: Option<String>,
    thread: Option<Thread>,
    reason: Reason,
    candidates: Vec<Thread>,
    queries: Vec<Query>,
    failure: Option<String>,
    // Local, transient worker protocol. These do not become part of a
    // public game, its identity, or the reviewable stored lookup.
    #[serde(default,skip_serializing)]
    lookup_stamp: Option<String>,
    #[serde(default,skip_serializing)]
    reply_receipt: Option<String>,
    #[serde(default,skip_serializing)]
    retry_after: Option<i64>,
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
    #[serde(skip_serializing_if="Option::is_none")]
    project_prefix: Option<&'static str>,
    #[serde(skip_serializing_if="Option::is_none")]
    declaration_alias: Option<String>,
    #[serde(skip_serializing_if="Option::is_none")]
    declaration_candidates: Option<Value>,
    cache_replay: bool,
    #[serde(skip_serializing_if="Option::is_none")]
    lookup_stamp: Option<String>,
    #[serde(skip_serializing_if="Option::is_none")]
    reply_receipt: Option<String>,
}

#[derive(Serialize)]
pub struct CoverWork {
    pub thread: String,
    title: String,
}

pub fn public_thread(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 15
        && !id.starts_with('0')
        && id.bytes().all(|b| b.is_ascii_digit())
}

// A verified VNDB page stays linked while an installed copy is checked for
// its missing F95 source. A title or an unverified source claim is insufficient.
pub(super) fn vndb_only(value: &Value) -> bool {
    value["savedWorkRevision"] == 1
        && value["visibility"] == "public"
        && value["media"]["provisional"] != true
        && crate::companion::verified_game_refs(value).any(|(p, _)| p == "VNDB")
        && value["verifiedProviders"]
            .as_array()
            .is_some_and(|p| p.len() == 1 && p[0] == "VNDB")
        && value["media"]["externalRefs"]
            .as_array()
            .is_some_and(|refs| refs.len() == 1 && refs[0]["provider"] == "VNDB")
        && !crate::companion::verified_game_refs(value).any(|(p, _)| p == "F95")
}

/// Accept recoverable thread URLs only. A related host, redirect, mirror, or
/// unrelated thread in a returned interest must never reach the shell.
pub fn return_link(id: &str, input: &str) -> Option<String> {
    let (provider, actual) = crate::catalog_resolve::reference_url(input)?;
    if provider != "F95" || actual != id || !public_thread(id) {
        return None;
    }
    let mut url = reqwest::Url::parse(input).ok()?;
    if !matches!(url.host_str()?, "f95zone.to" | "www.f95zone.to" | "f95zone.com" | "www.f95zone.com") {
        return None;
    }
    let mut segments = url.path().trim_end_matches('/').strip_prefix("/threads/")?.split('/');
    segments.next()?;
    if let Some(suffix) = segments.next() {
        if !suffix.strip_prefix("page-").is_some_and(public_thread) || segments.next().is_some() {
            return None;
        }
    }
    if url.fragment().is_some_and(|part| !part.strip_prefix("post-").is_some_and(public_thread))
        || url.query_pairs().any(|(key, value)| !matches!(&*key, "page" | "post") || !public_thread(&value)) {
        return None;
    }
    url.set_scheme("https").ok()?;
    Some(url.into())
}

pub(super) fn key(path: &str, title: &str, launcher: Option<&str>, details: &Value) -> Result<String> {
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

impl Installation {
    fn review_keys(&self) -> BTreeSet<String> {
        crate::desktop_scope::review_keys(&self.title, &self.file_identity, &self.path)
    }
}

impl Decision {
    // Count plausible choices, not every keyword hit returned by the forum.
    // Keep all the other results available in the expanded comparison.
    fn choices(&self, install: &Installation) -> BTreeSet<&str> {
        let mut ids = BTreeSet::new();
        if let Some(winner) = &self.thread { ids.insert(winner.id.as_str()); }
        if let Some(reference) = self.reference() { ids.insert(reference.id.as_str()); }
        let mut keys = install.review_keys();
        if let Some(winner) = &self.thread {
            keys.insert(crate::metadata::identity_key(&winner.title));
        }
        for candidate in &self.candidates {
            if keys.contains(&crate::metadata::identity_key(&candidate.title)) {
                ids.insert(&candidate.id);
            }
        }
        if ids.is_empty() {
            let credit = install.file_identity["creator"].as_str().map(crate::metadata::identity_key);
            for item in &self.candidates {
                let subtitle = item.title.split([':', '–', '—', '/']).flat_map(|part| part.split(" - "));
                let same_creator = item.creator.split('/').any(|name| credit.as_ref().is_some_and(|key|
                    key.len() >= 5 && crate::metadata::identity_key(name) == *key));
                if same_creator || subtitle.map(crate::metadata::identity_key)
                    .any(|part| part.len() >= 7 && keys.contains(&part)) {
                    ids.insert(item.id.as_str());
                }
            }
        }
        if (ids.is_empty() && !matches!(self.reason,Reason::NoTitleCandidate | Reason::SearchLimited))
            || matches!(self.reason,Reason::ConflictingTieEvidence) {
            ids.extend(self.candidates.iter().map(|c| c.id.as_str()));
        }
        ids
    }

    pub(super) fn by_id(&self, id: &str) -> bool {
        self.reference_id.as_deref()==Some(id)
    }

    fn reference(&self) -> Option<&Thread> {
        let id = self.reference_id.as_deref()?;
        self.candidates.iter().find(|item| item.id == id)
    }

    // The connector sometimes omits the winner from the alternatives.
    // Include it once on unresolved detail views only.
    fn review_list(&self) -> Vec<Value> {
        if matches!(self.reason, Reason::ConfirmedThread | Reason::BundledThread | Reason::RecordedLink) {
            return vec![];
        }
        let mut seen = BTreeSet::new();
        self.thread.iter().chain(&self.candidates)
            .filter(|t| seen.insert(t.id.as_str()))
            .map(|t| {
                let mut entry = json!({"id":t.id,"title":t.title,"creator":t.creator});
                if self.by_id(&t.id) { entry["byId"] = json!(true); }
                entry
            })
            .collect()
    }

    // A capped search can still contain a useful full-title hit. Keep this
    // separate from the thread of a saved suggestion and every signing path.
    // No fuzzy stripping of parts, series numbers or editions here.
    fn partial_hit<'a>(&'a self, install:&Installation) -> Option<&'a Thread> {
        if self.reason!=Reason::SearchLimited || self.thread.is_some() || self.failure.is_some()
            || !self.queries.iter().any(|q|q.limited) {return None}
        let files=&install.file_identity;
        if !files["conflictingTitles"].as_array()?.is_empty(){return None}
        let declared=files["title"].as_str();
        let name=declared.unwrap_or(&install.title);
        let key=crate::metadata::identity_key(name);
        if key.chars().count()<4 || !crate::file_identity::meaningful(name) {return None}
        if declared.is_none() && !install.launcher_stem.as_deref().is_some_and(|v|
            crate::metadata::identity_key(v)==key) {return None}
        let mut hits=self.candidates.iter().filter(|c|crate::metadata::identity_key(&c.title)==key);
        let item=hits.next()?;
        (public_thread(&item.id) && !item.creator.trim().is_empty() && hits.next().is_none()).then_some(item)
    }

    pub fn accepted_thread(&self) -> Option<&str> {
        self.thread.as_ref().map(|thread| thread.id.as_str())
    }

    pub(crate) fn validate(&self) -> Result<()> {
        let accepted = matches!(
            self.reason,
            Reason::FileTitleMatch | Reason::FilenameMatch | Reason::BundledThread
        );
        ensure!(
            self.thread.is_some() == accepted
                && self.lookup_stamp.as_ref().is_none_or(|s| s=="new" || s=="revision" ||
                    (s.len()==64 && s.bytes().all(|b|b.is_ascii_hexdigit())))
                && self.reply_receipt.as_ref().is_none_or(|s| uuid::Uuid::parse_str(s).is_ok())
                && self.retry_after.is_none_or(|n|n>=0 && self.failure.is_some())
                && self.candidates.len() <= 30
                && self.queries.len() <= 12
                && self
                    .thread
                    .iter()
                    .chain(&self.candidates)
                    .all(|thread| public_thread(&thread.id)
                        && !thread.title.trim().is_empty()
                        && thread.title.len() <= 1600
                        && thread.creator.len() <= 1000
                        && thread.tags.len() <= 48
                        && thread.tags.iter().all(|tag| tag.len() <= 120))
                && self.queries.iter().all(|query| query.term.len() <= 400
                    && matches!(query.field.as_str(), "search" | "creator" | "first_words" | "catalogue" | "keyword" | "variant" | "thread" | "forum")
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
    // Only a confirmation tied to this exact observation or an explicit thread
    // bundled with the game is strong enough for automatic account matching.
    pub(super) fn exact_installation_threads(&self) -> Result<BTreeMap<String, String>> {
        let mut accepted = BTreeMap::new();
        for row in self.f95_rows_with_history(true)? {
            let Some(decision) = row.current().filter(|d| {
                !row.install.file_identity.is_null()
                    && matches!(d.reason, Reason::ConfirmedThread | Reason::BundledThread)
            }) else {
                continue;
            };
            if let Some(id) = decision.accepted_thread().filter(|id| public_thread(id)) {
                accepted.insert(row.install.installation.clone(), id.to_owned());
            }
        }
        Ok(accepted)
    }

    pub(super) fn f95_cover_queue(&self) -> Result<Vec<CoverWork>> {
        self.pending_covers(&BTreeSet::new())
    }

    pub(super) fn pending_covers(&self, retry: &BTreeSet<String>) -> Result<Vec<CoverWork>> {
        self.cover_candidates(retry, self.account_cover_threads(None)?)
    }

    pub(super) fn cover_candidates(
        &self,
        retry: &BTreeSet<String>,
        verified_threads: Vec<(String, String, String)>,
    ) -> Result<Vec<CoverWork>> {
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
        let mut verified: BTreeMap<String, BTreeMap<String,String>> = BTreeMap::new();
        for (media, thread, title) in verified_threads {
            verified.entry(media).or_default().insert(thread, title);
        }
        // A verified account thread takes precedence over a local suggestion.
        // Download these first so a linked page needn't wait for every title search.
        let account: BTreeSet<_> = verified.values().filter(|refs| refs.len() == 1)
            .flat_map(|refs| refs.keys().cloned()).collect();
        by_media.extend(verified);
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
            if !retry.contains(&id) {
                titles.remove(&id);
            }
        }
        for id in self.staged_cover_ids() {
            titles.remove(&id);
        }
        let mut queue: Vec<_> = titles
            .into_iter()
            .map(|(thread, title)| CoverWork { thread, title })
            .collect();
        queue.sort_by_key(|item| (!account.contains(&item.thread), !retry.contains(&item.thread)));
        Ok(queue)
    }

    pub(super) fn f95_media_thread(&self, media: &str) -> Result<Option<String>> {
        self.single_media_thread(media, false)
    }

    // Artwork can preview a local suggestion. Sync, inventory, review and
    // account actions can only consume an actual confirmed or bundled ID.
    pub(super) fn f95_cover_hint(&self, media: &str) -> Result<Option<String>> {
        self.single_media_thread(media, true)
    }

    fn single_media_thread(&self, media:&str, for_artwork:bool) -> Result<Option<String>> {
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
            "SELECT i.path,i.title,i.launcher,o.details,
                    json_extract(r.decision,'$.thread.id'),r.evidence,json_extract(c.thread,'$.id'),c.evidence
             FROM installation i
             JOIN observation o ON o.installation=i.id
             LEFT JOIN f95_lookup r ON r.installation=i.id
                AND (json_extract(r.decision,'$.reason')='bundled_thread' OR
                    (?2 AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate b
                     WHERE b.installation=i.id AND b.approved=0)))
             LEFT JOIN f95_confirmation c ON c.installation=i.id AND NOT EXISTS (
                 SELECT 1 FROM desktop_link_candidate b WHERE b.installation=c.installation
                 AND b.evidence=c.evidence AND b.approved=1 AND json_type(o.details,'$.fileIdentity.title') IS NOT 'text'
                 AND b.fingerprint IS NOT coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'),'stamp:'||json_extract(o.details,'$.installStamp')))
             WHERE i.media_id=?1 AND i.available=1
             AND (c.thread IS NOT NULL OR json_type(r.decision,'$.thread')='object')
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation x WHERE x.installation=i.id)",
        )?;
        let mut rows = stmt.query(params![media,for_artwork])?;
        let mut thread = None;
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            let title: String = row.get(1)?;
            let launcher: Option<String> = row.get(2)?;
            let raw: String = row.get(3)?;
            let current = key(
                &path,
                &title,
                launcher.as_deref(),
                &serde_json::from_str(&raw)?,
            )?;
            let id = if row.get::<_, Option<String>>(7)?.as_ref() == Some(&current) {
                row.get::<_, Option<String>>(6)?
            } else if row.get::<_, Option<String>>(5)?.as_ref() == Some(&current) {
                row.get::<_, Option<String>>(4)?
            } else {
                None
            };
            let Some(id) = id.filter(|v| public_thread(v)) else {
                continue;
            };
            if thread.as_ref().is_some_and(|existing| existing != &id) {
                return Ok(None);
            }
            thread = Some(id);
        }
        Ok(thread)
    }

    fn f95_rows(&self) -> Result<Vec<Row>> {
        self.f95_rows_with_history(false)
    }

    fn f95_rows_with_history(&self, with_history: bool) -> Result<Vec<Row>> {
        self.f95_scoped_rows(with_history, None)
    }

    // Review all copies of the selected games together, without decoding
    // unrelated observations and provider payloads. None means the full queue.
    fn f95_scoped_rows(&self, with_history: bool, media: Option<&[String]>) -> Result<Vec<Row>> {
        if media.is_some_and(|ids| ids.is_empty()) {
            return Ok(vec![]);
        }
        let scope = media.map(serde_json::to_string).transpose()?;
        let mut stored = self.db.prepare(
            "SELECT DISTINCT media_id,external_id FROM provider_ref WHERE domain='GAME' AND lower(provider)='f95' AND media_id IS NOT NULL
             AND (?1 IS NULL OR media_id IN (SELECT value FROM json_each(?1))) ORDER BY external_id",
        )?;
        let mut links: HashMap<String, Vec<String>> = HashMap::new();
        for row in stored.query_map([&scope], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (media, thread) = row?;
            if public_thread(&thread) {
                links.entry(media).or_default().push(thread);
            }
        }
        let mut confirmations = self
            .db
            .prepare("SELECT c.installation,c.evidence,c.thread FROM f95_confirmation c
                LEFT JOIN observation o ON o.installation=c.installation
                WHERE (?1 IS NULL OR c.installation IN (
                    SELECT id FROM installation WHERE media_id IN (SELECT value FROM json_each(?1))))
                AND NOT EXISTS (
                  SELECT 1 FROM desktop_link_candidate b WHERE b.installation=c.installation
                  AND b.evidence=c.evidence AND b.approved=1 AND json_type(o.details,'$.fileIdentity.title') IS NOT 'text'
                 AND b.fingerprint IS NOT coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'),'stamp:'||json_extract(o.details,'$.installStamp')))")?
            .query_map([&scope], |r| {
                Ok((
                    (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let mut installed = self.db.prepare(
            "SELECT i.id,i.media_id,i.path,i.root,i.title,i.version,i.launcher,o.details,p.version,d.evidence,d.decision,
                EXISTS(SELECT 1 FROM f95_search_checkpoint k WHERE k.installation=i.id AND k.evidence=d.evidence AND k.similar=1)
             FROM installation i LEFT JOIN observation o ON o.installation=i.id
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN f95_lookup d ON d.installation=i.id
             WHERE (?2 IS NULL OR i.media_id IN (SELECT value FROM json_each(?2)))
             AND (i.available=1 OR (?1 AND (
                 EXISTS(SELECT 1 FROM session s WHERE s.installation=i.id AND s.state='process tree exited' AND s.seconds>0)
                 OR EXISTS(SELECT 1 FROM progress_record r WHERE r.media=i.media_id AND
                     (r.state IN ('in_progress','caught_up','completed') OR length(trim(r.played_version))>0)))))
             AND NOT EXISTS (SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS (SELECT 1 FROM removed_installation r WHERE r.installation=i.id) ORDER BY i.path,i.id",
        )?;
        let mut result = Vec::new();
        let mut rows = installed.query(params![with_history, scope])?;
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
            let mut previous = row
                .get::<_, Option<String>>(9)?
                .zip(row.get::<_, Option<String>>(10)?)
                .map(|(evidence, body)| -> Result<_> {
                    let mut decision: Decision = serde_json::from_str(&body)?;
                    if decision.reason == Reason::NoTitleCandidate && row.get::<_, bool>(11)? {
                        decision.reason = Reason::SimilarTitles;
                    }
                    Ok((evidence, decision))
                })
                .transpose()?;
            let installation: String = row.get(0)?;
            let evidence = key(&path, &title, launcher.as_deref(), &details)?;
            if let Some(body) = confirmations.remove(&(installation.clone(), evidence.clone())) {
                previous = Some((
                    evidence.clone(),
                    Decision {
                        reference_id: None,
                        thread: Some(serde_json::from_str(&body)?),
                        reason: Reason::ConfirmedThread,
                        lookup_stamp:None,reply_receipt:None,retry_after:None,
                        candidates: vec![],
                        queries: vec![],
                        failure: None,
                    },
                ));
            }
            result.push(Row {
                install: Installation {
                    declaration_candidates: None,
                    declaration_alias: declared::proposed(&details, &path, launcher.as_deref(), version.as_deref()).map(|a| a.0),
                    installation,
                    evidence,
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
                    project_prefix:retry::prefix(&details),cache_replay:false,
                    lookup_stamp:None,reply_receipt:None,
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

    // Separate lookup and comparison inputs. Never pass public references
    // to a search worker, account confirmation, release or cover selection.
    fn f95_review_rows(&self, media: Option<&[String]>) -> Result<Vec<Row>> {
        let mut result = self.f95_scoped_rows(false, media)?;
        let scope = media.map(serde_json::to_string).transpose()?;
        let mut hints=self.db.prepare_cached(
            "SELECT x.installation,x.evidence,x.body
             FROM f95_review_reference x JOIN installation i ON i.id=x.installation AND i.media_id=x.media
             JOIN observation o ON o.installation=x.installation
             WHERE (?1 IS NULL OR x.media IN (SELECT value FROM json_each(?1)))
             AND x.fingerprint=coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'))
             AND NOT EXISTS(SELECT 1 FROM f95_declined_match m WHERE m.installation=i.id AND m.thread_id=json_extract(x.body,'$.id'))
             AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM decision c WHERE c.installation=i.id)")?
            .query_map([scope], |r|Ok((r.get::<_,String>(0)?,(r.get::<_,String>(1)?,r.get::<_,String>(2)?))))?
            .collect::<rusqlite::Result<HashMap<_,_>>>()?;
        let catalogue = crate::desktop_scope::open_review_catalogue(&self.home);
        let mut matches = catalogue.as_ref().and_then(|db| db.prepare(
            "SELECT DISTINCT thread,json_extract(metadata,'$.title'),json_extract(metadata,'$.creator')
             FROM listing WHERE label IN (SELECT value FROM json_each(?1))
               AND thread=json_extract(metadata,'$.id') LIMIT 2").ok());
        let mut held = self.db.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM f95_declined_match WHERE installation=?1 AND thread_id=?2)
             OR EXISTS(SELECT 1 FROM desktop_link_candidate WHERE installation=?1)
             OR EXISTS(SELECT 1 FROM decision WHERE installation=?1)")?;
        for row in &mut result {
            if !row.saved.is_empty() || row.install.file_identity.is_null() {continue}
            let Some((evidence,d))=row.previous.as_mut() else {continue};
            if evidence!=&row.install.evidence || d.thread.is_some() || d.failure.is_some()
                || !matches!(d.reason, Reason::NoTitleCandidate | Reason::SearchLimited | Reason::SimilarTitles)
            {continue}
            let hint = if let Some((key,raw))=hints.remove(&row.install.installation) {
                if key!=row.install.evidence {continue}
                let Ok(hint) = serde_json::from_str::<Thread>(&raw) else {continue};
                hint
            } else {
                // A package can declare an internal project name while its
                // folder names the published work. Only offer a unique local hit.
                let Some(query) = matches.as_mut() else {continue};
                let keys = row.install.review_keys();
                if keys.is_empty() {continue}
                let Ok(found) = query.query_map([serde_json::to_string(&keys)?], |r| Ok(Thread {
                    id:r.get(0)?, title:r.get(1)?, creator:r.get(2)?, tags:vec![],
                })).and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>()) else {continue};
                let mut found = found.into_iter();
                let Some(hint) = found.next() else {continue};
                if found.next().is_some() || !keys.contains(&crate::metadata::identity_key(&hint.title))
                    || held.query_row(params![row.install.installation,hint.id],|r| r.get::<_,bool>(0))? {continue}
                hint
            };
            if !public_thread(&hint.id) || hint.title.trim().is_empty() || hint.creator.trim().is_empty()
                || d.candidates.iter().any(|c|c.id==hint.id) {continue}
            d.reference_id=Some(hint.id.clone());
            d.candidates.insert(0,hint);
            d.reason=Reason::ForumSuggestions;
        }
        Ok(result)
    }

    // A lookup receipt applies to this build only. Collapse copies by the
    // most actionable outcome. Never use an absent page reference as proof
    // that a search was attempted, or send local search terms to the Website.
    pub(super) fn f95_lookup_states(&self, threads: &mut BTreeMap<String, Value>, detail_ids: &BTreeSet<String>) -> Result<BTreeMap<String, (u8, &'static str)>> {
        let mut states = BTreeMap::new();
        let mut held = self.db.prepare(
            "SELECT EXISTS(SELECT 1 FROM f95_declined_match WHERE installation=?1 AND thread_id=?2)
                OR EXISTS(SELECT 1 FROM desktop_link_candidate WHERE installation=?1 AND approved=0)
                OR EXISTS(SELECT 1 FROM decision WHERE installation=?1)")?;
        for row in self.f95_review_rows(None)? {
            let decision = row.current();
            if row.saved.is_empty() && !row.install.file_identity.is_null() {
                if let Some(answer) = decision {
                    let mut evidence = json!({"reason":answer.reason});
                    if !matches!(answer.reason, Reason::ConfirmedThread | Reason::BundledThread | Reason::RecordedLink) {
                        let mut choices = answer.choices(&row.install);
                        if matches!(answer.reason,Reason::NoTitleCandidate | Reason::SearchLimited) {
                            choices.retain(|id| !held.query_row(params![row.install.installation,id],
                                |r| r.get::<_,bool>(0)).unwrap_or(true));
                        }
                        evidence["choices"] = json!(choices);
                    }
                    if let Some(hit) = answer.reference() {
                        if !held.query_row(params![row.install.installation,hit.id], |r| r.get::<_,bool>(0))? {
                            evidence["reference"] = json!({"id":hit.id,"title":hit.title,"creator":hit.creator});
                            evidence["limited"] = json!(answer.queries.iter().any(|q| q.limited));
                        }
                    }
                    if let Some(hit) = answer.partial_hit(&row.install) {
                        if !held.query_row(params![row.install.installation,hit.id], |r| r.get::<_,bool>(0))? {
                            evidence["partial"] = json!({"id":hit.id,"title":hit.title,"creator":hit.creator});
                            evidence["limited"] = json!(true);
                        }
                    }
                    if let Some(thread) = &answer.thread {
                        evidence["work"] = json!({"id":thread.id,"title":thread.title,"creator":thread.creator});
                    }
                    if matches!(answer.reason, Reason::FileTitleMatch | Reason::FilenameMatch) {
                        if answer.queries.iter().any(|q| q.limited) {
                            evidence["limited"] = json!(true);
                        }
                        if answer.thread.as_ref().is_some_and(|winner| answer.candidates.iter().any(|other|
                            other.id != winner.id && other.title.eq_ignore_ascii_case(&winner.title))) {
                            evidence["sameTitle"] = json!(true);
                        }
                    }
                    if detail_ids.contains(&row.install.installation)
                        && !matches!(answer.reason, Reason::ConfirmedThread | Reason::BundledThread | Reason::RecordedLink) {
                        evidence["candidates"] = json!(answer.review_list());
                        evidence["limited"] = json!(answer.queries.iter().any(|q| q.limited));
                    }
                    threads.insert(row.install.installation.clone(), evidence);
                }
            }
            let state = match row.saved.as_slice() {
                [_, _, ..] => (6, "review"),
                [_] => (2, "known"),
                [] => match decision {
                    Some(d) if d.failure.is_some() => (5, "interrupted"),
                    Some(d) => match d.reason {
                        Reason::ConfirmedThread | Reason::BundledThread | Reason::RecordedLink => {
                            (2, "known")
                        }
                        Reason::MissingFileTitle | Reason::ScanRequired => (3, "no-title"),
                        Reason::LookupIncomplete | Reason::SearchLimited => (5, "interrupted"),
                        Reason::NoTitleCandidate
                            if d.queries.iter().any(|query| query.pages > 0) =>
                        {
                            (1, "no-match")
                        }
                        Reason::NoTitleCandidate
                        | Reason::ChangedSinceLookup
                        | Reason::NotSearched => (4, "pending"),
                        _ => (6, "review"),
                    },
                    None if row.install.file_identity.is_null() => (3, "no-title"),
                    None => (4, "pending"),
                },
            };
            let current = states.entry(row.media).or_insert(state);
            *current = state.max(*current);
        }
        Ok(states)
    }

    pub(super) fn f95_discovery(&self) -> Result<Value> {
        self.f95_selection(None)
    }

    // Eligibility, batch operations and cache replay use the observed
    // replies. Only explicitly displayed views include supplemental IDs.
    pub(super) fn f95_search_results(&self) -> Result<Value> {
        self.f95_present(self.f95_rows()?, false)
    }

    pub(super) fn f95_selection(&self, media: Option<&[String]>) -> Result<Value> {
        self.f95_present(self.f95_review_rows(media)?, media.is_some())
    }

    fn f95_present(&self, source: Vec<Row>, ranked: bool) -> Result<Value> {
        let mut rows: Vec<_> = source.into_iter().map(|row| {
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
            let mut item = json!({
                "installation":install.installation, "media":row.media, "path":install.path,"evidence":install.evidence,
                "title":install.file_identity["title"].as_str().unwrap_or(&install.title),
                "version":row.display_version, "engine":row.engine, "fileIdentity":install.file_identity,
                "thread":decision.filter(|_| row.saved.is_empty()).and_then(|d| d.thread.as_ref()),
                "savedThread":match row.saved.as_slice() { [id] => Some(id), _ => None },
                "recordedChoices":row.saved, "reason":reason,
                "candidates":decision.map_or(&[][..], |d| &d.candidates),
                "queries":decision.map_or(&[][..], |d| &d.queries),
                "failure":decision.and_then(|d| d.failure.as_deref()),
            });
            if ranked && row.saved.is_empty() {
                if let Some(d) = decision {
                    item["rankedCandidates"] = json!(d.review_list());
                }
            }
            item
        }).collect();
        if ranked {
            self.rank_discovery(&mut rows)?;
        }
        Ok(json!({"rows":rows}))
    }

    // A review binds only this observed installation. Retain the original search
    // for undo and never send a pasted URL, query string or path to a provider.
    pub(super) fn f95_review_thread(
        &self,
        installation: &str,
        evidence: &str,
        reference: &str,
        mode: &str,
    ) -> Result<Value> {
        self.f95_review_choice(installation, evidence, reference, mode, None)
    }

    pub(super) fn f95_review_choice(
        &self,
        installation: &str,
        evidence: &str,
        reference: &str,
        mode: &str,
        review_token: Option<&str>,
    ) -> Result<Value> {
        let input = reference.trim();
        let id = if public_thread(input) {
            input.to_owned()
        } else {
            crate::catalog_resolve::reference_url(input)
                .filter(|(provider, _)| *provider == "F95")
                .context("Enter an F95 thread number or thread URL.")?
                .1
        };
        if mode == "lookup" {
            ensure!(input == id, "Preview the F95 thread number first.");
            return public_listing::lookup(self, installation, evidence, &id,
                review_token.context("Preview the F95 thread number first.")?);
        }
        // Check the registered package before reserving a writer. Its exact
        // preview (including the observation and account) is compared again below.
        let checked = match review_token {
            Some(token) if mode == "confirm" && input == id =>
                public_listing::preflight(self, installation, evidence, &id, token)?,
            _ => None,
        };
        // A preview is a read-only snapshot, even if sync owns the writer.
        // Resolve the full sibling set again inside each write reservation.
        let tx = &self.db;
        let load = || -> Result<Vec<Row>> {
            let media = tx.query_row(
                "SELECT media_id FROM installation WHERE id=?", [installation],
                |r| r.get::<_,String>(0)
            ).optional()?.context("This installation changed. Reload the discovery list.")?;
            self.f95_review_rows(Some(&[media]))
        };
        let (snapshot, writer, rows) = if mode == "preview" {
            (Some(tx.unchecked_transaction()?), None, load()?)
        } else {
            let (writer, rows) = crate::database::plan(tx, "review", load)?;
            (None, Some(writer), rows)
        };
        let row = rows
            .iter()
            .find(|r| r.install.installation == installation && r.install.evidence == evidence)
            .context("This installation changed. Reload the discovery list.")?;
        ensure!(
            row.saved.is_empty() && !row.install.file_identity.is_null(),
            "Review existing provider links or rescan first."
        );
        if mode == "undo" {
            let thread: String = tx.query_row(
                "DELETE FROM f95_confirmation WHERE installation=? AND evidence=? AND json_extract(thread,'$.id')=?
                 RETURNING thread", params![installation, evidence, id], |r| r.get(0))
                .optional()?.context("This confirmation changed. Reload the discovery list.")?;
            // Undo is a user decision even when the original match was a
            // pasted thread number or an unresolved tie without a winner.
            // Preserve the rejected ID across spelling and release changes.
            tx.execute("INSERT OR IGNORE INTO f95_declined_match
                SELECT installation,?2,?3,coalesce(json_extract(details,'$.fingerprint'),json_extract(details,'$.linkFingerprint'),''),?4,
                'manual_review' FROM observation WHERE installation=?1",
                params![installation,id,evidence,thread])?;
            tx.execute("INSERT INTO desktop_link_candidate
                SELECT installation,?,coalesce(json_extract(details,'$.fingerprint'),json_extract(details,'$.linkFingerprint'),''),?,
                    'manual_review',0 FROM observation WHERE installation=?
                ON CONFLICT(installation) DO UPDATE SET approved=0, evidence=excluded.evidence,
                    fingerprint=excluded.fingerprint,thread=excluded.thread,reason='manual_review' WHERE approved=1",
                params![evidence, thread, installation])?;
            writer.context("Confirmation needs a write transaction.")?.commit()?;
            return Ok(json!(true));
        }
        ensure!(
            !row.current().is_some_and(|decision| matches!(decision.reason,
                Reason::ConfirmedThread | Reason::BundledThread)),
            "This installation already has a confirmed work link."
        );
        ensure!(
            !rows.iter().any(|r| r.media == row.media && r.install.installation != installation
                && r.current()
                    .and_then(Decision::accepted_thread)
                    .is_some_and(|other| other != id)),
            "Another copy has a different F95 identity. Review the grouped copies first."
        );
        let existing: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM f95_confirmation c WHERE c.installation=?1 AND json_extract(c.thread,'$.id') IS NOT ?2)
                 OR EXISTS(SELECT 1 FROM installation_source s WHERE s.installation=?1 AND upper(s.provider)='F95' AND s.external_id IS NOT ?2)
                 OR EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=?1 AND c.approved=1 AND json_extract(c.thread,'$.id') IS NOT ?2)",
            params![installation,id], |r|r.get(0))?;
        ensure!(!existing,"This copy has a different recorded F95 ID. Review the existing association first.");
        // The connector may cap the candidates list or keep only the public
        // winner. Use the selected thread's full credit and tags when present.
        let candidate = row.current().and_then(|decision| {
            decision.thread.iter().chain(&decision.candidates).find(|t| t.id == id)
        });
        let title = row.install.file_identity["title"]
            .as_str()
            .unwrap_or(&row.install.title);
        let by_id = candidate.is_some() && row.current().is_some_and(|d| d.by_id(&id));
        let mut thread = match candidate {
            Some(value) => json!(value),
            None => json!({"id":id,"title":title,"creator":""}),
        };
        let (fingerprint, rejected, prior): (Option<String>,bool,Option<String>) = tx.query_row(
            "SELECT coalesce(json_extract(details,'$.fingerprint'), json_extract(details,'$.linkFingerprint'),'stamp:'||json_extract(details,'$.installStamp')),
                    EXISTS(SELECT 1 FROM desktop_link_candidate WHERE installation=?1 AND approved=0
                        AND reason!='filename_match' AND json_extract(thread,'$.id')=?2)
                    OR EXISTS(SELECT 1 FROM f95_declined_match WHERE installation=?1 AND thread_id=?2),
                    (SELECT json_array(evidence,fingerprint,thread,reason,approved)
                        FROM desktop_link_candidate WHERE installation=?1)
             FROM observation WHERE installation=?1", params![installation,id],
             |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        let versioned = fingerprint.as_deref().is_some_and(|s| !s.is_empty());
        let can_lookup = candidate.is_none() && !rejected && versioned;
        let can_enrich = candidate.is_some() && (!by_id || self.scoped) && !rejected && versioned
            && thread["title"].as_str().is_some_and(|s| !s.trim().is_empty())
            && thread["creator"].as_str().is_some_and(|s| !s.trim().is_empty());
        // A later lookup can replace the title or credit without changing
        // the installation key. Never use that new listing as owner consent.
        let token = public_listing::review_key(self, row, &thread,
            (candidate.is_some(), by_id, can_enrich, can_lookup, rejected), fingerprint, prior)?;
        if let Some(snapshot) = snapshot {
            snapshot.commit()?;
            return Ok(json!({"thread":thread,"fromSearch":candidate.is_some(),
                "listingSource":if by_id {"saved-id"} else if candidate.is_some() {"search"} else {"local"},
                "byId":by_id,"canLookup":can_lookup,"canEnrich":can_enrich,"reviewToken":token}));
        }
        let mut verified_lookup = false;
        if let Some(check) = checked {
            ensure!(by_id || can_lookup,
                "The listing or installation changed. Preview it again.");
            if let Some(listing) = check.verified(&token)? {
                // Fresh ID results are not search candidates. The expiring ticket
                // binds the exact listing to the account, install and prior choice.
                verified_lookup = self.scoped && can_lookup && listing["id"] == id
                    && listing["creator"].as_str().is_some_and(|s| !s.trim().is_empty())
                    && listing["title"].as_str().is_some_and(|s| !s.trim().is_empty());
                thread = listing;
            }
        } else {
            ensure!(!by_id && review_token.is_none_or(|seen| seen == token),
                "The listing or installation changed. Preview it again.");
        }
        ensure!(
            mode == "confirm" && input == id,
            "Confirm the reviewed thread number."
        );
        // An explicit confirmation can supersede an automatic suggestion,
        // but must not erase a previously rejected proposal.
        tx.execute("DELETE FROM desktop_link_candidate WHERE installation=? AND approved=1", [installation])?;
        tx.execute(
            "INSERT INTO f95_confirmation(installation,evidence,thread) VALUES(?,?,?)",
            params![installation, evidence, thread.to_string()],
        )?;
        // Keep the exact, credited listing the owner selected. A bare number
        // remains a local choice. It cannot prove a public title or developer,
        // and a previous rejection must never be replaced in the background.
        if (can_enrich || verified_lookup) && review_token.is_some() {
            // A withdrawn match is specific to its thread. An explicit
            // choice of a different credited listing keeps the old decision
            // in history and records fresh, installation-bound evidence.
            tx.execute(
                "INSERT OR IGNORE INTO f95_declined_match
                 SELECT installation,json_extract(thread,'$.id'),evidence,fingerprint,thread,reason
                 FROM desktop_link_candidate WHERE installation=?1 AND approved=0 AND reason!='filename_match'",
                [installation])?;
            let changed = tx.execute(
                "INSERT INTO desktop_link_candidate(installation,evidence,fingerprint,thread,reason,approved)
                 SELECT installation,?2,coalesce(json_extract(details,'$.fingerprint'),
                    json_extract(details,'$.linkFingerprint'),'stamp:'||json_extract(details,'$.installStamp')),?3,'manual_review',1
                 FROM observation WHERE installation=?1 AND length(coalesce(
                    json_extract(details,'$.fingerprint'),json_extract(details,'$.linkFingerprint'),'stamp:'||json_extract(details,'$.installStamp')))>0
                 ON CONFLICT(installation) DO UPDATE SET evidence=excluded.evidence,
                    fingerprint=excluded.fingerprint,thread=excluded.thread,reason=excluded.reason,approved=1
                 WHERE approved=0 AND (reason='filename_match' OR json_extract(thread,'$.id') <> ?4)",
                params![installation,evidence,thread.to_string(),id])?;
            ensure!(changed == 1, "The previous match changed. Review this installation again.");
        }
        writer.context("Confirmation needs a write transaction.")?.commit()?;
        Ok(thread)
    }

    // Revisit only enrolled VNDB-only games automatically. Never repeat
    // a verified F95 search, including on a deliberate retry.
    fn account_matches(&self, retry: bool) -> Result<std::collections::BTreeSet<String>> {
        let mut known = std::collections::BTreeSet::new();
        let Some((origin, owner))=crate::catalog::review_scope(&self.home) else {return Ok(known)};
        let mut q=self.db.prepare("SELECT d.media,c.value,
            EXISTS(SELECT 1 FROM desktop_enrollment e WHERE e.media=d.media AND e.entity=c.resource)
            FROM desktop_account_media d
            JOIN companion_change c ON c.kind='tracking' AND c.value!='null'
                AND json_extract(c.value,'$.media.id')=d.entity
            WHERE c.origin=? AND c.account=?")?;
        for entry in q.query_map(params![origin,owner],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,bool>(2)?)))? {
            let (media, data, enrolled)=entry?;
            let value:Value=serde_json::from_str(&data)?;
            if enrolled && vndb_only(&value) {
                continue;
            }
            if crate::companion::verified_game_refs(&value)
                .any(|(provider,_)|provider=="F95" || (!retry && provider=="VNDB")) {
                known.insert(media);
            }
        }
        Ok(known)
    }

    pub(super) fn f95_queue(&self, retry: bool) -> Result<Vec<Installation>> {
        self.pending_searches(retry)
    }

    pub(super) fn f95_record(
        &mut self,
        id: &str,
        evidence: &str,
        decision: &Decision,
    ) -> Result<bool> {
        self.commit_search(id,evidence,decision)
    }

    pub(super) fn f95_entry(
        &self,
        id: &str,
        path: &str,
        title: &str,
        launcher: Option<&str>,
        details: &Value,
    ) -> Result<(Option<Value>, Value)> {
        let evidence = key(path, title, launcher, details)?;
        // Confirmation takes precedence. Only expose a decision for this
        // installation fingerprint, never a stale reason from another build.
        let (body, reason): (Option<String>, String) = self.db.query_row(
            "SELECT coalesce(c.thread,json_extract(l.decision,'$.thread')),
                    CASE WHEN c.thread IS NOT NULL THEN 'confirmed_thread'
                         WHEN json_extract(l.decision,'$.reason')='no_title_candidate' AND EXISTS(
                              SELECT 1 FROM f95_search_checkpoint k WHERE k.installation=i.id
                              AND k.evidence=l.evidence AND k.similar=1) THEN 'similar_titles'
                         WHEN l.evidence IS NOT NULL THEN json_extract(l.decision,'$.reason')
                         WHEN EXISTS(SELECT 1 FROM f95_lookup WHERE installation=?1)
                             THEN 'changed_since_lookup'
                         ELSE 'not_searched' END
             FROM installation i
             LEFT JOIN f95_confirmation c ON c.installation=i.id AND c.evidence=?2 AND NOT EXISTS (
                 SELECT 1 FROM desktop_link_candidate b JOIN observation o ON o.installation=b.installation
                 WHERE b.installation=c.installation AND b.evidence=c.evidence AND b.approved=1
                 AND json_type(o.details,'$.fileIdentity.title') IS NOT 'text'
                 AND b.fingerprint IS NOT coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'),'stamp:'||json_extract(o.details,'$.installStamp')))
             LEFT JOIN f95_lookup l ON l.installation=i.id AND l.evidence=?2
             WHERE i.id=?1 AND NOT EXISTS (SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id
                             AND p.domain='GAME' AND lower(p.provider)='f95')",
            params![id, evidence], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?.unwrap_or((None, "recorded_link".into()));
        let thread = body.map(|raw| serde_json::from_str(&raw).context("Invalid saved F95 link")).transpose()?;
        Ok((thread, json!(reason)))
    }
}
