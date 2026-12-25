//! Local approvals are snapshots. Recheck the whole selected set after any
//! provider I/O, immediately before journaling or sending the import. A stale
//! row does not make a neighbouring, independently approved game stale.
use super::*;

pub(super) struct Publication {
    stamp: (i64, u64),
    pub(super) copies: BTreeMap<String, (Vec<String>, String)>,
}

impl Publication {
    pub(super) fn current(&self, library: &Library) -> Result<bool> {
        Ok(self.stamp == library.discovery_stamp()?)
    }
}

impl Library {
    fn publication_evidence(&self, work: &Local) -> Result<(String, Vec<String>, String)> {
        let members: Vec<String> = serde_json::from_value(work.row["members"].clone())?;
        let copies = self.enrollment_proof(&members)?;
        let mut claims = vec![];
        for member in &members {
            claims.push(self.strings(
                "SELECT json_array(e.entity,d.entity,
                    (SELECT count(*) FROM desktop_history_migration h WHERE h.media=?1 AND h.verified_revision IS NULL),
                    (SELECT json_group_array(state) FROM desktop_link_attempt WHERE identity='choice:'||?1))
                 FROM media m LEFT JOIN desktop_enrollment e ON e.media=m.id
                 LEFT JOIN desktop_account_media d ON d.media=m.id WHERE m.id=?1",[member])?);
        }
        // The enrollment receipt deliberately survives an ordinary rating edit.
        // Publication must additionally match the body, play evidence, selected
        // copies, provider decisions, page holds and exact local history.
        let proof =
            history_migration::digest(&(&copies, claims, &work.row, &work.body, &work.checked))?;
        Ok((proof, members, copies))
    }

    pub(super) fn submission_proof(&self, work: &Local) -> Result<String> {
        Ok(self.publication_evidence(work)?.0)
    }

    pub(super) fn submission_proofs(&self, works: &[Local]) -> Result<BTreeMap<String, String>> {
        works
            .iter()
            .map(|work| Ok((work.media().to_owned(), self.submission_proof(work)?)))
            .collect()
    }

    pub(super) fn recheck_publication<'a>(
        &self,
        rows: impl Iterator<Item = (&'a Local, Option<&'a str>)>,
        proofs: &BTreeMap<String, String>,
        installed: bool,
    ) -> Result<Publication> {
        let sources = rows
            .map(|(work, thread)| (work.media().to_owned(), thread))
            .collect::<BTreeMap<_, _>>();
        let selected = sources.keys().cloned().collect::<BTreeSet<_>>();
        // A writer can finish while an executable is being checked. Retry only
        // this side-effect-free read. Never hold a SQLite writer across disk I/O
        // or replay a POST because the local view changed.
        for _ in 0..2 {
            crate::update_barrier::checkpoint()?;
            let stamp = self.discovery_stamp()?;
            let mut copies = BTreeMap::new();
            for fresh in self.local_links(Some(&selected))? {
                crate::update_barrier::checkpoint()?;
                if installed && !self.scanned_work(&fresh.row) {
                    continue;
                }
                let (proof, members, identity) = self.publication_evidence(&fresh)?;
                if proofs.get(fresh.media()) != Some(&proof) {
                    continue;
                }
                if let Some(thread) = sources[fresh.media()] {
                    if !fresh.checked.iter().all(|check| {
                        self.package_unchanged(
                            &check.install,
                            &check.fingerprint,
                            &check.identity,
                            check.bundled.then_some(thread),
                        )
                        .unwrap_or(false)
                    }) {
                        continue;
                    }
                }
                copies.insert(fresh.media().to_owned(), (members, identity));
            }
            let verified = Publication { stamp, copies };
            if verified.current(self)? {
                return Ok(verified);
            }
        }
        // Frequent writes prevented a coherent check. Leave the games pending.
        Ok(Publication {
            stamp: self.discovery_stamp()?,
            copies: BTreeMap::new(),
        })
    }
}
