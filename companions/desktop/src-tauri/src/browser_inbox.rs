use super::*;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io::Read,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    provider: String,
    external_id: String,
    domain: Option<String>,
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

pub(super) fn canonical_source(provider: &str, external: &str) -> Option<String> {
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
    fn browser_account_owners(
        &self,
        scope: Option<&(String, String)>,
    ) -> Result<BTreeMap<(String, String), BTreeSet<String>>> {
        let mut owners = BTreeMap::<_, BTreeSet<_>>::new();
        let Some((origin, account)) = scope else {
            return Ok(owners);
        };
        let mut query = self.db.prepare(
            "SELECT d.media, r.value FROM desktop_account_media d
            JOIN companion_change r ON r.origin=?1 AND r.account=?2 AND r.kind='tracking'
              AND r.value!='null' AND json_extract(r.value,'$.media.id')=d.entity",
        )?;
        let mut rows = query.query(params![origin, account])?;
        while let Some(row) = rows.next()? {
            let media: String = row.get(0)?;
            let value: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
            for reference in companion::verified_game_refs(&value) {
                owners.entry(reference).or_default().insert(media.clone());
            }
        }
        Ok(owners)
    }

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
        self.import_discoveries(data, preview)
    }

    pub(super) fn import_watched(&mut self, games: Vec<(String, String)>) -> Result<Value> {
        let records = games.into_iter().map(|(thread, title)| Record {
            id: format!("watched-{}", id()),
            title,
            aliases: vec![],
            sources: vec![Source { provider: "F95".to_owned(), external_id: thread, domain: None }],
            discovered_at: None,
        }).collect();
        self.import_discoveries(Export {
            format: "omnilist.game-discovery".into(), version: 1, records,
        }, false)
    }

    fn import_discoveries(&mut self, data: Export, preview: bool) -> Result<Value> {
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
                ensure!(
                    source
                        .domain
                        .as_deref()
                        .is_none_or(|domain| domain == "GAME"),
                    "Expected a GAME provider identity"
                );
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
        let account = self.browser_account_owners(catalog::review_scope(&self.home).as_ref())?;
        let tx = self.db.transaction()?;
        let mut added = 0;
        let mut existing = 0;
        let mut exact = 0;
        let mut already_tracked = 0;
        for ((provider, external), record) in &sources {
            let (owner, multiple) = Self::browser_owner(&tx, provider, external)?;
            let (tracked, conflict) = account_owner(
                account.get(&((*provider).to_owned(), external.clone())),
                owner.as_deref(),
            );
            exact += usize::from(owner.is_some() && !conflict && !multiple);
            let prior: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM browser_inbox WHERE provider=?1 AND (external_id=?2 OR (provider='ITCHIO' AND lower(external_id)=?2)))",
                params![provider, external],
                |r| r.get(0),
            )?;
            if prior {
                existing += 1;
            } else if tracked.is_some() && !multiple && record.sources.len() == 1 {
                already_tracked += 1;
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
            json!({"records":data.records.len(),"uniqueSources":sources.len(),"added":added,"existing":existing,"alreadyTracked":already_tracked,"exactProviderMatches":exact,"preview":preview}),
        )
    }

    pub(super) fn browser_owner(
        db: &Connection,
        provider: &str,
        external: &str,
    ) -> Result<(Option<String>, bool)> {
        let (owner,count):(Option<String>,usize) = db.query_row(
            "SELECT min(media_id),count(DISTINCT media_id) FROM provider_ref WHERE domain='GAME' AND media_id IS NOT NULL AND provider=?1 AND (external_id=?2 OR (provider='ITCHIO' AND lower(external_id)=lower(?2)))",
            params![provider,external], |r| Ok((r.get(0)?,r.get(1)?)))?;
        Ok((owner.filter(|_| count == 1), count > 1))
    }

    pub(super) fn browser_inbox(&self) -> Result<Value> {
        self.browser_inbox_for(catalog::review_scope(&self.home).as_ref())
    }

    pub(super) fn browser_inbox_for(&self, scope: Option<&(String, String)>) -> Result<Value> {
        let account = self.browser_account_owners(scope)?;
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
        let rows=self.strings("SELECT json_object('provider',provider,'externalId',external_id,'title',title,'aliases',json(aliases),'decision',decision,'media',media,'discoveredAt',discovered_at,'record',record_id) FROM browser_inbox ORDER BY title COLLATE NOCASE, provider, external_id", [])?;
        let mut interests = self.owner_interests(scope)?;
        let mut merged = Vec::new();
        for raw in rows {
            let mut row: Value = serde_json::from_str(&raw)?;
            let key = (row["provider"].as_str().unwrap_or_default().to_owned(),
                row["externalId"].as_str().unwrap_or_default().to_ascii_lowercase());
            if let Some(interest) = interests.remove(&key) {
                row["accountInterest"] = interest;
            }
            merged.push(row);
        }
        // An account interest has no local installation and is never proof of a
        // canonical provider association. Only verified tracking can link one.
        for ((provider,external),interest) in interests {
            let title = interest["title"].as_str().or(interest["details"]["title"].as_str()).map(str::to_owned)
                .unwrap_or_else(||format!("{provider} {external}"));
            merged.push(json!({"provider":provider, "externalId":external,"title":title,
                "aliases":[],"decision":"pending","accountOnly":true,
                "record":format!("interest-{}",interest["id"]),"accountInterest":interest}));
        }
        let mut result = Vec::new();
        for mut row in merged {
            let (owner, multiple) = Self::browser_owner(
                &self.db,
                row["provider"].as_str().unwrap_or(""),
                row["externalId"].as_str().unwrap_or(""),
            )?;
            let (tracked, conflict) = account_owner(
                account.get(&(
                    row["provider"].as_str().unwrap_or_default().into(),
                    row["externalId"]
                        .as_str()
                        .unwrap_or_default()
                        .to_ascii_lowercase(),
                )),
                owner.as_deref(),
            );
            let conflict = conflict
                || row["accountInterest"]["conflict"] == true
                || multiple
                || owner
                    .as_ref()
                    .is_some_and(|m| row["media"].as_str().is_some_and(|saved| saved != m))
                || tracked.is_some_and(|m| row["media"].as_str().is_some_and(|saved| saved != m));
            let mut candidates = BTreeMap::new();
            if owner.is_none() && tracked.is_none() && row["decision"] == "pending" {
                for name in row["title"].as_str().into_iter()
                    .chain(row["accountInterest"]["title"].as_str())
                    .chain(row["aliases"].as_array().into_iter().flatten().filter_map(Value::as_str))
                    .chain(row["accountInterest"]["details"]["aliases"].as_array().into_iter().flatten().filter_map(Value::as_str)) {
                    if let Some(matches) = titles.get(&metadata::identity_key(name)) {
                        candidates.extend(matches);
                    }
                }
            }
            row["exactMedia"] = json!(owner.filter(|_| !conflict));
            row["accountMedia"] = json!(tracked.filter(|_| !conflict));
            row["identityConflict"] = json!(conflict);
            row["candidates"] = json!(candidates
                .iter()
                .take(20)
                .map(|(m, t)| json!({"media":m,"title":t}))
                .collect::<Vec<_>>());
            result.push(row);
        }
        let mut owners = BTreeMap::<String, BTreeSet<String>>::new();
        for row in &result {
            let group = owners
                .entry(row["record"].as_str().unwrap_or_default().into())
                .or_default();
            for field in ["media", "exactMedia", "accountMedia"] {
                if let Some(id) = row[field].as_str() {
                    group.insert(id.into());
                }
            }
        }
        for row in &mut result {
            let group = &owners[row["record"].as_str().unwrap_or_default()];
            if group.len() > 1 {
                row["identityConflict"] = json!(true);
                row["exactMedia"] = Value::Null;
                row["accountMedia"] = Value::Null;
            }
            row["watchedImport"] = json!(row["record"].as_str().is_some_and(|key| key.starts_with("watched-")));
            row.as_object_mut().unwrap().remove("record");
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
        let scope = catalog::review_scope(&self.home);
        let account = self.browser_account_owners(scope.as_ref())?;
        let interests = self.owner_interests(scope.as_ref())?;
        let interest = interests.get(&(provider.into(), external.into()));
        if provider=="F95" && decision=="linked" {
            if let Some(media)=media {
                ensure!(self.f95_media_thread(media)?.is_none_or(|id|id==external)
                    && account.iter().all(|((p,id),owners)|p!="F95" || id==external || !owners.contains(media)),
                    "This installation or account game has a different F95 source.");
                if let Some(row)=self.game_inbox()?.as_array().into_iter().flatten()
                    .find(|r|r["provider"]=="F95" && r["externalId"]==external){
                    ensure!(row["identityConflict"]!=true && row["cached"]!=true &&
                        row["exactMedia"].as_str().is_none_or(|id|id==media),
                        "The local evidence changed or conflicts with this thread. Refresh the inbox.");
                }
            }
        }
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // Merely browsing private account records writes no local decisions.
        // Materialize the minimum source only when its owner requests a link.
        if let Some(interest) = interest {
            ensure!(interest["conflict"] != true, "Resolve the conflicting account source before linking.");
            let title = interest["title"].as_str().map(str::to_owned)
                .unwrap_or_else(|| format!("{provider} {external}"));
            tx.execute(
                "INSERT OR IGNORE INTO browser_inbox(provider,external_id,title,aliases,record_id)
                 VALUES(?,?,?,'[]',?)",
                params![provider,external,title,format!("review-{}", id())],
            )?;
        }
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
                if provider == "F95" {
                    let other = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM provider_ref
                         WHERE domain='GAME' AND provider='F95' AND media_id=? AND external_id<>?)",
                        params![media, external], |r|r.get::<_,bool>(0))?;
                    ensure!(!other, "That game has a different F95 thread. Review its source first.");
                }
                let (owner, multiple) = Self::browser_owner(&tx, provider, external)?;
                let mut related = tx.prepare("SELECT provider,external_id,media FROM browser_inbox
                    WHERE record_id=(SELECT record_id FROM browser_inbox WHERE provider=? AND external_id=?)")?;
                let siblings = related.query_map(params![provider, external], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })?;
                for sibling in siblings {
                    let (p, e, saved) = sibling?;
                    let (linked, ambiguous) = Self::browser_owner(&tx, &p, &e)?;
                    ensure!(!ambiguous && saved.as_deref().is_none_or(|m|m==media)
                        && linked.as_deref().is_none_or(|m|m==media)
                        && account.get(&(p,e.to_ascii_lowercase())).is_none_or(|ids|ids.iter().all(|m|m==media)),
                        "This record contains a conflicting provider ID. Review the game sources first.");
                }
                let (tracked, conflict) = account_owner(
                    account.get(&(provider.into(), external.to_ascii_lowercase())),
                    owner.as_deref(),
                );
                ensure!(
                    !conflict
                        && !multiple
                        && owner
                            .as_deref()
                            .or(tracked)
                            .is_none_or(|owner| owner == media),
                    "Provider identity already belongs to another game"
                );
                if owner.is_none() {
                    tx.execute(
                        "INSERT INTO provider_ref VALUES('GAME',?,?,?) ON CONFLICT(domain,provider,external_id)
                         DO UPDATE SET media_id=excluded.media_id WHERE provider_ref.media_id IS NULL",
                        params![provider, external, media],
                    )?;
                }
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

