//! Check account ownership before scheduling an ID, then check it again before
//! committing. This is a read of the current projection, never a provider call.
use super::*;

#[derive(Default, serde::Serialize)]
pub(super) struct Binding {
    pub(super) page: Option<String>,
    pub(super) tracking: Option<String>,
    revision: Option<u64>,
    enrollment: Option<String>,
    // Include both the account and all saved F95 claims in the approval, even
    // when the media is new to this desktop.
    scope: String,
    source_page: Option<String>,
    source_tracking: Option<String>,
    source_revision: Option<u64>,
    interest: Option<String>,
}

impl Binding {
    pub(super) fn has_source(&self) -> bool {
        self.source_page.is_some()
    }

    pub(super) fn permits(&self, remote: &Value) -> bool {
        if let Some(page) = &self.source_page {
            return remote["state"] == "tracked"
                && remote["mediaId"] == *page
                && remote["trackingId"].as_str() == self.source_tracking.as_deref()
                && remote["trackingRevision"].as_u64() == self.source_revision;
        }
        match remote["state"].as_str() {
            Some("missing") => true,
            Some("available") => self.page.is_none(),
            Some("tracked") => {
                // A bearer of the same thread number may still have a different
                // enrollment. Never confirm against a replacement page.
                self.page
                    .as_deref()
                    .is_none_or(|id| remote["mediaId"] == id)
                    && self
                        .tracking
                        .as_deref()
                        .is_none_or(|id| remote["trackingId"] == id)
                    && self
                        .revision
                        .is_none_or(|v| remote["trackingRevision"] == v)
            }
            _ => false,
        }
    }
}

struct Page {
    tracking: String,
    revision: u64,
    threads: BTreeSet<String>,
    eligible: bool,
}

#[derive(Default)]
pub(super) struct Ownership {
    scope: String,
    bindings: BTreeMap<String, String>,
    enrollments: BTreeMap<String, String>,
    pages: BTreeMap<String, Page>,
    by_thread: BTreeMap<String, BTreeSet<String>>,
    holds: BTreeSet<String>,
    blocked: BTreeSet<String>,
    interests: BTreeMap<String, Value>,
}

