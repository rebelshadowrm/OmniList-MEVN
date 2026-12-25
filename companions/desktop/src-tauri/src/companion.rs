use super::*;
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::{btree_map::Entry, BTreeMap, HashMap, HashSet};

fn game_kind(kind: &Value) -> bool {
    matches!(kind.as_str(), Some("GAME" | "VN" | "AVN"))
}

fn game_ref(reference: &Value) -> Option<(String, String)> {
    // Existing v1 cache entries predate the domain field.
    if !reference["domain"].is_null() && reference["domain"] != "GAME"
        || !reference["verification"].is_null() && reference["verification"] != "verified"
    {
        return None;
    }
    let provider = reference["provider"].as_str()?.to_ascii_uppercase();
    let external = browser_inbox::canonical_source(&provider, reference["externalId"].as_str()?)?;
    Some((provider, external))
}

pub(super) fn verified_game_refs(row: &Value) -> impl Iterator<Item = (String, String)> + '_ {
    // Work completeness describes the public page. On current Websites,
    // source verification is explicit and takes precedence in both directions.
    // Only old responses without coverage use the historical page heuristic.
    let public = row["media"]["provisional"] != true;
    let refs = row["media"]["externalRefs"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let coverage = row.get("verifiedProviders");
    let legacy = row["media"]["workState"].is_null() || row["media"]["workState"] == "identified";
    refs.iter().filter_map(move |reference| {
        let (provider, id) = game_ref(reference)?;
        let verified = if reference["verification"] == "verified" {
            true
        } else if let Some(list) = coverage.filter(|_| matches!(provider.as_str(), "F95" | "VNDB")) {
            // Coverage names one provider, not a particular ID among competing IDs.
            list.as_array().is_some_and(|values| values.iter().any(|p| *p == provider))
                && !refs.iter().filter_map(game_ref).any(|(p, other)| p == provider && other != id)
        } else {
            legacy
        };
        (public && verified).then_some((provider, id))
    }).chain(
        row["sourceClaims"].as_array().into_iter().flatten()
            .filter(move |claim| public && claim["verification"] == "verified")
            .filter_map(game_ref),
    )
}
pub(super) fn status(value: &str) -> &str {
    match value {
        "playing" | "repeating" => "in_progress",
        "caught-up" => "caught_up",
        "completed" => "completed",
        "dropped" => "dropped",
        "on-hold" | "paused" => "on_hold",
        _ => "unstarted",
    }
}
pub(super) fn outbound_state(value: &str) -> &str {
    match value {
        "in_progress" | "caught_up" => "playing",
        "completed" => "completed",
        "dropped" => "dropped",
        "on_hold" => "on-hold",
        _ => "planning",
    }
}
fn sanitize(change: &Value) -> Option<Value> {
    let id = change["id"]
        .as_str()
        .and_then(|id| catalog::entity_id(id).ok())?;
    let revision = change["revision"].as_u64()?;
    let kind = change["type"].as_str()?;
    if !matches!(kind, "tracking" | "collection") {
        return None;
    }
    let value = &change["value"];
    let projected = if change["deleted"] == true {
        Value::Null
    } else if kind == "collection" {
        let name = value["name"].as_str()?;
        let ids = value["mediaIds"]
            .as_array()?
            .iter()
            .filter_map(Value::as_str)
            .filter(|id| catalog::entity_id(id).is_ok())
            .take(500)
            .collect::<Vec<_>>();
        json!({"name":name,"mediaIds":ids})
    } else {
        let media = &value["media"];
        if !game_kind(&media["kind"]) {
            return None;
        }
        catalog::entity_id(media["id"].as_str()?).ok()?;
        let played = &value["lastPlayedVersion"];
        let refs = media["externalRefs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(game_ref)
            .map(|(provider, id)| json!({"domain":"GAME","provider":provider,"externalId":id}))
            .collect::<Vec<_>>();
        json!({"media":{"id":media["id"],"title":media["title"],"externalRefs":refs,"provisional":media["provisional"],"workState":media["workState"]},
            "rating":value["rating"],"status":value["status"],"progress":value["progress"],"progressUnit":value["progressUnit"],
            "playedVersion":played["value"],"following":value["following"],"personalTags":value["personalTags"]})
    };
    Some(json!({"type":kind,"id":id,"revision":revision,"value":projected}))
}
fn request_key(plan: &str, suffix: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("{plan}:{suffix}").as_bytes())
    )
}

