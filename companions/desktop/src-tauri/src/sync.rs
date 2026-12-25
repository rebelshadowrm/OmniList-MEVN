use super::*;
use reqwest::{
    blocking::{Client, Response},
    Method,
};
use std::collections::{BTreeMap, HashMap};

fn state(value: &str) -> &str {
    match value {
        "playing" => "in_progress",
        "completed" => "completed",
        "dropped" => "dropped",
        "on-hold" => "on_hold",
        _ => "unstarted",
    }
}
fn site_state(value: &str) -> &str {
    match value {
        "in_progress" | "caught_up" => "playing",
        "completed" => "completed",
        "dropped" => "dropped",
        "on_hold" => "on-hold",
        _ => "planning",
    }
}
fn projection(item: &Value) -> Value {
    json!({"rating":item["rating"],"status":item["status"],"progress":item["progress"],"updatedAt":item["updatedAt"],
        "playedVersion":item["playedVersion"]["value"],"personalTags":item["personalTags"]})
}
impl Library {
    fn sync_local(&self, media: &str) -> Result<Value> {
        let personal=self.objects("SELECT json_object('rating',rating,'status',status,'progress',progress) FROM personal WHERE media_id=?",media)?.pop().unwrap_or_default();
        let progress=self.objects("SELECT json_object('state',state,'playedVersion',played_version,'followed',followed) FROM progress_record WHERE media=?",media)?.pop().unwrap_or_default();
        let tags=self.objects("SELECT json_object('tags',json(tags),'collection',collection) FROM media_details WHERE media=?",media)?.pop().unwrap_or_default();
        Ok(
            json!({"rating":personal["rating"],"progress":personal["progress"].as_str().and_then(|v|v.parse::<f64>().ok()),"state":progress["state"],
            "playedVersion":progress["playedVersion"],"followed":progress["followed"],"tags":tags["tags"],"collection":tags["collection"]}),
        )
    }
    pub(super) fn sync_preview(&self) -> Result<Value> {
        catalog::with_account(&self.home, |client, account| {
            ensure!(
                account.device.is_none(),
                "Use Companion sync for a linked account"
            );
            let path = format!("api/media-list/{}", account.id);
            let remote = catalog::authenticated(client, account, |c, a| {
                Ok(c.get(a.origin.join(&path)?)
                    .query(&[("mediaType", "GAME"), ("source", "OMNILIST")])
                    .bearer_auth(&a.access)
                    .send()?)
            })?;
            // Watchlist observations are their own backend contract.
            let discovery = catalog::authenticated(client, account, |c, a| {
                Ok(c.get(a.origin.join("api/discovery")?)
                    .bearer_auth(&a.access)
                    .send()?)
            });
            let watchlist = discovery
                .as_ref()
                .ok()
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut watches = HashMap::new();
            for r in &watchlist {
                if let Some(entity) = r["entityId"]
                    .as_str()
                    .filter(|x| catalog::entity_id(x).is_ok())
                {
                    let watch = r["state"] == "watchlist";
                    let choice = watches.entry(entity.to_owned()).or_insert((false, r));
                    if watch {
                        *choice = (true, r);
                    }
                }
            }
            let remote = remote
                .as_array()
                .context("Expected an OmniList game list")?;
            let mut index = BTreeMap::<String, Value>::new();
            for item in remote {
                let Some(entity) = item["catalogEntityId"]
                    .as_str()
                    .or_else(|| item["externalId"].as_str())
                    .filter(|id| catalog::entity_id(id).is_ok())
                else {
                    continue;
                };
                index.insert(entity.to_owned(), item.clone());
            }
            for (entity, (followed, item)) in &watches {
                if *followed {
                    index
                        .entry(entity.clone())
                        .or_insert_with(|| json!({"title":item["title"]}));
                }
            }
            let mut query=self.db.prepare("SELECT c.entity,c.media,m.title FROM catalog_cache c JOIN media m ON m.id=c.media WHERE c.origin=?")?;
            let mut local = HashMap::new();
            for row in query.query_map([account.origin.as_str()], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })? {
                let (entity, media, title) = row?;
                local.insert(entity.clone(), (media, title));
                index.entry(entity).or_insert(Value::Null);
            }
            let mut rows = vec![];
            let mut unchanged = 0;
            for (entity, item) in index {
                let location = local.get(&entity);
                let local_fields = location
                    .map(|(id, _)| self.sync_local(id))
                    .transpose()?
                    .unwrap_or_default();
                let title = location
                    .map(|(_, title)| title.as_str())
                    .or_else(|| item["title"].as_str())
                    .unwrap_or("Website game");
                let follow = watches
                    .get(&entity)
                    .map(|(f, r)| json!({"followed":f,"id":r["_id"],"revision":r["revision"]}));
                let observed =
                    json!({"remote":projection(&item),"follow":follow,"local":local_fields});
                let previous: Option<String> = self
                    .db
                    .query_row(
                        "SELECT remote FROM sync_cursor WHERE origin=? AND account=? AND entity=?",
                        params![account.origin.as_str(), account.id, entity],
                        |r| r.get(0),
                    )
                    .optional()?;
                if previous.as_deref() == Some(&observed.to_string()) {
                    unchanged += 1;
                    continue;
                }
                rows.push(json!({"entity":entity,"media":location.map(|(id,_)|id),"title":title,"remote":observed["remote"],
                    "follow":observed["follow"],"local":observed["local"],"serverHasEntry":!item.is_null()}));
            }
            let token = id();
            self.db.execute("DELETE FROM sync_plan WHERE origin=? AND account=? AND created<datetime('now','-1 day')",params![account.origin.as_str(),account.id])?;
            self.db.execute(
                "INSERT INTO sync_plan(id,origin,account,rows) VALUES(?,?,?,?)",
                params![
                    token,
                    account.origin.as_str(),
                    account.id,
                    json!({"rows":rows,"generation":account.generation}).to_string()
                ],
            )?;
            Ok(
                json!({"id":token,"rows":rows,"unchanged":unchanged,"watchlistAvailable":discovery.is_ok()}),
            )
        })
    }
    pub(super) fn sync_apply(
        &mut self,
        token: &str,
        entities: &[String],
        direction: &str,
    ) -> Result<Value> {
        ensure!(
            matches!(direction, "pull" | "publish"),
            "Select a sync direction"
        );
        ensure!(
            !entities.is_empty() && entities.len() <= 50,
            "Select 1 to 50 records per batch"
        );
        let (server, owner, rows): (String, String, String) = self.db.query_row(
            "SELECT origin,account,rows FROM sync_plan WHERE id=?",
            [token],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let preview: Value = serde_json::from_str(&rows)?;
        let rows = preview["rows"]
            .as_array()
            .context("Create a fresh account preview")?;
        let mut outcomes = vec![];
        catalog::with_account(&self.home.clone(), |client, account| {
            ensure!(
                account.device.is_none()
                    && account.origin.as_str() == server
                    && account.id == owner
                    && preview["generation"] == account.generation,
                "Create a new preview for the current OmniList sign-in"
            );
            for entity in entities {
                let row = rows
                    .iter()
                    .find(|r| r["entity"] == *entity)
                    .context("Record was absent from the preview")?;
                let result = self.sync_one(client, account, entity, row, direction);
                outcomes.push(result.unwrap_or_else(
                    |e| json!({"title":row["title"],"entity":entity,"error":e.to_string()}),
                ));
            }
            Ok(json!({"rows":outcomes}))
        })
    }
    fn sync_one(
        &mut self,
        client: &Client,
        account: &mut catalog::Account,
        entity: &str,
        row: &Value,
        direction: &str,
    ) -> Result<Value> {
        catalog::entity_id(entity)?;
        let server = account.origin.as_str().to_owned();
        let existing: Option<String> = self
            .db
            .query_row(
                "SELECT media FROM catalog_cache WHERE origin=? AND entity=?",
                params![server, entity],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(
            existing.as_deref() == row["media"].as_str(),
            "Local catalog link changed; create a new preview"
        );
        if let Some(media) = &existing {
            ensure!(
                self.sync_local(media)? == row["local"],
                "Local metadata changed; create a new preview"
            );
        }
        let path = format!("api/library/games/{entity}");
        let get = |c: &Client, a: &catalog::Account| -> Result<Response> {
            Ok(c.get(a.origin.join(&path)?).bearer_auth(&a.access).send()?)
        };
        let remote = catalog::authenticated(client, account, get)?;
        if let Some(stamp) = row["remote"]["updatedAt"].as_str() {
            ensure!(
                remote["updatedAt"] == stamp,
                "Website metadata changed; create a new preview"
            );
        }
        let mut resulting = remote;
        let media = if direction == "pull" {
            let media = match existing {
                Some(media) => media,
                None => {
                    let media = id();
                    self.db.execute(
                        "INSERT INTO media VALUES(?,?)",
                        params![media, row["title"].as_str().unwrap_or("Website game")],
                    )?;
                    self.catalog_link(&server, &media, entity)?;
                    media
                }
            };
            let mut local = self.sync_local(&media)?;
            let remote = projection(&resulting);
            let tx = crate::database::writer(&self.db,"sync")?;
            if remote["rating"].is_number() || remote["status"].is_string() {
                tx.execute("INSERT INTO personal(media_id,rating,status,progress) VALUES(?,?,?,?) ON CONFLICT(media_id) DO UPDATE SET rating=coalesce(excluded.rating,personal.rating),status=coalesce(excluded.status,personal.status),progress=coalesce(excluded.progress,personal.progress)",params![media,remote["rating"].as_f64(),remote["status"].as_str(),remote["progress"].as_f64().map(|x|x.to_string())])?;
            }
            let played = remote["playedVersion"]
                .as_str()
                .filter(|v| !v.is_empty())
                .or_else(|| local["playedVersion"].as_str());
            let mut next = remote["status"]
                .as_str()
                .map(state)
                .or_else(|| local["state"].as_str())
                .unwrap_or("unstarted");
            if next == "in_progress"
                && local["state"] == "caught_up"
                && local["playedVersion"].as_str() == played
            {
                next = "caught_up";
            }
            let followed = row["follow"]["followed"]
                .as_bool()
                .unwrap_or(local["followed"].as_i64() == Some(1));
            tx.execute("INSERT INTO progress_record VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(media) DO UPDATE SET state=excluded.state,played_version=excluded.played_version,followed=excluded.followed,updated=CURRENT_TIMESTAMP",params![media,next,played,followed])?;
            if let Some(tags) = remote["personalTags"].as_array() {
                let tags = tags
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|v| v.len() <= 100)
                    .take(40)
                    .collect::<Vec<_>>();
                tx.execute("INSERT INTO media_details VALUES(?,'[]',?,'','') ON CONFLICT(media) DO UPDATE SET tags=excluded.tags",params![media,json!(tags).to_string()])?;
            }
            tx.commit()?;
            // Use the acknowledged snapshot for incremental comparisons.
            local = self.sync_local(&media)?;
            self.record_sync_cursor(account, entity, row, &local)?;
            media
        } else {
            let media = existing.context("Pull or link the website game before publishing")?;
            let local = self.sync_local(&media)?;
            let mut fields = serde_json::Map::new();
            if let Some(rating) = local["rating"]
                .as_f64()
                .filter(|n| (0.0..=10.0).contains(n))
            {
                fields.insert("rating".into(), json!(rating));
            }
            if let Some(state) = local["state"].as_str() {
                fields.insert("status".into(), json!(site_state(state)));
            }
            if let Some(version) = local["playedVersion"].as_str() {
                fields.insert("playedVersion".into(), json!({"value":version}));
            }
            if let Some(progress) = local["progress"]
                .as_f64()
                .filter(|n| (0.0..=100.0).contains(n))
            {
                fields.insert("progress".into(), json!(progress));
            }
            if let Some(tags) = local["tags"].as_array() {
                ensure!(
                    tags.len() <= 30
                        && tags
                            .iter()
                            .all(|t| t.as_str().is_some_and(|s| s.len() <= 60)),
                    "Website supports up to 30 tags of 60 bytes"
                );
                fields.insert("personalTags".into(), json!(tags));
            }
            if !fields.is_empty() {
                resulting = catalog::authenticated(client, account, |c, a| {
                    Ok(c.put(a.origin.join(&path)?)
                        .json(&fields)
                        .bearer_auth(&a.access)
                        .send()?)
                })?;
            }
            if let Some(id) = row["follow"]["id"]
                .as_str()
                .filter(|id| catalog::entity_id(id).is_ok())
            {
                let followed = local["followed"].as_i64() == Some(1);
                if let Some(remote_followed) = row["follow"]["followed"].as_bool() {
                    if remote_followed != followed {
                        let path = format!("api/discovery/{id}");
                        catalog::authenticated(client, account, |c, a| {
                            Ok(c.request(Method::PATCH,a.origin.join(&path)?)
                            .json(&json!({"revision":row["follow"]["revision"],"action":"state","state":if followed{"watchlist"}else{"discovered"}})).bearer_auth(&a.access).send()?)
                        })?;
                    }
                }
            }
            let mut next = row.clone();
            next["remote"] = projection(&resulting);
            self.record_sync_cursor(account, entity, &next, &local)?;
            media
        };
        Ok(json!({"entity":entity,"media":media,"title":row["title"],"applied":true}))
    }
    fn record_sync_cursor(
        &self,
        a: &catalog::Account,
        entity: &str,
        row: &Value,
        local: &Value,
    ) -> Result<()> {
        let cursor = json!({"remote":row["remote"],"follow":row["follow"],"local":local});
        self.db.execute(
            "INSERT OR REPLACE INTO sync_cursor VALUES(?,?,?,?)",
            params![a.origin.as_str(), a.id, entity, cursor.to_string()],
        )?;
        Ok(())
    }
}
