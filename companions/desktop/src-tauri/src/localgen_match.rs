use super::*;
use catalog_resolve::{display_text, ResolveItem};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
};

type Reference = (String, String);

#[derive(Default)]
struct Hints {
    confirmed: BTreeSet<Reference>,
    preferred: BTreeSet<Reference>,
    alternatives: BTreeMap<Reference, String>,
    alias: Option<String>,
}

impl Hints {
    fn preferred(&self) -> Option<(&Reference, bool)> {
        match (
            self.confirmed.len(),
            self.preferred.len(),
            self.alternatives.len(),
        ) {
            (1, _, _) => self.confirmed.first().map(|r| (r, true)),
            (0, 1, _) => self.preferred.first().map(|r| (r, false)),
            (0, 0, 1) => self.alternatives.first_key_value().map(|(r, _)| (r, false)),
            _ => None,
        }
    }

    fn sources(&self) -> Vec<Value> {
        self.confirmed
            .iter()
            .chain(&self.preferred)
            .chain(self.alternatives.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(12)
            .map(|r| json!({"provider":r.0,"externalId":r.1,"title":self.alternatives.get(r)}))
            .collect()
    }
}

fn plain(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|v| v.len() <= 200 && display_text(v))
}

pub(super) fn reference(provider: &str, id: &str) -> Option<Reference> {
    let provider = provider.to_ascii_uppercase();
    let id = id.trim().to_ascii_lowercase();
    catalog::game_reference(&provider, &id)?;
    Some((provider, id))
}

fn source(value: &Value) -> Option<Reference> {
    if let Some(provider) = value["provider"].as_str() {
        let external = &value["externalId"];
        let parsed = match external.as_str() {
            Some(id) => reference(provider, id),
            None => external
                .as_u64()
                .and_then(|id| reference(provider, &id.to_string())),
        };
        if parsed.is_some() {
            return parsed;
        }
    }
    catalog_resolve::reference_url(value["url"].as_str()?).map(|(kind, id)| (kind.to_owned(), id))
}

fn legacy_sources(
    folder: &Path,
    paths: &BTreeMap<String, Option<String>>,
    hints: &mut BTreeMap<String, Hints>,
) -> Result<usize> {
    let folder = directory(folder)?;
    let mut files = 0;
    let mut bytes = 0;
    for file in fs::read_dir(folder)? {
        let file = file?;
        let name = file.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("omnilist-avn-import")
            || !name.ends_with(".json")
            || !file.file_type()?.is_file()
        {
            continue;
        }
        ordinary(&file.path())?;
        files += 1;
        ensure!(
            files <= 32,
            "Choose a folder with at most 32 LocalGen export files"
        );
        let mut raw = Vec::new();
        fs::File::open(file.path())?
            .take(10_000_001)
            .read_to_end(&mut raw)?;
        bytes += raw.len();
        ensure!(
            raw.len() <= 10_000_000 && bytes <= 64_000_000,
            "LocalGen evidence folder exceeds the file size limit"
        );
        let doc: Value =
            serde_json::from_slice(raw.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&raw))
                .context("A LocalGen evidence file is invalid JSON")?;
        let Some(items) = doc["items"]
            .as_array()
            .filter(|_| doc["format"] == "omnilist.avn-local-import.v1")
        else {
            continue;
        };
        ensure!(
            items.len() <= 3000,
            "A LocalGen evidence file has more than 3,000 rows"
        );
        for item in items {
            let Some(media) = item["path"]
                .as_str()
                .and_then(|p| paths.get(&reconcile::path_key(p)))
                .and_then(Option::as_ref)
            else {
                continue;
            };
            let lookup = &item["lookup"];
            if let Some(reference) = source(lookup) {
                hints
                    .entry(media.clone())
                    .or_default()
                    .preferred
                    .insert(reference);
            }
            for candidate in lookup["candidates"]
                .as_array()
                .into_iter()
                .flatten()
                .take(12)
            {
                if let Some(reference) = source(candidate) {
                    hints
                        .entry(media.clone())
                        .or_default()
                        .alternatives
                        .entry(reference)
                        .or_insert_with(|| {
                            plain(&candidate["title"]).unwrap_or_default().to_owned()
                        });
                }
            }
        }
    }
    Ok(files)
}

