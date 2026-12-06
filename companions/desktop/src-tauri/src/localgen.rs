use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
};

#[derive(Default)]
struct Game {
    title: String,
    installations: usize,
    tiers: BTreeSet<&'static str>,
    rated: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_requires_reviewed_catalog_and_omits_private_evidence() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let mut library = Library::open(scratch.path())?;
        library.db.execute_batch("INSERT INTO root VALUES('root');
            INSERT INTO media VALUES('one','Renamed'),('copy','Another copy'),('unknown','Unknown'),('other','Other');
            INSERT INTO installation VALUES
                ('i1','one','root/VN -Classic/A/game-one','root','Renamed',NULL,NULL,1),
                ('i2','copy','root/Copies/game-two','root','Another copy',NULL,NULL,1),
                ('i3','unknown','root/A/game-three','root','Unknown',NULL,NULL,1),
                ('i4','other','root/Sandbox/D/game-four','root','Other',NULL,NULL,1);
            INSERT INTO provider_ref VALUES('GAME','VNDB','v97999','unknown');
            INSERT INTO save_location VALUES('i1','private-save-path');
            INSERT INTO personal(media_id,rating) VALUES('other',9.5);")?;
        let first_entity = "665000000000000000000001";
        let other_entity = "665000000000000000000002";
        let origin = catalog::origin(RELEASE_ORIGIN)?.to_string();
        let attach = |media: &str, id: &str, provider_id: &str| -> Result<()> {
            let metadata = json!({"id":id,"mediaType":"GAME","title":{"userPreferred":"Canonical Game"},
                "externalRefs":[{"provider":"VNDB","externalId":provider_id,"domain":"GAME"}]});
            library.db.execute("INSERT OR REPLACE INTO localgen_catalog_link(media,origin,entity,metadata) VALUES(?,?,?,?)",
                params![media,origin,id,metadata.to_string()])?;
            Ok(())
        };
        attach("one", first_entity, "v932401")?;
        attach("copy", first_entity, "v932401")?;
        attach("other", other_entity, "v932402")?;
        let preview = library.localgen(RELEASE_ORIGIN, true)?;
        assert_eq!(preview.report["ready"], 2);
        assert_eq!(preview.report["rated"], 1);
        assert_eq!(preview.report["review"][0]["title"], "Unknown");
        assert_eq!(preview.report["duplicates"], 1);
        let document: Value = serde_json::from_slice(&preview.data)?;
        assert_eq!(document["items"][0]["score"], 85);
        assert!(document["items"][1].get("score").is_none());
        let serialized = String::from_utf8(preview.data)?;
        assert!(!serialized.contains("private-save-path") && !serialized.contains("root/"));
        let target = scratch.path().join("export.json");
        let digest = preview.report["digest"].as_str().unwrap();
        assert!(library
            .localgen_export(RELEASE_ORIGIN, &target, digest, false)
            .is_err());
        assert!(!target.exists());
        assert_eq!(
            library.localgen_export(RELEASE_ORIGIN, &target, digest, true)?["exported"],
            2
        );
        assert!(library
            .localgen_export(RELEASE_ORIGIN, &target, digest, true)
            .is_err());
        attach("other", other_entity, "v932401")?;
        let conflict = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(conflict["ready"], 0);
        assert_eq!(conflict["review"].as_array().unwrap().len(), 4);
        assert_eq!(
            conflict["review"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["reason"] == "Conflicting catalog links")
                .count(),
            3
        );
        assert_eq!(
            library.execute(Request::LocalgenPreview { grades: false })?["ready"],
            0
        );
        Ok(())
    }

    #[test]
    fn grade_uses_only_the_recognized_folder_conventions() {
        let root = Path::new("storage");
        assert_eq!(tier(&root.join("VN -Classic/_S/Game"), root), Some("S"));
        let graded_root = root.join("Sandbox/D");
        assert_eq!(tier(&graded_root.join("Game"), &graded_root), Some("D"));
        assert_eq!(tier(&root.join("Hybrid/B/Wrapper/Game"), root), Some("B"));
        assert_eq!(tier(&root.join("Downloads/A/Game"), root), None);
        assert_eq!(tier(&root.join("Sandbox/A"), root), None);
        assert_eq!(tier(&root.join("Copies/Other/Sandbox/A/Game"), root), None);
    }
}

#[derive(Default)]
struct Identity {
    title: String,
    references: BTreeSet<(String, String)>,
    media: Vec<String>,
}

fn tier(path: &Path, root: &Path) -> Option<&'static str> {
    let first = path
        .strip_prefix(root)
        .ok()?
        .components()
        .collect::<Vec<_>>();
    if first.is_empty() {
        return None;
    }
    let prefix = root.components().rev().take(2).collect::<Vec<_>>();
    let mut parts = prefix.into_iter().rev().chain(first).collect::<Vec<_>>();
    parts.pop(); // The installation directory name cannot be a grade.
    parts.windows(2).take(3).find_map(|pair| {
        let style = pair[0].as_os_str().to_str()?.to_ascii_lowercase();
        if !matches!(style.as_str(), "vn -classic" | "sandbox" | "hybrid") {
            return None;
        }
        Some(
            match pair[1].as_os_str().to_str()?.to_ascii_uppercase().as_str() {
                "S" | "_S" => "S",
                "A" => "A",
                "B" => "B",
                "C" => "C",
                "D" => "D",
                _ => return None,
            },
        )
    })
}

