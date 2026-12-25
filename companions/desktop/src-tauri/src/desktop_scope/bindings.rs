//! Rebuild account-to-installation bindings from a single coherent snapshot.
//! Keep enrollment priority and alternate editions intact. A no-op sync does
//! not rewrite every row or replace the local record of an unavailable game.
use super::*;

type Pairs = BTreeMap<String, String>;
type Groups = BTreeMap<String, BTreeSet<String>>;
struct Plan {
    old: Pairs,
    bindings: Pairs,
    // Only new or changed primary bindings need a media row and account link.
    links: Vec<(String, String, String)>,
}

fn pairs(db: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Pairs> {
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map(params, |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

impl Library {
    pub(crate) fn bound_catalog_page(
        &self,
        media: &str,
        origin: &str,
        owner: &str,
        cached: Option<&str>,
    ) -> Result<Option<String>> {
        let binding: Option<(Option<String>, Option<String>)> = self.db.query_row(
            "SELECT d.entity,e.entity FROM media m
             LEFT JOIN desktop_account_media d ON d.media=m.id
             LEFT JOIN desktop_enrollment e ON e.media=m.id
             WHERE m.id=? AND (d.entity IS NOT NULL OR e.entity IS NOT NULL)",
            [media], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional()?;
        let Some((page, enrollment)) = binding else {
            return Ok(None);
        };
        // Use the same owner and conflict checks used for a personal edit.
        // A detached enrollment must wait for sync, never fall back to a
        // previous owner's page or an obsolete catalog snapshot.
        let (tracking, _, row) = self.history_for_owner(origin, owner, media)?;
        let page = page.context("Sync the linked game before refreshing its catalog page.")?;
        ensure!(
            row["media"]["id"] == page && enrollment.as_ref().is_none_or(|t| t == &tracking),
            "The linked game changed. Sync the account before refreshing."
        );
        if cached.is_some_and(|old| old != page) {
            ensure!(
                enrollment.is_some() && row["savedWorkRevision"] == 1 && row["visibility"] == "public"
                    && row["media"]["provisional"] != true,
                "Review this game's linked page before replacing its catalog details."
            );
        }
        Ok(Some(page))
    }

    pub(crate) fn link_desktop_account(&self, account: &catalog::Account) -> Result<()> {
        if let Some((base, _)) = &self.scan_session {
            ensure!(
                session_home(account, base, &self.home),
                "This library belongs to another OmniList account."
            );
        }
        if let Some((origin, owner)) = catalog::review_scope(&self.home) {
            ensure!(
                origin == account.origin.as_str() && owner == account.id,
                "Your OmniList account changed. Refresh the library."
            );
        }
        self.recover_page_receipts(account)?;
        let (tx, plan) =
            crate::database::plan(&self.db, "account_map", || self.binding_plan(account))?;
        if !plan.links.is_empty() {
            let mut add = tx.prepare("INSERT OR IGNORE INTO media VALUES(?,?)")?;
            let mut save=tx.prepare("INSERT INTO companion_link VALUES(?,?,?) ON CONFLICT(origin,entity) DO UPDATE SET media=excluded.media")?;
            for (media, entity, title) in plan.links {
                add.execute(params![media, title])?;
                save.execute(params![account.origin.as_str(), entity, media])?;
            }
        }
        if plan.old != plan.bindings {
            // Only a live enrollment following the same tracking record to a
            // new public page can retire its old primary link. Keep the last
            // catalog snapshot until a successful read of the replacement.
            let mut retire = tx.prepare(
                "DELETE FROM companion_link WHERE origin=?1 AND entity=?2 AND media=?3
                 AND EXISTS(SELECT 1 FROM desktop_enrollment e JOIN companion_change c ON c.resource=e.entity
                     WHERE e.media=?3 AND c.origin=?1 AND c.account=?4 AND c.kind='tracking'
                     AND json_extract(c.value,'$.media.id')=?5 AND json_extract(c.value,'$.savedWorkRevision')=1
                     AND json_extract(c.value,'$.visibility')='public' AND NOT coalesce(json_extract(c.value,'$.media.provisional'),0))
                 AND NOT EXISTS(SELECT 1 FROM companion_change c WHERE c.origin=?1 AND c.kind='tracking'
                     AND json_extract(c.value,'$.media.id')=?2)",
            )?;
            let mut remove = tx.prepare("DELETE FROM desktop_account_media WHERE media=?")?;
            for old in plan.old.keys().filter(|m| !plan.bindings.contains_key(*m)) {
                remove.execute([old])?;
            }
            let mut add=tx.prepare("INSERT INTO desktop_account_media(media,entity) VALUES(?,?) ON CONFLICT(media) DO UPDATE SET entity=excluded.entity")?;
            for (media, entity) in &plan.bindings {
                if plan.old.get(media) != Some(entity) {
                    if let Some(old) = plan.old.get(media) {
                        retire.execute(params![account.origin.as_str(), old, media, account.id, entity])?;
                    }
                    add.execute(params![media, entity])?;
                }
            }
        }
        tx.commit()
    }

    fn binding_plan(&self, account: &catalog::Account) -> Result<Plan> {
        let rows = self.desktop_tracking(account)?;
        let local_threads = self.local_thread_groups()?;
        // A saved import that still needs review must not be re-adopted by
        // the independent provider or cached-page fallback below.
        let held = self.reserved_page_members(account)?;
        let db = &self.db;
        let prior = pairs(
            db,
            "SELECT entity,media FROM companion_link WHERE origin=? AND media IS NOT NULL",
            [account.origin.as_str()],
        )?;
        let old = pairs(db, "SELECT media,entity FROM desktop_account_media", [])?;
        let mut plan = Plan {
            old,
            bindings: Pairs::new(),
            links: Vec::new(),
        };
        // A shared thread is weaker than a live enrollment. Reserve either
        // side before processing tracking IDs in order, excluding tombstones.
        let reserved = pairs(
            db,
            "SELECT e.media,c.resource FROM desktop_enrollment e
                 JOIN companion_change c ON c.resource=e.entity
                 WHERE c.origin=? AND c.account=? AND c.kind='tracking' AND c.value!='null'
                 AND json_type(c.value,'$.media.id')='text'",
            params![account.origin.as_str(), account.id],
        )?;
        let mut enrolled = Groups::new();
        for (m, t) in &reserved {
            enrolled.entry(t.clone()).or_default().insert(m.clone());
        }
        let mut by_page = Groups::new();
        let mut q=db.prepare("SELECT entity,media FROM catalog_cache WHERE origin=?1
             UNION ALL SELECT entity,media FROM localgen_catalog_link WHERE origin=?1 AND media IN (SELECT media_id FROM installation)
             UNION ALL SELECT entity,media FROM companion_link WHERE origin=?1 AND media IN (SELECT media_id FROM installation)")?;
        let mut values = q.query([account.origin.as_str()])?;
        while let Some(r) = values.next()? {
            by_page.entry(r.get(0)?).or_default().insert(r.get(1)?);
        }
        let mut refs = BTreeMap::<(String, String), BTreeSet<String>>::new();
        let mut by_media = BTreeMap::<String, Vec<(String, String)>>::new();
        let mut q=db.prepare("SELECT provider,lower(external_id),media_id FROM provider_ref
                 WHERE domain='GAME' AND media_id IS NOT NULL AND upper(provider) IN ('F95','VNDB','ITCHIO')")?;
        let mut values = q.query([])?;
        while let Some(r) = values.next()? {
            let p: String = r.get(0)?;
            let ext: String = r.get(1)?;
            let m: String = r.get(2)?;
            by_media
                .entry(m.clone())
                .or_default()
                .push((p.to_ascii_uppercase(), ext.clone()));
            refs.entry((p, ext)).or_default().insert(m);
        }
        let mut thread_owners = BTreeMap::<String, BTreeSet<String>>::new();
        for (resource, _, remote) in &rows {
            for (provider, thread) in companion::verified_game_refs(remote) {
                if provider == "F95" {
                    thread_owners.entry(thread).or_default().insert(resource.clone());
                }
            }
        }
        let mut exact = BTreeMap::new();
        for (thread, copies) in &local_threads {
            if let Some(owners) = thread_owners.get(thread).filter(|owners| owners.len() == 1) {
                let owner = owners.first().unwrap();
                exact.extend(copies.iter().map(|media| (media, owner)));
            }
        }
        let mut seen = BTreeSet::new();
        for (resource, _, remote) in rows {
            let Some(entity) = remote["media"]["id"].as_str() else {
                continue;
            };
            ensure!(
                seen.insert(entity.to_owned()),
                "Two list entries point to the same OmniList page. Review them on the Website before syncing."
            );
            let mut candidates = enrolled.remove(&resource).unwrap_or_default();
            let has_enrollment = !candidates.is_empty();
            candidates.extend(by_page.remove(entity).unwrap_or_default());
            let verified_refs: BTreeSet<_> = companion::verified_game_refs(&remote).collect();
            let mut repeated = BTreeSet::new();
            for (provider, external) in &verified_refs {
                let Some(found) = (if provider == "F95" {
                    local_threads.get(external)
                } else {
                    refs.get(&(provider.clone(), external.to_ascii_lowercase()))
                }) else {
                    continue;
                };
                if provider == "F95" {
                    if thread_owners.get(external).is_some_and(|owners| owners.len() == 1) {
                        repeated.extend(found.iter().cloned());
                        candidates.extend(found.iter().cloned());
                    }
                    continue;
                }
                if found.len() != 1 {
                    continue;
                }
                if found.iter().all(|media| {
                    by_media
                        .get(media)
                        .into_iter()
                        .flatten()
                        .all(|v| verified_refs.contains(v))
                }) {
                    candidates.extend(found.iter().cloned());
                }
            }
            let eligible = |media: &String| {
                !plan.bindings.contains_key(media)
                    && reserved.get(media).map(|owner| owner == &resource).unwrap_or_else(||
                        exact.get(media).is_none_or(|&owner| owner == &resource))
                    && (!held.contains(media)
                        || plan.old.get(media).is_some_and(|id|id == entity)
                        || reserved.get(media) == Some(&resource))
            };
            candidates.retain(eligible);
            repeated.retain(eligible);
            if has_enrollment || !repeated.is_empty() {
                candidates.retain(|m| repeated.contains(m) || reserved.get(m) == Some(&resource));
            }
            let together = candidates.len() > 1
                && candidates
                    .iter()
                    .all(|m| reserved.get(m) == Some(&resource));
            let copies = together || !repeated.is_empty() && candidates.iter().all(|m|
                repeated.contains(m) || reserved.get(m) == Some(&resource));
            let previous = prior.get(entity);
            let candidate = if candidates.len() == 1 || copies {
                // Preserve a group's primary across both a normal sync and
                // a change of catalog ID. A hint cannot replace an enrollment.
                let primary = |m: &&String| !has_enrollment || reserved.get(*m) == Some(&resource);
                previous.filter(|m| candidates.contains(*m)).filter(primary)
                    .or_else(|| candidates.iter().filter(primary).find(|m| {
                        plan.old.get(*m).and_then(|old| prior.get(old)) == Some(*m)
                    }))
                    .or_else(|| candidates.iter().find(primary))
                    .cloned()
            } else {
                None
            };
            let media = candidate
                .or_else(|| previous.cloned().filter(eligible))
                .unwrap_or_else(id);
            if previous != Some(&media) {
                let title = remote["media"]["title"].as_str().unwrap_or("OmniList game");
                plan.links
                    .push((media.clone(), entity.to_owned(), title.to_string()));
            }
            plan.bindings.insert(media.clone(), entity.to_owned());
            if copies {
                for copy in candidates {
                    plan.bindings.insert(copy, entity.to_owned());
                }
            }
        }
        Ok(plan)
    }
}