fn account_owner<'a>(
    owners: Option<&'a BTreeSet<String>>,
    local: Option<&str>,
) -> (Option<&'a str>, bool) {
    let Some(owners) = owners else {
        return (None, false);
    };
    if owners.len() != 1 {
        return (None, true);
    }
    let account = owners.first().map(String::as_str);
    if local.is_some() && account != local {
        return (None, true);
    }
    (account, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watched_import_is_local_idempotent_and_atomic() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut library = Library::open_with_external(data.path(), None)?;
        let games = vec![("31".to_owned(), "North".to_owned()), ("31".to_owned(), "North".to_owned())];
        assert_eq!(library.import_watched(games.clone())?["added"], 1);
        assert_eq!(library.import_watched(games)?["existing"], 1);
        assert!(library.import_watched(vec![("45".into(), "East".into()), ("bad".into(), "West".into())]).is_err());
        let inbox = library.browser_inbox()?;
        assert_eq!(inbox.as_array().unwrap().len(), 1);
        assert_eq!(inbox[0]["watchedImport"], true);
        assert_eq!(inbox[0]["decision"], "pending");
        for table in ["installation", "provider_ref", "desktop_account_media", "f95_lookup"] {
            let count: i64 = library.db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))?;
            assert_eq!(count, 0);
        }
        Ok(())
    }

    #[test]
    fn domains_and_conflicting_record_sources_never_select_an_owner() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut library = Library::open_with_external(data.path(), None)?;
        library.db.execute_batch("INSERT INTO media VALUES ('a','One'),('b','Two');
            INSERT INTO provider_ref VALUES ('GAME','F95','3','a'),('GAME','ITCHIO','Fixture/Work','b');")?;
        let file = data.path().join("test.json");
        let mut export = json!({"format":"omnilist.game-discovery","version":1,"records":[
            {"id":"one","title":"Same","aliases":[],"sources":[
                {"domain":"MANGA","provider":"F95","externalId":"3"},
                {"domain":"GAME","provider":"ITCHIO","externalId":"fixture/WORK"}]}]});
        fs::write(&file, export.to_string())?;
        assert!(library.import_browser(&file, false).is_err());
        export["records"][0]["sources"][0]["domain"] = json!("GAME");
        fs::write(&file, export.to_string())?;
        assert_eq!(library.import_browser(&file, false)?["added"], 2);
        let rows = library.browser_inbox()?;
        assert!(rows
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["identityConflict"] == true && r["exactMedia"].is_null()));
        assert!(library
            .browser_decision("F95", "3", "linked", Some("a"))
            .is_err());
        let remote = json!({"media":{"externalRefs":[{"domain":"MANGA","provider":"F95","externalId":"3"}]},
            "sourceClaims":[{"domain":"GAME","verification":"unverified","provider":"F95","externalId":"3"},
            {"domain":"GAME","verification":"verified","provider":"ITCHIO","externalId":"FIXTURE/work"}]});
        assert_eq!(
            companion::verified_game_refs(&remote).collect::<Vec<_>>(),
            vec![("ITCHIO".into(), "fixture/work".into())]
        );
        Ok(())
    }

    #[test]
    fn saved_account_refs_are_scoped_and_conflicting_local_refs_stay_in_review() -> Result<()> {
        let data = tempfile::tempdir()?;
        let library = Library::open_with_external(data.path(), None)?;
        library.db.execute_batch(
            "INSERT INTO media VALUES ('tracked','Known'),('other','Separate copy');
            INSERT INTO desktop_account_media VALUES ('tracked','canonical');
            INSERT INTO provider_ref VALUES ('GAME','F95','1','other');
            INSERT INTO browser_inbox(provider,external_id,title,aliases,record_id) VALUES
                ('F95','1','Ambiguous','[]','one'),('VNDB','v2','Known','[]','two');",
        )?;
        let scope = ("http://127.0.0.1:8000/".into(), "fixture-a".into());
        let tracking = json!({"media":{"id":"canonical","externalRefs":[
            {"provider":"F95","externalId":"1"},{"provider":"VNDB","externalId":"v2"}
        ]}});
        library.db.execute(
            "INSERT INTO companion_change VALUES(?,?,'tracking','item',1,?)",
            params![scope.0, scope.1, tracking.to_string()],
        )?;
        let view = library.browser_inbox_for(Some(&scope))?;
        assert_eq!(view[0]["identityConflict"], true);
        assert!(view[0]["exactMedia"].is_null());
        assert_eq!(view[1]["accountMedia"], "tracked");
        assert_eq!(view[1]["decision"], "pending");
        let other = (scope.0, "fixture-b".into());
        assert!(library.browser_inbox_for(Some(&other))?[1]["accountMedia"].is_null());
        assert!(library.browser_inbox_for(None)?[1]["accountMedia"].is_null());
        Ok(())
    }
}
