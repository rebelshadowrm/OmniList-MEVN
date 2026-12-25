use super::*;
use std::io::Read;

// Import the saved scores, without inferring grades from names, parent folders or titles.
// The preview token binds the file, installation, account, tracking row and its revision.
fn load_scores(path: &Path) -> Result<(String, Vec<(String, f64)>)> {
    ordinary(path)?;
    ensure!(path.is_file(), "Choose a LocalGen JSON export.");
    let mut bytes = vec![];
    fs::File::open(path)?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 16 * 1024 * 1024, "Export exceeds 16 MiB.");
    let data: Value =
        serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))?;
    ensure!(
        data["format"] == "omnilist.avn-local-import.v1",
        "Choose a LocalGen v1 game export with saved scores."
    );
    let items = data["items"]
        .as_array()
        .context("No game list in this export.")?;
    ensure!(items.len() <= 15_000, "Too many entries in this export.");
    let mut scores = Vec::new();
    for row in items {
        if row["score"].is_null() {
            continue;
        }
        let score = row["score"]
            .as_f64()
            .filter(|n| (0.0..=100.0).contains(n))
            .context("This export contains a score outside 0–100. Check the original file.")?;
        let key = reconcile::path_key(row["path"].as_str().unwrap_or(""));
        scores.push((key, score / 10.0));
    }
    Ok((format!("{:x}", Sha256::digest(bytes)), scores))
}

impl Library {
    fn rating_preview(&self, path: &Path, account: &catalog::Account) -> Result<Value> {
        let (source, scores) = load_scores(path)?;
        let mut paths = BTreeMap::<String, Vec<_>>::new();
        let mut query = self.db.prepare(
            "SELECT i.id,i.path,i.media_id,m.title,p.rating,a.entity
             FROM installation i JOIN media m ON i.media_id=m.id
             LEFT JOIN personal p ON p.media_id=m.id
             LEFT JOIN desktop_account_media a ON a.media=m.id
             WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM removed_installation)
               AND i.id NOT IN (SELECT installation FROM embedded_copy)",
        )?;
        for result in query.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<f64>>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })? {
            let copy = result?;
            paths
                .entry(reconcile::path_key(&copy.1))
                .or_default()
                .push(copy);
        }
        let mut tracking = BTreeMap::<String, Vec<_>>::new();
        for record in self.desktop_tracking(account)? {
            if let Some(id) = record.2["media"]["id"].as_str() {
                tracking.entry(id.to_owned()).or_default().push(record);
            }
        }
        let pending = self.pending_account_edits(account.origin.as_str(), &account.id)?;
        let mut matches = BTreeMap::<String, Vec<_>>::new();
        let mut unmatched = 0;
        let mut blocked = 0;
        let mut rated = 0;
        let mut duplicate = 0;
        for (key, rating) in &scores {
            let Some([copy]) = paths.get(key).map(Vec::as_slice) else {
                unmatched += 1;
                continue;
            };
            let Some(entity) = &copy.5 else {
                blocked += 1;
                continue;
            };
            matches
                .entry(entity.clone())
                .or_default()
                .push((copy, *rating));
        }
        let mut rows = Vec::new();
        for (entity, candidates) in matches {
            let [(copy, rating)] = candidates.as_slice() else {
                duplicate += candidates.len();
                continue;
            };
            let (id, location, media, title, local, _) = *copy;
            let Some([(resource, revision, remote)]) = tracking.get(&entity).map(Vec::as_slice)
            else {
                blocked += 1;
                continue;
            };
            if local.is_some() || !remote["rating"].is_null() {
                rated += 1;
                continue;
            }
            if pending.contains_key(media) || *revision == 0 || remote["savedWorkRevision"] != 1 {
                blocked += 1;
                continue;
            }
            let review = history_migration::digest(&(
                &source,
                account.origin.as_str(),
                &account.id,
                id,
                location,
                media,
                &entity,
                resource,
                revision,
                rating,
            ))?;
            rows.push(
                json!({"media":media,"title":title,"path":location,"rating":rating,
                "review":review, "revision":revision}),
            );
        }
        rows.sort_by(|a, b| a["title"].as_str().cmp(&b["title"].as_str()));
        Ok(
            json!({"scored":scores.len(), "unmatched":unmatched,"blocked":blocked,
            "rated":rated,"duplicate":duplicate,"rows":rows}),
        )
    }

    pub(super) fn import_ratings(&mut self, path: &Path, selected: &[String]) -> Result<Value> {
        let preview =
            catalog::with_account(&self.home, |_, account| self.rating_preview(path, account))?;
        if selected.is_empty() {
            return Ok(preview);
        }
        let picks: BTreeSet<&str> = selected.iter().map(String::as_str).collect();
        ensure!(
            picks.len() == selected.len() && picks.len() <= 25,
            "Choose up to 25 distinct scores at a time."
        );
        let rows: Vec<_> = preview["rows"]
            .as_array()
            .context("Preview the export first.")?
            .iter()
            .filter(|r| r["review"].as_str().is_some_and(|s| picks.contains(s)))
            .collect();
        ensure!(
            rows.len() == selected.len(),
            "The export, game links or ratings changed. Preview the export again."
        );
        let mut saved = 0;
        for row in rows {
            let result = (|| -> Result<()> {
                let media = row["media"].as_str().context("Missing game.")?;
                let rating = row["rating"].as_f64().context("Missing rating.")?;
                let revision = row["revision"].as_u64().context("Missing revision.")?;
                // The normal write path re-reads account state, checks baseRevision and verifies its receipt.
                self.edit_desktop_tracking(
                    media,
                    Some(rating),
                    None,
                    None,
                    None,
                    Some(revision),
                    false,
                )?;
                Ok(())
            })();
            if let Err(error) = result {
                return Ok(json!({"saved":saved,"error":error.to_string()}));
            }
            saved += 1;
        }
        Ok(json!({"saved":saved}))
    }
}
