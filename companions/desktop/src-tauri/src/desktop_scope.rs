use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::RwLock,
};

mod game_refresh;
mod changes;
mod refresh;
mod bindings;
mod page_covers;
mod game_copies;
mod catalog_evidence;
pub(crate) use catalog_evidence::review_keys;
pub(crate) use link_review::package_match::open as open_review_catalogue;
mod parts;
pub use parts::PartEdit;
mod f95_connection;
pub use f95_connection::{desktop_f95_browser, desktop_f95_connection, desktop_f95_verify, F95Connection};
mod grade_review;
mod rating_import;
mod backup_import;
pub use grade_review::GradePick;
#[cfg(test)]
mod refresh_tests;
#[cfg(test)]
mod binding_tests;
mod history_migration;
mod archive;
mod pending;
mod link_review;
mod link_evidence;
pub use link_evidence::classify_review;
pub use link_review::{LinkPick, PageHold};

fn overlay_account_history(row: &mut Value, remote: &Value) {
    // V1 supplies planning and false even when no state or follow was selected.
    let default_status = remote["status"] == "planning";
    if remote["rating"].is_number() {
        row["rating"] = remote["rating"].clone();
    }
    if remote["playedVersion"].is_string() {
        row["playedVersion"] = remote["playedVersion"].clone();
    }
    row["accountProgress"] = remote["progress"].clone();
    if !default_status {
        if let Some(status) = remote["status"].as_str() {
            row["personalState"] = json!(companion::status(status));
        }
    }
    if remote["following"] == true || (!default_status && remote["following"] == false) {
        row["followed"] = remote["following"].clone();
    }
}

