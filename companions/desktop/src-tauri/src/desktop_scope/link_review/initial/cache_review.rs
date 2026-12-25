//! Offline reconciliation via the normal local-library CLI. Import only
//! suggestions from complete saved searches, reviewed package credits or
//! public ID comparisons with independent evidence from the current package.
//! A limited or contested search always remains a review-only suggestion.
//! This path cannot sign in, approve, enroll, create or merge a game.
use super::*;
mod credit;
mod reference;
use package_match::receipt::{listing_tags, proof};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct ReferenceBinding {
    media: String,
    fingerprint: String,
}

#[derive(Serialize, Deserialize)]
struct Change {
    #[serde(default, skip_serializing_if="Option::is_none")]
    reference: Option<ReferenceBinding>,
    installation: String,
    evidence: String,
    thread: String,
    before: String,
    after: String,
    context: String,
    receipt: String,
}

struct Observation {
    decision: String,
    fingerprint: String,
    launcher: Option<String>,
    details: Value,
    context: String,
}

impl Library {
    fn cache_scope(&self, profile: &str) -> Result<(String, String)> {
        ensure!(
            !self.scoped,
            "Use the local library CLI for offline proposals."
        );
        let owners = self
            .db
            .prepare("SELECT origin,account FROM companion_cursor LIMIT 2")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let [(origin, owner)] = owners.as_slice() else {
            anyhow::bail!("Choose one previously synced Desktop profile.");
        };
        let key = crate::desktop_scope::owner_key(&catalog::origin(origin)?, owner);
        ensure!(
            profile == key
                && self.home.file_name().and_then(|v| v.to_str()) == Some(profile)
                && self
                    .home
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|v| v == "profiles"),
            "Choose the matching Desktop profile under profiles."
        );
        Ok((origin.clone(), owner.clone()))
    }

    fn cache_observation(
        &self,
        install: &str,
        evidence: &str,
        thread: &str,
        index: &ownership::Ownership,
    ) -> Result<Option<Observation>> {
        // Resolve only empty decisions in a finished scan. A current or
        // historical confirmation, conflicting copy or pending edit wins.
        let row=self.db.query_row(
            "SELECT i.media_id,d.decision,o.details,i.launcher,i.path,i.title,
              (SELECT json_array(rating,status,progress) FROM personal WHERE media_id=i.media_id),
              (SELECT json_array(launcher,version,post_backup) FROM preference WHERE installation=i.id),
              (SELECT json_array(evidence,result,receipt,resolver,checked) FROM f95_search_checkpoint WHERE installation=i.id)
             FROM installation i JOIN observation o ON o.installation=i.id
             JOIN scan_state s ON s.path=i.root AND s.state='complete'
             JOIN f95_lookup d ON d.installation=i.id AND d.evidence=?2
             WHERE i.id=?1 AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id AND upper(p.provider)='F95')
             AND NOT EXISTS(SELECT 1 FROM installation j WHERE j.media_id=i.media_id AND (
                EXISTS(SELECT 1 FROM f95_declined_match t WHERE t.installation=j.id AND t.thread_id=?3) OR
                EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=j.id) OR
                EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=j.id) OR
                EXISTS(SELECT 1 FROM installation_source t WHERE t.installation=j.id AND upper(t.provider)='F95')))
             AND NOT EXISTS(SELECT 1 FROM f95_lookup other JOIN installation j ON j.id=other.installation
                WHERE j.id<>i.id AND json_extract(other.decision,'$.thread.id') IS NOT NULL
                AND (j.media_id=i.media_id OR json_extract(other.decision,'$.thread.id')=?3))",
             params![install,evidence,thread], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
                 r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,
                 r.get::<_,Option<String>>(6)?,r.get::<_,Option<String>>(7)?,r.get::<_,Option<String>>(8)?))).optional()?;
        let Some((media, decision, raw, launcher, path, title, personal, preference, checkpoint)) =
            row
        else {
            return Ok(None);
        };
        let Some(binding) = index.binding(&media, thread) else {
            return Ok(None);
        };
        if !binding.permits(&json!({"state":"missing"})) {
            return Ok(None);
        }
        let details: Value = serde_json::from_str(&raw)?;
        if f95_discovery::key(&path, &title, launcher.as_deref(), &details)? != evidence {
            return Ok(None);
        }
        let Some(fingerprint) = details["fingerprint"]
            .as_str()
            .or_else(|| details["linkFingerprint"].as_str())
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
        else {
            return Ok(None);
        };
        let context =
            history_migration::digest(&(media, raw, personal, preference, checkpoint, binding))?;
        Ok(Some(Observation {
            decision,
            fingerprint,
            launcher,
            details,
            context,
        }))
    }
}

