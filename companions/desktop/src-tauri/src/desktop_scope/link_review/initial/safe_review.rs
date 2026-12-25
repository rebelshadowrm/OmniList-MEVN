//! A signed review is a finite set of exact discovery snapshots. Entries in
//! this journal only reserve work and record undo data. The library continues
//! to read f95_confirmation and desktop_link_candidate as usual.
use super::*;
#[cfg(test)]
mod tests;
mod undo;

pub(super) use undo::previous;

fn changed() -> anyhow::Error {
    anyhow::anyhow!(
        "The library or sign-in changed. Open the review again to check current matches."
    )
}

fn millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

impl Library {
    pub(in crate::desktop_scope) fn safe_matches(
        &self,
        mode: &str,
        approval: Option<&str>,
        receipt: Option<&str>,
    ) -> Result<Value> {
        let (origin, owner) =
            catalog::review_scope(&self.home).context("Sign in to check game matches.")?;
        ensure!(self.scoped, "Use the signed-in Desktop library.");
        catalog::with_account(&self.home, |client, account| {
            ensure!(
                account.device.is_some()
                    && account.origin.as_str() == origin
                    && account.id == owner,
                "Sign in to the same OmniList account to continue this review."
            );
            device_link::confirm_active(client, account)?;
            if mode != "undo" {
                ensure!(
                    catalog::saved_work(client, account)?["gameEnrollment"] == true,
                    "Game linking is unavailable on this Website."
                );
            }
            Ok(())
        })?;
        // SCOPE still fences the generation. Release the account mutex while
        // previewing files, reserving groups and guarding an undo.
        self.run_review(
            &origin,
            &owner,
            mode,
            approval,
            receipt,
            |id, snapshot, job| {
                catalog::with_account(&self.home, |client, account| {
                    ensure!(
                        account.device.is_some()
                            && account.origin.as_str() == origin
                            && account.id == owner,
                        "Sign in to the same OmniList account to continue this review."
                    );
                    self.corroborate_discoveries(client, account, Some((id, snapshot)), Some(job))
                })
            },
        )
    }

    // The automatic checker never consumes a match reserved by an explicit
    // review. Check again under the write lock for already-running lookups.
    pub(super) fn reserved_ids(
        &self,
        origin: &str,
        owner: &str,
        except: Option<&str>,
    ) -> Result<Vec<String>> {
        self.strings(
            "SELECT thread FROM desktop_safe_match WHERE origin=? AND owner=?
            AND state='pending' AND receipt IS NOT ?",
            params![origin, owner, except],
        )
    }

    pub(super) fn reservation_permits(
        &self,
        origin: &str,
        owner: &str,
        id: &str,
        receipt: Option<&str>,
    ) -> Result<bool> {
        let active:Option<String> = self.db.query_row(
            "SELECT receipt FROM desktop_safe_match WHERE origin=? AND owner=? AND thread=? AND state='pending'",
            params![origin,owner,id],|row|row.get(0)).optional()?;
        Ok(active.as_deref() == receipt)
    }

    fn current_job(&self, origin: &str, owner: &str, state: &str) -> Result<Option<String>> {
        Ok(self.db.query_row(
            "SELECT receipt FROM desktop_safe_match WHERE origin=? AND owner=? AND state=? ORDER BY rowid DESC LIMIT 1",
            params![origin,owner,state],|r| r.get(0)).optional()?)
    }

    fn start_job(&self, origin: &str, owner: &str, approval: &str) -> Result<String> {
        let stamp = self.discovery_stamp()?;
        let plan = self.pending_discovery_preview(origin, owner)?;
        let candidates = plan["candidates"].as_array().ok_or_else(changed)?;
        if candidates.is_empty() || plan["digest"] != approval {
            return Err(changed());
        }
        let receipt = uuid::Uuid::new_v4().to_string();
        let tx = crate::database::writer(&self.db, "match_review")?;
        if stamp != self.discovery_stamp()? || self.current_job(origin, owner, "pending")?.is_some()
        {
            return Err(changed());
        }
        for group in candidates {
            tx.execute("INSERT INTO desktop_safe_match(receipt,origin,owner,thread,snapshot,proposal,state)
                VALUES(?,?,?,?,?,?,'pending')",
                params![receipt,origin,owner,group["thread"].as_str(),group["snapshot"].as_str(),group.to_string()])?;
        }
        tx.commit()?;
        Ok(receipt)
    }