impl Library {
    fn desktop_public_placeholder(&mut self, media: &str, title: &str) -> Result<Value> {
        let current: String =
            self.db
                .query_row("SELECT title FROM media WHERE id=?", [media], |r| r.get(0))?;
        ensure!(
            current == title && title.len() <= 200 && catalog_resolve::display_text(title),
            "Review the title before publishing it"
        );
        catalog::with_account(&self.home.clone(), |client, account| {
            ensure!(
                catalog::saved_work(client, account)?["gameEnrollment"] == true,
                "This OmniList server cannot publish placeholders yet"
            );
            if let Ok((tracking, revision, work)) = self.history_target(account, media) {
                return Ok(
                    json!({"trackingId":tracking,"mediaId":work["media"]["id"],"trackingRevision":revision}),
                );
            }
            let local_key = format!("desktop:{:x}", Sha256::digest(media));
            let payload = json!({"savedWorkRevision":1,"existing":"skip","rows":[{
                "baseRevision":0, "patch":{"visibility":"public"}, "media":{"kind":"GAME","title":title,"localKey":local_key,"allowPublicPlaceholder":true}
            }]});
            let key = format!("{:x}", Sha256::digest(payload.to_string()));
            let response = catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", &key)
                    .json(&payload)
                    .send()?)
            })?;
            let saved = &response["results"][0]["outcome"]["saved"];
            let tracking = catalog::entity_id(saved["trackingId"].as_str().unwrap_or_default())?;
            let entity = catalog::entity_id(saved["mediaId"].as_str().unwrap_or_default())?;
            ensure!(
                saved["workState"] == "details-under-review",
                "Review the account identity before continuing"
            );
            self.db.execute(
                "INSERT OR IGNORE INTO desktop_enrollment VALUES(?,?)",
                params![media, tracking],
            )?;
            self.fetch_companion(client, account, false)?;
            self.fetch_revised_game_tracking(client, account)?;
            self.link_desktop_account(account)?;
            let (readback, revision, work) = self.history_target(account, media)?;
            ensure!(
                readback == tracking && work["media"]["id"] == entity,
                "Placeholder owner readback is pending"
            );
            Ok(json!({"trackingId":readback,"mediaId":entity,"trackingRevision":revision}))
        })
    }

    fn sync_desktop(&mut self, enroll: bool) -> Result<Value> {
        catalog::with_account(&self.home.clone(), |client, account| {
            let saved_work = catalog::saved_work(client, account)?;
            self.refresh_interests(client, account, &saved_work)?;
            if saved_work["gameSourceClaims"]["revision"] == 1 {
                if !self.db.query_row("SELECT EXISTS(SELECT 1 FROM companion_claim_coverage WHERE origin=? AND account=?)",
                    params![account.origin.as_str(), account.id], |r| r.get::<_,bool>(0))? {
                    let tx=database::writer(&self.db, "claim_coverage")?;
                    tx.execute("INSERT OR IGNORE INTO companion_claim_coverage VALUES(?,?,0)",
                        params![account.origin.as_str(), account.id])?;
                    tx.commit()?;
                }
            }
            self.fetch_companion(client, account, false)?;
            if saved_work["gameEnrollment"] == true {
                self.fetch_revised_game_tracking(client, account)?;
            }
            self.link_desktop_account(account)?;
            let combined = self.combine_installations(account)?;
            let mut added = 0;
            if enroll {
                added = self.enroll_desktop_roots(
                    client,
                    account,
                    saved_work["gameEnrollment"] == true,
                )?;
                if added > 0 {
                    if saved_work["gameEnrollment"] != true {
                        self.fetch_companion(client, account, false)?;
                    }
                    self.link_desktop_account(account)?;
                }
            }
            let inventory = if saved_work["desktopInventory"]["revision"] == 1 {
                self.publish_desktop_inventory(client, account)?
            } else {
                Value::Null
            };
            Ok(json!({"enrolled":added,"inventory":inventory,"combined":combined}))
        })
    }

    pub(super) fn desktop_tracking(
        &self,
        account: &catalog::Account,
    ) -> Result<Vec<(String, u64, Value)>> {
        let mut query = self.db.prepare("SELECT resource,revision,value FROM companion_change WHERE origin=? AND account=? AND kind='tracking' AND value!='null' ORDER BY resource")?;
        let rows = query.query_map(params![account.origin.as_str(), account.id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, u64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (resource, revision, stored) = row?;
            Ok((resource, revision, serde_json::from_str(&stored)?))
        })
        .collect()
    }

    pub(super) fn desktop_overlay(&self, view: &mut Value) -> Result<()> {
        let Some((origin, owner)) = catalog::review_scope(&self.home) else {
            return Ok(());
        };
        self.desktop_overlay_for(view,&origin,&owner)
    }

    fn desktop_overlay_for(&self,view:&mut Value,origin:&str,owner:&str)->Result<()> {
        view["interestCoverage"] = self.db.query_row(
            "SELECT complete, (SELECT count(*) FROM companion_interest WHERE origin=?1 AND account=?2)
             FROM companion_interest_coverage WHERE origin=?1 AND account=?2",
            params![origin,owner],
            |row| Ok(json!({"complete":row.get::<_,bool>(0)?, "cached":row.get::<_,usize>(1)?})),
        ).optional()?.unwrap_or_default();
        let mut lookup = BTreeMap::<String, Value>::new();
        let pending=self.pending_account_edits(origin,owner)?;
        let mut q = self.db.prepare("SELECT d.media,c.value,c.revision,c.resource FROM desktop_account_media d
            JOIN companion_change c ON c.kind='tracking' AND c.value!='null' AND json_extract(c.value,'$.media.id')=d.entity
            WHERE c.origin=? AND c.account=?
            ORDER BY c.revision DESC")?;
        for row in q.query_map(params![origin, owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?,r.get::<_,u64>(2)?,r.get::<_,String>(3)?))
        })? {
            let (media, value, revision, tracking) = row?;
            if let std::collections::btree_map::Entry::Vacant(entry) = lookup.entry(media) {
                let mut value:Value=serde_json::from_str(&value)?;
                value["revision"]=json!(revision);
                value["tracking"]=json!(tracking);
                entry.insert(value);
            }
        }
        let slots = self.scanned_slots()?;
        let mut threads = BTreeMap::new();
        let detail_ids = view["entries"].as_array().into_iter().flatten()
            .filter(|entry| entry["summary"] != true)
            .filter_map(|entry| entry["id"].as_str().map(str::to_owned)).collect();
        let lookups = self.f95_lookup_states(&mut threads, &detail_ids)?;
        for entry in view["entries"].as_array_mut().into_iter().flatten() {
            let Some(evidence) = entry["id"].as_str().and_then(|id| threads.get(id)) else {continue;};
            if evidence["sameTitle"] == true { entry["f95SameTitle"] = json!(true); }
            if evidence["partial"].is_object() { entry["f95ReviewHit"] = evidence["partial"].clone(); }
            if evidence["reference"].is_object() { entry["f95Reference"] = evidence["reference"].clone(); }
            if evidence["limited"] == true { entry["f95Limited"] = json!(true); }
            if evidence["choices"].is_array() { entry["f95Choices"] = evidence["choices"].clone(); }
            if entry["summary"] == true {
                entry["f95Reason"] = evidence["reason"].clone();
                if evidence["work"].is_object() { entry["f95Work"] = evidence["work"].clone(); }
            } else if evidence["candidates"].is_array() {
                entry["f95Candidates"] = evidence["candidates"].clone();
                entry["f95Limited"] = evidence["limited"].clone();
            }
        }
        let saves: BTreeSet<_> = view["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| {
                e["savesFound"] == true || e["details"]["locations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|s| s["persistent"] == true || s["slots"].as_u64().unwrap_or(0) > 0)
                    || e["details"]["versionEvidence"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|s| s["source"] == "Ren'Py save JSON")
            })
            .filter_map(|e| e["media"].as_str().map(str::to_owned))
            .collect();
        for row in view["media"].as_array_mut().into_iter().flatten() {
            let id = row["id"].as_str().unwrap_or("").to_owned();
            if let Some(edits) = pending.get(&id) {
                row["pendingEdits"] = json!(edits);
            }
            row["savePlayed"] = json!(slots.contains(&id));
            if let Some((_, state)) = lookups.get(&id) {
                row["f95Lookup"] = json!(state);
            }
            row["savesFound"] = json!(
                saves.contains(&id) || row["historyHasSaves"] == true
                    || row["historical"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|s| s["evidence"]["slot"] == true
                            || s["evidence"]["persistent"] == true)
            );
            if let Some(remote) = lookup.get(&id) {
                row["accountTracked"] = json!(true);
                row["accountRevision"]=remote["revision"].clone();
                row["accountEntity"] = remote["media"]["id"].clone();
                row["accountTracking"] = remote["tracking"].clone();
                row["accountPrivatePage"] = json!(remote["media"]["provisional"] == true);
                row["statusChosen"] = json!(remote["statusChosen"] == true);
                row["vndbLookup"] = remote["vndbLookup"].clone();
                row["accountNeedsDetails"] = json!(
                    remote["media"]["provisional"] == true
                        || remote["media"]["workState"] == "details-under-review"
                );
                row["accountProviders"] =
                    remote.get("verifiedProviders").cloned().unwrap_or_else(|| {
                        json!(companion::verified_game_refs(remote)
                            .map(|(provider, _)| provider)
                            .collect::<BTreeSet<_>>())
                    });
                row["accountThreads"] = json!(companion::verified_game_refs(remote)
                    .filter(|(provider,_)|provider=="F95").map(|(_,id)|id).collect::<BTreeSet<_>>());
                row["accountStatus"] = remote["status"].clone();
                row["accountPersonalState"] = json!(companion::status(remote["status"].as_str().unwrap_or_default()));
                row["localRating"] = row["rating"].clone();
                row["accountRating"] = remote["rating"].clone();
                row["accountFollowing"] = remote["following"].clone();
                row["localPlayedVersion"] = row["playedVersion"].clone();
                row["accountPlayedVersion"] = remote["playedVersion"].clone();
                row["accountInstalledVersion"] = remote["accountInstalledVersion"].clone();
                if remote["media"]["title"].is_string() {
                    row["storedTitle"] = row["title"].clone();
                    row["title"] = remote["media"]["title"].clone();
                }
                overlay_account_history(row, remote);
                if row["installed"] == false && row["savesFound"] == false {
                    row["review"] = json!([]);
                }
            }
            if row["savePlayed"] == true
                && row["statusChosen"] != true
                && row["personalState"] == "unstarted"
                && (row["accountStatus"].is_null() || row["accountStatus"] == "planning")
            {
                row["personalState"] = json!("in_progress");
            }
        }
        self.part_views(view)?;
        self.catalog_evidence(view,origin,owner)?;
        updates::classify(view);
        Ok(())
    }

    fn enroll_desktop_roots(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        revised: bool,
    ) -> Result<usize> {
        let tracked = self.desktop_tracking(account)?;
        let linked_titles: BTreeSet<_> = tracked
            .iter()
            .filter_map(|(_, _, r)| r["media"]["title"].as_str())
            .map(metadata::identity_key)
            .collect();
        let mut query = self.db.prepare("SELECT i.media_id,m.title,max(r.provisional) FROM installation i
            JOIN desktop_root_sync r ON r.path=i.root JOIN media m ON m.id=i.media_id
            WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)
              AND i.media_id NOT IN (SELECT media FROM desktop_account_media UNION SELECT media FROM desktop_enrollment)
            GROUP BY i.media_id,m.title ORDER BY i.media_id")?;
        let candidates = query
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut added = 0;
        let mut exact_seen = BTreeSet::new();
        let threads = self.exact_local_threads()?;
        let mut title_counts = BTreeMap::new();
        for (_, title, _) in &candidates {
            *title_counts
                .entry(metadata::identity_key(title))
                .or_insert(0) += 1;
        }
        for group in candidates.chunks(8) {
            let mut lookup = vec![];
            let mut choices = BTreeMap::new();
            for (media, title, provisional) in group {
                if !catalog_resolve::display_text(title) || title.len() > 200 {
                    continue;
                }
                let mut refs = self.db.prepare("SELECT provider,external_id FROM provider_ref WHERE domain='GAME' AND media_id=? ORDER BY provider,external_id")?;
                let mut refs = refs
                    .query_map([media], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                    .into_iter()
                    .filter(|(provider, id)| catalog_resolve::valid_id(provider, id))
                    .collect::<Vec<_>>();
                if refs.iter().any(|(provider, id)| provider == "F95" && threads.get(id) != Some(media)) {
                    continue;
                }
                if !refs.iter().any(|(provider, _)| provider == "F95") {
                    if let Some((id, _)) = threads.iter().find(|(_, candidate)| *candidate == media) {
                        refs.push(("F95".to_owned(),id.clone()));
                    }
                }
                if refs.len() > 3 {
                    continue;
                }
                let title_key = metadata::identity_key(title);
                let eligible_private = !revised
                    && *provisional
                    && title_counts[&title_key] == 1
                    && !linked_titles.contains(&title_key)
                    && !title_key.is_empty();
                let mut keys = Vec::new();
                if !refs.is_empty() {
                    for (index, (provider, id)) in refs.iter().enumerate() {
                        let key = format!("{media}:{index}");
                        lookup.push(json!({"key":key,"provider":provider,"providerId":id}));
                        keys.push(key);
                    }
                } else if eligible_private {
                    lookup.push(json!({"key":media,"title":title}));
                    keys.push(media.clone());
                } else {
                    continue;
                }
                choices.insert(media.as_str(), (title, refs.is_empty(), keys));
            }
            if lookup.is_empty() {
                continue;
            }
            let response = catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/catalog/resolve")?)
                    .bearer_auth(&a.access)
                    .json(&json!({"items":lookup}))
                    .send()?)
            })?;
            let mut rows = vec![];
            let mut ids = vec![];
            let items = response["items"]
                .as_array()
                .context("Invalid account catalog response")?;
            let by_key: BTreeMap<_, _> = items
                .iter()
                .filter_map(|item| Some((item["key"].as_str()?, item)))
                .collect();
            ensure!(
                items.len() == lookup.len()
                    && by_key.len() == lookup.len()
                    && lookup
                        .iter()
                        .all(|item| by_key.contains_key(item["key"].as_str().unwrap_or_default())),
                "Unexpected account catalog results"
            );
            for (key, (title, private, keys)) in choices {
                let mut matches = keys.iter().map(|key| by_key[key.as_str()]);
                let first = matches.next().context("Missing account catalog result")?;
                let media = if private && first["state"] == "unmatched" {
                    json!({"kind":"GAME","title":title,"localKey":format!("desktop:{key}")})
                } else if !private && first["state"] == "exact" {
                    let entity =
                        catalog::entity_id(first["omniListId"].as_str().unwrap_or_default())?;
                    if !matches.all(|item| item["state"] == "exact" && item["omniListId"] == entity)
                        || !exact_seen.insert(entity.to_owned())
                    {
                        continue;
                    }
                    json!({"id":entity})
                } else {
                    continue;
                };
                rows.push(json!({"media":media,"baseRevision":0,"patch":{}}));
                ids.push(key.to_owned());
            }
            if rows.is_empty() {
                continue;
            }
            added += self.submit_enrollment(client, account, revised, &ids, &rows)?;
        }
        Ok(added)
    }

    fn submit_enrollment(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        revised: bool,
        ids: &[String],
        rows: &[Value],
    ) -> Result<usize> {
        let mut added = 0;
        let payload = if revised {
            // existing:skip leaves old visibility, history, ratings and progress intact.
            let mut rows = rows.to_vec();
            for row in &mut rows {
                row["patch"]["visibility"] = json!("public");
            }
            json!({"savedWorkRevision":1,"existing":"skip","rows":rows})
        } else {
            json!({"existing":"skip","rows":rows})
        };
        let key = format!("{:x}", Sha256::digest(payload.to_string()));
        let _saving = crate::update_barrier::critical("confirming newly enrolled games")?;
        let result = catalog::authenticated(client, account, |c, a| {
            Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                .bearer_auth(&a.access)
                .header("Idempotency-Key", &key)
                .json(&payload)
                .send()?)
        })?;
        let results = result["results"]
            .as_array()
            .context("Invalid account import response")?;
        ensure!(
            results.len() == ids.len(),
            "Incomplete account import response"
        );
        let mut enrolled = Vec::with_capacity(ids.len());
        let mut received = BTreeSet::new();
        let threads = self.exact_local_threads()?;
        for row in results {
            let index = row["row"].as_u64().context("Invalid import position")? as usize;
            let media = ids.get(index).context("Unknown import position")?;
            ensure!(received.insert(index), "Repeated account import position");
            let tracking_id = if revised {
                let saved = &row["outcome"]["saved"];
                ensure!(
                    matches!(row["state"].as_str(), Some("saved" | "skipped"))
                        && row["outcome"]["state"] == "linked"
                        && matches!(saved["workState"].as_str(), Some("identified" | "details-under-review"))
                        && saved["trackingRevision"]
                            .as_u64()
                            .is_some_and(|version| version > 0)
                        && (row["state"] == "skipped"
                            || saved["tracking"]["visibility"] == "public")
                        && saved["mediaId"] == payload["rows"][index]["media"]["id"],
                    "Account did not acknowledge the exact game"
                );
                if let Some((thread, _)) = threads.iter().find(|(_, candidate)| *candidate == media) {
                    let detail = catalog::game_detail(&account.origin,
                        saved["mediaId"].as_str().context("Missing account game")?, true)?;
                    ensure!(saved["providerRefs"].as_array().is_some_and(|refs| refs.iter().any(|r|
                        r["provider"]=="F95" && r["domain"]=="GAME" && r["externalId"]==*thread
                        && (r["verification"].is_null() || r["verification"]=="verified")))
                        && detail["sources"].as_array().is_some_and(|sources| sources.iter().any(|source|
                            source["source"]=="F95" && source["externalId"]==*thread
                            && source["lastSuccessAt"].is_string()
                            && source["metadata"]["title"].as_str().is_some_and(|t| !t.trim().is_empty()))),
                        "The saved F95 page is not confirmed. Refresh and review this game.");
                }
                saved["trackingId"].as_str().unwrap_or_default()
            } else {
                row["id"].as_str().unwrap_or_default()
            };
            enrolled.push((media, catalog::entity_id(tracking_id)?, &row["outcome"]["saved"]));
        }
        if revised {
            // Do not pin a local enrollment until both account feeds agree with
            // the linked receipt. A partial page or a vanished row is retryable.
            self.fetch_companion(client, account, false)?;
            self.fetch_revised_game_tracking(client, account)?;
            let readback = self.desktop_tracking(account)?;
            for (media, tracking_id, saved) in &enrolled {
                let expected = threads.iter().find(|(_, candidate)| *candidate == *media);
                ensure!(readback.iter().any(|(id, revision, remote)|
                    id == tracking_id
                    && remote["media"]["id"] == saved["mediaId"]
                    && remote["savedWorkRevision"] == 1
                    && *revision >= saved["trackingRevision"].as_u64().unwrap_or_default()
                    && expected.is_none_or(|(thread, _)| companion::verified_game_refs(remote)
                        .any(|(provider, external)| provider == "F95" && &external == thread))),
                    "The linked game has not appeared in this account. Refresh to retry.");
            }
        }
        let tx = crate::database::writer(&self.db,"enroll")?;
        for (media, entity, _) in enrolled {
            added += tx.execute(
                "INSERT OR IGNORE INTO desktop_enrollment VALUES(?,?)",
                params![media, entity],
            )?;
        }
        tx.commit()?;
        Ok(added)
    }

    fn review_enrollment(&mut self, media: &str, approval: Option<&str>) -> Result<Value> {
        self.sync_desktop(false)?;
        let (origin, owner) =
            catalog::review_scope(&self.home).context("Sign in to review this game")?;
        let snapshot = self.library_review(None, false)?;
        ensure!(
            snapshot["accountSnapshotComplete"] == true,
            "Refresh account evidence before selecting a game."
        );
        ensure!(
            snapshot["rows"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|row| row["media"] == media && row["class"] != "ambiguous"),
            "Review the conflicting identities before selecting this game."
        );
        let mut references = self.objects(
            "SELECT json_object('provider',provider,'externalId',lower(external_id))
             FROM provider_ref WHERE domain='GAME' AND media_id=? ORDER BY provider,external_id",
            media,
        )?;
        let threads = self.exact_local_threads()?;
        if let Some((thread, _)) = threads.iter().find(|(_, candidate)| *candidate == media) {
            if !references.iter().any(|r| r["provider"] == "F95") {
                references.push(json!({"provider":"F95","externalId":thread}));
            }
        } else {
            ensure!(!references.iter().any(|r| r["provider"] == "F95"),
                "Review the conflicting F95 identities before enrollment.");
        }
        ensure!(
            !references.is_empty(),
            "Confirm a provider ID before enrollment"
        );
        let interests=self.owner_interests(Some(&(origin.clone(),owner)))?;
        for source in &references {
            if let Some(id)=source["externalId"].as_str().filter(|_|source["provider"]=="F95") {
                ensure!(!interests.get(&("F95".into(),id.to_owned())).is_some_and(|row|
                    row["conflict"]==true || row["privateTracking"]==true),
                    "Resolve this private source on the Website before linking it.");
            }
        }
        let items = references
            .iter()
            .enumerate()
            .map(|(index, reference)| catalog_resolve::ResolveItem {
                key: format!("review-{index}"),
                provider: reference["provider"].as_str().map(str::to_owned),
                provider_id: reference["externalId"].as_str().map(str::to_owned),
                title: None,
                developer: None,
            })
            .collect::<Vec<_>>();
        let answer = catalog_resolve::resolve(&self.home, &origin, &items)?;
        let entity = answer["items"][0]["omniListId"]
            .as_str()
            .context("No exact catalog match. Review the provider ID in the game details.")?;
        ensure!(
            answer["items"].as_array().is_some_and(|rows| rows
                .iter()
                .all(|row| row["state"] == "exact" && row["omniListId"] == entity)),
            "Provider IDs disagree or are incomplete. Review the game sources first."
        );
        let conflict: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM catalog_cache WHERE media=?1 AND origin=?2 AND entity!=?3
                UNION ALL SELECT 1 FROM localgen_catalog_link WHERE media=?1 AND origin=?2 AND entity!=?3
                UNION ALL SELECT 1 FROM desktop_account_media WHERE (media=?1 OR entity=?3) AND (media!=?1 OR entity!=?3))",
            params![media,origin,entity],|r|r.get(0))?;
        ensure!(
            !conflict,
            "This identity has a different binding. Review it in Matches."
        );
        catalog::with_account(&self.home.clone(), |client, account| {
            if let Ok((_, revision, remote)) = self.history_target(account, media) {
                ensure!(
                    remote["media"]["id"] == entity,
                    "Account identity changed. Review again."
                );
                return Ok(json!({"verifiedRevision":revision,"entity":entity}));
            }
            let metadata = catalog::game_detail(&account.origin, entity, true)?;
            let token = format!(
                "{:x}",
                Sha256::digest(
                    json!([
                        account.generation,
                        media,
                        entity,
                        references,
                        metadata["title"]
                    ])
                    .to_string()
                )
            );
            let Some(approval) = approval else {
                return Ok(
                    json!({"approval":token,"entity":entity,"title":metadata["title"],"references":references}),
                );
            };
            ensure!(
                approval == token,
                "The evidence changed. Preview this game again."
            );
            let revised = catalog::saved_work(client, account)?["gameEnrollment"] == true;
            self.submit_enrollment(
                client,
                account,
                revised,
                &[media.to_owned()],
                &[json!({"media":{"id":entity},"baseRevision":0,"patch":{}})],
            )?;
            if !revised {
                self.fetch_companion(client, account, false)?;
            }
            self.link_desktop_account(account)?;
            let (_, revision, remote) = self.history_target(account, media)?;
            ensure!(
                remote["media"]["id"] == entity,
                "Account readback differs. Review the game again."
            );
            Ok(json!({"verifiedRevision":revision,"entity":entity}))
        })
    }

    fn edit_desktop_tracking(
        &mut self,
        media: &str,
        rating: Option<f64>,
        status: Option<&str>,
        played: Option<&str>,
        following: Option<bool>,
        reviewed_revision: Option<u64>,
        queue_only: bool,
    ) -> Result<Value> {
        let mut patch = serde_json::Map::new();
        if let Some(rating) = rating {
            ensure!(
                (0.0..=10.0).contains(&rating),
                "Rating must be between 0 and 10"
            );
            patch.insert("rating".into(), json!(rating));
        }
        if let Some(status) = status {
            ensure!(
                matches!(
                    status,
                    "unstarted" | "in_progress" | "caught_up" | "completed" | "dropped" | "on_hold"
                ),
                "Invalid play status"
            );
            patch.insert(
                "status".into(),
                json!(if status == "caught_up" {
                    "caught-up"
                } else {
                    companion::outbound_state(status)
                }),
            );
        }
        if let Some(played) = played.filter(|s| !s.trim().is_empty()) {
            ensure!(
                played.len() <= 120 && catalog_resolve::display_text(played),
                "Enter a plain release version"
            );
            patch.insert("lastPlayedVersion".into(), json!({"value":played}));
        }
        if let Some(following) = following {
            patch.insert("following".into(), json!(following));
        }
        ensure!(!patch.is_empty(), "No account tracking change selected");
        // The signed-in generation has already been checked under SCOPE.
        // Offline queueing needs no bearer token and must not wait behind a
        // slow remote call holding ACCOUNT. Keep identity locked only for the
        // short local transaction, then release it before remote delivery.
        let store=|lib:&Self,origin:&str,owner:&str| -> Result<String>{
            let (resource,revision,target)=lib.history_for_owner(origin,owner,media)?;
            ensure!(reviewed_revision.is_none_or(|seen|seen==revision),
                "Account changed since you opened this game. Review the current values.");
            let body=json!({"id":resource,"media":target["media"]["id"],"baseRevision":revision,
                "patch":patch,"revised":target["savedWorkRevision"]==1,"direct":true});
            let key=history_migration::digest(&(origin,owner,media,&body))?;
            lib.persist_edit(origin,owner,media,&key,&body)?;
            Ok(key)
        };
        if queue_only {
            let tx=crate::database::writer(&self.db,"account_edit")?;
            let active=ACTIVE.read().unwrap();
            let profile=active.as_ref().filter(|a|self.scan_session.as_ref().is_some_and(|(base,generation)|
                a.base==*base && a.generation==*generation && self.home==profile(&a.base,&a.owner)))
                .context("Your account changed. Reopen this game before saving.")?;
            let key=store(self,&profile.origin,&profile.id)?;
            tx.commit()?;
            return Ok(json!({"key":key}));
        }
        catalog::with_account(&self.home.clone(), |client, account| {
            let tx=crate::database::writer(&self.db,"account_edit")?;
            let key=store(self,account.origin.as_str(),&account.id)?;
            tx.commit()?;
            self.deliver_account_write(client,account,media,&key)?;
            Ok(json!(true))
        })
    }
}

