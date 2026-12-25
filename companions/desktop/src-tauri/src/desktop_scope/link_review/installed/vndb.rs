//! The public title is the only search input. A comparison can have several
//! plausible answers. Only the owner's explicit selection may write one.
use super::*;

fn key(text: &str) -> String {
    metadata::identity_key(&text.replace('&', " and "))
}

fn credit(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    let bare = [" game", " games", " studio", " production", " productions"]
        .into_iter()
        .find_map(|suffix| lower.strip_suffix(suffix))
        .unwrap_or(&lower);
    key(bare)
}

fn compatible(known: &str, listed: &str) -> bool {
    known.trim().is_empty()
        || (!credit(known).is_empty()
            && std::iter::once(listed)
                .chain(listed.split(','))
                .any(|c| credit(c) == credit(known)))
}

fn valid_text(text: &str, max: usize) -> bool {
    let lower = text.to_lowercase();
    (1..=max).contains(&text.chars().count())
        && catalog_resolve::display_text(text)
        && !text.contains(['\\', '<', '>', '@'])
        && !text.starts_with('/')
        && !["://", "www.", "token=", "password=", "cookie="]
            .iter()
            .any(|v| lower.contains(v))
        && text.chars().any(char::is_alphanumeric)
}

fn hold(page: &Value, copies: &[Value], title: &str, developer: &str) -> Option<&'static str> {
    let name = page["title"].as_str().unwrap_or_default();
    if key(name).chars().count() < 3
        || key(name) != key(title)
        || library_review::different_edition(name, title)
    {
        return Some("Different title or edition. Compare the listing before linking.");
    }
    if !valid_text(title, 500)
        || !valid_text(developer, 160)
        || matches!(
            credit(developer).as_str(),
            "" | "unknown" | "na" | "uncredited" | "none" | "anonymous"
        )
    {
        return Some("No usable developer credit.");
    }
    if !compatible(page["developer"].as_str().unwrap_or_default(), developer)
        || copies
            .iter()
            .any(|c| !compatible(c["creator"].as_str().unwrap_or_default(), developer))
    {
        return Some("The developer differs from the game or its installation.");
    }
    if copies.iter().any(|c| {
        c["declaredTitle"]
            .as_str()
            .is_some_and(|v| key(v) != key(title) || library_review::different_edition(v, title))
    }) {
        return Some("A copy identifies a different part or edition.");
    }
    None
}

