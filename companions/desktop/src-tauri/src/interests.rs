use super::*;
use std::collections::{BTreeMap, BTreeSet};

mod restored;

type Interests = BTreeMap<(String, String), Value>;

fn text(value: &Value, limit: usize) -> Option<String> {
    let raw = value.as_str().filter(|s| s.len() <= limit)?;
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    catalog_resolve::display_text(&clean).then_some(clean)
}

fn date(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| s.len() <= 40 && chrono::DateTime::parse_from_rfc3339(s).is_ok())
}

fn details(row: &Value, external: &str) -> Value {
    let source = &row["details"];
    let mut result = json!({
        "title":text(&source["title"],512),
        "description":text(&source["description"],16_384),
        "developer":text(&source["developer"],512),
        "version":text(&source["version"],160),
        "capturedAt":date(&source["capturedAt"])
    });
    for kind in ["aliases", "tags", "links"] {
        let mut distinct = Vec::<String>::new();
        for item in source[kind].as_array().into_iter().flatten().take(100) {
            let value = if kind == "links" {
                item.as_str().and_then(|link| f95_discovery::return_link(external, link))
            } else {
                text(item, 512)
            };
            if let Some(value) = value.filter(|v| !distinct.contains(v)) {
                distinct.push(value);
            }
        }
        result[kind] = json!(distinct);
    }
    result
}

fn private_summary(row:&Value)->bool {
    row["privateTracking"]==true && row["conflict"]==true && row["verified"]==false
        && row["mediaId"].is_null() && row["trackingId"].is_null() && row["tracking"].is_object()
}

fn tracking(row: &Value) -> Value {
    let source = &row["tracking"];
    if !source.is_object() || (!private_summary(row) && (row["conflict"] != false || !row["trackingId"].is_string())) {
        return Value::Null;
    }
    json!({
        "status":text(&source["status"],64),
        "rating":source["rating"].as_f64().filter(|v|(0.0..=10.0).contains(v)),
        "progress":source["progress"].as_f64().filter(|v|*v>=0.0),
        "installedVersion":text(&source["installedVersion"],160),
        "lastPlayedVersion":text(&source["lastPlayedVersion"],160),
        "lastPlayedAt":date(&source["lastPlayedAt"])
    })
}

// A partial metadata refresh cannot erase the useful parts of a private
// record. Tracking, verification and update state always use the new read.
fn retain_details(value: &mut Value, prior: &Value) {
    if value["id"] != prior["id"] {
        return;
    }
    if value["title"].is_null() {
        value["title"] = prior["title"].clone();
    }
    for key in ["title", "developer", "description", "version", "capturedAt", "tags", "aliases", "links"] {
        let fresh = &value["details"][key];
        if (fresh.is_null() || fresh.as_array().is_some_and(Vec::is_empty))
            && !prior["details"][key].is_null() {
            value["details"][key] = prior["details"][key].clone();
        }
    }
}

// Collect a complete owner snapshot before publishing a single row. A short page
// is not proof of completion and a cursor is not a sortable identity.
const DEFAULT_BATCH: usize = 50;
const LARGE_BATCH: usize = 250;

fn read_pages(
    owner: &str,
    read: impl FnMut(Option<&str>) -> Result<Value>,
) -> Result<Interests> {
    paged_interests(owner, DEFAULT_BATCH, read)
}

