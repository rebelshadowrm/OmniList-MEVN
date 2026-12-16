use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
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
    pub(super) fn group_confirmed(
        &mut self,
        server: &str,
        target: &str,
        installations: &[String],
    ) -> Result<Value> {
        ensure!(
            !installations.is_empty() && installations.len() <= 100,
            "Choose 1 to 100 confirmed installations"
        );
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let identities = localgen::confirmed_links(&tx, server)?;
        let identity = identities
            .get(target)
            .context("The destination needs one confirmed catalog identity")?;
        let mut sources = BTreeSet::new();
        let requested: BTreeSet<_> = installations.iter().cloned().collect();
        ensure!(
            requested.len() == installations.len(),
            "Choose different installations"
        );
        for installation in &requested {
            let source: String = tx.query_row("SELECT media_id FROM installation WHERE id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy) AND id NOT IN (SELECT installation FROM removed_installation)", [installation], |r| r.get(0))?;
            ensure!(
                source != target && identities.get(&source) == Some(identity),
                "Catalog links or installations changed. Find groups again."
            );
            sources.insert(source);
        }
        ensure!(tx.query_row("SELECT EXISTS(SELECT 1 FROM installation WHERE media_id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy))", [target], |r| r.get::<_,bool>(0))?, "The destination has no available installation");
        let parts = group_parts(&tx, target)?;
        for source in sources {
            ensure!(
                group_parts(&tx, &source)? == parts,
                "These copies have different part labels. Review them separately."
            );
            ensure!(!group_preserves_separate_record(&tx, &source)?, "A separate game has ratings, progress, history, or preferences. Review the copies before grouping.");
            let all: Vec<String> = tx
                .prepare("SELECT id FROM installation WHERE media_id=?")?
                .query_map([source], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            ensure!(
                all.iter().all(|id| requested.contains(id)),
                "Review every copy of each source game before grouping"
            );
        }
        for installation in &requested {
            Self::group_installation(&tx, installation, Some(target))?;
        }
        tx.commit()?;
        Ok(json!({"grouped":requested.len()}))
    }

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
        #[derive(Default)]
        struct Folder {
            sources: BTreeSet<String>,
            copies: BTreeMap<(String, Option<String>), BTreeSet<String>>,
        }
        let mut query = self.db.prepare("SELECT s.path,i.media_id,i.id,'detected' FROM save_location s JOIN installation i ON i.id=s.installation
                UNION ALL SELECT s.path,i.media_id,i.id,'manual' FROM manual_save s JOIN installation i ON i.id=s.installation
                UNION ALL SELECT path,media,NULL,'historical' FROM historical_save")?;
        let mut rows = query.query([])?;
        let mut paths = BTreeMap::<String, Folder>::new();
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            let source: String = row.get(3)?;
            let folder = paths.entry(path).or_default();
            folder.sources.insert(source.clone());
            if let Some(media) = row.get::<_, Option<String>>(1)? {
                folder
                    .copies
                    .entry((media, row.get(2)?))
                    .or_default()
                    .insert(source);
            }
        }
        for row in self.history_saves()?.as_array().into_iter().flatten() {
            if let Some(path) = row["path"].as_str() {
                paths
                    .entry(path.into())
                    .or_default()
                    .sources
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
        for (path, folder) in paths {
            let root = Path::new(&path);
            let mut bytes = 0u64;
            let mut slots = 0u64;
            let mut persistent = 0u64;
            let mut unverified = 0u64;
            let available = directory(root).is_ok();
            let mut partial = !available;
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
                    if info.len() > 0 {
                        let name = entry.file_name().to_string_lossy();
                        if play_evidence::renpy_slot(&name) {
                            slots += 1;
                        } else if name.eq_ignore_ascii_case("persistent") {
                            persistent += 1;
                        } else {
                            unverified += 1;
                        }
                    }
                    if seen.insert(entry.into_path()) {
                        total = total.saturating_add(info.len());
                    }
                }
            }
            if folder.copies.is_empty() {
                unmatched += 1
            } else {
                matched += 1
            }
            let owners: BTreeSet<_> = folder.copies.keys().map(|(media, _)| media).collect();
            let associations: Vec<_> = folder.copies.iter().map(|((media, installation), sources)|
                json!({"media":media,"installation":installation,"sources":sources})).collect();
            entries.push(json!({"path":path,"owners":owners,"associations":associations,"sources":folder.sources,
                "bytes":bytes,"slots":slots,"persistent":persistent,"unverifiedFiles":unverified,"available":available,
                "partial":partial,"snapshotRecorded":protected.contains(&path),"versions":[]}));
        }
        let unresolved: i64 = self.db.query_row(
            "SELECT count(*) FROM observation o JOIN installation i ON i.id=o.installation WHERE i.available=1
            AND (json_extract(details,'$.coverage') LIKE '%unresolved%'
              OR (json_extract(details,'$.namespace') IS NOT NULL AND json_extract(details,'$.primarySave') IS NULL))",
            [], |r| r.get(0))?;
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
    pub(super) fn matching_groups(&self, server: &str) -> Result<Value> {
        let library = self.library()?;
        let confirmed = localgen::confirmed_links(&self.db, server)?;
        let roots: HashMap<String, Option<String>> = self
            .db
            .prepare("SELECT id,root FROM installation")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut protect = HashMap::new();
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
            let media = m["id"].as_str().context("Missing match media")?;
            let protected = match protect.get(media) {
                Some(&value) => value,
                None => {
                    let value = confirmed.contains_key(media)
                        && group_preserves_separate_record(&self.db, media)?;
                    protect.insert(media, value);
                    value
                }
            };
            let row = json!({"installation":i["id"],"media":media,"title":m["title"],"path":i["path"],"root":i["id"].as_str().and_then(|id| roots.get(id)),"version":i["version"],"separateRecord":protected});
            if let Some(entity) = confirmed.get(media) {
                matches
                    .entry((0, entity.clone()))
                    .or_default()
                    .push(row.clone());
            }
            for source in m["importedSources"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(m["providers"].as_array().into_iter().flatten())
            {
                if let (Some(provider), Some(id)) =
                    (source["provider"].as_str(), source["id"].as_str())
                {
                    let group = matches.entry((1, format!("{provider} {id}"))).or_default();
                    if !group.contains(&row) {
                        group.push(row.clone())
                    }
                }
            }
            let title = metadata::identity_key(m["title"].as_str().unwrap_or(""));
            if let Some(ns) = i["details"]["namespace"].as_str().filter(|v| !v.is_empty()) {
                matches
                    .entry((2, format!("{ns} · {title}")))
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
                        let group = matches.entry((3, key)).or_default();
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
            copies.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
            let key = copies
                .iter()
                .filter_map(|r| r["installation"].as_str())
                .collect::<Vec<_>>()
                .join("|");
            if !emitted.insert(key) {
                continue;
            }
            let scope = if copies.iter().any(|copy| copy["root"].is_null()) {
                "Library root unknown"
            } else if copies.iter().any(|copy| copy["root"] != copies[0]["root"]) {
                "Different library roots"
            } else if copies.iter().all(|copy| {
                copy["path"]
                    .as_str()
                    .and_then(|path| Path::new(path).parent())
                    == copies[0]["path"]
                        .as_str()
                        .and_then(|path| Path::new(path).parent())
            }) {
                "Same parent folder"
            } else {
                "Different folders in one library root"
            };
            let mut parts = BTreeSet::new();
            if rank == 0 {
                for media in copies
                    .iter()
                    .filter_map(|copy| copy["media"].as_str())
                    .collect::<BTreeSet<_>>()
                {
                    parts.insert(group_parts(&self.db, media)?);
                }
            }
            out.push(json!({"reason":match rank{0=>"Confirmed OmniList game",1=>"Provider ID evidence",2=>"Same title and save namespace",_=>"Title or alias needs identity review"},
                "evidence":if rank == 0 {"Independently confirmed F95 or VNDB references for one OmniList game"} else {&evidence},
                "confirmed":rank==0,"distinctParts":parts.len()>1,"scope":scope,"copies":copies}));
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

pub(super) fn group_parts(db: &Connection, media: &str) -> Result<BTreeSet<String>> {
    let mut query = db.prepare(
        "SELECT i.title,i.path,i.version,p.version FROM installation i
        LEFT JOIN preference p ON p.installation=i.id WHERE i.media_id=?1 AND i.available=1
        AND i.id NOT IN (SELECT installation FROM embedded_copy)",
    )?;
    let mut rows = query.query([media])?;
    let mut parts = BTreeSet::new();
    while let Some(row) = rows.next()? {
        for column in 0..4 {
            let Some(value) = row.get::<_, Option<String>>(column)? else {
                continue;
            };
            let value = if column == 1 {
                Path::new(&value)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
            } else {
                &value
            };
            let value = value.replace('_', " ");
            parts.extend(metadata::part_markers(&value));
        }
    }
    Ok(parts)
}

fn group_preserves_separate_record(db: &Connection, media: &str) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(
        SELECT 1 FROM personal WHERE media_id=?1 AND (rating IS NOT NULL OR status IS NOT NULL OR progress IS NOT NULL)
        UNION ALL SELECT 1 FROM progress_record WHERE media=?1
        UNION ALL SELECT 1 FROM media_details WHERE media=?1
        UNION ALL SELECT 1 FROM active_installation WHERE media=?1
        UNION ALL SELECT 1 FROM artwork WHERE media=?1
        UNION ALL SELECT 1 FROM historical_save WHERE media=?1
        UNION ALL SELECT 1 FROM snapshot_owner WHERE media=?1
        UNION ALL SELECT 1 FROM review_note WHERE media=?1
        UNION ALL SELECT 1 FROM catalog_cache WHERE media=?1
        UNION ALL SELECT 1 FROM desktop_account_media WHERE media=?1
        UNION ALL SELECT 1 FROM desktop_enrollment WHERE media=?1
        UNION ALL SELECT 1 FROM companion_link WHERE media=?1
        UNION ALL SELECT 1 FROM companion_membership WHERE media=?1
        UNION ALL SELECT 1 FROM browser_inbox WHERE media=?1
        UNION ALL SELECT 1 FROM installation i WHERE i.media_id=?1 AND (
            i.available=0 OR EXISTS(SELECT 1 FROM embedded_copy WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM removed_installation WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM launch WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM session WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM snapshot WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM managed WHERE installation=i.id) OR
            EXISTS(SELECT 1 FROM grouping WHERE installation=i.id)))", [media], |row| row.get(0))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmed_groups_preserve_parts_and_keep_conflicting_records_separate() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let mut library = Library::open_with_external(scratch.path(), None)?;
        library.db.execute_batch("INSERT INTO root VALUES('main'),('archive');
          INSERT INTO media VALUES ('hill-a','Range Fixture'),('hill-b','Renamed Range'),
            ('part-a','Story Chapter 1'),('part-b','Story Epilogue'),('ss-a','SS'),('ss-b','SS'),('off','Inactive Copy');
          INSERT INTO installation VALUES
            ('i1','hill-a','main/A/Range','main','Range Fixture','1.2','main/A/Range/game.exe',1),
            ('i2','hill-b','archive/S/Range','archive','Renamed Range','2.0','archive/S/Range/game.exe',1),
            ('i3','part-a','main/story/chapter','main','Story Chapter 1','Chapter 1','main/story/chapter/play.exe',1),
            ('i4','part-b','main/story/epilogue','main','Story Epilogue','Epilogue','main/story/epilogue/play.exe',1),
            ('i5','ss-a','main/one/SS','main','SS','1.0',NULL,1),
            ('i6','ss-b','main/two/SS','main','SS','1.0',NULL,1),
            ('i7','off','main/missing','main','Inactive Copy','1.0',NULL,0);
          INSERT INTO personal(media_id,rating) VALUES('hill-a',8),('hill-b',9);
          INSERT INTO import_evidence VALUES('i1','A','A','fixture'),('i2','S','S','fixture');
          INSERT INTO save_location VALUES('i4','synthetic/saves');
          INSERT INTO preference VALUES('i4','main/story/epilogue/play.exe','Reviewed Epilogue',0);")?;
        for (media, entity, reference) in [
            ("hill-a", "100000000000000000000000", "932401"),
            ("hill-b", "100000000000000000000000", "932401"),
            ("part-a", "200000000000000000000000", "932402"),
            ("part-b", "200000000000000000000000", "932402"),
            ("off", "200000000000000000000000", "932402"),
        ] {
            let metadata = json!({"id":entity,"mediaType":"GAME","title":"Canonical fixture",
                "externalRefs":[{"provider":"F95","domain":"GAME","externalId":reference}]});
            library.db.execute(
                "INSERT INTO localgen_catalog_link VALUES(?,?,?,?)",
                params![
                    media,
                    format!("{RELEASE_ORIGIN}/"),
                    entity,
                    metadata.to_string()
                ],
            )?;
        }
        let before = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(
            (
                before["installations"].as_u64(),
                before["localGroups"].as_u64()
            ),
            (Some(6), Some(6))
        );
        assert_eq!(before["ready"], 1);
        let matches = library.matching_groups(RELEASE_ORIGIN)?;
        let rows = matches.as_array().unwrap();
        assert!(rows
            .iter()
            .any(|r| r["confirmed"] == true && r["scope"] == "Different library roots"));
        assert!(rows.iter().any(|r| r["confirmed"] == true
            && r["scope"] == "Same parent folder"
            && r["distinctParts"] == true));
        assert!(rows
            .iter()
            .any(|r| r["confirmed"] == false && r["evidence"] == "ss"));
        assert!(library
            .group_confirmed(RELEASE_ORIGIN, "ss-a", &["i6".into()])
            .is_err());
        assert!(library
            .group_confirmed(RELEASE_ORIGIN, "part-a", &["i7".into()])
            .is_err());
        assert!(library
            .group_confirmed(RELEASE_ORIGIN, "hill-a", &["i2".into()])
            .is_err());
        assert!(library
            .group_confirmed(RELEASE_ORIGIN, "part-a", &["i4".into()])
            .is_err());
        library.group("i4", Some("part-a"))?;
        let after = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(
            (
                after["installations"].as_u64(),
                after["localGroups"].as_u64()
            ),
            (Some(6), Some(5))
        );
        assert_eq!(after["ready"], 2);
        let view = library.library()?;
        let copy = view["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "i4")
            .unwrap();
        assert_eq!(copy["media"], "part-a");
        assert_eq!(copy["launcher"], "main/story/epilogue/play.exe");
        assert_eq!(copy["version"], "Reviewed Epilogue");
        assert_eq!(copy["saves"], json!(["synthetic/saves"]));
        assert_eq!(
            library.strings(
                "SELECT cast(rating as text) FROM personal ORDER BY rating",
                []
            )?,
            ["8.0", "9.0"]
        );
        assert_eq!(
            library.strings(
                "SELECT grade FROM import_evidence ORDER BY installation",
                []
            )?,
            ["A", "S"]
        );
        library.group("i4", None)?;
        assert_eq!(library.localgen_preview(RELEASE_ORIGIN, true)?, before);
        Ok(())
    }
}
