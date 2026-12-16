use super::*;

const FIELDS: &[(&str, &str, &str)] = &[
    ("rating", "rating", "rating"),
    ("status", "state", "status"),
    ("lastPlayedVersion", "playedVersion", "playedVersion"),
    ("following", "followed", "following"),
];

pub(super) fn supports_caught_up(capability: &Value) -> bool {
    capability["gameEnrollment"] == true
        && capability["gameTrackingStatuses"]
            .as_array()
            .is_some_and(|statuses| statuses.iter().any(|status| status == "caught-up"))
}

fn digest(value: &impl serde::Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

fn matches_patch(remote: &Value, patch: &Value) -> bool {
    FIELDS.iter().all(|(field, _, account)| {
        let Some(expected) = patch.get(field) else {
            return true;
        };
        if *field == "lastPlayedVersion" {
            remote[account] == expected["value"]
        } else if *field == "rating" {
            remote[account].as_f64() == expected.as_f64()
        } else {
            remote[account] == *expected
        }
    })
}

impl Library {
    pub(super) fn history_target(
        &self,
        account: &catalog::Account,
        media: &str,
    ) -> Result<(String, u64, Value)> {
        let entity: String = self
            .db
            .query_row(
                "SELECT entity FROM desktop_account_media WHERE media=?",
                [media],
                |r| r.get(0),
            )
            .optional()?
            .context("Link and refresh this game in the account library first")?;
        let mut rows = self
            .desktop_tracking(account)?
            .into_iter()
            .filter(|(_, _, remote)| remote["media"]["id"] == entity);
        let target = rows
            .next()
            .context("Refresh this game's account tracking first")?;
        ensure!(
            rows.next().is_none(),
            "Account has conflicting records for this game"
        );
        Ok(target)
    }

    fn history_preview(
        &self,
        media: &str,
        target: &(String, u64, Value),
        capability: &Value,
    ) -> Result<Value> {
        let (resource, revision, remote) = target;
        let local = self.companion_local(media)?;
        let rating_sources = self.objects(
            "SELECT DISTINCT json_object('grade',e.grade,'source',e.source) FROM import_evidence e
             JOIN installation i ON i.id=e.installation WHERE i.media_id=? AND e.grade IS NOT NULL
             ORDER BY e.grade,e.source",
            media,
        )?;
        let mut fields = Vec::new();
        let mut patch = serde_json::Map::new();
        for &(field, local_key, remote_key) in FIELDS {
            let value = &local[local_key];
            if value.is_null() {
                continue;
            }
            let wire = match field {
                "status" if value == "caught_up" && supports_caught_up(capability) => {
                    Some(json!("caught-up"))
                }
                "rating" if value.as_f64().is_some_and(|v| (0.0..=10.0).contains(&v)) => {
                    Some(value.clone())
                }
                "status"
                    if matches!(
                        value.as_str(),
                        Some("unstarted" | "in_progress" | "completed" | "dropped" | "on_hold")
                    ) =>
                {
                    Some(json!(companion::outbound_state(
                        value.as_str().unwrap_or_default()
                    )))
                }
                "lastPlayedVersion"
                    if value
                        .as_str()
                        .is_some_and(|v| v.len() <= 120 && catalog_resolve::display_text(v)) =>
                {
                    Some(json!({"value":value}))
                }
                "following" if value.as_i64().is_some_and(|v| (0..=1).contains(&v)) => {
                    Some(json!(value == 1))
                }
                _ => None,
            };
            let account_value = &remote[remote_key];
            if let Some(wire) = wire.as_ref() {
                let single = json!({(field):wire});
                if matches_patch(remote, &single) {
                    continue;
                }
                patch.insert(field.to_owned(), wire.clone());
            }
            fields.push(json!({"field":field,"local":if field == "following" {json!(value == 1)} else {value.clone()},
                "account":account_value,"selectable":wire.is_some()}));
        }
        let review = digest(&(
            media,
            resource,
            revision,
            &remote["media"]["id"],
            &fields,
            &patch,
            &rating_sources,
            capability["gameEnrollment"] == true,
        ))?;
        let mut event = Value::Null;
        if capability["gameEnrollment"] == true
            && matches!(local["state"].as_str(), Some("caught_up" | "completed"))
        {
            if let Some(version) = patch.get("lastPlayedVersion") {
                let occurred: Option<String> = self.db.query_row(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', updated) FROM progress_record WHERE media=?",
                    [media], |r| r.get(0),
                )?;
                if let Some(occurred) = occurred {
                    let kind = if local["state"] == "completed" {
                        "completed"
                    } else {
                        "played"
                    };
                    let key = digest(&(media, &occurred, kind, version))?;
                    event =
                        json!({"eventKey":key,"occurredAt":occurred,"kind":kind,"version":version});
                    fields.push(json!({"field":"history","local":format!("Recorded {kind} release {}",version["value"].as_str().unwrap_or_default()),"account":null,"selectable":true}));
                }
            }
        }
        Ok(
            json!({"review":digest(&(review,&event))?,"fields":fields,"patch":patch,"ratingSources":rating_sources,"event":event}),
        )
    }

    fn sync_history_target(
        &mut self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        media: &str,
        revised: bool,
    ) -> Result<(String, u64, Value)> {
        self.fetch_companion(client, account, false)?;
        if revised {
            self.fetch_revised_game_tracking(client, account)?;
        }
        self.link_desktop_account(account)?;
        self.history_target(account, media)
    }

    fn verify_history_receipt(
        &self,
        key: &str,
        target: &(String, u64, Value),
        body: &Value,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
    ) -> Result<bool> {
        let (resource, revision, remote) = target;
        if body["id"] != *resource
            || body["media"] != remote["media"]["id"]
            || !matches_patch(remote, &body["patch"])
        {
            return Ok(false);
        }
        if let Some(key) = body["event"]["eventKey"].as_str() {
            let mut after = None::<String>;
            let mut found = false;
            for _ in 0..100 {
                let page = catalog::authenticated(client, account, |c, a| {
                    let request = c
                        .get(
                            a.origin
                                .join(&format!("api/companion/v1/tracking/{resource}/history"))?,
                        )
                        .bearer_auth(&a.access);
                    Ok(if let Some(after) = &after {
                        request.query(&[("after", after)])
                    } else {
                        request
                    }
                    .send()?)
                })?;
                ensure!(
                    page["trackingId"] == *resource,
                    "Unexpected history owner binding"
                );
                if page["events"]
                    .as_array()
                    .context("Invalid owner history page")?
                    .iter()
                    .any(|event| event["eventKey"] == key)
                {
                    found = true;
                    break;
                }
                let Some(next) = page["next"].as_str() else {
                    break;
                };
                catalog::entity_id(next)?;
                ensure!(
                    after.as_deref() != Some(next),
                    "History cursor did not advance"
                );
                after = Some(next.to_owned());
            }
            if !found {
                return Ok(false);
            }
        }
        self.db.execute(
            "UPDATE desktop_history_migration SET verified_revision=? WHERE key=? AND verified_revision IS NULL",
            params![revision, key],
        )?;
        Ok(true)
    }

    pub(super) fn review_desktop_history(&mut self, media: &str) -> Result<Value> {
        catalog::with_account(&self.home.clone(), |client, account| {
            let capability = catalog::saved_work(client, account)?;
            let target = self.sync_history_target(
                client,
                account,
                media,
                capability["gameEnrollment"] == true,
            )?;
            let mut pending = self.db.prepare("SELECT key,body FROM desktop_history_migration WHERE media=? AND verified_revision IS NULL")?;
            for row in pending.query_map([media], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (key, body) = row?;
                let body: Value = serde_json::from_str(&body)?;
                if body["revised"] != true || capability["gameEnrollment"] == true {
                    self.verify_history_receipt(&key, &target, &body, client, account)?;
                }
            }
            let mut review = self.history_preview(media, &target, &capability)?;
            review.as_object_mut().unwrap().remove("patch");
            review.as_object_mut().unwrap().remove("event");
            Ok(review)
        })
    }

    pub(super) fn apply_desktop_history(
        &mut self,
        media: &str,
        review: &str,
        fields: &[String],
    ) -> Result<Value> {
        ensure!(
            review.len() == 64 && fields.len() <= FIELDS.len() + 1,
            "Review the current values before selecting them"
        );
        let fields: BTreeSet<_> = fields.iter().map(String::as_str).collect();
        ensure!(
            !fields.is_empty()
                && fields
                    .iter()
                    .all(|f| *f == "history" || FIELDS.iter().any(|(field, _, _)| f == field)),
            "Select the local values to copy"
        );
        catalog::with_account(&self.home.clone(), |client, account| {
            let key = digest(&(account.origin.as_str(), &account.id, media, review, &fields))?;
            let capability = catalog::saved_work(client, account)?;
            let revised = capability["gameEnrollment"] == true;
            let target = self.sync_history_target(client, account, media, revised)?;
            let (resource, revision, remote) = &target;
            let saved: Option<(String, Option<u64>)> = self.db.query_row(
                "SELECT body,verified_revision FROM desktop_history_migration WHERE key=? AND media=?",
                params![key, media], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?;
            let body: Value = if let Some((stored, verified)) = saved {
                let body = serde_json::from_str(&stored)?;
                if let Some(revision) = verified {
                    ensure!(self.verify_history_receipt(&key, &target, &body, client, account)?,
                        "The copied values changed in the account. Review the current values again.");
                    return Ok(json!({"verifiedRevision":revision}));
                }
                if self.verify_history_receipt(&key, &target, &body, client, account)? {
                    return Ok(json!({"verifiedRevision":revision}));
                }
                ensure!(
                    body["id"] == *resource
                        && body["media"] == remote["media"]["id"]
                        && body["baseRevision"] == *revision,
                    "Account tracking changed. Review the current values again."
                );
                body
            } else {
                let preview = self.history_preview(media, &target, &capability)?;
                ensure!(
                    preview["review"] == review,
                    "Tracking changed. Review the current values again."
                );
                let mut selected = serde_json::Map::new();
                let event = if fields.contains("history") {
                    ensure!(
                        preview["event"].is_object(),
                        "Review the current game history again"
                    );
                    preview["event"].clone()
                } else {
                    Value::Null
                };
                for field in fields.into_iter().filter(|f| *f != "history") {
                    let value = preview["patch"].get(field).context(
                        "This local value cannot be migrated. Review the current values again.",
                    )?;
                    selected.insert(field.to_owned(), value.clone());
                }
                let body = json!({"id":resource,"media":remote["media"]["id"],"baseRevision":revision,"patch":selected,"revised":revised,"event":event});
                self.db.execute(
                    "INSERT INTO desktop_history_migration(key,media,body) VALUES(?,?,?)",
                    params![key, media, body.to_string()],
                )?;
                body
            };
            ensure!(
                body["revised"] != true || revised,
                "This pending review needs saved-work support on the account server"
            );
            let mut row = json!({"media":{"id":body["media"]},"baseRevision":body["baseRevision"],"patch":body["patch"]});
            let payload = if body["revised"] == true {
                row["trackingId"] = json!(resource);
                if !body["event"].is_null() {
                    row["history"] = json!([body["event"]]);
                }
                json!({"savedWorkRevision":1,"existing":"update","rows":[row]})
            } else {
                json!({"existing":"conflict","rows":[row]})
            };
            let receipt = catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", &key)
                    .json(&payload)
                    .send()?)
            })?;
            let results = receipt["results"]
                .as_array()
                .context("Invalid account history receipt")?;
            ensure!(
                results.len() == 1 && results[0]["row"] == 0,
                "Invalid account history row"
            );
            let result = &results[0];
            let acknowledged = if body["revised"] == true {
                let saved = &result["outcome"]["saved"];
                let accepted = if body["event"].is_null() {
                    json!([])
                } else {
                    json!([body["event"]["eventKey"]])
                };
                ensure!(
                    result["state"] == "saved"
                        && saved["trackingId"] == *resource
                        && saved["mediaId"] == body["media"]
                        && result["acceptedEventKeys"] == accepted
                        && result["skippedEventKeys"] == json!([]),
                    "Account did not acknowledge the selected work"
                );
                saved["trackingRevision"].as_u64()
            } else {
                ensure!(
                    result["id"] == *resource && result["skipped"] != true,
                    "Account did not acknowledge the selected history"
                );
                result["revision"].as_u64()
            }
            .context("Missing account history revision")?;
            let target = self.sync_history_target(client, account, media, revised)?;
            ensure!(
                target.1 >= acknowledged
                    && self.verify_history_receipt(&key, &target, &body, client, account)?,
                "Account history still needs readback. Refresh and review this game again."
            );
            Ok(json!({"verifiedRevision":target.1}))
        })
    }
}