fn paged_interests(
    owner: &str,
    limit: usize,
    mut read: impl FnMut(Option<&str>) -> Result<Value>,
) -> Result<Interests> {
    let mut seen = BTreeSet::new();
    let mut ids = BTreeSet::new();
    let mut after = None::<String>;
    let mut interests = Interests::new();
    loop {
        let page = read(after.as_deref())?;
        ensure!(
            page["ownerId"] == owner && page.get("thread").is_none(),
            "Expected the full interest list for this account"
        );
        let rows = page["rows"].as_array().context("Invalid interest page")?;
        ensure!(rows.len() <= limit, "Excessive interest page");
        for row in rows {
            let id = catalog::entity_id(row["id"].as_str().unwrap_or_default())?;
            let provider = row["provider"].as_str().context("Missing provider")?;
            let external = row["externalId"].as_str().context("Missing provider ID")?;
            ensure!(
                ids.insert(id.to_owned())
                    && provider == "F95"
                    && browser_inbox::canonical_source(provider, external).as_deref()
                        == Some(external)
                    && matches!(
                        row["state"].as_str(),
                        Some("watchlist" | "ignored" | "discovered" | "installed")
                    )
                    && row["revision"].as_u64().is_some()
                    && row["conflict"].is_boolean(),
                "Invalid or duplicate account interest"
            );
            for field in ["trackingId", "mediaId"] {
                if !row[field].is_null() {
                    catalog::entity_id(row[field].as_str().unwrap_or_default())?;
                }
            }
            let title = row["title"].as_str().filter(|v| {
                !v.trim().is_empty() && v.len() <= 512 && catalog_resolve::display_text(v)
            });
            let value = json!({"id":id,"title":title,"state":row["state"],"revision":row["revision"],
                "conflict":row["conflict"],"verified":row["verified"]==true && row["conflict"]==false,
                "privateTracking":private_summary(row),
                "installedVersion":text(&row["installedVersion"],160),
                "freshness":row["freshness"].as_str().filter(|s|matches!(*s,"fresh"|"stale"|"unknown")),
                "saveOnly":row["saveOnly"]==true,
                "copies":row["copies"].as_array().into_iter().flatten().take(100)
                    .map(|copy|json!({"available":copy["available"]==true,"version":text(&copy["version"],160)})).collect::<Vec<_>>(),
                "trackingId":row["trackingId"],"mediaId":row["mediaId"],
                "details":details(row,external),"tracking":tracking(row),
                "returnUrl":format!("https://f95zone.to/threads/{external}/"),
                "installation":row["installation"].as_str().filter(|s|matches!(*s,"installed"|"not_installed"|"unknown")),
                "latestVersion":text(&row["latestVersion"],160),"checkedAt":date(&row["checkedAt"]),
                "hasUpdate":row["hasUpdate"].as_bool().filter(|_|row["conflict"]==false)});
            ensure!(
                interests
                    .insert((provider.into(), external.into()), value)
                    .is_none(),
                "The same interest appears more than once. Refresh the account."
            );
        }
        if page.get("next").is_some_and(Value::is_null) {
            return Ok(interests);
        }
        let next = page["next"]
            .as_str()
            .context("Incomplete interest pagination")?;
        ensure!(
            !next.is_empty() && next.len() <= 2048 && seen.insert(next.to_owned()),
            "Interest cursor did not advance"
        );
        after = Some(next.to_owned());
    }
}