impl Library {
    fn review_binding(
        &self,
        origin: &str,
        owner: &str,
        media: &str,
    ) -> Result<(String, u64, Value)> {
        let (id, revision, raw): (String, u64, String) = self
            .db
            .query_row(
                "SELECT c.resource,c.revision,c.value FROM desktop_account_media d
             JOIN desktop_enrollment e USING(media) JOIN companion_change c ON c.resource=e.entity
             WHERE d.media=? AND c.origin=? AND c.account=? AND c.kind='tracking'
               AND json_extract(c.value,'$.media.id')=d.entity",
                params![media, origin, owner],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .context("Sync this installed game with the account that added it.")?;
        Ok((id, revision, serde_json::from_str(&raw)?))
    }

    fn reviewable_vndb_install(&self, media: &str, copies: &[Value]) -> Result<bool> {
        let protected:bool=self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM installation i JOIN decision x ON i.id=x.installation WHERE i.media_id=?1)
             OR EXISTS(SELECT 1 FROM desktop_history_migration WHERE media=?1 AND verified_revision IS NULL)",
            [media],|r|r.get(0))?;
        if protected || copies.is_empty() {
            return Ok(false);
        }
        for copy in copies {
            crate::update_barrier::checkpoint()?;
            let installation = copy["installation"].as_str().context("Missing copy.")?;
            let (sample,identity):(Option<String>,Option<String>)=self.db.query_row(
                "SELECT coalesce(json_extract(details,'$.fingerprint'),json_extract(details,'$.linkFingerprint')),
                    json_extract(details,'$.fileIdentity') FROM observation WHERE installation=?",
                [installation],|r| Ok((r.get(0)?,r.get(1)?)))?;
            let (Some(sample), Some(identity)) = (sample, identity) else {
                return Ok(false);
            };
            if copy["current"] != true
                || copy["editable"] != true
                || !self
                    .package_unchanged(
                        installation,
                        &sample,
                        &serde_json::from_str(&identity)?,
                        None,
                    )
                    .unwrap_or(false)
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) fn review_vndb(&mut self, media: &str, approval: Option<&str>) -> Result<Value> {
        let (origin, owner, generation, supported) =
            catalog::with_account(&self.home.clone(), |client, account| {
                ensure!(
                    self.scoped && account.device.is_some(),
                    "Sign in to review game pages."
                );
                device_link::confirm_active(client, account)?;
                let cap = catalog::saved_work(client, account)?;
                let supported =
                    review::supported(&cap) && cap["installedGamePages"]["reviewVndb"] == true;
                ensure!(
                    supported || approval.is_none(),
                    "This Website can only compare VNDB results."
                );
                self.fetch_companion(client, account, false)?;
                self.fetch_revised_game_tracking(client, account)?;
                Ok((
                    account.origin.clone(),
                    account.id.clone(),
                    account.generation.clone(),
                    supported,
                ))
            })?;
        crate::update_barrier::checkpoint()?;
        let binding = self.review_binding(origin.as_str(), &owner, media)?;
        let (tracking, revision, remote) = &binding;
        let works = self.local_links(Some(&BTreeSet::from([media.to_owned()])))?;
        let work = works
            .iter()
            .find(|w| w.media() == media)
            .context("This installed game changed.")?;
        ensure!(
            review::original(&binding, work)
                && remote["media"]["workState"] == "details-under-review"
                && remote["media"]["externalRefs"]
                    .as_array()
                    .is_some_and(Vec::is_empty),
            "Sync this game and review its existing sources."
        );
        let id = catalog::entity_id(work.row["entity"].as_str().context("Missing game page.")?)?;
        let proof_before = self.submission_proof(work)?;
        let client = catalog::client()?;
        let page = catalog::body(
            client
                .get(origin.join(&format!("api/companion/v1/catalog/public/{id}"))?)
                .send()
                .context("Could not check the public page.")?,
        )?;
        ensure!(
            page["id"] == id
                && page["kind"] == "GAME"
                && page["provisional"] == false
                && page["workState"] == "details-under-review"
                && page["externalRefs"].as_array().is_some_and(Vec::is_empty)
                && page["revision"].as_u64().is_some()
                // Older compact sync rows omit the catalog revision. In that
                // case the preview binds the fresh public revision and the
                // signed tracking revision, and the server checks both again.
                && (remote["media"]["revision"].is_null() || page["revision"] == remote["media"]["revision"])
                && page["title"] == remote["media"]["title"],
            "The public page changed. Sync and compare again."
        );
        let title = page["title"]
            .as_str()
            .context("Missing public title.")?
            .trim();
        ensure!(
            valid_text(title, 200) && !title.to_lowercase().starts_with("unidentified game"),
            "This public page needs a title before searching VNDB."
        );
        crate::update_barrier::checkpoint()?;
        let search = catalog::body(
            client
                .get(origin.join("api/catalog/sources/vndb/search")?)
                .query(&[("search", title)])
                .send()
                .context("Could not complete the VNDB comparison.")?,
        )?;
        let rows = search["results"]
            .as_array()
            .context("VNDB results unavailable.")?;
        ensure!(rows.len() <= 100, "Too many VNDB results.");
        crate::update_barrier::checkpoint()?;
        let members: Vec<String> = serde_json::from_value(work.row["members"].clone())?;
        let copies = work.row["installs"].as_array().context("Missing copies.")?;
        let proof = self.enrollment_proof(&members)?;
        let safe = work.row["catalogEligible"] == true
            && self.scanned_work(&work.row)
            && members.len() == 1
            && members[0] == media
            && self.reviewable_vndb_install(media, copies)?;
        // No account lock or SQLite transaction spans the public listing
        // requests or disk check. Reject stale account or copy evidence.
        catalog::with_account(&self.home.clone(), |client, account| {
            ensure!(
                account.device.is_some()
                    && account.origin == origin
                    && account.id == owner
                    && account.generation == generation
                    && self.review_binding(origin.as_str(), &owner, media)? == binding
                    && self.enrollment_proof(&members)? == proof,
                "The account or game changed. Compare again."
            );
            let mut candidates = Vec::new();
            let mut seen = BTreeSet::new();
            for result in rows {
                let external = result["externalId"].as_str().unwrap_or_default();
                let details = &result["metadata"];
                let name = details["title"].as_str().unwrap_or_default().trim();
                let developer = details["developer"].as_str().unwrap_or_default().trim();
                if external.len() > 13
                    || external.starts_with("v0")
                    || !catalog_resolve::valid_id("VNDB", external)
                    || !valid_text(name, 500)
                    || !seen.insert(external)
                {
                    continue;
                }
                let reason = if !supported {
                    Some("This Website supports comparison only.")
                } else if !safe {
                    Some("Review local copies, account edits and prior choices first.")
                } else if rows.iter().filter(|r| r["externalId"] == external).count() != 1 {
                    Some("Multiple results share this VNDB ID.")
                } else if self.link_attempt(account, &format!("page:{tracking}:{external}"))?
                    ["state"]
                    == "conflict"
                {
                    Some("You previously undid this link.")
                } else {
                    hold(&page, copies, name, developer)
                };
                let mut entry = json!({"id":external,"title":name,"developer":developer,
                    "releaseDate":details["releaseDate"].as_str(),
                    "reason":reason.unwrap_or("Same title. Check the developer and edition before choosing.")});
                if reason.is_none() {
                    entry["approval"] = json!(history_migration::digest(&(
                        "choose-vndb",
                        origin.as_str(),
                        &owner,
                        &generation,
                        media,
                        tracking,
                        revision,
                        id,
                        &page["revision"],
                        title,
                        &proof,
                        &entry
                    ))?);
                }
                candidates.push(entry);
            }
            candidates.sort_by_key(|entry| {
                (
                    entry["approval"].is_null(),
                    key(entry["title"].as_str().unwrap_or_default()) != key(title),
                )
            });
            let Some(token) = approval else {
                return Ok(
                    json!({"supported":supported,"title":title,"developer":page["developer"],
                    "candidates":candidates,"more":search["more"]==true}),
                );
            };
            let selected = candidates
                .iter()
                .find(|row| row["approval"] == token)
                .context("The listing or account changed. Compare VNDB again.")?;
            let body = json!({"baseRevision":revision,"trackingId":tracking,"patch":{},"media":{
                "kind":"GAME","completeGamePage":true,"externalRefs":[{"domain":"GAME","provider":"VNDB","externalId":selected["id"]}],
                "installedMatch":{"pageId":id,"localKey":installed_page(work)["media"]["localKey"],"title":selected["title"],
                    "developer":selected["developer"],"ownerChoice":true}}});
            self.submit_pages(
                client,
                account,
                &[Submission {
                    work,
                    body,
                    previous: Some(tracking),
                }],
                &BTreeMap::from([(media.to_owned(), proof_before)]),
                0,
                0,
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_primary_credit_and_part_are_independent() {
        let page = json!({"title":"Map","developer":"Blue Boat Games"});
        assert!(hold(&page, &[], "MAP", "Blue Boat, Sky").is_none());
        for name in ["Map 2", "Map Epilogue", "Map DLC", "Unrelated Game"] {
            assert!(hold(&page, &[json!({"declaredTitle":name})], "Map", "Blue Boat").is_some());
        }
        for (name, developer) in [
            ("Map 2", "Blue Boat"),
            ("Map", ""),
            ("Map", "Unknown"),
            ("Map", "Red Boat"),
        ] {
            assert!(hold(&page, &[], name, developer).is_some());
        }
        assert!(hold(
            &page,
            &[json!({"declaredTitle":"Map Episode 2"})],
            "Map",
            "Blue Boat"
        )
        .is_some());
        assert!(hold(&page, &[json!({"creator":"Red Boat"})], "Map", "Blue Boat").is_some());
        assert!(hold(&json!({"title":"It"}), &[], "It", "Blue Boat").is_some());
    }
}
