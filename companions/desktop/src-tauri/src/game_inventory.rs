use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
};

type Inventory = BTreeMap<String, Vec<Value>>;

pub(crate) mod automatic;

fn public_version(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|text| {
        !text.is_empty()
            && text.len() <= 80
            && text.bytes().any(|b| b.is_ascii_digit())
            && text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._+- ()".contains(&b))
    })
}

impl Library {
    pub(super) fn game_views(
        &self,
        name: Option<&str>,
        filters: Option<&Value>,
        remove: bool,
    ) -> Result<Value> {
        if let Some(name) = name.map(str::trim) {
            ensure!(
                !name.is_empty() && name.len() <= 120 && !name.chars().any(char::is_control),
                "Choose a short filter name"
            );
            if remove {
                self.db
                    .execute("DELETE FROM game_view WHERE name=?", [name])?;
            } else {
                let value = filters.context("Choose filters first")?;
                ensure!(
                    value.as_object().is_some_and(|o| o.len() <= 24
                        && o.values().all(|v| v.is_boolean()
                            || v.is_number()
                            || v.as_str().is_some_and(|s| s.len() <= 1024))),
                    "Invalid filter combination"
                );
                self.db.execute(
                    "INSERT OR REPLACE INTO game_view VALUES(?,?)",
                    params![name, value.to_string()],
                )?;
            }
        }
        let views = self.strings(
            "SELECT json_object('name',name,'filters',json(filters)) FROM game_view ORDER BY name",
            [],
        )?;
        let items: Vec<Value> = views
            .iter()
            .map(|v| serde_json::from_str(v))
            .collect::<serde_json::Result<_>>()?;
        Ok(json!(items))
    }

    // A search suggestion or filename similarity is never installation proof.
    // Use only a recorded provider ID, an explicit confirmation, or the
    // package's own stable thread link for the current file identity.
    fn f95_inventory(&self) -> Result<Inventory> {
        let mut by_id = Inventory::new();
        let inventory = self.f95_search_results()?;
        for item in inventory["rows"].as_array().into_iter().flatten() {
            let thread = match item["reason"].as_str() {
                Some("recorded_link") => &item["savedThread"],
                Some("confirmed_thread" | "bundled_thread") => &item["thread"]["id"],
                _ => continue,
            };
            if let Some(id) = thread
                .as_str()
                .filter(|id| f95_discovery::public_thread(id))
            {
                by_id.entry(id.to_owned()).or_default().push(item.clone());
            }
        }
        Ok(by_id)
    }

    pub(super) fn game_inbox(&self) -> Result<Value> {
        let mut rows = self.browser_inbox()?;
        let rows = rows.as_array_mut().context("Invalid inbox")?;
        let mut positions: BTreeMap<String, usize> = rows
            .iter()
            .enumerate()
            .filter(|(_, r)| r["provider"] == "F95")
            .filter_map(|(i, r)| Some((r["externalId"].as_str()?.to_owned(), i)))
            .collect();
        for cached in self.cached_pages()?.as_array().into_iter().flatten() {
            let Some(id) = cached["externalId"].as_str() else {
                continue;
            };
            if let Some(pos) = positions.get(id) {
                rows[*pos]["accountInterest"] = cached["accountInterest"].clone();
                rows[*pos]["cached"] = json!(true);
            } else {
                positions.insert(id.to_owned(), rows.len());
                rows.push(cached.clone());
            }
        }
        for (id, copies) in self.f95_inventory()? {
            let media = copies[0]["media"].as_str().context("Missing local work")?;
            let row = if let Some(pos) = positions.get(&id) {
                &mut rows[*pos]
            } else {
                rows.push(json!({
                    "provider":"F95","externalId":id,"title":copies[0]["title"],
                    "decision":"installed","aliases":[],"identityConflict":false,
                    "candidates":[],"inventoryOnly":true
                }));
                rows.last_mut().unwrap()
            };
            if row["identityConflict"] == true
                || ["accountMedia", "exactMedia", "media"]
                    .iter()
                    .any(|field| row[*field].as_str().is_some_and(|other| other != media))
                || copies.iter().any(|copy| copy["media"] != media)
                || self.f95_media_thread(media)?.as_deref() != Some(id.as_str())
            {
                row["identityConflict"] = json!(true);
            } else {
                row["exactMedia"] = json!(media);
                row["localCopies"] = json!(copies.len());
            }
        }
        Ok(json!(rows))
    }

