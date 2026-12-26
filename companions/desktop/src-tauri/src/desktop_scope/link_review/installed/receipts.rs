//! An accepted import has one short, durable local receipt. Sync may then
//! stop for an update. The receipt alone never binds a copy to a page.
use super::*;

#[derive(serde::Serialize, serde::Deserialize)]
pub(in crate::desktop_scope::link_review) struct PendingPage {
    pub members: Vec<String>,
    pub proof: String,
    pub tracking: String,
    pub page: String,
    pub revision: u64,
    pub source: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<(String, String)>,
}
impl PendingPage {
    fn key(&self) -> Result<String> {
        Ok(format!(
            "enrollment:{}",
            history_migration::digest(&self.members)?
        ))
    }
    fn agrees(&self, revision: u64, value: &Value) -> bool {
        revision >= self.revision
            && self.revision > 0
            && value["media"]["id"] == self.page
            && value["savedWorkRevision"] == 1
            && value["visibility"] == "public"
            && value["media"]["provisional"] != true
            && self.source.as_ref().is_none_or(|(provider, external)| {
                companion::verified_game_refs(value)
                    .any(|(p, id)| p == *provider && id == *external)
            })
    }
}

fn valid_launcher_stamp(value: &str) -> bool {
    let Some((file, suffix)) = value.strip_prefix("Some(").and_then(|v| v.split_once(")/")) else {
        return false;
    };
    let Some((size, time)) = suffix.split_once('/') else {
        return false;
    };
    serde_json::from_str::<[u64; 3]>(file).is_ok_and(|parts| !parts.contains(&0))
        && size.parse::<u64>().is_ok_and(|v| v > 0)
        && time.parse::<u128>().is_ok_and(|v| v > 0)
}

enum PageDecision {
    Wait,
    Invalid,
    Hold,
    Adopt(PendingPage),
    Review(PendingPage, String),
}

impl PendingPage {
    fn valid(&self, id: &str) -> bool {
        let hash = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        self.revision > 0
            && !self.tracking.is_empty()
            && !self.page.is_empty()
            && self.source.as_ref().is_none_or(|(provider, id)| {
                matches!(provider.as_str(), "F95" | "VNDB")
                    && catalog_resolve::valid_id(provider, id)
            })
            && self.replaces.as_ref().is_none_or(|(page, tracking)|
                page != &self.page && catalog::entity_id(page).is_ok() && catalog::entity_id(tracking).is_ok()
                    && self.source.as_ref().is_some_and(|(provider, _)| provider == "F95"))
            && !self.members.is_empty()
            && self.members.iter().all(|m| !m.is_empty())
            && self.members.iter().collect::<BTreeSet<_>>().len() == self.members.len()
            && self
                .proof
                .split_once(':')
                .map_or_else(|| hash(&self.proof), |(a, b)| hash(a) && hash(b))
            && self.key().is_ok_and(|key| key == id)
    }

    // User confirmation of a changed installation requires explicit source
    // verification, never a title or the legacy page-completeness heuristic.
    fn verified_source(&self, remote: &Value) -> bool {
        let Some((provider, external)) = &self.source else {
            return false;
        };
        let accepted = remote["verifiedProviders"]
            .as_array()
            .is_some_and(|items| items.iter().any(|p| p == provider))
            || [&remote["media"]["externalRefs"], &remote["sourceClaims"]]
                .into_iter()
                .any(|refs| {
                    refs.as_array().is_some_and(|items| {
                        items.iter().any(|r| {
                            r["provider"] == *provider
                                && r["externalId"] == *external
                                && r["verification"] == "verified"
                        })
                    })
                });
        matches!(provider.as_str(), "F95" | "VNDB")
            && catalog_resolve::valid_id(provider, external)
            && accepted
            && !companion::verified_game_refs(remote)
                .any(|(p, id)| p == *provider && id != *external)
    }
}

