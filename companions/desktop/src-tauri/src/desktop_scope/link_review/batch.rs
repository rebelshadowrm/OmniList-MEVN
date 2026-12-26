use super::*;

#[cfg(test)]
#[path = "publication_tests.rs"]
mod publication_tests;

impl Library {
    pub(super) fn link_attempt(&self, account: &catalog::Account, thread: &str) -> Result<Value> {
        if thread.is_empty() {
            return Ok(Value::Null);
        }
        Ok(self.db.query_row("SELECT state,message,retry_at,request_key,expected FROM desktop_link_attempt
            WHERE origin=? AND account=? AND identity=?",params![account.origin.as_str(),account.id,thread],
            |r|Ok(json!({"state":r.get::<_,String>(0)?,"message":r.get::<_,String>(1)?,"retryAt":r.get::<_,i64>(2)?,
                "key":r.get::<_,Option<String>>(3)?,"expected":r.get::<_,Option<String>>(4)?
                    .and_then(|s|serde_json::from_str::<Value>(&s).ok())}))).optional()?.unwrap_or_default())
    }

    pub(super) fn clear_attempt(&self, account: &catalog::Account, thread: &str) -> Result<()> {
        let tx = database::writer(&self.db, "link_journal")?;
        tx.execute(
            "DELETE FROM desktop_link_attempt WHERE origin=? AND account=? AND identity=?",
            params![account.origin.as_str(), account.id, thread],
        )?;
        tx.commit()
    }

    pub(super) fn journal(
        &self,
        account: &catalog::Account,
        thread: &str,
        state: &str,
        message: &str,
        retry_at: i64,
        write: Option<(&str, &Value)>,
    ) -> Result<()> {
        let tx = database::writer(&self.db, "link_journal")?;
        Self::journal_in(&tx, account, thread, state, message, retry_at, write)?;
        tx.commit()
    }

    fn journal_in(
        tx: &database::Write<'_>,
        account: &catalog::Account,
        thread: &str,
        state: &str,
        message: &str,
        retry_at: i64,
        write: Option<(&str, &Value)>,
    ) -> Result<()> {
        tx.execute("INSERT INTO desktop_link_attempt VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(origin,account,identity) DO UPDATE SET state=excluded.state,message=excluded.message,
            retry_at=excluded.retry_at,request_key=excluded.request_key,expected=excluded.expected",
            params![account.origin.as_str(),account.id,thread,state,message,retry_at,
                write.map(|(key,_)|key),write.map(|(_,body)|body.to_string())])?;
        Ok(())
    }