struct Preview {
    report: Value,
    data: Vec<u8>,
}

pub(super) fn inspect(server: &str, entity: &str) -> Result<Value> {
    let metadata = catalog::game_detail(&catalog::origin(server)?, entity, true)?;
    let refs: Vec<_> = catalog::game_references(&metadata)
        .into_iter()
        .map(|(provider, id)| json!({"provider":provider,"externalId":id}))
        .collect();
    Ok(json!({"entity":entity,"title":metadata["title"]["userPreferred"],"refs":refs}))
}

impl Library {
    pub(super) fn localgen_link(
        &mut self,
        server: &str,
        media: &str,
        entity: &str,
    ) -> Result<Value> {
        self.localgen_link_checked(server, media, entity, None)
    }

    pub(super) fn localgen_link_checked(
        &mut self,
        server: &str,
        media: &str,
        entity: &str,
        expected: Option<(&str, &str)>,
    ) -> Result<Value> {
        let server = catalog::origin(server)?;
        let metadata = catalog::game_detail(&server, entity, true)?;
        let refs = catalog::game_references(&metadata);
        ensure!(
            !refs.is_empty() && expected.is_none_or(|wanted| refs.contains(&wanted)),
            "This catalog game has no verified VNDB or F95 reference"
        );
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM installation WHERE media_id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy) AND id NOT IN (SELECT installation FROM removed_installation))", [media], |r| r.get(0))?;
        ensure!(exists, "Choose a game in the scanned library");
        let conflict: bool = tx.query_row("SELECT EXISTS(
            SELECT 1 FROM catalog_cache WHERE media=?1 AND origin=?2 AND entity!=?3
            UNION ALL SELECT 1 FROM localgen_catalog_link WHERE media=?1 AND (origin!=?2 OR entity!=?3)
            UNION ALL SELECT 1 FROM desktop_account_media WHERE media=?1 AND entity!=?3)",
            params![media,server.as_str(),entity], |r| r.get(0))?;
        ensure!(!conflict, "This game already has a different catalog link. Review the conflict before changing links.");
        tx.execute("INSERT INTO localgen_catalog_link VALUES(?,?,?,?) ON CONFLICT(media) DO UPDATE SET metadata=excluded.metadata",
            params![media,server.as_str(),entity,metadata.to_string()])?;
        tx.commit()?;
        Ok(json!(true))
    }

    fn localgen(&self, server: &str, grades: bool) -> Result<Preview> {
        let origin = catalog::origin(server)?.to_string();
        let snapshot = self.db.unchecked_transaction()?;
        let mut games = BTreeMap::<String, Game>::new();
        let mut installs = snapshot.prepare(
            "SELECT m.id,m.title,i.path,i.root,p.rating IS NOT NULL FROM installation i
            JOIN media m ON m.id=i.media_id LEFT JOIN personal p ON p.media_id=m.id
            WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)
            AND i.id NOT IN (SELECT installation FROM removed_installation)",
        )?;
        let mut rows = installs.query([])?;
        while let Some(row) = rows.next()? {
            let game = games.entry(row.get(0)?).or_default();
            game.title = row.get(1)?;
            game.installations += 1;
            game.rated = row.get(4)?;
            if grades {
                let path: String = row.get(2)?;
                let root: String = row.get(3)?;
                game.tiers.extend(tier(Path::new(&path), Path::new(&root)));
            }
        }

        let mut identities = BTreeMap::<String, Identity>::new();
        let mut links = snapshot.prepare("SELECT media,entity,metadata,0 AS rated FROM catalog_cache WHERE origin=?1
            UNION ALL SELECT media,entity,metadata,0 FROM localgen_catalog_link WHERE origin=?1
            UNION ALL SELECT a.media,a.entity,json_extract(c.value,'$.media'),json_extract(c.value,'$.rating') IS NOT NULL FROM desktop_account_media a
            JOIN companion_change c ON c.origin=?1 AND c.kind='tracking' AND c.value!='null'
            AND json_extract(c.value,'$.media.id')=a.entity ORDER BY 1,2,3")?;
        let mut linked = BTreeMap::<String, BTreeSet<String>>::new();
        let mut rows = links.query([origin])?;
        while let Some(row) = rows.next()? {
            let media: String = row.get(0)?;
            let entity: String = row.get(1)?;
            let Some(game) = games.get_mut(&media) else {
                continue;
            };
            if catalog::entity_id(&entity).is_err() {
                continue;
            }
            game.rated |= row.get::<_, bool>(3)?;
            let raw: String = row.get(2)?;
            let metadata: Value = serde_json::from_str(&raw)?;
            if metadata["id"] != entity
                || metadata["provisional"] == true
                || !(metadata["mediaType"] == "GAME"
                    || matches!(metadata["kind"].as_str(), Some("GAME" | "AVN" | "VN")))
            {
                continue;
            }
            linked
                .entry(media.clone())
                .or_default()
                .insert(entity.clone());
            let identity = identities.entry(entity).or_default();
            if !identity.media.contains(&media) {
                identity.media.push(media);
            }
            if let Some(title) = metadata["title"]["userPreferred"]
                .as_str()
                .or(metadata["title"].as_str())
                .map(str::trim)
                .filter(|t| t.chars().count() <= 200 && catalog_resolve::display_text(t))
            {
                title.clone_into(&mut identity.title);
            }
            identity.references.extend(
                catalog::game_references(&metadata)
                    .into_iter()
                    .map(|(p, i)| (p.to_owned(), i.to_owned())),
            );
        }
        let mut owners = BTreeMap::<_, usize>::new();
        for identity in identities.values() {
            for reference in &identity.references {
                *owners.entry(reference).or_default() += 1;
            }
        }
        let mut review = Vec::new();
        let mut items = Vec::new();
        let mut duplicates = 0;
        let mut rated = 0;
        for (entity, identity) in &identities {
            let shared_ref = identity.references.iter().any(|r| owners[r] > 1);
            let conflicting_link = identity.media.iter().any(|m| linked[m].len() > 1);
            let reason = if shared_ref || conflicting_link {
                Some("Conflicting catalog links")
            } else if identity.references.is_empty() {
                Some("No verified VNDB or F95 ID")
            } else if identity.title.is_empty() {
                Some("Catalog title needs review")
            } else {
                None
            };
            if let Some(reason) = reason {
                for media in &identity.media {
                    review.push(json!({"media":media,"title":games[media].title,"reason":reason,"canLink":!shared_ref && !conflicting_link}));
                }
                continue;
            }
            let (provider, external_id) =
                identity.references.first().context("Missing reference")?;
            let external_refs: Vec<_> = identity
                .references
                .iter()
                .map(|(p, i)| json!({"provider":p,"externalId":i,"domain":"GAME"}))
                .collect();
            let mut item = json!({"title":identity.title,"omniListId":entity,"lookup":{"provider":provider,"externalId":external_id},"externalRefs":external_refs});
            let tiers: BTreeSet<_> = identity
                .media
                .iter()
                .flat_map(|m| &games[m].tiers)
                .collect();
            if grades && tiers.len() == 1 && !identity.media.iter().any(|m| games[m].rated) {
                let tier = **tiers.first().context("Missing tier")?;
                let seed = library_review::rating_seed(tier).context("Invalid grade")?;
                // Legacy wire scores prove folder provenance; Website v111 separately decodes the 1–10 seed.
                item["personalTier"] = json!(tier);
                item["score"] = json!(seed * 10 + if tier == "D" { 0 } else { 5 });
                rated += 1;
            }
            duplicates += identity
                .media
                .iter()
                .map(|m| games[m].installations)
                .sum::<usize>()
                - 1;
            items.push(item);
        }
        let mut seen = BTreeSet::new();
        review.retain(|row| seen.insert(row["media"].as_str().unwrap_or_default().to_owned()));
        for (media, game) in &games {
            if !linked.contains_key(media) {
                review.push(json!({"media":media,"title":game.title,"reason":"Catalog link required","canLink":true}));
            }
        }
        review.sort_by_key(|row| row["title"].as_str().unwrap_or_default().to_lowercase());
        let count = items.len();
        let document = json!({"format":"omnilist.avn-local-import.v1","source":{"kind":"omnilist-desktop"},"items":items});
        let data = serde_json::to_vec_pretty(&document)?;
        let digest = format!("{:x}", Sha256::digest(&data));
        let report = json!({"ready":count,"rated":rated,"review":review,"duplicates":duplicates,"installations":games.values().map(|g|g.installations).sum::<usize>(),"digest":digest});
        Ok(Preview { report, data })
    }

    pub(super) fn localgen_preview(&self, server: &str, grades: bool) -> Result<Value> {
        Ok(self.localgen(server, grades)?.report)
    }

    pub(super) fn localgen_export(
        &self,
        server: &str,
        path: &Path,
        digest: &str,
        grades: bool,
    ) -> Result<Value> {
        let preview = self.localgen(server, grades)?;
        ensure!(
            preview.report["digest"] == digest,
            "The export changed. Preview it again before saving."
        );
        let count = preview.report["ready"].as_u64().unwrap_or(0);
        ensure!(
            (1..=3000).contains(&count) && preview.data.len() <= 10_000_000,
            "The Website accepts 1 to 3,000 linked games and files up to 10 MB"
        );
        ensure!(
            path.extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("json")),
            "Choose a JSON filename"
        );
        let parent = directory(path.parent().context("Choose an export directory")?)?;
        let filename = path.file_name().context("Choose an export filename")?;
        let mut temp = tempfile::NamedTempFile::new_in(&parent)?;
        temp.write_all(&preview.data)?;
        temp.as_file().sync_all()?;
        temp.persist_noclobber(parent.join(filename))
            .context("Could not save without overwriting an existing file")?;
        Ok(json!({"exported":count}))
    }
}
