use super::*;
use std::{cmp::Ordering, collections::BTreeMap};

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum Policy {
    All,
    Latest { copies: usize },
    Budget { bytes: u64 },
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Volume {
    label: String,
    free: Option<u64>,
    current: u64,
    incoming: u64,
    rollback: u64,
    staging: u64,
    peak: u64,
    fits: Option<bool>,
}

fn size(path: &Path) -> Result<u64> {
    let mut bytes = 0u64;
    for entry in WalkDir::new(path)
        .follow_root_links(false)
        .follow_links(false)
    {
        let entry = entry?;
        ordinary(entry.path())?;
        let meta = entry.metadata()?;
        ensure!(
            meta.is_file() || meta.is_dir(),
            "Unsupported file in package"
        );
        if meta.is_file() {
            bytes = bytes
                .checked_add(meta.len())
                .context("Package size overflow")?;
        }
    }
    Ok(bytes)
}

fn volume<'a>(volumes: &'a mut BTreeMap<String, Volume>, path: &Path) -> &'a mut Volume {
    let (key, label) = Library::volume(path);
    volumes.entry(key).or_insert_with(|| Volume {
        label,
        free: fs2::available_space(path).ok(),
        current: 0,
        incoming: 0,
        rollback: 0,
        staging: 0,
        peak: 0,
        fits: None,
    })
}

