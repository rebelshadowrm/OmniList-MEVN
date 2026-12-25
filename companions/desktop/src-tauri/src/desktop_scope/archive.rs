use super::*;

pub(super) fn events(
    resource: &str,
    mut read: impl FnMut(Option<&str>) -> Result<Value>,
) -> Result<Vec<Value>> {
    let mut rows = vec![];
    let mut seen = BTreeSet::new();
    let mut after = None::<String>;
    for _ in 0..1_000 {
        let page = read(after.as_deref())?;
        ensure!(
            page["trackingId"] == resource,
            "History belongs to a different tracking record"
        );
        let batch = page["events"].as_array().context("Invalid history page")?;
        ensure!(batch.len() <= 50, "Invalid history size");
        for event in batch {
            let key = event["eventKey"].as_str().context("Missing history key")?;
            ensure!(
                !key.is_empty()
                    && seen.insert(key.to_owned())
                    && event["kind"].is_string()
                    && event["occurredAt"].is_string(),
                "Missing or repeated history evidence"
            );
            rows.push(event.clone());
        }
        if page["next"].is_null() {
            return Ok(rows);
        }
        let next = catalog::entity_id(page["next"].as_str().unwrap_or_default())?;
        ensure!(
            after.as_deref().is_none_or(|cursor| cursor < next),
            "History cursor did not advance"
        );
        after = Some(next.to_owned());
    }
    anyhow::bail!("History coverage is incomplete")
}

fn verify_archive_thread(row: Option<&Value>, resource:&str, entity:&str)->Result<()> {
    ensure!(row.is_some_and(|card|card["verified"]==true && card["conflict"]==false
        && card["privateTracking"]!=true && card["trackingId"]==resource && card["mediaId"]==entity),
        "Verify this F95 source and tracking identity on the Website first. A private history summary cannot authorize cleanup.");
    Ok(())
}

