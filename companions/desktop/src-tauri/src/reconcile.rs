use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::Read,
};

#[derive(Deserialize, serde::Serialize)]
pub struct Rule {
    folder: String,
    rating: Option<f64>,
    category: Option<String>,
    collection: Option<String>,
}
pub(super) fn path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        let path = path.replace('/', "\\");
        let path = if let Some(unc) = path.strip_prefix("\\\\?\\UNC\\") {
            format!("\\\\{unc}")
        } else {
            path.strip_prefix("\\\\?\\").unwrap_or(&path).to_owned()
        };
        path.trim_end_matches('\\').to_lowercase()
    }
    #[cfg(not(windows))]
    path.trim_end_matches('/').to_owned()
}
fn explicit_provider(item: &Value) -> Option<(&str, String)> {
    let lookup = &item["lookup"];
    let provider = lookup["provider"]
        .as_str()
        .or_else(|| item["provider"].as_str())?;
    let external = lookup["externalId"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| lookup["externalId"].as_u64().map(|v| v.to_string()))
        .or_else(|| item["externalId"].as_str().map(str::to_owned))
        .or_else(|| item["externalId"].as_u64().map(|v| v.to_string()))?;
    if provider.eq_ignore_ascii_case("f95")
        && external.bytes().all(|c| c.is_ascii_digit())
        && !external.is_empty()
    {
        return Some(("F95", external));
    }
    if provider.eq_ignore_ascii_case("vndb")
        && external
            .strip_prefix('v')
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit()))
    {
        return Some(("VNDB", external));
    }
    None
}

pub(super) fn provider(item: &Value) -> Option<(&str, String)> {
    if let Some(source) = explicit_provider(item) {
        return Some(source);
    }
    if let Some(id) = item["threadId"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| item["threadId"].as_u64().map(|n| n.to_string()))
    {
        if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
            return Some(("F95", id));
        }
    }
    for field in ["url", "threadUrl", "sourceUrl"] {
        let Some(url) = item[field]
            .as_str()
            .and_then(|v| reqwest::Url::parse(v).ok())
        else {
            continue;
        };
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            continue;
        }
        let Some(mut parts) = url.path_segments() else {
            continue;
        };
        match url.host_str() {
            Some("f95zone.to" | "www.f95zone.to") if parts.next() == Some("threads") => {
                if let Some(id) = parts
                    .next()
                    .and_then(|v| v.rsplit('.').next())
                    .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
                {
                    return Some(("F95", id.to_owned()));
                }
            }
            Some("vndb.org" | "www.vndb.org") => {
                if let Some(id) = parts.next().filter(|id| {
                    id.strip_prefix('v')
                        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                }) {
                    return Some(("VNDB", id.to_owned()));
                }
            }
            _ => {}
        }
    }
    None
}

