use super::*;

pub(super) fn awaiting_search(row: &Value, connected: bool) -> bool {
    row["installs"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|copy| {
            copy["current"] == true
                && match copy["reason"].as_str() {
                    Some("lookup_incomplete" | "search_limited" | "scan_required"
                        | "file_title_match" | "filename_match" | "different_named_part"
                        | "competing_threads" | "conflicting_tie_evidence") => true,
                    Some("not_searched" | "changed_since_lookup") => {
                        connected && copy["editable"] == true
                    }
                    _ => false,
                }
        })
}

fn decision(query: &Value, row: &Value, matched: &Value, body: &mut Value) -> Result<Option<i64>> {
    match row["state"].as_str() {
        Some("catalog") => {
            let id = catalog::entity_id(matched["mediaId"].as_str().unwrap_or_default())?;
            ensure!(
                query["developer"].is_string()
                    && matched["title"] == query["title"]
                    && matched["developer"] == query["developer"],
                "The catalog returned a different game."
            );
            body["media"] = json!({"kind":"GAME","id":id});
        }
        Some("verified") => {
            let id = row["externalId"].as_str().unwrap_or_default();
            ensure!(
                row["provider"] == "VNDB"
                    && catalog_resolve::valid_id("VNDB", id)
                    && query["developer"].is_string()
                    && matched.is_null(),
                "Check the VNDB match."
            );
            body["media"] = json!({"kind":"GAME","externalRefs":[{"domain":"GAME","provider":"VNDB","externalId":id}]});
        }
        Some("waiting") => {
            return Ok(Some(
                row["retryAt"]
                    .as_i64()
                    .unwrap_or_default()
                    .max(requests::now() + 1),
            ))
        }
        Some("no-match" | "review" | "skipped") if matched.is_null() => {}
        _ => anyhow::bail!("Unexpected game search result."),
    }
    Ok(None)
}

// Only new unmatched games reach this point. The Website checks its catalog
// again before spending a VNDB slot. Reuse the result in the normal import.
pub(super) fn resolve<'a>(
    client: &Client,
    account: &mut catalog::Account,
    pending: Vec<Submission<'a>>,
    entries: &mut Vec<Submission<'a>>,
    delay: &mut i64,
) -> Result<()> {
    if pending.is_empty() {
        return Ok(());
    }
    let games = pending
        .iter()
        .map(|entry| {
            catalog_declaration(&entry.work.row)
                .unwrap_or_else(|| json!({"title":entry.body["media"]["title"]}))
        })
        .collect::<Vec<_>>();
    let response = requests::read(client, account, &Cell::new(true), |c, a| {
        Ok(
            c.post(a.origin.join("api/companion/v1/installed-game-matches")?)
                .bearer_auth(&a.access)
                .json(&json!({"games":games,"afterSearch":true}))
                .send()?,
        )
    })?;
    let rows = response["lookups"]
        .as_array()
        .context("Game search is still pending.")?;
    let matches = response["matches"]
        .as_array()
        .context("Missing catalog results.")?;
    ensure!(
        response["ownerId"] == account.id
            && response["revision"] == 1
            && rows.len() == games.len()
            && matches.len() == games.len(),
        "A game search was incomplete."
    );
    for (i, mut entry) in pending.into_iter().enumerate() {
        if let Some(wait) = decision(&games[i], &rows[i], &matches[i], &mut entry.body)? {
            *delay = (*delay).max(wait);
        } else {
            entries.push(entry);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_then_connectors_then_package_preserves_tracking() -> Result<()> {
        let mut copy =
            json!({"installs":[{"current":true,"editable":true,"reason":"not_searched"}]});
        assert!(awaiting_search(&copy, true));
        copy["installs"][0]["reason"] = json!("lookup_incomplete");
        assert!(awaiting_search(&copy, false));
        for reason in ["file_title_match", "filename_match", "competing_threads"] {
            copy["installs"][0]["reason"] = json!(reason);
            assert!(awaiting_search(&copy, false));
        }
        copy["installs"][0]["reason"] = json!("no_title_candidate");
        assert!(!awaiting_search(&copy, true));
        let q = json!({"title":"Game","developer":"Author"});
        let page =
            json!({"title":"Game","developer":"Author","mediaId":"0123456789abcdef01234567"});
        let pending = json!({"state":"waiting","retryAt":requests::now()+10});
        let fallback = json!({"media":{"kind":"GAME","title":"Game","allowPublicPlaceholder":true},"patch":{"rating":8}});
        let mut body = fallback.clone();
        assert!(decision(&q, &pending, &Value::Null, &mut body)?.is_some());
        assert_eq!(body, fallback);
        assert_eq!(
            decision(&q, &json!({"state":"no-match"}), &Value::Null, &mut body)?,
            None
        );
        assert_eq!(body, fallback);
        decision(&q, &json!({"state":"catalog"}), &page, &mut body)?;
        assert_eq!(body["media"]["id"], page["mediaId"]);
        let vn = json!({"state":"verified","provider":"VNDB","externalId":"v997"});
        assert!(decision(&q, &vn, &page, &mut body).is_err());
        decision(&q, &vn, &Value::Null, &mut body)?;
        assert_eq!(body["media"]["externalRefs"][0]["externalId"], "v997");
        assert_eq!(body["patch"]["rating"], 8);
        assert!(body["media"]["allowPublicPlaceholder"].is_null());
        Ok(())
    }
}
