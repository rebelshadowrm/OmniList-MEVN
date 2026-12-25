//! Compare all current copies, even on an empty account. Produces the same
//! short-lived selections as a preview. The normal batch writer revalidates
//! them against the active owner, package, page and tracking revision.
use super::*;
mod cache_review;
mod ownership;
#[cfg(test)]
mod ownership_tests;
mod safe_review;

// A confirmed, unchanged binding is already present in the account delta.
// It can contribute to the progress count, never to an approval or write.
pub(super) fn settled_threads(
    local: &[Local],
    synced: &[(String, u64, Value)],
    interests: &BTreeMap<(String, String), Value>,
    pending: &BTreeSet<String>,
) -> BTreeSet<String> {
    let mut by_thread = BTreeMap::new();
    let mut pages = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    for (id, revision, remote) in synced {
        let Some(entity) = remote["media"]["id"].as_str() else {
            continue;
        };
        if !pages.insert(entity) {
            duplicates.insert(entity);
        }
        let ids = companion::verified_game_refs(remote)
            .filter_map(|(provider, external)| (provider == "F95").then_some(external))
            .collect::<BTreeSet<_>>();
        for thread in &ids {
            let unique = (ids.len() == 1 && *revision > 0).then_some((id, remote, entity));
            by_thread
                .entry(thread.clone())
                .and_modify(|entry| *entry = None)
                .or_insert(unique);
        }
    }
    let mut settled = BTreeSet::new();
    for item in local {
        let Some(thread) = item.thread() else {
            continue;
        };
        let Some(Some((id, remote, entity))) = by_thread.get(thread).copied() else {
            continue;
        };
        let row = &item.row;
        if row["entity"] != entity
            || duplicates.contains(entity)
            || pending.contains(thread)
            || row["hold"] != ""
            || row["identify"] == true
            || item.checked.is_empty()
            || row["copies"].as_u64() != Some(item.checked.len() as u64)
            || !row["references"].as_array().is_some_and(Vec::is_empty)
            || remote["savedWorkRevision"] != 1
            || remote["visibility"] != "public"
            || !(remote["media"]["workState"] == "details-under-review"
                || (remote["media"]["workState"] == "identified"
                    && remote["media"]["provisional"] == false))
            || !remote["verifiedProviders"]
                .as_array()
                .is_some_and(|v| v.iter().any(|p| p == "F95"))
            || !item.matches_page(&remote["media"]["title"], &remote["media"]["creator"])
            || (remote["status"] == "planning"
                && remote["statusChosen"] != true
                && row["played"] == true
                && row["localStatus"] == "playing")
        {
            continue;
        }
        if interests
            .get(&("F95".into(), thread.into()))
            .is_some_and(|card| {
                card["conflict"] == true
                    || card["trackingId"].as_str().is_some_and(|other| other != id)
            })
        {
            continue;
        }
        settled.insert(thread.to_owned());
    }
    settled
}

// "Needs details" is a catalog flag. An already verified source does not
// need another provider lookup just because some descriptive fields are empty.
fn needs_account_work(row: &Value, protected: bool, verified: usize) -> bool {
    if row["correctProfile"] == true {
        return true;
    }
    // A name, a pasted ID or a second catalog result cannot replace an
    // enrolled page. Only schedule work the protected writer can perform.
    // New, unbound installations still take the normal catalog-first path.
    protected && verified > 0 && row["copies"].as_u64() == Some(verified as u64)
        && row["sharedThread"] != true && row["thread"].is_string()
        && (row["addF95Source"] == true
            || (row["sourceConfirmed"] != true && row["needsDetails"] == true
                && row["legacyPage"] != true && row["pageState"] == "missing"
                && row["references"].as_array().is_some_and(Vec::is_empty)))
}

fn discovered_id(row: &Value) -> Option<&str> {
    let identity = &row["fileIdentity"];
    let thread = &row["thread"];
    let id = thread["id"].as_str()?;
    let title = identity["title"].as_str()?;
    // A tiny title alone cannot discriminate an acronym or common word.
    // A publisher credit or the stronger package path must establish it.
    let credited = identity["creator"].as_str().is_some_and(|left| {
        !left.trim().is_empty()
            && thread["creator"]
                .as_str()
                .is_some_and(|right| metadata::identity_key(left) == metadata::identity_key(right))
    });
    if (metadata::identity_key(title).chars().count() <= 4 && !credited)
        || row["reason"] != "file_title_match"
        || !row["failure"].is_null()
        || !f95_discovery::public_thread(id)
        || !row["recordedChoices"].as_array()?.is_empty()
        || row["queries"].as_array()?.is_empty()
        || row["queries"]
            .as_array()?
            .iter()
            .any(|q| q["limited"] == true)
        || link_evidence::classify_review(
            identity,
            thread["title"].as_str()?,
            thread["creator"].as_str()?,
            "file_title_match",
            true,
        ) != "corroborated"
        || row["candidates"].as_array()?.iter().any(|other| {
            other["id"] != id
                && other["title"].as_str().is_some_and(|v| {
                    link_evidence::title_matches(title, v)
                        && link_evidence::compatible_credit(
                            identity["creator"].as_str(),
                            other["creator"].as_str(),
                        )
                })
        })
    {
        return None;
    }
    Some(id)
}

