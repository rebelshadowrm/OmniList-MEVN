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
        library.db.execute("UPDATE localgen_catalog_link SET metadata=json_set(metadata,'$.active',json('false')) WHERE media='other'", [])?;
        let inactive = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(inactive["ready"], 1);
        assert!(inactive["review"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["media"] == "other"
                && row["reason"] == "Catalog work unavailable or missing a usable title"));
        attach("other", other_entity, "v932402")?;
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
    fn preview_reuses_only_exact_cached_references_and_does_not_link_or_group_records() -> Result<()>
    {
        let scratch = tempfile::tempdir()?;
        let library = Library::open_with_external(scratch.path(), None)?;
        library.db.execute_batch("INSERT INTO root VALUES('root');
            INSERT INTO media VALUES('seed','Cached'),('copy','Renamed'),('hint','Title alias'),('stale','Stale'),('only','Provider source only');
            INSERT INTO installation VALUES
                ('a','seed','root/VN -Classic/A/seed','root','Cached','1.2',NULL,1),
                ('b','copy','root/renamed','root','Renamed','2.0',NULL,1),
                ('c','hint','root/hint','root','Title alias',NULL,NULL,1),
                ('d','stale','root/stale','root','Stale',NULL,NULL,1),
                ('e','only','root/only','root','Provider source only',NULL,NULL,1);
            INSERT INTO provider_ref VALUES ('GAME','f95','932401','copy'),('GAME','VNDB','v932402','stale'),
                ('GAME','F95','999991','stale'),('GAME','VNDB','v932403','only');
            INSERT INTO installation_source VALUES ('c','F95','932401');")?;
        let origin = catalog::origin(RELEASE_ORIGIN)?.to_string();
        let entity = "665000000000000000000001";
        let initial = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(initial["ready"], 0);
        let metadata = json!({"id":entity,"mediaType":"GAME","title":"Canonical Game","sources":[],
            "externalRefs":[{"provider":"F95","externalId":"932401","domain":"GAME"},
                             {"provider":"VNDB","externalId":"v932402","domain":"GAME"}]});
        library.db.execute(
            "INSERT INTO localgen_catalog_link VALUES(?,?,?,?)",
            params!["seed", origin, entity, metadata.to_string()],
        )?;
        let other = "665000000000000000000002";
        let source_only = json!({"id":other,"mediaType":"GAME","title":"Source only",
            "sources":[{"source":"VNDB","externalId":"v932403"}]});
        library.db.execute(
            "INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES(?,?,?,?)",
            params!["only", origin, other, source_only.to_string()],
        )?;
        let preview = library.localgen_preview(RELEASE_ORIGIN, true)?;
        assert_eq!(preview["ready"], 1);
        assert_eq!(preview["reusedExact"], 1);
        assert_eq!(preview["duplicates"], 1);
        assert_eq!(preview["rated"], 1);
        assert_eq!(preview["review"].as_array().unwrap().len(), 3);
        assert!(preview["review"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["media"] == "stale" && r["reason"] == "Conflicting catalog links"));
        assert_eq!(
            library.localgen_preview("http://127.0.0.1:54545", true)?["ready"],
            0
        );
        for filename in ["first.json", "second.json"] {
            library.localgen_export(
                RELEASE_ORIGIN,
                &scratch.path().join(filename),
                preview["digest"].as_str().unwrap(),
                true,
            )?;
        }
        assert_eq!(
            fs::read(scratch.path().join("first.json"))?,
            fs::read(scratch.path().join("second.json"))?
        );
        assert_eq!(
            library.strings("SELECT media FROM localgen_catalog_link", [])?,
            ["seed"]
        );
        assert_eq!(
            library.strings("SELECT media_id FROM installation WHERE id='b'", [])?,
            ["copy"]
        );
        let inactive = json!({"active":false,"externalRefs":[]});
        library.db.execute(
            "UPDATE localgen_catalog_link SET metadata=json_patch(metadata,?1) WHERE media='seed'",
            [inactive.to_string()],
        )?;
        assert_eq!(library.localgen_preview(RELEASE_ORIGIN, true)?["ready"], 0);
        assert_eq!(
            library.strings(
                "SELECT external_id FROM provider_ref WHERE media_id='copy'",
                []
            )?,
            ["932401"]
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
    unavailable: bool,
    conflicting: bool,
}

#[derive(Default)]
struct Evidence {
    identities: BTreeMap<String, Identity>,
    direct: BTreeMap<String, BTreeSet<String>>,
    via_provider: BTreeSet<String>,
    confirmed: BTreeMap<String, String>,
    conflicts: BTreeSet<String>,
    account_rated: BTreeSet<String>,
}

// Only shared catalog references and durable local links participate in exact matching.
// Imported suggestions and titles never enter this index.
fn evidence(db: &Connection, origin: &str) -> Result<Evidence> {
    let mut found = Evidence::default();
    let mut links = db.prepare("SELECT media,entity,metadata,0 AS rated FROM catalog_cache WHERE origin=?1
        UNION ALL SELECT media,entity,metadata,0 FROM localgen_catalog_link WHERE origin=?1
        UNION ALL SELECT a.media,a.entity,json_extract(c.value,'$.media'),json_extract(c.value,'$.rating') IS NOT NULL FROM desktop_account_media a
        JOIN companion_change c ON c.origin=?1 AND c.kind='tracking' AND c.value!='null'
        AND json_extract(c.value,'$.media.id')=a.entity ORDER BY 1,2,3")?;
    let mut rows = links.query([origin])?;
    while let Some(row) = rows.next()? {
        let (media, entity, raw): (String, String, String) =
            (row.get(0)?, row.get(1)?, row.get(2)?);
        let metadata: Value = serde_json::from_str(&raw)?;
        if metadata["id"] != entity
            || catalog::entity_id(&entity).is_err()
            || !(metadata["mediaType"] == "GAME"
                || matches!(metadata["kind"].as_str(), Some("GAME" | "AVN" | "VN")))
        {
            continue;
        }
        found
            .direct
            .entry(media)
            .or_default()
            .insert(entity.clone());
        if row.get::<_, bool>(3)? {
            found.account_rated.insert(entity.clone());
        }
        let identity = found.identities.entry(entity).or_default();
        identity.unavailable |= metadata["active"] == false
            || metadata["deleted"] == true
            || metadata["provisional"] == true;
        if let Some(title) = export_title(&metadata) {
            title.clone_into(&mut identity.title);
        }
        let refs = catalog::stored_game_references(&metadata);
        for provider in ["F95", "VNDB"] {
            let existing: BTreeSet<_> = identity
                .references
                .iter()
                .filter(|(p, _)| p == provider)
                .map(|(_, id)| id.as_str())
                .collect();
            let incoming: BTreeSet<_> = refs
                .iter()
                .filter(|(p, _)| *p == provider)
                .map(|(_, id)| *id)
                .collect();
            identity.conflicting |=
                !existing.is_empty() && !incoming.is_empty() && existing != incoming;
        }
        identity
            .references
            .extend(refs.into_iter().map(|(p, i)| (p.to_owned(), i.to_owned())));
    }

    let mut owners = BTreeMap::<_, BTreeSet<_>>::new();
    for (entity, identity) in &found.identities {
        for reference in &identity.references {
            owners
                .entry(reference.clone())
                .or_default()
                .insert(entity.clone());
        }
    }
    for entity in owners
        .values()
        .filter(|entities| entities.len() > 1)
        .flatten()
    {
        found
            .identities
            .get_mut(entity)
            .context("Missing catalog identity")?
            .conflicting = true;
    }
    let mut durable = BTreeMap::<String, Vec<(String, String)>>::new();
    let mut refs = db.prepare("SELECT media_id,provider,external_id FROM provider_ref WHERE domain='GAME' AND media_id IS NOT NULL")?;
    let mut rows = refs.query([])?;
    while let Some(row) = rows.next()? {
        let (p, id): (String, String) = (row.get(1)?, row.get(2)?);
        if let Some(reference) = localgen_match::reference(&p, &id) {
            durable.entry(row.get(0)?).or_default().push(reference);
        }
    }
    for media in found
        .direct
        .keys()
        .chain(durable.keys())
        .collect::<BTreeSet<_>>()
    {
        let refs = durable.get(media).map(Vec::as_slice).unwrap_or_default();
        let candidates: BTreeSet<_> = found
            .direct
            .get(media)
            .into_iter()
            .flatten()
            .chain(refs.iter().filter_map(|r| owners.get(r)).flatten())
            .collect();
        let Some(entity) = candidates.first().copied() else {
            continue;
        };
        let identity = &found.identities[entity];
        if candidates.len() != 1
            || identity.conflicting
            || (!identity.references.is_empty()
                && !refs.iter().all(|r| identity.references.contains(r)))
        {
            found.conflicts.insert(media.clone());
            continue;
        }
        if identity.unavailable || identity.title.is_empty() || identity.references.is_empty() {
            continue;
        }
        if !found.direct.contains_key(media) {
            found.via_provider.insert(media.clone());
        }
        found.confirmed.insert(media.clone(), entity.clone());
    }
    Ok(found)
}

pub(super) fn confirmed_links(db: &Connection, server: &str) -> Result<BTreeMap<String, String>> {
    Ok(evidence(db, catalog::origin(server)?.as_str())?.confirmed)
}

pub(super) fn tier(path: &Path, root: &Path) -> Option<&'static str> {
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
    ensure!(
        exportable_metadata(&metadata),
        "This catalog work is unavailable or has no exportable title"
    );
    let refs: Vec<_> = catalog::stored_game_references(&metadata)
        .into_iter()
        .map(|(provider, id)| json!({"provider":provider,"externalId":id}))
        .collect();
    Ok(json!({"entity":entity,"title":metadata["title"]["userPreferred"],"refs":refs}))
}

pub(super) fn exportable_metadata(metadata: &Value) -> bool {
    metadata["provisional"] != true
        && metadata["active"] != false
        && !(metadata["deleted"] == true)
        && export_title(metadata).is_some()
}

fn export_title(metadata: &Value) -> Option<&str> {
    metadata["title"]["userPreferred"]
        .as_str()
        .or(metadata["title"].as_str())
        .map(str::trim)
        .filter(|title| {
            title.chars().count() <= 200
                && !title.contains('/')
                && title.chars().any(char::is_alphanumeric)
                && catalog_resolve::display_text(title)
        })
}

impl Library {
    pub(super) fn localgen_link(
        &mut self,
        server: &str,
        media: &str,
        entity: &str,
        reference: Option<&catalog_resolve::Alias>,
    ) -> Result<Value> {
        if let Some(reference) = reference {
            ensure!(
                catalog::game_reference(&reference.provider, &reference.provider_id).is_some(),
                "Choose an exact F95 or VNDB reference"
            );
            let checked = catalog_resolve::resolve(
                &self.home,
                server,
                &[catalog_resolve::ResolveItem {
                    key: "localgen-confirm".into(),
                    provider: Some(reference.provider.clone()),
                    provider_id: Some(reference.provider_id.clone()),
                    title: None,
                    developer: None,
                }],
            )?;
            ensure!(
                checked["items"][0]["state"] == "exact"
                    && checked["items"][0]["omniListId"] == entity,
                "The reviewed provider reference is missing or changed. Review the match again."
            );
        }
        self.localgen_link_checked(
            server,
            media,
            entity,
            reference.map(|r| (r.provider.as_str(), r.provider_id.as_str())),
        )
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
        ensure!(
            exportable_metadata(&metadata),
            "This catalog work is unavailable or has no exportable title"
        );
        let refs = catalog::stored_game_references(&metadata);
        ensure!(
            !refs.is_empty() && expected.is_none_or(|wanted| refs.contains(&wanted)),
            "The reviewed provider reference is missing or changed. Review the match again."
        );
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM installation WHERE media_id=? AND available=1 AND id NOT IN (SELECT installation FROM embedded_copy) AND id NOT IN (SELECT installation FROM removed_installation))", [media], |r| r.get(0))?;
        ensure!(exists, "Choose a game in the scanned library");
        let conflict: bool = tx.query_row("SELECT EXISTS(
            SELECT 1 FROM catalog_cache WHERE media=?1 AND origin=?2 AND entity!=?3
            UNION ALL SELECT 1 FROM localgen_catalog_link WHERE media=?1 AND (origin!=?2 OR entity!=?3)
            UNION ALL SELECT 1 FROM desktop_account_media WHERE media=?1 AND entity!=?3
            UNION ALL SELECT 1 FROM companion_link WHERE media=?1 AND (origin!=?2 OR entity!=?3))",
            params![media,server.as_str(),entity], |r| r.get(0))?;
        ensure!(!conflict, "This game already has a different catalog link. Review the conflict before changing links.");
        let local_refs = tx
            .prepare(
                "SELECT provider,external_id FROM provider_ref WHERE domain='GAME' AND media_id=?",
            )?
            .query_map([media], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ensure!(
            local_refs
                .iter()
                .filter_map(|(p, id)| localgen_match::reference(p, id))
                .all(|(p, id)| refs.contains(&(p.as_str(), id.as_str()))),
            "This game has a conflicting confirmed provider ID. Review the existing link first."
        );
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

        let evidence = evidence(&snapshot, &origin)?;
        let mut by_entity = BTreeMap::<_, Vec<_>>::new();
        let mut review = Vec::new();
        for (media, game) in &games {
            if let Some(entity) = evidence.confirmed.get(media) {
                by_entity.entry(entity).or_default().push(media);
                continue;
            }
            let (reason, can_link) = if evidence.conflicts.contains(media) {
                ("Conflicting catalog links", false)
            } else if let Some(ids) = evidence.direct.get(media) {
                let identity = &evidence.identities[ids.first().context("Missing catalog ID")?];
                if identity.unavailable || identity.title.is_empty() {
                    ("Catalog work unavailable or missing a usable title", true)
                } else {
                    ("No verified VNDB or F95 ID", true)
                }
            } else {
                ("Catalog link required", true)
            };
            review
                .push(json!({"media":media,"title":game.title,"reason":reason,"canLink":can_link}));
        }
        let mut items = Vec::new();
        let mut duplicates = 0;
        let mut rated = 0;
        for (entity, copies) in by_entity {
            if copies.len() > 1 {
                let parts = copies
                    .iter()
                    .map(|media| reconcile::group_parts(&snapshot, media))
                    .collect::<Result<BTreeSet<_>>>()?;
                if parts.len() > 1 {
                    for media in copies {
                        review.push(json!({"media":media,"title":games[media].title,
                            "reason":"Linked copies have different part labels. Review them in Matches.","canLink":false}));
                    }
                    continue;
                }
            }
            let identity = &evidence.identities[entity];
            let (provider, external_id) =
                identity.references.first().context("Missing reference")?;
            let external_refs: Vec<_> = identity
                .references
                .iter()
                .map(|(p, i)| json!({"provider":p,"externalId":i,"domain":"GAME"}))
                .collect();
            let mut item = json!({"title":identity.title,"omniListId":entity,"lookup":{"provider":provider,"externalId":external_id},"externalRefs":external_refs});
            let tiers: BTreeSet<_> = copies.iter().flat_map(|m| &games[*m].tiers).collect();
            if grades
                && tiers.len() == 1
                && !copies.iter().any(|m| games[*m].rated)
                && !evidence.account_rated.contains(entity)
            {
                let tier = **tiers.first().context("Missing tier")?;
                let seed = library_review::rating_seed(tier).context("Invalid grade")?;
                // Legacy wire scores prove folder provenance; Website v111 separately decodes the 1–10 seed.
                item["personalTier"] = json!(tier);
                item["score"] = json!(seed * 10 + if tier == "D" { 0 } else { 5 });
                rated += 1;
            }
            duplicates += copies
                .iter()
                .map(|m| games[*m].installations)
                .sum::<usize>()
                - 1;
            items.push(item);
        }
        review.sort_by_key(|row| row["title"].as_str().unwrap_or_default().to_lowercase());
        let count = items.len();
        let document = json!({"format":"omnilist.avn-local-import.v1","source":{"kind":"omnilist-desktop"},"items":items});
        let data = serde_json::to_vec_pretty(&document)?;
        let digest = format!("{:x}", Sha256::digest(&data));
        let tracked: usize =
            snapshot.query_row("SELECT count(*) FROM desktop_account_media", [], |r| {
                r.get(0)
            })?;
        let report = json!({"ready":count,"rated":rated,"review":review,"duplicates":duplicates,"installations":games.values().map(|g|g.installations).sum::<usize>(),"localGroups":games.len(),"accountTracked":tracked,"reusedExact":evidence.via_provider.iter().filter(|m| games.contains_key(*m)).count(),"digest":digest});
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
