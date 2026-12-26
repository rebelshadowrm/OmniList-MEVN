//! Existing account pages are distinct from the installations they describe.
//! Preview and receipt reads never create a page, reassign tracking, or run a
//! package. All the provider and enrollment checks run again for each commit.
use super::*;
mod project;

pub(super) fn supported(capabilities: &Value) -> bool {
    let pages = &capabilities["installedGamePages"];
    pages["revision"] == 1
        && pages["profileEntries"] == true
        && pages["enrichInPlace"] == true
        && pages["undoEnrichment"] == true
}

pub(super) fn public_match(library: &Library, work: &Local, page_title: &Value) -> Result<Value> {
    let hint = &work.checked.first().context("No verified package.")?.hint;
    let title = hint["title"]
        .as_str()
        .context("Missing provider title.")?
        .trim();
    let developer = hint["creator"]
        .as_str()
        .context("Missing provider credit.")?
        .trim();
    ensure!(
        title.chars().count() <= 500
            && developer.chars().count() <= 160
            && [title, developer].iter().all(|v| !v.is_empty()
                && catalog_resolve::display_text(v)
                && (!v.contains('/') || (work.row["manual"] == true && *v == developer &&
                    !v.starts_with('/') && !v.contains("//") && !v.contains(':')))
                && !v.contains(['\\', '<', '>', '@'])
                && !v.contains("://")),
        "Review the provider title and developer."
    );
    // Only these two *public listing* fields, the same opaque enrollment key
    // and the account page id cross the network. All copy proofs stay local.
    let mut proof = json!({"pageId":work.row["entity"],"localKey":installed_page(work)["media"]["localKey"],
        "title":title,"developer":developer});
    if work.row["manual"] == true {
        return Ok(proof);
    }
    let key = metadata::identity_key(title);
    if let Some(alias) = project::Alias::for_page(title, page_title)
        .filter(|_| work.checked.iter().any(|copy| copy.package_name))
    {
        alias.verify(library, work, page_title)?;
        proof["projectAlias"] = json!(true);
    } else if !key.is_empty()
        && work.checked.iter().all(|copy| {
            copy.package_name
                && (copy.identity["hints"].as_array().is_some_and(|hints| {
                    hints
                        .iter()
                        .any(|v| v.as_str().is_some_and(|s| metadata::identity_key(s) == key))
                }) || declared_decimal(work, copy, title))
        })
    {
        proof["projectAlias"] = json!(true);
    }
    Ok(proof)
}

// The package resolver already verified the stamped project, launcher,
// unique provider listing and two literal declarations. Check that these
// still agree before attesting the public alias. Never send the local
// version, launcher, project identifier or any file contents.
fn declared_decimal(work: &Local, copy: &Check, title: &str) -> bool {
    let Some(local) = copy.identity["title"].as_str() else {
        return false;
    };
    let Some((name, decimal)) = local.rsplit_once(" .") else {
        return false;
    };
    name == title
        && title.contains(' ')
        && title.replace(' ', "").len() >= 10
        && (2..=4).contains(&decimal.len())
        && decimal.bytes().all(|b| b.is_ascii_digit())
        && matches!(
            copy.identity["source"].as_str(),
            Some("literal config.name" | "RPA options.rpy config.name")
        )
        && work.row["installs"].as_array().is_some_and(|rows| {
            rows.iter().any(|r| {
                r["installation"] == copy.install
                    && r["current"] == true
                    && r["engine"] == "Ren'Py"
                    && r["declaredTitle"] == local
                    && r["version"] == local
            })
        })
}

type Binding = (String, u64, Value);

