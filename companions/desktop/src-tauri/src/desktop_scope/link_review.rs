//! A link belongs to one account, a precise set of observed copies, and an
//! exact provider ID. A title, cover, watchlist card or stale receipt cannot
//! grant membership. Re-read both account projections after every write.
use super::*;
use reqwest::blocking::Client;
use std::cell::Cell;
mod batch;
mod candidates;
mod initial;
mod installed;
mod local;
mod publication;
pub(super) mod package_match;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkPick {
    media: String,
    approval: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageHold {
    media: String,
    selected: bool,
}

#[derive(serde::Serialize)]
struct Check {
    install: String,
    fingerprint: String,
    bundled: bool,
    package_name: bool,
    identity: Value,
    hint: Value,
}

struct Local {
    row: Value,
    body: Value,
    checked: Vec<Check>,
}

#[derive(Clone, Copy, PartialEq)]
enum AccountCheck {
    AutomaticPlan,
    Preview,
    Readback,
}

impl Local {
    fn blocked_by_conflict(&self, last: &Value) -> bool {
        // Older versions compared the installation name with the provider
        // even for owner selections. Retry only that comparison, preserving
        // outstanding receipts and conflicts involving account data.
        last["state"] == "conflict" && !(self.row["manual"] == true
            && last["message"] == f95_discovery::DIFFERENT_LISTING
            && last["key"].is_null() && last["expected"].is_null())
    }

    fn matches_page(&self, title: &Value, creator: &Value) -> bool {
        // A pasted number or a legacy manual choice can identify a copy
        // locally without proving the title of a public page. Check the
        // declaration for each such copy, including mixed groups where
        // another installation does have a corroborated listing.
        for copy in self.row["installs"].as_array().into_iter().flatten() {
            if copy["current"] != true || copy["confirmed"] != true
                || self.checked.iter().any(|check| copy["installation"] == check.install) {
                continue;
            }
            let matches = copy["declaredTitle"].as_str().zip(title.as_str())
                .is_some_and(|(local, remote)| link_evidence::title_matches(local, remote));
            if !matches || !link_evidence::compatible_credit(copy["creator"].as_str(), creator.as_str()) {
                return false;
            }
        }
        self.checked.iter().all(|check| {
            if self.row["manual"] == true {
                return check.hint["title"].as_str().is_some_and(|t| !t.trim().is_empty())
                    && check.hint["creator"].as_str().is_some_and(|c| !c.trim().is_empty())
                    && check.hint["title"] == *title && check.hint["creator"] == *creator;
            }
            if check.package_name {
                return package_match::provider_matches(&check.hint, title, creator);
            }
            let expected = check.identity["title"]
                .as_str()
                .unwrap_or_else(|| check.hint["title"].as_str().unwrap_or_default());
            title
                .as_str()
                .is_some_and(|actual| link_evidence::title_matches(expected, actual))
                && link_evidence::compatible_credit(
                    check.hint["creator"].as_str(),
                    creator.as_str(),
                )
                && link_evidence::compatible_credit(
                    check.identity["creator"].as_str(),
                    creator.as_str(),
                )
        })
    }

    // Require independent checks for every live copy. Matching names alone,
    // manual thread suggestions and a partial set of installs cannot add
    // a second provider to an already identified page.
    fn additional_f95(&self, remote: &Value) -> Option<&str> {
        let thread = self.thread()?;
        let title = remote["media"]["title"].as_str()?.trim();
        if !f95_discovery::vndb_only(remote)
            || self.row["entity"] != remote["media"]["id"]
            || self.row["hold"] != ""
            || self.row["identify"] == true
            || self.checked.is_empty()
            || self.checked.len() != self.row["copies"].as_u64()? as usize
            || !self.row["references"].as_array()?.is_empty()
            || !file_identity::meaningful(title)
        {
            return None;
        }
        let credit = self.checked[0].identity["creator"].as_str()?.trim();
        if !file_identity::meaningful(credit) {
            return None;
        }
        self.checked
            .iter()
            .all(|copy| {
                !copy.bundled && !copy.package_name
                    && copy.hint["id"] == thread
                    && copy.identity["title"].as_str().map(str::trim) == Some(title)
                    && copy.identity["creator"].as_str().map(str::trim) == Some(credit)
                    && copy.hint["creator"]
                        .as_str()
                        .is_some_and(|value| value.trim().eq_ignore_ascii_case(credit))
            })
            .then_some(thread)
    }

