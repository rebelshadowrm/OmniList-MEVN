use super::*;

// Explicit recompare uses the uncached shared catalog. Send declared titles
// and credits only, with per-request opaque keys. No folders, save metadata,
// launcher names, local IDs or provider lookups are needed for this pass.
impl Library {
    pub(in crate::desktop_scope) fn link_candidates(&self, media: &[String]) -> Result<Value> {
        let selected: BTreeSet<_> = media.iter().cloned().collect();
        ensure!(
            !selected.is_empty() && selected.len() <= 25 && selected.len() == media.len(),
            "Choose up to 25 local games."
        );
        let (origin, _) =
            catalog::review_scope(&self.home).context("Sign in to compare catalog pages.")?;
        let discoveries = self.f95_search_results()?;
        let mut seen = BTreeSet::new();
        let mut queries = Vec::new();
        let mut sources = BTreeMap::new();
        for entry in discoveries["rows"].as_array().unwrap() {
            let member = entry["media"].as_str().unwrap();
            if !selected.contains(member)
                || seen.contains(member)
                || !entry["savedThread"].is_null()
                || matches!(
                    entry["reason"].as_str(),
                    Some("confirmed_thread" | "bundled_thread" | "conflicting_recorded_links")
                )
                || entry["fileIdentity"]["conflictingTitles"]
                    .as_array()
                    .is_some_and(|titles| !titles.is_empty())
            {
                continue;
            }
            let Some(title) = entry["fileIdentity"]["title"].as_str().filter(|s| {
                s.len() <= 200 && file_identity::meaningful(s) && catalog_resolve::display_text(s)
            }) else {
                continue;
            };
            let developer = entry["fileIdentity"]["creator"]
                .as_str()
                .filter(|s| s.len() <= 160 && catalog_resolve::display_text(s));
            let key = format!("local-game-{}", queries.len());
            seen.insert(member);
            sources.insert(key.clone(), entry);
            queries.push(catalog_resolve::ResolveItem {
                key,
                provider: None,
                provider_id: None,
                title: Some(title.into()),
                developer: developer.map(str::to_owned),
            });
        }
        let mut result = Vec::new();
        if queries.is_empty() {
            return Ok(json!({"checked":0,"matches":result}));
        }
        let resolved = catalog_resolve::resolve(&self.home, &origin, &queries)?;
        let mut pages = BTreeMap::new();
        for item in resolved["items"].as_array().unwrap() {
            let local = sources[item["key"].as_str().unwrap()];
            for candidate in item["candidates"].as_array().into_iter().flatten() {
                let entity = candidate["omniListId"].as_str().unwrap();
                let title = local["fileIdentity"]["title"].as_str().unwrap();
                let same_credit = candidate["reasons"]
                    .as_array()
                    .is_some_and(|reasons| reasons.iter().any(|r| r == "developer"));
                if !candidate["title"]
                    .as_str()
                    .is_some_and(|name| link_evidence::title_matches(title, name))
                    || !link_evidence::compatible_credit(
                        local["fileIdentity"]["creator"].as_str(),
                        candidate["developer"].as_str(),
                    )
                {
                    continue;
                }
                if !pages.contains_key(entity) {
                    pages.insert(
                        entity,
                        catalog::game_detail(&catalog::origin(&origin)?, entity, true)?,
                    );
                }
                let page = &pages[entity];
                if page["workState"] != "identified" || !localgen::exportable_metadata(page) {
                    continue;
                }
                let mut threads = page["sources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|r| {
                        r["source"] == "F95"
                            && r["lastSuccessAt"].is_string()
                            && r["metadata"]["title"]
                                .as_str()
                                .is_some_and(|name| link_evidence::title_matches(title, name))
                    })
                    .filter_map(|r| {
                        r["externalId"]
                            .as_str()
                            .filter(|id| f95_discovery::public_thread(id))
                    });
                if let Some(thread) = threads.next().filter(|_| threads.next().is_none()) {
                    result.push(json!({"media":local["media"],"installation":local["installation"],
                        "evidence":local["evidence"],"entity":entity,"id":thread,"title":candidate["title"],
                        "creator":candidate["developer"],"reason":if same_credit {"catalog_title_creator"}else{"catalog_package_title"}}));
                }
            }
        }
        Ok(json!({"checked":queries.len(),"matches":result}))
    }
}