impl Library {
    pub(super) fn progress(
        &self,
        media: &str,
        state: &str,
        played: Option<&str>,
        followed: bool,
    ) -> Result<Value> {
        ensure!(
            matches!(
                state,
                "unstarted" | "in_progress" | "caught_up" | "completed" | "dropped" | "on_hold"
            ),
            "Invalid personal progress state"
        );
        ensure!(
            played.is_none_or(|v| !v.trim().is_empty() && v.len() <= 120),
            "Invalid played release"
        );
        ensure!(
            state != "caught_up" || played.is_some(),
            "Enter the release played through"
        );
        self.db.execute("INSERT INTO progress_record VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(media) DO UPDATE SET state=excluded.state,played_version=excluded.played_version,followed=excluded.followed,updated=CURRENT_TIMESTAMP",params![media,state,played,followed])?;
        Ok(json!(true))
    }
    pub(super) fn decorate_media(&self, media: &str, item: &mut Value) -> Result<()> {
        let progress=self.objects("SELECT json_object('state',state,'played',played_version,'followed',followed) FROM progress_record WHERE media=?",media)?.pop().unwrap_or(Value::Null);
        item["personalState"] = json!(progress["state"].as_str().unwrap_or("unstarted"));
        item["playedVersion"] = progress["played"].clone();
        item["followed"] = json!(progress["followed"].as_i64() == Some(1));
        let baseline = progress["played"].as_str().or_else(|| {
            (item["trustedInstalledVersion"] == true)
                .then(|| item["version"].as_str())
                .flatten()
        });
        let releases = item["published"].as_array().into_iter().flatten();
        let mut known = false;
        let mut newer = false;
        let mut uncertain = false;
        for release in releases {
            let ordering = baseline
                .zip(release["version"].as_str())
                .and_then(|(b, v)| metadata::compare(b, v));
            let stale = release["stale"].as_i64().is_none_or(|v| v != 0);
            known = true;
            if ordering.is_some_and(|o| o.is_lt()) && !stale {
                newer = true
            }
            if ordering.is_none() || stale {
                uncertain = true
            }
        }
        item["releaseState"] = json!(if newer {
            "newer"
        } else if !known {
            "unknown"
        } else if uncertain {
            "uncertain"
        } else {
            "current"
        });
        let state = if item["installed"] == true {
            "installed"
        } else if item["installations"].as_array().is_some_and(Vec::is_empty) {
            "uninstalled"
        } else {
            let removed:bool=self.db.query_row("SELECT NOT EXISTS(SELECT 1 FROM installation i WHERE i.media_id=? AND i.id NOT IN (SELECT installation FROM embedded_copy) AND i.id NOT IN (SELECT installation FROM removed_installation))",[media],|r|r.get(0))?;
            if removed {
                "uninstalled"
            } else {
                "unavailable"
            }
        };
        item["installState"] = json!(state);
        if let Some(review) = item["review"].as_array_mut() {
            if state == "uninstalled" {
                review.retain(|reason| reason != "Unavailable installation");
            } else if state == "installed" {
                let has_missing:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM installation i WHERE i.media_id=? AND i.available=0 AND i.id NOT IN (SELECT installation FROM embedded_copy) AND i.id NOT IN (SELECT installation FROM removed_installation))",[media],|r|r.get(0))?;
                if !has_missing {
                    review.retain(|reason| reason != "Unavailable installation");
                }
            }
        }
        if item["installed"] != true {
            item["active"] = json!("");
            if item["historical"].as_array().is_none_or(Vec::is_empty) {
                if let Some(review) = item["review"].as_array_mut() {
                    review.retain(|reason| reason != "Save-only history");
                }
            }
        }
        item["importedSources"]=json!(self.objects("SELECT DISTINCT json_object('provider',s.provider,'id',s.external_id) FROM installation_source s JOIN installation i ON i.id=s.installation WHERE i.media_id=?",media)?);
        let last_removed=self.db.query_row("SELECT coalesce(p.version,i.version) FROM removed_installation missing JOIN removal r ON r.id=missing.operation JOIN installation i ON i.id=missing.installation LEFT JOIN preference p ON p.installation=i.id WHERE i.media_id=? ORDER BY r.rowid DESC LIMIT 1",[media],|r|r.get::<_,Option<String>>(0)).optional()?.flatten();
        item["lastInstalledVersion"] = if state == "uninstalled" && last_removed.is_some() {
            json!(last_removed)
        } else {
            item["version"].clone()
        };