    fn thread(&self) -> Option<&str> {
        self.row["thread"].as_str()
    }
    fn media(&self) -> &str {
        self.row["media"].as_str().unwrap()
    }
    fn hold(&mut self, reason: &str) {
        if self.row["hold"] == "" {
            self.row["hold"] = json!(reason);
        }
    }
}

// Fresh Website provider evidence can be shared inside a saved-work batch.
// It is only a title/creator comparison. It never establishes page ownership.
fn cached_identity<'a>(page: &'a Value, id: &str) -> Option<(&'a Value, &'a Value)> {
    let cached = &page["cachedProvider"];
    (page["state"] == "missing"
        && page["thread"] == id
        && cached["externalId"] == id
        && cached["title"].as_str().is_some_and(|v| !v.trim().is_empty())
        && (cached["developer"].is_null() || cached["developer"].is_string()))
        .then_some((&cached["title"], &cached["developer"]))
}

pub(super) fn exact_pages(
    client: &Client,
    account: &mut catalog::Account,
    ids: &[&str],
) -> Result<BTreeMap<String, Value>> {
    let mut pages = BTreeMap::new();
    let retry = Cell::new(true);
    for threads in ids.chunks(100) {
        let response = requests::read(client, account, &retry, |c, a| {
            Ok(
                c.post(a.origin.join("api/companion/v1/game-cleanup-evidence")?)
                    .bearer_auth(&a.access)
                    .json(&json!({"threads":threads}))
                    .send()?,
            )
        })?;
        let rows = response["rows"]
            .as_array()
            .context("Missing account evidence.")?;
        ensure!(
            response["revision"] == 1
                && response["ownerId"] == account.id
                && rows.len() == threads.len(),
            "Incomplete account evidence. Refresh before linking."
        );
        for row in rows {
            let thread = row["thread"].as_str().context("Missing thread evidence.")?;
            ensure!(
                threads.contains(&thread) && !pages.contains_key(thread),
                "Duplicate or unexpected thread."
            );
            match row["state"].as_str() {
                Some("tracked" | "available") => {
                    catalog::entity_id(row["mediaId"].as_str().unwrap_or_default())?;
                    ensure!(
                        row["verification"] == "verified"
                            && row["title"].as_str().is_some_and(|s| !s.trim().is_empty())
                            && row["missing"].is_array()
                            && row["pageReady"].is_boolean(),
                        "Unverified game evidence."
                    );
                    if row["state"] == "tracked" {
                        catalog::entity_id(row["trackingId"].as_str().unwrap_or_default())?;
                        ensure!(
                            row["trackingRevision"].as_u64().is_some_and(|r| r > 0),
                            "Missing account revision."
                        );
                    }
                }
                Some("missing" | "unverified" | "ambiguous") => {}
                _ => anyhow::bail!("Unsupported Website response. Refresh before linking."),
            }
            pages.insert(thread.to_string(), row.clone());
        }
    }
    Ok(pages)
}

fn rows_view(local: Vec<Local>, known: bool) -> Value {
    let rows = local.into_iter().map(|x| x.row).collect::<Vec<_>>();
    let copies: usize = rows
        .iter()
        .map(|r| r["copies"].as_u64().unwrap_or_default() as usize)
        .sum();
    let count = |name: &str| rows.iter().filter(|r| r[name] == true).count();
    json!({"known":known,"checkedAt":requests::now(),"rows":rows,"counts":{
        "total":rows.len(),"copies":copies,"linked":count("linked"),"unlinked":count("unlinked"),
        "ready":count("ready"),"identify":count("identify"),"metadata":count("metadata"),
        "unknown":count("unknown"),"saveOnly":count("saveOnly"),"deferred":count("deferred")}})
}