    fn job_summary(&self, origin: &str, owner: &str, receipt: &str) -> Result<Value> {
        let mut query = self.db.prepare(
            "SELECT proposal,state,reason,retry_at FROM desktop_safe_match
            WHERE origin=? AND owner=? AND receipt=? ORDER BY rowid",
        )?;
        let mut rows = query.query(params![origin, owner, receipt])?;
        let (mut copies, mut confirmed, mut pending, mut held, mut linked) = (0, 0, 0, 0, 0);
        let mut retry_at = i64::MAX;
        let mut candidates = Vec::new();
        while let Some(row) = rows.next()? {
            let mut item: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            let state: String = row.get(1)?;
            let count = item["installations"].as_array().ok_or_else(changed)?.len();
            copies += count;
            match state.as_str() {
                "linked" => {
                    confirmed += count;
                    linked += 1;
                }
                "pending" => {
                    pending += 1;
                    retry_at = retry_at.min(row.get(3)?);
                }
                "held" => held += 1,
                _ => {}
            }
            item["state"] = json!(state);
            item["reason"] = json!(row.get::<_, Option<String>>(2)?);
            candidates.push(item);
        }
        if candidates.is_empty() {
            return Err(changed());
        }
        let wait = if pending > 0 && retry_at > millis() {
            retry_at as f64 / 1000.0
        } else {
            0.0
        };
        Ok(
            json!({"receipt":receipt,"candidates":candidates,"count":candidates.len(),"copies":copies,
            "pending":pending,"held":held,"linked":linked,"confirmed":confirmed,"retryAt":wait,
            "undoReceipt":(pending>0||linked>0).then_some(receipt),"undoCount":confirmed}),
        )
    }

    fn review_state(&self, origin: &str, owner: &str) -> Result<Value> {
        if let Some(receipt) = self.current_job(origin, owner, "pending")? {
            return self.job_summary(origin, owner, &receipt);
        }
        let mut plan = self.pending_discovery_preview(origin, owner)?;
        if let Some(receipt) = self.current_job(origin, owner, "linked")? {
            let job = self.job_summary(origin, owner, &receipt)?;
            plan["undoReceipt"] = json!(receipt);
            plan["undoCount"] = job["confirmed"].clone();
        }
        Ok(plan)
    }

    // One provider ID per call. No process, writer, account lock or HTTP
    // connection has to survive the next cooldown or an interrupted review.
    fn run_review(
        &self,
        origin: &str,
        owner: &str,
        mode: &str,
        approval: Option<&str>,
        receipt: Option<&str>,
        verify: impl FnOnce(&str, &str, &str) -> Result<VerificationBatch>,
    ) -> Result<Value> {
        let job = match (mode, approval, receipt) {
            ("preview", None, None) => return self.review_state(origin, owner),
            ("apply", Some(digest), None) => self.start_job(origin, owner, digest)?,
            ("resume", None, Some(job)) => job.to_owned(),
            ("undo", None, Some(job)) => return self.undo_matches(origin, owner, job),
            _ => anyhow::bail!(
                "Preview game matches before applying. Use the saved review ID for resume or undo."
            ),
        };
        let due=self.db.query_row(
            "SELECT thread,snapshot FROM desktop_safe_match WHERE receipt=? AND origin=? AND owner=?
             AND state='pending' AND retry_at<=? ORDER BY rowid LIMIT 1",params![job,origin,owner,millis()],
             |row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()?;
        if let Some((id, snapshot)) = due {
            let result = verify(&id, &snapshot, &job)?;
            // A successful confirmation and its exact undo data were committed
            // atomically. Only delayed or held groups still need a state change.
            if result.confirmed == 0 {
                let tx = crate::database::writer(&self.db, "match_review")?;
                if result
                    .queue
                    .iter()
                    .any(|(thread, key)| thread == &id && key == &snapshot)
                {
                    tx.execute(
                        "UPDATE desktop_safe_match SET retry_at=max(retry_at,?)
                        WHERE receipt=? AND origin=? AND owner=? AND thread=? AND state='pending'",
                        params![
                            result.cooldown_ms.max(millis() + 200),
                            job,
                            origin,
                            owner,
                            id
                        ],
                    )?;
                } else {
                    tx.execute("UPDATE desktop_safe_match SET state='held', reason=?
                        WHERE receipt=? AND origin=? AND owner=? AND thread=? AND state='pending'",
                        params![result.hold.unwrap_or("The local game or account evidence changed. Review this game separately."),job,origin,owner,id])?;
                }
                tx.commit()?;
            }
        }
        self.job_summary(origin, owner, &job)
    }
}