impl Library {
    // Keep the original digest for receipts created by older clients. A
    // second digest is emitted only for fully identified installs. It ignores
    // directory prefixes, but retains the release, installation ID, launcher
    // file identity, fingerprints, references and prior decisions.
    pub(in crate::desktop_scope::link_review) fn enrollment_proof(&self, members: &[String]) -> Result<String> {
        ensure!(!members.is_empty(), "The local game has changed.");
        let mut facts = Vec::new();
        let mut stamps = Vec::new();
        for member in members {
            let copies = self.strings(
                "SELECT json_array(i.id,i.path,i.version,i.title,i.launcher,i.available,
                    json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint'),
                    json_extract(o.details,'$.fileIdentity'),p.launcher,p.version)
                 FROM installation i LEFT JOIN observation o ON o.installation=i.id
                 LEFT JOIN preference p ON p.installation=i.id WHERE i.media_id=? ORDER BY i.id",[member])?;
            let choices = self.strings(
                "SELECT json_array(i.id,x.target) FROM installation i JOIN decision x ON x.installation=i.id
                 WHERE i.media_id=? ORDER BY i.id,x.target",[member])?;
            let linked = self.strings(
                "SELECT json_array(i.id,x.evidence,x.thread) FROM installation i
                 JOIN f95_confirmation x ON x.installation=i.id WHERE i.media_id=? ORDER BY i.id,x.evidence",[member])?;
            let providers = self.strings(
                "SELECT json_array(provider,external_id) FROM provider_ref
                 WHERE media_id=? AND domain='GAME' ORDER BY provider,external_id",
                [member],
            )?;
            let keys = self.strings(
                "SELECT coalesce((SELECT k.value FROM json_each(o.details,'$.launcherKeys') k
                   WHERE k.key=coalesce(p.launcher,i.launcher) AND k.type='text' LIMIT 1),'')
                 FROM installation i LEFT JOIN observation o ON o.installation=i.id
                 LEFT JOIN preference p ON p.installation=i.id WHERE i.media_id=? ORDER BY i.id",
                [member],
            )?;
            stamps.push(keys);
            facts.push((member, copies, choices, linked, providers));
        }
        let exact = history_migration::digest(&facts)?;
        for ((_, copies, _, _, _), keys) in facts.iter_mut().zip(&stamps) {
            if copies.is_empty() || copies.len() != keys.len() {
                return Ok(exact);
            }
            for (copy, key) in copies.iter_mut().zip(keys) {
                let mut row: Value = serde_json::from_str(copy)?;
                if row[5] != 1
                    || ![&row[6], &row[7]]
                        .iter()
                        .any(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                    || !valid_launcher_stamp(key)
                {
                    return Ok(exact);
                }
                row[1] = Value::Null;
                for index in [4, 9] {
                    if let Some(path) = row[index].as_str() {
                        let Some(name) = std::path::Path::new(path)
                            .file_name()
                            .and_then(|n| n.to_str())
                        else {
                            return Ok(exact);
                        };
                        row[index] = json!(name);
                    }
                }
                *copy = row.to_string();
            }
        }
        Ok(format!(
            "{}:{}",
            exact,
            history_migration::digest(&(facts, stamps))?
        ))
    }
    pub(in crate::desktop_scope::link_review) fn record_pages(
        &self,
        account: &catalog::Account,
        key: &str,
        receipts: &[PendingPage],
    ) -> Result<()> {
        if receipts.is_empty() {
            return Ok(());
        }
        let tx = database::writer(&self.db, "page_receipt")?;
        for receipt in receipts {
            let id = receipt.key()?;
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO desktop_link_attempt VALUES(?,?,?,'page-receipt',
                'Waiting for account readback.',0,?,?)",
                params![
                    account.origin.as_str(),
                    account.id,
                    id,
                    key,
                    serde_json::to_string(receipt)?
                ],
            )?;
            if inserted == 0 {
                let existing = self.link_attempt(account, &id)?;
                ensure!(
                    existing["state"] == "page-receipt"
                        && existing["expected"] == serde_json::to_value(receipt)?,
                    "This game has a different receipt. Sync and review the original link."
                );
            }
        }
        tx.commit()
    }

    fn page_attempts(&self, account: &catalog::Account, pending_only: bool) -> Result<Vec<String>> {
        self.strings(
            "SELECT identity FROM desktop_link_attempt
            WHERE origin=?1 AND account=?2 AND (state='page-receipt'
                OR (?3 AND state IN ('page-review','page-damaged'))) ORDER BY identity",
            params![account.origin.as_str(), account.id, !pending_only],
        )
    }

