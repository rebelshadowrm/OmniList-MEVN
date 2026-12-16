use super::*;

const PATH: &str = "api/companion/v1/game-refresh-batches";
const SPACING: i64 = 3;

impl Library {
    fn refresh_time(&self, date: &Value) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row("SELECT unixepoch(?)", [date.as_str()], |r| r.get(0))?)
    }

    fn refresh_view(&self) -> Result<Value> {
        let jobs = self.objects(
            "SELECT json_object('state',state,'gameIds',json(game_ids),
            'receipt',json(receipt),'nextAt',next_at) FROM desktop_game_refresh WHERE ?1='' ORDER BY rowid",
            "",
        )?;
        let pending = jobs.iter().any(|job| {
            matches!(
                job["state"].as_str(),
                Some("queued" | "pending" | "readback")
            )
        });
        let mut query = self.db.prepare(
            "SELECT d.entity,m.title FROM desktop_account_media d JOIN media m ON m.id=d.media",
        )?;
        let titles = query
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        Ok(json!({"jobs":jobs,"pending":pending,"titles":titles}))
    }

    fn add_refresh_jobs(&self, ids: &[String], next_at: i64) -> Result<()> {
        for chunk in ids.chunks(20) {
            self.db.execute(
                "INSERT INTO desktop_game_refresh VALUES(?,?,NULL,'queued',?)",
                params![id(), serde_json::to_string(chunk)?, next_at],
            )?;
        }
        Ok(())
    }

    fn retryable_games(&self, now: i64) -> Result<Vec<String>> {
        let mut ids = BTreeSet::new();
        for job in self.refresh_view()?["jobs"].as_array().unwrap_or(&vec![]) {
            if job["state"] == "expired" {
                ids.extend(
                    job["gameIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
            }
            if job["state"] != "complete" {
                continue;
            }
            for row in job["receipt"]["rows"].as_array().into_iter().flatten() {
                for source in row["sources"].as_array().into_iter().flatten() {
                    if source["terminal"] == true
                        && matches!(
                            source["state"].as_str(),
                            Some("provider-failed" | "result-unavailable")
                        )
                        && self
                            .refresh_time(&source["retryAt"])?
                            .is_none_or(|until| until <= now)
                    {
                        ids.insert(
                            catalog::entity_id(row["gameId"].as_str().unwrap_or_default())?
                                .to_owned(),
                        );
                    }
                }
            }
        }
        Ok(ids.into_iter().collect())
    }

    pub(super) fn desktop_game_refresh(&mut self, mode: &str) -> Result<Value> {
        ensure!(
            matches!(mode, "view" | "start" | "advance" | "retry"),
            "Invalid release check action"
        );
        if mode == "view" {
            return self.refresh_view();
        }
        catalog::with_account(&self.home.clone(), |client, account| {
            let now = self
                .db
                .query_row("SELECT unixepoch()", [], |r| r.get::<_, i64>(0))?;
            if matches!(mode, "start" | "retry") {
                ensure!(
                    self.refresh_view()?["pending"] != true,
                    "Resume the existing release check first"
                );
                ensure!(
                    catalog::saved_work(client, account)?["gameRefresh"]["revision"] == 1,
                    "This OmniList server has not enabled game release checks"
                );
                let games = if mode == "retry" {
                    self.retryable_games(now)?
                } else {
                    self.strings(
                        "SELECT DISTINCT entity FROM desktop_account_media ORDER BY entity",
                        [],
                    )?
                };
                ensure!(
                    !games.is_empty(),
                    "No tracked games eligible for this release check"
                );
                for game in &games {
                    catalog::entity_id(game)?;
                }
                let tx = self.db.unchecked_transaction()?;
                tx.execute("DELETE FROM desktop_game_refresh", [])?;
                self.add_refresh_jobs(&games, now)?;
                tx.commit()?;
            }
            self.advance_refresh(client, account, now)?;
            self.refresh_view()
        })
    }

    fn advance_refresh(
        &mut self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        now: i64,
    ) -> Result<()> {
        let job: Option<(String, String, Option<String>, String)> = self.db.query_row(
            "SELECT key,game_ids,receipt,state FROM desktop_game_refresh WHERE next_at<=? AND state IN ('queued','pending','readback') ORDER BY next_at,rowid LIMIT 1",
            [now], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
        ).optional()?;
        let Some((key, game_ids, saved, state)) = job else {
            return Ok(());
        };
        let ids: Vec<String> = serde_json::from_str(&game_ids)?;
        let previous: Value = saved
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();
        let mut receipt = previous.clone();
        if state != "readback" {
            let response = catalog::authenticated_response(client, account, |c, a| {
                let url = a.origin.join(PATH)?;
                Ok(if let Some(batch) = previous["batchId"].as_str() {
                    let batch = catalog::entity_id(batch)?;
                    c.get(a.origin.join(&format!("{PATH}/{batch}"))?)
                        .bearer_auth(&a.access)
                        .send()?
                } else {
                    c.post(url)
                        .bearer_auth(&a.access)
                        .header("Idempotency-Key", &key)
                        .json(&json!({"gameIds":ids}))
                        .send()?
                })
            })?;
            let status = response.status().as_u16();
            if status == 429 {
                let delay = response
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<i64>().ok())
                    .unwrap_or(SPACING)
                    .max(SPACING);
                self.db.execute("UPDATE desktop_game_refresh SET next_at=max(next_at,?) WHERE state='queued' OR key=?",
                    params![now.saturating_add(delay),key])?;
                return Ok(());
            }
            if status == 404 && state == "pending" {
                self.db.execute(
                    "UPDATE desktop_game_refresh SET state='expired' WHERE key=?",
                    [&key],
                )?;
                return Ok(());
            }
            if status == 422 && state == "queued" && ids.len() > 1 {
                let error = catalog::response_json(response)?;
                ensure!(
                    error["code"] == "refresh_source_limit",
                    "OmniList rejected the release check"
                );
                let mid = ids.len() / 2;
                let tx = self.db.unchecked_transaction()?;
                tx.execute("DELETE FROM desktop_game_refresh WHERE key=?", [&key])?;
                self.add_refresh_jobs(&ids[..mid], now + SPACING)?;
                self.add_refresh_jobs(&ids[mid..], now + SPACING)?;
                tx.commit()?;
                return Ok(());
            }
            receipt = catalog::body(response)?;
            let batch = catalog::entity_id(receipt["batchId"].as_str().unwrap_or_default())?;
            ensure!(
                previous["batchId"].is_null() || previous["batchId"] == batch,
                "Release check receipt changed identity"
            );
            let rows = receipt["rows"]
                .as_array()
                .context("Release check receipt has no rows")?;
            ensure!(
                rows.len() == ids.len()
                    && rows
                        .iter()
                        .zip(&ids)
                        .all(|(row, id)| row["gameId"] == id.as_str()),
                "Release check does not match the submitted IDs"
            );
            let complete = receipt["state"] == "complete";
            ensure!(
                complete || receipt["state"] == "pending",
                "Unknown release check state"
            );
            let mut check_at = None;
            for source in rows
                .iter()
                .flat_map(|row| row["sources"].as_array().into_iter().flatten())
                .filter(|source| source["terminal"] != true)
            {
                let next = self
                    .refresh_time(&source["retryAt"])?
                    .unwrap_or(now + SPACING);
                check_at = Some(check_at.map_or(next, |prior: i64| prior.min(next)));
            }
            let tx = self.db.unchecked_transaction()?;
            tx.execute(
                "UPDATE desktop_game_refresh SET receipt=?,state=?,next_at=? WHERE key=?",
                params![
                    receipt.to_string(),
                    if complete { "readback" } else { "pending" },
                    check_at.unwrap_or(now).max(now + SPACING),
                    key
                ],
            )?;
            if state == "queued" {
                tx.execute(
                    "UPDATE desktop_game_refresh SET next_at=max(next_at,?) WHERE state='queued'",
                    [now + SPACING],
                )?;
            }
            tx.commit()?;
            if !complete {
                return Ok(());
            }
        }
        for row in receipt["rows"]
            .as_array()
            .context("Invalid saved release receipt")?
        {
            let mut refreshed = row["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|s| s["state"] == "refreshed")
                .peekable();
            if refreshed.peek().is_none() {
                continue;
            }
            let entity = catalog::entity_id(row["gameId"].as_str().unwrap_or_default())?;
            let Some(media) = self
                .db
                .query_row(
                    "SELECT media FROM desktop_account_media WHERE entity=?",
                    [entity],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            else {
                continue;
            };
            let metadata = catalog::game_detail(&account.origin, entity, false)?;
            for source in refreshed {
                let expected = self
                    .refresh_time(&source["lastGood"]["lastSuccessAt"])?
                    .context("Missing publisher refresh time")?;
                let found = metadata["sources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|s| s["id"] == source["sourceRecordId"])
                    .context("Publisher snapshot is not available yet")?;
                ensure!(
                    self.refresh_time(&found["lastSuccessAt"])?
                        .is_some_and(|when| when >= expected),
                    "Publisher snapshot is not available yet"
                );
            }
            self.cache_catalog_response(&account.origin, &media, entity, &metadata, true)?;
        }
        self.db.execute(
            "UPDATE desktop_game_refresh SET state='complete' WHERE key=?",
            [&key],
        )?;
        Ok(())
    }
}
