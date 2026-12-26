//! An installed game gets a normal public work. A title, credit and engine
//! can help fill in that page but never prove a match to another edition.
use super::*;
mod before_create;
mod review;

pub(super) mod receipts;

pub(super) fn supports_enrichment(capabilities: &Value) -> bool {
    review::supported(capabilities)
}
mod vndb;

struct Submission<'a> {
    work: &'a Local,
    body: Value,
    previous: Option<&'a str>,
}

fn installed_page(item: &Local) -> Value {
    let key = format!("{:x}", Sha256::digest(item.media()));
    let name = item.row["title"].as_str().unwrap_or_default().trim();
    let lower = name.to_lowercase();
    let title = if name.len() <= 500
        && catalog_resolve::display_text(name)
        && name.chars().any(char::is_alphanumeric)
        && !name.contains(['<', '>'])
        && !lower.contains("token=")
        && !lower.contains("password=")
        && !lower.contains("cookie=")
        && !name.contains('\u{200b}')
    {
        name.to_string()
    } else {
        "Unidentified game".to_owned()
    };
    let mut body = json!({"baseRevision":0,"patch":item.body["patch"],"media":{"kind":"GAME","title":title,
        "localKey":format!("desktop-install:{key}"),"allowPublicPlaceholder":true}});
    public_details(item, &mut body["media"]);
    body
}