    pub(super) fn verify_after_upload(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        resource: &str,
        remote: &Value,
        page: &Value,
        expected: &Value,
    ) -> Result<bool> {
        let patch = &expected["patch"];
        if page["visibility"] != patch["visibility"]
            || page["trackingId"] != resource
            || page["mediaId"] != remote["media"]["id"]
            || !patch.as_object().is_some_and(|fields| {
                fields.iter().all(|(field, value)| match field.as_str() {
                    "visibility" => value == &remote["visibility"],
                    "rating" => value.as_f64() == remote["rating"].as_f64(),
                    "installedVersion" => value["value"] == remote["accountInstalledVersion"],
                    "lastPlayedVersion" => value["value"] == remote["playedVersion"],
                    _ => *value == remote[field],
                })
            })
        {
            return Ok(false);
        }
        let events = expected["history"]
            .as_array()
            .context("Missing reviewed history.")?;
        if events.is_empty() {
            return Ok(true);
        }
        let retry = Cell::new(true);
        let readback = archive::events(resource, |after| {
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
        Ok(events.iter().all(|event| readback.contains(event)))
    }

    // Resolve a missing ID once, after approval. The Website retains verified
    // evidence for import. Never create a tentative page on a failed lookup.
    pub(super) fn check_provider(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        thread: &str,
        matches_page: impl FnOnce(&Value, &Value) -> bool,
    ) -> Result<Option<(&'static str, String, i64)>> {
        let request = json!({"allowProviders":true,"items":[{"key":"desktop-link","provider":"F95","providerId":thread}]});
        let response = catalog::authenticated_response(client, account, |c, a| {
            Ok(c.post(a.origin.join("api/companion/catalog/resolve")?)
                .bearer_auth(&a.access)
                .json(&request)
                .send()?)
        })?;
        let now = requests::now();
        if !response.status().is_success() {
            let retry = requests::retry_after(&response, now).unwrap_or(
                if response.status().as_u16() == 429 {
                    60
                } else {
                    0
                },
            );
            return Ok(Some((
                "deferred",
                format!(
                    "Provider lookup returned HTTP {}. Retry later.",
                    response.status().as_u16()
                ),
                now.saturating_add(retry),
            )));
        }
        let body = catalog::body(response)?;
        let row = &body["items"][0];
        let lookup = &row["lookup"];
        let found = &lookup["candidates"][0];
        if row["key"] == "desktop-link"
            && row["state"] == "provider"
            && lookup["state"] == "candidates"
            && lookup["provider"] == "F95"
            && found["externalId"] == thread
            && lookup["candidates"]
                .as_array()
                .is_some_and(|v| v.len() == 1)
            && found["title"]
                .as_str()
                .is_some_and(|v| !v.trim().is_empty())
        {
            if matches_page(&found["title"], &found["developer"]) {
                return Ok(None);
            }
            return Ok(Some((
                "conflict",
                "The provider title or creator changed. Check the ID manually.".into(),
                0,
            )));
        }
        let retry = lookup["retryAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map_or_else(
                || {
                    if lookup["state"] == "rate-limited" {
                        now + 60
                    } else {
                        0
                    }
                },
                |time| time.timestamp() + i64::from(time.timestamp_subsec_nanos() > 0),
            );
        if row["key"] == "desktop-link" && row["state"] == "provider"
            && lookup["provider"] == "F95" && lookup["state"] == "no-match"
            && lookup["candidates"].as_array().is_some_and(Vec::is_empty)
        {
            return Ok(Some(("no-match", "F95 returned no game for this ID.".into(), 0)));
        }
        let message = match lookup["state"].as_str() {
            Some("blocked" | "not-configured" | "authentication-required") => {
                "Provider access unavailable. Retry once restored."
            }
            Some("rate-limited") => "Provider rate limit. Retry when allowed.",
            _ if row["state"] == "exact" => "The shared page changed. Refresh before linking.",
            _ => "Provider lookup deferred. Retry this game later.",
        };
        Ok(Some(("deferred", message.into(), retry)))
    }

    fn submit_links(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        selected: &[&Local],
        proofs: &BTreeMap<String, String>,
    ) -> Result<bool> {
        let verified = self.recheck_publication(
            selected.iter().map(|item| (*item, item.thread())), proofs, false
        )?;
        let items = selected.iter().copied()
            .filter(|item| verified.copies.contains_key(item.media())).collect::<Vec<_>>();
        if items.is_empty() {
            return Ok(false);
        }
        let payload = json!({"savedWorkRevision":1,"existing":"skip","rows":items.iter().map(|r|&r.body).collect::<Vec<_>>()});
        let key = history_migration::digest(&(
            "desktop-link",
            account.origin.as_str(),
            &account.id,
            &payload,
        ))?;
        // The batch is indivisible until the import receipt is durable.
        // Only the short journal step needs a SQLite writer. The updater
        // may interrupt provider checks or the later account readback.
        let _saving = crate::update_barrier::critical("saving game matches")?;
        let tx = database::writer(&self.db, "link_journal")?;
        if !verified.current(self)? {
            return Ok(false);
        }
        for item in &items {
            Self::journal_in(
                &tx, account, item.thread().unwrap(), "pending",
                "Waiting for account readback.", 0, Some((&key, &item.body)),
            )?;
        }
        tx.commit()?;
        let response = catalog::authenticated_response(client, account, |c, a| {
            Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                .bearer_auth(&a.access)
                .header("Idempotency-Key", &key)
                .json(&payload)
                .send()?)
        })?;
        if !response.status().is_success() {
            let now = requests::now();
            let retry = now.saturating_add(requests::retry_after(&response, now).unwrap_or(0));
            let code = response.status().as_u16();
            for item in items {
                self.journal(
                    account,
                    item.thread().unwrap(),
                    "deferred",
                    &format!("Website returned HTTP {code}. Refresh and review before retrying."),
                    retry,
                    (code >= 500).then_some((&key, &item.body)),
                )?;
            }
            return Ok(true);
        }
        let result = catalog::body(response)?;
        let results = result["results"]
            .as_array()
            .context("Invalid account receipt.")?;
        ensure!(
            results.len() == items.len(),
            "Incomplete account receipt. Refresh before retrying."
        );
        let mut seen = BTreeSet::new();
        let mut pending = Vec::new();
        for row in results {
            let index = row["row"].as_u64().context("Missing receipt position.")? as usize;
            let item = items.get(index).context("Unexpected receipt position.")?;
            let thread = item.thread().unwrap();
            let saved = &row["outcome"]["saved"];
            ensure!(
                seen.insert(index)
                    && matches!(row["state"].as_str(), Some("saved" | "skipped"))
                    && row["outcome"]["state"] == "linked"
                    && matches!(saved["workState"].as_str(), Some("identified" | "details-under-review"))
                    && saved["trackingRevision"].as_u64().is_some_and(|v| v > 0)
                    && (row["state"] == "skipped" || saved["tracking"]["visibility"] == "public")
                    && (item.row["entity"].is_null() || saved["mediaId"] == item.row["entity"])
                    && saved["providerRefs"]
                        .as_array()
                        .is_some_and(|refs| refs.iter().any(|source| source["provider"] == "F95"
                            && source["domain"] == "GAME"
                            && source["externalId"] == thread
                            && (source["verification"].is_null()
                                || source["verification"] == "verified"))),
                "The Website did not verify the selected game. Refresh before retrying."
            );
            let id = catalog::entity_id(saved["trackingId"].as_str().unwrap_or_default())?;
            if row["state"] == "skipped" {
                self.clear_attempt(account, thread)?; // the account won the race
            } else {
                // A pre-existing or skipped account match never grants
                // enrollment. Keep the original membership through restart.
                let (members, proof) = &verified.copies[item.media()];
                pending.push(installed::receipts::PendingPage {
                    members: members.clone(), proof: proof.clone(), tracking: id.to_owned(),
                    page: catalog::entity_id(saved["mediaId"].as_str().unwrap_or_default())?.to_owned(),
                    revision: saved["trackingRevision"].as_u64().unwrap(),
                    source: Some(("F95".into(), thread.to_owned())),
                    replaces: None,
                });
            }
        }
        self.record_pages(account, &key, &pending)?;
        Ok(true)
    }

    pub(in crate::desktop_scope) fn apply_links(&mut self, picks: &[LinkPick]) -> Result<Value> {
        let selected: BTreeSet<_> = picks.iter().map(|p| p.media.clone()).collect();
        ensure!(
            !picks.is_empty() && picks.len() <= 25 && picks.len() == selected.len(),
            "Select up to 25 distinct games per batch."
        );
        catalog::with_account(&self.home.clone(), |client, account| {
            device_link::confirm_active(client, account)?;
            let capabilities = catalog::saved_work(client, account)?;
            ensure!(
                capabilities["gameEnrollment"] == true,
                "The Website cannot verify game links right now."
            );
            self.recover_page_receipts(account)?;
            let reserved = self.reserved_page_members(account)?;
            let mut local = self.local_links(Some(&selected))?;
            let proofs = self.submission_proofs(&local)?;
            self.attach_account(client, account, &mut local, AccountCheck::Preview)?;
            let mut approved = Vec::new();
            let mut delay = 0;
            for item in &local {
                crate::update_barrier::checkpoint()?;
                if item.row["members"].as_array().is_none_or(|members|
                    members.iter().any(|m| m.as_str().is_none_or(|key| reserved.contains(key)))) {
                    continue;
                }
                if !picks.iter().any(|pick| {
                    pick.media == item.media()
                        && item.row["approval"] == pick.approval
                        && item.row["ready"] == true
                }) {
                    continue;
                }
                if item.row["pageState"] == "missing" {
                    if delay > requests::now() {
                        self.journal(
                            account,
                            item.thread().unwrap(),
                            "deferred",
                            "Waiting for the provider rate limit.",
                            delay,
                            None,
                        )?;
                        continue;
                    }
                    if let Some((state, reason, retry)) = self.check_provider(
                        client,
                        account,
                        item.thread().context("Missing F95 ID.")?,
                        |title, creator| item.matches_page(title, creator),
                    )? {
                        delay = delay.max(retry);
                        self.journal(account, item.thread().unwrap(), state, &reason, retry, None)?;
                        continue;
                    }
                }
                approved.push(item);
            }
            let submitted = !approved.is_empty() && self.submit_links(client, account, &approved, &proofs)?;
            if submitted {
                crate::update_barrier::checkpoint()?;
                self.fetch_companion(client, account, false)?;
                self.fetch_revised_game_tracking(client, account)?;
            }
            // Recompute every result from the owner and the current provider page,
            // including skipped rows and lookups deferred without an import.
            let mut result = self.local_links(Some(&selected))?;
            self.attach_account(client, account, &mut result, AccountCheck::Readback)?;
            if submitted && !result.iter().any(|item| item.row["verified"] == true) {
                // Every result was skipped, delayed or needs more review.
                self.bind_verified_games(account, &mut result)?;
            }
            for item in &mut result {
                if item.row["linked"] != true && item.row["deferred"] != true {
                    item.hold("Selection changed. Refresh and preview this game again.");
                    item.row["ready"] = json!(false);
                }
            }
            let mut view = rows_view(result, true);
            view["retryAt"] = json!(delay);
            Ok(view)
        })
    }
}