impl Ownership {
    pub(super) fn read(lib: &Library, origin: &str, owner: &str) -> Result<Self> {
        let mut index = Self {
            scope: history_migration::digest(&(origin, owner))?,
            ..Self::default()
        };
        let pairs = |sql| -> Result<BTreeMap<String, String>> {
            let mut q = lib.db.prepare(sql)?;
            let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        };
        index.bindings = pairs("SELECT media,entity FROM desktop_account_media")?;
        index.enrollments = pairs("SELECT media,entity FROM desktop_enrollment")?;
        index.holds.extend(lib.strings(
            "SELECT h.media FROM desktop_history_migration h JOIN desktop_write_state w USING(key)
             WHERE w.origin=? AND w.owner=? AND h.verified_revision IS NULL
             UNION SELECT i.media_id FROM installation i JOIN decision d ON d.installation=i.id
             UNION SELECT i.media_id FROM installation i JOIN desktop_link_candidate c ON c.installation=i.id
               WHERE c.approved=0",
            params![origin,owner],
        )?);
        index.blocked.extend(lib.strings(
            "SELECT identity FROM desktop_link_attempt WHERE origin=? AND account=?
             AND (state='conflict' OR expected IS NOT NULL OR request_key IS NOT NULL)",
            params![origin, owner],
        )?);
        let mut q = lib.db.prepare(
            "SELECT resource,revision,value FROM companion_change
             WHERE origin=? AND account=? AND kind='tracking' AND value!='null'",
        )?;
        let mut data = q.query(params![origin, owner])?;
        while let Some(r) = data.next()? {
            let value: Value = serde_json::from_str(&r.get::<_, String>(2)?)?;
            let Some(entity) = value["media"]["id"].as_str() else {
                continue;
            };
            let claims = value["media"]["externalRefs"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(value["sourceClaims"].as_array().into_iter().flatten())
                .filter(|item| {
                    item["provider"]
                        .as_str()
                        .is_some_and(|v| v.eq_ignore_ascii_case("F95"))
                })
                .filter_map(|item| item["externalId"].as_str())
                .map(str::to_owned)
                .collect::<BTreeSet<_>>();
            let confirmed = companion::verified_game_refs(&value)
                .filter_map(|(provider, thread)| (provider == "F95").then_some(thread))
                .collect::<BTreeSet<_>>();
            for id in &claims {
                index
                    .by_thread
                    .entry(id.clone())
                    .or_default()
                    .insert(entity.into());
                if !confirmed.contains(id) {
                    index.blocked.insert(id.clone());
                }
            }
            let revision: u64 = r.get(1)?;
            let eligible = revision > 0
                && value["savedWorkRevision"] == 1
                && value["visibility"] == "public"
                && claims.len() <= 1
                && confirmed == claims
                && (!confirmed.is_empty()
                    || f95_discovery::vndb_only(&value)
                    || (value["media"]["workState"] == "details-under-review"
                        && value["media"]["externalRefs"]
                            .as_array()
                            .is_none_or(Vec::is_empty)
                        && value["verifiedProviders"]
                            .as_array()
                            .is_none_or(Vec::is_empty)));
            index
                .pages
                .entry(entity.to_owned())
                .and_modify(|existing| existing.eligible = false)
                .or_insert(Page {
                    tracking: r.get(0)?,
                    revision,
                    threads: claims,
                    eligible,
                });
        }
        let mut q=lib.db.prepare(
            "SELECT external_id,json_extract(value,'$.conflict'),json_extract(value,'$.mediaId'),
             json_extract(value,'$.trackingId'),json_extract(value,'$.verified')
             FROM companion_interest WHERE origin=? AND account=? AND provider='F95' AND value!='null'
             AND (json_extract(value,'$.conflict') IS NOT 0 OR json_extract(value,'$.trackingId') IS NOT NULL
                OR json_extract(value,'$.mediaId') IS NOT NULL OR json_extract(value,'$.verified')=1)",
        )?;
        let mut data = q.query(params![origin, owner])?;
        while let Some(r) = data.next()? {
            let id: String = r.get(0)?;
            if r.get::<_, Option<bool>>(1)? != Some(false) {
                index.blocked.insert(id);
            } else {
                index.interests.insert(id,json!({"page":r.get::<_,Option<String>>(2)?,
                    "tracking":r.get::<_,Option<String>>(3)?,"verified":r.get::<_,Option<bool>>(4)?}));
            }
        }
        Ok(index)
    }

    pub(super) fn binding(&self, media: &str, thread: &str) -> Option<Binding> {
        if self.holds.contains(media) || self.blocked.contains(thread) {
            return None;
        }
        let mut result = Binding {
            scope: self.scope.clone(),
            ..Binding::default()
        };
        if let Some(page) = self.bindings.get(media) {
            let info = self.pages.get(page)?;
            let enrollment = self.enrollments.get(media);
            if !info.eligible
                || enrollment.is_some_and(|value| value != &info.tracking)
                || (!info.threads.is_empty() && !info.threads.contains(thread))
            {
                return None;
            }
            result.page = Some(page.clone());
            result.tracking = Some(info.tracking.clone());
            result.revision = Some(info.revision);
            result.enrollment = enrollment.cloned();
        } else if self.enrollments.contains_key(media) {
            // Enrollment disappeared or the active account has not synced yet.
            return None;
        }
        if let Some(claims) = self.by_thread.get(thread) {
            let source = claims.first()?;
            let info = self.pages.get(source)?;
            // Confirmation records the installation's source. Its existing
            // enrollment stays available for history and account writes.
            if claims.len() != 1 || !info.eligible {
                return None;
            }
            result.source_page = Some(source.clone());
            result.source_tracking = Some(info.tracking.clone());
            result.source_revision = Some(info.revision);
        }
        if let Some(card) = self.interests.get(thread) {
            if card["verified"] != true
                || result.source_page.is_none()
                || card["page"].as_str() != result.source_page.as_deref()
                || card["tracking"].as_str() != result.source_tracking.as_deref()
            {
                return None;
            }
            result.interest = Some(history_migration::digest(card).ok()?);
        }
        Some(result)
    }
}
