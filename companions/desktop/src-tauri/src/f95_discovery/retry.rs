//! One pass per observed package and search strategy. Persist a provider's
//! Retry-After in the same transaction as its interrupted lookup. Restarting
//! Desktop or selecting "Search again" cannot reset a provider cooldown.
use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

const RESOLVER: i64 = 3;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// Versions up to .42 reject unknown reason codes in f95_lookup. Keep the
// normal no-match result there. Only newer versions show the spelling hint.
fn stored(decision: &Decision) -> Result<String> {
    if decision.reason != Reason::SimilarTitles {
        return Ok(serde_json::to_string(decision)?);
    }
    let mut body = serde_json::to_value(decision)?;
    body["reason"] = json!(Reason::NoTitleCandidate);
    Ok(body.to_string())
}

fn stamp(evidence: &str, decision: &Decision) -> Result<String> {
    if decision.reason == Reason::SimilarTitles {
        return stamp(evidence, &serde_json::from_str(&stored(decision)?)?);
    }
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(evidence, decision))?)
    ))
}

// A repeated identical answer (e.g. two interrupted retries) must still
// advance the CAS token. Only the newest job can revise its own answer.
fn claim(stamp: &str, receipt: Option<&str>) -> String {
    match receipt {
        Some(nonce) => format!("{:x}", Sha256::digest(format!("{stamp}:{nonce}"))),
        None => stamp.to_owned(),
    }
}

// A project name in an authored Ren'Py configuration can corroborate a
// missing article. Never transmit a namespace, save path or project string.
pub(super) fn prefix(details: &Value) -> Option<&'static str> {
    if details["engine"] != "Ren'Py"
        || !matches!(
            details["namespaceSource"].as_str(),
            Some("RPA options.rpy" | "loose Ren’Py script")
        )
    {
        return None;
    }
    let identity = &details["fileIdentity"];
    let title = identity["title"].as_str()?;
    if !identity["conflictingTitles"].as_array()?.is_empty()
        || !crate::file_identity::meaningful(title)
    {
        return None;
    }
    let local = crate::metadata::identity_key(title);
    if local.chars().count() < 8
        || !matches!(identity["hints"].as_array()?.as_slice(),
        [only] if crate::metadata::identity_key(only.as_str()?)==local)
    {
        return None;
    }
    let (namespace, tail) = details["namespace"].as_str()?.rsplit_once('-')?;
    if !(4..=20).contains(&tail.len()) || !tail.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let key = crate::metadata::identity_key(namespace);
    ["My", "The"]
        .into_iter()
        .find(|p| key.strip_prefix(&p.to_ascii_lowercase()) == Some(local.as_str()))
}

struct Checkpoint {
    evidence: String,
    resolver: i64,
    result: String,
    receipt: String,
    failures: i64,
    retry_at: i64,
}

fn revised_search(decision: &Decision) -> bool {
    // A later complete title result can safely supersede a broad, capped
    // creator search, but must not change any existing selected ID.
    if decision.thread.is_some() {
        return matches!(
            decision.reason,
            Reason::FileTitleMatch | Reason::FilenameMatch
        ) && decision
            .queries
            .iter()
            .any(|q| q.limited && matches!(q.field.as_str(), "creator" | "keyword"))
            && decision
                .queries
                .iter()
                .all(|q| !q.limited || matches!(q.field.as_str(), "creator" | "keyword"));
    }
    matches!(
        decision.reason,
        Reason::NoTitleCandidate | Reason::SearchLimited | Reason::DifferentNamedPart
    )
}

impl Library {
    fn provider_until(&self) -> Result<i64> {
        let at: i64 = self.db.query_row(
            "SELECT coalesce(max(provider_until),0) FROM f95_search_checkpoint",
            [],
            |r| r.get(0),
        )?;
        Ok(if at > now() { at } else { 0 })
    }

