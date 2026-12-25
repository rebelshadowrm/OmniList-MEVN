use super::*;

const PATH: &str = "api/companion/v1/game-refresh-batches";
const SPACING: i64 = 3;
const DAY: i64 = 86_400;
const MAX_FAILURES: i64 = 3;

impl Library {
    fn refresh_time(&self, date: &Value) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row("SELECT unixepoch(?)", [date.as_str()], |r| r.get(0))?)
    }

    fn refresh_view(&self) -> Result<Value> {
        let jobs = self.objects(
            "SELECT json_object('state',state,'gameIds',json(game_ids),
            'receipt',json(receipt),'nextAt',next_at,'failures',coalesce(p.failures,0),
            'automatic',coalesce(p.automatic,0)) FROM desktop_game_refresh j
            LEFT JOIN desktop_refresh_policy p USING(key) WHERE ?1='' ORDER BY j.rowid",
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
        let schedule = self
            .db
            .query_row(
                "SELECT enabled,next_at FROM desktop_refresh_schedule WHERE slot=1",
                [],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?
            .unwrap_or_default();
        let waiting = jobs
            .iter()
            .filter(|job| {
                matches!(
                    job["state"].as_str(),
                    Some("queued" | "pending" | "readback")
                )
            })
            .collect::<Vec<_>>();
        let paused = !waiting.is_empty()
            && waiting
                .iter()
                .all(|job| job["failures"].as_i64().unwrap_or_default() >= MAX_FAILURES);
        let next = waiting
            .iter()
            .filter_map(|job| job["nextAt"].as_i64())
            .min();
        Ok(
            json!({"jobs":jobs,"pending":pending,"titles":titles,"paused":paused,"nextAttempt":next,
                  "automatic":schedule.0, "nextCheck":schedule.1}),
        )
    }

    fn add_refresh_jobs(&self, ids: &[String], next_at: i64, automatic: bool) -> Result<()> {
        for chunk in ids.chunks(20) {
            let key = id();
            self.db.execute(
                "INSERT INTO desktop_game_refresh VALUES(?,?,NULL,'queued',?)",
                params![key, serde_json::to_string(chunk)?, next_at],
            )?;
            self.db.execute(
                "INSERT INTO desktop_refresh_policy(key,automatic) VALUES(?,?)",
                params![key, automatic],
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
            matches!(
                mode,
                "view"
                    | "start"
                    | "advance"
                    | "resume"
                    | "retry"
                    | "enable"
                    | "disable"
                    | "scheduled"
            ),
            "Invalid release check action"
        );
        if matches!(mode, "enable" | "disable") {
            let tx = crate::database::writer(&self.db,"release_check")?;
            self.db.execute(
                "INSERT INTO desktop_refresh_schedule(slot,enabled) VALUES(1,?)
                 ON CONFLICT(slot) DO UPDATE SET enabled=excluded.enabled",
                [mode == "enable"],
            )?;
            if mode == "disable" {
                tx.execute("UPDATE desktop_game_refresh SET state='skipped' WHERE state IN ('queued','pending','readback')
                    AND key IN (SELECT key FROM desktop_refresh_policy WHERE automatic=1)",[])?;
            }
            tx.commit()?;
            return self.refresh_view();
        }
        if mode == "view" {
            return self.refresh_view();
        }
        catalog::with_account(&self.home.clone(), |client, account| {
            self.run_refresh(mode, client, account, requests::now())
        })
    }

    fn followed_games(&self, account: &catalog::Account, now: i64) -> Result<BTreeSet<String>> {
        let mut view = self.library()?;
        self.desktop_overlay_for(&mut view, account.origin.as_str(), &account.id)?;
        let deferred: BTreeSet<_> = self
            .strings(
                "SELECT entity FROM desktop_refresh_delays WHERE next_at>?",
                [now],
            )?
            .into_iter()
            .collect();
        let mut games = BTreeSet::new();
        for game in view["media"].as_array().into_iter().flatten() {
            // A local folder, watched tab, provider claim or default planning
            // state never opts a title into automatic publisher checks.
            if game["accountFollowing"] != true
                || game["pendingEdits"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|edit| edit["patch"]["following"] == false)
            {
                continue;
            }
            let Some(entity) = game["accountEntity"].as_str() else {
                continue;
            };
            let acknowledged = game["releaseReminder"]["resumeAt"].is_null()
                && game["releaseReminder"]["version"].is_string()
                && game["releaseReminder"]["version"] == game["updateEvidence"]["publishedVersion"];
            if !deferred.contains(entity) && (game["releaseState"] != "newer" || acknowledged) {
                games.insert(catalog::entity_id(entity)?.to_owned());
            }
        }
        Ok(games)
    }

    fn current_follows(
        &mut self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        now: i64,
    ) -> Result<BTreeSet<String>> {
        let capabilities = catalog::saved_work(client, account)?;
        ensure!(
            capabilities["gameRefresh"]["revision"] == 1,
            "This OmniList server has not enabled game release checks"
        );
        self.fetch_companion(client, account, false)?;
        if capabilities["gameEnrollment"] == true {
            self.fetch_revised_game_tracking(client, account)?;
        }
        self.link_desktop_account(account)?;
        self.followed_games(account, now)
    }

    pub(super) fn run_refresh(
        &mut self,
        mode: &str,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        now: i64,
    ) -> Result<Value> {
        let scheduled = mode == "scheduled";
        if scheduled {
            let view = self.refresh_view()?;
            if view["automatic"] != true
                || view["pending"] == true
                || view["nextCheck"].as_i64().unwrap_or_default() > now
            {
                return Ok(view);
            }
            // With no eligible titles this is a local check only.
            if self.followed_games(account, now)?.is_empty() {
                self.db.execute(
                    "UPDATE desktop_refresh_schedule SET next_at=? WHERE slot=1",
                    [now + DAY],
                )?;
                return self.refresh_view();
            }
            self.db.execute(
                "UPDATE desktop_refresh_schedule SET next_at=? WHERE slot=1",
                [now + 3600],
            )?;
        }
        if matches!(mode, "start" | "retry" | "scheduled") {
            ensure!(
                self.refresh_view()?["pending"] != true,
                "Resume the existing release check first"
            );
            let games = if scheduled {
                let followed = match self.current_follows(client, account, now) {
                    Ok(followed) => followed,
                    Err(error) => {
                        if let Some(wait) = error.downcast_ref::<requests::RetryLater>() {
                            self.db.execute("UPDATE desktop_refresh_schedule SET next_at=max(next_at,?) WHERE slot=1",[now.saturating_add(wait.0)])?;
                        }
                        return Err(error);
                    }
                };
                if followed.is_empty() {
                    self.db.execute(
                        "UPDATE desktop_refresh_schedule SET next_at=? WHERE slot=1",
                        [now + DAY],
                    )?;
                    return self.refresh_view();
                }
                followed.into_iter().collect()
            } else {
                ensure!(
                    catalog::saved_work(client, account)?["gameRefresh"]["revision"] == 1,
                    "This OmniList server has not enabled game release checks"
                );
                let eligible=self.strings("SELECT DISTINCT entity FROM desktop_account_media
                  WHERE entity NOT IN (SELECT entity FROM desktop_refresh_delays WHERE next_at>?) ORDER BY entity",[now])?;
                if mode == "retry" {
                    let retries = self.retryable_games(now)?;
                    eligible
                        .into_iter()
                        .filter(|game| retries.contains(game))
                        .collect()
                } else {
                    eligible
                }
            };
            ensure!(
                !games.is_empty(),
                "No tracked games eligible for this release check"
            );
            for game in &games {
                catalog::entity_id(game)?;
            }
            let tx = crate::database::writer(&self.db,"release_check")?;
            tx.execute("DELETE FROM desktop_game_refresh", [])?;
            self.add_refresh_jobs(&games, now, scheduled)?;
            if mode != "retry" {
                tx.execute(
                    "UPDATE desktop_refresh_schedule SET next_at=? WHERE slot=1",
                    [now + DAY],
                )?;
            }
            tx.commit()?;
        }
        if mode == "resume" {
            self.db.execute(
                "UPDATE desktop_refresh_policy SET failures=0 WHERE failures>=? AND key IN
               (SELECT key FROM desktop_game_refresh WHERE next_at<=?)",
                params![MAX_FAILURES, now],
            )?;
        }
        let job:Option<(String,bool,i64)>=self.db.query_row(
            "SELECT j.key,coalesce(p.automatic,0),coalesce(p.failures,0) FROM desktop_game_refresh j
             LEFT JOIN desktop_refresh_policy p USING(key)
             WHERE j.next_at<=? AND j.state IN ('queued','pending','readback') AND coalesce(p.failures,0)<?
             ORDER BY j.next_at,j.rowid LIMIT 1",params![now,MAX_FAILURES],
             |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((key, automatic, failures)) = job {
            if let Err(error) =
                self.advance_refresh(client, account, now, &key, automatic, scheduled)
            {
                let delay = error
                    .downcast_ref::<requests::RetryLater>()
                    .map(|d| d.0)
                    .unwrap_or(0);
                let jitter = i64::from(uuid::Uuid::new_v4().as_bytes()[0] % 5);
                let delay = delay.max((15_i64 << failures.clamp(0, 6)) + jitter);
                let tx = crate::database::writer(&self.db,"release_check")?;
                tx.execute(
                    "INSERT INTO desktop_refresh_policy VALUES(?,?,1)
                  ON CONFLICT(key) DO UPDATE SET failures=failures+1",
                    params![key, automatic],
                )?;
                tx.execute("UPDATE desktop_game_refresh SET next_at=max(next_at,?) WHERE state='queued' OR key=?",
                   params![now.saturating_add(delay),key])?;
                tx.commit()?;
                return Err(error);
            }
        }
        self.refresh_view()
    }

    fn advance_refresh(
        &mut self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        now: i64,
        key: &str,
        automatic: bool,
        just_confirmed: bool,
    ) -> Result<()> {
        let (game_ids, saved, state): (String, Option<String>, String) = self.db.query_row(
            "SELECT game_ids,receipt,state FROM desktop_game_refresh WHERE key=?",
            [key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let ids: Vec<String> = serde_json::from_str(&game_ids)?;
        if automatic && !just_confirmed {
            let followed = self.current_follows(client, account, now)?;
            if ids.iter().any(|id| !followed.contains(id)) {
                // Never reuse a key for a changed list. Existing remote batches
                // can complete independently after local checks stop.
                let tx = crate::database::writer(&self.db,"release_check")?;
                tx.execute(
                    "UPDATE desktop_game_refresh SET state='skipped' WHERE key=?",
                    [key],
                )?;
                if state == "queued" {
                    let kept: Vec<_> = ids.into_iter().filter(|id| followed.contains(id)).collect();
                    self.add_refresh_jobs(&kept, now + SPACING, true)?;
                }
                tx.commit()?;
                return Ok(());
            }
        }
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
                        .header("Idempotency-Key", key)
                        .json(&json!({"gameIds":ids}))
                        .send()?
                })
            })?;
            let status = response.status().as_u16();
            if status == 429 || response.status().is_server_error() {
                let delay = requests::retry_after(&response, now)
                    .unwrap_or(SPACING)
                    .max(SPACING);
                return Err(requests::RetryLater(delay).into());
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
                let tx = crate::database::writer(&self.db,"release_check")?;
                tx.execute("DELETE FROM desktop_game_refresh WHERE key=?", [&key])?;
                self.add_refresh_jobs(&ids[..mid], now + SPACING, automatic)?;
                self.add_refresh_jobs(&ids[mid..], now + SPACING, automatic)?;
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
            let tx = crate::database::writer(&self.db,"release_check")?;
            tx.execute(
                "UPDATE desktop_refresh_policy SET failures=0 WHERE key=?",
                [key],
            )?;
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
            let entity = catalog::entity_id(row["gameId"].as_str().unwrap_or_default())?;
            let mut retry_at = 0;
            for source in row["sources"].as_array().into_iter().flatten() {
                if matches!(
                    source["state"].as_str(),
                    Some("provider-failed" | "result-unavailable")
                ) {
                    retry_at =
                        retry_at.max(self.refresh_time(&source["retryAt"])?.unwrap_or(now + 900));
                }
            }
            self.db.execute(
                "INSERT OR REPLACE INTO desktop_refresh_delays VALUES(?,?)",
                params![entity, retry_at],
            )?;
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
            if refreshed.peek().is_some() {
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
            // A failed check retains the last known version for display only.
            for source in row["sources"].as_array().into_iter().flatten().filter(|s| {
                matches!(
                    s["state"].as_str(),
                    Some("provider-failed" | "result-unavailable" | "missing-source")
                )
            }) {
                self.db.execute("UPDATE published_release SET stale=1 WHERE media=?1 AND provider=?2
                    AND source_id=coalesce((SELECT json_extract(s.value,'$.externalId') FROM catalog_cache c,
                    json_each(c.metadata,'$.sources') s WHERE c.media=?1 AND json_extract(s.value,'$.id')=?3),source_id)",
                    params![media,source["provider"].as_str(),source["sourceRecordId"].as_str()])?;
            }
        }
        self.db.execute(
            "UPDATE desktop_game_refresh SET state='complete' WHERE key=?",
            [&key],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_checks_are_opt_in_and_profile_scoped() -> Result<()> {
        let a = tempfile::tempdir()?;
        let b = tempfile::tempdir()?;
        let mut first = Library::open_with_external(a.path(), None)?;
        assert_eq!(first.desktop_game_refresh("view")?["automatic"], false);
        assert_eq!(first.desktop_game_refresh("enable")?["automatic"], true);
        drop(first);
        let mut reopened = Library::open_with_external(a.path(), None)?;
        let mut other = Library::open_with_external(b.path(), None)?;
        assert_eq!(reopened.desktop_game_refresh("view")?["automatic"], true);
        assert_eq!(other.desktop_game_refresh("view")?["automatic"], false);
        assert_eq!(
            reopened.desktop_game_refresh("disable")?["automatic"],
            false
        );
        assert_eq!(reopened.refresh_view()?["pending"], false);
        Ok(())
    }
}
