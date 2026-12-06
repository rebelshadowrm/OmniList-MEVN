use super::*;
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    provider: String,
    external_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: String,
    title: String,
    aliases: Vec<String>,
    sources: Vec<Source>,
    discovered_at: Option<String>,
}

#[derive(Deserialize)]
struct Export {
    format: String,
    version: u32,
    records: Vec<Record>,
}

fn valid_source(provider: &str, external_id: &str) -> bool {
    matches!(provider, "F95" | "VNDB" | "ITCHIO")
        && catalog_resolve::valid_id(provider, external_id)
}

fn canonical_source(provider: &str, external: &str) -> Option<String> {
    let id = external.trim().to_ascii_lowercase();
    if !valid_source(provider, &id) {
        return None;
    }
    match provider {
        "F95" if id.starts_with('0') || id.len() > 15 => None,
        "ITCHIO" => {
            let (author, project) = id.split_once('/')?;
            let slug =
                |text: &str| !text.starts_with('-') && !text.ends_with('-') && !text.contains('_');
            let reserved = [
                "about",
                "browse",
                "collections",
                "community",
                "dashboard",
                "devlog",
                "docs",
                "feed",
                "games",
                "jam",
                "jams",
                "login",
                "manage",
                "my-games",
                "posts",
                "profile",
                "search",
                "support",
                "tools",
                "updates",
                "uploads",
            ];
            (slug(author) && slug(project) && !reserved.contains(&project)).then_some(id)
        }
        _ => Some(id),
    }
}