impl Library {
    // A failed refresh still lets people inspect and identify local packages.
    // None of those rows can be offered as absent or ready for account writes.
    pub(super) fn review_links(&mut self, selected: Option<&[String]>) -> Result<Value> {
        let selection = selected.map(|ids| ids.iter().cloned().collect::<BTreeSet<_>>());
        if let (Some(raw), Some(ids)) = (selected, &selection) {
            ensure!(
                !raw.is_empty() && raw.len() <= 5000 && raw.len() == ids.len(),
                "Choose distinct local games."
            );
        }
        let result = self.sync_desktop(false).and_then(|sync| {
            // Disk inspection is independent of device token rotation.
            let mut local = self.local_links(selection.as_ref())?;
            catalog::with_account(&self.home.clone(), |client, account| {
                if let Some(selection) = &selection {
                    ensure!(
                        local.len() == selection.len(),
                        "Some copies changed. Refresh the selection."
                    );
                }
                let check = if selected.is_some() {
                    AccountCheck::Preview
                } else {
                    AccountCheck::Readback
                };
                self.attach_account(client, account, &mut local, check)?;
                let mut view = rows_view(local, true);
                view["inventory"] = sync["inventory"].clone();
                Ok(view)
            })
        });
        if result.is_ok() || selected.is_some() {
            return result;
        }
        let mut local = self.local_links(None)?;
        for item in &mut local {
            item.row["unknown"] = json!(true);
            item.row["ready"] = json!(false);
            item.row["entity"] = Value::Null;
            item.hold("Account refresh failed. Refresh to verify this game.");
        }
        Ok(rows_view(local, false))
    }