impl Library {
    pub(super) fn storage_review(
        &self,
        current: &str,
        incoming: &str,
        destination: Option<&Path>,
        verify_duplicate: bool,
        policy: Policy,
    ) -> Result<Value> {
        ensure!(current != incoming, "Choose two independent installations");
        let install = |id: &str| -> Result<(String, PathBuf, Option<String>, bool)> {
            let (media, path, version, manual, observation): (String,String,Option<String>,bool,Option<String>) = self.db.query_row(
                "SELECT i.media_id,i.path,coalesce(p.version,i.version),p.version IS NOT NULL,o.details FROM installation i LEFT JOIN preference p ON p.installation=i.id LEFT JOIN observation o ON o.installation=i.id WHERE i.id=? AND i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)",
                [id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)),
            ).context("Choose an available independent installation")?;
            let trusted = manual
                || observation
                    .as_deref()
                    .and_then(|v| serde_json::from_str(v).ok())
                    .is_some_and(|details| metadata::trusted_version(&details));
            Ok((
                media,
                directory(lifecycle::bundle(Path::new(&path)))?,
                version,
                trusted,
            ))
        };
        let (media, active, current_version, current_trusted) = install(current)?;
        let (next_media, next, next_version, incoming_trusted) = install(incoming)?;
        ensure!(
            media == next_media,
            "Confirm both copies belong to the same game before comparing them"
        );
        ensure!(
            !active.starts_with(&next) && !next.starts_with(&active),
            "Overlapping installation paths"
        );
        let mut volumes = BTreeMap::new();
        let current_bytes = size(&active)?;
        let incoming_bytes = size(&next)?;
        volume(&mut volumes, &active).current = current_bytes;
        volume(&mut volumes, &next).incoming = incoming_bytes;
        let destination = if let Some(root) = destination {
            let plan = self.plan(current, root, Some(&next))?;
            let root = PathBuf::from(plan["root"].as_str().context("Missing staging root")?);
            volume(&mut volumes, &root).staging = incoming_bytes;
            Some(root)
        } else {
            None
        };
        let ordering = current_version
            .as_deref()
            .zip(next_version.as_deref())
            .filter(|_| current_trusted && incoming_trusted)
            .and_then(|(a, b)| metadata::compare(a, b));
        let identical = if current_bytes != incoming_bytes {
            Some(false)
        } else if verify_duplicate {
            Some(lifecycle::tree(&active, None)? == lifecycle::tree(&next, None)?)
        } else {
            None
        };
        let classification = if identical == Some(true) {
            "verified_duplicate"
        } else {
            match ordering {
                Some(Ordering::Less) => "newer_version",
                Some(Ordering::Greater) => "older_version",
                Some(Ordering::Equal) => "same_version",
                None => "incomparable_versions",
            }
        };
        // The current copy becomes the first rollback candidate without a second copy.
        // Review the older retained paths next, in retention insertion order.
        let mut kept_count = 1;
        let mut kept_bytes = current_bytes;
        let mut rollback = vec![
            json!({"path":active,"bytes":current_bytes,"review":false,"role":"current_after_switch"}),
        ];
        let retained = self.strings("SELECT r.path FROM retained r JOIN installation i ON i.id=r.installation WHERE i.media_id=? ORDER BY r.rowid DESC",[&media])?;
        let mut seen = vec![active.clone(), next.clone()];
        let mut incomplete = false;
        for raw in retained {
            let Ok(path) = directory(Path::new(&raw)) else {
                incomplete = true;
                rollback.push(json!({"path":raw,"bytes":null,"review":false,"role":"unavailable"}));
                continue;
            };
            if seen
                .iter()
                .any(|p| p.starts_with(&path) || path.starts_with(p))
            {
                incomplete = true;
                rollback.push(json!({"path":path,"bytes":null,"review":false,"role":"overlap"}));
                continue;
            }
            seen.push(path.clone());
            let Ok(bytes) = size(&path) else {
                incomplete = true;
                rollback.push(json!({"path":path,"bytes":null,"review":false,"role":"unmeasured"}));
                continue;
            };
            let row = volume(&mut volumes, &path);
            row.rollback = row.rollback.saturating_add(bytes);
            let review = match policy {
                Policy::All => false,
                Policy::Latest { copies } => kept_count >= copies.max(1),
                Policy::Budget { bytes: budget } => kept_bytes.saturating_add(bytes) > budget,
            };
            if !review {
                kept_count += 1;
                kept_bytes = kept_bytes.saturating_add(bytes);
            }
            rollback.push(json!({"path":path,"bytes":bytes,"review":review,"role":"retained"}));
        }
        for row in volumes.values_mut() {
            row.peak = [row.current, row.incoming, row.rollback, row.staging]
                .into_iter()
                .fold(0, u64::saturating_add);
            row.fits = row.free.map(|free| free >= row.staging);
        }
        let paired_saves = |id: &str| {
            self.strings("SELECT path FROM save_location WHERE installation=?1 UNION SELECT path FROM manual_save WHERE installation=?1 ORDER BY path",[id])
        };
        let current_saves = paired_saves(current)?;
        let incoming_saves = paired_saves(incoming)?;
        let snapshot: Option<(String,String)> = self.db.query_row(
            "SELECT s.id,json_extract(s.manifest,'$.locations') FROM snapshot s JOIN snapshot_store b ON b.snapshot=s.id WHERE s.installation=? AND json_array_length(s.manifest,'$.files')>0 ORDER BY s.rowid DESC LIMIT 1",
            [current], |r| Ok((r.get(0)?,r.get(1)?)),
        ).optional()?;
        let save_state = if let Some((sid, locations)) = snapshot {
            let recorded: Vec<String> = serde_json::from_str(&locations)?;
            if self.check_snapshot(&sid, false, false).is_err() {
                "snapshot_unavailable_or_invalid"
            } else if !current_saves.iter().all(|path| recorded.contains(path)) {
                "snapshot_missing_locations"
            } else {
                "verified_snapshot"
            }
        } else {
            "independent_snapshot_needed"
        };
        Ok(
            json!({"classification":classification,"identical":identical,"current":active,"incoming":next,"destination":destination,
            "currentVersion":current_version,"incomingVersion":next_version,"volumes":volumes.into_values().collect::<Vec<_>>(),
            "rollback":rollback,"incompleteRollbackMeasurement":incomplete,"retainedTargetBytes":kept_bytes,
            "retentionBudgetBelowCurrent":matches!(policy,Policy::Budget{bytes} if bytes<current_bytes),
            "saveState":save_state,"currentSaveLocations":current_saves,"incomingSaveLocations":incoming_saves,
            "automaticExpiry":false,"changesApplied":false}),
        )
    }
}
