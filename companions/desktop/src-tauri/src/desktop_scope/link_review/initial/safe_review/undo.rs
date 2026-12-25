//! Only undo our exact local confirmation. A newer choice, changed installation
//! or newly bound page protects the whole group. No remote work is undone here.
use super::*;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, PartialEq)]
struct Choice {
    evidence: String,
    fingerprint: String,
    thread: String,
    reason: String,
    approved: bool,
}

#[derive(Serialize, Deserialize)]
pub(in crate::desktop_scope::link_review::initial) struct Change {
    installation: String,
    media: String,
    page: Option<String>,
    tracking: Option<String>,
    identity: Value,
    lookup: String,
    before: Option<Choice>,
    after: Choice,
}

fn choice(db: &Connection, id: &str) -> Result<Option<Choice>> {
    Ok(db
        .query_row(
            "SELECT evidence,fingerprint,thread,reason,approved FROM desktop_link_candidate
        WHERE installation=?",
            [id],
            |r| {
                Ok(Choice {
                    evidence: r.get(0)?,
                    fingerprint: r.get(1)?,
                    thread: r.get(2)?,
                    reason: r.get(3)?,
                    approved: r.get(4)?,
                })
            },
        )
        .optional()?)
}

pub(in crate::desktop_scope::link_review::initial) fn previous(
    db: &Connection,
    copy: &Candidate<'_>,
) -> Result<Change> {
    let row = copy.row;
    let installation = row["installation"].as_str().ok_or_else(changed)?;
    Ok(Change {
        installation: installation.into(),
        media: row["media"].as_str().ok_or_else(changed)?.into(),
        page: copy.binding.page.clone(),
        tracking: copy.binding.tracking.clone(),
        identity: row["fileIdentity"].clone(),
        lookup: history_migration::digest(&copy.lookup)?,
        before: choice(db, installation)?,
        after: Choice {
            evidence: row["evidence"].as_str().ok_or_else(changed)?.into(),
            fingerprint: copy.fingerprint.clone(),
            thread: row["thread"].to_string(),
            reason: copy.kind().into(),
            approved: true,
        },
    })
}

impl Change {
    fn unchanged(
        &self,
        library: &Library,
        index: &ownership::Ownership,
        thread: &str,
    ) -> Result<bool> {
        let db = &library.db;
        let Some(binding) = index.binding(&self.media, thread) else {
            return Ok(false);
        };
        if binding.page != self.page
            || binding.tracking != self.tracking
            || choice(db, &self.installation)?.as_ref() != Some(&self.after)
        {
            return Ok(false);
        }
        let current=db.query_row(
            "SELECT i.path,i.title,i.launcher,o.details,d.decision FROM installation i
             JOIN observation o ON o.installation=i.id
             JOIN scan_state s ON s.path=i.root AND s.state='complete'
             JOIN f95_confirmation f ON f.installation=i.id AND f.evidence=?2 AND f.thread=?3
             JOIN f95_lookup d ON d.installation=i.id AND d.evidence=?2
             WHERE i.id=?1 AND i.available=1 AND i.media_id=?4
             AND NOT EXISTS(SELECT 1 FROM provider_ref p WHERE p.media_id=i.media_id AND upper(p.provider)='F95')
             AND NOT EXISTS(SELECT 1 FROM installation_source t WHERE t.installation=i.id AND upper(t.provider)='F95' AND t.external_id<>?5)",
             params![self.installation,self.after.evidence,self.after.thread,self.media,thread],
             |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
                r.get::<_,String>(3)?,r.get::<_,String>(4)?))).optional()?;
        let Some((path, title, launcher, raw, lookup)) = current else {
            return Ok(false);
        };
        let details = serde_json::from_str(&raw)?;
        Ok(history_migration::digest(&lookup)? == self.lookup
            && f95_discovery::key(&path, &title, launcher.as_deref(), &details)?
                == self.after.evidence
            && library
                .package_unchanged(
                    &self.installation,
                    &self.after.fingerprint,
                    &self.identity,
                    None,
                )
                .unwrap_or(false))
    }

    fn restore(&self, db: &Connection) -> Result<()> {
        let removed = db.execute(
            "DELETE FROM f95_confirmation WHERE installation=? AND evidence=? AND thread=?",
            params![self.installation, self.after.evidence, self.after.thread],
        )?;
        // As with single-game Undo, keep a rejection if there was no earlier
        // choice. Automatic discovery must not immediately link it again.
        let old = self.before.as_ref().unwrap_or(&self.after);
        let saved=db.execute(
            "UPDATE desktop_link_candidate SET evidence=?,fingerprint=?,thread=?,reason=?,approved=?
             WHERE installation=? AND evidence=? AND fingerprint=? AND thread=? AND reason=? AND approved=1",
            params![old.evidence,old.fingerprint,old.thread,old.reason,
                self.before.as_ref().is_some_and(|choice|choice.approved),
                self.installation,self.after.evidence,self.after.fingerprint,self.after.thread,self.after.reason])?;
        if removed != 1 || saved != 1 {
            return Err(changed());
        }
        Ok(())
    }
}

impl Library {
    pub(super) fn undo_matches(&self, origin: &str, owner: &str, receipt: &str) -> Result<Value> {
        let stamp = self.discovery_stamp()?;
        let summary = self.job_summary(origin, owner, receipt)?;
        let index = ownership::Ownership::read(self, origin, owner)?;
        let mut restore = vec![];
        let mut protected = 0;
        {
            let mut query = self.db.prepare(
                "SELECT thread,changes,proposal FROM desktop_safe_match
                WHERE receipt=? AND origin=? AND owner=? AND state='linked'",
            )?;
            let rows = query
                .query_map(params![receipt, origin, owner], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(query);
            for (id, raw, proposal) in rows {
                let changes: Vec<Change> = serde_json::from_str(&raw)?;
                let plan: Value = serde_json::from_str(&proposal)?;
                ensure!(
                    !changes.is_empty()
                        && plan["thread"] == id
                        && plan["installations"]
                            .as_array()
                            .is_some_and(|items| items.len() == changes.len()
                                && items
                                    .iter()
                                    .zip(&changes)
                                    .all(|(item, change)| item["installation"]
                                        == change.installation
                                        && item["media"] == change.media)),
                    "The saved review is incomplete. No links were changed."
                );
                // File checks run before the transaction. Even the last copy
                // in a group must agree before any writes to that group.
                let mut valid = true;
                for change in &changes {
                    if !change.unchanged(self, &index, &id)? {
                        valid = false;
                        break;
                    }
                }
                if valid {
                    restore.push((id, changes));
                } else {
                    protected += changes.len();
                }
            }
        }
        let mut undone = 0;
        let tx = crate::database::writer(&self.db, "match_undo")?;
        if stamp != self.discovery_stamp()? {
            return Err(changed());
        }
        for (id, changes) in restore {
            for change in changes {
                change.restore(&tx)?;
                undone += 1;
            }
            let updated = tx.execute(
                "UPDATE desktop_safe_match SET state='undone'
                WHERE receipt=? AND origin=? AND owner=? AND thread=? AND state='linked'",
                params![receipt, origin, owner, id],
            )?;
            if updated != 1 {
                return Err(changed());
            }
        }
        tx.execute(
            "UPDATE desktop_safe_match SET state='undone'
            WHERE receipt=? AND origin=? AND owner=? AND state IN ('pending','held')",
            params![receipt, origin, owner],
        )?;
        tx.commit()?;
        Ok(
            json!({"receipt":receipt,"undone":undone,"protected":protected,"cancelled":summary["pending"]}),
        )
    }
}