    pub(super) fn export_game_evidence(
        &self,
        selection: &[String],
        target: Option<&Path>,
        digest: Option<&str>,
    ) -> Result<Value> {
        let chosen: BTreeSet<_> = selection.iter().collect();
        ensure!(
            (1..=3000).contains(&chosen.len()) && chosen.len() == selection.len(),
            "Select distinct installed threads for export"
        );
        let inventory = self.f95_inventory()?;
        let inbox = self.game_inbox()?;
        let safe: BTreeSet<_> = inbox
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["localCopies"].is_number() && r["identityConflict"] != true)
            .filter_map(|r| r["externalId"].as_str())
            .collect();
        let mut records = Vec::new();
        let mut identities = Vec::new();
        for id in chosen {
            ensure!(
                safe.contains(id.as_str()),
                "Review the conflicting game links before exporting."
            );
            let group = inventory
                .get(id)
                .context("An installation changed. Rescan and select it again.")?;
            let mut copies = Vec::new();
            let mut versions = BTreeSet::new();
            for item in group {
                let path = Path::new(item["path"].as_str().context("Missing game folder")?);
                directory(path).map_err(|_| {
                    anyhow::anyhow!("A selected copy is unavailable. Refresh your folders.")
                })?;
                let mut copy = json!({"available":true});
                if let Some(version) = public_version(&item["version"]) {
                    copy["version"] = json!(version);
                    versions.insert(version);
                }
                copies.push(copy);
                identities.push((&item["media"], &item["installation"], &item["evidence"]));
            }
            let mut desktop = json!({"installed":true, "saveOnly":false,"copies":copies});
            if versions.len() == 1 && copies.iter().all(|c| c["version"].is_string()) {
                desktop["version"] = json!(versions.first());
            }
            records.push(json!({"source":{"provider":"F95","externalId":id},"desktop":desktop}));
        }
        // Include local identities in the review digest, never in the file.
        let current = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(&records, identities))?)
        );
        let Some(path) = target else {
            return Ok(json!({"records":records,"digest":current}));
        };
        ensure!(
            Some(&*current) == digest,
            "Your selection changed. Preview it again."
        );
        ensure!(
            path.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("json")),
            "Choose a new JSON filename"
        );
        let parent = directory(path.parent().context("Choose an export directory")?)?;
        let filename = path.file_name().context("Choose an export filename")?;
        ensure!(
            !filename.to_string_lossy().contains(':') && !parent.starts_with(&self.home),
            "Choose a separate folder for this private file."
        );
        for root in self.strings(
            "SELECT path FROM root UNION SELECT path FROM save_location
            UNION SELECT path FROM manual_save UNION SELECT path FROM historical_save
            UNION SELECT root FROM backup_setting",
            [],
        )? {
            ensure!(
                !parent.starts_with(Path::new(&root)),
                "Choose a folder outside game, save and backup directories."
            );
        }
        let now = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now());
        let data = json!({"format":"omnilist.game-evidence","version":1,
            "capturedAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"records":records});
        let mut temp = tempfile::NamedTempFile::new_in(&parent)?;
        temp.write_all(&serde_json::to_vec_pretty(&data)?)?;
        temp.as_file().sync_all()?;
        temp.persist_noclobber(parent.join(filename))
            .context("Choose a new filename. Existing files are never replaced.")?;
        Ok(json!({"exported":records.len()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_selected_current_copies_leave_the_private_profile() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let library = Library::open_with_external(&scratch.path().join("data"), None)?;
        let root = scratch.path().join("games");
        let game = root.join("private-folder");
        fs::create_dir_all(&game)?;
        let root = directory(&root)?;
        let game = directory(&game)?;
        library
            .db
            .execute("INSERT INTO root VALUES(?)", [path_text(&root)?])?;
        library.db.execute_batch(
            "INSERT INTO media VALUES('m','Private Name');
            INSERT INTO provider_ref VALUES ('GAME','F95','99103','m');",
        )?;
        library.db.execute(
            "INSERT INTO installation VALUES('one','m',?,?,'Private Name','0.9',NULL,1)",
            params![path_text(&game)?, path_text(&root)?],
        )?;
        let selected = vec!["99103".to_owned()];
        let review = library.export_game_evidence(&selected, None, None)?;
        let digest = review["digest"].as_str();
        let path = scratch.path().join("evidence.json");
        assert!(library
            .export_game_evidence(&selected, Some(&path), None)
            .is_err());
        assert!(library
            .export_game_evidence(&selected, Some(&root.join("private.json")), digest)
            .is_err());
        assert_eq!(
            library.export_game_evidence(&selected, Some(&path), digest)?["exported"],
            1
        );
        assert!(library
            .export_game_evidence(&selected, Some(&path), digest)
            .is_err());
        let bytes = fs::read_to_string(&path)?;
        assert!(!bytes.to_lowercase().contains("private"));
        let parsed: Value = serde_json::from_str(&bytes)?;
        assert_eq!(
            parsed["records"][0]["desktop"]["copies"][0]["version"],
            "0.9"
        );
        assert_eq!(parsed["records"][0]["source"]["externalId"], "99103");
        library
            .db
            .execute("UPDATE installation SET version='1.1'", [])?;
        assert!(library
            .export_game_evidence(
                &selected,
                Some(&scratch.path().join("changed.json")),
                digest
            )
            .is_err());
        fs::rename(&game, root.join("moved"))?;
        assert!(library.export_game_evidence(&selected, None, None).is_err());
        Ok(())
    }
}