#[cfg(test)]
mod history_overlay_tests {
    use super::*;

    #[test]
    fn empty_enrollment_preserves_local_history_and_unrated() {
        let remote = json!({"status":"planning","rating":null,"progress":null,"playedVersion":null,"following":false});
        let mut row =
            json!({"rating":8,"personalState":"caught_up","playedVersion":"2.1","followed":true});
        overlay_account_history(&mut row, &remote);
        assert_eq!(
            row,
            json!({"rating":8,"personalState":"caught_up","playedVersion":"2.1","followed":true,"accountProgress":null})
        );
        let mut unrated = json!({"rating":null,"personalState":"unstarted","playedVersion":null,"followed":false});
        overlay_account_history(&mut unrated, &remote);
        assert!(unrated["rating"].is_null());
        assert_eq!(unrated["personalState"], "unstarted");
    }

    #[test]
    fn actual_remote_values_take_precedence_including_zero() {
        let mut row =
            json!({"rating":8,"personalState":"caught_up","playedVersion":"2.1","followed":true});
        let remote = json!({"status":"completed","rating":0,"progress":100,"playedVersion":"3.0","following":false});
        overlay_account_history(&mut row, &remote);
        assert_eq!(
            row,
            json!({"rating":0,"personalState":"completed","playedVersion":"3.0","followed":false,"accountProgress":100})
        );
    }
}