impl Library {
    // The current device account and its own fresh revised sync page are the
    // evidence. A local install, enrollment receipt or title match is not.
    pub(crate) fn archive_record(&self, media: &str) -> Result<Value> {
        catalog::with_account(&self.home, |client, account| {
            ensure!(
                self.scoped && account.device.is_some(),
                "Sign in to verify your account history"
            );
            device_link::confirm_active(client, account)?;
            let capabilities=catalog::saved_work(client,account)?;
            ensure!(
                capabilities["gameEnrollment"] == true,
                "The Website does not support saved-game readback"
            );
            let (resource, revision, cached) = self.history_target(account, media)?;
            let entity = catalog::entity_id(cached["media"]["id"].as_str().unwrap_or_default())?;
            ensure!(
                revision > 0 && cached["savedWorkRevision"] == 1,
                "Refresh the account before cleanup"
            );
            let origin = account.origin.origin().ascii_serialization();
            let regular = matches!(origin.as_str(), "http://127.0.0.1:5198" | "https://omnilist-mevn.herokuapp.com");
            let full_source_check = capabilities["gameInterests"]["revision"] == 1
                && capabilities["gameInterests"]["privateDetails"] == true;
            ensure!(
                !regular || full_source_check,
                "The Website cannot currently verify private game sources. Refresh before rating or cleanup."
            );
            if full_source_check {
                let mut threads:BTreeSet<String>=self.strings(
                    "SELECT external_id FROM provider_ref WHERE media_id=? AND domain='GAME' AND lower(provider)='f95'",
                    [media])?.into_iter().collect();
                if let Some(id)=self.f95_media_thread(media)? { threads.insert(id); }
                for source in cached["media"]["externalRefs"].as_array().into_iter().flatten()
                    .chain(cached["sourceClaims"].as_array().into_iter().flatten()) {
                    if source["provider"].as_str().is_some_and(|p|p.eq_ignore_ascii_case("F95")){
                        threads.insert(source["externalId"].as_str().context("Invalid F95 reference")?.to_owned());
                    }
                }
                if !threads.is_empty(){
                    self.refresh_interests(client,account,&capabilities)?;
                    let cards=self.owner_interests(Some(&(account.origin.to_string(),account.id.clone())))?;
                    for thread in threads {
                        verify_archive_thread(cards.get(&("F95".into(),thread)),&resource,entity)?;
                    }
                }
            }
            let pending:bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_history_migration WHERE media=? AND verified_revision IS NULL)",
                [media],|r| r.get(0))?;
            ensure!(
                !pending,
                "Finish or review the pending history transfer first"
            );
            let resource = catalog::entity_id(&resource)?;
            let retry = std::cell::Cell::new(true);
            let history = events(resource, |cursor| {
                requests::read(client, account, &retry, |c, a| {
                    let mut request = c
                        .get(
                            a.origin
                                .join(&format!("api/companion/v1/tracking/{resource}/history"))?,
                        )
                        .bearer_auth(&a.access);
                    if let Some(after) = cursor {
                        request = request.query(&[("after", after)]);
                    }
                    Ok(request.send()?)
                })
            })?;
            // Revisions are account sequence numbers. Re-read exactly the
            // reviewed change. A newer one or tombstone forces a new preview.
            let page = requests::read(client, account, &retry, |c, a| {
                Ok(c.get(a.origin.join("api/companion/v1/sync")?)
                    .bearer_auth(&a.access)
                    .query(&[
                        ("savedWorkRevision", 1),
                        ("after", revision - 1),
                        ("limit", 1),
                    ])
                    .send()?)
            })?;
            let row = &page["changes"][0];
            let binding = &row["value"];
            let tracking = &binding["tracking"];
            ensure!(
                row["type"] == "tracking"
                    && row["deleted"] != true
                    && row["id"] == resource
                    && row["revision"] == revision
                    && binding["mediaId"] == entity
                    && binding["trackingId"] == resource
                    && binding["trackingRevision"] == revision
                    && tracking["status"].is_string()
                    && tracking["status"] == cached["status"]
                    && tracking["rating"].as_f64() == cached["rating"].as_f64()
                    && tracking["progress"] == cached["progress"]
                    && tracking["lastPlayedVersion"]["value"] == cached["playedVersion"]
                    && tracking["installedVersion"]["value"] == cached["accountInstalledVersion"]
                    && tracking["following"] == cached["following"]
                    && [
                        "rating",
                        "progress",
                        "lastPlayedVersion",
                        "installedVersion",
                        "notes",
                        "following"
                    ]
                    .iter()
                    .all(|key| tracking.get(*key).is_some()),
                "Account history changed or lacks evidence. Refresh and review before cleanup."
            );
            for requested in self.strings(
                "SELECT body FROM desktop_history_migration WHERE media=? AND verified_revision IS NOT NULL", [media])? {
                let body: Value=serde_json::from_str(&requested)?;
                if body["event"].is_object() {
                    ensure!(history.contains(&body["event"]), "A previously approved play is missing from your account");
                }
            }
            let last_play = history
                .iter()
                .filter(|e| matches!(e["kind"].as_str(), Some("played" | "completed")))
                .filter_map(|e| e["occurredAt"].as_str())
                .max();
            let digest = format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&(
                    account.origin.as_str(),
                    &account.id,
                    binding,
                    &history
                ))?)
            );
            Ok(
                json!({"verified":true,"mediaId":entity,"trackingId":resource,"revision":revision,
                "tracking":tracking,"lastPlay":last_play,"events":history,"digest":digest}),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_or_conflicting_tracking_cannot_authorize_file_removal()->Result<()>{
        let mut card=json!({"verified":true,"conflict":false,"trackingId":"one","mediaId":"two"});
        verify_archive_thread(Some(&card),"one","two")?;
        assert!(verify_archive_thread(None,"one","two").is_err());
        assert!(verify_archive_thread(Some(&card),"another","two").is_err());
        assert!(verify_archive_thread(Some(&card),"one","another").is_err());
        card["privateTracking"]=json!(true);
        assert!(verify_archive_thread(Some(&card),"one","two").is_err());
        card["privateTracking"]=json!(false);
        card["conflict"]=json!(true);
        assert!(verify_archive_thread(Some(&card),"one","two").is_err());
        Ok(())
    }

    #[test]
    fn archive_walks_every_history_page_and_rejects_repeated_or_wrong_owner_records() -> Result<()>
    {
        let event = |n| json!({"eventKey":format!("fixture-{n}"),"kind":"played","occurredAt":"2026-01-12T12:00:00.000Z"});
        let history = events("row", |cursor| {
            Ok(if cursor.is_none() {
                json!({"trackingId":"row","events":(0..50).map(event).collect::<Vec<_>>(),"next":"000000000000000000000010"})
            } else {
                json!({"trackingId":"row","events":[event(50)]})
            })
        })?;
        assert_eq!(history.len(), 51);
        assert!(events("row", |_| Ok(json!({"trackingId":"other","events":[]}))).is_err());
        assert!(events("row", |_| Ok(
            json!({"trackingId":"row","events":[event(2),event(2)]})
        ))
        .is_err());
        assert!(events("row", |_| Ok(
            json!({"trackingId":"row","events":[],"next":"000000000000000000000010"})
        ))
        .is_err());
        Ok(())
    }
}