fn proposal(
    account: &catalog::Account,
    work: &Local,
    binding: &Binding,
    id: &str,
    title: &Value,
    developer: &Value,
) -> Result<Value> {
    let (tracking, revision, page) = binding;
    let row = &work.row;
    let mut installs = row["installs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| (&i["installation"], &i["evidence"]))
        .collect::<Vec<_>>();
    installs.sort_by_key(|(id, _)| id.as_str());
    // A proposal may become a confirmation during the same click. Bind its
    // stable evidence, scope, title and revision, never the transient reason.
    let approval = history_migration::digest(&(
        "fill-existing",
        account.origin.as_str(),
        &account.id,
        &work.row["media"],
        &work.row["entity"],
        tracking,
        revision,
        &page["media"]["title"],
        id,
        title,
        developer,
        installs,
    ))?;
    Ok(
        json!({"media":row["media"],"title":page["media"]["title"],"providerTitle":title,
        "id":id,"approval":approval,"copies":row["copies"],"developer":developer,
        "manual":row["manual"]==true}),
    )
}

pub(super) fn original(binding: &Binding, work: &Local) -> bool {
    let (_, revision, value) = binding;
    *revision > 0
        && value["savedWorkRevision"] == 1
        && value["visibility"] == "public"
        && value["media"]["provisional"] == false
        && value["media"]["id"] == work.row["entity"]
        && ((value["media"]["workState"] == "details-under-review"
            && value["media"]["externalRefs"]
                .as_array()
                .is_some_and(Vec::is_empty)
            && value["verifiedProviders"]
                .as_array()
                .is_some_and(Vec::is_empty))
            || work.additional_f95(value).is_some())
}

fn receipt_key(account: &catalog::Account, row: &Value) -> Result<String> {
    history_migration::digest(&("page-undo", account.origin.as_str(), &account.id, row))
}

fn recent(client: &Client, account: &mut catalog::Account) -> Result<Vec<Value>> {
    let mut entries = Vec::new();
    let mut before: Option<String> = None;
    loop {
        crate::update_barrier::checkpoint()?;
        let answer = requests::read(client, account, &Cell::new(true), |c, a| {
            let mut url = a
                .origin
                .join("api/companion/v1/installed-game-enrichments")?;
            if let Some(cursor) = &before {
                url.query_pairs_mut().append_pair("before", cursor);
            }
            Ok(c.get(url).bearer_auth(&a.access).send()?)
        })?;
        let rows = answer["entries"]
            .as_array()
            .context("Missing page history.")?;
        ensure!(
            answer["revision"] == 1 && answer["ownerId"] == account.id && rows.len() <= 2500,
            "The page history belongs to another account or is incomplete."
        );
        for entry in rows {
            for name in ["mediaId", "trackingId"] {
                catalog::entity_id(entry[name].as_str().context("Missing page receipt id.")?)?;
            }
            ensure!(
                entry["receipt"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 128)
                    && entry["trackingRevision"].as_u64().is_some_and(|v| v > 0)
                    && matches!(entry["provider"].as_str(), Some("F95" | "VNDB"))
                    && catalog_resolve::valid_id(
                        entry["provider"].as_str().unwrap(),
                        entry["externalId"].as_str().unwrap_or_default()
                    ),
                "Invalid page update receipt."
            );
        }
        entries.extend(rows.iter().cloned());
        let Some(cursor) = answer["before"].as_str() else {
            break;
        };
        catalog::entity_id(cursor)?;
        ensure!(
            !rows.is_empty()
                && before.as_deref().is_none_or(|last| last > cursor)
                && entries.len() <= 10000,
            "Unexpected page history cursor."
        );
        before = Some(cursor.to_owned());
    }
    Ok(entries)
}

impl Library {
    // The preview may be interrupted after confirming copies, including by
    // a restart. Keep the owner's whole selection separate from background
    // matching. A checked page still needs its fresh, explicit proof to save.
    pub(in crate::desktop_scope) fn hold_reviewed_pages(
        &self,
        pages: &[PageHold],
    ) -> Result<Value> {
        ensure!(
            self.scoped && !pages.is_empty() && pages.len() <= 5000,
            "Select the current game pages first."
        );
        let (origin, owner) =
            catalog::review_scope(&self.home).context("Sign in to choose game pages.")?;
        let mut distinct = BTreeSet::new();
        let tx = database::writer(&self.db, "page_choices")?;
        for page in pages {
            ensure!(
                !page.media.is_empty() && page.media.len() <= 256 && distinct.insert(&page.media),
                "Select each game only once."
            );
            let live:bool=tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_enrollment e JOIN desktop_account_media d USING(media)
                  JOIN companion_change c ON c.resource=e.entity WHERE e.media=? AND c.origin=? AND c.account=?
                  AND c.kind='tracking' AND json_extract(c.value,'$.media.id')=d.entity)",
                params![page.media,origin,owner],|r|r.get(0))?;
            ensure!(live, "An account page changed. Review the game again.");
            tx.execute("INSERT INTO desktop_link_attempt VALUES(?,?,?,?,?,0,NULL,NULL)
                ON CONFLICT(origin,account,identity) DO UPDATE SET state=excluded.state,message=excluded.message",
                params![origin,owner,format!("choice:{}",page.media),
                    if page.selected {"page-selected"} else {"page-deferred"},
                    "You reserved this game for page review."])?;
        }
        tx.commit()?;
        Ok(json!({"held":pages.len()}))
    }

    pub(in crate::desktop_scope) fn page_selections(
        &self,
        account: &catalog::Account,
    ) -> Result<BTreeMap<String, bool>> {
        let mut query=self.db.prepare(
            "SELECT substr(identity,8),state='page-deferred' FROM desktop_link_attempt
             WHERE origin=? AND account=? AND state IN ('page-selected','page-deferred') AND identity LIKE 'choice:%'")?;
        let rows = query.query_map(params![account.origin.as_str(), account.id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn checked_page(
        &self,
        account: &catalog::Account,
        work: &Local,
        current: Option<&Binding>,
    ) -> Result<Value> {
        let (Some(binding), Some(id), Some(first)) = (current, work.thread(), work.checked.first())
        else {
            return Ok(Value::Null);
        };
        if !original(binding, work)
            || work.row["sharedThread"] == true
            || work.row["hold"] != ""
            || work.row["identify"] == true
            || work.row["copies"].as_u64() != Some(work.checked.len() as u64)
            || work.checked.iter().any(|c| {
                c.hint["id"] != id
                    || c.hint["title"] != first.hint["title"]
                    || c.hint["creator"] != first.hint["creator"]
            })
            || (work.additional_f95(&binding.2).is_none() && public_match(self, work, &binding.2["media"]["title"]).is_err())
            || !self.scanned_work(&work.row)
        {
            return Ok(Value::Null);
        }
        let (tracking, _, _) = binding;
        let hold = self.link_attempt(account, id)?;
        if work.blocked_by_conflict(&hold)
            || hold["expected"].is_object()
            || hold["key"].is_string()
            || self.link_attempt(account, &format!("page:{tracking}:{id}"))?["state"] == "conflict"
        {
            return Ok(Value::Null);
        }
        let safe:bool=self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_enrollment e JOIN desktop_account_media d USING(media)
                WHERE e.media=?1 AND e.entity=?2 AND d.entity=?3)
                AND NOT EXISTS(SELECT 1 FROM installation i JOIN decision x ON x.installation=i.id WHERE i.media_id=?1)
                AND NOT EXISTS(SELECT 1 FROM desktop_history_migration h WHERE h.media=?1 AND h.verified_revision IS NULL)",
            params![work.media(),tracking,work.row["entity"].as_str()], |r|r.get(0))?;
        if !safe {
            return Ok(Value::Null);
        }
        // A page preview can cover hundreds of works. Read only its own
        // claim rather than parsing every private interest once per title.
        let claim: Option<String> = self.db.query_row(
            "SELECT value FROM companion_interest JOIN companion_interest_coverage USING(origin,account)
             WHERE origin=? AND account=? AND complete=1 AND provider='F95' AND external_id=?",
            params![account.origin.as_str(),account.id,id],|r|r.get(0)).optional()?;
        if let Some(card) = claim {
            let card: Value = serde_json::from_str(&card)?;
            if card["conflict"] == true
                || card["trackingId"].as_str().is_some_and(|t| t != tracking)
            {
                return Ok(Value::Null);
            }
        }
        proposal(
            account,
            work,
            binding,
            id,
            &first.hint["title"],
            &first.hint["creator"],
        )
    }

    pub(super) fn reconciliation_proposal(
        &self, account: &catalog::Account, work: &Local, binding: &Binding, page: &Value,
    ) -> Result<Value> {
        let Some(target) = canonical_target(work, page) else {
            return Ok(Value::Null);
        };
        if !original(binding, work) || !self.scanned_work(&work.row)
            || !binding.2["media"]["externalRefs"].as_array().is_some_and(Vec::is_empty)
        {
            return Ok(Value::Null);
        }
        let mut choice = proposal(account, work, binding, work.thread().unwrap(),
            &page["providerTitle"], &page["creator"])?;
        choice["approval"] = json!(history_migration::digest(&(&choice["approval"], &target))?);
        choice["canonicalPage"] = target;
        Ok(choice)
    }

    fn page_preview(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        works: Vec<Local>,
        pending: Value,
        reconcile: bool,
    ) -> Result<Value> {
        let owner = self.desktop_tracking(account)?;
        let mut by_page = BTreeMap::new();
        for binding in &owner {
            if let Some(id) = binding.2["media"]["id"].as_str() {
                by_page
                    .entry(id)
                    .and_modify(|v| *v = None)
                    .or_insert(Some(binding));
            }
        }
        let mut promised = BTreeMap::new();
        let mut blocked = BTreeSet::new();
        for group in pending["candidates"].as_array().into_iter().flatten() {
            let Some(copies) = group["installations"].as_array() else {
                continue;
            };
            let media = copies
                .iter()
                .filter_map(|v| v["media"].as_str())
                .collect::<BTreeSet<_>>();
            if media.len() != 1 {
                blocked.extend(media);
                continue;
            }
            promised.insert(*media.first().unwrap(), group);
        }
        let threads = works.iter().filter(|work| {
            work.row["entity"].as_str().and_then(|id| by_page.get(id).copied().flatten())
                .is_some_and(|binding| original(binding, work))
        }).filter_map(Local::thread).collect::<BTreeSet<_>>();
        let mut exact = if reconcile {
            exact_pages(client, account, &threads.into_iter().collect::<Vec<_>>())?
        } else {
            BTreeMap::new()
        };
        let mut candidates = Vec::new();
        for work in &works {
            let Some(id) = work.row["entity"].as_str() else {
                continue;
            };
            let Some(&Some(binding)) = by_page.get(id) else {
                continue;
            };
            if !original(binding, work) {
                continue;
            }
            if let Some(page) = work.thread().and_then(|thread| exact.get(thread)) {
                let entry = self.reconciliation_proposal(account, work, binding, page)?;
                if !entry.is_null() {
                    candidates.push(entry);
                    continue;
                }
            }
            if work.row["sharedThread"] == true {
                blocked.insert(work.media());
                continue;
            }
            if let Some(group) = promised.get(work.media()) {
                let copies = group["installations"].as_array().unwrap();
                if work.row["copies"].as_u64() != Some(copies.len() as u64)
                    || !copies
                        .iter()
                        .all(|c| c["page"] == id && c["tracking"] == binding.0)
                {
                    blocked.insert(work.media());
                    continue;
                }
                let mut entry = proposal(
                    account,
                    work,
                    binding,
                    group["thread"].as_str().unwrap(),
                    &group["title"],
                    &group["creator"],
                )?;
                entry["pending"] = json!(true);
                candidates.push(entry);
            } else if work.thread().is_some() {
                let entry = self.checked_page(account, work, Some(binding))?;
                if entry.is_null() {
                    blocked.insert(work.media());
                } else {
                    candidates.push(entry);
                }
            }
        }
        let ids = candidates
            .iter()
            .filter(|c| c["canonicalPage"].is_null())
            .filter_map(|c| c["id"].as_str())
            .filter(|id| !exact.contains_key(*id))
            .collect::<BTreeSet<_>>();
        exact.extend(exact_pages(client, account, &ids.into_iter().collect::<Vec<_>>())?);
        let count = candidates.len();
        candidates.retain(|c| {
            if c["canonicalPage"].is_object() {
                return true;
            }
            let id = c["id"].as_str().unwrap();
            exact.get(id).is_some_and(|page| {
                page["state"] == "missing"
                    && cached_identity(page, id).is_none_or(|(title, creator)| {
                        package_match::provider_matches(
                            &json!({"title":c["providerTitle"],"creator":c["developer"]}),
                            title,
                            creator,
                        )
                    })
            })
        });
        let choices = self.page_selections(account)?;
        for entry in &mut candidates {
            entry["deferred"] = json!(entry["media"]
                .as_str()
                .and_then(|id| choices.get(id))
                .copied()
                .unwrap_or(false));
        }
        let held = blocked.len() + count - candidates.len();
        let mut history = vec![];
        for row in recent(client, account)? {
            let current = owner.iter().any(|(id, revision, remote)| {
                row["trackingId"] == *id
                    && row["trackingRevision"] == *revision
                    && row["mediaId"] == remote["media"]["id"]
                    && companion::verified_game_refs(remote)
                        .any(|(p, i)| row["provider"] == p && row["externalId"] == i)
            });
            history.push(
                json!({"receipt":receipt_key(account,&row)?,"title":row["title"],
                "provider":row["provider"],"id":row["externalId"],"current":current}),
            );
        }
        Ok(
            json!({"supported":true,"held":held,"candidates":candidates,"recent":history,
            "heldPages":self.page_receipt_review(account,None)?}),
        )
    }

    fn undo_page(
        &mut self,
        client: &Client,
        account: &mut catalog::Account,
        receipt: &str,
    ) -> Result<Value> {
        let row = recent(client, account)?
            .into_iter()
            .find(|row| receipt_key(account, row).is_ok_and(|token| token == receipt))
            .context("This change is unavailable or already undone. Refresh page history.")?;
        let current = self.desktop_tracking(account)?;
        ensure!(
            current.iter().any(|(id, rev, v)| row["trackingId"] == *id
                && row["trackingRevision"] == *rev
                && row["mediaId"] == v["media"]["id"]),
            "The account entry changed. Sync and review it before undoing."
        );
        let input = json!({"receipt":row["receipt"],"trackingId":row["trackingId"],"baseRevision":row["trackingRevision"]});
        let _commit = crate::update_barrier::critical("restoring a game page")?;
        let result = catalog::authenticated(client, account, |c, a| {
            Ok(c.post(
                a.origin
                    .join("api/companion/v1/installed-game-enrichments/undo")?,
            )
            .bearer_auth(&a.access)
            .header("Idempotency-Key", receipt)
            .json(&input)
            .send()?)
        })?;
        let saved = &result["results"][0]["saved"];
        ensure!(
            result["results"][0]["state"] == "restored"
                && saved["mediaId"] == row["mediaId"]
                && saved["trackingId"] == row["trackingId"]
                && saved["trackingRevision"]
                    .as_u64()
                    .is_some_and(|r| r > row["trackingRevision"].as_u64().unwrap()),
            "Sync to check the restored page."
        );
        let key = format!(
            "page:{}:{}",
            row["trackingId"].as_str().unwrap(),
            row["externalId"].as_str().unwrap()
        );
        self.journal(
            account,
            &key,
            "conflict",
            "You undid this page update.",
            0,
            None,
        )?;
        // The server undo and the local hold are durable. Its ordinary
        // readback may safely finish on the next sync after a restart.
        drop(_commit);
        self.fetch_companion(client, account, false)?;
        self.fetch_revised_game_tracking(client, account)?;
        ensure!(
            self.desktop_tracking(account)?
                .iter()
                .any(|(id, rev, v)| row["trackingId"] == *id
                    && *rev >= saved["trackingRevision"].as_u64().unwrap()
                    && row["mediaId"] == v["media"]["id"]
                    && !companion::verified_game_refs(v)
                        .any(|(p, i)| row["provider"] == p && row["externalId"] == i)),
            "The Website received your undo. Refresh to verify the source change."
        );
        // A sync between promotion and undo may have cached a verified
        // account interest pointing at the removed source. Refresh that
        // projection before allowing a local receipt to be undone.
        let needs_refresh = self.refresh_restored_card(client, account, &row).is_err();
        self.link_desktop_account(account)?;
        Ok(json!({"restored":true,"refreshRequired":needs_refresh}))
    }

    pub(in crate::desktop_scope) fn review_installed_pages(
        &mut self,
        mode: &str,
        approval: Option<&str>,
        receipt: Option<&str>,
        media: Option<&str>,
        vndb_id: Option<&str>,
    ) -> Result<Value> {
        let token = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        if matches!(mode, "vndb" | "choose-vndb") {
            let local = media
                .filter(|v| !v.is_empty() && v.len() <= 256)
                .context("Choose one installed game.")?;
            ensure!(
                receipt.is_none()
                    && (mode == "vndb" && approval.is_none()
                        || mode == "choose-vndb" && approval.is_some_and(token)),
                "Compare VNDB entries before saving."
            );
            return self.review_vndb(local, approval, vndb_id);
        }
        ensure!(vndb_id.is_none(), "Use VNDB comparison for an explicit ID.");
        if let ("apply", Some(digest), None, Some(id)) = (mode, approval, receipt, media) {
            ensure!(
                token(digest) && !id.is_empty() && id.len() <= 256,
                "Check the page again before updating it."
            );
            return self.store_installed_pages(&[id.to_owned()], false, Some(digest));
        }
        ensure!(
            media.is_none()
                && match mode {
                    "recover-page" => receipt.is_none() && approval.is_some_and(token),
                    "preview" => receipt.is_none() && approval.is_none(),
                    "undo" => approval.is_none() && receipt.is_some_and(token),
                    _ => false,
                },
            "Choose a page preview, update or undo."
        );
        enum Prepared {
            Done(Value),
            Check(String, String, String),
        }
        let stage = catalog::with_account(&self.home.clone(), |client, account| {
            ensure!(
                self.scoped && account.device.is_some(),
                "Sign in to review game pages."
            );
            device_link::confirm_active(client, account)?;
            let available = supported(&catalog::saved_work(client, account)?);
            // Recover an accepted earlier import even after a Website downgrade.
            if mode == "recover-page" {
                self.fetch_companion(client, account, false)?;
                self.fetch_revised_game_tracking(client, account)?;
                self.recover_page_receipts(account)?;
                let restored = self.page_receipt_review(account, approval)?;
                self.link_desktop_account(account)?;
                return Ok(Prepared::Done(restored));
            }
            if !available {
                ensure!(
                    mode == "preview",
                    "This Website cannot restore an earlier game page."
                );
                return Ok(Prepared::Done(
                    json!({"supported":false,"held":0,"candidates":[],"recent":[],
                        "heldPages":self.page_receipt_review(account,None)?}),
                ));
            }
            self.fetch_companion(client, account, false)?;
            self.fetch_revised_game_tracking(client, account)?;
            self.recover_page_receipts(account)?;
            if let Some(key) = receipt {
                self.undo_page(client, account, key).map(Prepared::Done)
            } else {
                Ok(Prepared::Check(
                    account.origin.to_string(),
                    account.id.clone(),
                    account.generation.clone(),
                ))
            }
        })?;
        let (origin, owner, generation) = match stage {
            Prepared::Done(value) => return Ok(value),
            Prepared::Check(url, owner, gen) => (url, owner, gen),
        };
        // File evidence can be on slow storage. Hold neither an account
        // mutex nor a write transaction while checking it.
        crate::update_barrier::checkpoint()?;
        let works = self.local_links(None)?;
        let pending = self.pending_discovery_preview(&origin, &owner)?;
        crate::update_barrier::checkpoint()?;
        catalog::with_account(&self.home, |client, account| {
            ensure!(
                account.device.is_some()
                    && account.origin.as_str() == origin
                    && account.id == owner
                    && account.generation == generation,
                "Sign in to the same account and refresh the preview."
            );
            let caps = catalog::saved_work(client, account)?;
            self.page_preview(client, account, works, pending,
                caps["installedGamePages"]["reconcileF95"] == true)
        })
    }
}
// Exercise the real enrollment proof from the same synthetic scanned
// package used by cache and signed confirmation tests.
#[cfg(test)]
impl Library {
    pub(in crate::desktop_scope::link_review) fn reviewed_match_for_test(
        &self,
        work: &Local,
        page_title: &Value,
    ) -> Result<Value> {
        public_match(self, work, page_title)
    }
}