impl Library {
    pub(super) fn companion_local(&self, media: &str) -> Result<Value> {
        Ok(self.objects(
            "SELECT json_object('rating',p.rating,'progress',p.progress,'state',r.state,'playedVersion',r.played_version,'followed',r.followed,'collection',d.collection) FROM media m LEFT JOIN personal p ON p.media_id=m.id LEFT JOIN progress_record r ON r.media=m.id LEFT JOIN media_details d ON d.media=m.id WHERE m.id=?",
            media)?.pop().unwrap_or_default())
    }
    pub(super) fn fetch_companion(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        reset: bool,
    ) -> Result<u64> {
        let origin = account.origin.as_str().to_owned();
        let owner = account.id.clone();
        {
            let tx=crate::database::writer(&self.db,"sync_begin")?;
            tx.execute("UPDATE companion_coverage SET complete=0 WHERE origin=? AND account=? AND complete<>0",
               params![origin,owner])?;
            tx.commit()?;
        }
        let mut after = if reset {
            0
        } else {
            self.db
                .query_row(
                    "SELECT cursor FROM companion_cursor WHERE origin=? AND account=?",
                    params![origin, owner],
                    |r| r.get::<_, u64>(0),
                )
                .optional()?
                .unwrap_or(0)
        };
        // Share one retry across the refresh so slow pages cannot each extend it.
        let retry = Cell::new(true);
        loop {
            let response = requests::read(client, account, &retry, |c, a| {
                Ok(c.get(a.origin.join("api/companion/v1/sync")?)
                    .query(&[("after", after), ("limit", 100)])
                    .bearer_auth(&a.access)
                    .send()?)
            }).map_err(|e| if e.downcast_ref::<reqwest::Error>().is_some_and(|error| error.is_timeout()) {
                e.context("OmniList sync page timed out. Refresh to resume from the last saved page")
            } else {e})?;
            let returned = response["cursor"]
                .as_u64()
                .context("Invalid companion cursor")?;
            ensure!(response.get("ownerId").is_none_or(|id| id == &owner),
                "Account page belongs to another owner");
            let changes = response["changes"]
                .as_array()
                .context("Invalid companion changes")?;
            let more = response["hasMore"]
                .as_bool()
                .context("Invalid companion pagination")?;
            ensure!(
                returned >= after && (response["hasMore"] != true || returned > after),
                "Companion cursor did not advance"
            );
            let tx = crate::database::writer(&self.db,"sync_page")?;
            if reset && after == 0 || changes.iter().any(|c| c["type"] == "tracking") {
                tx.execute(
                    "UPDATE companion_claim_coverage SET complete=0 WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
            }
            if reset && after == 0 {
                tx.execute(
                    "DELETE FROM companion_revised_cursor WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
                tx.execute(
                    "DELETE FROM companion_change WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
                tx.execute(
                    "DELETE FROM companion_ack WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
            }
            for raw in changes {
                let Some(change) = sanitize(raw) else {
                    ensure!(
                        raw["type"] != "tracking"
                            || raw["deleted"] != true
                                && raw["value"]["media"]["kind"].is_string()
                                && !game_kind(&raw["value"]["media"]["kind"]),
                        "Incomplete game tracking page. Refresh account evidence."
                    );
                    continue;
                };
                tx.execute(
                    "INSERT INTO companion_change VALUES(?,?,?,?,?,?) ON CONFLICT(origin,account,kind,resource)
                     DO UPDATE SET revision=excluded.revision,value=excluded.value WHERE excluded.revision>companion_change.revision",
                    params![
                        origin,
                        owner,
                        change["type"].as_str(),
                        change["id"].as_str(),
                        change["revision"].as_u64(),
                        change["value"].to_string()
                    ],
                )?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO companion_cursor VALUES(?,?,?)",
                params![origin, owner, returned],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO companion_coverage VALUES(?,?,?)",
                params![origin, owner, response["hasMore"] == false],
            )?;
            tx.commit()?;
            after = returned;
            if !more {
                return Ok(after);
            }
        }
    }
    pub(super) fn fetch_revised_game_tracking(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
    ) -> Result<()> {
        let origin = account.origin.as_str().to_owned();
        let owner = account.id.clone();
        let mut after = self
            .db
            .query_row(
                "SELECT cursor FROM companion_revised_cursor WHERE origin=? AND account=?",
                params![origin, owner],
                |r| r.get::<_, u64>(0),
            )
            .optional()?
            .unwrap_or(0);
        {
            let tx=crate::database::writer(&self.db,"sync_begin")?;
            tx.execute("UPDATE companion_coverage SET complete=0 WHERE origin=? AND account=? AND complete<>0",
               params![origin,owner])?;
            tx.commit()?;
        }
        let retry=Cell::new(true);
        loop {
            let page = requests::read(client, account, &retry, |c, a| {
                Ok(c.get(a.origin.join("api/companion/v1/sync")?)
                    .bearer_auth(&a.access)
                    .query(&[("after", after), ("limit", 100), ("savedWorkRevision", 1), ("gameLinks", 1)])
                    .send()?)
            })?;
            let cursor = page["cursor"]
                .as_u64()
                .context("Invalid saved-work cursor")?;
            ensure!(page.get("ownerId").is_none_or(|id| id == &owner),
                "Saved-work page belongs to another owner");
            let more = page["hasMore"]
                .as_bool()
                .context("Invalid saved-work pagination")?;
            ensure!(
                cursor >= after && (!more || cursor > after),
                "Saved-work cursor did not advance"
            );
            let tx = crate::database::writer(&self.db,"sync_page")?;
            for change in page["changes"]
                .as_array()
                .context("Invalid saved-work changes")?
            {
                if change["type"] != "tracking" || change["deleted"] == true {
                    continue;
                }
                let binding = &change["value"];
                let tracking = &binding["tracking"];
                // The revised binding omits the work title and kind. The ordinary
                // sync supplies those fields and filters reading entries.
                if !tracking
                    .as_object()
                    .is_some_and(|fields| fields.contains_key("lastPlayedVersion"))
                {
                    continue;
                }
                let revision = change["revision"]
                    .as_u64()
                    .context("Invalid saved-work revision")?;
                let resource = catalog::entity_id(change["id"].as_str().unwrap_or_default())?;
                let entity = catalog::entity_id(binding["mediaId"].as_str().unwrap_or_default())?;
                ensure!(
                    binding["trackingId"] == resource && binding["trackingRevision"] == revision,
                    "Unexpected saved-work binding"
                );
                if self
                    .db
                    .query_row(
                        "SELECT cursor FROM companion_cursor WHERE origin=? AND account=?",
                        params![origin, owner],
                        |r| r.get::<_, u64>(0),
                    )
                    .optional()?
                    .unwrap_or(0)
                    < revision
                {
                    // A change arrived between the two feeds. Commit only the
                    // cursor through the preceding cached changes and resume later.
                    tx.execute(
                        "UPDATE companion_coverage SET complete=0 WHERE origin=? AND account=?",
                        params![origin, owner],
                    )?;
                    tx.commit()?;
                    anyhow::bail!("Account changed during sync. Refresh to finish the readback.");
                }
                tx.execute("UPDATE companion_change SET value=json_set(value,'$.status',?6,'$.savedWorkRevision',1,
                    '$.accountInstalledVersion',?7,'$.media.workState',coalesce(?8,json_extract(value,'$.media.workState')),
                    '$.visibility',?9)
                    WHERE origin=?1 AND account=?2 AND kind='tracking'
                    AND resource=?3 AND revision=?4 AND json_extract(value,'$.media.id')=?5",
                    params![origin, owner, resource, revision, entity, tracking["status"].as_str(), tracking["installedVersion"]["value"].as_str(),binding["workState"].as_str(), tracking["visibility"].as_str()])?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO companion_revised_cursor VALUES(?,?,?)",
                params![origin, owner, cursor],
            )?;
            if !more && !page["gameLinks"].is_null() {
                let coverage = &page["gameLinks"];
                ensure!(
                    coverage["revision"] == 1 && coverage["ownerId"] == owner,
                    "Provider verification belongs to a different account."
                );
                let verified = coverage["byMedia"]
                    .as_object()
                    .context("Missing provider verification.")?;
                let chosen: HashSet<_> = coverage["chosenPlans"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let mut query = tx.prepare(
                    "SELECT resource,json_extract(value,'$.media.id'),json_extract(value,'$.verifiedProviders'),
                            coalesce(json_extract(value,'$.statusChosen'),0),json_extract(value,'$.vndbLookup')
                     FROM companion_change WHERE origin=? AND account=? AND kind='tracking' AND value!='null'
                     AND json_type(value,'$.media.id')='text'",
                )?;
                let cached = query
                    .query_map(params![origin, owner], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, bool>(3)?,
                            row.get::<_, Option<String>>(4)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                drop(query);
                let mut save = tx.prepare(
                    "UPDATE companion_change SET value=json_set(value,'$.verifiedProviders',json(?),'$.statusChosen',json(?),'$.vndbLookup',?)
                     WHERE origin=? AND account=? AND kind='tracking' AND resource=?",
                )?;
                for (resource, entity, previous, prior_status, prior_lookup) in cached {
                    let links = verified.get(&entity).cloned().unwrap_or_else(|| json!([]));
                    ensure!(
                        links
                            .as_array()
                            .is_some_and(|v| v.iter().all(|p| p == "F95" || p == "VNDB")),
                        "Invalid provider verification."
                    );
                    let encoded = links.to_string();
                    let protected = chosen.contains(resource.as_str());
                    let lookup = coverage["vndbLookups"][&entity].as_str().filter(|s| {
                        matches!(
                            *s,
                            "queued" | "waiting" | "review" | "no-match" | "incomplete" | "skipped"
                        )
                    });
                    if previous.as_deref() != Some(encoded.as_str())
                        || protected != prior_status
                        || prior_lookup.as_deref() != lookup
                    {
                        save.execute(params![
                            encoded,
                            protected.to_string(),
                            lookup,
                            origin,
                            owner,
                            resource
                        ])?;
                    }
                }
            }
            if !more {
                tx.execute(
                    "UPDATE companion_coverage SET complete=1 WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
            }
            tx.commit()?;
            after = cursor;
            if !more {
                return Ok(());
            }
        }
    }
    fn read_source_claims(
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        tracking: &str,
    ) -> Result<Vec<Value>> {
        catalog::entity_id(tracking)?;
        let path = format!("api/companion/v1/tracking/{tracking}/game-source-claims");
        let mut after = None::<String>;
        let mut claims = vec![];
        loop {
            crate::update_barrier::checkpoint()?;
            let page = catalog::authenticated(client, account, |c, a| {
                let mut request = c.get(a.origin.join(&path)?).bearer_auth(&a.access);
                if let Some(cursor) = &after {
                    request = request.query(&[("after", cursor)]);
                }
                Ok(request.send()?)
            })?;
            ensure!(
                page["trackingId"] == tracking,
                "Claim page belongs to a different tracking row"
            );
            for claim in page["claims"]
                .as_array()
                .context("Invalid source claim page")?
            {
                ensure!(
                    claim["domain"] == "GAME"
                        && matches!(
                            claim["verification"].as_str(),
                            Some("verified" | "unverified")
                        )
                        && claim["provider"].is_string()
                        && claim["externalId"].is_string(),
                    "Invalid game source claim"
                );
                claims.push(json!({"domain":"GAME","provider":claim["provider"],
                    "externalId":claim["externalId"],"verification":claim["verification"]}));
            }
            if page["next"].is_null() {
                return Ok(claims);
            }
            let next = catalog::entity_id(page["next"].as_str().unwrap_or_default())?;
            ensure!(
                after.as_deref().is_none_or(|cursor| cursor < next),
                "Claim cursor did not advance"
            );
            after = Some(next.to_owned());
        }
    }

    pub(super) fn refresh_review_account(&mut self) -> Result<Value> {
        catalog::with_account(&self.home.clone(), |client, account| {
            ensure!(
                account.device.is_some(),
                "Sign in through the OmniList website first"
            );
            device_link::confirm_active(client, account)?;
            let origin = account.origin.to_string();
            let owner = account.id.clone();
            let tx = crate::database::writer(&self.db, "claims_begin")?;
            tx.execute(
                "INSERT INTO companion_claim_coverage VALUES(?,?,0)
                 ON CONFLICT(origin,account) DO UPDATE SET complete=0 WHERE complete<>0",
                params![origin, owner],
            )?;
            tx.commit()?;
            let capabilities = catalog::saved_work(client, account)?;
            self.refresh_interests(client, account, &capabilities)?;
            // Refresh legacy cache rows that predate coverage and itch references.
            let cached: bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM companion_coverage WHERE origin=? AND account=?)",
                params![account.origin.as_str(), account.id],
                |row| row.get(0),
            )?;
            self.fetch_companion(client, account, !cached)?;
            if capabilities["gameEnrollment"] == true {
                self.fetch_revised_game_tracking(client, account)?;
            }
            if capabilities["gameSourceClaims"]["revision"] == 1 {
                let mut results = vec![];
                for (tracking, revision, value) in self.desktop_tracking(account)? {
                    ensure!(
                        value["savedWorkRevision"] == 1,
                        "Missing saved-work details. Refresh the account before comparing sources."
                    );
                    let claims = Self::read_source_claims(client, account, &tracking)?;
                    results.push((tracking, revision, claims));
                }
                let tx = crate::database::writer(&self.db,"sync_page")?;
                let count:usize = tx.query_row("SELECT count(*) FROM companion_change WHERE origin=? AND account=? AND kind='tracking' AND value!='null'",
                    params![origin,owner],|r| r.get(0))?;
                ensure!(
                    count == results.len(),
                    "Account changed during source review. Refresh again."
                );
                for (tracking, revision, claims) in results {
                    ensure!(tx.execute("UPDATE companion_change SET value=json_set(value,'$.sourceClaims',json(?))
                        WHERE origin=? AND account=? AND kind='tracking' AND resource=? AND revision=?",
                        params![json!(claims).to_string(),origin,owner,tracking,revision])? == 1,
                        "Account changed during source review. Refresh again.");
                }
                tx.execute(
                    "UPDATE companion_claim_coverage SET complete=1 WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
                tx.commit()?;
            } else {
                let tx = crate::database::writer(&self.db, "claims_unavailable")?;
                tx.execute(
                    "DELETE FROM companion_claim_coverage WHERE origin=? AND account=?",
                    params![origin, owner],
                )?;
                tx.commit()?;
            }
            self.link_desktop_account(account)?;
            Ok(json!(true))
        })
    }
    pub(super) fn companion_preview(&self, reset: bool) -> Result<Value> {
        catalog::with_account(&self.home.clone(), |client, a| {
            let cursor = self.fetch_companion(client, a, reset)?;
            let server = a.origin.as_str();
            let mut by_entity = HashMap::<String, String>::new();
            let mut ambiguous = HashSet::new();
            let mut ids=self.db.prepare("SELECT entity,media FROM catalog_cache WHERE origin=?1 UNION SELECT entity,media FROM companion_link WHERE origin=?1")?;
            for row in ids.query_map([server], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (entity, media) = row?;
                if let Some(previous) = by_entity.insert(entity.clone(), media.clone()) {
                    if previous != media {
                        ambiguous.insert(entity);
                    }
                }
            }
            let mut changes=self.db.prepare("SELECT kind,resource,revision,value FROM companion_change WHERE origin=? AND account=? AND value!='null' ORDER BY kind,resource")?;
            let mut collections = vec![];
            let mut tracking = BTreeMap::new();
            for row in changes.query_map(params![server, a.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })? {
                let (kind, id, revision, value) = row?;
                let value: Value = serde_json::from_str(&value)?;
                if kind == "collection" {
                    collections.push(json!({"id":id,"revision":revision,"name":value["name"],"mediaIds":value["mediaIds"]}));
                } else if let Some(entity) = value["media"]["id"].as_str() {
                    let entity = entity.to_owned();
                    match tracking.entry(entity) {
                        Entry::Occupied(mut existing) => {
                            existing.insert(json!({"error":"Multiple remote tracking records share this identity"}));
                        }
                        Entry::Vacant(vacant) => {
                            vacant.insert(json!({"id":id,"revision":revision,"value":value}));
                        }
                    }
                }
            }
            for entity in by_entity.keys() {
                tracking.entry(entity.clone()).or_insert(Value::Null);
            }
            let mut rows = vec![];
            let mut unchanged = 0;
            for (entity, change) in tracking {
                let media = by_entity.get(&entity).cloned();
                let local = media
                    .as_deref()
                    .map(|m| self.companion_local(m))
                    .transpose()?
                    .unwrap_or_default();
                let revision = change["revision"].as_u64().unwrap_or(0);
                let memberships = collections
                    .iter()
                    .filter(|r| {
                        r["mediaIds"]
                            .as_array()
                            .is_some_and(|ids| ids.contains(&json!(entity)))
                    })
                    .map(|r| json!({"id":r["id"],"name":r["name"],"revision":r["revision"]}))
                    .collect::<Vec<_>>();
                let fingerprint =
                    json!({"revision":revision,"collections":memberships,"local":local})
                        .to_string();
                let ack:Option<String>=self.db.query_row("SELECT fingerprint FROM companion_ack WHERE origin=? AND account=? AND entity=?",params![server,a.id,entity],|r|r.get(0)).optional()?;
                if ack.as_deref() == Some(&fingerprint) {
                    unchanged += 1;
                    continue;
                }
                let title = if let Some(media) = &media {
                    self.db
                        .query_row("SELECT title FROM media WHERE id=?", [media], |r| {
                            r.get::<_, String>(0)
                        })?
                } else {
                    change["value"]["media"]["title"]
                        .as_str()
                        .unwrap_or("Website game")
                        .to_owned()
                };
                let error = if ambiguous.contains(&entity) {
                    json!("This website identity is linked to several local games")
                } else {
                    change["error"].clone()
                };
                rows.push(json!({"entity":entity,"media":media,"title":title,"revision":revision,"remote":change["value"],"collections":memberships,
                    "local":local,"error":error,"fingerprint":fingerprint}));
            }
            let plan = id();
            self.db.execute("DELETE FROM companion_plan WHERE origin=? AND account=? AND created<datetime('now','-1 day')",params![server,a.id])?;
            self.db.execute(
                "INSERT INTO companion_plan(id,origin,account,payload) VALUES(?,?,?,?)",
                params![
                    plan,
                    server,
                    a.id,
                    json!({"rows":rows,"collections":collections,"cursor":cursor,"generation":a.generation}).to_string()
                ],
            )?;
            Ok(json!({"id":plan,"rows":rows,"unchanged":unchanged,"cursor":cursor}))
        })
    }
    pub(super) fn companion_apply(
        &mut self,
        plan: &str,
        entities: &[String],
        direction: &str,
        publish_collections: bool,
    ) -> Result<Value> {
        ensure!(
            matches!(direction, "pull" | "publish") && !entities.is_empty() && entities.len() <= 50,
            "Choose a direction and 1 to 50 games"
        );
        let (origin, account, payload): (String, String, String) = self.db.query_row(
            "SELECT origin,account,payload FROM companion_plan WHERE id=?",
            [plan],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let p: Value = serde_json::from_str(&payload)?;
        let cursor: u64 = self.db.query_row(
            "SELECT cursor FROM companion_cursor WHERE origin=? AND account=?",
            params![origin, account],
            |r| r.get(0),
        )?;
        ensure!(
            p["cursor"].as_u64() == Some(cursor),
            "The website preview changed. Review the latest account values."
        );
        let all = p["rows"].as_array().context("Invalid companion preview")?;
        let mut selected = HashSet::new();
        let mut rows = vec![];
        for e in entities {
            catalog::entity_id(e)?;
            ensure!(selected.insert(e), "Duplicate sync selection");
            let row = all
                .iter()
                .find(|r| r["entity"] == *e)
                .context("Game was absent from the preview")?;
            ensure!(
                row["error"].is_null(),
                "Resolve ambiguous remote identities before syncing"
            );
            if let Some(media) = row["media"].as_str() {
                ensure!(
                    self.companion_local(media)? == row["local"],
                    "Local values changed; refresh preview"
                );
            }
            rows.push(row);
        }
        catalog::with_account(&self.home.clone(), |client, a| {
            ensure!(
                a.origin.as_str() == origin && a.id == account && p["generation"] == a.generation,
                "Create a new preview for the current OmniList sign-in"
            );
            device_link::confirm_active(client, a)?;
            if direction == "pull" {
                let mut results = vec![];
                for row in &rows {
                    let result = self.pull_companion(&origin, &account, row);
                    results.push(
                        result.unwrap_or_else(
                            |e| json!({"title":row["title"],"error":e.to_string()}),
                        ),
                    );
                }
                return Ok(json!({"rows":results}));
            }
            let payload=rows.iter().map(|r|{
                ensure!(r["media"].is_string(),"Pull website-only games before publishing");
                let local=&r["local"];
                let mut patch=serde_json::Map::new();
                if let Some(rating)=local["rating"].as_f64(){patch.insert("rating".into(),json!(rating));}
                if let Some(state)=local["state"].as_str(){patch.insert("status".into(),json!(outbound_state(state)));}
                if let Some(version)=local["playedVersion"].as_str(){patch.insert("lastPlayedVersion".into(),json!({"value":version}));}
                if let Some(followed)=local["followed"].as_i64(){patch.insert("following".into(),json!(followed!=0));}
                Ok(json!({"media":{"id":r["entity"]},"baseRevision":r["revision"],"patch":patch}))
            }).collect::<Result<Vec<_>>>()?;
            let tracking = json!({"existing":"conflict","rows":payload});
            let key = request_key(plan, "tracking");
            catalog::authenticated(client, a, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                    .header("Idempotency-Key", &key)
                    .json(&tracking)
                    .bearer_auth(&a.access)
                    .send()?)
            })?;
            let mut results = rows
                .iter()
                .map(|r| json!({"title":r["title"],"applied":true}))
                .collect::<Vec<_>>();
            if publish_collections {
                let mut by_name = BTreeMap::<&str, Vec<&Value>>::new();
                for r in &rows {
                    if let Some(name) = r["local"]["collection"].as_str().filter(|s| !s.is_empty())
                    {
                        by_name.entry(name).or_default().push(&r["entity"]);
                    }
                }
                for (name, ids) in by_name {
                    let existing = p["collections"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|r| r["name"] == name)
                        .collect::<Vec<_>>();
                    if existing.len() > 1 {
                        results.push(json!({"title":name,"error":"Several website collections have this name"}));
                        continue;
                    }
                    let old = existing.first().copied();
                    let mut members = old
                        .and_then(|r| r["mediaIds"].as_array())
                        .cloned()
                        .unwrap_or_default();
                    for item in ids {
                        if !members.contains(item) {
                            members.push(item.clone());
                        }
                    }
                    let mut collection = json!({"type":"collection","baseRevision":old.and_then(|v|v["revision"].as_u64()).unwrap_or(0),"patch":{"name":name,"mediaIds":members}});
                    if let Some(old) = old {
                        collection["id"] = old["id"].clone();
                    }
                    let collection_key = request_key(plan, &format!("collection {name}"));
                    let result = catalog::authenticated(client, a, |c, a| {
                        Ok(c.post(a.origin.join("api/companion/v1/mutations")?)
                            .header("Idempotency-Key", &collection_key)
                            .json(&collection)
                            .bearer_auth(&a.access)
                            .send()?)
                    });
                    results.push(json!({"title":name,"applied":result.is_ok(),"error":result.err().map(|e|e.to_string())}));
                }
            }
            Ok(json!({"rows":results}))
        })
    }
    fn pull_companion(&mut self, origin: &str, owner: &str, row: &Value) -> Result<Value> {
        let remote = &row["remote"];
        ensure!(
            !remote.is_null(),
            "This game has no website tracking record"
        );
        let entity = row["entity"]
            .as_str()
            .context("Missing companion identity")?;
        let title = row["title"].as_str().unwrap_or("Website game");
        let tx = crate::database::writer(&self.db,"sync_page")?;
        let media = if let Some(media) = row["media"].as_str() {
            media.to_owned()
        } else {
            let mut matches = HashSet::new();
            for refer in remote["media"]["externalRefs"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let existing:Option<String>=tx.query_row("SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=? AND external_id=?",params![refer["provider"].as_str(),refer["externalId"].as_str()],|r|r.get(0)).optional()?;
                if let Some(existing) = existing {
                    matches.insert(existing);
                }
            }
            ensure!(
                matches.len() <= 1,
                "Provider identities map to several local media records"
            );
            ensure!(
                matches.is_empty(),
                "Link this exact provider match in Catalog before pulling personal values"
            );
            let media = id();
            tx.execute("INSERT INTO media VALUES(?,?)", params![media, title])?;
            media
        };
        for reference in remote["media"]["externalRefs"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let owner:Option<String>=tx.query_row("SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=? AND external_id=?",params![reference["provider"].as_str(),reference["externalId"].as_str()],|r|r.get(0)).optional()?;
            ensure!(
                owner.as_deref().is_none_or(|v| v == media),
                "Provider identity is linked to another local game"
            );
            tx.execute(
                "INSERT OR IGNORE INTO provider_ref VALUES('GAME',?,?,?)",
                params![
                    reference["provider"].as_str(),
                    reference["externalId"].as_str(),
                    media
                ],
            )?;
        }
        tx.execute(
            "INSERT OR IGNORE INTO companion_link VALUES(?,?,?)",
            params![origin, entity, media],
        )?;
        tx.execute("INSERT INTO personal(media_id,rating,status,progress) VALUES(?,?,?,?) ON CONFLICT(media_id) DO UPDATE SET rating=excluded.rating,status=excluded.status,progress=coalesce(excluded.progress,personal.progress)",params![media,remote["rating"].as_f64(),remote["status"].as_str(),remote["progress"].as_f64().filter(|_|remote["progressUnit"]=="percent").map(|n|n.to_string())])?;
        let played = remote["playedVersion"]
            .as_str()
            .or_else(|| row["local"]["playedVersion"].as_str());
        let mut mapped = remote["status"].as_str().map(status).unwrap_or("unstarted");
        if mapped == "in_progress"
            && row["local"]["state"] == "caught_up"
            && row["local"]["playedVersion"].as_str() == played
        {
            mapped = "caught_up";
        }
        tx.execute("INSERT INTO progress_record VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(media) DO UPDATE SET state=excluded.state,played_version=excluded.played_version,followed=excluded.followed,updated=CURRENT_TIMESTAMP",params![media,mapped,played,remote["following"].as_bool().unwrap_or(false)])?;
        if let Some(tags) = remote["personalTags"].as_array() {
            let tags = tags
                .iter()
                .filter_map(Value::as_str)
                .take(40)
                .collect::<Vec<_>>();
            tx.execute("INSERT INTO media_details VALUES(?,'[]',?,'','') ON CONFLICT(media) DO UPDATE SET tags=excluded.tags",params![media,json!(tags).to_string()])?;
        }
        tx.execute(
            "DELETE FROM companion_membership WHERE origin=? AND account=? AND media=?",
            params![origin, owner, media],
        )?;
        for collection in row["collections"].as_array().into_iter().flatten() {
            tx.execute(
                "INSERT INTO companion_membership VALUES(?,?,?,?,?)",
                params![
                    origin,
                    owner,
                    collection["id"].as_str(),
                    media,
                    collection["name"].as_str()
                ],
            )?;
        }
        tx.commit()?;
        let local = self.companion_local(&media)?;
        let fingerprint =
            json!({"revision":row["revision"],"collections":row["collections"],"local":local})
                .to_string();
        self.db.execute(
            "INSERT OR REPLACE INTO companion_ack VALUES(?,?,?,?)",
            params![origin, owner, entity, fingerprint],
        )?;
        Ok(json!({"title":title,"applied":true,"media":media}))
    }
}