impl Library {
    pub(super) fn refresh_interests(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
        capability: &Value,
    ) -> Result<()> {
        let origin = account.origin.to_string();
        let owner = account.id.clone();
        {
            let tx = crate::database::writer(&self.db, "interest_begin")?;
            tx.execute("INSERT OR REPLACE INTO companion_interest_coverage VALUES(?,?,0)",
                params![origin,owner])?;
            tx.commit()?;
        }
        if capability["gameInterests"]["revision"] != 1 {
            return Ok(());
        }
        let retry = std::cell::Cell::new(true);
        let limit = if capability["gameInterests"]["pageSize"] == LARGE_BATCH {
            LARGE_BATCH
        } else {
            DEFAULT_BATCH
        };
        let interests = paged_interests(&owner, limit, |cursor| {
            crate::update_barrier::checkpoint()?;
            requests::read(client, account, &retry, |c, a| {
                let mut request = c
                    .get(a.origin.join("api/companion/v1/game-interests")?)
                    .bearer_auth(&a.access);
                if limit != DEFAULT_BATCH {
                    request = request.query(&[("limit", limit)]);
                }
                if let Some(after) = cursor {
                    request = request.query(&[("after", after)]);
                }
                Ok(request.send()?)
            })
        })?;
        // Never upgrade a deferred transaction after parsing the entire
        // previous library. Prepare a delta, then validate the snapshot when
        // reserving the writer. The HTTP exchange is never replayed.
        let (tx,(upserts,removed)) = crate::database::plan(&self.db,"interests", || {
            let mut previous = self.interest_records(&origin,&owner,false)?;
            let mut upserts = Vec::new();
            for (identity, fresh) in &interests {
                let mut value=fresh.clone();
                if let Some(prior)=previous.remove(identity){
                    retain_details(&mut value,&prior);
                    if value==prior {continue}
                }
                upserts.push((identity,value.to_string()));
            }
            Ok((upserts,previous.into_keys().collect::<Vec<_>>()))
        })?;
        {
            let mut remove=tx.prepare("DELETE FROM companion_interest WHERE origin=? AND account=? AND provider=? AND external_id=?")?;
            for (provider,external) in removed {
                remove.execute(params![origin,owner,provider,external])?;
            }
            let mut save=tx.prepare("INSERT INTO companion_interest VALUES(?,?,?,?,?)
                ON CONFLICT(origin,account,provider,external_id) DO UPDATE SET value=excluded.value")?;
            for ((provider,external),value) in upserts {
                save.execute(params![origin,owner,provider,external,value])?;
            }
        }
        tx.execute(
            "UPDATE companion_interest_coverage SET complete=1 WHERE origin=? AND account=?",
            params![origin, owner],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn owner_interests(&self, scope: Option<&(String, String)>) -> Result<Interests> {
        match scope {
            Some((origin, owner)) => self.interest_records(origin, owner, true),
            None => Ok(Interests::new()),
        }
    }

    fn interest_records(&self, origin: &str, owner: &str, require_complete: bool) -> Result<Interests> {
        let mut interests = Interests::new();
        let mut query = self.db.prepare(
            "SELECT provider,external_id,value FROM companion_interest
             JOIN companion_interest_coverage USING(origin,account)
             WHERE origin=? AND account=? AND (complete=1 OR NOT ?)",
        )?;
        let mut rows = query.query(params![origin, owner, require_complete])?;
        while let Some(row) = rows.next()? {
            interests.insert(
                (row.get(0)?, row.get(1)?),
                serde_json::from_str(&row.get::<_, String>(2)?)?,
            );
        }
        Ok(interests)
    }

    pub(super) fn cached_pages(&self) -> Result<Value> {
        let Some((origin, owner)) = catalog::review_scope(&self.home) else {
            return Ok(json!([]));
        };
        let incomplete = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM companion_interest_coverage WHERE origin=? AND account=? AND complete=0)",
            params![origin,owner],|r|r.get::<_,bool>(0))?;
        if !incomplete { return Ok(json!([])); }
        let records = self.interest_records(&origin, &owner, false)?;
        let pages: Vec<_> = records.into_iter().map(|((provider, external), interest)| {
            json!({"provider":provider,"externalId":external,
                "title":interest["title"].as_str().unwrap_or("Untitled game"),
                "aliases":[],"cached":true,"accountOnly":true,"candidates":[],
                "decision":"cached","accountInterest":interest})
        }).collect();
        Ok(json!(pages))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(n: u64) -> Value {
        json!({"id":format!("{n:024x}"),"provider":"F95","externalId":n.to_string(),
            "state":"watchlist","revision":1,"trackingId":null,"mediaId":null,"conflict":false})
    }

    #[test]
    fn only_complete_owner_pages_are_evidence() -> Result<()> {
        let mut calls = vec![];
        let rows = read_pages("owner", |after| {
            calls.push(after.map(str::to_owned));
            Ok(match after {
                None => {
                    json!({"ownerId":"owner","rows":(1..=50).map(item).collect::<Vec<_>>(),"next":"opaque-2"})
                }
                Some("opaque-2") => json!({"ownerId":"owner","rows":[item(51)],"next":"opaque-1"}),
                _ => json!({"ownerId":"owner","rows":[item(52)],"next":null}),
            })
        })?;
        assert_eq!((rows.len(), calls.len()), (52, 3));
        for bad in [
            json!({"ownerId":"other","rows":[],"next":null}),
            json!({"ownerId":"owner","rows":[]}),
            json!({"ownerId":"owner","rows":[item(3),item(3)],"next":null}),
            json!({"ownerId":"owner","rows":[],"next":"repeated"}),
        ] {
            assert!(read_pages("owner", |_| Ok(bad.clone())).is_err());
        }
        Ok(())
    }

    #[test]
    fn negotiated_limits_keep_following_short_pages_and_reject_unadvertised_batches() -> Result<()> {
        let page = |count: u64| json!({"ownerId":"a","rows":(1..=count).map(item).collect::<Vec<_>>(),"next":null});
        assert!(read_pages("a", |_| Ok(page(51))).is_err());
        assert!(paged_interests("a", LARGE_BATCH, |_| Ok(page(251))).is_err());
        let mut calls = 0;
        let data = paged_interests("a", LARGE_BATCH, |after| {
            calls += 1;
            if after == Some("short") {
                Ok(json!({"ownerId":"a","rows":[item(202)],"next":null}))
            } else {
                let mut first=page(201);
                first["next"]=json!("short");
                Ok(first)
            }
        })?;
        assert_eq!((calls,data.len()),(2,202));
        Ok(())
    }

    #[test]
    fn restored_tracking_is_a_read_only_summary_without_catalog_identity() -> Result<()> {
        let mut row=item(99101);
        row["tracking"]=json!({"status":"playing","rating":6,"progress":24,"lastPlayedVersion":"0.9",
            "lastPlayedAt":"2026-01-12T12:00:00.000Z"});
        row["privateTracking"]=json!(true);
        row["conflict"]=json!(true);
        row["verified"]=json!(false);
        row["installedVersion"]=json!("0.9");
        row["latestVersion"]=json!("0.10");
        row["hasUpdate"]=json!(true);
        let data=read_pages("owner",|_|Ok(json!({"ownerId":"owner","rows":[row],"next":null})))?;
        let card=data.into_values().next().unwrap();
        assert_eq!(card["tracking"]["rating"],6.0);
        assert_eq!(card["tracking"]["lastPlayedVersion"],"0.9");
        assert_eq!(card["latestVersion"],"0.10");
        assert_eq!(card["installedVersion"],"0.9");
        assert!(card["hasUpdate"].is_null());
        assert!(card["privateTracking"]==true && card["conflict"]==true && card["verified"]==false);
        row["privateTracking"]=json!(false);
        assert!(tracking(&row).is_null());
        row["privateTracking"]=json!(true);
        row["mediaId"]=json!("000000000000000000000001");
        assert!(tracking(&row).is_null());
        Ok(())
    }

    #[test]
    fn private_metadata_preserves_safe_links_and_last_good_description_only() -> Result<()> {
        let mut row = item(31);
        row["details"] = json!({
            "title":"North", "description":"  A story\nabout islands.  ",
            "developer":"North Studio", "version":"0.10",
            "tags":["strategy","strategy","C:\\private","https://host.invalid/"],
            "links":["http://www.f95zone.com/threads/name-v0.2.31/page-2#post-34",
                     "https://f95zone.to/threads/32/",
                     "https://f95zone.to/threads/31/?token=private",
                     "https://f95zone.to/threads/31/redirect",
                     "https://user@f95zone.to/threads/31/",
                     "https://f95zone.to.invalid/threads/31/"]
        });
        row["tracking"] = json!({"status":"playing", "rating":6});
        let read = |source: &Value| -> Result<Value> {
            Ok(read_pages("a", |_|Ok(json!({"ownerId":"a","rows":[source],"next":null})))?
                .into_values().next().unwrap())
        };
        let before = read(&row)?;
        assert_eq!(before["details"]["links"],json!(["https://www.f95zone.com/threads/name-v0.2.31/page-2#post-34"]));
        assert_eq!(before["details"]["tags"],json!(["strategy"]));
        assert!(before["tracking"].is_null());
        row["details"] = json!({"developer":"Revised studio"});
        let mut after = read(&row)?;
        retain_details(&mut after, &before);
        assert_eq!(after["details"]["description"],"A story about islands.");
        assert_eq!(after["details"]["developer"],"Revised studio");
        let mut replacement = read(&item(35))?;
        retain_details(&mut replacement, &before);
        assert!(replacement["details"]["description"].is_null());
        Ok(())
    }
}