fn public_details(item: &Local, media: &mut Value) {
    let copies = item.row["installs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["current"] == true);
    let mut developers = BTreeSet::new();
    let mut engines = BTreeSet::new();
    for copy in copies {
        if let Some(value) = copy["creator"].as_str().map(str::trim).filter(|value| {
            let lower = value.to_lowercase();
            !value.is_empty()
                && value.len() <= 160
                && catalog_resolve::display_text(value)
                && !value.contains(['<', '>', '@', '/', '\\', ':', '='])
                && !lower.contains("www.")
                && value.chars().any(char::is_alphanumeric)
        }) {
            developers.insert(value);
        }
        if let Some(
            engine @ ("Ren'Py" | "RPG Maker" | "KiriKiri" | "Unity" | "Godot" | "Unreal"
            | "Electron"),
        ) = copy["engine"].as_str()
        {
            engines.insert(engine);
        }
    }
    if developers.len() == 1 {
        media["developer"] = json!(developers.first());
    }
    if engines.len() == 1 {
        media["engine"] = json!(engines.first());
    }
}

// Compare only titles and creator credits declared by the current packages.
// A filename, inferred title, or existing thread suggestion never authorizes a link.
pub(super) fn catalog_declaration(row:&Value) -> Option<Value> {
    if row["catalogEligible"] != true { return None; }
    let copies=row["installs"].as_array()?;
    let first=copies.first()?;
    let title=first["declaredTitle"].as_str()?.trim();
    let developer=first["creator"].as_str()?.trim();
    if !file_identity::meaningful(title) || title.len()>200 || !(2..=160).contains(&developer.len())
        || [title,developer].iter().any(|s| !catalog_resolve::display_text(s)
            || s.contains(['/', '\\', '@','<','>','=']) || s.starts_with('~'))
        || !copies.iter().all(|c|c["current"]==true && c["choices"].as_array().is_some_and(Vec::is_empty)
            && c["declaredTitle"].as_str().map(str::trim)==Some(title)
            && c["creator"].as_str().map(str::trim)==Some(developer)) {
        return None;
    }
    Some(json!({"title":title,"developer":developer}))
}

fn catalog_matches(client:&Client, account:&mut catalog::Account, works:&[Local]) -> Result<BTreeMap<String,Value>> {
    let local=works.iter().filter_map(|work| catalog_declaration(&work.row).map(|v|(work.media(),v))).collect::<Vec<_>>();
    let mut verified=BTreeMap::new();
    if local.is_empty(){return Ok(verified)}
    let games=local.iter().map(|(_,v)|v).collect::<Vec<_>>();
    let result=requests::read(client,account,&Cell::new(true),|c,a|{
        Ok(c.post(a.origin.join("api/companion/v1/installed-game-matches")?)
            .bearer_auth(&a.access).json(&json!({"games":games})).send()?)
    })?;
    let matches=result["matches"].as_array().context("Catalog comparison unavailable.")?;
    ensure!(result["ownerId"]==account.id && result["revision"]==1 && matches.len()==local.len(),
        "The catalog comparison was incomplete. Refresh your account.");
    for ((media,query),found) in local.into_iter().zip(matches) {
        if found.is_null(){continue}
        let provider=found["provider"].as_str().unwrap_or_default();
        let external=found["externalId"].as_str().unwrap_or_default();
        catalog::entity_id(found["mediaId"].as_str().unwrap_or_default())?;
        ensure!(matches!(provider,"F95"|"VNDB") && catalog_resolve::valid_id(provider,external)
            && found["title"]==query["title"] && found["developer"]==query["developer"],
            "The catalog returned a different game.");
        verified.insert(media.to_owned(),found.clone());
    }
    Ok(verified)
}

pub(super) fn canonical_target(work: &Local, page: &Value) -> Option<Value> {
    let entity = page["mediaId"].as_str()?;
    let state = page["state"].as_str()?;
    if !matches!(state, "available" | "tracked") || page["verification"] != "verified"
        || work.row["entity"].as_str()? == entity || work.thread()? != page["thread"]
        || work.row["identify"] == true || !work.row["references"].as_array()?.is_empty()
        || page["providerTitle"].as_str()?.trim().is_empty()
        || (work.row["hold"] != "" && work.row["sharedThread"] != true)
    {
        return None;
    }
    let mut target = json!({"mediaId":entity});
    if state == "tracked" {
        if page["visibility"] == "private" { return None; }
        target["trackingId"] = json!(page["trackingId"].as_str()?);
        target["trackingRevision"] = json!(page["trackingRevision"].as_u64()?);
    }
    Some(target)
}

fn single_reference(item: &Local) -> Option<(&'static str, &str)> {
    let refs = item.row["references"].as_array()?;
    if let Some(thread) = item.thread() {
        return (refs.is_empty() && item.row["hold"] == "" && item.row["identify"] != true)
            .then_some(("F95", thread));
    }
    let [entry] = refs.as_slice() else {
        return None;
    };
    let id = entry.as_str()?.strip_prefix("VNDB ")?;
    (catalog_resolve::valid_id("VNDB", id) && item.row["soleProvider"] == true)
        .then_some(("VNDB", id))
}

impl Library {
    pub(super) fn profile_correction(
        &self,
        work: &Local,
        tracking: &str,
        remote: &Value,
    ) -> Result<Option<Value>> {
        if remote["savedWorkRevision"] != 1 || remote["media"]["id"] != work.row["entity"] {
            return Ok(None);
        }
        // Only repair a record this Desktop actually enrolled, never an
        // unrelated tracking entry inferred from a title or browser interest.
        let enrolled: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_enrollment WHERE media=? AND entity=?)",
            params![work.media(), tracking],
            |r| r.get(0),
        )?;
        if !enrolled {
            return Ok(None);
        }
        let mut patch = json!({});
        if remote["visibility"] == "private" {
            patch["visibility"] = json!("public");
        }
        if remote["status"] == "planning"
            && remote["statusChosen"] != true
            && work.row["played"] == true
            && work.row["localStatus"] == "playing"
        {
            patch["status"] = json!("playing");
        }
        Ok((patch != json!({})).then_some(patch))
    }

    pub(super) fn scanned_work(&self, row: &Value) -> bool {
        row["copies"].as_u64().unwrap_or(0) > 0 && row["installs"].as_array().is_some_and(|copies|
            copies.iter().any(|copy| copy["current"] == true) && copies.iter().filter(|c| c["current"] == true).all(|copy| {
                self.db.query_row(
                    "SELECT s.state='complete' FROM scan_state s JOIN installation i ON i.root=s.path
                     WHERE i.id=? AND i.available=1", [copy["installation"].as_str()], |r| r.get::<_,bool>(0)
                ).unwrap_or(false)
            }))
    }

    fn source_ready(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        item: &Local,
        provider: &str,
        id: &str,
        pages: &BTreeMap<String, Value>,
        delay: &mut i64,
    ) -> Result<bool> {
        if !item.checked.iter().all(|check| {
            self.package_unchanged(
                &check.install,
                &check.fingerprint,
                &check.identity,
                check.bundled.then_some(id),
            )
            .unwrap_or(false)
        }) {
            return Ok(false);
        }
        if provider == "F95" {
            let page = pages.get(id).context("Missing F95 evidence.")?;
            if page["state"] == "available" {
                return Ok(item.matches_page(&page["title"], &page["creator"]));
            }
            if page["state"] != "missing" {
                return Ok(false);
            }
            let last = self.link_attempt(account, id)?;
            if item.blocked_by_conflict(&last) || last["expected"].is_object() {
                return Ok(false);
            }
            if let Some((title, creator)) = cached_identity(page, id) {
                return Ok(item.matches_page(title, creator));
            }
            *delay = (*delay).max(last["retryAt"].as_i64().unwrap_or_default());
            if *delay > requests::now() {
                return Ok(false);
            }
            if let Some((state, reason, retry)) =
                self.check_provider(client, account, id, |title, creator| {
                    item.matches_page(title, creator)
                })?
            {
                self.journal(account, id, state, &reason, retry, None)?;
                *delay = (*delay).max(retry);
                return Ok(false);
            }
            return Ok(true);
        }
        let journal_key = format!("VNDB:{id}");
        self.clear_attempt(account, &journal_key)?;
        let request = json!({"allowProviders":true,"items":[{"key":"installed","provider":"VNDB","providerId":id}]});
        let result = catalog::authenticated(client, account, |c, a| {
            Ok(c.post(a.origin.join("api/companion/catalog/resolve")?)
                .bearer_auth(&a.access)
                .json(&request)
                .send()?)
        })?;
        let row = &result["items"][0];
        if row["key"] != "installed" {
            return Ok(false);
        }
        if row["state"] == "exact" {
            let entity = catalog::entity_id(row["omniListId"].as_str().unwrap_or_default())?;
            let detail = catalog::game_detail(&account.origin, entity, true)?;
            return Ok(detail["sources"].as_array().is_some_and(|sources| {
                    sources.iter().any(|s| {
                        s["source"] == "VNDB"
                            && s["externalId"] == id
                            && s["lastSuccessAt"].is_string()
                            && s["metadata"]["title"]
                                .as_str()
                                .is_some_and(|t| !t.trim().is_empty())
                    })
                }));
        }
        let lookup = &row["lookup"];
        if row["state"] == "provider" && lookup["provider"] == "VNDB" && lookup["state"] == "no-match"
            && lookup["candidates"].as_array().is_some_and(Vec::is_empty) {
            self.journal(account, &journal_key, "no-match", "VNDB returned no game for this ID.", 0, None)?;
        }
        Ok(row["state"] == "provider"
            && lookup["state"] == "candidates"
            && lookup["provider"] == "VNDB"
            && lookup["candidates"]
                .as_array()
                .is_some_and(|v| v.len() == 1)
            && lookup["candidates"][0]["externalId"] == id)
    }

    pub(in crate::desktop_scope) fn installed_pages(&mut self, media: &[String], await_f95: bool) -> Result<Value> {
        self.store_installed_pages(media, await_f95, None)
    }

    fn store_installed_pages(&mut self, media: &[String], await_f95: bool, approval: Option<&str>) -> Result<Value> {
        let selected: BTreeSet<_> = media.iter().cloned().collect();
        ensure!(
            !selected.is_empty() && selected.len() <= 25 && selected.len() == media.len(),
            "Choose up to 25 distinct installed games."
        );
        catalog::with_account(&self.home.clone(), |client, account| {
            device_link::confirm_active(client, account)?;
            let capability = catalog::saved_work(client, account)?;
            ensure!(
                capability["installedGamePages"]["revision"] == 1
                    && capability["installedGamePages"]["profileEntries"] == true,
                "Update the Website to support public game entries."
            );
            let protected = review::supported(&capability);
            if approval.is_some() {
                ensure!(protected && selected.len() == 1, "The Website must support reversible page updates.");
            }
            // A prior POST may have reached the server just before a restart.
            // Its protected acknowledgement owns the local binding until readback.
            self.recover_page_receipts(account)?;
            let reserved=self.reserved_page_members(account)?;
            // Capture before catalog or provider I/O. A changed scan, owner
            // decision or enrollment must not become evidence for the old body.
            let works = self.local_links(Some(&selected))?;
            let proofs = self.submission_proofs(&works)?;
            let choices=self.page_selections(account)?;
            let ids = works
                .iter()
                .filter_map(|work| work.thread())
                .collect::<BTreeSet<_>>();
            let pages = exact_pages(client, account, &ids.into_iter().collect::<Vec<_>>())?;
            let owner = self.desktop_tracking(account)?;
            // A match belonging to a different work is for review, never a reason
            // to redirect or replace an existing public page.
            let known = if approval.is_none() && works.iter().any(|w| !w.row["entity"].is_string()) && capability["installedGamePages"]["catalogMatches"]==true {
                catalog_matches(client,account,&works)?
            } else { BTreeMap::new() };
            let mut entries = Vec::new();
            let mut unmatched = Vec::new();
            let preflight=capability["installedGamePages"]["lookupBeforeCreate"]==true;
            let mut delay = 0;
            let mut held = 0;
            for work in &works {
                if work.row["members"].as_array().is_none_or(|members| members.iter()
                        .any(|m|m.as_str().is_none_or(|key|reserved.contains(key)))) ||
                    !self.scanned_work(&work.row) {
                    held += 1;
                    continue;
                }
                let current = owner.iter().find(|(_, _, row)| {
                    work.row["entity"].is_string() && row["media"]["id"] == work.row["entity"]
                });
                let canonical = if capability["installedGamePages"]["reconcileF95"] == true {
                    if let Some((binding, page)) = current.zip(work.thread().and_then(|id| pages.get(id))) {
                        self.reconciliation_proposal(account,work,binding,page)?
                    } else {
                        Value::Null
                    }
                } else {
                    Value::Null
                };
                if let Some(digest) = approval {
                    let candidate = if canonical.is_object() { canonical.clone() }
                        else { self.checked_page(account,work,current)? };
                    ensure!(candidate["approval"] == digest,
                        "The match or enrollment changed. Check this page again.");
                }
                if work.row["entity"].is_string() && current.is_none() {
                    held += 1;
                    continue;
                }
                if canonical.is_object() && (approval.is_some() || !choices.contains_key(work.media())) {
                    let (tracking, revision, _) = current.unwrap();
                    let proof = json!({"pageId":work.row["entity"],"localKey":installed_page(work)["media"]["localKey"],
                        "title":canonical["providerTitle"], "developer":canonical["developer"].as_str().unwrap_or("")});
                    entries.push(Submission {work,previous:Some(tracking),body:json!({
                        "baseRevision":revision,"trackingId":tracking,"patch":{},
                        "media":{"kind":"GAME","completeGamePage":true,"installedMatch":proof,
                            "canonicalPage":canonical["canonicalPage"],
                            "externalRefs":[{"domain":"GAME","provider":"F95","externalId":canonical["id"]}]}
                    })});
                    continue;
                }
                if work.row["sharedThread"] == true {
                    held += 1;
                    continue;
                }
                let mut body = installed_page(work);
                let mut previous = None;
                let matched=known.get(work.media());
                let reference=single_reference(work).or_else(||{
                    let m=matched?;
                    Some((m["provider"].as_str()?,m["externalId"].as_str()?))
                });
                if let Some((id, revision, row)) = current {
                    if let Some(patch) = self.profile_correction(work, id, row)?.filter(|_|approval.is_none()) {
                        let mut media = json!({"kind":"GAME","id":row["media"]["id"]});
                        if row["media"]["provisional"] == true {
                            public_details(work, &mut media);
                        }
                        entries.push(Submission{work,body:json!({"baseRevision":revision,"trackingId":id,"patch":patch,"media":media}),previous:Some(id)});
                        continue;
                    }
                    if !protected || row["media"]["provisional"] != false || row["visibility"] != "public" ||
                        (approval.is_none() && choices.contains_key(work.media())) {
                        held += 1;
                        continue;
                    }
                    if let Some(thread) = work.additional_f95(row) {
                        let enrolled: bool = self.db.query_row(
                            "SELECT EXISTS(SELECT 1 FROM desktop_enrollment WHERE media=? AND entity=?)",
                            params![work.media(), id], |r| r.get(0))?;
                        if !enrolled || self.checked_page(account, work, current)?.is_null()
                            || capability["installedGamePages"]["addF95Source"] != true
                            || pages[thread]["state"] != "missing"
                            || !self.source_ready(client, account, work, "F95", thread, &pages, &mut delay)?
                        {
                            continue;
                        }
                        entries.push(Submission{work,previous:Some(id),body:json!({
                            "baseRevision":revision,"trackingId":id,"patch":{},
                            "media":{"kind":"GAME","addF95Source":true,
                                "externalRefs":[{"domain":"GAME","provider":"F95","externalId":thread}]}
                        })});
                        continue;
                    }
                    if row["media"]["workState"] != "details-under-review"
                        || row["media"]["externalRefs"].as_array().is_none_or(|r| !r.is_empty())
                        || row["savedWorkRevision"] != 1
                    {
                        continue;
                    }
                    let Some((provider, external)) = reference else {
                        continue;
                    };
                    // An unverified or historical VNDB reference alone is not
                    // consent to replace a page. Use the explicit comparison.
                    if matched.is_some() || provider != "F95" || pages[external]["state"] != "missing"
                        || self.checked_page(account,work,current)?.is_null()
                        || !self.source_ready(client, account, work, provider, external, &pages, &mut delay)? {
                        held += 1;
                        continue;
                    }
                    previous = Some(id.as_str());
                    body = json!({"baseRevision":revision,"trackingId":id,"patch":{},"media":{"kind":"GAME",
                        "completeGamePage":true,"externalRefs":[{"domain":"GAME","provider":provider,"externalId":external}]}});
                    if provider == "F95" {
                        let Ok(mut proof) = review::public_match(self, work, &row["media"]["title"]) else { held += 1; continue; };
                        if capability["installedGamePages"]["reviewF95"] == true && work.row["manual"] == true {
                            proof["selectedThread"] = json!(external);
                        }
                        body["media"]["installedMatch"] = proof;
                    }
                } else if let Some(m)=matched {
                    body["media"]=json!({"kind":"GAME","id":m["mediaId"]});
                } else if let Some(("VNDB", external)) = reference {
                    if self.source_ready(client, account, work, "VNDB", external, &pages, &mut delay)? {
                        body["media"] = json!({"kind":"GAME","externalRefs":[{"domain":"GAME","provider":"VNDB","externalId":external}]});
                    } else if !preflight || self.link_attempt(account,&format!("VNDB:{external}"))?["state"]!="no-match" {
                        held+=1;
                        continue;
                    }
                } else if let Some(thread) = work.thread() {
                    // Avoid duplicating an existing tracking record after a racing
                    // Browser save or a dropped response. A fresh sync can bind it.
                    if pages[thread]["state"] == "tracked" {
                        continue;
                    }
                    if preflight {
                        // Leave the exact match to the ordinary link writer.
                        // An unavailable provider must not race it with a second page.
                        let last=self.link_attempt(account,thread)?;
                        if pages[thread]["state"]!="missing" || last["state"]!="no-match" ||
                            last["expected"].is_object() || cached_identity(&pages[thread],thread).is_some() ||
                            reference.is_none() {
                            delay=delay.max(last["retryAt"].as_i64().unwrap_or(0));
                            if delay<=requests::now() { held+=1; }
                            continue;
                        }
                    }
                }
                if preflight && body["media"]["allowPublicPlaceholder"]==true {
                    if reference.is_none() && before_create::awaiting_search(&work.row,await_f95) { continue; }
                    let title=body["media"]["title"].as_str().unwrap_or_default();
                    if title!="Unidentified game" && title.len()<=200 && catalog_resolve::display_text(title) {
                        unmatched.push(Submission{work,body,previous:None});
                        continue;
                    }
                }
                entries.push(Submission {
                    work,
                    body,
                    previous,
                });
            }
            before_create::resolve(client,account,unmatched,&mut entries,&mut delay)?;
            // Idempotent Website receipts still have to be tied back to the
            // right local installations. An updater may interrupt discovery,
            // but must wait once an import is actually being submitted.
            if approval.is_some() {
                ensure!(entries.iter().all(|e| e.previous.is_some() &&
                    (e.body["media"]["completeGamePage"] == true || e.body["media"]["addF95Source"] == true)),
                    "Only an update to the selected public work is allowed.");
            }
            self.submit_pages(client,account,&entries,&proofs,delay,held)
        })
    }

    fn submit_pages(&mut self,client:&Client,account:&mut catalog::Account,
        entries:&[Submission<'_>],proofs:&BTreeMap<String,String>,delay:i64,mut held:usize)->Result<Value> {
        let mut receipts = Vec::new();
        let mut personal_conflicts = 0;
        let mut queue = vec![entries.iter().collect::<Vec<_>>()];
        while let Some(mut batch) = queue.pop() {
            if batch.is_empty() {
                continue;
            }
            crate::update_barrier::checkpoint()?;
            // Recheck even after a Website rejection split the original batch.
            let verified = self.recheck_publication(batch.iter().map(|item| {
                let source = &item.body["media"]["externalRefs"][0];
                (item.work, source["externalId"].as_str().filter(|_| source["provider"] == "F95"))
            }), proofs, true)?;
            held += batch.len() - verified.copies.len();
            batch.retain(|item| verified.copies.contains_key(item.work.media()));
            if batch.is_empty() {
                continue;
            }
            let payload = json!({"savedWorkRevision":1,"existing":"skip","rows":batch.iter().map(|item|&item.body).collect::<Vec<_>>()});
            let key = history_migration::digest(&(
                "installed",
                account.origin.as_str(),
                &account.id,
                &payload,
            ))?;
            let _submitting=crate::update_barrier::critical("confirming installed game pages")?;
            if !verified.current(self)? {
                held += batch.len();
                continue;
            }
            let response = catalog::authenticated_response(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", &key)
                    .json(&payload)
                    .send()?)
            })?;
            if matches!(response.status().as_u16(), 400 | 409) {
                // One changed or ambiguous work must not block the other games.
                if batch.len() == 1 {
                    if response.status().as_u16() == 409 && response.json::<Value>().is_ok_and(|body|
                        body["code"] == "personal_reconciliation_required")
                    {
                        personal_conflicts += 1;
                    }
                    held += 1;
                } else {
                    let right = batch.split_off(batch.len() / 2);
                    queue.extend([right, batch]);
                }
                continue;
            }
            let saved = catalog::body(response)?;
            let rows = saved["results"]
                .as_array()
                .context("Missing game receipt.")?;
            ensure!(rows.len() == batch.len(), "Partial game receipt.");
            let mut seen = BTreeSet::new();
            let mut pending = Vec::new();
            for row in rows {
                let index = row["row"].as_u64().context("Missing receipt row.")? as usize;
                let entry = *batch.get(index).context("Unexpected receipt row.")?;
                let binding = &row["outcome"]["saved"];
                let tracking =
                    catalog::entity_id(binding["trackingId"].as_str().unwrap_or_default())?
                        .to_string();
                let entity =
                    catalog::entity_id(binding["mediaId"].as_str().unwrap_or_default())?
                        .to_string();
                let canonical = &entry.body["media"]["canonicalPage"];
                let moved = canonical.is_object();
                if moved {
                    let from = &row["outcome"]["reconciledFrom"];
                    ensure!(from["mediaId"] == entry.work.row["entity"]
                        && from["trackingId"].as_str() == entry.previous
                        && canonical["mediaId"] == entity
                        && canonical["trackingId"].as_str().or(entry.previous) == Some(tracking.as_str()),
                        "The Website returned a different reconciliation.");
                }
                if entry.body["media"]["completeGamePage"] == true || entry.body["media"]["addF95Source"] == true {
                    let source = &entry.body["media"]["externalRefs"][0];
                    ensure!((moved || entry.work.row["entity"] == entity) &&
                        binding["providerRefs"].as_array().is_some_and(|refs| refs.iter().any(|r|
                            r["provider"] == source["provider"] && r["externalId"] == source["externalId"])),
                        "Waiting for the verified source on the original game page.");
                }
                if entry.body["media"]["addF95Source"] == true {
                    ensure!(entry.work.row["entity"] == entity &&
                        binding["providerRefs"].as_array().is_some_and(|refs|
                            refs.iter().any(|r| r["provider"] == "VNDB")),
                        "Waiting for both sources on the original game page.");
                }
                ensure!(
                    seen.insert(index)
                        && matches!(row["state"].as_str(), Some("saved" | "skipped"))
                        && (moved || entry.previous.is_none_or(|old| old == tracking))
                        && (row["state"] == "skipped"
                            || binding["tracking"]["visibility"] == "public")
                        && (row["state"] == "skipped"
                            || !entry.body["patch"]["status"].is_string()
                            || binding["tracking"]["status"] == entry.body["patch"]["status"])
                        && binding["trackingRevision"].as_u64().is_some_and(|n| n > 0),
                    "Check the game on your profile."
                );
                if entry.body["media"]["id"].is_string() {
                    ensure!(entry.body["media"]["id"]==entity,"The Website returned a different game.");
                }
                let (members, proof) = &verified.copies[entry.work.media()];
                let mut missing=moved;
                for member in members {
                    let existing:Option<String>=self.db.query_row(
                        "SELECT entity FROM desktop_enrollment WHERE media=?",[member],|r|r.get(0)).optional()?;
                    if existing.as_deref()!=Some(tracking.as_str()){missing=true;}
                }
                if missing {
                    let reference=&entry.body["media"]["externalRefs"][0];
                    let source=reference["provider"].as_str().zip(reference["externalId"].as_str())
                        .map(|(p,id)|(p.to_owned(),id.to_owned()));
                    pending.push(receipts::PendingPage {members:members.clone(),proof:proof.clone(),
                        tracking:tracking.clone(),page:entity.clone(),revision:binding["trackingRevision"].as_u64().unwrap(),source,
                        replaces:moved.then(|| (entry.work.row["entity"].as_str().unwrap().to_owned(),entry.previous.unwrap().to_owned()))});
                }
                receipts.push((
                    entry,
                    tracking,
                    entity,
                    binding["trackingRevision"].as_u64().unwrap(),
                ));
            }
            self.record_pages(account,&key,&pending)?;
            // Release the restart guard before another POST or any sync.
        }
        // A catalog-only miss or a cooldown did not change the account.
        // Do not re-download the library for a batch with no writes.
        if receipts.is_empty() {
            return Ok(json!({"linked":0,"incomplete":0,"corrected":0,"promoted":0,"held":held,"personalConflicts":personal_conflicts,"retryAt":delay}));
        }
        crate::update_barrier::checkpoint()?;
        self.fetch_companion(client, account, false)?;
        self.fetch_revised_game_tracking(client, account)?;
        self.recover_page_receipts(account)?;
        let verified = self.desktop_tracking(account)?;
        let (mut added, mut incomplete, mut promoted, mut corrected) = (0, 0, 0, 0);
        for (entry, tracking, entity, revision) in receipts {
            let remote = verified
                .iter()
                .find(|(id, r, v)| {
                    *id == tracking
                        && *r >= revision
                        && v["media"]["id"] == entity
                        && v["savedWorkRevision"] == 1
                })
                .context("Waiting for account page readback.")?;
            let value = &remote.2;
            if let Some(reference) = entry.body["media"]["externalRefs"].get(0) {
                ensure!(
                    companion::verified_game_refs(value)
                        .any(|(p, id)| reference["provider"] == p
                            && reference["externalId"] == id),
                    "The Website returned a different game source."
                );
            } else if value["media"]["workState"] == "details-under-review"
                && entry.previous.is_none()
            {
                incomplete += 1;
            }
            ensure!(
                value["media"]["provisional"] != true
                    && value["visibility"] == "public"
                    && (!entry.body["media"]["id"].is_string()
                        || entry.body["media"]["id"] == entity),
                "Waiting for the public game page and list entry."
            );
            for member in entry.work.row["members"].as_array().unwrap() {
                ensure!(self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM desktop_enrollment WHERE media=? AND entity=?)",
                    params![member.as_str(),tracking],|row|row.get::<_,bool>(0))?,
                    "Your game or account changed. Review the existing link before continuing.");
            }
            if entry.previous.is_some() && entry.body["media"]["id"].is_string() {
                corrected += 1;
            } else if entry.previous.is_some() {
                promoted += 1
            } else {
                added += 1
            }
        }
        self.link_desktop_account(account)?;
        Ok(
            json!({"linked":added,"incomplete":incomplete,"corrected":corrected,"promoted":promoted,"held":held,"personalConflicts":personal_conflicts,"retryAt":delay}),
        )
    }
}