#[cfg(not(feature = "personal-local"))]
pub const RELEASE_ORIGIN: &str = "https://omnilist-mevn.herokuapp.com";
#[cfg(feature = "personal-local")]
pub const RELEASE_ORIGIN: &str = "http://127.0.0.1:5198";

fn missing_features(caps: &Value, personal: bool) -> Vec<&'static str> {
    let saved = &caps["savedWork"];
    [
        (caps["apiRevision"] == "companion-v1", "Companion API v1"),
        (caps["deviceLink"] == true && caps["linkHandoff"] == true, "device sign-in"),
        (saved["revision"] == 1, "saved-work revision 1"),
        (saved["gameEnrollment"] == true, "game enrollment"),
        (saved["gameInterests"]["revision"] == 1, "private game interests"),
        (saved["gameInterests"]["privateDetails"] == true, "private game details"),
        (!personal || caps["libraryMode"] == "personal", "persistent PC library"),
    ]
    .into_iter()
    .filter_map(|(present, label)| (!present).then_some(label))
    .collect()
}

fn target_status(server: &str, check: bool, fixture: bool) -> Result<Value> {
    let origin = catalog::origin(server)?;
    let personal = !fixture && cfg!(feature = "personal-local");
    let mut target = json!({
        "origin": origin.origin().ascii_serialization(),
        "mode": if fixture { "rehearsal" } else if personal { "personal" } else { "hosted" }
    });
    if check {
        let capabilities = requests::capabilities(&catalog::client()?, &origin)
            .context("The Website could not confirm its capabilities. Check the selected library and try again.")?;
        target["missing"] = json!(missing_features(&capabilities, personal));
    }
    Ok(target)
}
static SCOPE: RwLock<()> = RwLock::new(());