    pub(crate) fn f95_search_resume_at(&self) -> Result<i64> {
        let retry_at=self.db.query_row("SELECT coalesce(min(k.retry_at),0)
             FROM f95_search_checkpoint k JOIN installation i ON i.id=k.installation
             JOIN f95_lookup d ON d.installation=i.id AND d.evidence=k.evidence
             WHERE k.resolver=? AND k.failures BETWEEN 1 AND 2 AND k.retry_at>? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id AND c.approved=0)
             AND NOT EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=i.id AND f.evidence=d.evidence)",
            params![RESOLVER,now()], |r| r.get::<_,i64>(0))?;
        Ok(self.provider_until()?.max(retry_at))
    }

    pub(in crate::f95_discovery) fn pending_searches(
        &self,
        retry: bool,
    ) -> Result<Vec<Installation>> {
        if self.provider_until()? > 0 {
            return Ok(vec![]);
        }
        let known = self.account_matches(retry)?;
        let veto=self.strings(
            "SELECT installation FROM desktop_link_candidate WHERE approved=0
             UNION SELECT f.installation FROM f95_confirmation f WHERE NOT EXISTS(
               SELECT 1 FROM desktop_link_candidate c WHERE c.installation=f.installation AND c.approved=1)",
            [])?.into_iter().collect::<BTreeSet<_>>();
        let checkpoints=self.db.prepare(
            "SELECT installation,evidence,resolver,result,failures,retry_at,receipt FROM f95_search_checkpoint")?
            .query_map([], |r|Ok((r.get::<_,String>(0)?,Checkpoint{evidence:r.get(1)?,resolver:r.get(2)?,
                result:r.get(3)?,failures:r.get(4)?,retry_at:r.get(5)?,receipt:r.get(6)?})))?
            .collect::<rusqlite::Result<HashMap<_,_>>>()?;
        let current_time = now();
        let parts = regex::Regex::new(r"(?i)\b(?:weeks?|chapters?|ch|episodes?|ep|seasons?|parts?)\.?\s*(?:\d|one\b|two\b|three\b)")?;
        let mut next = Vec::new();
        for mut row in self.f95_rows()? {
            if known.contains(&row.media)
                || !row.saved.is_empty()
                || row.install.file_identity.is_null()
                || veto.contains(&row.install.installation)
            {
                continue;
            }
            if row
                .current()
                .is_some_and(|d| d.thread.is_some() && !revised_search(d))
            {
                continue;
            }
            let prior = match &row.previous {
                Some((e, d)) => stamp(e, d)?,
                None => "new".into(),
            };
            let previous = checkpoints.get(&row.install.installation);
            if !retry && previous.is_some_and(|c| c.resolver == 2 && c.evidence == row.install.evidence
                && c.result == prior && c.failures == 0)
                && row.current().is_some_and(|d| d.reason != Reason::DifferentNamedPart
                    && !(d.reason == Reason::NoTitleCandidate && (parts.is_match(&row.install.title)
                        || row.install.file_identity["title"].as_str().is_some_and(|title| parts.is_match(title)))))
            {
                continue;
            }
            let receipt = previous.filter(|c| {
                c.evidence == row.install.evidence && c.resolver == RESOLVER && c.result == prior
            });
            let rank = match row.current() {
                None => 0,
                Some(_) if retry => 1,
                Some(_) if receipt.is_some() => {
                    let c = receipt.unwrap();
                    if c.failures == 0 || c.failures >= 3 || c.retry_at > current_time {
                        continue;
                    }
                    2
                }
                Some(d) if d.reason == Reason::LookupIncomplete => 2,
                Some(d) if revised_search(d) => {
                    // High-specificity corrections come before broad lookups.
                    if row.install.project_prefix.is_some() || d.thread.is_some() {
                        1
                    } else if d.reason == Reason::SearchLimited || d.candidates.is_empty() {
                        4
                    } else {
                        3
                    }
                }
                Some(_) => continue,
            };
            // Never let a cached spelling replace a competing decision or erase
            // another hit. Only this tiny local replay needs the previous titles.
            if row.install.declaration_alias.is_some() {
                if let Some(d) = row.current() {
                    if d.reason == Reason::NoTitleCandidate && d.thread.is_none()
                        && d.failure.is_none() && d.queries.iter().all(|q| !q.limited)
                    {
                        row.install.declaration_candidates = Some(serde_json::to_value(&d.candidates)?);
                    } else {
                        row.install.declaration_alias = None;
                    }
                }
            }
            row.install.cache_replay = row
                .current()
                .is_some_and(|d| revised_search(d) && d.failure.is_none() && !d.queries.is_empty());
            row.install.lookup_stamp = Some(claim(&prior, receipt.map(|c| c.receipt.as_str())));
            row.install.reply_receipt = Some(uuid::Uuid::new_v4().to_string());
            next.push((rank, row.install));
        }
        next.sort_by_key(|(rank, _)| *rank);
        Ok(next.into_iter().map(|(_, install)| install).collect())
    }

    pub(in crate::f95_discovery) fn commit_search(
        &self,
        id: &str,
        evidence: &str,
        answer: &Decision,
    ) -> Result<bool> {
        answer.validate()?;
        // Prepare all serialized values before reserving the single writer.
        let new_body = stored(answer)?;
        let new_stamp = stamp(evidence, answer)?;
        let tx = crate::database::writer(&self.db, "lookup")?;
        let current:Option<(String,String,Option<String>,String)> = tx.query_row(
            "SELECT i.path,i.title,i.launcher,o.details FROM installation i
             JOIN observation o ON o.installation=i.id WHERE i.id=? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM f95_confirmation c WHERE c.installation=i.id AND c.evidence=?)
             AND NOT EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id AND c.approved=0)
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id AND p.domain='GAME' AND lower(p.provider)='f95')",
             params![id,evidence],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        let Some((path, title, launcher, details)) = current else {
            return Ok(false);
        };
        if key(
            &path,
            &title,
            launcher.as_deref(),
            &serde_json::from_str(&details)?,
        )? != evidence
        {
            return Ok(false);
        }
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT evidence,decision FROM f95_lookup WHERE installation=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let old = prior
            .map(|(e, body)| -> Result<_> {
                let d: Decision = serde_json::from_str(&body)?;
                let old_stamp = stamp(&e, &d)?;
                Ok((e, d, old_stamp))
            })
            .transpose()?;
        let old_stamp = old.as_ref().map_or("new", |(_, _, s)| s.as_str());
        let checkpoint:Option<(String,i64,bool)>=tx.query_row(
            "SELECT receipt,failures,similar FROM f95_search_checkpoint WHERE installation=? AND evidence=? AND result=? AND resolver=?",
            params![id,evidence,old_stamp,RESOLVER],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let expected = answer.lookup_stamp.as_deref().unwrap_or("new");
        let revision = expected == "revision";
        let receipt = answer.reply_receipt.as_deref().unwrap_or("");
        if revision {
            if receipt.is_empty()
                || checkpoint
                    .as_ref()
                    .is_none_or(|(last, _, _)| last != receipt)
            {
                return Ok(false);
            }
        } else if expected
            != claim(
                old_stamp,
                checkpoint.as_ref().map(|(last, _, _)| last.as_str()),
            )
        {
            return Ok(false);
        }
        let failure = answer.failure.as_deref();
        let interrupted = failure.is_some() || answer.reason == Reason::LookupIncomplete;
        let mut preserve = false;
        if let Some((_, previous, _)) = old.as_ref().filter(|(e, _, _)| e == evidence) {
            if let Some(thread) = previous.accepted_thread() {
                // A reply cannot exchange one selected ID for a different one.
                // A second pass in this same job may explicitly reopen a tie.
                if answer.accepted_thread() != Some(thread)
                    && !(revision
                        && matches!(
                            answer.reason,
                            Reason::CompetingThreads | Reason::ConflictingTieEvidence
                        )
                        && answer.candidates.iter().any(|c| c.id == thread))
                {
                    preserve = true;
                }
            }
            if interrupted && previous.failure.is_none() {
                preserve = true;
            }
        }
        let at = now();
        let failures = if interrupted {
            checkpoint
                .as_ref()
                .map_or(1, |(_, f, _)| f.saturating_add(1))
        } else {
            0
        };
        let provider_until = if failure == Some("rate_limited") || answer.retry_after.is_some() {
            at.saturating_add(answer.retry_after.unwrap_or(300).max(1))
        } else {
            0
        };
        let retry_at = match failures {
            0 => 0,
            1 => at + 300,
            2 => at + 1800,
            _ => at + 86_400,
        }
        .max(provider_until);
        if !preserve {
            tx.execute("INSERT INTO f95_lookup(installation,evidence,decision) VALUES(?,?,?)
               ON CONFLICT(installation) DO UPDATE SET evidence=excluded.evidence,decision=excluded.decision",
               params![id,evidence,new_body])?;
        }
        let claim_receipt = if revision || preserve || receipt.is_empty() {
            format!("closed-{}", uuid::Uuid::new_v4())
        } else {
            receipt.to_owned()
        };
        let similar = if preserve {
            checkpoint.is_some_and(|(_, _, hint)| hint)
        } else {
            answer.reason == Reason::SimilarTitles
        };
        tx.execute("INSERT INTO f95_search_checkpoint(installation,evidence,resolver,result,receipt,failures,retry_at,provider_until,checked,similar)
             VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(installation) DO UPDATE SET evidence=excluded.evidence,
             resolver=excluded.resolver,result=excluded.result,receipt=excluded.receipt,failures=excluded.failures,
             retry_at=excluded.retry_at,provider_until=max(provider_until,excluded.provider_until),checked=excluded.checked,similar=excluded.similar",
             params![id,evidence,RESOLVER,if preserve{old_stamp}else{&new_stamp},
             claim_receipt,failures,retry_at,provider_until,at,similar])?;
        tx.commit()?;
        Ok(!preserve)
    }
}