#[derive(Default)]
struct VerificationBatch {
    cooldown_ms: i64,
    queue: Vec<(String, String)>,
    confirmed: usize,
    hold: Option<&'static str>,
}

#[derive(serde::Serialize)]
struct Candidate<'a> {
    row: &'a Value,
    fingerprint: String,
    package_name: bool,
    basis: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    launchers: Option<Value>,
    lookup: String,
    // An older approval for the same ID is restorable, but a new choice
    // or a launcher preference change invalidates an outstanding preview.
    context: String,
    binding: ownership::Binding,
}

impl Candidate<'_> {
    fn kind(&self) -> &'static str {
        if self.package_name {
            "package_name_match"
        } else {
            "file_title_match"
        }
    }
}

fn matches_listing(copies: &[Candidate<'_>], title: &Value, creator: &Value) -> bool {
    copies.iter().all(|copy| {
        let row = copy.row;
        if copy.package_name {
            if matches!(copy.basis, f95_discovery::declared::NAMED | f95_discovery::declared::ARTICLE) {
                let listing = &row["thread"];
                return listing["title"] == *title && listing["creator"] == *creator
                    && creator.as_str().is_some_and(|name| !name.trim().is_empty())
                    && (row["fileIdentity"]["creator"].is_null()
                        || row["fileIdentity"]["creator"] == *creator);
            }
            if copy.basis == package_match::unity_project::BASIS {
                return package_match::unity_project::provider_matches(&row["thread"], title, creator);
            }
            return package_match::provider_matches(&row["thread"], title, creator)
                && (copy.basis == "Package, launcher and listing"
                    || creator.as_str().is_some_and(|v| !v.trim().is_empty()));
        }
        title.as_str().is_some_and(|name| {
            link_evidence::title_matches(row["fileIdentity"]["title"].as_str().unwrap(), name)
        }) && link_evidence::compatible_credit(
            row["fileIdentity"]["creator"].as_str(),
            creator.as_str(),
        ) && link_evidence::compatible_credit(row["thread"]["creator"].as_str(), creator.as_str())
    })
}

impl Library {
    fn verified_files(&self, copies: &[Candidate<'_>]) -> bool {
        !copies.is_empty()
            && copies.iter().all(|copy| {
                self.package_unchanged(
                    copy.row["installation"].as_str().unwrap(),
                    &copy.fingerprint,
                    &copy.row["fileIdentity"],
                    None,
                )
                .unwrap_or(false)
            })
    }

    fn discovery_candidates<'a>(
        &self,
        rows: &'a [Value],
        scheduled: Option<&str>,
        origin: &str,
        owner: &str,
    ) -> Result<BTreeMap<&'a str, Vec<Candidate<'a>>>> {
        let mut grouped = BTreeMap::<&str, BTreeSet<&str>>::new();
        let mut owners = BTreeMap::<&str, BTreeSet<&str>>::new();
        for row in rows {
            if let Some(thread) = row["savedThread"]
                .as_str()
                .or_else(|| row["thread"]["id"].as_str())
            {
                let media = row["media"].as_str().unwrap();
                grouped.entry(media).or_default().insert(thread);
                owners.entry(thread).or_default().insert(media);
            }
        }
        let mut candidates = BTreeMap::<&str, Vec<Candidate<'_>>>::new();
        let catalogue = std::cell::OnceCell::new();
        let mut ownership = None;
        let mut eligible = self.db.prepare(
            "SELECT o.details,i.launcher,d.decision,i.version,
             json_array(
                (SELECT json_array(evidence,fingerprint,thread,reason,approved)
                   FROM desktop_link_candidate WHERE installation=i.id),
                (SELECT json_array(launcher,version,post_backup) FROM preference WHERE installation=i.id),
                (SELECT json_array(rating,status,progress) FROM personal WHERE media_id=i.media_id))
             FROM observation o
             JOIN installation i ON i.id=o.installation JOIN scan_state s ON s.path=i.root
             JOIN f95_lookup d ON d.installation=i.id
             WHERE i.id=? AND d.evidence=? AND i.available=1 AND s.state='complete'
             AND NOT EXISTS(SELECT 1 FROM f95_declined_match prior WHERE prior.installation=i.id AND prior.thread_id=?)
             AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id AND
                (c.evidence=d.evidence OR c.approved=0 OR json_extract(c.thread,'$.id') IS NOT json_extract(d.decision,'$.thread.id')))
             AND NOT EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=i.id AND
                (f.evidence=d.evidence OR json_extract(f.thread,'$.id') IS NOT json_extract(d.decision,'$.thread.id')))
             AND NOT EXISTS(SELECT 1 FROM installation_source t WHERE t.installation=i.id AND upper(t.provider)='F95' AND t.external_id IS NOT json_extract(d.decision,'$.thread.id'))"
        )?;
        for row in rows {
            let Some(id) = row["thread"]["id"].as_str() else {
                continue;
            };
            if scheduled.is_some_and(|thread| thread != id)
                || !matches!(
                    row["reason"].as_str(),
                    Some("file_title_match" | "filename_match")
                )
                || grouped[row["media"].as_str().unwrap()].len() != 1
            {
                continue;
            }
            let evidence = row["evidence"].as_str();
            let Some((raw, launcher, lookup, detected, context)) = eligible
                .query_row(params![row["installation"].as_str(), evidence, id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .optional()?
            else {
                continue;
            };
            // A search may finish between reading discovery and selecting
            // this installation. An ID alone cannot prove the same decision.
            let saved =
                serde_json::to_value(serde_json::from_str::<f95_discovery::Decision>(&lookup)?)?;
            let cached = row["_cacheProof"].is_string();
            if cached {
                if row["_cacheBefore"] != history_migration::digest(&lookup)?
                    || !saved["thread"].is_null()
                    || !matches!(
                        saved["reason"].as_str(),
                        Some("no_title_candidate" | "search_limited")
                    )
                {
                    continue;
                }
            } else if ["thread", "candidates", "queries", "reason", "failure"]
                .iter()
                .any(|k| saved[*k] != row[*k])
            {
                continue;
            }
            if ownership.is_none() {
                ownership = Some(ownership::Ownership::read(self, origin, owner)?);
            }
            let Some(binding) = ownership
                .as_ref()
                .unwrap()
                .binding(row["media"].as_str().unwrap(), id)
            else {
                continue;
            };
            let details: Value = serde_json::from_str(&raw)?;
            let package_name = cached || discovered_id(row).is_none();
            let mut basis = "Declared title and independent source";
            if package_name {
                // A package suggestion cannot decide which existing entry to
                // keep or whether two releases are interchangeable.
                // Never use an edited display version as a package signal.
                if (owners[id].len() != 1 && !binding.has_source())
                    || detected.as_deref() != row["version"].as_str()
                {
                    continue;
                }
                let Some(exe) = launcher
                    .as_deref()
                    .map(Path::new)
                    .or_else(|| package_match::paired_launcher(row, &details))
                else {
                    continue;
                };
                let Some(db) = catalogue.get_or_init(|| package_match::open(&self.home)) else {
                    continue;
                };
                let Some(reason) = package_match::eligible(row, &details, exe, db) else {
                    continue;
                };
                basis = reason;
            }
            let fingerprint = details["fingerprint"]
                .as_str()
                .or_else(|| details["linkFingerprint"].as_str().filter(|_| package_name));
            if let Some(fingerprint) = fingerprint.filter(|v| !v.is_empty()) {
                candidates.entry(id).or_default().push(Candidate {
                    row,
                    binding,
                    context: history_migration::digest(&context)?,
                    fingerprint: fingerprint.to_owned(),
                    package_name,
                    basis,
                    launchers: details["launchers"]
                        .as_array()
                        .filter(|files| files.len() > 1)
                        .map(|files| json!(files)),
                    lookup,
                });
            }
        }
        candidates.retain(|id, copies| {
            copies.sort_by_key(|copy| copy.row["installation"].as_str());
            // Distinct existing enrollments can keep independently confirmed
            // package IDs. A shared page is never picked by a title or ID alone.
            owners[id].len() == 1
                || copies.iter().all(|copy| {
                    let file = &copy.row["fileIdentity"];
                    let thread = &copy.row["thread"];
                    copy.binding.has_source() || (!copy.package_name
                        && copy.binding.page.is_some()
                        && file["creator"]
                            .as_str()
                            .is_some_and(|v| !v.trim().is_empty())
                        && thread["creator"]
                            .as_str()
                            .is_some_and(|v| !v.trim().is_empty()))
                })
        });
        Ok(candidates)
    }

    fn provider_hold(
        &self,
        origin: &str,
        owner: &str,
        id: &str,
        snapshot: &str,
    ) -> Result<Option<&'static str>> {
        let key = format!("discovery:{id}:{snapshot}");
        let held=self.db.query_row(
            "SELECT state FROM desktop_link_attempt WHERE origin=?1 AND account=?2 AND retry_at>?3
             AND ((identity=?4 AND state='mismatch') OR (identity=?5 AND state IN ('unavailable','no-match')))
             LIMIT 1",params![origin,owner,requests::now(),key,id],|r| r.get::<_,String>(0)).optional()?;
        Ok(held.map(|state| {
            if state == "mismatch" {
                "The provider returned a different title or developer. Review the ID."
            } else {
                "The last provider check was inconclusive. Try again later."
            }
        }))
    }

    // A provider's cached answer can contradict a locally plausible package.
    // Keep the cooldown independent of the ordinary write journal. A changed
    // decision, copy or account binding is eligible immediately.
    fn hold_mismatch(
        &self,
        account: &catalog::Account,
        id: &str,
        copies: &[Candidate<'_>],
    ) -> Result<()> {
        let key = format!("discovery:{id}:{}", history_migration::digest(&copies)?);
        self.journal(
            account,
            &key,
            "mismatch",
            "The provider returned a different title or developer. Review the ID.",
            requests::now() + 1800,
            None,
        )
    }

    fn ineligible_match(
        &self,
        origin: &str,
        owner: &str,
        id: &str,
        snapshot: &str,
        copies: &[Candidate<'_>],
    ) -> Result<Option<&'static str>> {
        if let Some(hold) = self.provider_hold(origin, owner, id, snapshot)? {
            return Ok(Some(hold));
        }
        Ok((!self.verified_files(copies))
            .then_some("The installed files changed or are unavailable. Check the folder first."))
    }

    // There is no remote call in this preview. The digest binds the active
    // account, original decision, launcher fingerprint, current page, tracking
    // revision, and the complete set of copies proposed for each F95 ID.
    pub(crate) fn pending_discovery_preview(&self, origin: &str, owner: &str) -> Result<Value> {
        let stamp = self.discovery_stamp()?;
        let discovery = self.review_discovery(origin, owner, true, None)?;
        let rows = discovery["rows"].as_array().unwrap();
        let by_thread = self.discovery_candidates(rows, None, origin, owner)?;
        let mut candidates = vec![];
        let mut holds = vec![];
        let mut total = 0;
        for (id, copies) in by_thread {
            let snapshot = history_migration::digest(&copies)?;
            let proposal = &copies[0].row["thread"];
            if let Some(reason) = self.ineligible_match(origin, owner, id, &snapshot, &copies)? {
                holds.push(json!({"thread":id,"title":proposal["title"],"reason":reason}));
                continue;
            }
            let installations = copies
                .iter()
                .map(|copy| {
                    json!({
                        "installation":copy.row["installation"],"media":copy.row["media"],
                        "page":copy.binding.page,"tracking":copy.binding.tracking,
                        "kind":copy.kind(),"basis":copy.basis,
                    })
                })
                .collect::<Vec<_>>();
            total += installations.len();
            candidates.push(
                json!({"thread":id,"snapshot":snapshot,"title":proposal["title"],
                "creator":proposal["creator"],"installations":installations}),
            );
        }
        ensure!(
            self.discovery_stamp()? == stamp,
            "Library changed during the preview. Refresh to check the current matches."
        );
        Ok(
            json!({"count":candidates.len(),"copies":total,"held":holds.len(),"holds":holds,
            "digest":history_migration::digest(&(origin,owner,&candidates))?,"candidates":candidates}),
        )
    }

    pub(super) fn discovery_stamp(&self) -> Result<(i64, u64)> {
        // SQLite data_version tracks other connections only. A sync on this
        // connection between plan and apply also invalidates its ownership.
        Ok((
            self.db.query_row("PRAGMA data_version", [], |r| r.get(0))?,
            self.db.total_changes(),
        ))
    }

    // A slow exact lookup runs without a write lock. Rebuild a changed
    // snapshot outside the lock, then commit all eligible copies together.
    fn confirm_discovery(
        &self,
        origin: &str,
        owner: &str,
        id: &str,
        copies: &[Candidate<'_>],
        mut stamp: (i64, u64),
        receipt: Option<&str>,
    ) -> Result<usize> {
        if self.discovery_stamp()? != stamp || copies.iter().any(|copy| copy.package_name) {
            stamp = self.discovery_stamp()?;
            let discovery = self.review_discovery(origin, owner, receipt.is_some(), Some(id))?;
            let rows = discovery["rows"].as_array().unwrap();
            let current = self.discovery_candidates(rows, Some(id), origin, owner)?;
            let Some(group) = current.get(id) else {
                return Ok(0);
            };
            if history_migration::digest(group)? != history_migration::digest(&copies)? {
                return Ok(0);
            }
        }
        let tx = crate::database::writer(&self.db, "confirm_pending")?;
        if stamp != self.discovery_stamp()? {
            return Ok(0);
        }
        if !self.reservation_permits(origin, owner, id, receipt)? {
            return Ok(0);
        }
        let mut changes = vec![];
        for copy in copies {
            if receipt.is_some() {
                changes.push(safe_review::previous(&tx, copy)?);
            }
            let row = copy.row;
            let installation = row["installation"].as_str().unwrap();
            let evidence = row["evidence"].as_str().unwrap();
            let thread = row["thread"].to_string();
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO f95_confirmation(installation,evidence,thread)
                 SELECT d.installation,d.evidence,? FROM f95_lookup d
                 JOIN observation o ON o.installation=d.installation
                 JOIN installation i ON i.id=d.installation
                 WHERE d.installation=? AND d.evidence=?
                 AND (json_extract(d.decision,'$.thread.id')=? OR (? AND json_extract(d.decision,'$.thread') IS NULL))
                 AND d.decision=? AND i.media_id=?
                 AND coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'))=? AND i.available=1
                 AND EXISTS(SELECT 1 FROM scan_state s WHERE s.path=i.root AND s.state='complete')
                 AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id AND
                     (c.evidence=d.evidence OR c.approved=0 OR json_extract(c.thread,'$.id') IS NOT ?))
                 AND NOT EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=i.id AND json_extract(f.thread,'$.id') IS NOT ?)
                 AND NOT EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id AND upper(p.provider)='F95')",
                params![thread,installation,evidence,id,receipt.is_some() && row["_cacheProof"].is_string(),
                    copy.lookup,row["media"].as_str(),copy.fingerprint,id,id])?;
            if inserted != 1 {
                return Ok(0);
            }
            let saved = tx.execute(
                "INSERT INTO desktop_link_candidate VALUES(?,?,?,?,?,1)
                 ON CONFLICT(installation) DO UPDATE SET evidence=excluded.evidence,
                    fingerprint=excluded.fingerprint,thread=excluded.thread,reason=excluded.reason
                 WHERE approved=1 AND json_extract(thread,'$.id')=json_extract(excluded.thread,'$.id')",
                params![installation, evidence, copy.fingerprint, thread, copy.kind()],
            )?;
            if saved != 1 {
                return Ok(0);
            }
        }
        if let Some(receipt) = receipt {
            let saved = tx.execute(
                "UPDATE desktop_safe_match SET state='linked',changes=?,retry_at=0
                 WHERE receipt=? AND origin=? AND owner=? AND thread=? AND snapshot=? AND state='pending'",
                params![json!(changes).to_string(), receipt, origin, owner, id, history_migration::digest(&copies)?],
            )?;
            ensure!(saved == 1, "This match review changed. Open it again.");
        }
        tx.commit()?;
        Ok(copies.len())
    }

    // Confirm a declared title or corroborated game package against an
    // independent owner page or an exact provider lookup.
    // Never send the search text, installation path or fingerprint to OmniList.
    fn corroborate_discoveries(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        scheduled: Option<(&str, &str)>,
        receipt: Option<&str>,
    ) -> Result<VerificationBatch> {
        let stamp = self.discovery_stamp()?;
        let discovery = self.review_discovery(
            account.origin.as_str(),
            &account.id,
            receipt.is_some(),
            scheduled.map(|(id, _)| id),
        )?;
        let rows = discovery["rows"].as_array().unwrap();
        let mut candidates = self.discovery_candidates(
            rows,
            scheduled.map(|(id, _)| id),
            account.origin.as_str(),
            &account.id,
        )?;
        // Only work queued by the previous completed batch can run alongside
        // the next search. Its live rows can still change during reconciliation.
        if let Some((thread, snapshot)) = scheduled {
            if let Some(copies) = candidates.get(thread) {
                if history_migration::digest(copies)? != snapshot {
                    candidates.remove(thread);
                }
            }
        }
        for id in self.reserved_ids(account.origin.as_str(), &account.id, receipt)? {
            candidates.remove(id.as_str());
        }
        let mut batch = VerificationBatch::default();
        // A changed package or a known mismatch cannot consume a provider
        // slot. Check files a second time after any slow remote lookup.
        for id in candidates.keys().copied().collect::<Vec<_>>() {
            let copies = &candidates[id];
            if let Some(reason) = self.ineligible_match(
                account.origin.as_str(),
                &account.id,
                id,
                &history_migration::digest(copies)?,
                copies,
            )? {
                batch.hold = Some(reason);
                candidates.remove(id);
            }
        }
        let ids = candidates.keys().copied().collect::<Vec<_>>();
        let pages = exact_pages(client, account, &ids)?;
        // Persist this one clock in milliseconds. Rounding each 3 s provider
        // slot up to a whole second adds almost a second to every game.
        let now_ms = || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64
        };
        let mut delay = self.link_attempt(account, "f95:pace-ms")?["retryAt"]
            .as_i64()
            .filter(|&until| until > now_ms())
            .unwrap_or(0);
        let mut spent = false;
        for (id, copies) in candidates {
            let matches = |title: &Value, creator: &Value| matches_listing(&copies, title, creator);
            let page = &pages[id];
            if !copies.iter().all(|copy| copy.binding.permits(page)) {
                batch.hold = Some("The account page or list entry changed.");
                continue;
            }
            match page["state"].as_str() {
                Some("tracked" | "available") if matches(&page["title"], &page["creator"]) => {}
                Some("missing") => {
                    let last = self.link_attempt(account, id)?;
                    if last["state"] == "conflict" || last["expected"].is_object() {
                        batch.hold = Some("An earlier account change needs review.");
                        continue;
                    }
                    if let Some((title, creator)) = cached_identity(page, id) {
                        if !matches(title, creator) {
                            self.hold_mismatch(account, id, &copies)?;
                            batch.hold = Some("The provider's title or developer does not match.");
                            continue;
                        }
                        self.clear_attempt(account, id)?;
                    } else {
                        let wait = last["retryAt"].as_i64().unwrap_or(0).saturating_mul(1000);
                        // An unavailable page must not starve the rest of the queue.
                        // A real Retry-After applies across the provider. A single
                        // no-match is held for this ID only.
                        if wait > now_ms()
                            && (last["state"] == "unavailable" || last["state"] == "no-match")
                        {
                            batch.hold = Some(
                                "A recent lookup could not verify this game. Try again later.",
                            );
                            continue;
                        }
                        if spent || delay.max(wait) > now_ms() {
                            delay = delay.max(wait);
                            batch
                                .queue
                                .push((id.to_owned(), history_migration::digest(&copies)?));
                            continue;
                        }
                        // One new ID per provider slot. Existing shared pages above
                        // never spend a slot. Release the account lock while waiting.
                        spent = true;
                        delay = now_ms() + 3200;
                        if let Some((state, reason, retry)) =
                            self.check_provider(client, account, id, matches)?
                        {
                            if retry > requests::now() {
                                batch
                                    .queue
                                    .push((id.to_owned(), history_migration::digest(&copies)?));
                                delay = delay.max(retry.saturating_mul(1000));
                            }
                            self.journal(account, "f95:pace-ms", "waiting", "", delay, None)?;
                            let (state, retry) = if state == "no-match" {
                                (state, requests::now() + 1800)
                            } else if state == "deferred" && retry <= requests::now() {
                                ("unavailable", requests::now() + 1800)
                            } else {
                                (state, retry)
                            };
                            self.journal(account, id, state, &reason, retry, None)?;
                            batch.hold = Some("F95 has not verified this title and developer.");
                            continue;
                        }
                        self.journal(account, "f95:pace-ms", "waiting", "", delay, None)?;
                        self.clear_attempt(account, id)?;
                    }
                }
                _ => {
                    self.hold_mismatch(account, id, &copies)?;
                    batch.hold = Some("The account page does not match this title and developer.");
                    continue;
                }
            }
            if self.verified_files(&copies) {
                batch.confirmed += self.confirm_discovery(
                    account.origin.as_str(),
                    &account.id,
                    id,
                    &copies,
                    stamp,
                    receipt,
                )?;
            } else {
                batch.hold =
                    Some("The installed files changed or are unavailable. Check the folder first.");
            }
        }
        batch.cooldown_ms = delay;
        Ok(batch)
    }

    pub(in crate::desktop_scope) fn confirm_pending_links(
        &self,
        thread: &str,
        snapshot: &str,
    ) -> Result<Value> {
        ensure!(
            f95_discovery::public_thread(thread) && snapshot.len() == 64,
            "Invalid pending game."
        );
        catalog::with_account(&self.home, |client, account| {
            let batch =
                self.corroborate_discoveries(client, account, Some((thread, snapshot)), None)?;
            Ok(
                json!({"retryAt":batch.cooldown_ms as f64 / 1000.0,"repeat":!batch.queue.is_empty(),"confirmed":batch.confirmed}),
            )
        })
    }

    pub(in crate::desktop_scope) fn initial_links(&mut self) -> Result<Value> {
        let (batch, protected) = catalog::with_account(&self.home, |client, account| {
            device_link::confirm_active(client, account)?;
            let capabilities = catalog::saved_work(client, account)?;
            if capabilities["gameEnrollment"] != true {
                anyhow::bail!("Game linking is unavailable on this Website.");
            }
            let batch = self.corroborate_discoveries(client, account, None, None)?;
            Ok((batch, installed::supports_enrichment(&capabilities)))
        })?;
        let pending = batch.queue.len();
        let delay = if pending > 0 {
            batch.cooldown_ms.saturating_add(999) / 1000
        } else {
            0
        };
        let sync = self.sync_desktop(false)?;
        // Queue construction reads the current account scope. Do this outside the account lock.
        let searches = self.f95_queue(false)?.len();
        let search_resume = self.f95_search_resume_at()?;
        let mut local = self.local_links(None)?;
        catalog::with_account(&self.home, |client, account| {
            self.attach_account(client, account, &mut local, AccountCheck::AutomaticPlan)?;
            let mut picks = Vec::new();
            let mut pages = Vec::new();
            let mut needs_details = 0;
            let mut installed = 0;
            let mut linked = 0;
            let choices=self.page_selections(account)?;
            let mut retry_at = delay.max(search_resume);
            for item in local {
                let row = &item.row;
                if row["copies"].as_u64().unwrap_or(0) == 0 {
                    continue;
                }
                installed += 1;
                if row["linked"] == true {
                    linked += 1;
                    let unfinished = row["needsDetails"] == true;
                    if unfinished {
                        needs_details += 1;
                    }
                    if !needs_account_work(row, protected, item.checked.len()) ||
                        (row["correctProfile"]!=true && choices.contains_key(item.media())) {
                        continue;
                    }
                }
                let wait = row["retryAt"].as_i64().unwrap_or(0);
                if wait > requests::now() {
                    retry_at = retry_at.max(wait);
                }
                if !self.scanned_work(row) {
                    continue;
                }
                // A rate-limited exact verification is still pending.
                if row["linked"] != true
                    && pending > 0
                    && row["installs"].as_array().is_some_and(|copies| {
                        copies.iter().any(|copy| {
                            copy["choices"].as_array().is_some_and(|choices| {
                                choices.iter().any(|choice| {
                                    batch.queue.iter().any(|(id, _)| choice["id"] == *id)
                                })
                            })
                        })
                    })
                {
                    continue;
                }
                pages.push(item.media().to_string());
                if row["linked"] != true
                    && row["ready"] == true
                    && row["approval"].is_string()
                    && !(delay > requests::now() && row["pageState"] == "missing")
                {
                    picks.push(json!({"media":item.media(),"approval":row["approval"]}));
                }
            }
            Ok(
                json!({"installed":installed,"linked":linked,"picks":picks,"pages":pages,"needsDetails":needs_details,"retryAt":retry_at,
                "inventory":sync["inventory"],"search":searches>0,"searches":searches,"confirmations":pending,"confirmationQueue":batch.queue,"confirmationAt":batch.cooldown_ms as f64 / 1000.0}),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unverified_manual_reference_does_not_prove_a_public_identity() {
        let mut local = Local {
            row: json!({"installs":[{"installation":"one","declaredTitle":"Open Garden",
                "confirmed":true,"current":true,"creator":"Garden Works"}]}),
            body: Value::Null, checked: vec![],
        };
        let title=json!("Open Garden");
        let developer=json!("Garden Works");
        assert!(local.matches_page(&title,&developer));
        assert!(!local.matches_page(&json!("Open Garden 2"), &developer));
        assert!(!local.matches_page(&title,&json!("Other Studio")));
        local.checked.push(Check {
            install: "two".into(),fingerprint: "test".into(),bundled:false,package_name:false,
            identity:json!({"title":"Open Garden"}),hint:Value::Null,
        });
        local.row["installs"][0]["declaredTitle"]=Value::Null;
        assert!(!local.matches_page(&title,&developer));
    }

    #[test]
    fn automatic_plan_reuses_only_unambiguous_synced_f95_bindings() {
        let page = json!({"savedWorkRevision":1,"visibility":"public","verifiedProviders":["F95"],
            "status":"planning","media":{"id":"page","workState":"identified","title":"Open Garden",
            "provisional":false,"externalRefs":[{"provider":"F95","domain":"GAME","externalId":"1234"}]}});
        let mut local = Local {
            row: json!({"entity":"page","thread":"1234","copies":1,"references":[],"hold":"","identify":false}),
            body: Value::Null,
            checked: vec![Check {
                install: "build".into(),
                fingerprint: "abc".into(),
                bundled: false,
                package_name: false,
                identity: json!({"creator":"Garden Works","title":"Open Garden"}),
                hint: json!({"creator":"Garden Works","id":"1234"}),
            }],
        };
        let owner = vec![("track".into(), 2, page.clone())];
        let one = |item: &Local, synced: &[(String, u64, Value)]| {
            settled_threads(
                std::slice::from_ref(item),
                synced,
                &BTreeMap::new(),
                &BTreeSet::new(),
            )
        };
        assert_eq!(one(&local, &owner), BTreeSet::from(["1234".to_string()]));
        let mut incomplete = page.clone();
        incomplete["media"]["workState"] = json!("details-under-review");
        assert_eq!(
            one(&local, &[("track".into(), 2, incomplete.clone())]),
            BTreeSet::from(["1234".to_string()])
        );
        incomplete["verifiedProviders"] = json!([]);
        assert!(one(&local, &[("track".into(), 2, incomplete)]).is_empty());
        assert!(one(&local, &[]).is_empty());
        let mut dupe = page.clone();
        dupe["media"]["id"] = json!("other");
        assert!(one(&local, &[owner[0].clone(), ("other".into(), 1, dupe)]).is_empty());
        for (pointer, alternative) in [
            ("/visibility", json!("private")),
            ("/media/workState", json!("unverified")),
            ("/media/provisional", json!(true)),
            ("/verifiedProviders", json!(["VNDB"])),
            ("/media/externalRefs/0/externalId", json!("1235")),
            ("/media/id", json!("other")),
            ("/media/title", json!("Open Garden Deluxe")),
            ("/savedWorkRevision", json!(0)),
        ] {
            let mut changed = page.clone();
            *changed.pointer_mut(pointer).unwrap() = alternative;
            assert!(
                one(&local, &[("track".into(), 2, changed)]).is_empty(),
                "{pointer}"
            );
        }
        let slice = std::slice::from_ref(&local);
        let conflict = BTreeMap::from([(("F95".into(), "1234".into()), json!({"conflict":true}))]);
        assert!(settled_threads(slice, &owner, &conflict, &BTreeSet::new()).is_empty());
        assert!(settled_threads(
            slice,
            &owner,
            &BTreeMap::new(),
            &BTreeSet::from(["1234".into()])
        )
        .is_empty());
        local.row["copies"] = json!(2);
        assert!(one(&local, &owner).is_empty());
        local.row["copies"] = json!(1);
        local.row["played"] = json!(true);
        local.row["localStatus"] = json!("playing");
        assert!(one(&local, &owner).is_empty());
        let mut chosen = page;
        chosen["statusChosen"] = json!(true);
        assert_eq!(one(&local, &[("track".into(), 2, chosen)]).len(), 1);
    }

    #[test]
    fn confirmed_incomplete_pages_count_as_needing_details_without_repeating_provider_work() {
        let mut row = json!({"thread":"1234","sourceConfirmed":true,
            "needsDetails":true,"references":[],"copies":1,"pageState":"missing"});
        assert!(!needs_account_work(&row, true, 1));
        assert_eq!(row["needsDetails"], true);
        row["correctProfile"] = json!(true);
        assert!(needs_account_work(&row, false, 0));
        row["correctProfile"] = json!(false);
        row["addF95Source"] = json!(true);
        assert!(needs_account_work(&row, true, 1));
        row["addF95Source"] = json!(false);
        row["sourceConfirmed"] = json!(false);
        assert!(needs_account_work(&row, true, 1));
        assert!(!needs_account_work(&row, false, 1));
        assert!(!needs_account_work(&row, true, 0));
        for (field,changed) in [
            ("copies",json!(2)), ("thread",Value::Null), ("pageState",json!("tracked")),
            ("references",json!(["VNDB v100"])), ("sharedThread",json!(true)),
            ("legacyPage",json!(true))
        ] {
            let mut altered=row.clone();
            altered[field]=changed;
            assert!(!needs_account_work(&altered, true, 1),"{field}");
        }
    }

    #[test]
    fn a_second_source_requires_all_copies_and_an_existing_verified_page() {
        let mut remote = json!({"savedWorkRevision":1,"visibility":"public","verifiedProviders":["VNDB"],
            "media":{"id":"page","workState":"identified","title":"Open Garden","provisional":false,
                "externalRefs":[{"provider":"VNDB","domain":"GAME","externalId":"v100"}]}});
        let mut local = Local {
            row: json!({"entity":"page","thread":"1234","copies":1,"references":[],"hold":"","identify":false}),
            body: Value::Null,
            checked: vec![Check {
                install: "build".into(),
                fingerprint: "abc".into(),
                bundled: false,
                package_name: false,
                identity: json!({"creator":"Garden Works","title":"Open Garden"}),
                hint: json!({"creator":"Garden Works","id":"1234"}),
            }],
        };
        assert_eq!(local.additional_f95(&remote), Some("1234"));
        local.row["copies"] = json!(2);
        assert_eq!(local.additional_f95(&remote), None);
        local.row["copies"] = json!(1);
        local.checked[0].hint["creator"] = json!("Other Studio");
        assert_eq!(local.additional_f95(&remote), None);
        local.checked[0].hint["creator"] = json!("Garden Works");
        for (field, value) in [
            ("visibility", json!("private")),
            ("verifiedProviders", json!([])),
            ("verifiedProviders", json!(["VNDB", "F95"])),
        ] {
            let mut changed = remote.clone();
            changed[field] = value;
            assert_eq!(local.additional_f95(&changed), None);
        }
        remote["media"]["id"] = json!("different-page");
        assert_eq!(local.additional_f95(&remote), None);
    }

    #[test]
    fn startup_discovery_requires_one_completed_package_match() {
        let mut row = json!({"reason":"file_title_match","recordedChoices":[],"queries":[{"limited":false}],
            "thread":{"id":"10555","title":"Starlit Garden","creator":"Studio"},
            "fileIdentity":{"title":"Starlit Garden","creator":"Studio","conflictingTitles":[]},
            "candidates":[]});
        assert_eq!(discovered_id(&row), Some("10555"));
        for reason in [
            "filename_match",
            "competing_threads",
            "search_limited",
            "lookup_incomplete",
        ] {
            row["reason"] = json!(reason);
            assert_eq!(discovered_id(&row), None);
        }
        row["reason"] = json!("file_title_match");
        row["candidates"] = json!([{"id":"10556","title":"Starlit Garden","creator":"Studio"}]);
        assert_eq!(discovered_id(&row), None);
        row["candidates"] = json!([]);
        row["fileIdentity"]["creator"] = json!("Other Studio");
        assert_eq!(discovered_id(&row), None);
        row["fileIdentity"]["creator"] = json!("Studio");
        row["queries"][0]["limited"] = json!(true);
        assert_eq!(discovered_id(&row), None);
        row["queries"][0]["limited"] = json!(false);
        row["fileIdentity"]["title"] = json!("ABC");
        row["thread"]["title"] = json!("ABC");
        row["fileIdentity"]["creator"] = Value::Null;
        assert_eq!(discovered_id(&row), None);
    }
}