fn owner(account: &catalog::Account) -> String {
    owner_key(&account.origin, &account.id)
}

fn owner_key(origin: &reqwest::Url, id: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{}\0{}", origin, id)))
}

pub(super) fn saved_database(base: &Path, origin: &reqwest::Url, id: &str) -> PathBuf {
    profile(base, &owner_key(origin, id)).join("library.sqlite3")
}

fn profile(base: &Path, owner: &str) -> PathBuf {
    base.join("profiles").join(owner)
}

pub(super) fn session_home(account: &catalog::Account, base: &Path, home: &Path) -> bool {
    base == home || profile(base, &owner(account)) == home
}

// Remote calls serialize token rotation on ACCOUNT. A confirmed local session
// needs no token and must remain usable while the Website is slow or offline.
// Only device_link publishes this after verifying a grant or reopening it with
// DPAPI. SCOPE still serializes session changes with active local operations.
struct ActiveProfile {
    shown: changes::Shown,
    base: PathBuf,
    owner: String,
    origin: String,
    id: String,
    generation: String,
}

static ACTIVE: RwLock<Option<ActiveProfile>> = RwLock::new(None);

pub(super) fn select_profile(account: &catalog::Account) {
    indexing::stop();
    let Some(session) = &account.device else { return; };
    *ACTIVE.write().unwrap() = Some(ActiveProfile {
        shown: changes::Shown::default(),
        base: session.home.clone(), owner: owner(account), origin: account.origin.to_string(),
        id: account.id.clone(), generation: account.generation.clone(),
    });
}

pub(super) fn forget_profile(generation: &str) {
    let mut current = ACTIVE.write().unwrap();
    if current.as_ref().is_some_and(|p| p.generation == generation) {
        indexing::stop();
        *current = None;
    }
}

pub(super) fn review_identity(home: &Path) -> Option<(String, String)> {
    let current = ACTIVE.read().unwrap();
    let p = current.as_ref()?;
    (p.base == home || profile(&p.base, &p.owner) == home)
        .then(|| (p.origin.clone(), p.id.clone()))
}

fn identity(base: &Path) -> Option<(String, String)> {
    let current = ACTIVE.read().unwrap();
    let p = current.as_ref()?;
    (p.base == base).then(|| (p.owner.clone(), p.generation.clone()))
}

fn save_directory() -> Result<Option<PathBuf>> {
    // Windows known folders can bypass redirected APPDATA. A separate
    // --data profile may explicitly supply the same save root as the CLI.
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [data, _, save, path] = args.as_slice() {
        if data == "--data" && save == "--renpy-save-root" {
            let path = Path::new(path);
            ensure!(path.is_absolute(), "Choose an absolute save folder");
            return Ok(Some(directory(path)?));
        }
    }
    Ok(renpy::external_base())
}

fn with_f95_profile<T>(home: &Path, generation: &str, action: impl FnOnce(&mut Library) -> Result<T>) -> Result<T> {
    let base = directory(home)?;
    let _lock = SCOPE.read().unwrap();
    let identity = identity(&base);
    ensure!(
        identity.as_ref().map_or("", |(_, active)| active.as_str()) == generation,
        "Your OmniList session changed. Resume F95 discovery in the current library."
    );
    let owner = identity.as_ref().map_or("guest", |(owner, _)| owner.as_str());
    action(&mut Library::open_with_external(&profile(&base, owner), None)?)
}

pub fn desktop_f95_watched(home: &Path, generation: &str, games: Vec<(String,String)>) -> Result<Value> {
    with_f95_profile(home, generation, |library| library.import_watched(games))
}

pub fn desktop_f95_catalogue(home: &Path, generation: &str) -> Result<PathBuf> {
    with_f95_profile(home, generation, |library| Ok(library.home.join("f95-catalogue.sqlite3")))
}

pub fn desktop_f95_queue(home: &Path, generation: &str, retry: bool) -> Result<Vec<f95_discovery::Installation>> {
    with_f95_profile(home, generation, |library| library.f95_queue(retry))
}

pub fn desktop_f95_record(home: &Path, generation: &str, id: &str, evidence: &str, decision: &f95_discovery::Decision) -> Result<bool> {
    with_f95_profile(home, generation, |library| library.f95_record(id, evidence, decision))
}

pub fn desktop_f95_cover_queue(home: &Path, generation: &str) -> Result<Vec<f95_discovery::CoverWork>> {
    with_f95_profile(home, generation, |library| library.f95_cover_queue())
}

pub fn desktop_f95_save_cover(home: &Path, generation: &str, thread: &str, url: Option<&str>) -> Result<bool> {
    let data = if let Some(url) = url {
        if with_f95_profile(home, generation, |library| library.fresh_f95_artwork(thread))? {
            return Ok(false);
        }
        let Some(data) = f95_artwork::download(url) else {
            return Ok(false);
        };
        Some(data)
    } else {
        None
    };
    let _saving = crate::update_barrier::critical("saving cover artwork")?;
    with_f95_profile(home, generation, |library| library.save_f95_artwork(thread, data.as_deref()))?;
    Ok(data.is_some())
}

pub fn desktop_generation_active(generation:&str) -> bool {
    ACTIVE.read().unwrap().as_ref().is_some_and(|p|p.generation==generation)
}

pub fn desktop_watch(home:&Path, generation:&str, fixture:bool,
    emit: impl Fn(Value) + Send + Sync + 'static) -> Result<Value> {
    let _lock = SCOPE.read().unwrap();
    let base = directory(home)?;
    let (owner, active) = identity(&base).context("Sign in to monitor game folders")?;
    ensure!(active == generation,"Your OmniList session changed");
    let mut db = Library::open_with_external(&profile(&base, &owner),
        if fixture { None } else { save_directory()? })?;
    db.scan_session = Some((base,active));
    db.scoped = true;
    indexing::start(db, std::sync::Arc::new(emit))
}