impl Library {
    pub(super) fn import_browser(&mut self, path: &Path, preview: bool) -> Result<Value> {
        ordinary(path)?;
        ensure!(
            path.is_file(),
            "Choose a Browser game discovery JSON export"
        );
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= 8 * 1024 * 1024,
            "Browser export exceeds 8 MiB"
        );
        let data: Export =
            serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))?;
        ensure!(
            data.format == "omnilist.game-discovery" && data.version == 1,
            "Expected omnilist.game-discovery version 1"
        );
        ensure!(data.records.len() <= 15_000, "Too many discovery records");
        let mut sources = BTreeMap::new();
        let mut aliases = BTreeMap::<_, Vec<&str>>::new();
        for record in &data.records {
            ensure!(
                !record.id.is_empty()
                    && record.id.len() <= 128
                    && !record.title.trim().is_empty()
                    && record.title.len() <= 512
                    && catalog_resolve::display_text(&record.title)
                    && record.aliases.len() <= 40
                    && record
                        .aliases
                        .iter()
                        .all(|a| a.len() <= 512 && catalog_resolve::display_text(a))
                    && record.discovered_at.as_ref().is_none_or(|v| v.len() <= 64)
                    && !record.sources.is_empty()
                    && record.sources.len() <= 16,
                "Invalid Browser discovery record"
            );
            for source in &record.sources {
                let key = (
                    source.provider.as_str(),
                    canonical_source(&source.provider, &source.external_id)
                        .context("Unsupported Browser provider identity")?,
                );
                let first = sources.entry(key.clone()).or_insert(record);
                let values = aliases.entry(key).or_default();
                for alias in std::iter::once(record.title.as_str())
                    .chain(record.aliases.iter().map(String::as_str))
                {
                    if alias != first.title && values.len() < 40 && !values.contains(&alias) {
                        values.push(alias);
                    }
                }
            }
        }
        let tx = self.db.transaction()?;
        let mut added = 0;
        let mut existing = 0;
        let mut exact = 0;
        for ((provider, external), record) in &sources {
            let owner = Self::browser_owner(&tx, provider, external)?;
            exact += usize::from(owner.is_some());
            let prior: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM browser_inbox WHERE provider=?1 AND (external_id=?2 OR (provider='ITCHIO' AND lower(external_id)=?2)))",
                params![provider, external],
                |r| r.get(0),
            )?;
            if prior {
                existing += 1;
            } else {
                added += 1;
                if !preview {
                    tx.execute(
                        "INSERT INTO browser_inbox(provider,external_id,title,aliases,record_id,discovered_at) VALUES(?,?,?,?,?,?)",
                        params![provider,external,record.title,json!(aliases[&(*provider,external.clone())]).to_string(),record.id,record.discovered_at],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(
            json!({"records":data.records.len(),"uniqueSources":sources.len(),"added":added,"existing":existing,"exactProviderMatches":exact,"preview":preview}),
        )
    }

    fn browser_owner(db: &Connection, provider: &str, external: &str) -> Result<Option<String>> {
        Ok(db.query_row(
            "SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=?1 AND (external_id=?2 OR (provider='ITCHIO' AND lower(external_id)=lower(?2))) LIMIT 1",
            params![provider,external], |r| r.get(0)).optional()?)
    }

    pub(super) fn browser_inbox(&self) -> Result<Value> {
        let mut titles = HashMap::<String, BTreeMap<String, String>>::new();
        let media = self.strings("SELECT json_object('id',m.id,'title',m.title,'aliases',json(coalesce(d.aliases,'[]'))) FROM media m LEFT JOIN media_details d ON d.media=m.id WHERE EXISTS(SELECT 1 FROM installation i WHERE i.media_id=m.id) OR EXISTS(SELECT 1 FROM historical_save h WHERE h.media=m.id) OR EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=m.id)", [])?;
        for raw in media {
            let item: Value = serde_json::from_str(&raw)?;
            let (Some(id), Some(name)) = (item["id"].as_str(), item["title"].as_str()) else {
                continue;
            };
            for alias in std::iter::once(name).chain(
                item["aliases"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str),
            ) {
                let key = metadata::identity_key(alias);
                if !key.is_empty() {
                    titles
                        .entry(key)
                        .or_default()
                        .insert(id.to_owned(), name.to_owned());
                }
            }
        }
        let rows=self.strings("SELECT json_object('provider',provider,'externalId',external_id,'title',title,'aliases',json(aliases),'decision',decision,'media',media,'discoveredAt',discovered_at) FROM browser_inbox ORDER BY title COLLATE NOCASE, provider, external_id", [])?;
        let mut result = Vec::new();
        for raw in rows {
            let mut row: Value = serde_json::from_str(&raw)?;
            let owner = Self::browser_owner(
                &self.db,
                row["provider"].as_str().unwrap_or(""),
                row["externalId"].as_str().unwrap_or(""),
            )?;
            let mut candidates = BTreeMap::new();
            if owner.is_none() && row["decision"] == "pending" {
                for name in row["title"].as_str().into_iter().chain(
                    row["aliases"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                ) {
                    if let Some(matches) = titles.get(&metadata::identity_key(name)) {
                        candidates.extend(matches);
                    }
                }
            }
            row["exactMedia"] = json!(owner);
            row["candidates"] = json!(candidates
                .iter()
                .take(20)
                .map(|(m, t)| json!({"media":m,"title":t}))
                .collect::<Vec<_>>());
            result.push(row);
        }
        Ok(json!(result))
    }

    pub(super) fn browser_decision(
        &mut self,
        provider: &str,
        external: &str,
        decision: &str,
        media: Option<&str>,
    ) -> Result<Value> {
        ensure!(
            valid_source(provider, external),
            "Unsupported Browser provider identity"
        );
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let prior: String = tx
            .query_row(
                "SELECT decision FROM browser_inbox WHERE provider=? AND external_id=?",
                params![provider, external],
                |r| r.get(0),
            )
            .context("Unknown Browser discovery")?;
        ensure!(prior != "linked", "This discovery is already linked");
        match (decision, media) {
            ("linked", Some(media)) => {
                ensure!(
                    Self::browser_owner(&tx, provider, external)?
                        .is_none_or(|owner| owner == media),
                    "Provider identity already belongs to another game"
                );
                tx.execute(
                    "INSERT OR IGNORE INTO provider_ref VALUES('GAME',?,?,?)",
                    params![provider, external, media],
                )?;
            }
            ("dismissed" | "pending", None) => {}
            _ => anyhow::bail!("Choose a review decision and a game when linking"),
        }
        tx.execute(
            "UPDATE browser_inbox SET decision=?,media=? WHERE provider=? AND external_id=?",
            params![decision, media, provider, external],
        )?;
        tx.commit()?;
        Ok(json!(true))
    }
}
