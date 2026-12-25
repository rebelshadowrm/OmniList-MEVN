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

pub(super) fn digest(value: &impl serde::Serialize) -> Result<String> {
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
        self.history_for_owner(account.origin.as_str(),&account.id,media)
    }

    pub(super) fn history_for_owner(
        &self, origin:&str, owner:&str, media:&str
    )->Result<(String,u64,Value)>{
        // A single query obtains both the current local mapping and its
        // revision. Do not deserialize the entire account for a one-game edit.
        let mut query=self.db.prepare("SELECT c.resource,c.revision,c.value
            FROM desktop_account_media d JOIN companion_change c ON c.origin=?1 AND c.account=?2
            AND c.kind='tracking' AND c.value!='null' AND json_extract(c.value,'$.media.id')=d.entity
            WHERE d.media=?3 LIMIT 2")?;
        let mut rows=query.query(params![origin,owner,media])?;
        let row=rows.next()?.context("Link and refresh this game in the account library first")?;
        let result=(row.get(0)?,row.get(1)?,serde_json::from_str(&row.get::<_,String>(2)?)?);
        ensure!(rows.next()?.is_none(),"Account has conflicting records for this game");
        Ok(result)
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

    pub(super) fn sync_history_target(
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

    pub(super) fn verify_history_receipt(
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
            || body["baseRevision"]
                .as_u64()
                .is_none_or(|base| base > *revision)
            || (body["revised"] == true && remote["savedWorkRevision"] != 1)
            || !matches_patch(remote, &body["patch"])
        {
            return Ok(false);
        }
        if body["event"].is_object() {
            let retry = std::cell::Cell::new(true);
            let events = archive::events(resource, |after| {
                requests::read(client, account, &retry, |c, a| {
                    let request = c
                        .get(
                            a.origin
                                .join(&format!("api/companion/v1/tracking/{resource}/history"))?,
                        )
                        .bearer_auth(&a.access);
                    Ok(if let Some(after) = after {
                        request.query(&[("after", after)])
                    } else {
                        request
                    }
                    .send()?)
                })
            })?;
            if !events.contains(&body["event"]) {
                return Ok(false);
            }
        }
        // The network call may have outlived the original approval. A revoked
        // or replaced edit must stop delivery, not trigger another POST.
        let raw = body.to_string();
        let tx = database::writer(&self.db, "edit_receipt")?;
        let verified: bool = tx
            .query_row(
                "SELECT h.verified_revision IS NOT NULL FROM desktop_history_migration h
             JOIN desktop_write_state w USING(key)
             WHERE h.key=? AND h.body=? AND w.origin=? AND w.owner=?",
                params![key, raw, account.origin.as_str(), account.id],
                |row| row.get(0),
            )
            .optional()?
            .context("The saved edit changed. Review the pending edit again.")?;
        if !verified {
            tx.execute(
                "UPDATE desktop_history_migration SET verified_revision=? WHERE key=?",
                params![revision, key],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    fn verify_pending_history(
        &self,
        media: &str,
        target: &(String, u64, Value),
        revised: bool,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
    ) -> Result<()> {
        // Finish the read snapshot before HTTP. A concurrent local save while
        // a cursor remains open prevents SQLite promoting it to a WAL writer.
        let pending = {
            let mut statement = self.db.prepare(
                "SELECT h.key,h.body FROM desktop_history_migration h
                 JOIN desktop_write_state w USING(key) WHERE h.media=? AND w.origin=?
                 AND w.owner=? AND h.verified_revision IS NULL ORDER BY h.rowid",
            )?;
            let rows = statement
                .query_map(params![media, account.origin.as_str(), account.id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (key, body) in pending {
            let body: Value = serde_json::from_str(&body)?;
            if body["revised"] != true || revised {
                self.verify_history_receipt(&key, target, &body, client, account)?;
            }
        }
        Ok(())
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
            self.verify_pending_history(
                media,
                &target,
                capability["gameEnrollment"] == true,
                client,
                account,
            )?;
            let mut review = self.history_preview(media, &target, &capability)?;
            let proposal = json!({"id":target.0,"media":target.2["media"]["id"],"baseRevision":target.1,
                "patch":review["patch"],"event":review["event"],"revised":capability["gameEnrollment"]==true});
            let raw = proposal.to_string();
            let tx = database::writer(&self.db, "history_preview")?;
            tx.execute(
                "INSERT INTO desktop_history_preview VALUES(?,?,?) ON CONFLICT(media) DO UPDATE
                 SET review=excluded.review,body=excluded.body
                 WHERE review<>excluded.review OR body<>excluded.body",
                params![media, review["review"].as_str(), raw],
            )?;
            tx.commit()?;
            review.as_object_mut().unwrap().remove("patch");
            review.as_object_mut().unwrap().remove("event");
            review["revision"] = json!(target.1);
            let remote = &target.2;
            review["accountTitle"] = remote["media"]["title"].clone();
            review["current"] = json!({"rating":remote["rating"],"status":remote["status"],
                "playedVersion":remote["playedVersion"],"following":remote["following"]});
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
            let saved: Option<String> = self
                .db
                .query_row(
                    "SELECT body FROM desktop_history_migration WHERE key=? AND media=?",
                    params![key, media],
                    |r| r.get(0),
                )
                .optional()?;
            let body = if let Some(raw) = saved {
                serde_json::from_str(&raw)?
            } else {
                // Copy only checked fields from the exact preview the user saw.
                // Persist the approval before waiting for the Website to wake.
                let raw: String = self
                    .db
                    .query_row(
                        "SELECT body FROM desktop_history_preview WHERE media=? AND review=?",
                        params![media, review],
                        |r| r.get(0),
                    )
                    .context("Review the current history before copying it.")?;
                let mut body: Value = serde_json::from_str(&raw)?;
                if fields.contains("history") {
                    ensure!(
                        body["event"].is_object(),
                        "Review the current game history again"
                    );
                } else {
                    body["event"] = Value::Null;
                }
                let mut patch = serde_json::Map::new();
                for field in fields.iter().copied().filter(|f| *f != "history") {
                    let value = body["patch"]
                        .get(field)
                        .context("This local value cannot be copied. Review again.")?;
                    patch.insert(field.into(), value.clone());
                }
                body["patch"] = Value::Object(patch);
                body
            };
            self.queue_account_write(account, media, &key, &body)?;
            self.deliver_account_write(client, account, media, &key)
        })
    }
}

#[cfg(all(test, not(feature = "personal-local")))]
#[path = "history_migration_tests.rs"]
mod tests;
