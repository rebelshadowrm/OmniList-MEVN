//! Refresh only the account card affected by a verified page rollback.
//! A previously uploaded standalone game can disappear from private interests,
//! while a separate browser capture must retain its title, notes and choice.
use super::*;

fn single(owner: &str, thread: &str, mut page: Value) -> Result<Option<Value>> {
    ensure!(
        page.as_object_mut()
            .and_then(|obj| obj.remove("thread"))
            .as_ref()
            .and_then(Value::as_str)
            == Some(thread)
            && page.get("next").is_some_and(Value::is_null)
            && page["rows"].as_array().is_some_and(
                |rows| rows.len() <= 1 && rows.iter().all(|r| r["externalId"] == thread)
            ),
        "Refresh the account to check the restored game."
    );
    let mut verified = read_pages(owner, |_| Ok(page.take()))?;
    Ok(verified.remove(&("F95".to_owned(), thread.to_owned())))
}

impl Library {
    pub(crate) fn refresh_restored_card(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        receipt: &Value,
    ) -> Result<()> {
        if receipt["provider"] != "F95" {
            return Ok(());
        }
        let thread = receipt["externalId"]
            .as_str()
            .filter(|s| f95_discovery::public_thread(s))
            .context("Missing restored F95 ID.")?;
        let owner = account.id.clone();
        let origin = account.origin.to_string();
        self.reconcile_card(&origin, &owner, thread, || {
            requests::read(client, account, &std::cell::Cell::new(true), |c, a| {
                Ok(c.get(a.origin.join("api/companion/v1/game-interests")?)
                    .bearer_auth(&a.access)
                    .query(&[("thread", thread)])
                    .send()?)
            })
        })
    }

    fn reconcile_card(
        &self,
        origin: &str,
        owner: &str,
        thread: &str,
        read: impl FnOnce() -> Result<Value>,
    ) -> Result<()> {
        // No previous projection means there is nothing to invalidate.
        let Some(prior) = self
            .db
            .query_row(
                "SELECT value FROM companion_interest
             WHERE origin=? AND account=? AND provider='F95' AND external_id=?",
                params![origin, owner, thread],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        else {
            return Ok(());
        };
        let next = single(owner, thread, read()?)?;
        let value = if let Some(mut current) = next {
            retain_details(&mut current, &serde_json::from_str(&prior)?);
            Some(current.to_string())
        } else {
            None
        };
        if value.as_deref() == Some(&prior) {
            return Ok(());
        }
        let tx = crate::database::writer(&self.db, "interest_restored")?;
        // Do not delete or replace a fresher snapshot if a sync won the race.
        let changed = match value {
            Some(entry) => tx.execute(
                "UPDATE companion_interest SET value=? WHERE origin=? AND account=?
                 AND provider='F95' AND external_id=? AND value=?",
                params![entry, origin, owner, thread, prior],
            )?,
            None => tx.execute(
                "DELETE FROM companion_interest WHERE origin=? AND account=?
                 AND provider='F95' AND external_id=? AND value=?",
                params![origin, owner, thread, prior],
            )?,
        };
        ensure!(
            changed == 1,
            "The account changed. Refresh to see the restored game."
        );
        tx.commit()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn answer(thread: &str) -> Value {
        json!({"ownerId":"mine","thread":thread,"rows":[],"next":null})
    }
    #[test]
    fn subset_requires_explicit_owner_scope_and_end_of_page() {
        for invalid in [
            json!({"ownerId":"mine","rows":[],"next":null}),
            answer("12"),
            json!({"ownerId":"mine","thread":"42","rows":[],"next":"more"}),
            json!({"ownerId":"other","thread":"42","rows":[],"next":null}),
            json!({"ownerId":"mine","thread":"42","rows":[{"externalId":"43"}],"next":null}),
        ] {
            assert!(single("mine", "42", invalid).is_err());
        }
        assert!(read_pages("mine", |_| Ok(answer("42"))).is_err());
        assert!(single("mine", "42", answer("42")).unwrap().is_none());
    }
    #[test]
    fn unbound_card_and_browser_capture_survive_newer_edits_and_partial_replies() -> Result<()> {
        let root = tempfile::tempdir()?;
        let db = Library::open_with_external(root.path(), None)?;
        let prior = json!({"id":"000000000000000000000042","verified":true,
            "details":{"title":"Original","tags":["RPG"]}})
        .to_string();
        for (owner, thread) in [("mine", "42"), ("mine", "43"), ("another", "42")] {
            db.db.execute(
                "INSERT INTO companion_interest VALUES('site',?,'F95',?,?)",
                params![owner, thread, prior],
            )?;
        }
        db.reconcile_card("site","mine","42",||{
            assert!(db.db.is_autocommit());
            let mut page=answer("42");
            page["rows"]=json!([{"provider":"F95","externalId":"42","id":"000000000000000000000042",
                "state":"watchlist","revision":2,"verified":false,"conflict":false,"details":{"developer":"Studio"}}]);
            Ok(page)
        })?;
        let read = || -> Result<Value> {
            Ok(serde_json::from_str(&db.db.query_row(
                "SELECT value FROM companion_interest WHERE account='mine' AND external_id='42'",
                [],
                |r| r.get::<_, String>(0),
            )?)?)
        };
        let current = read()?;
        assert_eq!(current["verified"], false);
        assert_eq!(current["state"], "watchlist");
        assert_eq!(current["details"]["title"], "Original");
        assert_eq!(current["details"]["developer"], "Studio");
        assert!(db.reconcile_card("site","mine","42",|| {
            let peer=Library::open_with_external(root.path(),None)?;
            peer.db.execute("UPDATE companion_interest SET value=json_set(value,'$.state','ignored') WHERE account='mine' AND external_id='42'",[])?;
            Ok(answer("42"))
        }).is_err());
        assert_eq!(read()?["state"], "ignored");
        db.reconcile_card("site", "mine", "42", || Ok(answer("42")))?;
        assert_eq!(
            db.strings("SELECT value FROM companion_interest", [])?,
            [prior.clone(), prior]
        );
        db.reconcile_card("site", "mine", "42", || panic!("already absent"))?;
        Ok(())
    }
}