        item["syncedCollections"] = json!(self.strings(
            "SELECT DISTINCT name FROM companion_membership WHERE media=? ORDER BY name",
            [media]
        )?);
        item["companionLinked"] = json!(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM companion_link WHERE media=?)",
            [media],
            |r| r.get::<_, bool>(0)
        )?);
        item["historicalSnapshots"]=json!(self.objects("SELECT json_object('id',s.id,'created',s.created,'coverage',json_extract(s.manifest,'$.coverage'),'fileCount',json_array_length(s.manifest,'$.files')) FROM snapshot s JOIN snapshot_owner o ON o.snapshot=s.id WHERE o.media=? ORDER BY s.created DESC",media)?);
        Ok(())
    }
    pub(super) fn save_inventory(&self) -> Result<Value> {
        let sql="SELECT json_object('path',s.path,'owner',i.media_id,'kind','detected') FROM save_location s JOIN installation i ON i.id=s.installation
                UNION ALL SELECT json_object('path',s.path,'owner',i.media_id,'kind','manual') FROM manual_save s JOIN installation i ON i.id=s.installation
                UNION ALL SELECT json_object('path',path,'owner',media,'kind','historical') FROM historical_save";
        let mut paths = BTreeMap::<String, (HashSet<String>, HashSet<String>)>::new();
        for line in self.strings(sql, [])? {
            let v: Value = serde_json::from_str(&line)?;
            let Some(path) = v["path"].as_str() else {
                continue;
            };
            let (owners, kinds) = paths.entry(path.to_owned()).or_default();
            if let Some(owner) = v["owner"].as_str() {
                owners.insert(owner.into());
            }
            if let Some(kind) = v["kind"].as_str() {
                kinds.insert(kind.into());
            }
        }
        for row in self.history_saves()?.as_array().into_iter().flatten() {
            if let Some(path) = row["path"].as_str() {
                paths
                    .entry(path.into())
                    .or_default()
                    .1
                    .insert("standard namespace".into());
            }
        }
        let manifests = self.strings("SELECT manifest FROM snapshot", [])?;
        let mut protected = HashSet::new();
        for encoded in manifests {
            let manifest: Value = serde_json::from_str(&encoded)?;
            if let Some(files) = manifest["files"].as_array() {
                for item in files {
                    if let Some(p) = item["location"]
                        .as_u64()
                        .and_then(|i| manifest["locations"].get(i as usize))
                        .and_then(Value::as_str)
                    {
                        protected.insert(p.to_owned());
                    }
                }
            }
        }
        let mut entries = vec![];
        let mut total = 0u64;
        let mut matched = 0;
        let mut unmatched = 0;
        // Count actual paths once when a selected historical directory contains another location.
        let mut seen = HashSet::new();
        for (path, (owners, kinds)) in paths {
            let root = Path::new(&path);
            let mut bytes = 0u64;
            let mut slots = 0u64;
            let mut persistent = 0u64;
            let mut partial = directory(root).is_err();
            if !partial {
                let mut walk = WalkDir::new(root).follow_root_links(false).into_iter();
                while let Some(entry) = walk.next() {
                    let Ok(entry) = entry else {
                        partial = true;
                        continue;
                    };
                    if ordinary(entry.path()).is_err() {
                        walk.skip_current_dir();
                        partial = true;
                        continue;
                    }
                    if !entry.file_type().is_file() {
                        continue;
                    }
                    let Ok(info) = entry.metadata() else {
                        partial = true;
                        continue;
                    };
                    bytes = bytes.saturating_add(info.len());
                    slots += u64::from(
                        entry
                            .path()
                            .extension()
                            .is_some_and(|n| n.eq_ignore_ascii_case("save")),
                    );
                    persistent += u64::from(entry.file_name().eq_ignore_ascii_case("persistent"));
                    if seen.insert(entry.into_path()) {
                        total = total.saturating_add(info.len());
                    }
                }
            }
            if owners.is_empty() {
                unmatched += 1
            } else {
                matched += 1
            }
            entries.push(json!({"path":path,"owners":owners,"sources":kinds,"bytes":bytes,"slots":slots,"persistent":persistent,
                "partial":partial,"snapshotRecorded":protected.contains(&path),"versions":[]}));
        }
        let unresolved:i64=self.db.query_row("SELECT count(*) FROM observation o JOIN installation i ON i.id=o.installation WHERE i.available=1 AND json_extract(details,'$.coverage') LIKE '%unresolved%'",[],|r|r.get(0))?;
        Ok(
            json!({"bytes":total,"matched":matched,"unmatched":unmatched,"unresolved":unresolved,"locations":entries}),
        )
    }
    pub(super) fn reconciliation_import(
        &mut self,
        path: &Path,
        rules: &[Rule],
        approved_digest: Option<&str>,
    ) -> Result<Value> {
        ordinary(path)?;
        ensure!(path.is_file(), "Choose an OmniList JSON export");
        let mut file = vec![];
        fs::File::open(path)?
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut file)?;
        ensure!(file.len() <= 16 * 1024 * 1024, "Import exceeds 16 MiB");
        let mut hash = Sha256::new();
        hash.update(&file);
        hash.update(serde_json::to_vec(rules)?);
        let digest = format!("{:x}", hash.finalize());
        ensure!(
            approved_digest.is_none_or(|v| v == digest),
            "Import changed. Regenerate the preview."
        );
        let file = file.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&file);
        let document: Value = serde_json::from_slice(file)?;
        let items = document["items"]
            .as_array()
            .or_else(|| document.as_array())
            .context("Expected an OmniList import with items")?;
        ensure!(
            items.len() <= 15_000 && rules.len() <= 100,
            "Import exceeds row limit"
        );
        let mut mapping = HashMap::new();
        for rule in rules {
            ensure!(
                rule.rating.is_none_or(|r| (0.0..=10.0).contains(&r))
                    && rule.category.as_ref().is_none_or(|v| v.len() <= 100)
                    && rule.collection.as_ref().is_none_or(|v| v.len() <= 100),
                "Invalid import mapping"
            );
            mapping.insert(rule.folder.trim().to_lowercase(), rule);
        }
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut paths = HashMap::<String, Vec<(String, String)>>::new();
        {
            let mut q=tx.prepare("SELECT path,id,media_id FROM installation WHERE available=1 AND id NOT IN (SELECT installation FROM embedded_copy)")?;
            for row in q.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (path, id, media) = row?;
                paths.entry(path_key(&path)).or_default().push((id, media));
            }
        }
        let apply = approved_digest.is_some();
        let mut preview = vec![];
        let mut unmatched = 0;
        let mut known = 0;
        let mut folders = BTreeMap::<String, usize>::new();
        let mut duplicates = BTreeMap::<(String, String), Vec<Value>>::new();
        let mut already = HashSet::new();
        for item in items {
            let title = item["title"].as_str().unwrap_or("Untitled");
            let p = item["path"].as_str().unwrap_or("");
            let grade = item["personalTier"].as_str().unwrap_or("");
            let folder = item["local"]["gradeFolder"]
                .as_str()
                .filter(|v| !v.is_empty())
                .or_else(|| item["local"]["topFolder"].as_str())
                .or_else(|| item["sourceArea"].as_str())
                .unwrap_or("");
            *folders.entry(folder.to_owned()).or_default() += 1;
            let source = provider(item);
            let matched = paths
                .get(&path_key(p))
                .filter(|rows| rows.len() == 1)
                .map(|r| &r[0]);
            let Some((i, media)) = matched else {
                unmatched += 1;
                if apply {
                    if let Some((provider, id)) = source {
                        tx.execute("INSERT OR IGNORE INTO import_queue(provider,external_id,title) VALUES(?,?,?)",params![provider,id,title])?;
                    }
                }
                continue;
            };
            if !already.insert(i) {
                continue;
            }
            known += 1;
            if let Some((provider, id)) = &source {
                duplicates
                    .entry((provider.to_string(), id.clone()))
                    .or_default()
                    .push(json!({"installation":i,"media":media,"title":title}));
            }
            let rule = mapping
                .get(&folder.to_lowercase())
                .or_else(|| mapping.get(&grade.to_lowercase()))
                .copied();
            let previous: Option<f64> = tx
                .query_row(
                    "SELECT rating FROM personal WHERE media_id=?",
                    [media],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            let rating = rule.and_then(|r| r.rating).filter(|_| previous.is_none());
            let category = rule.and_then(|r| r.category.as_deref());
            let collection = rule.and_then(|r| r.collection.as_deref());
            if apply {
                tx.execute(
                    "INSERT OR IGNORE INTO import_evidence VALUES(?,?,?,?)",
                    params![i, folder, grade, item["sourceArea"].as_str()],
                )?;
                if let Some(rating) = rating {
                    tx.execute("INSERT INTO personal(media_id,rating) VALUES(?,?) ON CONFLICT(media_id) DO UPDATE SET rating=coalesce(personal.rating,excluded.rating)",params![media,rating])?;
                }
                if category.is_some() || collection.is_some() {
                    tx.execute("INSERT INTO media_details VALUES(?,'[]','[]',?,?) ON CONFLICT(media) DO UPDATE SET collection=CASE WHEN media_details.collection='' THEN excluded.collection ELSE media_details.collection END,category=CASE WHEN media_details.category='' THEN excluded.category ELSE media_details.category END",params![media,collection.unwrap_or(""),category.unwrap_or("")])?;
                }
                if let Some((provider, id)) = source {
                    tx.execute(
                        "INSERT OR IGNORE INTO installation_source VALUES(?,?,?)",
                        params![i, provider, id],
                    )?;
                }
            }
            preview.push(json!({"installation":i,"media":media,"title":title,"folder":folder,"grade":grade,"newRating":rating,
                "existingRating":previous,"category":category,"collection":collection}));
        }
        let candidates = duplicates
            .into_iter()
            .filter(|(_, rows)| rows.len() > 1)
            .map(
                |((provider, id), rows)| json!({"provider":provider,"externalId":id,"copies":rows}),
            )
            .collect::<Vec<_>>();
        if apply {
            tx.commit()?;
        }
        Ok(
            json!({"matched":known,"unmatched":unmatched,"folders":folders,"rows":preview,"identityCandidates":candidates,"digest":digest}),
        )
    }
    pub(super) fn matching_groups(&self) -> Result<Value> {
        let library = self.library()?;
        let games = library["media"].as_array().context("Missing media")?;
        let rows = library["entries"]
            .as_array()
            .context("Missing installations")?;
        let by_id: HashMap<_, _> = games
            .iter()
            .filter_map(|m| Some((m["id"].as_str()?, m)))
            .collect();
        let mut matches = BTreeMap::<(usize, String), Vec<Value>>::new();
        for i in rows
            .iter()
            .filter(|i| i["available"] == true && i["embeddedIn"].is_null())
        {
            let Some(m) = i["media"].as_str().and_then(|id| by_id.get(id)) else {
                continue;
            };
            let row = json!({"installation":i["id"],"media":m["id"],"title":m["title"],"path":i["path"],"version":i["version"]});
            for source in m["importedSources"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(m["providers"].as_array().into_iter().flatten())
            {
                if let (Some(provider), Some(id)) =
                    (source["provider"].as_str(), source["id"].as_str())
                {
                    let group = matches.entry((0, format!("{provider} {id}"))).or_default();
                    if !group.contains(&row) {
                        group.push(row.clone())
                    }
                }
            }
            let title = metadata::identity_key(m["title"].as_str().unwrap_or(""));
            if let Some(ns) = i["details"]["namespace"].as_str().filter(|v| !v.is_empty()) {
                matches
                    .entry((1, format!("{ns} ? {title}")))
                    .or_default()
                    .push(row.clone());
            }
            if let Some(title) = i["detectedTitle"].as_str() {
                for alias in std::iter::once(title).chain(
                    m["details"]["aliases"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                ) {
                    let key = metadata::identity_key(alias);
                    if !key.is_empty() {
                        let group = matches.entry((2, key)).or_default();
                        if !group.contains(&row) {
                            group.push(row.clone())
                        }
                    }
                }
            }
        }
        let mut out = vec![];
        let mut emitted = HashSet::new();
        for ((rank, evidence), mut copies) in matches {
            if copies.len() < 2 || copies.iter().all(|r| r["media"] == copies[0]["media"]) {
                continue;
            }
            if rank == 2
                && !copies.iter().any(|a| {
                    copies.iter().any(|b| {
                        a["version"]
                            .as_str()
                            .zip(b["version"].as_str())
                            .and_then(|(a, b)| metadata::compare(a, b))
                            .is_some_and(|v| !v.is_eq())
                    })
                })
            {
                continue;
            }
            copies.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
            let key = copies
                .iter()
                .filter_map(|r| r["installation"].as_str())
                .collect::<Vec<_>>()
                .join("|");
            if !emitted.insert(key) {
                continue;
            }
            out.push(json!({"reason":match rank{0=>"Exact provider ID",1=>"Same title and save namespace",_=>"Title or alias with distinct comparable versions"},"evidence":evidence,"copies":copies}));
        }
        Ok(json!(out))
    }
    pub(super) fn import_queue(&self) -> Result<Value> {
        let rows=self.strings("SELECT json_object('provider',provider,'externalId',external_id,'title',title) FROM import_queue ORDER BY title",[])?;
        Ok(json!(rows
            .iter()
            .map(|v| serde_json::from_str::<Value>(v))
            .collect::<serde_json::Result<Vec<_>>>()?))
    }
}