    // Extract recoverable member IDs even when another field is damaged. Do
    // not run json_each directly on untrusted receipt bytes.
    pub(in crate::desktop_scope) fn reserved_page_members(
        &self,
        account: &catalog::Account,
    ) -> Result<BTreeSet<String>> {
        Ok(self.strings("SELECT j.value FROM desktop_link_attempt a,
                json_each(CASE WHEN json_valid(a.expected) THEN a.expected END,'$.members') j
             WHERE a.origin=? AND a.account=? AND a.state IN ('page-receipt','page-review','page-damaged')
               AND j.type='text'",params![account.origin.as_str(),account.id])?.into_iter().collect())
    }

    fn add_page_title(&self, view: &mut Value, members: &[String]) -> Result<()> {
        let Some(first) = members.first() else {
            return Ok(());
        };
        let (title, copies): (Option<String>, usize) = self.db.query_row(
            "SELECT (SELECT title FROM media WHERE id=?1),count(*) FROM installation
             WHERE media_id IN (SELECT value FROM json_each(?2))",
            params![first, serde_json::to_string(members)?],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if let Some(title) = title {
            view["title"] = json!(title);
            view["media"] = json!(first);
        }
        view["copies"] = json!(copies);
        Ok(())
    }

    fn check_page_receipt(
        &self,
        account: &catalog::Account,
        id: &str,
        review: bool,
    ) -> Result<(PageDecision, Value)> {
        let raw:Option<(String,Option<Vec<u8>>)>=self.db.query_row(
            "SELECT state,CAST(expected AS BLOB) FROM desktop_link_attempt
             WHERE origin=? AND account=? AND identity=? AND state IN ('page-receipt','page-review','page-damaged')",
            params![account.origin.as_str(),account.id,id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let Some((state, raw)) = raw else {
            return Ok((PageDecision::Wait, Value::Null));
        };
        if !review && state != "page-receipt" {
            return Ok((PageDecision::Wait, Value::Null));
        }
        let mut view = json!({"title":"Unidentified game","copies":0,"reason":"An unreadable page confirmation was set aside. No links were changed."});
        let parsed = raw
            .as_deref()
            .and_then(|v| serde_json::from_slice::<Value>(v).ok());
        let Some(receipt) = parsed
            .as_ref()
            // An explicit null denotes an acknowledged provisional page. A
            // missing source field cannot be used to drop provider checks.
            .filter(|v| v.get("source").is_some())
            .and_then(|v| <PendingPage as serde::Deserialize>::deserialize(v).ok())
            .filter(|r| r.valid(id) && state != "page-damaged")
        else {
            // Even if the proof is unreadable, the original group hash can
            // still identify the game for review. It never enables adoption.
            if review {
                if let Some(members) = parsed.as_ref().and_then(|v| {
                    <Vec<String> as serde::Deserialize>::deserialize(&v["members"]).ok()
                }) {
                    if id == format!("enrollment:{}", history_migration::digest(&members)?) {
                        self.add_page_title(&mut view, &members)?;
                    }
                }
            }
            return Ok((PageDecision::Invalid, view));
        };
        // A manual import also promised to verify personal fields and play
        // history. An interrupted readback cannot grant enrollment early.
        if let Some((source, thread)) = &receipt.source {
            if source == "F95" && self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_link_attempt a JOIN desktop_link_attempt p
                   ON a.origin=p.origin AND a.account=p.account AND a.request_key=p.request_key
                   WHERE a.origin=? AND a.account=? AND a.identity=? AND a.expected IS NOT NULL AND p.identity=?)",
                params![account.origin.as_str(),account.id,thread,id], |r| r.get::<_,bool>(0))? {
                return Ok((PageDecision::Wait, view));
            }
        }
        let members = serde_json::to_string(&receipt.members)?;
        if review {
            self.add_page_title(&mut view, &receipt.members)?;
        }
        view["reason"] = json!("Waiting for the account and source details to finish syncing.");
        let remote:Option<(u64,String,bool)>=self.db.query_row(
            "SELECT revision,value,
                NOT EXISTS(SELECT 1 FROM companion_coverage WHERE origin=?1 AND account=?2 AND complete=0)
                AND NOT EXISTS(SELECT 1 FROM companion_revised_cursor WHERE origin=?1 AND account=?2 AND cursor<c.revision)
             FROM companion_change c WHERE c.origin=?1 AND c.account=?2 AND c.kind='tracking' AND c.resource=?3",
            params![account.origin.as_str(),account.id,receipt.tracking],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let Some((revision, raw, complete)) = remote else {
            return Ok((PageDecision::Wait, view));
        };
        let value: Value = serde_json::from_str(&raw)?;
        // Base tracking can arrive before revised visibility and provider
        // coverage. An interrupted pair of reads is not a conflicting edit.
        if !complete
            || revision < receipt.revision
            || (!value.is_null() && value["savedWorkRevision"].is_null())
        {
            return Ok((PageDecision::Wait, view));
        }
        if !receipt.agrees(revision, &value) {
            view["reason"] =
                json!("The account page or verified source changed. Review this game on OmniList.");
            return Ok((PageDecision::Hold, view));
        }
        if let Some(title) = value["media"]["title"].as_str() {
            view["pageTitle"] = json!(title);
        }
        let previous = receipt.replaces.as_ref();
        if let Some((_, tracking)) = previous {
            if tracking != &receipt.tracking && !self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM companion_change WHERE origin=? AND account=? AND
                    kind='tracking' AND resource=? AND value='null')",
                params![account.origin.as_str(),account.id,tracking], |row|row.get::<_,bool>(0))?
            {
                return Ok((PageDecision::Wait, view));
            }
        }
        let conflict: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM json_each(?1) j
             LEFT JOIN media m ON m.id=j.value
             LEFT JOIN desktop_enrollment e ON e.media=j.value
             LEFT JOIN desktop_account_media d ON d.media=j.value
             WHERE m.id IS NULL OR (e.entity<>?2 AND e.entity IS NOT ?4)
                OR (d.entity<>?3 AND d.entity IS NOT ?5))",
            params![members, receipt.tracking, receipt.page,
                previous.map(|(_, tracking)| tracking), previous.map(|(page, _)| page)],
            |r| r.get(0),
        )?;
        if conflict {
            view["reason"]=json!("Another account link or local choice needs review. Your existing links are unchanged.");
            return Ok((PageDecision::Hold, view));
        }
        let proof = self.enrollment_proof(&receipt.members)?;
        let exact = proof == receipt.proof
            || proof
                .split_once(':')
                .is_some_and(|(old, _)| old == receipt.proof);
        if exact && state == "page-receipt" {
            return Ok((PageDecision::Adopt(receipt), view));
        }
        view["reason"] =
            json!("The installation or release changed. Check its identity before linking.");
        let same_package = proof
            .split_once(':')
            .zip(receipt.proof.split_once(':'))
            .is_some_and(|((_, a), (_, b))| a == b);
        if !review || state != "page-review" || !same_package || !receipt.verified_source(&value) {
            return Ok((PageDecision::Hold, view));
        }
        let protected:bool=self.db.query_row(
            "WITH selected AS (SELECT value AS media FROM json_each(?1))
             SELECT EXISTS(SELECT 1 FROM installation i JOIN selected s ON i.media_id=s.media
                WHERE i.available<>1 OR EXISTS(SELECT 1 FROM decision x WHERE x.installation=i.id)
                 OR NOT EXISTS(SELECT 1 FROM scan_state s WHERE s.path=i.root AND s.state='complete')
                 OR NOT EXISTS(SELECT 1 FROM observation o WHERE o.installation=i.id
                    AND json_extract(o.details,'$.fileIdentity') IS NOT NULL)
                 OR EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id AND c.approved=0)
                 OR EXISTS(SELECT 1 FROM removed_installation x WHERE x.installation=i.id)
                 OR EXISTS(SELECT 1 FROM embedded_copy x WHERE x.installation=i.id))
             OR EXISTS(SELECT 1 FROM desktop_history_migration h JOIN selected s ON s.media=h.media
                WHERE h.verified_revision IS NULL)",[&members],|r|r.get(0))?;
        if protected {
            return Ok((PageDecision::Hold, view));
        }
        let token = history_migration::digest(&(
            "recover-page",
            account.origin.as_str(),
            &account.id,
            &account.generation,
            id,
            &receipt,
            &proof,
            revision,
            &value,
            &view,
        ))?;
        view["reason"] = json!(
            "The same release and source were verified. Confirm the local link to this page."
        );
        view["approval"] = json!(token);
        Ok((PageDecision::Review(receipt, token), view))
    }