pub fn desktop_action(
    home: &Path,
    req: Request,
    generation: &str,
    fixture: bool,
    fixture_origin: Option<&str>,
) -> Result<Value> {
    fs::create_dir_all(home)?;
    let base = directory(home)?;
    let server = fixture_origin.filter(|_| fixture).unwrap_or(RELEASE_ORIGIN);
    catalog::origin(server)?;
    match req {
        // The running scan holds SCOPE for its lifetime. Its validated
        // generation identifies it without waiting on a network request
        // holding ACCOUNT, or opening a database with an active writer.
        Request::ScanStatus | Request::CancelScan => {
            return Ok(organization::desktop_control(
                &base, generation, matches!(req, Request::CancelScan),
            ));
        }
        Request::DesktopTarget { check } => return target_status(server, check, fixture),
        Request::DeviceStart { .. } => {
            let _lock = SCOPE.write().unwrap();
            if !fixture {
                let target = target_status(server, true, false)?;
                ensure!(
                    target["missing"] == json!([]),
                    "This Website lacks required library features. Check compatibility before signing in."
                );
            }
            return device_link::start(&base, server);
        }
        Request::DevicePoll { attempt } => {
            let _lock = SCOPE.write().unwrap();
            return device_link::poll(&base, &attempt);
        }
        Request::DeviceRestore | Request::DeviceResume => {
            let _lock = SCOPE.write().unwrap();
            return device_link::open_profile(&base, Some(server), matches!(req, Request::DeviceResume));
        }
        Request::DeviceValidate => {
            let _lock = SCOPE.read().unwrap();
            return device_link::validate(&base, generation, server);
        }
        Request::DeviceDisconnect => {
            let _lock = SCOPE.write().unwrap();
            if let Some((_, active)) = identity(&base) {
                ensure!(
                    active == generation,
                    "Your OmniList session changed. Refresh the library."
                );
            }
            return device_link::disconnect(&base);
        }
        Request::DesktopWarmCovers { retry_attachments, no_f95_account } => {
            ensure!(!generation.is_empty(), "Sign in before refreshing game covers.");
            if !fixture || server.starts_with("http://127.0.0.1:") {
                if let Some(reply)=page_covers::warm(&base,generation,no_f95_account)? {return Ok(reply);}
            }
            // Only older Websites without the game thumbnail API need the
            // original per-thread downloader.
            let covers = with_f95_profile(&base, generation, |library| library.cached_f95_covers(retry_attachments))?;
            let mut threads = Vec::new();
            if !fixture {
                // Release the profile lock between files. A sign-out stops the
                // batch, and the generation is checked again before each write.
                for (thread, url) in &covers {
                    if desktop_f95_save_cover(&base, generation, thread, Some(url))? {
                        threads.push(thread.as_str());
                    } else {
                        with_f95_profile(&base,generation,|library| library.save_f95_artwork(thread,None))?;
                    }
                }
            }
            return Ok(json!({"saved":threads.len(),"threads":threads, "more":!fixture && covers.len()==12}));
        }
        Request::DeviceCancel { attempt } => return Ok(device_link::cancel(&base, Some(&attempt))),
        Request::Connect { .. } | Request::Disconnect => {
            anyhow::bail!("Sign in through the OmniList website")
        }
        _ => {}
    }
    let _lock = SCOPE.read().unwrap();
    let identity = identity(&base);
    let expected = identity.as_ref().map_or("", |(_, g)| g.as_str());
    ensure!(
        generation == expected,
        "Your OmniList session changed. Refresh the library."
    );
    let account = identity.as_ref().map(|(owner, _)| owner.as_str());
    let data = profile(&base, account.unwrap_or("guest"));
    let mut library = Library::open_with_external(
        &data,
        if account.is_some() && !fixture && !matches!(&req,
            Request::LibrarySummary { .. } | Request::LibraryDetail { .. } | Request::ArtworkData { .. }) {
            save_directory()?
        } else {
            None
        },
    )?;
    // A Windows profile may hold save namespaces from several accounts. Only
    // evidence matched by detection under a claimed root belongs in this view.
    library.scoped = true;
    library.scan_session = Some((base.clone(), generation.to_owned()));
    match req {
        Request::DesktopSetup => {
            let Some(owner) = account else {
                return Ok(json!({"legacyRoots":0}));
            };
            let registry = root_registry(&base)?;
            let claimed: Option<String> = registry
                .query_row(
                    "SELECT owner FROM desktop_legacy_claim WHERE slot=1",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            let imported: bool = library.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_migration)",
                [],
                |r| r.get(0),
            )?;
            let legacy_roots = if !imported && claimed.as_deref().is_none_or(|a| a == owner) {
                original_roots(&base)?.len()
            } else {
                0
            };
            Ok(json!({"legacyRoots":legacy_roots}))
        }
        Request::DesktopBackupImport {path, review, confirm_owner, source_owned} => {
            ensure!(account.is_some(), "Sign in to preview a local backup.");
            let (origin,destination)=catalog::review_scope(&library.home)
                .context("The account changed. Sign in before reviewing a backup.")?;
            ensure!(server.trim_end_matches('/') == "http://127.0.0.1:5198"
                && origin.trim_end_matches('/') == server.trim_end_matches('/'),
                "Import a closed backup only into the persistent PC library.");
            library.import_backup(&base,&path,&destination,generation,
                review.as_deref(),confirm_owner.as_deref(),source_owned)
        }
        Request::DesktopAdopt {
            path,
            legacy,
            enroll,
            provisional,
        } => {
            let owner = account.context("Sign in before adding folders")?;
            adopt(
                &base,
                &mut library,
                owner,
                path.as_deref(),
                legacy,
                enroll.then_some(provisional),
            )?;
            Ok(json!(true))
        }
        Request::DesktopSync {
            generation: requested,
            scan,
            enroll,
        } => {
            ensure!(
                account.is_some() && requested == expected,
                "Your OmniList session changed. Sign in and refresh."
            );
            if scan {
                library.scan()?;
            }
            let mut run = || {
                let mut result = library.sync_desktop(scan || enroll)?;
                result["changedMedia"] = library.changed_media(generation)?;
                Ok(result)
            };
            if scan || enroll { run() } else { refresh::share(&data,generation,refresh::Kind::Sync,run) }
        }
        Request::DesktopTracking {
            media,
            rating,
            status,
            played,
            following,
            reviewed_revision,
            queue_only,
        } => {
            ensure!(account.is_some(), "Sign in to edit account tracking");
            library.edit_desktop_tracking(
                &media,
                rating,
                status.as_deref(),
                played.as_deref(),
                following,
                reviewed_revision,
                queue_only,
            )
        }
        Request::DesktopPendingWrite {media,key,discard} => {
            ensure!(account.is_some(),"Sign in to review the pending edit");
            library.pending_write(&media,&key,discard)
        }
        Request::DesktopHistoryReview { media } => {
            ensure!(account.is_some(), "Sign in to review local history");
            library.review_desktop_history(&media)
        }
        Request::DesktopRatingImport { path, selected } => {
            ensure!(account.is_some(), "Sign in to import ratings");
            library.import_ratings(&path, &selected)
        }
        Request::DesktopGrades { picks, review, approved, replacements } => {
            ensure!(account.is_some(), "Sign in to review account grades");
            library.grade_batch(&picks, review.as_deref(), approved, &replacements)
        }
        Request::DesktopArchiveRecord { media } => {
            ensure!(account.is_some(), "Sign in to verify your account history");
            library.archive_record(&media)
        }
        Request::DesktopReviewEnrollment { media, approval } => {
            ensure!(account.is_some(), "Sign in to review this account link");
            library.review_enrollment(&media, approval.as_deref())
        }
        Request::DesktopLinkReview => {
            ensure!(account.is_some(), "Sign in to review account links");
            library.review_links(None)
        }
        Request::DesktopF95Connection => {
            ensure!(account.is_some(), "Sign in to check the F95 connection");
            f95_connection::status(&library.home, generation)
        }
        Request::DesktopLinkInitial { .. } => {
            ensure!(account.is_some(), "Sign in to check installed games");
            refresh::share(&data,generation,refresh::Kind::Initial,|| {
                let mut result = library.initial_links()?;
                result["changedMedia"] = library.changed_media(generation)?;
                Ok(result)
            })
        }
        Request::DesktopLinkSafe { mode, approval, receipt } => {
            ensure!(account.is_some(), "Sign in to review game matches");
            library.safe_matches(&mode, approval.as_deref(), receipt.as_deref())
        }
        Request::DesktopPageHold { pages } => {
            ensure!(account.is_some(), "Sign in to save page selections");
            library.hold_reviewed_pages(&pages)
        }
        Request::DesktopPageReview { mode, approval, receipt, media, vndb_id } => {
            ensure!(account.is_some(), "Sign in to check existing pages");
            library.review_installed_pages(&mode, approval.as_deref(), receipt.as_deref(), media.as_deref(), vndb_id.as_deref())
        }
        Request::DesktopLinkConfirm { thread, snapshot } => {
            ensure!(account.is_some(), "Sign in to verify game matches");
            library.confirm_pending_links(&thread, &snapshot)
        }
        Request::DesktopLinkPages { media, await_f95 } => {
            ensure!(account.is_some(), "Sign in to track installed games");
            library.installed_pages(&media, await_f95)
        }
        Request::DesktopLinkPreview { media } => {
            ensure!(account.is_some(), "Sign in to preview these links");
            library.review_links(Some(&media))
        }
        Request::DesktopLinkApply { picks } => {
            ensure!(account.is_some(), "Sign in to link these games");
            library.apply_links(&picks)
        }
        Request::DesktopLinkEvidence { path, approval } => {
            let account = account.context("Sign in to review local matches")?;
            library.link_evidence(&path, account, generation, approval.as_deref())
        }
        Request::DesktopLinkCandidates { media } => {
            ensure!(account.is_some(), "Sign in to compare catalog candidates");
            library.link_candidates(&media)
        }
        Request::DesktopGameRefresh { mode } => {
            ensure!(account.is_some(), "Sign in to check game releases");
            library.desktop_game_refresh(&mode)
        }
        Request::DesktopPublicPlaceholder { media, title } => {
            ensure!(account.is_some(), "Sign in to publish a placeholder");
            library.desktop_public_placeholder(&media, &title)
        }
        Request::DesktopHistoryApply {
            media,
            review,
            fields,
        } => {
            ensure!(account.is_some(), "Sign in to migrate local history");
            library.apply_desktop_history(&media, &review, &fields)
        }
        Request::Register { .. } => {
            anyhow::bail!("Use Add / sync results to assign a folder to your account")
        }
        Request::LibraryTitle {media,title} => {
            ensure!(account.is_some(),"Sign in to choose a local title");
            library.choose_display_title(&media,title.as_deref())
        }
        Request::LibraryFamily {thread,grouped} => {
            ensure!(account.is_some(),"Sign in to choose how releases are shown");
            library.choose_family(&thread,grouped)
        }
        Request::LibraryPart { edits } => {
            ensure!(account.is_some(), "Sign in to edit parts on this device.");
            library.choose_parts(&edits)
        }
        Request::LibraryChanges => library.changed_media(generation),
        Request::Library | Request::LibrarySummary { .. } | Request::LibraryDetail { .. } => {
            let brief = matches!(&req, Request::LibrarySummary { .. });
            let selected = match &req {
                Request::LibraryDetail { media } => Some(library.list_family(std::slice::from_ref(media))?),
                Request::LibrarySummary { media: Some(ids) } => Some(library.list_family(ids)?),
                _ => None,
            };
            library.reconcile_observers()?;
            let read = library.db.unchecked_transaction()?;
            let mut view = library.read_library(brief, selected.as_deref())?;
            if account.is_some() {
                library.desktop_overlay(&mut view)?;
                game_copies::library_cards(&mut view);
                if !matches!(req, Request::LibraryDetail { .. }) {
                    library.remember_view(generation, selected.as_deref())?;
                }
            }
            read.commit()?;
            // Only an opened game can request file-backed review hints.
            // Read them after releasing the SQLite snapshot.
            if account.is_some() && matches!(req, Request::LibraryDetail { .. }) {
                for entry in view["entries"].as_array_mut().into_iter().flatten().take(8) {
                    library.show_review_credit(entry);
                }
            }
            Ok(view)
        }
        Request::LocalgenLink {
            media,
            entity,
            reference,
        } => {
            ensure!(account.is_some(), "Sign in to review a catalog link");
            library.localgen_link(server, &media, &entity, reference.as_ref())
        }
        Request::LocalgenInspect { entity } => {
            ensure!(account.is_some(), "Sign in to review a catalog link");
            localgen::inspect(server, &entity)
        }
        Request::LocalgenMatch {
            media,
            legacy_dir,
            titles,
            expected_entities,
        } => {
            ensure!(account.is_some(), "Sign in to look for catalog matches");
            library.localgen_match(
                server,
                &media,
                legacy_dir.as_deref(),
                titles,
                &expected_entities,
            )
        }
        Request::LocalgenEvidence { legacy_dir } => {
            library.localgen_evidence(server, legacy_dir.as_deref())
        }
        Request::MatchGroups => library.matching_groups(server),
        Request::GroupConfirmed {
            media,
            installations,
        } => library.group_confirmed(server, &media, &installations),
        Request::LocalgenPreview { grades } => library.localgen_preview(server, grades),
        Request::LocalgenExport {
            path,
            digest,
            grades,
        } => library.localgen_export(server, &path, &digest, grades),
        other => library.execute(other),
    }
}