// A search keeps tags only for its chosen result. Read the latest matching
// listing for the proposed winner. Verify the complete original receipt
// and all fields again before accepting a suggestion.
fn cached_thread(db: &Connection, candidate: &Value) -> Result<Option<Value>> {
    let raw = db
        .query_row(
            "SELECT metadata FROM listing WHERE thread=? AND title=?
        ORDER BY seen DESC LIMIT 1",
            params![candidate["id"].as_str(), candidate["title"].as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let stored: Value = serde_json::from_str(&raw)?;
    let tags = listing_tags(&stored);
    let mut selected = candidate.clone();
    if !tags.is_empty() {
        selected["tags"] = json!(tags);
    }
    Ok(Some(selected))
}

// A short authored name can point to the whole packaged title. This only
// admits a query for replay. The current package, executable, version,
// source receipt and unique listing must still prove that exact basis.
fn declared_query(row: &Value, candidate: &Value) -> Option<&'static str> {
    if row["engine"] != "Ren'Py" {
        return None;
    }
    let short = row["fileIdentity"]["title"].as_str().filter(|s| !s.is_empty())?;
    let title = candidate["title"].as_str()?;
    if title.strip_prefix("The ") == Some(short) {
        Some(f95_discovery::declared::ARTICLE)
    } else if title.strip_suffix(short).is_some_and(|name| name.ends_with("'s ")) {
        Some(f95_discovery::declared::NAMED)
    } else {
        None
    }
}

fn proposal(
    current: &Value,
    answer: &Value,
    observed: Observation,
    catalog: &Connection,
) -> Result<Option<(Change, Value)>> {
    let old: Value = serde_json::from_str(&observed.decision)?;
    let thread = &answer["thread"];
    let Some(id) = thread["id"].as_str() else {
        return Ok(None);
    };
    let Some([query]) = answer["queries"].as_array().map(Vec::as_slice) else {
        return Ok(None);
    };
    let Some(term) = query["term"].as_str() else {
        return Ok(None);
    };
    let Some(prior) = old["queries"].as_array() else {
        return Ok(None);
    };
    let same_work = |item: &Value| {
        ["id", "title", "creator"]
            .iter()
            .all(|k| item[*k] == thread[*k])
    };
    if !matches!(
        old["reason"].as_str(),
        Some("no_title_candidate" | "search_limited")
    ) || !old["thread"].is_null()
        || !old["failure"].is_null()
        || old["reason"] != current["reason"]
        || !matches!(
            answer["reason"].as_str(),
            Some("file_title_match" | "filename_match")
        )
        || !answer["failure"].is_null()
        || query["field"] != "catalogue"
        || query["pages"] != 0
        || query["limited"] != false
        || !old["candidates"]
            .as_array()
            .is_some_and(|items| items.iter().any(same_work))
        || prior.iter().any(|q| {
            q["limited"] == true && !matches!(q["field"].as_str(), Some("keyword" | "creator"))
        })
    {
        return Ok(None);
    }
    let mut decision = answer.clone();
    // A single-result replay and a complete Unity project response are separate
    // proof paths. Neither may discard an existing competitor or a rejection.
    decision["candidates"] = old["candidates"].clone();
    let project = query["results"] != 1;
    if project {
        if old["reason"] != "no_title_candidate"
            || answer["reason"] != "filename_match"
            || answer["candidates"] != old["candidates"]
            || !matches!(prior.first(), Some(q) if q["field"]=="search" && q["pages"]==1 && q["results"]==query["results"])
            || package_match::unity_project::selection(current) != Some((id, term))
        {
            return Ok(None);
        }
        // No extra request was made. Keep all original search receipts.
        decision["queries"] = old["queries"].clone();
    } else if !matches!(answer["candidates"].as_array().map(Vec::as_slice),Some([selected]) if same_work(selected))
        || !prior.iter().any(|q| {
            q["term"] == term
                && q["results"] == 1
                && q["limited"] == false
                && matches!(
                    q["field"].as_str(),
                    Some("search" | "first_words" | "variant")
                )
        })
    {
        return Ok(None);
    }
    let alias = declared_query(current, thread)
        .filter(|_| current["fileIdentity"]["title"] == term);
    if alias.is_some() {
        if project || old["reason"] != "no_title_candidate" || answer["reason"] != "file_title_match"
            || !prior.iter().any(|q| {
                q["field"] == "search" && q["term"] == term && q["pages"] == 1
                    && q["results"] == 1 && q["limited"] == false
            })
        {
            return Ok(None);
        }
        // Retain the entire original search. A shorter offline response
        // must not conceal a limited or conflicting second query.
        decision["queries"] = old["queries"].clone();
    }
    let mut rebuilt = current.clone();
    for field in ["candidates", "thread", "queries", "failure", "reason"] {
        rebuilt[field] = decision[field].clone();
    }
    let Some(exe) = observed
        .launcher
        .as_deref()
        .map(Path::new)
        .or_else(|| package_match::paired_launcher(&rebuilt, &observed.details))
    else {
        return Ok(None);
    };
    let Some((basis, batch)) =
        package_match::eligible_with_receipt(&rebuilt, &observed.details, exe, catalog)
    else {
        return Ok(None);
    };
    if alias.is_some_and(|expected| basis != expected) {
        return Ok(None);
    }
    let receipt = match (project, batch) {
        (true, Some(complete)) => complete,
        (false, None) => {
            let Some(single) = proof(catalog, term, thread)? else {
                return Ok(None);
            };
            single
        }
        _ => return Ok(None),
    };
    let record = Change {
        reference: None,
        installation: current["installation"].as_str().unwrap().to_owned(),
        evidence: current["evidence"].as_str().unwrap().to_owned(),
        thread: id.to_owned(),
        context: observed.context,
        receipt,
        before: observed.decision,
        after: decision.to_string(),
    };
    let summary = json!({"installation":record.installation,"thread":id,"title":thread["title"],
        "creator":thread["creator"],"basis":basis,"previous":old["reason"]});
    Ok(Some((record, summary)))
}

fn changed() -> anyhow::Error {
    anyhow::anyhow!("A proposal, file or account association changed. Preview the current saved searches again.")
}

impl Library {
    fn write_cache_changes(
        &self,
        profile: &str,
        changes: &[Change],
        stamp: (i64, u64),
        undo: Option<&str>,
    ) -> Result<Value> {
        let body = serde_json::to_string(changes)?;
        let receipt = undo
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let tx = crate::database::writer(&self.db, "cache_review")?;
        if self.discovery_stamp()? != stamp {
            return Err(changed());
        }
        for change in changes {
            if let Some(reference) = &change.reference {
                let count = if undo.is_some() {
                    tx.execute(
                        "DELETE FROM f95_review_reference WHERE installation=? AND media=? AND evidence=?
                         AND fingerprint=? AND body=? AND receipt=?",
                        params![change.installation,reference.media,change.evidence,reference.fingerprint,change.after,receipt])?
                } else {
                    tx.execute(
                        "INSERT INTO f95_review_reference(installation,media,evidence,fingerprint,body,receipt)
                         SELECT ?1,?2,?3,?4,?5,?6 WHERE EXISTS(
                            SELECT 1 FROM f95_lookup WHERE installation=?1 AND evidence=?3 AND decision=?7
                         ) ON CONFLICT(installation) DO NOTHING",
                        params![change.installation,reference.media,change.evidence,reference.fingerprint,
                            change.after,receipt,change.before])?
                };
                if count != 1 { return Err(changed()); }
                continue;
            }
            let (before, after) = if undo.is_some() {
                (&change.after, &change.before)
            } else {
                (&change.before, &change.after)
            };
            let count=tx.execute("UPDATE f95_lookup SET decision=? WHERE installation=? AND evidence=? AND decision=?",
                params![after,change.installation,change.evidence,before])?;
            if count != 1 {
                return Err(changed());
            }
        }
        if undo.is_some() {
            if tx.execute(
                "DELETE FROM f95_cache_action WHERE receipt=? AND profile=? AND body=?",
                params![receipt, profile, body],
            )? != 1
            {
                return Err(changed());
            }
        } else {
            tx.execute(
                "INSERT INTO f95_cache_action(receipt,profile,body) VALUES(?,?,?)",
                params![receipt, profile, body],
            )?;
        }
        tx.commit()?;
        Ok(json!({"receipt":receipt,"count":changes.len(),"undone":undo.is_some()}))
    }

    pub(crate) fn f95_cache_review(
        &self,
        profile: &str,
        mode: &str,
        rows: &[Value],
        approval: Option<&str>,
    ) -> Result<Value> {
        let stamp = self.discovery_stamp()?;
        let (origin, owner) = self.cache_scope(profile)?;
        if mode != "queue" {
            ensure!(!self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM companion_interest_coverage
                 WHERE origin=? AND account=? AND complete=0)",
                params![origin,owner], |r|r.get::<_,bool>(0))?,
                "The account library is still refreshing. Finish sync and preview again.");
        }
        ensure!(matches!(mode,"queue"|"preview"|"apply"|"undo") &&
            matches!(mode,"apply"|"undo")==approval.is_some() &&
            (!matches!(mode,"queue"|"undo") || rows.is_empty()) && rows.len()<=250,
            "Choose queue, preview, apply with a preview digest, or undo with a receipt. Use at most 250 proposals.");
        let index = ownership::Ownership::read(self, &origin, &owner)?;
        if mode == "undo" {
            let receipt = approval.unwrap();
            let body: String = self
                .db
                .query_row(
                    "SELECT body FROM f95_cache_action WHERE receipt=? AND profile=?",
                    params![receipt, profile],
                    |r| r.get(0),
                )
                .optional()?
                .context("No active undo receipt in this profile.")?;
            let changes: Vec<Change> = serde_json::from_str(&body)?;
            for change in &changes {
                // This undo only removes the precise supplemental hint with
                // its own receipt. A newer search or decision stays intact.
                if change.reference.is_some() { continue; }
                let current = self
                    .cache_observation(
                        &change.installation,
                        &change.evidence,
                        &change.thread,
                        &index,
                    )?
                    .ok_or_else(changed)?;
                if current.context != change.context || current.decision != change.after {
                    return Err(changed());
                }
            }
            return self.write_cache_changes(profile, &changes, stamp, Some(receipt));
        }
        let discovery = self.f95_search_results()?;
        let current = discovery["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["installation"].as_str().unwrap(), r))
            .collect::<BTreeMap<_, _>>();
        let mut queue = BTreeMap::new();
        for item in self.f95_queue(false)? {
            let Some(row) = current.get(item.installation.as_str()) else {
                continue;
            };
            if matches!(
                row["reason"].as_str(),
                Some("no_title_candidate" | "search_limited")
            ) && row["thread"].is_null()
                && row["candidates"].as_array().is_some_and(|v| !v.is_empty())
            {
                let queued = serde_json::to_value(&item)?;
                if queued["cacheReplay"] == true {
                    queue.insert(item.installation, queued);
                }
            }
        }
        let catalog = package_match::open(&self.home).context(
            "This profile has no readable F95 catalog. Let Desktop finish searching first.",
        )?;
        let catalog_stamp = || catalog.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0));
        let version = catalog_stamp()?;
        if mode == "queue" {
            if self.discovery_stamp()? != stamp {
                return Err(changed());
            }
            return Ok(json!({"catalogue":self.home.join("f95-catalogue.sqlite3"),
                "rows":queue.into_values().collect::<Vec<_>>() }));
        }
        let mut seen = BTreeSet::new();
        let mut works = BTreeSet::new();
        let mut proposals = BTreeMap::new();
        let mut held = Vec::new();
        for message in rows {
            let id = message["installation"]
                .as_str()
                .context("Each proposal needs its queued installation.")?;
            ensure!(
                matches!(message["event"].as_str(), Some("row" | "credit" | "reference"))
                    && seen.insert(id)
                    && message["revision"].is_null()
                    && message["cover"].is_null(),
                "Use distinct saved results, developer credits or public ID comparisons."
            );
            let raw = &message["decision"];
            let answer = if message["event"] != "row" {
                None
            } else {
                let answer: f95_discovery::Decision =
                    serde_json::from_value(raw.clone()).context("Invalid saved search response.")?;
                answer.validate()?;
                Some(answer)
            };
            let thread = match &answer {
                Some(value) => value.accepted_thread(),
                None => message["thread"].as_str().filter(|id| f95_discovery::public_thread(id)),
            }.context("Each proposal needs a valid public thread number.")?;
            let eligible = || -> Result<Option<(Change, Value)>> {
                let Some(&row) = current.get(id) else {
                    return Ok(None);
                };
                if answer.is_some() && !queue.get(id).is_some_and(|queued|
                    raw["lookupStamp"] == queued["lookupStamp"] && raw["replyReceipt"].is_string()
                        && queued["version"] == row["version"])
                {
                    return Ok(None);
                }
                let evidence = row["evidence"].as_str().unwrap();
                let Some(observed) = self.cache_observation(id, evidence, thread, &index)? else {
                    return Ok(None);
                };
                let fingerprint = observed.fingerprint.clone();
                let result = match &answer {
                    Some(answer) => proposal(row, &serde_json::to_value(answer)?, observed, &catalog)?,
                    None if message["event"] == "reference" => self.reference_proposal(row, message, observed, &catalog)?,
                    None => self.credit_proposal(row, message, observed, &catalog)?,
                };
                if result.is_some()
                    && !self
                        .package_unchanged(id, &fingerprint, &row["fileIdentity"], None)
                        .unwrap_or(false)
                {
                    return Ok(None);
                }
                Ok(result)
            };
            if let Some((change, summary)) = eligible()? {
                let media = current[id]["media"].as_str().unwrap();
                ensure!(works.insert(("thread",thread.to_owned())) && works.insert(("media",media.to_owned())),
                    "These proposals share an identity. Review those installations together in Desktop.");
                proposals.insert(id, (change, summary));
            } else {
                held.push(json!({"installation":id,"reason":"Existing decision, changed file, conflicting ownership or incomplete evidence"}));
            }
        }
        let (changes, candidates): (Vec<_>, Vec<_>) = proposals.into_values().unzip();
        let digest = history_migration::digest(&(profile, &changes))?;
        if stamp != self.discovery_stamp()? || version != catalog_stamp()? {
            return Err(changed());
        }
        if mode == "preview" {
            return Ok(
                json!({"count":changes.len(),"digest":digest,"candidates":candidates,"held":held}),
            );
        }
        if changes.is_empty() || approval != Some(digest.as_str()) {
            return Err(changed());
        }
        self.write_cache_changes(profile, &changes, stamp, None)
    }
}
// The signed workflow can re-evaluate an earlier complete single-result
// search, even when no CLI proposal was staged. This overlay never changes
// f95_lookup. Its digest binds the old decision AND the verified receipt.
// Both are reconstructed again before the normal confirmation transaction.
impl Library {
    pub(super) fn review_discovery(
        &self,
        origin: &str,
        owner: &str,
        include_cache: bool,
        scheduled: Option<&str>,
    ) -> Result<Value> {
        let mut discovery = self.f95_search_results()?;
        if !include_cache {
            return Ok(discovery);
        }
        // Rechecking one ID still needs every possible owner of that ID
        // and every sibling copy. Unrelated saved searches cannot affect it.
        let targets = scheduled.map(|id| {
            discovery["rows"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| {
                    row["thread"]["id"] == id
                        || row["candidates"]
                            .as_array()
                            .is_some_and(|entries| entries.iter().any(|item| item["id"] == id))
                })
                .filter_map(|row| row["media"].as_str().map(str::to_owned))
                .collect::<BTreeSet<_>>()
        });
        let Some(catalog) = package_match::open(&self.home) else {
            return Ok(discovery);
        };
        let has_receipts=catalog.query_row(
            "SELECT count(*)=2 FROM sqlite_master WHERE type='table' AND name IN ('listing','receipt')",[],
            |row|row.get::<_,bool>(0)).unwrap_or(false);
        if !has_receipts {
            return Ok(discovery);
        }
        let version = || catalog.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0));
        let before = version()?;
        let mut index = None;
        for row in discovery["rows"].as_array_mut().unwrap() {
            if targets
                .as_ref()
                .is_some_and(|media| !media.contains(row["media"].as_str().unwrap()))
            {
                continue;
            }
            if !matches!(
                row["reason"].as_str(),
                Some("no_title_candidate" | "search_limited")
            ) || !row["thread"].is_null()
                || !row["failure"].is_null()
            {
                continue;
            }
            let Some(candidates) = row["candidates"].as_array() else {
                continue;
            };
            let Some(queries) = row["queries"].as_array() else {
                continue;
            };
            let mut winners = BTreeMap::new();
            let project = package_match::unity_project::selection(row);
            for candidate in candidates {
                let (Some(id), Some(title)) =
                    (candidate["id"].as_str(), candidate["title"].as_str())
                else {
                    continue;
                };
                if !f95_discovery::public_thread(id) {
                    continue;
                }
                let key = metadata::identity_key(title);
                let declared = declared_query(row, candidate)
                    .and_then(|_| row["fileIdentity"]["title"].as_str());
                for (term, complete_project) in queries
                    .iter()
                    .filter(|q| {
                        q["results"] == 1
                            && q["limited"] == false
                            && matches!(
                                q["field"].as_str(),
                                Some("search" | "first_words" | "variant")
                            )
                    })
                    .filter_map(|q| q["term"].as_str())
                    .filter(|v| v.is_ascii() && !v.is_empty()
                        && (metadata::identity_key(v) == key || declared == Some(*v)))
                    .map(|v| (v, false))
                    .chain(
                        project
                            .filter(|(selected, _)| *selected == id)
                            .map(|(_, term)| (term, true)),
                    )
                {
                    if index.is_none() {
                        index = Some(ownership::Ownership::read(self, origin, owner)?);
                    }
                    let Some(observed) = self.cache_observation(
                        row["installation"].as_str().unwrap(),
                        row["evidence"].as_str().unwrap(),
                        id,
                        index.as_ref().unwrap(),
                    )?
                    else {
                        continue;
                    };
                    let selected = if !complete_project && row["fileIdentity"]["title"].is_string()
                    {
                        "file_title_match"
                    } else {
                        "filename_match"
                    };
                    let Some(thread) = cached_thread(&catalog, candidate)? else {
                        continue;
                    };
                    let choices = if complete_project {
                        candidates.as_slice()
                    } else {
                        std::slice::from_ref(candidate)
                    };
                    let answer = json!({"thread":thread,"candidates":choices,"reason":selected,"failure":null,
                        "queries":[{"field":"catalogue","term":term,"pages":0,"results":choices.len(),"limited":false}]});
                    if let Some((change, _)) = proposal(row, &answer, observed, &catalog)? {
                        winners.insert(id.to_owned(), change);
                    }
                }
            }
            if winners.len() != 1 {
                continue;
            }
            let change = winners.into_values().next().unwrap();
            let overlay: Value = serde_json::from_str(&change.after)?;
            row["_cacheProof"] = json!(history_migration::digest(&change)?);
            row["_cacheBefore"] = json!(history_migration::digest(&change.before)?);
            for field in ["thread", "candidates", "queries", "reason", "failure"] {
                row[field] = overlay[field].clone();
            }
        }
        if before != version()? {
            return Err(changed());
        }
        Ok(discovery)
    }
}

#[cfg(test)]
mod tests;