    fn accept_page(
        &self,
        account: &catalog::Account,
        id: &str,
        receipt: &PendingPage,
    ) -> Result<()> {
        ensure!(!self.db.is_autocommit(), "Missing receipt transaction.");
        for member in &receipt.members {
            if let Some((_, old)) = &receipt.replaces {
                self.db.execute(
                    "UPDATE desktop_enrollment SET entity=? WHERE media=? AND entity=?",
                    params![receipt.tracking,member,old],
                )?;
            }
            self.db.execute(
                "INSERT OR IGNORE INTO desktop_enrollment VALUES(?,?)",
                params![member, receipt.tracking],
            )?;
            ensure!(
                self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM desktop_enrollment WHERE media=? AND entity=?)",
                    params![member, receipt.tracking],
                    |r| r.get::<_, bool>(0)
                )?,
                "The saved account link changed. Refresh the review."
            );
        }
        ensure!(
            self.db.execute(
                "DELETE FROM desktop_link_attempt WHERE origin=? AND account=? AND identity=?
            AND state IN ('page-receipt','page-review')",
                params![account.origin.as_str(), account.id, id]
            )? == 1,
            "The pending link changed. Refresh the review."
        );
        Ok(())
    }

    // Plan from one SQLite snapshot, then commit each group independently.
    // No network requests, filesystem access or unrelated writes in the plan.
    pub(in crate::desktop_scope) fn recover_page_receipts(
        &self,
        account: &catalog::Account,
    ) -> Result<()> {
        for id in self.page_attempts(account, true)? {
            let (tx, (decision, _)) = database::plan(&self.db, "page_receipt_readback", || {
                self.check_page_receipt(account, &id, false)
            })?;
            match decision {
                PageDecision::Adopt(receipt) => self.accept_page(account, &id, &receipt)?,
                PageDecision::Invalid | PageDecision::Hold => {
                    let (state, message) = if matches!(decision, PageDecision::Invalid) {
                        (
                            "page-damaged",
                            "Unreadable confirmation set aside. No links were changed.",
                        )
                    } else {
                        (
                            "page-review",
                            "The installation or account changed. Check the game link.",
                        )
                    };
                    tx.execute(
                        "UPDATE desktop_link_attempt SET state=?,message=?
                        WHERE origin=? AND account=? AND identity=? AND state='page-receipt'",
                        params![state, message, account.origin.as_str(), account.id, id],
                    )?;
                }
                PageDecision::Wait | PageDecision::Review(_, _) => {}
            }
            tx.commit()?;
        }
        Ok(())
    }

    // Only an explicit recovery reads the selected package. Materialize all
    // facts first so neither a reader nor a writer is held across disk I/O.
    fn confirm_packages(&self, receipt: &PendingPage) -> Result<()> {
        ensure!(
            self.db.is_autocommit(),
            "Finish the current library operation first."
        );
        let entries=self.strings("SELECT json_object('id',i.id,'folder',i.path,'launcher',coalesce(p.launcher,i.launcher),
             'key',(SELECT k.value FROM json_each(o.details,'$.launcherKeys') k
                WHERE k.key=coalesce(p.launcher,i.launcher) LIMIT 1),
             'sample',coalesce(json_extract(o.details,'$.fingerprint'),json_extract(o.details,'$.linkFingerprint')),
             'identity',json_extract(o.details,'$.fileIdentity'),'complete',s.state='complete')
             FROM installation i LEFT JOIN observation o ON i.id=o.installation
             LEFT JOIN preference p ON p.installation=i.id LEFT JOIN scan_state s ON s.path=i.root
             WHERE i.media_id IN (SELECT value FROM json_each(?))",
             [serde_json::to_string(&receipt.members)?])?;
        ensure!(
            !entries.is_empty(),
            "Scan these installations before recovering the link."
        );
        for raw in entries {
            crate::update_barrier::checkpoint()?;
            let row: Value = serde_json::from_str(&raw)?;
            let current = || -> Option<bool> {
                let path = std::path::Path::new(row["launcher"].as_str()?);
                Some(
                    row["complete"] == 1
                        && !row["identity"].is_null()
                        && path.starts_with(row["folder"].as_str()?)
                        && self
                            .package_unchanged(
                                row["id"].as_str()?,
                                row["sample"].as_str()?,
                                &row["identity"],
                                None,
                            )
                            .ok()?
                        && indexing::launcher_key(path)?.0 == row["key"].as_str()?,
                )
            };
            ensure!(current()==Some(true),"The installed copy changed or is unavailable. Scan it before recovering this link.");
        }
        Ok(())
    }

    // A preview never binds a copy. A selected token must still describe
    // this owner, session, release, evidence and exact page at commit time.
    pub(super) fn page_receipt_review(
        &self,
        account: &catalog::Account,
        approval: Option<&str>,
    ) -> Result<Value> {
        let mut rows = Vec::new();
        for id in self.page_attempts(account, false)? {
            crate::update_barrier::checkpoint()?;
            let (candidate, view) = self.check_page_receipt(account, &id, true)?;
            if view.is_null() {
                continue;
            }
            if let Some(token) = approval {
                if view["approval"] != token {
                    continue;
                }
                let PageDecision::Review(candidate, _) = candidate else {
                    anyhow::bail!("The link changed. Check the game again.");
                };
                self.confirm_packages(&candidate)?;
                let (tx, (action, _)) = database::plan(&self.db, "confirm_page_recovery", || {
                    self.check_page_receipt(account, &id, true)
                })?;
                let PageDecision::Review(receipt, checked) = action else {
                    anyhow::bail!("The link changed. Check the game again.");
                };
                ensure!(checked == token, "The link changed. Check the game again.");
                self.accept_page(account, &id, &receipt)?;
                tx.commit()?;
                return Ok(json!({"restored":true,"copies":view["copies"]}));
            }
            rows.push(view);
        }
        ensure!(
            approval.is_none(),
            "The link changed. Check the game again."
        );
        Ok(Value::Array(rows))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn account(name: &str) -> catalog::Account {
        catalog::Account {
            origin: "https://example.invalid/".parse().unwrap(),
            id: name.into(),
            name: "Test".into(),
            access: id(),
            refresh: id(),
            device: None,
            generation: id(),
        }
    }
    fn receipt(lib: &Library) -> Result<PendingPage> {
        lib.db.execute_batch(
            "INSERT INTO media VALUES('a','A'),('b','B');
            INSERT INTO installation VALUES('one','a','first',NULL,'A',NULL,NULL,1),
                                          ('two','b','second',NULL,'B',NULL,NULL,1);",
        )?;
        let members = vec!["a".to_owned(), "b".to_owned()];
        Ok(PendingPage {
            proof: lib.enrollment_proof(&members)?,
            members,
            tracking: "t".into(),
            page: "page".into(),
            revision: 3,
            replaces: None,
            source: Some(("F95".into(), "32145".into())),
        })
    }
    fn sync(lib: &Library, owner: &catalog::Account, rev: u64, source: &str) -> Result<()> {
        let value = json!({"visibility":"public","savedWorkRevision":1,"verifiedProviders":["F95"],
            "media":{"kind":"GAME","title":"Test","id":"page","provisional":false,
                "externalRefs":[{"domain":"GAME","provider":"F95","externalId":source}]}});
        lib.db.execute(
            "INSERT OR REPLACE INTO companion_change VALUES(?,?,'tracking','t',?,?)",
            params![owner.origin.as_str(), owner.id, rev, value.to_string()],
        )?;
        Ok(())
    }
    #[test]
    fn reconciliation_rebinds_only_after_the_old_tracking_is_retired() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        let mut accepted = receipt(&lib)?;
        let old_page = "111111111111111111111111";
        let old_tracking = "222222222222222222222222";
        accepted.replaces = Some((old_page.into(),old_tracking.into()));
        for media in ["a","b"] {
            lib.db.execute("INSERT INTO desktop_enrollment VALUES(?,?)",params![media,old_tracking])?;
            lib.db.execute("INSERT INTO desktop_account_media VALUES(?,?)",params![media,old_page])?;
        }
        sync(&lib,&owner,3,"32145")?;
        lib.record_pages(&owner,"reconciled",&[accepted])?;
        lib.recover_page_receipts(&owner)?;
        assert_eq!(lib.strings("SELECT DISTINCT entity FROM desktop_enrollment", [])?,[old_tracking]);
        lib.db.execute("INSERT INTO companion_change VALUES(?,?,'tracking',?,4,'null')",
            params![owner.origin.as_str(),owner.id,old_tracking])?;
        lib.link_desktop_account(&owner)?;
        assert_eq!(lib.strings("SELECT media||entity FROM desktop_enrollment ORDER BY media", [])?,["at","bt"]);
        assert_eq!(lib.strings("SELECT media||entity FROM desktop_account_media ORDER BY media", [])?,["apage","bpage"]);
        assert_eq!(lib.strings("SELECT id FROM installation ORDER BY id", [])?,["one","two"]);
        Ok(())
    }

    #[test]
    fn restart_recovers_one_binding_only_after_current_owner_and_source_readback() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        let accepted = receipt(&lib)?;
        for _ in 0..2 {
            lib.record_pages(&owner, "same-key", std::slice::from_ref(&accepted))?;
        }
        drop(lib);
        let lib = Library::open_with_external(dir.path(), None)?;
        let other = account("another");
        sync(&lib, &other, 3, "32145")?;
        lib.recover_page_receipts(&other)?;
        lib.recover_page_receipts(&owner)?;
        sync(&lib, &owner, 2, "32145")?;
        lib.recover_page_receipts(&owner)?;
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        assert_eq!(
            lib.strings("SELECT state FROM desktop_link_attempt", [])?,
            ["page-receipt"]
        );
        sync(&lib, &owner, 3, "32145")?;
        lib.db.execute_batch(
            "CREATE TRIGGER injected BEFORE INSERT ON desktop_enrollment WHEN NEW.media='b'
            BEGIN SELECT raise(ABORT,'injected'); END;",
        )?;
        assert!(lib.recover_page_receipts(&owner).is_err());
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        lib.db.execute_batch("DROP TRIGGER injected")?;
        for _ in 0..2 {
            lib.link_desktop_account(&owner)?;
        }
        assert_eq!(
            lib.strings(
                "SELECT media||entity FROM desktop_enrollment ORDER BY media",
                []
            )?,
            ["at", "bt"]
        );
        assert_eq!(
            lib.strings(
                "SELECT media||entity FROM desktop_account_media ORDER BY media",
                []
            )?,
            ["apage", "bpage"]
        );
        assert!(lib
            .strings("SELECT state FROM desktop_link_attempt", [])?
            .is_empty());
        Ok(())
    }
    #[test]
    fn later_decisions_and_changed_copies_protect_the_entire_receipt() -> Result<()> {
        for kind in ["path", "choice", "binding", "source", "launcher"] {
            let dir = tempfile::tempdir()?;
            let owner = account("owner");
            let lib = Library::open_with_external(dir.path(), None)?;
            let accepted = receipt(&lib)?;
            lib.record_pages(&owner, "fixture", &[accepted])?;
            match kind {
                "path" => lib
                    .db
                    .execute_batch("UPDATE installation SET path='other' WHERE id='two'")?,
                "choice" => lib
                    .db
                    .execute_batch("INSERT INTO decision VALUES('two','a')")?,
                "binding" => lib
                    .db
                    .execute_batch("INSERT INTO desktop_enrollment VALUES('b','manual')")?,
                "launcher" => lib
                    .db
                    .execute_batch("UPDATE installation SET launcher='other.exe' WHERE id='one'")?,
                _ => (),
            }
            sync(
                &lib,
                &owner,
                4,
                if kind == "source" { "98765" } else { "32145" },
            )?;
            lib.recover_page_receipts(&owner)?;
            assert!(
                lib.strings("SELECT media FROM desktop_enrollment WHERE entity='t'", [])?
                    .is_empty(),
                "{kind}"
            );
            assert_eq!(
                lib.strings("SELECT state FROM desktop_link_attempt", [])?,
                ["page-review"]
            );
            if kind == "binding" {
                assert_eq!(
                    lib.strings("SELECT entity FROM desktop_enrollment", [])?,
                    ["manual"]
                );
            }
        }
        Ok(())
    }
    #[test]
    fn interrupted_readback_waits_for_source_data_and_recovers_after_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        let accepted = receipt(&lib)?;
        lib.record_pages(&owner, "fixture", &[accepted])?;
        sync(&lib, &owner, 3, "32145")?;
        lib.db.execute_batch("UPDATE companion_change SET value=json_remove(value,'$.visibility','$.savedWorkRevision','$.verifiedProviders');
            INSERT INTO companion_cursor VALUES('https://example.invalid/','owner',3);
            INSERT INTO companion_revised_cursor VALUES('https://example.invalid/','owner',2);
            INSERT INTO companion_coverage VALUES('https://example.invalid/','owner',0);")?;
        drop(lib);
        let lib = Library::open_with_external(dir.path(), None)?;
        lib.recover_page_receipts(&owner)?;
        assert_eq!(
            lib.strings("SELECT state FROM desktop_link_attempt", [])?,
            ["page-receipt"]
        );
        assert!(lib.page_receipt_review(&owner, None)?[0]["approval"].is_null());
        sync(&lib, &owner, 3, "32145")?;
        lib.recover_page_receipts(&owner)?;
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        lib.db.execute_batch("UPDATE companion_revised_cursor SET cursor=3;UPDATE companion_coverage SET complete=1;")?;
        for _ in 0..2 {
            lib.link_desktop_account(&owner)?;
        }
        assert_eq!(
            lib.strings("SELECT media FROM desktop_enrollment ORDER BY media", [])?,
            ["a", "b"]
        );
        assert!(lib.reserved_page_members(&owner)?.is_empty());
        Ok(())
    }

    #[test]
    fn quarantine_bad_confirmations_without_discarding_bytes_or_blocking_good_groups() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let lib = Library::open_with_external(dir.path(), None)?;
        let owner = account("owner");
        let accepted = receipt(&lib)?;
        lib.record_pages(&owner, "fixture", &[accepted])?;
        sync(&lib, &owner, 3, "32145")?;
        let broken = ["{", r#"{"members":["c"]}"#];
        for (i, raw) in broken.iter().enumerate() {
            lib.db.execute("INSERT INTO desktop_link_attempt VALUES(?,?,?,'page-receipt','legacy receipt',0,'other',?)",
                params![owner.origin.as_str(),owner.id,format!("enrollment:bad{i}"),raw])?;
        }
        lib.link_desktop_account(&owner)?;
        lib.link_desktop_account(&owner)?;
        assert_eq!(
            lib.strings("SELECT media FROM desktop_enrollment ORDER BY media", [])?,
            ["a", "b"]
        );
        assert_eq!(lib.strings("SELECT expected FROM desktop_link_attempt WHERE state='page-damaged' ORDER BY identity",[])?,broken);
        assert_eq!(
            lib.reserved_page_members(&owner)?,
            BTreeSet::from(["c".to_owned()])
        );
        let held = lib.page_receipt_review(&owner, None)?;
        assert_eq!(held.as_array().unwrap().len(), 2);
        assert!(held
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["approval"].is_null()));
        assert_eq!(lib.page_receipt_review(&account("other"), None)?, json!([]));
        Ok(())
    }

    #[test]
    fn a_damaged_confirmation_only_identifies_members_when_its_group_hash_still_agrees(
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let lib = Library::open_with_external(dir.path(), None)?;
        let owner = account("owner");
        lib.record_pages(&owner, "first", &[receipt(&lib)?])?;
        lib.db.execute_batch(
            "UPDATE desktop_link_attempt SET expected=json_remove(expected,'$.proof')",
        )?;
        lib.recover_page_receipts(&owner)?;
        let held = lib.page_receipt_review(&owner, None)?;
        assert_eq!(held[0]["title"], "A");
        assert_eq!(held[0]["copies"], 2);
        assert!(held[0]["approval"].is_null());
        lib.db.execute_batch(
            "UPDATE desktop_link_attempt SET expected=json_remove(expected,'$.members[1]')",
        )?;
        let held = lib.page_receipt_review(&owner, None)?;
        assert_eq!(held[0]["title"], "Unidentified game");
        assert!(held[0]["approval"].is_null());
        Ok(())
    }

    #[test]
    fn binding_rebuild_respects_a_hold_on_the_whole_group() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let lib = Library::open_with_external(dir.path(), None)?;
        let owner = account("owner");
        let mut accepted = receipt(&lib)?;
        lib.db
            .execute_batch("INSERT INTO provider_ref VALUES('GAME','F95','32145','a');")?;
        accepted.proof = lib.enrollment_proof(&accepted.members)?;
        lib.record_pages(&owner, "fixture", &[accepted])?;
        lib.db
            .execute_batch("INSERT INTO decision VALUES('two','a')")?;
        sync(&lib, &owner, 3, "32145")?;
        lib.link_desktop_account(&owner)?;
        assert_eq!(
            lib.strings("SELECT state FROM desktop_link_attempt", [])?,
            ["page-review"]
        );
        assert!(lib
            .strings(
                "SELECT media FROM desktop_account_media WHERE media IN ('a','b')",
                []
            )?
            .is_empty());
        Ok(())
    }

    fn changed_folder(lib: &Library, owner: &catalog::Account, sourced: bool) -> Result<()> {
        let mut accepted = receipt(lib)?;
        let root = lib.home.join("generated-games");
        fs::create_dir_all(&root)?;
        let root = directory(&root)?;
        lib.db
            .execute("INSERT INTO root VALUES(?)", [root.to_str()])?;
        lib.db.execute(
            "INSERT INTO scan_state(path,state) VALUES(?,'complete')",
            [root.to_str()],
        )?;
        for install in ["one", "two"] {
            let folder = root.join(install);
            fs::create_dir_all(folder.join("renpy"))?;
            fs::create_dir_all(folder.join("game"))?;
            fs::write(folder.join("GardenWalk.exe"), "MZ synthetic binary")?;
            fs::write(folder.join("renpy/bootstrap.py"), "# test package")?;
            fs::write(
                folder.join("game/options.rpy"),
                "define config.name = _(\"Garden Walk\")\ndefine config.version = \"1.2\"\n",
            )?;
            let d = engines::detect(&folder, None)?.context("missing test package")?;
            let details = Library::observed_details(&d, &folder);
            lib.db.execute("UPDATE installation SET root=?,path=?,launcher=?,version='1.2',title='Garden Walk' WHERE id=?",
                params![root.to_str(),folder.to_str(),d.launcher.as_deref().and_then(Path::to_str),install])?;
            lib.db.execute(
                "INSERT INTO observation VALUES(?,?)",
                params![install, details.to_string()],
            )?;
        }
        // Simulate a scan before and after a folder rename by updating every
        // stored path. No files are moved and the same file identity remains.
        let redirect = |name: &str| -> Result<()> {
            let folder = root.join(name);
            let launcher = folder.join("GardenWalk.exe");
            lib.db.execute(
                "UPDATE installation SET path=?,launcher=? WHERE id='two'",
                params![folder.to_str(), launcher.to_str()],
            )?;
            lib.db.execute(
                "UPDATE observation SET details=json_set(details,'$.launcherKeys',
                    json_object(?1,(SELECT value FROM json_each(details,'$.launcherKeys') LIMIT 1)),
                    '$.launchers',json_array(?1)) WHERE installation='two'",
                [launcher.to_str()],
            )?;
            Ok(())
        };
        redirect("previous")?;
        accepted.proof = lib.enrollment_proof(&accepted.members)?;
        assert!(accepted.proof.contains(':'));
        if !sourced {
            accepted.source = None;
        }
        lib.record_pages(owner, "fixture", &[accepted])?;
        redirect("two")?;
        sync(lib, owner, 3, "32145")?;
        lib.recover_page_receipts(owner)?;
        assert_eq!(
            lib.strings("SELECT state FROM desktop_link_attempt", [])?,
            ["page-review"]
        );
        Ok(())
    }

    #[test]
    fn a_legacy_receipt_accepts_the_original_path_but_does_not_guess_a_move() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        changed_folder(&lib, &owner, true)?;
        lib.db.execute_batch(
            "UPDATE desktop_link_attempt SET state='page-receipt',
             expected=json_set(expected,'$.proof',substr(json_extract(expected,'$.proof'),1,64))",
        )?;
        lib.recover_page_receipts(&owner)?;
        assert!(lib.page_receipt_review(&owner, None)?[0]["approval"].is_null());
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        let current = lib.enrollment_proof(&["a".into(), "b".into()])?;
        let legacy = current.split_once(':').unwrap().0;
        lib.db.execute(
            "UPDATE desktop_link_attempt SET state='page-receipt',expected=json_set(expected,'$.proof',?)",
            [legacy])?;
        lib.recover_page_receipts(&owner)?;
        assert_eq!(
            lib.strings(
                "SELECT media||entity FROM desktop_enrollment ORDER BY media",
                []
            )?,
            ["at", "bt"]
        );
        assert_eq!(lib.page_receipt_review(&owner, None)?, json!([]));
        Ok(())
    }

    #[test]
    fn explicit_recovery_checks_owner_and_replays_once_without_changing_personal_values(
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        changed_folder(&lib, &owner, true)?;
        lib.db
            .execute_batch("INSERT INTO personal VALUES('a',8,'playing','x')")?;
        let preview = lib.page_receipt_review(&owner, None)?;
        let token = preview[0]["approval"]
            .as_str()
            .context("No recovery action")?;
        assert_eq!(preview[0]["copies"], 2);
        assert_eq!(preview[0]["pageTitle"], "Test");
        assert!(lib
            .page_receipt_review(&account("owner"), Some(token))
            .is_err());
        assert!(lib
            .page_receipt_review(&account("other"), Some(token))
            .is_err());
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        lib.db.execute_batch("CREATE TRIGGER veto BEFORE INSERT ON desktop_enrollment WHEN NEW.media='b' BEGIN SELECT raise(IGNORE);END;")?;
        assert!(lib.page_receipt_review(&owner, Some(token)).is_err());
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        lib.db.execute_batch("DROP TRIGGER veto")?;
        assert_eq!(
            lib.page_receipt_review(&owner, Some(token))?,
            json!({"restored":true,"copies":2})
        );
        assert!(lib.page_receipt_review(&owner, Some(token)).is_err());
        drop(lib);
        let reopened = Library::open_with_external(dir.path(), None)?;
        reopened.link_desktop_account(&owner)?;
        assert_eq!(
            reopened.strings(
                "SELECT media||entity FROM desktop_enrollment ORDER BY media",
                []
            )?,
            ["at", "bt"]
        );
        assert_eq!(reopened.strings("SELECT media_id FROM personal WHERE rating=8 AND status='playing' AND progress='x'",[])?,["a"]);
        assert_eq!(reopened.page_receipt_review(&owner, None)?, json!([]));
        Ok(())
    }

    #[test]
    fn simultaneous_confirmations_apply_once_and_never_leave_a_partial_group() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        changed_folder(&lib, &owner, true)?;
        let preview = lib.page_receipt_review(&owner, None)?;
        let token = preview[0]["approval"]
            .as_str()
            .context("Missing approval")?;
        let ready = std::sync::Barrier::new(2);
        let compete = || -> Result<Value> {
            ready.wait();
            let other = Library::open_with_external(dir.path(), None)?;
            other.page_receipt_review(&owner, Some(token))
        };
        let outcomes = std::thread::scope(|scope| {
            let second = scope.spawn(compete);
            [compete(), second.join().unwrap()]
        });
        assert_eq!(
            outcomes.iter().filter(|r| r.is_ok()).count(),
            1,
            "{outcomes:?}"
        );
        let stale = outcomes.iter().find_map(|r| r.as_ref().err()).unwrap();
        assert!(stale.to_string().contains("link changed"), "{stale}");
        assert_eq!(
            lib.strings(
                "SELECT media||entity FROM desktop_enrollment ORDER BY media",
                []
            )?,
            ["at", "bt"]
        );
        assert_eq!(lib.page_receipt_review(&owner, None)?, json!([]));
        Ok(())
    }

    #[test]
    fn recovery_rechecks_the_installed_package_after_approval_preview() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let owner = account("owner");
        let lib = Library::open_with_external(dir.path(), None)?;
        changed_folder(&lib, &owner, true)?;
        let preview = lib.page_receipt_review(&owner, None)?;
        let token = preview[0]["approval"]
            .as_str()
            .context("Missing approval")?;
        fs::write(
            lib.home.join("generated-games/two/GardenWalk.exe"),
            b"Different synthetic release",
        )?;
        let error = lib.page_receipt_review(&owner, Some(token)).unwrap_err();
        assert!(
            error.to_string().contains("installed copy changed"),
            "{error}"
        );
        assert!(lib
            .strings("SELECT media FROM desktop_enrollment", [])?
            .is_empty());
        assert_eq!(
            lib.strings("SELECT state FROM desktop_link_attempt", [])?,
            ["page-review"]
        );
        Ok(())
    }

    #[test]
    fn recovery_cannot_change_a_new_decision_release_edition_or_source() -> Result<()> {
        for sql in [
            "INSERT INTO desktop_enrollment VALUES('b','user-choice')",
            "INSERT INTO desktop_account_media VALUES('a','manual')",
            "INSERT INTO decision VALUES('two','a')",
            "UPDATE installation SET version='1.3' WHERE id='one'",
            "UPDATE installation SET title='B Epilogue' WHERE id='two'",
            "UPDATE observation SET details=json_set(details,'$.fingerprint','another package')",
            "UPDATE observation SET details=json_set(details,'$.launcherKeys',json('{}'))",
            "UPDATE scan_state SET state='incomplete'",
            "UPDATE companion_change SET value=json_remove(value,'$.verifiedProviders')",
            "UPDATE companion_change SET value=replace(value,'32145','45678')",
            "UPDATE companion_change SET value=json_set(value,'$.visibility','private')",
            "UPDATE companion_change SET value=json_set(value,'$.media.id','another-page')",
            "INSERT INTO desktop_link_candidate VALUES('one','changed','sample one','{}','manual_review',0)",
        ] {
            let dir=tempfile::tempdir()?;
            let lib=Library::open_with_external(dir.path(),None)?;
            let owner=account("owner");
            changed_folder(&lib,&owner,true)?;
            let preview=lib.page_receipt_review(&owner,None)?;
            let token=preview[0]["approval"].as_str().context("Missing approval")?;
            let peer=Library::open_with_external(dir.path(),None)?;
            peer.db.execute_batch(sql)?;
            assert!(lib.page_receipt_review(&owner,Some(token)).is_err(),"{sql}");
            assert!(lib.page_receipt_review(&owner,None)?[0]["approval"].is_null(),"{sql}");
            assert!(lib.strings("SELECT media FROM desktop_enrollment WHERE entity='t'",[])?.is_empty());
            if sql.contains("user-choice"){assert_eq!(lib.strings("SELECT entity FROM desktop_enrollment",[])?,["user-choice"]);}
        }
        let dir = tempfile::tempdir()?;
        let lib = Library::open_with_external(dir.path(), None)?;
        let owner = account("owner");
        changed_folder(&lib, &owner, false)?;
        assert!(lib.page_receipt_review(&owner, None)?[0]["approval"].is_null());
        Ok(())
    }
}