fn original_library(base: &Path) -> Result<Option<Connection>> {
    let path = base.join("library.sqlite3");
    if !path.try_exists()? {
        return Ok(None);
    }
    ordinary(&path)?;
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(15))?;
    Ok(Some(db))
}

fn table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=? AND type='table')",
        [table],
        |r| r.get(0),
    )?)
}

fn original_roots(base: &Path) -> Result<Vec<String>> {
    if let Some(db) = original_library(base)? {
        if table_exists(&db, "root")? {
            let mut q = db.prepare("SELECT path FROM root ORDER BY path")?;
            return Ok(q
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?);
        }
    }
    Ok(vec![])
}

pub(super) fn check_root_claim(base: &Path, generation: &str, root: &str) -> Result<()> {
    check_root_claim_for(&ACTIVE, base, generation, root)
}

fn check_root_claim_for(profiles: &RwLock<Option<ActiveProfile>>, base: &Path, generation: &str, root: &str) -> Result<()> {
    let owner = {
        let guard = profiles.read().unwrap();
        let active = guard.as_ref().filter(|p| p.base == base)
            .context("Sign in before using game folders")?;
        ensure!(active.generation == generation, "This OmniList session changed");
        active.owner.clone()
    };
    let path = base.join("storage-owners.sqlite3");
    ordinary(&path)?;
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut query = db.prepare("SELECT path,owner FROM desktop_root_claim")?;
    let mut rows = query.query([])?;
    let mut owned = false;
    let root = reconcile::path_key(root);
    while let Some(row) = rows.next()? {
        let p = reconcile::path_key(&row.get::<_,String>(0)?);
        if p == root {
            ensure!(row.get::<_,String>(1)? == owner, "This game folder belongs to another account");
            owned = true;
        }
    }
    ensure!(owned, "This game folder is not assigned to the current account.");
    Ok(())
}