impl Library {
    fn match_hints(&self, legacy_dir: Option<&Path>) -> Result<(usize, BTreeMap<String, Hints>)> {
        let mut hints = BTreeMap::<String, Hints>::new();
        let mut q = self.db.prepare("SELECT media_id,provider,external_id,1 FROM provider_ref WHERE domain='GAME' AND media_id IS NOT NULL
            UNION ALL SELECT i.media_id,s.provider,s.external_id,0 FROM installation_source s JOIN installation i ON i.id=s.installation WHERE i.available=1
            UNION ALL SELECT media_id,provider,external_id,0 FROM source_candidate WHERE media_id IS NOT NULL")?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let provider: String = row.get(1)?;
            let id: String = row.get(2)?;
            let Some(r) = reference(&provider, &id) else {
                continue;
            };
            let target = hints.entry(row.get(0)?).or_default();
            if row.get::<_, bool>(3)? {
                target.confirmed.insert(r);
            } else {
                target.preferred.insert(r);
            }
        }
        let mut q = self.db.prepare("SELECT media,aliases FROM media_details")?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let aliases: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
            if let Some(alias) = aliases.as_array().into_iter().flatten().find_map(plain) {
                hints.entry(row.get(0)?).or_default().alias = Some(alias.to_owned());
            }
        }
        let Some(folder) = legacy_dir else {
            return Ok((0, hints));
        };
        let mut q = self.db.prepare("SELECT path,media_id FROM installation WHERE available=1
            AND id NOT IN (SELECT installation FROM embedded_copy) AND id NOT IN (SELECT installation FROM removed_installation)")?;
        let mut rows = q.query([])?;
        let mut paths = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let path = reconcile::path_key(&row.get::<_, String>(0)?);
            let media = Some(row.get::<_, String>(1)?);
            paths
                .entry(path)
                .and_modify(|previous| *previous = None)
                .or_insert(media);
        }
        Ok((legacy_sources(folder, &paths, &mut hints)?, hints))
    }

    pub(super) fn localgen_evidence(
        &self,
        server: &str,
        legacy_dir: Option<&Path>,
    ) -> Result<Value> {
        let (files, hints) = self.match_hints(legacy_dir)?;
        let preview = self.localgen_preview(server, false)?;
        let rows: Vec<_> = preview["review"].as_array().into_iter().flatten().filter_map(|row| {
            let media = row["media"].as_str()?;
            let h = hints.get(media)?;
            let sources = h.sources();
            (!sources.is_empty()).then(|| json!({"media":media,"sources":sources,"confirmed":h.preferred().is_some_and(|(_,t)| t)}))
        }).collect();
        Ok(json!({"files":files,"rows":rows}))
    }

    pub(super) fn localgen_match(
        &mut self,
        server: &str,
        media: &[String],
        legacy_dir: Option<&Path>,
        titles: bool,
        expected: &BTreeMap<String, String>,
    ) -> Result<Value> {
        ensure!(
            !media.is_empty()
                && media.len() <= 25
                && media.iter().collect::<BTreeSet<_>>().len() == media.len(),
            "Choose 1 to 25 different games"
        );
        let apply = !expected.is_empty();
        if apply {
            ensure!(
                expected.len() == media.len()
                    && media.iter().all(|m| expected
                        .get(m)
                        .is_some_and(|entity| catalog::entity_id(entity).is_ok())),
                "Preview verified matches before saving them"
            );
        }
        let (_, hints) = self.match_hints(legacy_dir)?;
        let preview = self.localgen_preview(server, false)?;
        let local: BTreeMap<_, _> = preview["review"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["canLink"] == true)
            .filter_map(|row| Some((row["media"].as_str()?, &row["title"])))
            .collect();
        let mut lookup = Vec::new();
        let mut slots = BTreeMap::new();
        let mut results = Vec::new();
        for (i, media) in media.iter().enumerate() {
            let empty = Hints::default();
            let hints = hints.get(media).unwrap_or(&empty);
            let Some(title) = local.get(media.as_str()) else {
                continue;
            };
            let key = format!("localgen-{}", i + 1);
            let hint = hints.preferred();
            let sources = hints.sources();
            let search = if let Some((r, trusted)) = hint.filter(|(_, trusted)| !apply || *trusted)
            {
                slots.insert(key.clone(), (media, Some(r.clone()), trusted));
                ResolveItem {
                    key,
                    provider: Some(r.0.clone()),
                    provider_id: Some(r.1.clone()),
                    title: None,
                    developer: None,
                }
            } else if titles && !apply && sources.is_empty() {
                let Some(title) = hints.alias.as_deref().or_else(|| plain(title)) else {
                    results.push(json!({"media":media,"state":"no_hint"}));
                    continue;
                };
                slots.insert(key.clone(), (media, None, false));
                ResolveItem {
                    key,
                    provider: None,
                    provider_id: None,
                    title: Some(title.to_owned()),
                    developer: None,
                }
            } else {
                results.push(json!({"media":media,"state":if sources.is_empty(){"no_hint"}else{"review_sources"},"sources":sources}));
                continue;
            };
            lookup.push(search);
        }
        if lookup.is_empty() {
            return Ok(json!({"rows":results,"saved":0}));
        }
        let response = catalog_resolve::cached_candidates(&self.home, server, &lookup)?;
        let mut saved = 0;
        for row in response["items"].as_array().into_iter().flatten() {
            let key = row["key"].as_str().context("Missing catalog key")?;
            let (media, reference, trusted) =
                slots.remove(key).context("Unexpected catalog key")?;
            let mut match_row = json!({"media":media,"state":row["state"],"candidates":row["candidates"],
                "sources":hints.get(media).map(Hints::sources).unwrap_or_default()});
            if let (Some(entity), Some(r)) = (row["omniListId"].as_str(), reference.as_ref()) {
                if trusted && expected.get(media).is_some_and(|prior| prior == entity) {
                    match self.localgen_link_checked(server, media, entity, Some((&r.0, &r.1))) {
                        Ok(_) => {
                            saved += 1;
                            match_row["state"] = json!("saved");
                        }
                        Err(e) => {
                            match_row["state"] = json!("not_saved");
                            match_row["reason"] = json!(e.to_string());
                        }
                    }
                } else {
                    let cached = hints
                        .get(media)
                        .and_then(|h| h.alternatives.get(r))
                        .filter(|s| !s.is_empty());
                    match_row["state"] = json!(if trusted && !apply {
                        "verified"
                    } else {
                        "candidates"
                    });
                    if apply {
                        match_row["reason"] = json!(
                            "The catalog identity changed. Review the new match before linking."
                        );
                    }
                    match_row["candidates"] = json!([{"omniListId":entity,
                        "title":cached.cloned().unwrap_or_else(|| format!("{} {}",r.0,r.1))}]);
                }
            } else if row["state"] == "exact" {
                match_row["state"] = json!("unmatched");
            }
            results.push(match_row);
        }
        Ok(json!({"rows":results,"saved":saved,"cached":response["cached"].as_u64().unwrap_or(0)}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_numeric_f95_ids_are_unconfirmed_exact_path_hints() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let library = Library::open_with_external(scratch.path(), None)?;
        library.db.execute_batch(
            "INSERT INTO root VALUES('local');
             INSERT INTO media VALUES('correct','Renamed Game'),('other','Old Title');
             INSERT INTO installation VALUES
                ('one','correct','local/game','local','Renamed Game',NULL,NULL,1),
                ('two','other','local/other','local','Old Title',NULL,NULL,1);",
        )?;
        let export = json!({"format":"omnilist.avn-local-import.v1", "items":[
            {"path":"local/game", "title":"Old Title", "lookup":{
                "provider":"f95", "externalId":4103,
                "candidates":[{"provider":"F95", "externalId":4104, "title":"Alternate"}]
            }},
            {"path":"elsewhere/other", "title":"Old Title", "lookup":{
                "provider":"F95", "externalId":4105
            }}
        ]});
        fs::write(
            scratch.path().join("omnilist-avn-import.fixture.json"),
            export.to_string(),
        )?;

        assert_eq!(
            library.localgen_evidence(RELEASE_ORIGIN, Some(scratch.path()))?,
            json!({
                "files":1, "rows":[{"media":"correct", "confirmed":false, "sources":[
                    {"provider":"F95", "externalId":"4103", "title":null},
                    {"provider":"F95", "externalId":"4104", "title":"Alternate"}
                ]}]
            })
        );
        assert_eq!(library.localgen_preview(RELEASE_ORIGIN, false)?["ready"], 0);
        Ok(())
    }

    #[test]
    fn legacy_numeric_ids_keep_provider_validation_and_url_fallback() {
        for invalid in [
            json!(0),
            json!(-4103),
            json!(4103.0),
            json!(10_000_000_000_000_000u64),
        ] {
            assert!(source(&json!({"provider":"F95", "externalId":invalid})).is_none());
        }
        assert!(source(&json!({"provider":"VNDB", "externalId":4103})).is_none());
        assert_eq!(
            source(&json!({"provider":"VNDB", "externalId":4103, "url":"https://vndb.org/v4103"})),
            Some(("VNDB".into(), "v4103".into()))
        );
    }

    #[test]
    fn saved_hints_are_path_scoped_and_do_not_become_confirmed_links() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let mut hints = BTreeMap::new();
        let paths = BTreeMap::from([
            (reconcile::path_key("local/game"), Some("game".into())),
            (reconcile::path_key("local/conflict"), None),
        ]);
        let preferred = json!({"provider":"vndb","externalId":"v101","candidates":[{"url":"https://vndb.org/v101","title":"Canonical"},{"url":"https://f95zone.to/threads/game.303/"},{"url":"https://vndb.org.example.com/v102"}]});
        let doc = json!({"format":"omnilist.avn-local-import.v1","items":[{"path":"local/game","lookup":preferred},{"path":"elsewhere/game","lookup":preferred},{"path":"local/conflict","lookup":preferred}]});
        fs::write(
            scratch.path().join("omnilist-avn-import.first.json"),
            doc.to_string(),
        )?;
        fs::write(
            scratch.path().join("omnilist-avn-import.latest.json"),
            doc.to_string(),
        )?;
        assert_eq!(legacy_sources(scratch.path(), &paths, &mut hints)?, 2);
        assert_eq!(hints.len(), 1);
        let game = &mut hints.get_mut("game").unwrap();
        assert_eq!(game.sources().len(), 2);
        assert_eq!(
            game.preferred().map(|(r, trusted)| (r.1.as_str(), trusted)),
            Some(("v101", false))
        );
        game.preferred.insert(("VNDB".into(), "v200".into()));
        assert!(game.preferred().is_none());
        game.confirmed.insert(("VNDB".into(), "v101".into()));
        assert_eq!(
            game.preferred().map(|(r, trusted)| (r.1.as_str(), trusted)),
            Some(("v101", true))
        );
        game.confirmed.insert(("F95".into(), "303".into()));
        assert!(game.preferred().is_none());
        Ok(())
    }
}
