use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GradePick {
    media: String,
    rating: u8,
}

fn protected_history(record: &Value) -> Result<String> {
    let tracking = &record["tracking"];
    cleanup::digest(&(
        &record["trackingId"],
        &record["mediaId"],
        &record["events"],
        &tracking["status"],
        &tracking["progress"],
        &tracking["progressUnit"],
        &tracking["lastPlayedVersion"],
        &tracking["installedVersion"],
        &tracking["notes"],
        &tracking["following"],
        &tracking["visibility"],
    ))
}

fn verify_confirmation(rows: &[Value], expected: &str, replacements: &[String]) -> Result<()> {
    ensure!(
        !rows.is_empty()
            && rows.iter().all(|row| row["verified"] == true)
            && cleanup::digest(&rows)? == expected,
        "The account, grades or copies changed. Review the batch again."
    );
    let required: BTreeSet<&str> = rows
        .iter()
        .filter(|r| r["conflict"] == true)
        .filter_map(|row| row["media"].as_str())
        .collect();
    let supplied: BTreeSet<&str> = replacements.iter().map(String::as_str).collect();
    ensure!(
        supplied.len() == replacements.len() && supplied == required,
        "Confirm each existing account rating you want to replace."
    );
    Ok(())
}

impl Library {
    fn inspect_grade(&self, pick: &GradePick) -> Result<Value> {
        let account = self.archive_record(&pick.media)?;
        let rating = account["tracking"]["rating"].as_f64();
        let mut copies = Vec::new();
        let mut size = 0u64;
        let mut stmt = self.db.prepare(
            "SELECT i.id,i.path,i.version FROM installation i WHERE i.media_id=? AND i.available=1
             AND i.id NOT IN (SELECT installation FROM embedded_copy)
             AND i.id NOT IN (SELECT installation FROM removed_installation)
             ORDER BY i.path,i.id",
        )?;
        let mut rows = stmt.query([&pick.media])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let path: String = row.get(1)?;
            let folder = directory(Path::new(&path))?;
            let saves = self.strings(
                "SELECT path FROM save_location WHERE installation=?1
                UNION SELECT path FROM manual_save WHERE installation=?1 ORDER BY path",
                [&id],
            )?;
            let bytes = storage_review::size(lifecycle::bundle(&folder))?;
            size = size
                .checked_add(bytes)
                .context("Size exceeds the supported range")?;
            copies.push(
                json!({"id":id,"path":path,"version":row.get::<_,Option<String>>(2)?,
                "saves":saves,"bytes":bytes}),
            );
        }
        ensure!(
            !copies.is_empty(),
            "No current installation. Save evidence alone cannot supply a grade."
        );
        Ok(
            json!({"media":pick.media,"proposed":pick.rating,"previous":rating,
            "conflict":rating.is_some_and(|n|n!=f64::from(pick.rating)),
            "unchanged":rating==Some(f64::from(pick.rating)),
            "verified":true,"revision":account["revision"],"accountDigest":account["digest"],
            "protectedHistory":protected_history(&account)?,"lastPlay":account["lastPlay"],
            "playedVersion":account["tracking"]["lastPlayedVersion"]["value"],
            "status":account["tracking"]["status"],"copies":copies,"bytes":size}),
        )
    }

    pub(super) fn grade_batch(
        &mut self,
        picks: &[GradePick],
        review: Option<&str>,
        approved: bool,
        replacements: &[String],
    ) -> Result<Value> {
        let mut distinct = BTreeSet::new();
        ensure!(
            (1..=25).contains(&picks.len())
                && picks.iter().all(|pick| matches!(pick.rating, 5 | 6)
                    && !pick.media.is_empty()
                    && distinct.insert(&pick.media)),
            "Choose up to 25 distinct installed games and select C or D for each."
        );
        let rows: Vec<Value> = picks
            .iter()
            .map(|pick| {
                self.inspect_grade(pick).unwrap_or_else(
                    |error| json!({"media":pick.media,"verified":false,"error":error.to_string()}),
                )
            })
            .collect();
        if !approved {
            let complete = rows.iter().all(|row| row["verified"] == true);
            let digest = complete.then(|| cleanup::digest(&rows)).transpose()?;
            return Ok(json!({"rows":rows,"review":digest}));
        }
        // Re-read the entire selection before the first write. Each following
        // write also checks its own base revision and reconciles a lost reply.
        verify_confirmation(
            &rows,
            review.context("Preview this batch first.")?,
            replacements,
        )?;
        let mut results = Vec::new();
        let mut stopped = false;
        for (pick, before) in picks.iter().zip(rows.iter()) {
            if stopped {
                results.push(json!({"media":pick.media,"state":"not_sent"}));
                continue;
            }
            if before["unchanged"] == true {
                results.push(json!({"media":pick.media,"state":"unchanged"}));
                continue;
            }
            let outcome =
                (|| -> Result<()> {
                    let revision = before["revision"]
                        .as_u64()
                        .context("Missing reviewed revision")?;
                    self.edit_desktop_tracking(
                        &pick.media,
                        Some(f64::from(pick.rating)),
                        None,
                        None,
                        None,
                        Some(revision),
                        false,
                    )?;
                    let after = self.archive_record(&pick.media)?;
                    ensure!(after["tracking"]["rating"].as_f64()==Some(f64::from(pick.rating))
                    && after["revision"].as_u64().is_some_and(|v|v>revision)
                    && protected_history(&after)?==before["protectedHistory"],
                    "Refresh this entry and verify its rating and play history before continuing.");
                    Ok(())
                })();
            match outcome {
                Ok(()) => results.push(json!({"media":pick.media,"state":"verified"})),
                Err(error) => {
                    stopped = true;
                    results.push(
                        json!({"media":pick.media,"state":"review","error":error.to_string()}),
                    );
                }
            }
        }
        Ok(json!({"rows":results}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_overwrite_requires_an_explicit_current_review() -> Result<()> {
        let mut rows = vec![
            json!({"media":"first","verified":true,"revision":3,"conflict":true}),
            json!({"media":"second","verified":true,"revision":2,"conflict":false}),
        ];
        let digest = cleanup::digest(&rows)?;
        assert!(verify_confirmation(&rows, &digest, &[]).is_err());
        assert!(verify_confirmation(&rows, &digest, &["first".into(), "second".into()]).is_err());
        verify_confirmation(&rows, &digest, &["first".into()])?;
        rows[1]["revision"] = json!(3);
        assert!(verify_confirmation(&rows, &digest, &["first".into()]).is_err());
        rows[1]["verified"] = json!(false);
        assert!(verify_confirmation(&rows, &cleanup::digest(&rows)?, &["first".into()]).is_err());
        Ok(())
    }

    #[test]
    fn a_rating_patch_must_leave_history_and_state_unchanged() -> Result<()> {
        let before = json!({"trackingId":"one","mediaId":"game","events":[{"kind":"played"}],
            "tracking":{"rating":5,"status":"playing","progress":24,"notes":"private fixture"}});
        let mut after = before.clone();
        after["tracking"]["rating"] = json!(6);
        assert_eq!(protected_history(&before)?, protected_history(&after)?);
        for key in ["notes", "status", "progress"] {
            let mut changed = after.clone();
            changed["tracking"][key] = Value::Null;
            assert_ne!(protected_history(&before)?, protected_history(&changed)?);
        }
        after["events"] = json!([]);
        assert_ne!(protected_history(&before)?, protected_history(&after)?);
        Ok(())
    }
}