fn root_registry(base: &Path) -> Result<Connection> {
    let path = base.join("storage-owners.sqlite3");
    if fs::symlink_metadata(&path).is_ok() {
        ordinary(&path)?;
    }
    let db = Connection::open(&path)?;
    database::initialize(&db,&path,"CREATE TABLE IF NOT EXISTS desktop_root_claim(path TEXT PRIMARY KEY,owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_legacy_claim(slot INTEGER PRIMARY KEY CHECK(slot=1),owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ownership_migration(slot INTEGER PRIMARY KEY CHECK(slot=1));")?;
    if db.query_row("SELECT EXISTS(SELECT 1 FROM ownership_migration WHERE slot=1)",[], |r|r.get::<_,bool>(0))? {
        return Ok(db);
    }
    let mut prior = Vec::new();
    if let Some(old) = original_library(base)? {
        let view = old.unchecked_transaction()?;
        for (table,field) in [("desktop_root_claim","path"),("desktop_legacy_claim","slot")] {
            if table_exists(&view,table)? {
                let mut q=view.prepare(&format!("SELECT {field},owner FROM {table}"))?;
                let rows=q.query_map([],|r| Ok((table,r.get::<_,rusqlite::types::Value>(0)?,r.get::<_,String>(1)?)))?;
                prior.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
            }
        }
        view.commit()?;
    }
    let tx = database::writer(&db,"root_claims")?;
    if tx.execute("INSERT OR IGNORE INTO ownership_migration VALUES(1)", [])? == 1 {
        for (table,key,owner) in prior {
            tx.execute(&format!("INSERT INTO {table} VALUES(?,?)"),params![key,owner])?;
        }
    }
    tx.commit()?;
    Ok(db)
}

fn adopt(
    base: &Path,
    library: &mut Library,
    owner: &str,
    path: Option<&Path>,
    legacy: bool,
    enrollment: Option<bool>,
) -> Result<()> {
    use rusqlite::TransactionBehavior::Immediate;
    ensure!(
        legacy != path.is_some(),
        "Choose a folder or adopt the existing library"
    );
    let old = original_roots(base)?;
    let mut registry = root_registry(base)?;
    let registry_tx = registry.transaction_with_behavior(Immediate)?;
    let roots = if legacy {
        let imported: bool =
            library
                .db
                .query_row("SELECT EXISTS(SELECT 1 FROM desktop_migration)", [], |r| {
                    r.get(0)
                })?;
        ensure!(!imported, "The earlier library was already adopted");
        let prior: Option<String> = registry_tx
            .query_row(
                "SELECT owner FROM desktop_legacy_claim WHERE slot=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(
            prior.as_deref().is_none_or(|a| a == owner),
            "The original folders belong to another account"
        );
        ensure!(!old.is_empty(), "There are no existing roots to adopt");
        old.clone()
    } else {
        let path = directory(path.context("Choose a folder")?)?;
        ensure!(
            !path.starts_with(base) && !base.starts_with(&path),
            "Choose a folder outside application data"
        );
        vec![path_text(&path)?.into()]
    };
    let mut stmt = registry_tx.prepare("SELECT path, owner FROM desktop_root_claim")?;
    let claims = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let overlaps = |a: &str, b: &str| {
        let a = reconcile::path_key(a);
        let b = reconcile::path_key(b);
        Path::new(&a).starts_with(Path::new(&b)) || Path::new(&b).starts_with(Path::new(&a))
    };
    for path in &roots {
        ensure!(
            !claims.iter().any(|(other, account)| overlaps(path, other)
                && (account != owner || reconcile::path_key(path) != reconcile::path_key(other))),
            "This root overlaps an already assigned folder"
        );
        ensure!(
            legacy
                || !old.iter().any(|other| overlaps(path, other)
                    && !claims.iter().any(|(p, a)| p == other && a == owner)),
            "That folder belongs to the original library. Adopt existing roots explicitly."
        );
        registry_tx.execute(
            "INSERT OR IGNORE INTO desktop_root_claim VALUES(?,?)",
            params![path, owner],
        )?;
    }
    if legacy {
        registry_tx.execute(
            "INSERT OR IGNORE INTO desktop_legacy_claim VALUES(1,?)",
            [owner],
        )?;
    }
    // Reserve ownership before copying. If the copy is interrupted, only that
    // account can retry and the migration marker is set after the copy.
    registry_tx.commit()?;
    if legacy {
        library.import_legacy(base)?;
    } else {
        library.execute(Request::Register {
            path: PathBuf::from(&roots[0]),
        })?;
    }
    let tx = library.db.transaction()?;
    if let Some(provisional) = enrollment {
        for path in roots {
            tx.execute(
                "INSERT OR IGNORE INTO desktop_root_sync VALUES(?,?)",
                params![path, provisional],
            )?;
        }
    }
    if legacy {
        tx.execute("INSERT OR IGNORE INTO desktop_migration VALUES(1)", [])?;
    }
    tx.commit()?;
    Ok(())
}

impl Library {
    fn import_legacy(&mut self, base: &Path) -> Result<()> {
        let copy = tempfile::tempdir_in(base)?;
        let original = copy.path().join("library.sqlite3");
        original_library(base)?
            .context("The original library is unavailable")?
            .execute("VACUUM INTO ?", [path_text(&original)?])?;
        // Apply schema additions to the private copy, including older prototypes.
        Connection::open(&original)?.execute_batch(include_str!("schema.sql"))?;
        self.db
            .execute("ATTACH DATABASE ? AS legacy", [path_text(&original)?])?;
        let result = (|| -> Result<()> {
            let tx = self.db.transaction()?;
            // Device sessions, account caches, sync plans and queues stay behind.
            for table in [
                "root",
                "media",
                "installation",
                "provider_ref",
                "version_seen",
                "save_location",
                "snapshot",
                "personal",
                "launch",
                "source_candidate",
                "decision",
                "observation",
                "manual_save",
                "preference",
                "session",
                "managed",
                "retained",
                "discovery_origin",
                "embedded_copy",
                "grouping",
                "active_installation",
                "root_settings",
                "excluded_path",
                "scan_state",
                "media_details",
                "historical_save",
                "artwork",
                "storage_measure",
                "published_release",
                "progress_record",
                "backup_setting",
                "snapshot_store",
                "snapshot_owner",
                "removal",
                "removed_installation",
                "import_evidence",
                "installation_source",
                "review_note",
                "localgen_catalog_link",
            ] {
                tx.execute(
                    &format!("INSERT OR IGNORE INTO main.{table} SELECT * FROM legacy.{table}"),
                    [],
                )?;
            }
            tx.execute(
                "INSERT OR IGNORE INTO snapshot_store SELECT id,? FROM legacy.snapshot",
                [path_text(base)?],
            )?;
            tx.commit()?;
            Ok(())
        })();
        self.db.execute_batch("DETACH DATABASE legacy")?;
        result
    }
}

#[cfg(test)]
mod target_tests {
    use super::*;

    #[test]
    fn missing_saved_work_is_distinct_from_failed_sign_in_or_rehearsal() {
        let mut caps = json!({"apiRevision":"companion-v1","deviceLink":true,"linkHandoff":true});
        let missing = missing_features(&caps, false);
        assert!(missing.contains(&"saved-work revision 1"));
        assert!(missing.contains(&"private game details"));
        assert!(!missing.contains(&"device sign-in"));
        caps["savedWork"] = json!({
            "revision":1, "gameEnrollment":true,
            "gameInterests":{"revision":1,"privateDetails":true}
        });
        assert!(missing_features(&caps, false).is_empty());
        assert_eq!(missing_features(&caps, true), vec!["persistent PC library"]);
        caps["libraryMode"] = json!("rehearsal");
        assert_eq!(missing_features(&caps, true), vec!["persistent PC library"]);
        caps["libraryMode"] = json!("personal");
        assert!(missing_features(&caps, true).is_empty());
        caps["savedWork"]["gameInterests"]["privateDetails"] = json!(false);
        assert_eq!(missing_features(&caps, true), vec!["private game details"]);
        caps["deviceLink"] = json!(false);
        assert!(missing_features(&caps, true).contains(&"device sign-in"));
    }
}
