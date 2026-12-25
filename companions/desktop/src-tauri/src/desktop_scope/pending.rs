use super::*;
use reqwest::blocking::Client;

// The exact reviewed patch, identity and revision are durable before network
// activity. The device session and credentials never enter either table.
impl Library {
    pub(super) fn queue_account_write(
        &self,
        account: &catalog::Account,
        media: &str,
        key: &str,
        body: &Value,
    ) -> Result<()> {
        let tx = crate::database::writer(&self.db,"account_edit")?;
        self.persist_edit(account.origin.as_str(),&account.id,media,key,body)?;
        tx.commit()
    }

    // The caller holds a short write reservation covering *both* the
    // reviewed revision check and the two durable rows.
    pub(super) fn persist_edit(&self, origin:&str, owner:&str, media:&str, key:&str, body:&Value)->Result<()>{
        ensure!(!self.db.is_autocommit(),"Missing edit transaction");
        let tx=&self.db;
        if body["direct"]==true{
            let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM desktop_history_migration h
                JOIN desktop_write_state w USING(key) WHERE h.media=?1 AND h.key<>?2
                AND w.origin=?3 AND w.owner=?4 AND h.verified_revision IS NULL)",
                params![media,key,origin,owner],|r|r.get(0))?;
            ensure!(!pending, "This game already has a saved edit awaiting sync. Retry it or review that edit first. Your new input is still here.");
        }
        let raw = body.to_string();
        tx.execute(
            "INSERT OR IGNORE INTO desktop_history_migration(key,media,body) VALUES(?,?,?)",
            params![key, media, raw],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO desktop_write_state(key,origin,owner) VALUES(?,?,?)",
            params![key, origin, owner],
        )?;
        let matches:bool=tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_history_migration h JOIN desktop_write_state w USING(key)
              WHERE h.key=? AND h.media=? AND h.body=? AND w.origin=? AND w.owner=?)",
            params![key,media,raw,origin,owner],|r| r.get(0))?;
        ensure!(
            matches,
            "The selected edit belongs to a different account or review."
        );
        Ok(())
    }

    pub(super) fn pending_account_edits(
        &self,
        origin: &str,
        owner: &str,
    ) -> Result<BTreeMap<String, Vec<Value>>> {
        let mut pending = BTreeMap::<String, Vec<Value>>::new();
        let mut query=self.db.prepare(
            "SELECT h.media,h.key,h.body,w.state,w.next_at,w.attempts FROM desktop_history_migration h
             JOIN desktop_write_state w USING(key) WHERE w.origin=? AND w.owner=? AND h.verified_revision IS NULL ORDER BY h.rowid")?;
        let mut rows = query.query(params![origin, owner])?;
        while let Some(row) = rows.next()? {
            let body: Value = serde_json::from_str(&row.get::<_, String>(2)?)?;
            pending.entry(row.get(0)?).or_default().push(json!({
                "key":row.get::<_,String>(1)?, "patch":body["patch"],"history":body["event"].is_object(),
                "state":row.get::<_,String>(3)?, "nextAt":row.get::<_,i64>(4)?, "attempts":row.get::<_,u32>(5)?,
                "revision":body["baseRevision"]
            }));
        }
        Ok(pending)
    }

    pub(super) fn pending_write(&mut self, media: &str, key: &str, discard: bool) -> Result<Value> {
        if discard {
            return self.discard_pending(&catalog::ACCOUNT, media, key);
        }
        catalog::with_account(&self.home.clone(), |client, account| {
            self.deliver_account_write(client, account, media, key)
        })
    }

    fn discard_pending(
        &self,
        accounts: &std::sync::Mutex<Option<catalog::Account>>,
        media: &str,
        key: &str,
    ) -> Result<Value> {
        // Delivery holds ACCOUNT from the initial read through its receipt.
        // Do not discard underneath it or block a restart behind its network wait.
        let current = accounts.try_lock().map_err(|error| match error {
            std::sync::TryLockError::WouldBlock => anyhow::anyhow!(
                "Account sync is busy. Refresh when it finishes and retry if the edit is still pending."
            ),
            std::sync::TryLockError::Poisoned(_) => anyhow::anyhow!(
                "Reopen Desktop to review this pending edit."
            ),
        })?;
        let account = current.as_ref().filter(|a| {
            self.scan_session.as_ref().is_some_and(|(base, generation)| {
                a.generation == *generation
                    && self.home == profile(base, &owner(a))
                    && a.device.as_ref().is_none_or(|session| session.home == *base)
            })
        }).context("Your account changed. Reopen this game before removing the edit.")?;
        let tx = database::writer(&self.db, "account_edit")?;
        ensure!(tx.execute(
            "DELETE FROM desktop_history_migration WHERE key=? AND media=? AND verified_revision IS NULL
             AND EXISTS(SELECT 1 FROM desktop_write_state WHERE key=? AND origin=? AND owner=?)",
            params![key,media,key,account.origin.as_str(),account.id])?==1,
            "This account no longer has that pending edit.");
        tx.commit()?;
        Ok(json!({"discarded":true}))
    }

    pub(super) fn deliver_account_write(
        &mut self,
        client: &Client,
        account: &mut catalog::Account,
        media: &str,
        key: &str,
    ) -> Result<Value> {
        let (raw,verified,next):(String,Option<u64>,i64)=self.db.query_row(
            "SELECT h.body,h.verified_revision,w.next_at FROM desktop_history_migration h JOIN desktop_write_state w USING(key)
             WHERE h.key=? AND h.media=? AND w.origin=? AND w.owner=?",
            params![key,media,account.origin.as_str(),account.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
            .context("The account or selected edit changed. Review the pending edit again.")?;
        let body: Value = serde_json::from_str(&raw)?;
        let wait = next.saturating_sub(requests::now());
        if wait > 0 {
            return Err(requests::RetryLater(wait).into());
        }
        let result =
            self.send_reviewed_patch(client, account, media, key, &body, verified.is_some());
        if let Err(error) = &result {
            if let Some(delay) = error.downcast_ref::<requests::RetryLater>() {
                let tx = database::writer(&self.db,"edit_receipt")?;
                tx.execute(
                    "UPDATE desktop_write_state SET state='waiting',next_at=? WHERE key=?",
                    params![requests::now().saturating_add(delay.0), key],
                )?;
                tx.commit()?;
            }
        }
        result
    }

    fn send_reviewed_patch(
        &mut self,
        client: &Client,
        account: &mut catalog::Account,
        media: &str,
        key: &str,
        body: &Value,
        verified: bool,
    ) -> Result<Value> {
        let capability = catalog::saved_work(client, account)?;
        let revised = capability["gameEnrollment"] == true;
        ensure!(
            body["revised"] != true || revised,
            "This edit needs saved-work support. The local selection is still pending."
        );
        ensure!(
            body["patch"]["status"] != "caught-up"
                || (body["revised"] == true && history_migration::supports_caught_up(&capability)),
            "This server cannot save Caught up. Keep the edit for review."
        );
        device_link::confirm_active(client, account)?;
        let (path, payload) = write_payload(body);
        let mut sent = 0;
        let mut accepted = None;
        loop {
            // A restart or lost response always reads current owner state first.
            let target = self.sync_history_target(client, account, media, revised)?;
            if accepted.is_none_or(|receipt| target.1 >= receipt)
                && self.verify_history_receipt(key, &target, body, client, account)?
            {
                return Ok(json!({"verifiedRevision":target.1}));
            }
            if verified
                || body["baseRevision"] != target.1
                || body["id"] != target.0
                || body["media"] != target.2["media"]["id"]
            {
                let tx = database::writer(&self.db,"edit_receipt")?;
                tx.execute(
                    "UPDATE desktop_write_state SET state='conflict' WHERE key=?",
                    [key],
                )?;
                tx.commit()?;
                anyhow::bail!("Account tracking changed. Review the current values before choosing another edit.");
            }
            ensure!(accepted.is_none() && sent<2,
                "The Website has not confirmed this edit. Your selection is saved. Resume to check again.");
            ensure!(
                body["revised"] != true || target.2["savedWorkRevision"] == 1,
                "The revised tracking record is incomplete. Refresh before retrying."
            );
            sent += 1;
            let tx = database::writer(&self.db,"edit_receipt")?;
            ensure!(tx.execute("UPDATE desktop_write_state SET state='pending',attempts=attempts+1,next_at=0
                WHERE key=? AND origin=? AND owner=? AND state!='conflict'
                AND EXISTS(SELECT 1 FROM desktop_history_migration WHERE key=? AND media=? AND verified_revision IS NULL)",
                params![key,account.origin.as_str(),account.id,key,media])? == 1,
                "This edit changed. Review your pending edits before retrying.");
            tx.commit()?;
            let response = catalog::authenticated_response(client, account, |c, a| {
                Ok(c.post(a.origin.join(path)?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", key)
                    .json(&payload)
                    .send()?)
            });
            let response = match response {
                Ok(response) => response,
                Err(error) if error.downcast_ref::<reqwest::Error>().is_some() => {
                    requests::pause(0);
                    continue;
                }
                Err(error) => return Err(error),
            };
            let status = response.status();
            if status == 429 || status.is_server_error() {
                let floor = requests::retry_after(&response, requests::now()).unwrap_or(0);
                if floor > 2 || (status == 429 && sent == 2) {
                    return Err(requests::RetryLater(floor.max(1)).into());
                }
                drop(response);
                requests::pause(floor);
                continue;
            }
            if status == 409 {
                // Read once more to distinguish a committed replay from a stale
                // revision. A conflict can never be retried against a newer base.
                sent = 2;
                continue;
            }
            ensure!(
                status.is_success(),
                "OmniList returned HTTP {status}. The selection is pending."
            );
            // A missing or malformed acknowledgement can only be resolved by
            // the independent read above. Never treat staging as a saved edit.
            accepted = catalog::response_json(response)
                .ok()
                .and_then(|receipt| receipt_revision(body, &receipt));
            sent = 2;
        }
    }
}

fn write_payload(body: &Value) -> (&'static str, Value) {
    if body["direct"] == true && body["revised"] != true {
        return (
            "api/companion/v1/mutations",
            json!({"type":"tracking","id":body["id"],"baseRevision":body["baseRevision"],"patch":body["patch"]}),
        );
    }
    let mut row = json!({"media":{"id":body["media"]},"baseRevision":body["baseRevision"],"patch":body["patch"]});
    let payload = if body["revised"] == true {
        row["trackingId"] = body["id"].clone();
        if body["event"].is_object() {
            row["history"] = json!([body["event"]]);
        }
        json!({"savedWorkRevision":1,"existing":"update","rows":[row]})
    } else {
        json!({"existing":"conflict","rows":[row]})
    };
    ("api/companion/v1/imports", payload)
}

fn receipt_revision(body: &Value, receipt: &Value) -> Option<u64> {
    if body["direct"] == true && body["revised"] != true {
        return receipt["revision"].as_u64();
    }
    let [result] = receipt["results"].as_array()?.as_slice() else {
        return None;
    };
    if result["row"] != 0 {
        return None;
    }
    if body["revised"] != true {
        return (result["id"] == body["id"] && result["skipped"] != true)
            .then(|| result["revision"].as_u64())
            .flatten();
    }
    let saved = &result["outcome"]["saved"];
    let keys = if body["event"].is_object() {
        json!([body["event"]["eventKey"]])
    } else {
        json!([])
    };
    (result["state"] == "saved"
        && saved["trackingId"] == body["id"]
        && saved["mediaId"] == body["media"]
        && result["acceptedEventKeys"] == keys
        && result["skippedEventKeys"] == json!([]))
    .then(|| saved["trackingRevision"].as_u64())
    .flatten()
}

#[cfg(test)]
mod discard_tests {
    use super::*;
    use std::sync::{mpsc, Arc, Mutex};

    #[test]
    fn discard_never_waits_for_delivery_or_removes_a_different_owners_edit() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = directory(temp.path())?;
        let account = catalog::Account {
            origin: catalog::origin("https://fixture.invalid/")?,
            access: String::new(),
            refresh: String::new(),
            id: "owner".into(),
            name: "test".into(),
            generation: "generation".into(),
            device: None,
        };
        let mut db = Library::open_with_external(&profile(&base, &owner(&account)), None)?;
        db.scoped = true;
        db.scan_session = Some((base, account.generation.clone()));
        db.db
            .execute("INSERT INTO media VALUES('game','Garden')", [])?;
        let body = json!({"patch":{"rating":7},"baseRevision":8});
        db.queue_account_write(&account, "game", "accepted", &body)?;
        db.db.execute(
            "UPDATE desktop_history_migration SET verified_revision=9 WHERE key='accepted'",
            [],
        )?;
        db.queue_account_write(&account, "game", "edit", &body)?;
        let accounts = Arc::new(Mutex::new(Some(account)));
        let held = accounts.lock().unwrap();
        let (sent, received) = mpsc::channel();
        let other = Arc::clone(&accounts);
        let worker = std::thread::spawn(move || {
            let result = db.discard_pending(&other, "game", "edit");
            sent.send(result).unwrap();
            db
        });
        let response = received.recv_timeout(std::time::Duration::from_secs(1));
        drop(held);
        let db = worker.join().unwrap();
        assert!(response?.unwrap_err().to_string().contains("sync is busy"));
        for (id, generation) in [("other", "generation"), ("owner", "old")] {
            let mut current = accounts.lock().unwrap();
            let account = current.as_mut().unwrap();
            account.id = id.into();
            account.generation = generation.into();
            drop(current);
            assert!(db.discard_pending(&accounts, "game", "edit").is_err());
        }
        accounts.lock().unwrap().as_mut().unwrap().generation = "generation".into();
        assert!(db.discard_pending(&accounts, "other", "edit").is_err());
        assert!(db.discard_pending(&accounts, "game", "accepted").is_err());
        assert_eq!(
            db.strings("SELECT key FROM desktop_write_state ORDER BY key", [])?,
            ["accepted", "edit"]
        );
        assert_eq!(
            db.discard_pending(&accounts, "game", "edit")?["discarded"],
            true
        );
        for table in ["desktop_history_migration", "desktop_write_state"] {
            assert_eq!(
                db.strings(&format!("SELECT key FROM {table}"), [])?,
                ["accepted"]
            );
        }
        Ok(())
    }
}
