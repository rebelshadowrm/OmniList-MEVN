//! The list is always rebuilt from the existing tables. These ephemeral
//! comparisons only identify cards affected by sync, including partial syncs.
//! Do not use timestamps of the sync itself (or the delete/reinsert count of
//! desktop_account_media) as evidence that the displayed data changed.
use super::*;

#[derive(Default)]
pub(super) struct Shown {
    rows: BTreeMap<String, Vec<String>>,
}

impl Library {
    fn versions(&self) -> Result<BTreeMap<String, Vec<String>>> {
        let (origin, user) = review_identity(&self.home).context("Your account session ended")?;
        // The Website assigns a new revision for each tracking change, including
        // changes to page metadata. Local evidence can arrive independently.
        let mut query = self.db.prepare(
            "SELECT m.id,json_array('m',m.title,d.entity)
             FROM media m LEFT JOIN desktop_account_media d ON d.media=m.id
             UNION ALL SELECT d.media,json_array('t',c.resource,c.revision,
                 json_extract(c.value,'$.verifiedProviders'),json_extract(c.value,'$.vndbLookup'),
                 json_extract(c.value,'$.statusChosen'))
             FROM companion_change c JOIN desktop_account_media d ON d.entity=json_extract(c.value,'$.media.id')
             WHERE c.kind='tracking' AND c.value!='null' AND c.origin=?1 AND c.account=?2
             UNION ALL SELECT i.media_id,json_array('i',i.id,i.available,i.version,i.launcher,i.path,
                 l.evidence,l.decision) FROM installation i LEFT JOIN f95_lookup l ON l.installation=i.id
             UNION ALL SELECT media_id,json_array('r',provider,external_id) FROM provider_ref WHERE media_id IS NOT NULL
             UNION ALL SELECT media,json_array('e',entity) FROM companion_link WHERE media IS NOT NULL
                 AND media NOT IN (SELECT media FROM desktop_account_media WHERE media IS NOT NULL)
             UNION ALL SELECT media,json_array('p',provider,version,stale) FROM published_release
             UNION ALL SELECT d.media,json_array('w95',i.external_id,
                json_extract(i.value,'$.trackingId'),json_extract(i.value,'$.verified'),json_extract(i.value,'$.conflict'),
                json_extract(i.value,'$.details.title'),json_extract(i.value,'$.details.developer'),
                json_array_length(i.value,'$.details.tags'),length(trim(json_extract(i.value,'$.details.description'))),
                json_extract(i.value,'$.latestVersion'),json_extract(i.value,'$.freshness'),json_extract(i.value,'$.checkedAt'),
                unixepoch('now')-unixepoch(json_extract(i.value,'$.checkedAt')) BETWEEN 0 AND 604799)
             FROM companion_interest i JOIN desktop_account_media d ON d.entity=json_extract(i.value,'$.mediaId')
             WHERE i.origin=?1 AND i.account=?2 AND i.provider='F95'
             UNION ALL SELECT media,json_array('title',title) FROM desktop_title
             UNION ALL SELECT i.media_id,json_array('part',v.installation,v.family,v.label,v.preferred)
             FROM desktop_part_view v JOIN installation i ON i.id=v.installation
             UNION ALL SELECT i.media_id,json_array('copyRole',c.installation,c.role)
             FROM desktop_copy_role c JOIN installation i ON i.id=c.installation
             UNION ALL SELECT i.media_id,json_array('confirmed',f.installation,f.evidence,f.thread)
             FROM f95_confirmation f JOIN installation i ON i.id=f.installation
             UNION ALL SELECT media,json_array('c',entity,metadata) FROM catalog_cache
             UNION ALL SELECT media,json_array('g',name) FROM companion_membership WHERE media IS NOT NULL
             UNION ALL SELECT h.media,json_array('w',w.key,w.state,w.next_at,h.verified_revision)
                  FROM desktop_write_state w JOIN desktop_history_migration h USING(key)
             ORDER BY 1,2"
        )?;
        let mut rows = query.query(params![origin, user])?;
        let mut result = BTreeMap::<String, Vec<String>>::new();
        while let Some(row) = rows.next()? {
            result.entry(row.get(0)?).or_default().push(row.get(1)?);
        }
        Ok(result)
    }

    pub(super) fn remember_view(
        &self,
        generation: &str,
        selected: Option<&[String]>,
    ) -> Result<()> {
        let mut versions = self.versions()?;
        let mut current = ACTIVE.write().unwrap();
        let p = current
            .as_mut()
            .filter(|p| p.generation == generation)
            .context("Your OmniList session changed. Refresh the library.")?;
        if let Some(keys) = selected {
            for key in keys {
                p.shown.rows.remove(key);
                if let Some(version) = versions.remove(key) {
                    p.shown.rows.insert(key.clone(), version);
                }
            }
        } else {
            p.shown.rows = versions;
        }
        Ok(())
    }

    pub(super) fn changed_media(&self, generation: &str) -> Result<Value> {
        let versions = self.versions()?;
        let current = ACTIVE.read().unwrap();
        let p = current
            .as_ref()
            .filter(|p| p.generation == generation)
            .context("Your OmniList session changed. Refresh the library.")?;
        let shown = &p.shown.rows;
        let changed = versions
            .keys()
            .chain(shown.keys())
            .filter(|key| versions.get(*key) != shown.get(*key))
            .collect::<BTreeSet<_>>();
        Ok(json!(changed))
    }
}