    fn attach_account(
        &self,
        client: &Client,
        account: &mut catalog::Account,
        local: &mut [Local],
        check: AccountCheck,
    ) -> Result<()> {
        ensure!(
            self.scoped && account.device.is_some(),
            "Sign in to Desktop to review games."
        );
        let preview = check != AccountCheck::Readback;
        let synced = self.desktop_tracking(account)?;
        let interests =
            self.owner_interests(Some(&(account.origin.to_string(), account.id.clone())))?;
        // Only the automatic, read-only plan can count a settled match from
        // this sync. Review, writes and their receipts always get fresh evidence.
        let settled = if check == AccountCheck::AutomaticPlan {
            let pending = self
                .strings(
                    "SELECT identity FROM desktop_link_attempt WHERE origin=? AND account=?
                 AND (expected IS NOT NULL OR state='conflict' OR retry_at>unixepoch())",
                    params![account.origin.as_str(), account.id],
                )?
                .into_iter()
                .collect();
            initial::settled_threads(local, &synced, &interests, &pending)
        } else {
            BTreeSet::new()
        };
        let ids = local
            .iter()
            .filter_map(Local::thread)
            .filter(|thread| !settled.contains(*thread))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let pages = exact_pages(client, account, &ids)?;
        let mut by_media = BTreeMap::new();
        let mut saved_by_media = BTreeMap::new();
        for entry in &synced {
            if let Some(id) = entry.2["media"]["id"].as_str() {
                by_media.entry(id).or_insert(entry);
                if entry.2["savedWorkRevision"] == 1 {
                    saved_by_media.entry(id).or_insert(entry);
                }
            }
        }
        let now = requests::now();
        let mut by_entity = BTreeMap::<&str, usize>::new();
        for page in pages.values() {
            if let Some(entity) = page["mediaId"].as_str() {
                *by_entity.entry(entity).or_default() += 1;
            }
        }
        for item in local.iter_mut() {
            let thread = item.thread().unwrap_or_default().to_string();
            let enrollment = item.row["entity"].as_str().and_then(|id| saved_by_media.get(id).copied());
            item.row["sourceConfirmed"] = json!(enrollment.is_some_and(|(_,_,v)|
                companion::verified_game_refs(v).next().is_some()));
            if settled.contains(&thread) {
                item.row["needsDetails"] = json!(enrollment.is_some_and(|(_,_,v)|
                    v["media"]["workState"] == "details-under-review" || v["media"]["provisional"] == true));
                item.row["linked"] = json!(true);
                continue;
            }
            let page = pages.get(&thread).unwrap_or(&Value::Null);
            let card = interests
                .get(&("F95".into(), thread.clone()))
                .unwrap_or(&Value::Null);
            let bound = item.row["entity"]
                .as_str()
                .and_then(|id| by_media.get(id).copied());
            item.row["reconcileF95"] = json!(enrollment.is_some_and(|(_,_,remote)|
                remote["media"]["workState"] == "details-under-review"
                    && remote["media"]["externalRefs"].as_array().is_some_and(Vec::is_empty))
                && installed::canonical_target(item, page).is_some());
            if item.row["sharedThread"] == true {
                // Cross-page collisions cannot supply each other's tracking ID,
                // history or eligibility. Keep each actual account relationship.
                item.row["linked"] = json!(bound.is_some());
                item.row["unknown"] = json!(bound.is_none());
                item.row["unlinked"] = json!(false);
                item.row["ready"] = json!(false);
                if let Some((tracking, revision, remote)) = bound {
                    let needs = remote["media"]["workState"] == "details-under-review"
                        || remote["media"]["provisional"] == true;
                    item.row["needsDetails"] = json!(needs);
                    item.row["tracking"] = json!(tracking);
                    item.row["trackingRevision"] = json!(revision);
                    item.row["status"] = remote["status"].clone();
                    item.row["accountRating"] = remote["rating"].clone();
                    item.row["visibility"] = remote["visibility"].clone();
                    item.row["metadata"] = json!(needs);
                    if needs {
                        item.row["missing"] = json!(["catalog details"]);
                    }
                }
                continue;
            }
            let matching = if thread.is_empty() {
                bound
            } else {
                synced.iter().find(|(id, revision, remote)| {
                    page["state"] == "tracked"
                        && page["trackingId"] == *id
                        && page["trackingRevision"] == *revision
                        && remote["media"]["id"] == page["mediaId"]
                        && remote["savedWorkRevision"] == 1
                        && companion::verified_game_refs(remote)
                            .any(|(provider, external)| provider == "F95" && external == thread)
                })
            };
            let mut linked = false;
            let mut unknown = false;
            let mut absent = false;
            let mut missing = page["missing"].as_array().cloned().unwrap_or_default();
            let attempts = self.link_attempt(account, &thread)?;
            let account_page = enrollment;
            if let Some((tracking, _, remote)) = account_page {
                item.row["correctProfile"] =
                    json!(self.profile_correction(item, tracking, remote)?.is_some());
            }
            let supplement = account_page.filter(|(_, _, remote)| {
                page["state"] == "missing" && card["conflict"] != true
                    && !card["trackingId"].is_string() && attempts["state"] != "conflict"
                    && !attempts["expected"].is_object() && item.additional_f95(remote).is_some()
            });
            let matching = matching.or(supplement);
            item.row["addF95Source"] = json!(supplement.is_some());
            if let Some((tracking, revision, remote)) =
                account_page.filter(|(_, _, v)| v["media"]["workState"] == "details-under-review")
            {
                item.row["needsDetails"] = json!(true);
                item.row["legacyPage"] = json!(remote["media"]["provisional"] == true);
                item.row["tracking"] = json!(tracking);
                item.row["trackingRevision"] = json!(revision);
                item.row["linked"] = json!(true);
                item.row["unlinked"] = json!(false);
                item.row["ready"] = json!(false);
                item.row["visibility"] = remote["visibility"].clone();
                item.row["status"] = remote["status"].clone();
                item.row["accountRating"] = remote["rating"].clone();
                item.row["metadata"] = json!(true);
                item.row["missing"] = json!(["catalog details"]);
                item.row["pageState"] = page["state"].clone();
                item.row["hold"] = json!(if item.row["sourceConfirmed"] == true {
                    "Source linked. The public page still needs details."
                } else if page["state"] == "tracked" {
                    "Already tracked on a different page. Review both entries."
                } else {
                    "Page created. Catalog details still need review."
                });
                continue;
            }
            if matching.is_none() && page["mediaId"].is_string() && !item.matches_page(&page["title"], &page["creator"]) {
                unknown = true;
                item.hold("The current title or creator differs from the saved match. Review the local ID.");
            } else if let Some((id, _, remote)) = matching {
                linked = true;
                item.row["needsDetails"] = json!(false);
                item.row["tracking"] = json!(id);
                item.row["status"] = remote["status"].clone();
                item.row["accountRating"] = remote["rating"].clone();
                item.row["accountInstalled"] = remote["accountInstalledVersion"].clone();
                item.row["accountPlayed"] = remote["playedVersion"].clone();
                item.row["visibility"] = if page["visibility"].is_string() {
                    page["visibility"].clone()
                } else {
                    remote["visibility"].clone()
                };
                item.row["hold"] = json!("");
                if !thread.is_empty() && attempts["expected"].is_object() {
                    if self.verify_after_upload(
                        client,
                        account,
                        id,
                        remote,
                        page,
                        &attempts["expected"],
                    )? {
                        self.clear_attempt(account, &thread)?;
                        item.row["verified"] = json!(true);
                    } else {
                        missing.push(json!("history readback"));
                        item.hold("Account linked. Review the history difference before cleanup.");
                    }
                }
            } else if thread.is_empty() {
                missing.push(json!("provider ID"));
                absent = true; // unlinked local record, never proof of account absence
            } else if matches!(page["state"].as_str(), Some("ambiguous" | "unverified")) {
                unknown = true;
                missing.push(json!("verified page"));
                item.hold(if page["state"] == "ambiguous" {
                    "Multiple pages claim this thread. Review them on the Website."
                } else {
                    "Unverified source or private record. Check the Website before linking."
                });
            } else if page["state"] == "tracked"
                || card["conflict"] == true
                || card["trackingId"].is_string()
                || item.row["entity"].is_string()
                || synced.iter().any(|(_, _, remote)| {
                    companion::verified_game_refs(remote)
                        .any(|(kind, ext)| kind == "F95" && ext == thread)
                })
            {
                unknown = true;
                item.hold("Account and provider records disagree. Refresh or review the Website.");
            } else {
                absent = true;
                if page["state"] == "missing" {
                    missing.push(json!("catalog page"));
                }
                if page["mediaId"].as_str().is_some_and(|id| by_entity[id] > 1) {
                    item.hold("Several thread IDs refer to one shared work. Review them together.");
                }
                if !item.row["references"].as_array().is_some_and(Vec::is_empty) {
                    item.hold("Check additional provider IDs against the catalog first.");
                }
                if let Some(message) = attempts["message"].as_str() {
                    item.row["lastAttempt"] = json!(message);
                    item.row["deferred"] = json!(true);
                    item.row["retryAt"] = attempts["retryAt"].clone();
                    if attempts["retryAt"].as_i64().unwrap_or_default() > now
                        || (attempts["state"] == "conflict" && !item.checked.is_empty())
                    {
                        item.hold(message);
                    }
                }
                if preview
                    && item.row["hold"] == ""
                    && !item.checked.iter().all(|c| {
                        self.package_unchanged(
                            &c.install,
                            &c.fingerprint,
                            &c.identity,
                            c.bundled.then_some(thread.as_str()),
                        )
                        .unwrap_or(false)
                    })
                {
                    item.hold("The package changed. Rescan and identify it again.");
                }
            }
            if page["mediaId"].is_string() {
                item.row["entity"] = page["mediaId"].clone();
            }
            item.row["latest"] = page["version"].clone();
            item.row["catalogTitle"] = page["title"].clone();
            item.row["creator"] = page["creator"].clone();
            item.row["pageState"] = page["state"].clone();
            item.row["pageReady"] = page["pageReady"].clone();
            item.row["missing"] = json!(missing);
            item.row["metadata"] = json!(!missing.is_empty());
            item.row["linked"] = json!(linked);
            item.row["unlinked"] = json!(absent);
            item.row["unknown"] = json!(unknown);
            let eligible = absent && !thread.is_empty() && item.row["hold"] == "";
            let retryable = eligible && item.row["deferred"] == true;
            item.row["retryable"] = json!(retryable);
            // A deferred lookup has its own retry action and must not inflate
            // the ready count or be resubmitted by the next normal batch.
            let ready = eligible && (preview || !retryable);
            item.row["ready"] = json!(ready);
            if preview && ready {
                let approval = history_migration::digest(&(
                    account.origin.as_str(),
                    &account.id,
                    &account.generation,
                    &item.row["members"],
                    &item.row["installs"],
                    &item.body,
                    page,
                ))?;
                item.row["approval"] = json!(approval);
            }
        }
        // History readback can release a reserved installation on this very
        // call, including after a restart. Bind it before the UI asks for its
        // summary, rather than waiting for an unrelated second sync.
        if local.iter().any(|item| item.row["verified"] == true) {
            self.bind_verified_games(account, local)?;
        }
        Ok(())
    }

    fn bind_verified_games(&self, account: &catalog::Account, local: &mut [Local]) -> Result<()> {
        self.link_desktop_account(account)?;
        for item in local.iter_mut().filter(|item| item.row["linked"] == true) {
            let entity: Option<String> = self.db.query_row(
                "SELECT entity FROM desktop_account_media WHERE media=?",
                [item.media()], |r| r.get(0)
            ).optional()?;
            item.row["entity"] = json!(entity);
        }
        Ok(())
    }
}
