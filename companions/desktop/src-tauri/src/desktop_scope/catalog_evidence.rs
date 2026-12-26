//! Presentation evidence. A local suggestion never becomes a catalog reference,
//! account enrollment, page verification or automatic publication through this code.
use super::*;
use regex::Regex;
use std::sync::OnceLock;

fn label(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 1024 && !v.chars().any(char::is_control))
}

fn labels<'a>(value: &'a Value) -> impl Iterator<Item = &'a str> {
    value.as_array().into_iter().flatten().filter_map(label)
}

// Read selected IDs for the list and saved candidates only for open details.
fn listings(
    home: &Path,
    ids: &BTreeSet<String>,
    reviewing: &BTreeSet<&str>,
) -> Result<BTreeMap<String, Value>> {
    let mut result = BTreeMap::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let Some(db) = link_review::package_match::open(home) else {
        return Ok(result);
    };
    let mut query = db.prepare(
        "SELECT thread,json_extract(metadata,'$.title'),json_extract(metadata,'$.creator'),
                json_extract(metadata,'$.version'),json_array_length(metadata,'$.tags'),
                CASE WHEN ?2 IS NOT NULL AND thread IN (SELECT value FROM json_each(?2)) THEN
                    json_object('engine',json_extract(metadata,'$.engine'),
                        'prefixes',json_extract(metadata,'$.prefixes'),'aliases',json_extract(metadata,'$.aliases'))
                END
         FROM listing WHERE thread IN (SELECT value FROM json_each(?1))
         AND json_valid(metadata) AND CAST(json_extract(metadata,'$.id') AS TEXT)=thread",
    )?;
    let selected = (!reviewing.is_empty())
        .then(|| serde_json::to_string(reviewing))
        .transpose()?;
    let mut rows = query.query(params![serde_json::to_string(ids)?, selected])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let mut item = json!({"title":row.get::<_,Option<String>>(1)?,"creator":row.get::<_,Option<String>>(2)?,
            "version":row.get::<_,Option<String>>(3)?,"tags":row.get::<_,Option<u32>>(4)?});
        if let Some(extra) = row.get::<_, Option<String>>(5)? {
            if let Value::Object(fields) = serde_json::from_str(&extra)? {
                item.as_object_mut().unwrap().extend(fields);
            }
        }
        if label(&item["title"]).is_some() && label(&item["creator"]).is_some() {
            // Old aliases can retain a different listing for the same thread.
            // Do not let row order choose the engine, version or alias clues.
            if reviewing.contains(id.as_str()) && result.get(&id).is_some_and(|old| old != &item) {
                item["reviewConflict"] = json!(true);
            }
            result.insert(id, item);
        }
    }
    Ok(result)
}

// This recognizes evidence for a display suggestion only. In particular,
// "DMD.CH2" remains a separate chapter with its own installation and progress.
fn alias_support(entry: &Value, title: &str) -> bool {
    let stem = label(&entry["launcher"])
        .and_then(|p| Path::new(p).file_stem()?.to_str())
        .unwrap_or("");
    let catalog = metadata::identity_key(title);
    let launcher = metadata::identity_key(stem);
    if catalog.len() >= 4 && launcher == catalog {
        return true;
    }
    static PART: OnceLock<Regex> = OnceLock::new();
    let suffix =
        PART.get_or_init(|| Regex::new(r"(?i)^(?:chapter|ch|episode|ep|part)[0-9]{1,3}$").unwrap());
    let initials: String = title
        .split_whitespace()
        .filter_map(|s| s.chars().next())
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    initials.len() >= 3
        && launcher
            .strip_prefix(&initials)
            .is_some_and(|s| suffix.is_match(s))
}

// Strip only complete, terminal build decorations for a display comparison.
// Never discard an edition, sequel, chapter or a different installed version.
fn packaged_label(value: &str, title: &str, version: Option<&str>) -> bool {
    static BUILD: OnceLock<Regex> = OnceLock::new();
    let pattern = BUILD.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)^(.+?)[ _-]+(?:(version|v)[ _.-]*)?",
            r"([0-9]+(?:[._-][0-9]+){1,4}[a-z]?)",
            r"(?:[ _-]+(?:alpha|beta))?(?:[ _-]+(pc|windows|win32|win64|linux|mac))?$"
        ))
        .unwrap()
    });
    let Some(parts) = pattern.captures(value) else {
        return false;
    };
    if metadata::identity_key(&parts[1]) != metadata::identity_key(title) {
        return false;
    }
    if let Some(installed) = version {
        let installed = installed.trim_start_matches(['v', 'V']);
        return installed.eq_ignore_ascii_case(&parts[3]);
    }
    // Plain numbers on their own can be part of the game's actual title.
    parts.get(2).is_some() || parts.get(4).is_some()
}

// A clean label does not confer alias support for automatic family grouping.
// The underlying installation, version, raw aliases and match stay untouched.
fn presentation_label(entry: &Value, title: &str, creator: &str, saved: &str) -> bool {
    let Some(local) = label(&entry["detectedTitle"]) else {
        return false;
    };
    if creator.is_empty()
        || title.chars().filter(|c| c.is_alphanumeric()).count() < 4
        || label(&entry["packageCreator"]).is_some_and(|s| !s.eq_ignore_ascii_case(creator))
    {
        return false;
    }
    let declared = entry["packageTitleDeclared"] == true;
    if declared && local.eq_ignore_ascii_case(saved) {
        if let Some((base, credit)) = local.rsplit_once(" by ") {
            return base.eq_ignore_ascii_case(title) && credit.eq_ignore_ascii_case(creator);
        }
    }
    let folder = label(&entry["path"])
        .and_then(|s| s.rsplit(['\\', '/']).find(|part| !part.is_empty()))
        .unwrap_or_default();
    let version = label(&entry["version"]);
    if packaged_label(saved, title, version) {
        return (declared && version.is_some() && local.eq_ignore_ascii_case(saved))
            || (folder.eq_ignore_ascii_case(saved)
                && (local.eq_ignore_ascii_case(saved) || local.eq_ignore_ascii_case(title)));
    }
    // Generic platform launchers and initials alone prove nothing. Require
    // the full canonical title in a versioned package folder as well.
    let initials: String = title
        .split_whitespace()
        .filter_map(|w| w.chars().next())
        .filter(char::is_ascii_alphanumeric)
        .collect();
    let platform = matches!(
        saved.to_ascii_lowercase().as_str(),
        "windows" | "linux" | "mac"
    );
    (platform || (initials.len() >= 2 && saved.eq_ignore_ascii_case(&initials)))
        && local.eq_ignore_ascii_case(saved)
        && packaged_label(folder, title, version)
}

fn associated_source(row: &Value, item: &Value, thread: &str) -> bool {
    row["accountTracked"] == true
        && labels(&row["accountProviders"]).any(|p| p == "F95")
        && labels(&row["accountThreads"]).eq([thread])
        && item["verified"] == true
        && item["conflict"] == false
        && label(&item["trackingId"]).is_some()
        && item["trackingId"] == row["accountTracking"]
        && label(&item["mediaId"]).is_some()
        && item["mediaId"] == row["accountEntity"]
}

fn has_publication(item: &Value) -> bool {
    label(&item["version"]).is_some_and(|v| v.len() <= 128) && item["dated"] == 1
}

impl Library {
    pub(super) fn choose_display_title(&self, media: &str, title: Option<&str>) -> Result<Value> {
        let tx = crate::database::writer(&self.db, "local_title")?;
        if let Some(title) = title {
            let title = title.trim();
            ensure!(
                (1..=240).contains(&title.chars().count()) && !title.chars().any(char::is_control),
                "Choose a display title of up to 240 characters."
            );
            self.db.execute("INSERT INTO desktop_title VALUES(?,?) ON CONFLICT(media) DO UPDATE SET title=excluded.title",[media,title])?;
        } else {
            // Older builds rewrote media.title and retained a preference row.
            // An explicit reset must suppress that inference without rewriting
            // the old title, launcher preference or installation aliases.
            self.db.execute(
                "INSERT INTO desktop_title VALUES(?, '') ON CONFLICT(media) DO UPDATE SET title=''",
                [media],
            )?;
        }
        tx.commit()?;
        Ok(json!(true))
    }
    pub(super) fn choose_family(&self, thread: &str, grouped: Option<bool>) -> Result<Value> {
        ensure!(f95_discovery::public_thread(thread), "Invalid thread");
        let tx = crate::database::writer(&self.db, "local_family")?;
        if let Some(grouped) = grouped {
            self.db.execute(
                "INSERT OR REPLACE INTO desktop_family_view VALUES(?,?)",
                params![thread, grouped],
            )?;
        } else {
            self.db
                .execute("DELETE FROM desktop_family_view WHERE thread=?", [thread])?;
        }
        tx.commit()?;
        Ok(json!(true))
    }
    fn website_versions(&self, origin: &str, owner: &str) -> Result<BTreeMap<String, Value>> {
        let mut rows = BTreeMap::new();
        // A saved title or a browser capture without a successful check is not
        // release evidence. Apply the same seven-day maximum age as the Website.
        let mut stmt=self.db.prepare(
            "SELECT external_id,
               json_object('trackingId',json_extract(value,'$.trackingId'),'mediaId',json_extract(value,'$.mediaId'),
                'checkedAt',json_extract(value,'$.checkedAt'),'version',json_extract(value,'$.latestVersion'),
                'dated',unixepoch(json_extract(value,'$.checkedAt')) IS NOT NULL,
                'title',json_extract(value,'$.details.title'),'creator',json_extract(value,'$.details.developer'),
                'description',length(trim(coalesce(json_extract(value,'$.details.description'),'')))>0,
                'tags',json_array_length(value,'$.details.tags'),
                'verified',json(value)->'$.verified','conflict',json(value)->'$.conflict',
                'fresh',coalesce(json_extract(value,'$.freshness')='fresh'
                 AND unixepoch('now')-unixepoch(json_extract(value,'$.checkedAt')) BETWEEN 0 AND 604799,0))
             FROM companion_interest WHERE origin=? AND account=? AND provider='F95'
              AND json_extract(value,'$.verified')=1 AND json_extract(value,'$.conflict')=0")?;
        let mut read = stmt.query([origin, owner])?;
        while let Some(r) = read.next()? {
            let value: Value = serde_json::from_str(&r.get::<_, String>(1)?)?;
            rows.insert(r.get::<_, String>(0)?, value);
        }
        Ok(rows)
    }
    pub(crate) fn synced_release_for_reminder(&self, media: &str) -> Result<Option<String>> {
        if !self.scoped {
            return Ok(None);
        }
        let Some((origin, owner)) = review_identity(&self.home) else {
            return Ok(None);
        };
        let versions = self.website_versions(&origin, &owner)?;
        let mut stmt=self.db.prepare(
            "SELECT c.resource,c.value FROM desktop_account_media d JOIN companion_change c
             ON json_extract(c.value,'$.media.id')=d.entity WHERE c.origin=? AND c.account=? AND c.kind='tracking'
             AND c.value!='null' AND d.media=? ORDER BY c.revision DESC LIMIT 1")?;
        let mut read = stmt.query(params![origin, owner, media])?;
        let Some(r) = read.next()? else {
            return Ok(None);
        };
        let account: Value = serde_json::from_str(&r.get::<_, String>(1)?)?;
        let ids = companion::verified_game_refs(&account)
            .filter_map(|(p, t)| (p == "F95").then_some(t))
            .collect::<BTreeSet<_>>();
        let Some(thread) = ids.first().filter(|_| ids.len() == 1) else {
            return Ok(None);
        };
        let Some(item) = versions.get(thread) else {
            return Ok(None);
        };
        let row = json!({"accountTracked":true,"accountThreads":ids,"accountProviders":account["verifiedProviders"],
            "accountEntity":account["media"]["id"],"accountTracking":r.get::<_,String>(0)?});
        Ok(
            (associated_source(&row, item, thread) && has_publication(item) && item["fresh"] == 1)
                .then(|| item["version"].as_str().unwrap().to_owned()),
        )
    }

    fn add_interest_clues(
        &self,
        catalog: &mut BTreeMap<String, Value>,
        reviewing: &BTreeSet<&str>,
        origin: &str,
        owner: &str,
    ) -> Result<()> {
        // Only a details view carries candidate IDs. A saved interest is a
        // review clue, never a grant, identity or account enrollment.
        if !reviewing.is_empty() {
            let mut query = self.db.prepare(
                "SELECT external_id,
                    json_extract(value,'$.state')='watchlist' AND json_extract(value,'$.verified')=0,
                    json_extract(value,'$.verified')=1 AND json_extract(value,'$.trackingId') IS NOT NULL
                 FROM companion_interest WHERE origin=? AND account=? AND provider='F95'
                 AND external_id IN (SELECT value FROM json_each(?))
                 AND json_valid(value) AND json_extract(value,'$.conflict')=0")?;
            let mut clues =
                query.query(params![origin, owner, serde_json::to_string(&reviewing)?])?;
            while let Some(row) = clues.next()? {
                if let Some(listing) = catalog.get_mut(&row.get::<_, String>(0)?) {
                    listing["watched"] = json!(row.get::<_, Option<bool>>(1)? == Some(true));
                    listing["tracked"] = json!(row.get::<_, Option<bool>>(2)? == Some(true));
                }
            }
        }
        Ok(())
    }

    // Reuse the detail view's ranking for the scoped confirmation dialog.
    // The original search receipt and automatic decisions are never modified.
    pub(crate) fn rank_discovery(&self, rows: &mut [Value]) -> Result<()> {
        let reviewing = rows
            .iter()
            .flat_map(|v| v["rankedCandidates"].as_array().into_iter().flatten())
            .filter_map(|v| label(&v["id"]))
            .filter(|id| f95_discovery::public_thread(id))
            .collect::<BTreeSet<_>>();
        if reviewing.is_empty() {
            return Ok(());
        }
        let ids = reviewing
            .iter()
            .map(|id| id.to_string())
            .collect::<BTreeSet<_>>();
        let mut catalog = listings(&self.home, &ids, &reviewing).unwrap_or_default();
        if let Some((origin, owner)) = catalog::review_scope(&self.home) {
            self.add_interest_clues(&mut catalog, &reviewing, &origin, &owner)?;
        }
        let mut ns = self.db.prepare(
            "SELECT i.title, json_extract(o.details,'$.namespace') FROM observation o
             JOIN installation i ON i.id=o.installation WHERE o.installation=?",
        )?;
        for row in rows {
            if !row["rankedCandidates"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
            {
                continue;
            }
            let (detected, namespace) = ns
                .query_row([row["installation"].as_str()], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                    ))
                })
                .optional()?
                .unwrap_or_default();
            let mut entry = json!({
                "id":row["installation"],"f95Limited":row["queries"].as_array().is_some_and(|q|q.iter().any(|v|v["limited"]==true)),
                "detectedTitle":detected.as_deref().or_else(||label(&row["title"])),
                "version":row["version"], "engine":row["engine"],
                "details":{"namespace":namespace,"fileIdentity":row["fileIdentity"],"engine":row["engine"]},
                "f95Reason":row["reason"],"f95Candidates":row["rankedCandidates"]
            });
            review_candidates(&mut entry, &catalog);
            self.show_review_credit(&mut entry);
            row["rankedCandidates"] = entry["f95Candidates"].take();
        }
        Ok(())
    }

    pub(super) fn catalog_evidence(
        &self,
        view: &mut Value,
        origin: &str,
        owner: &str,
    ) -> Result<()> {
        let mut overrides = BTreeMap::new();
        let mut settings = BTreeMap::new();
        for row in self
            .db
            .prepare("SELECT media,title FROM desktop_title")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        {
            let (k, v) = row?;
            overrides.insert(k, v);
        }
        for row in self
            .db
            .prepare("SELECT thread,grouped FROM desktop_family_view")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?
        {
            let (k, v) = row?;
            settings.insert(k, v);
        }
        let previous_preferences:BTreeSet<String>=self.strings("SELECT DISTINCT i.media_id FROM installation i
            JOIN preference p ON p.installation=i.id JOIN media m ON m.id=i.media_id WHERE i.title!=m.title",[])?.into_iter().collect();
        let separated: BTreeSet<String> = self
            .strings(
                "SELECT DISTINCT i.media_id FROM installation i
            JOIN decision d ON d.installation=i.id",
                [],
            )?
            .into_iter()
            .collect();
        let versions = self.website_versions(origin, owner)?;
        let reviewing = view["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|v| v["f95Candidates"].as_array().into_iter().flatten())
            .filter_map(|candidate| label(&candidate["id"]))
            .filter(|id| f95_discovery::public_thread(id))
            .collect::<BTreeSet<_>>();
        let ids = view["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| label(&v["f95Work"]["id"]))
            .chain(reviewing.iter().copied())
            .chain(
                view["media"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|v| labels(&v["accountThreads"])),
            )
            .filter(|k| f95_discovery::public_thread(k))
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        // A busy, absent or old catalogue must not remove the stored decision.
        let mut catalog = listings(&self.home, &ids, &reviewing).unwrap_or_default();
        self.add_interest_clues(&mut catalog, &reviewing, origin, owner)?;
        for entry in view["entries"].as_array_mut().into_iter().flatten() {
            review_candidates(entry, &catalog);
        }
        let mut media = view["media"].take();
        let mut copies = BTreeMap::<&str, Vec<&Value>>::new();
        for copy in view["entries"].as_array().into_iter().flatten() {
            if copy["available"] == true && copy["embeddedIn"].is_null() {
                if let Some(id) = label(&copy["media"]) {
                    copies.entry(id).or_default().push(copy);
                }
            }
        }
        for game in media.as_array_mut().into_iter().flatten() {
            let id = game["id"].as_str().unwrap_or_default().to_owned();
            let entries = copies
                .get(id.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let custom = match overrides.get(&id) {
                Some(title) => (!title.is_empty()).then_some(title.clone()),
                None if previous_preferences.contains(&id) => label(&game["storedTitle"])
                    .or_else(|| label(&game["title"]))
                    .map(str::to_owned),
                None => None,
            };
            project(
                game,
                entries,
                &catalog,
                &versions,
                custom.as_deref(),
                &settings,
                separated.contains(&id),
            );
        }
        view["media"] = media;
        Ok(())
    }
}

fn project(
    game: &mut Value,
    copies: &[&Value],
    catalog: &BTreeMap<String, Value>,
    versions: &BTreeMap<String, Value>,
    custom: Option<&str>,
    settings: &BTreeMap<String, bool>,
    separated: bool,
) {
    let mut established = BTreeSet::<String>::new();
    let mut local = BTreeSet::<String>::new();
    let mut suggestions = BTreeSet::<String>::new();
    let mut chosen = None;
    for id in labels(&game["accountThreads"]) {
        established.insert(id.to_owned());
    }
    for provider in game["providers"].as_array().into_iter().flatten() {
        if provider["provider"]
            .as_str()
            .is_some_and(|p| p.eq_ignore_ascii_case("F95"))
        {
            if let Some(id) = label(&provider["id"]).filter(|v| f95_discovery::public_thread(v)) {
                local.insert(id.to_owned());
            }
        }
    }
    for copy in copies {
        let Some(id) = label(&copy["f95Work"]["id"]).filter(|v| f95_discovery::public_thread(v))
        else {
            continue;
        };
        match label(&copy["f95Reason"]) {
            Some("confirmed_thread" | "bundled_thread" | "recorded_link") => {
                local.insert(id.to_owned());
                chosen = Some(&copy["f95Work"]);
            }
            Some("file_title_match" | "filename_match") => {
                suggestions.insert(id.to_owned());
                chosen.get_or_insert(&copy["f95Work"]);
            }
            _ => {}
        }
    }
    established.extend(local.iter().cloned());
    let mut all = established.clone();
    all.extend(suggestions.iter().cloned());
    let conflict = all.len() > 1;
    let source = if conflict {
        "conflict"
    } else if !local.is_empty() {
        "confirmed"
    } else if !established.is_empty() {
        "page"
    } else if !suggestions.is_empty() {
        "suggestion"
    } else {
        "none"
    };
    let thread = all
        .first()
        .filter(|_| !conflict)
        .map(String::as_str)
        .unwrap_or_default();
    let listing = catalog.get(thread);
    let verified = versions
        .get(thread)
        .filter(|v| associated_source(game, v, thread));
    let info = if conflict { None } else { listing.or(chosen) };
    let name = info
        .and_then(|v| label(&v["title"]))
        .or_else(|| verified.and_then(|v| label(&v["title"])));
    let credit = info
        .and_then(|v| label(&v["creator"]))
        .or_else(|| verified.and_then(|v| label(&v["creator"])));
    let version = listing.and_then(|v| label(&v["version"]));
    let mut proof =
        json!({"state":source,"confirmed":!established.is_empty(),"local":!local.is_empty()});
    // Do not infer enrichment from an ID, verified-provider flag, page title,
    // local image or a bare version number.
    let mut metadata_from = Vec::new();
    if game["catalog"]["hasDescription"] == true
        || game["catalog"]["metadata"]["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|s| {
                let m = &s["metadata"];
                m["tags"].as_array().is_some_and(|a| !a.is_empty())
                    || label(&m["status"]).is_some()
                    || label(&m["releaseDate"]).is_some()
                    || m["rating"]["average"].is_number()
            })
    {
        metadata_from.push("OmniList catalog");
    }
    if info.is_some_and(|v| label(&v["title"]).is_some() && label(&v["creator"]).is_some()) {
        metadata_from.push(if listing.is_some() {
            "F95 listing"
        } else {
            "Saved F95 result"
        });
    }
    if verified.is_some_and(|v| {
        label(&v["creator"]).is_some()
            || v["description"] == 1
            || v["tags"].as_u64().unwrap_or(0) > 0
    }) {
        metadata_from.push("F95 via OmniList");
    }
    proof["metadataFrom"] = json!(metadata_from);
    if !thread.is_empty() {
        proof["id"] = json!(thread);
        if let Some(name) = name {
            proof["title"] = json!(name);
        }
        if let Some(credit) = credit {
            proof["creator"] = json!(credit);
        }
        if let Some(version) = version {
            proof["listedVersion"] = json!(version);
        }
        if let Some(item) = verified.filter(|v| has_publication(v)) {
            let stale = item["fresh"] != 1;
            proof["release"] =
                json!({"checkedAt":item["checkedAt"],"version":item["version"],"stale":stale});
            if let Some(published) = game["published"].as_array_mut() {
                if !published.iter().any(|s| {
                    s["source"] == "F95" && s["version"] == item["version"] && s["stale"] == false
                }) {
                    published.push(
                        json!({"source":"F95","version":item["version"],"stale":stale,
                        "via":"OmniList","checkedAt":item["checkedAt"]}),
                    );
                }
            }
        }
        if let Some(setting) = settings.get(thread) {
            proof["grouped"] = json!(setting);
        }
    }
    let saved = label(&game["title"]).unwrap_or_default();
    let corroborated = name.filter(|title| {
        source == "suggestion"
            && listing.is_some()
            && !copies.is_empty()
            && copies.iter().all(|copy| {
                copy["f95Work"]["id"] == thread
                    && label(&copy["f95Work"]["title"])
                        .is_some_and(|s| metadata::identity_key(s) == metadata::identity_key(title))
                    && label(&copy["f95Work"]["creator"]) == credit
            })
    });
    let supported =
        corroborated.is_some_and(|title| copies.iter().all(|copy| alias_support(copy, title)));
    let cleaned = !supported
        && corroborated.is_some_and(|title| {
            copies
                .iter()
                .all(|copy| presentation_label(copy, title, credit.unwrap_or_default(), saved))
        });
    if supported {
        proof["aliasSupported"] = json!(true);
    }
    if separated {
        proof["separated"] = json!(true);
    }
    let verified_page = game["accountTracked"] == true && game["accountNeedsDetails"] != true;
    let local_title = label(&game["catalog"]["metadata"]["title"]["userPreferred"]);
    let (display, from) = if let Some(value) = custom {
        (value, "user")
    } else if let Some(value) = local_title {
        (value, "catalog")
    } else if verified_page && !saved.is_empty() {
        (saved, "page")
    } else if let Some(title) = name.filter(|_| !established.is_empty() && !conflict) {
        (title, "f95")
    } else if let Some(title) = name.filter(|_| supported || cleaned) {
        (title, "suggestion")
    } else if game["accountTracked"] == true {
        (saved, "pending")
    } else {
        (saved, "local")
    };
    let display = display.to_owned();
    proof["titleSource"] = json!(from);
    if display != saved {
        game["displayTitle"] = json!(display);
    }
    game["identity"] = proof;
}

// Numeric codes are the ones checked by link_review::package_match. The
// catalog also contains non-engine prefixes. Never infer from a tag or guess
// which engine an ambiguous or unsupported combination represents.
fn review_engine(listing: &Value) -> Option<&'static str> {
    let explicit = match label(&listing["engine"])
        .map(metadata::identity_key)
        .as_deref()
    {
        Some("renpy") => Some("Ren'Py"),
        Some("unity") => Some("Unity"),
        Some("godot") => Some("Godot"),
        Some(_) => return None,
        None => None,
    };
    let mut codes =
        labels(&listing["prefixes"]).filter(|id| matches!(*id, "7" | "3" | "116" | "2"));
    let engine = match codes.next() {
        Some("7") => "Ren'Py",
        Some("3") => "Unity",
        Some("116") => "Godot",
        Some(_) => return None,
        None => return explicit,
    };
    (codes.next().is_none() && explicit.is_none_or(|text| text == engine)).then_some(engine)
}

fn review_credit(value: &Value) -> Option<String> {
    let text = label(value)?;
    let key = metadata::identity_key(text);
    (key.chars().count() >= 3
        && file_identity::meaningful(text)
        && !text.contains([',', ';', '&', '+'])
        && !matches!(
            key.as_str(),
            "unknown"
                | "anonymous"
                | "none"
                | "uncredited"
                | "default"
                | "developer"
                | "studio"
                | "unknownstudio"
        ))
    .then_some(key)
}

type Part = (&'static str, u16);

// Recognize only labeled, individual part numbers. A bare sequel number,
// a chapter range, a decimal or a subtitle must not become an equivalent part.
fn numbered_parts(text: &str) -> Vec<(usize, usize, Part)> {
    static PART: OnceLock<Regex> = OnceLock::new();
    let pattern = PART.get_or_init(|| {
        Regex::new(
            r"(?ix)(?:^|[\s_.:\[(\-])(chapter|ch|episode|ep|part|season|week|book|volume|vol|s)[\s._-]*
        ([0-9]{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)",
        )
        .unwrap()
    });
    pattern
        .captures_iter(text)
        .filter_map(|caps| {
            let hit = caps.get(0)?;
            let tail = &text[hit.end()..];
            if tail.starts_with(char::is_alphanumeric)
                || tail
                    .trim_start()
                    .strip_prefix(['-', '.', '–', '—', '/', '_'])
                    .is_some_and(|s| s.trim_start().starts_with(|c: char| c.is_ascii_digit()))
            {
                return None;
            }
            let number = match caps[2].to_ascii_lowercase().as_str() {
                "one" => 1,
                "two" => 2,
                "three" => 3,
                "four" => 4,
                "five" => 5,
                "six" => 6,
                "seven" => 7,
                "eight" => 8,
                "nine" => 9,
                "ten" => 10,
                "eleven" => 11,
                "twelve" => 12,
                n => n.parse().ok()?,
            };
            let kind = match caps[1].to_ascii_lowercase().as_str() {
                "ch" | "chapter" => "chapter",
                "ep" | "episode" => "episode",
                "part" => "part",
                "season" => "season",
                "week" => "week",
                "s" if caps[2].starts_with(|c: char| c.is_ascii_digit()) => "season",
                "book" => "book",
                "vol" | "volume" => "volume",
                _ => return None,
            };
            Some((hit.start(), hit.end(), (kind, number)))
        })
        .collect()
}

fn version_parts(text: &str) -> Vec<Part> {
    numbered_parts(text)
        .into_iter()
        .map(|(_, _, part)| part)
        .collect()
}

struct ReviewName {
    base: String,
    parts: Vec<Part>,
    edition: String,
}

fn review_name(text: &str) -> ReviewName {
    static EDITION: OnceLock<Regex> = OnceLock::new();
    let edition = EDITION.get_or_init(||Regex::new(
        r"(?i)[\s_:.-]+(remake|remaster(?:ed)?|redux|epilogue|prologue|deluxe(?: edition)?|expanded|director['’]?s cut|(?:special|definitive|extended|ultimate) edition)$"
    ).unwrap()).find(text);
    let mut head = &text[..edition.map_or(text.len(), |m| m.start())];
    let mut parts = Vec::new();
    for (start, end, part) in numbered_parts(head).into_iter().rev() {
        if !head[end..].trim_matches([' ', ')', ']']).is_empty() {
            break;
        }
        parts.push(part);
        head = &head[..start];
    }
    parts.reverse();
    ReviewName {
        base: metadata::identity_key(head),
        parts,
        edition: edition
            .map(|m| metadata::identity_key(m.as_str()))
            .unwrap_or_default(),
    }
}

// Comparison only. Never strip a bare sequel number or a named edition.
pub(crate) fn review_keys(title: &str, file: &Value, path: &str) -> BTreeSet<String> {
    static PACKAGE: OnceLock<Regex> = OnceLock::new();
    let package = PACKAGE.get_or_init(|| Regex::new(
        r"(?i)(?:[\s_-]+(?:(?:v|vers\.?|version)\s*\d+(?:\.\d+){0,4}|\d+(?:\.\d+){1,4})[a-z]{0,2})?(?:[\s_-]+(?:pc|win(?:dows)?(?:32|64)?|linux|mac|market))?(?:[\s_-]+(?:public|final|compressed))?$"
    ).unwrap());
    let mut keys = BTreeSet::new();
    for name in [Some(title), file["title"].as_str(),
        Path::new(path).file_name().and_then(|name| name.to_str())].into_iter().flatten() {
        let name = package.replace(name.trim(), "");
        let name = name.trim_end_matches([' ', '-', '_']);
        let key = metadata::identity_key(name);
        if key.chars().count() < 4 || !file_identity::meaningful(name) { continue; }
        keys.insert(key);
        let parsed = review_name(name);
        if !parsed.parts.is_empty() && parsed.edition.is_empty() && parsed.base.len() >= 5 {
            keys.insert(parsed.base);
        }
    }
    keys
}

fn part_clue(left: &[Part], right: &[Part]) -> Option<(&'static str, bool)> {
    if left.is_empty() || right.is_empty() {
        return None;
    }
    if left == right {
        return Some((
            match left {
                [("chapter", _)] => "Same chapter number",
                [("episode", _)] => "Same episode number",
                [("season", _)] => "Same season number",
                _ => "Same numbered parts",
            },
            true,
        ));
    }
    Some((
        match (left, right) {
            ([("chapter", _)], [("chapter", _)]) => "Different chapter number",
            ([("episode", _)], [("episode", _)]) => "Different episode number",
            ([("season", _)], [("season", _)]) => "Different season number",
            _ => "Different part labels or numbers",
        },
        false,
    ))
}

// Use a shared stem only to warn about a difference. "Game 2" and "Game"
// are never equal, even if they have an identical save namespace and credit.
fn sequel_conflict(title: &str, candidate: &str) -> Option<&'static str> {
    let stem = title.trim_end_matches(|c: char| c.is_ascii_digit());
    if stem.is_empty()
        || stem != candidate.trim_end_matches(|c: char| c.is_ascii_digit())
        || title == candidate
    {
        return None;
    }
    Some(if title == stem {
        "Listing adds a sequel number"
    } else if candidate == stem {
        "Listing omits a sequel number"
    } else {
        "Different sequel number"
    })
}

// Rank saved results for human review only. This function does not change
// a decision, supply a work ID or participate in automatic matching.
fn review_candidates(entry: &mut Value, catalog: &BTreeMap<String, Value>) {
    if !entry["f95Candidates"].is_array() {
        return;
    }
    let raw = label(&entry["detectedTitle"]).unwrap_or_default();
    let title = metadata::identity_key(raw);
    // A bare number can be a sequel. Ignore a build suffix only if it has
    // a version prefix, a platform marker or the recorded version backs it.
    static BUILD: OnceLock<Regex> = OnceLock::new();
    let version = label(&entry["version"]).unwrap_or_default().to_owned();
    let suffix=BUILD.get_or_init(|| Regex::new(
        r"(?i)[ _-]+(v?\d+(?:[._-]\d+){1,4})((?:[ _-]+(?:alpha|beta|demo|rc\d*|pc|win(?:dows)?(?:32|64)?|mac|linux))*)$"
    ).unwrap()).captures(raw);
    let plain = suffix
        .as_ref()
        .filter(|s| {
            s[1].starts_with(['v', 'V'])
                || !s[2].is_empty()
                || s[1].eq_ignore_ascii_case(version.trim_start_matches(['v', 'V']))
        })
        .map_or(raw, |s| &raw[..s.get(0).unwrap().start()]);
    let local = review_name(plain);
    let plain = metadata::identity_key(plain);
    let details = &entry["details"];
    let namespace = label(&details["namespace"]).unwrap_or_default();
    let namespace = metadata::identity_key(
        namespace
            .rsplit_once('-')
            .filter(|(_, suffix)| suffix.len() >= 4 && suffix.bytes().all(|c| c.is_ascii_digit()))
            .map_or(namespace, |(prefix, _)| prefix),
    );
    let file = &details["fileIdentity"];
    let disputed = file["conflictingTitles"]
        .as_array()
        .is_some_and(|items| !items.is_empty());
    let creator = (!disputed)
        .then(|| review_credit(&file["creator"]))
        .flatten();
    let hints = labels(&file["hints"])
        .chain(label(&file["title"]))
        .filter(|v| file_identity::meaningful(v))
        .map(metadata::identity_key)
        .collect::<BTreeSet<_>>();
    let engine = label(&details["engine"])
        .or_else(|| label(&entry["engine"]))
        .filter(|v| matches!(*v, "Ren'Py" | "Unity" | "Godot" | "Unreal" | "RPG Maker"))
        .map(str::to_owned);
    let installed = version_parts(&version);
    let spelling = entry["f95Reason"] == "similar_titles";
    let week = numbered_week(raw);
    let candidates = entry["f95Candidates"].as_array_mut().unwrap();
    let mut ranked = Vec::with_capacity(candidates.len());
    for mut candidate in candidates.drain(..) {
        let name_text = label(&candidate["title"]).unwrap_or_default();
        let name = metadata::identity_key(name_text);
        if name.is_empty() {
            ranked.push(((0, false), candidate));
            continue;
        }
        let remote = review_name(name_text);
        let comparable = !local.base.is_empty() && local.base == remote.base;
        let listing = label(&candidate["id"])
            .and_then(|id| catalog.get(id))
            .filter(|l| {
                l["reviewConflict"] != true
                    && l["title"] == candidate["title"]
                    && l["creator"] == candidate["creator"]
            });
        let mut clues: Vec<&str> = vec![];
        if candidate["byId"] == true {
            clues.push("Found by public F95 number. Check the edition");
        }
        let mut rank = 0;
        let mut different = false;
        let mut incomplete = false;
        let mut conflict = false;
        if title == name {
            rank = 6;
            clues.push(if name.chars().count() <= 3 {
                "Exact short title"
            } else {
                "Exact title"
            });
        } else if plain == name && name.len() >= 4 {
            clues.push("Title after removing build and platform");
            rank = 5;
        } else if let Some(clue) = sequel_conflict(&title, &name)
            .filter(|_| local.parts.is_empty() && remote.parts.is_empty())
        {
            clues.push(clue);
            rank = 1;
            different = true;
        } else if !comparable && title.len() >= 5 && name.starts_with(&title) {
            clues.push("Different title or edition");
            rank = 1;
            different = true;
        }
        if comparable {
            if local.edition != remote.edition {
                clues.push("Different edition or standalone part");
                different = true;
                rank = 1;
            } else if let Some((text, same)) = part_clue(&local.parts, &remote.parts) {
                clues.push(text);
                different = !same;
                rank = if same { 7 } else { 1 };
            } else if !remote.parts.is_empty() && !installed.is_empty() && local.parts.is_empty() {
                let (text, same) = part_clue(&installed, &remote.parts).unwrap();
                clues.push(text);
                different = !same;
                rank = if same { 4 } else { 1 };
            } else if !local.parts.is_empty() || !remote.parts.is_empty() {
                incomplete = true;
                clues.push(if remote.parts.is_empty() {
                    "Listing title omits the numbered part"
                } else {
                    "Listing specifies a numbered part. Check this copy"
                });
                rank = 2;
            }
        } else if rank == 0
            && !disputed
            && plain.len() >= 5
            && local.parts.is_empty()
            && remote.parts.is_empty()
            && local.edition.is_empty()
            && remote.edition.is_empty()
            && !plain.chars().any(char::is_numeric)
            && !name.chars().any(char::is_numeric)
            && listing
                .is_some_and(|l| labels(&l["aliases"]).any(|s| metadata::identity_key(s) == plain))
        {
            clues.push("Saved F95 alias matches the package title");
            rank = 4;
        }
        if !disputed && name.len() >= 5 && name != title && hints.contains(&name) {
            clues.push("Matches a package name");
            if !different && !incomplete {
                rank = rank.max(4);
            }
        }
        if namespace == name && name.len() >= 5 {
            clues.push("Matches the save namespace");
            rank += 5;
        }
        if let (Some(local), Some(remote)) = (&creator, review_credit(&candidate["creator"])) {
            if *local == remote {
                clues.push("Developer matches the package");
                rank += 3;
            } else {
                clues.push("Developer differs from the package");
                conflict = true;
            }
        }
        let engine_note;
        if let Some(listing) = listing {
            if let (Some(package), Some(provider)) = (engine.as_deref(), review_engine(listing)) {
                if package != provider {
                    engine_note = format!("Package uses {package}, F95 lists {provider}");
                    clues.push(&engine_note);
                    conflict = true;
                } else if rank >= 3 && !different {
                    clues.push("Engine matches the package");
                    rank += 1;
                }
            }
            if listing["watched"] == true && rank > 0 {
                clues.push("Saved F95 interest, unverified");
                rank += 1;
            }
            if listing["tracked"] == true {
                clues.push("Already on your list. Check the edition");
            }
            if let Some(value) = label(&listing["version"]) {
                if let Some(number) = week.filter(|_| title.starts_with(&name)) {
                    if numbered_week(value) == Some(number) {
                        clues.push("Listing names this week. Check the series");
                        rank += 2;
                    } else {
                        clues.push("Listing does not confirm this week");
                    }
                }
                let expected = if local.parts.is_empty() {
                    &installed
                } else {
                    &local.parts
                };
                if comparable && !different && !expected.is_empty() && remote.parts.is_empty() {
                    let listed = version_parts(value);
                    if let Some((_, same)) = part_clue(expected, &listed) {
                        if same {
                            clues.push("Listed version names this part. Check the series");
                            rank += 2;
                        } else {
                            clues.push("Listed version names a different part");
                            incomplete = true;
                            conflict = true;
                        }
                    }
                }
                if rank >= 5 && !different && !incomplete && similar_version(&version, value) {
                    clues.push("Listing includes the installed version label");
                    rank += 2;
                }
                candidate["listedVersion"] = json!(value);
            }
        }
        if spelling && clues.is_empty() {
            clues.push("Check the spelling and edition");
        }
        candidate["clues"] = json!(clues);
        // Keep every original result and stable order for ties. An identical
        // version, save namespace or saved interest cannot cancel a conflict.
        if different {
            rank = rank.min(1)
        } else if conflict {
            rank = rank.min(2)
        } else if incomplete {
            rank = rank.min(4)
        }
        ranked.push(((rank, !conflict), candidate));
    }
    ranked.sort_by_key(|(rank, _)| std::cmp::Reverse(*rank));
    candidates.extend(ranked.into_iter().map(|(_, row)| row));
}

fn numbered_week(label: &str) -> Option<u32> {
    static WEEK: OnceLock<Regex> = OnceLock::new();
    let pattern = WEEK.get_or_init(|| {
        Regex::new(r"(?i)\bweek[ ._-]*(\d{1,2}|one|two|three|four|five)\b").unwrap()
    });
    match &*pattern.captures(label)?[1].to_ascii_lowercase() {
        "one" => Some(1),
        "two" => Some(2),
        "three" => Some(3),
        "four" => Some(4),
        "five" => Some(5),
        n => n.parse().ok(),
    }
}

fn similar_version(installed: &str, listed: &str) -> bool {
    static V: OnceLock<Regex> = OnceLock::new();
    let versions = V.get_or_init(|| {
        Regex::new(r"(?i)\b(?:v?(\d+(?:\.\d+){1,4}[a-z]?)|ch(?:apters?)?\.?\s*(\d+(?:-\d+)?))\b")
            .unwrap()
    });
    let key = |v: regex::Captures| {
        if let Some(s) = v.get(1) {
            s.as_str().to_ascii_lowercase()
        } else {
            format!("ch{}", &v[2])
        }
    };
    let (left, right) = (version_parts(installed), version_parts(listed));
    if !left.is_empty() && !right.is_empty() && left != right {
        return false;
    }
    let Some(needle) = versions.captures(installed).map(key) else {
        return false;
    };
    versions.captures_iter(listed).map(key).any(|s| s == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_provider_id_is_neither_a_description_nor_a_release() {
        let page = json!({"title":"Catalog work", "accountTracked":true,
            "accountProviders":["F95"], "accountThreads":["1234"],
            "accountEntity":"work","accountTracking":"mine","published":[]});
        let item = json!({"verified":true,"conflict":false,"trackingId":"mine",
            "mediaId":"work","title":"Catalog work","creator":"GardenCo"});
        let render = |row: Value| {
            let mut game = page.clone();
            project(
                &mut game,
                &[],
                &BTreeMap::new(),
                &BTreeMap::from([("1234".into(), row)]),
                None,
                &BTreeMap::new(),
                false,
            );
            game
        };
        let plain = render(Value::Null);
        assert_eq!(plain["identity"]["state"], "page");
        assert_eq!(plain["identity"]["metadataFrom"], json!([]));
        assert!(plain["identity"]["release"].is_null());
        let enriched = render(item.clone());
        assert_eq!(
            enriched["identity"]["metadataFrom"],
            json!(["F95 via OmniList"])
        );
        assert_eq!(enriched["published"], json!([]));
        let mut dated = item.clone();
        dated["version"] = json!("1.5");
        dated["dated"] = json!(1);
        dated["fresh"] = json!(0);
        assert_eq!(render(dated.clone())["published"][0]["stale"], true);
        dated["fresh"] = json!(1);
        assert_eq!(render(dated.clone())["identity"]["release"]["stale"], false);
        for field in ["trackingId", "mediaId", "verified", "conflict"] {
            let mut mismatch = dated.clone();
            mismatch[field] = Value::Null;
            let rejected = render(mismatch);
            assert_eq!(rejected["published"], json!([]));
            assert_eq!(rejected["identity"]["metadataFrom"], json!([]));
        }
    }

    #[test]
    fn a_saved_title_can_be_visible_without_confirming_a_candidate() {
        let mut game =
            json!({"title":"GT","accountTracked":true,"accountNeedsDetails":true,"published":[]});
        let listing =
            json!({"id":"92223","title":"Garden Town","creator":"GardenCo","version":"1.0"});
        let candidate =
            json!({"f95Reason":"file_title_match","f95Work":listing,"launcher":"GardenTown.exe"});
        let catalog = BTreeMap::from([("92223".into(), listing)]);
        project(
            &mut game,
            &[&candidate],
            &catalog,
            &BTreeMap::new(),
            None,
            &BTreeMap::new(),
            false,
        );
        assert_eq!(game["displayTitle"], "Garden Town");
        assert_eq!(game["identity"]["titleSource"], "suggestion");
        assert_eq!(game["identity"]["confirmed"], false);
        assert_eq!(game["identity"]["metadataFrom"], json!(["F95 listing"]));
        assert_eq!(game["published"], json!([]));
        assert_eq!(game["title"], "GT");
        let mut confirmed = candidate;
        confirmed["f95Reason"] = json!("confirmed_thread");
        project(
            &mut game,
            &[&confirmed],
            &catalog,
            &BTreeMap::new(),
            Some("My copy"),
            &BTreeMap::new(),
            false,
        );
        assert_eq!(game["displayTitle"], "My copy");
        assert_eq!(game["identity"]["titleSource"], "user");
        assert_eq!(game["identity"]["confirmed"], true);
        assert_eq!(game["title"], "GT");
    }

    #[test]
    fn display_cleanup_requires_exact_credits_and_build_evidence() {
        let mut entry = json!({"detectedTitle":"Garden Town by GAmeCo", "packageTitleDeclared":true,
            "path":"D:/games/GardenTown-pc", "version":"1.2.3"});
        let clean = |row: &Value| {
            presentation_label(
                row,
                "Garden Town",
                "GameCo",
                row["detectedTitle"].as_str().unwrap(),
            )
        };
        assert!(clean(&entry));
        for bad in [
            "Garden Town by Others",
            "Garden Town by GameCo demo",
            "Garden Town 2 by GameCo",
            "Garden Town by the Sea",
            "Garden Town 1.2.30",
            "Garden Town 2",
            "Garden Town Chapter 1.2.3",
            "Garden Town 1.2.3 Remake",
            "Garden Town 1.2.3 Premium",
        ] {
            entry["detectedTitle"] = json!(bad);
            assert!(!clean(&entry), "{bad}");
        }
        entry["detectedTitle"] = json!("Garden Town Version 1.2.3");
        assert!(clean(&entry));
        entry["packageCreator"] = json!("Other Studio");
        assert!(!clean(&entry));
        let mut folder = json!({"detectedTitle":"Garden_Town-1-2-3-beta-pc",
            "path":"D:/games/Garden_Town-1-2-3-beta-pc"});
        assert!(clean(&folder));
        folder["path"] = json!("D:/games/Another-pc");
        assert!(!clean(&folder));
        folder["detectedTitle"] = json!("GT");
        assert!(!clean(&folder));
        folder["path"] = json!("D:/games/GardenTown-v1.2-pc");
        assert!(clean(&folder));
        folder["detectedTitle"] = json!("windows");
        assert!(clean(&folder));
        folder["path"] = json!("D:/games/GardenTown2-v1.2-pc");
        assert!(!clean(&folder));
    }

    #[test]
    fn cleaned_suggestion_never_rebinds_changes_versions_or_overrides_a_user() {
        let listing =
            json!({"id":"92223","title":"Garden Town","creator":"GardenCo","version":"2.0"});
        let catalog = BTreeMap::from([("92223".to_owned(), listing.clone())]);
        let candidate = json!({"f95Reason":"file_title_match","f95Work":listing,
            "detectedTitle":"Garden Town by GardenCo","packageTitleDeclared":true,"version":"1.0",
            "launcher":"GT.exe"});
        let render = |copies: &[&Value], custom: Option<&str>, pending: bool| {
            let mut game = json!({"title":"Garden Town by GardenCo","accountTracked":true,
                "accountNeedsDetails":pending,"version":"1.0","published":[],"aliases":["GT"]});
            project(
                &mut game,
                copies,
                &catalog,
                &BTreeMap::new(),
                custom,
                &BTreeMap::new(),
                false,
            );
            game
        };
        let display = render(&[&candidate], None, true);
        assert_eq!(display["displayTitle"], "Garden Town");
        assert_eq!(display["title"], "Garden Town by GardenCo");
        assert_eq!(display["version"], "1.0");
        assert_eq!(display["aliases"], json!(["GT"]));
        assert_eq!(display["identity"]["titleSource"], "suggestion");
        assert_eq!(display["identity"]["confirmed"], false);
        assert!(display["identity"]["aliasSupported"].is_null());
        assert_eq!(display["published"], json!([]));
        assert_eq!(
            render(&[&candidate], Some("GT (mine)"), true)["displayTitle"],
            "GT (mine)"
        );
        assert_eq!(
            render(&[&candidate], None, false)["identity"]["titleSource"],
            "page"
        );
        let mut mismatch = candidate.clone();
        mismatch["f95Work"]["creator"] = json!("Someone Else");
        assert!(render(&[&candidate, &mismatch], None, true)["displayTitle"].is_null());
        mismatch["f95Work"]["id"] = json!("999");
        assert!(render(&[&candidate, &mismatch], None, true)["displayTitle"].is_null());
    }

    #[test]
    fn version_clues_preserve_seasons_and_number_boundaries() {
        assert!(similar_version("0.16", "S1 v0.16"));
        assert!(!similar_version("0.16", "v1.16"));
        assert!(similar_version("Chapters1-12", "Ch. 1-12"));
        assert!(!similar_version("0.14", "v0.140"));
        assert!(!similar_version("", "Demo"));
    }

    #[test]
    fn matching_parts_keep_their_numbers_labels_and_editions() {
        let mut entry = json!({"detectedTitle":"River Garden Chapter One",
            "details":{"namespace":"RiverGardenCh2-123456789"},
            "f95Reason":"competing_threads","f95Candidates":[
                {"title":"River Garden Ch.2","id":"81","creator":"East"},
                {"title":"River Garden Episode 1","id":"82","creator":"East"},
                {"title":"River Garden Chapter 1 Deluxe","id":"83","creator":"East"},
                {"title":"River Garden 1","id":"84","creator":"East"},
                {"title":"River Garden","id":"85","creator":"East"},
                {"title":"River Garden Ch.1","id":"86","creator":"East","rank":42}
        ]});
        let original = entry["f95Candidates"].clone();
        let catalog = BTreeMap::from([(
            "81".into(),
            json!({"title":"River Garden Ch.2","creator":"East","watched":true}),
        )]);
        review_candidates(&mut entry, &catalog);
        let results = entry["f95Candidates"].as_array().unwrap();
        assert_eq!(results.len(), 6);
        assert_eq!(results[0]["id"], "86");
        assert_eq!(results[0]["rank"], 42);
        for raw in original.as_array().unwrap() {
            let hit = results.iter().find(|v| v["id"] == raw["id"]).unwrap();
            for (k, v) in raw.as_object().unwrap() {
                assert_eq!(hit[k], *v);
            }
        }
        for (id, clue) in [
            ("81", "Different chapter number"),
            ("82", "Different part labels"),
            ("83", "Different edition"),
            ("85", "omits the numbered part"),
            ("86", "Same chapter number"),
        ] {
            assert!(results.iter().find(|v| v["id"] == id).unwrap()["clues"]
                .to_string()
                .contains(clue));
        }
        assert_eq!(entry["f95Reason"], "competing_threads");
        assert!(entry["f95Work"].is_null());

        let name = review_name("River Garden Season 2 Chapter One");
        assert_eq!(name.parts, review_name("River Garden S2 Ch.1").parts);
        assert_ne!(name.parts, review_name("River Garden S1 Ch.1").parts);
        assert_ne!(name.parts, review_name("River Garden Chapter 1").parts);
        for tail in [
            "1",
            "Ch.1-12",
            "Ch.1.5",
            "Chapter 1a",
            "Chapter 10 Epilogue Part B",
        ] {
            let value = review_name(&format!("River Garden {tail}"));
            assert!(value.parts.is_empty(), "{tail}");
            assert_ne!(name.base, value.base, "{tail}");
        }
        assert!(!similar_version("S1 Ch.2 v0.8", "S2 Ch.2 v0.8"));
        assert!(!similar_version("Ep.2 v0.8", "Chapter Two v0.8"));
    }

    #[test]
    fn listed_version_is_a_clue_when_the_title_leaves_out_the_part() {
        let mut entry = json!({"detectedTitle":"East Point Chapter One",
            "details":{"namespace":"EastPoint-123456789"},
            "f95Candidates":[{"id":"81","title":"East Point","creator":"Map Room"},
                {"id":"82","title":"East Point","creator":"Coast"}]});
        let catalog = BTreeMap::from([
            (
                "81".into(),
                json!({"title":"East Point","creator":"Map Room","version":"Ch.2","watched":true}),
            ),
            (
                "82".into(),
                json!({"title":"East Point","creator":"Coast","version":"Ch.1"}),
            ),
        ]);
        review_candidates(&mut entry, &catalog);
        let results = &entry["f95Candidates"];
        assert_eq!(results[0]["id"], "82");
        assert!(results[0]["clues"].to_string().contains("names this part"));
        assert!(results[1]["clues"].to_string().contains("different part"));
        assert!(entry["f95Work"].is_null());
    }

    #[test]
    fn competing_credits_and_reliable_engine_conflicts_survive_the_review() {
        let mut entry = json!({"detectedTitle":"East Point",
        "details":{"engine":"Ren'Py","fileIdentity":{"creator":"North Studio"}},
        "f95Candidates":[
            {"title":"East Point","id":"81","creator":"South Studio"},
            {"title":"East Point","id":"82","creator":"North Studio"},
            {"title":"East Point","id":"83","creator":"North Studio"},
            {"title":"East Point","id":"84","creator":"North Studio"}
        ]});
        let listing = |creator: &str, prefix: &str| json!({"title":"East Point","creator":creator,"prefixes":["13",prefix],"version":"v1.0","watched":true});
        let catalog = BTreeMap::from([
            ("81".into(), listing("South Studio", "7")),
            ("82".into(), listing("North Studio", "3")),
            ("83".into(), listing("Old Credit", "116")),
            ("84".into(), listing("North Studio", "7")),
        ]);
        review_candidates(&mut entry, &catalog);
        let rows = &entry["f95Candidates"];
        assert_eq!(rows[0]["id"], "84");
        assert!(rows[0]["clues"].to_string().contains("Developer matches"));
        assert!(rows[0]["clues"].to_string().contains("Engine matches"));
        assert_eq!(rows[1]["id"], "83");
        assert!(rows[1]["listedVersion"].is_null());
        assert!(!rows[1]["clues"].to_string().contains("Godot"));
        assert!(rows[2]["clues"].to_string().contains("Developer differs"));
        assert!(rows[3]["clues"]
            .to_string()
            .contains("Package uses Ren'Py, F95 lists Unity"));
        assert_eq!(
            review_engine(&json!({"prefixes":["13","116"]})),
            Some("Godot")
        );
        for unavailable in [
            json!({"prefixes":["2"]}),
            json!({"prefixes":["7","3"]}),
            json!({"engine":"Unity","prefixes":["7"]}),
            json!({"prefixes":["7","2"]}),
            json!({"engine":"Unknown","prefixes":["7"]}),
            json!({"tags":["unity"]}),
        ] {
            assert_eq!(review_engine(&unavailable), None);
        }
        for placeholder in ["DefaultCompany", "Unknown", "One Studio & Two Studio"] {
            assert_eq!(review_credit(&json!(placeholder)), None);
        }
    }

    #[test]
    fn aliases_require_current_credits_and_cannot_remove_a_number_or_edition() {
        let mut entry = json!({"detectedTitle":"North Shore","f95Candidates":[
            {"title":"Ridge Walk","id":"61","creator":"Bluff"},
            {"title":"Harbor View","id":"62","creator":"Cove"}]});
        let catalog = BTreeMap::from([
            (
                "61".into(),
                json!({"title":"Ridge Walk","creator":"Old Credit","aliases":["North Shore"]}),
            ),
            (
                "62".into(),
                json!({"title":"Harbor View","creator":"Cove","aliases":["North Shore","North Shore 2","North Shore Redux"]}),
            ),
        ]);
        review_candidates(&mut entry, &catalog);
        assert_eq!(entry["f95Candidates"][0]["id"], "62");
        assert!(entry["f95Candidates"][0]["clues"]
            .to_string()
            .contains("alias"));
        assert!(!entry["f95Candidates"][1]["clues"]
            .to_string()
            .contains("alias"));
        for title in ["North Shore 2", "North Shore Redux", "North Shore 1.5"] {
            entry["detectedTitle"] = json!(title);
            review_candidates(&mut entry, &catalog);
            assert!(
                !entry["f95Candidates"].to_string().contains("alias"),
                "{title}"
            );
        }
        entry["details"] = json!({"fileIdentity":{"hints":["Ridge Walk"],
            "creator":"Bluff","conflictingTitles":["Ridge Walk","Harbor View"]}});
        review_candidates(&mut entry, &catalog);
        assert!(!entry["f95Candidates"].to_string().contains("package"));
    }

    #[test]
    fn scoped_review_and_detail_share_only_the_same_saved_candidate_clues() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let library = Library::open_with_external(dir.path(), None)?;
        let cache = rusqlite::Connection::open(dir.path().join("f95-catalogue.sqlite3"))?;
        cache.execute_batch("CREATE TABLE listing(thread TEXT,metadata TEXT);")?;
        library.db.execute_batch("INSERT INTO media(id,title) VALUES('m','RG');
            INSERT INTO installation(id,media_id,path,title,available) VALUES('i','m','synthetic','River Garden Chapter One',1);")?;
        let details = json!({"engine":"Ren'Py","fileIdentity":{"title":"RG","creator":"North Studio","hints":[]}});
        let choices = json!([
            {"id":"74101","title":"River Garden Ch.2","creator":"South Studio"},
            {"id":"74102","title":"River Garden Ch.1","creator":"North Studio"}
        ]);
        for (i, choice) in choices.as_array().unwrap().iter().enumerate() {
            let mut item = choice.clone();
            item["prefixes"] = if i == 0 { json!(["3"]) } else { json!(["7"]) };
            cache.execute(
                "INSERT INTO listing VALUES(?,?)",
                params![item["id"].as_str(), item.to_string()],
            )?;
        }
        drop(cache);
        let evidence = f95_discovery::key("synthetic", "River Garden Chapter One", None, &details)?;
        let decision = json!({"reason":"competing_threads","candidates":choices,"queries":[]});
        library.db.execute(
            "INSERT INTO observation(installation,details) VALUES('i',?)",
            [details.to_string()],
        )?;
        library.db.execute(
            "INSERT INTO f95_lookup VALUES('i',?,?)",
            params![evidence, decision.to_string()],
        )?;
        let scope = library.f95_selection(Some(&["m".into()]))?;
        let scoped = &scope["rows"][0];
        let mut view = json!({"media":[],"entries":[{"id":"i","media":"m","detectedTitle":"River Garden Chapter One",
            "details":details,"f95Candidates":choices,"f95Reason":"competing_threads"}]});
        library.catalog_evidence(&mut view, "site", "user")?;
        assert_eq!(scoped["title"], "RG");
        assert_eq!(
            scoped["rankedCandidates"],
            view["entries"][0]["f95Candidates"]
        );
        assert_eq!(scoped["rankedCandidates"][0]["id"], "74102");
        assert!(scoped["rankedCandidates"][0]["clues"]
            .to_string()
            .contains("Same chapter"));
        assert!(scoped["rankedCandidates"][1]["clues"]
            .to_string()
            .contains("F95 lists Unity"));
        assert_eq!(scoped["candidates"], choices);
        assert!(scoped["thread"].is_null());
        let mut stale = choices[0].clone();
        stale["prefixes"] = json!(["7"]);
        stale["version"] = json!("v9.1");
        let cache = rusqlite::Connection::open(dir.path().join("f95-catalogue.sqlite3"))?;
        cache.execute("INSERT INTO listing VALUES('74101',?)", [stale.to_string()])?;
        drop(cache);
        let refreshed = library.f95_selection(Some(&["m".into()]))?;
        let disputed = &refreshed["rows"][0]["rankedCandidates"][1];
        assert_eq!(disputed["id"], "74101");
        assert!(disputed["listedVersion"].is_null());
        assert!(!disputed["clues"].to_string().contains("F95 lists"));
        assert_eq!(
            library
                .db
                .query_row("SELECT COUNT(*) FROM f95_confirmation", [], |row| row
                    .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            library
                .db
                .query_row("SELECT decision FROM f95_lookup", [], |row| row
                    .get::<_, String>(0))?,
            decision.to_string()
        );
        Ok(())
    }

    #[test]
    fn account_interest_and_week_clues_never_confirm_or_choose_a_version() {
        let mut entry = json!({"detectedTitle":"Green Meadow","f95Reason":"competing_threads",
            "f95Candidates":[{"id":"17","title":"Green Meadow","creator":"New Studio"},
                             {"id":"18","title":"Green Meadow","creator":"Old Studio"}]});
        let catalog = BTreeMap::from([(
            "18".into(),
            json!({"title":"Green Meadow",
            "creator":"Old Studio","version":"Week 3 v2.0","watched":true}),
        )]);
        review_candidates(&mut entry, &catalog);
        assert_eq!(entry["f95Candidates"][0]["id"], "18");
        assert!(entry["f95Candidates"][0]["clues"]
            .to_string()
            .contains("unverified"));
        for (week, message) in [("Two", "does not confirm"), ("3", "names this week")] {
            entry["detectedTitle"] = json!(format!("Green Meadow Week {week}"));
            review_candidates(&mut entry, &catalog);
            assert!(entry["f95Candidates"].to_string().contains(message));
            assert_eq!(entry["f95Reason"], "competing_threads");
            assert!(entry["f95Work"].is_null());
        }
    }

    #[test]
    fn clues_reorder_only_the_review_results() {
        let mut entry = json!({"version":"0.14","detectedTitle":"Blue Garden",
            "f95Reason":"competing_threads","f95Candidates":[
            {"title":"Blue Garden","id":"41","creator":"Other"},
            {"title":"Blue Garden","id":"42","creator":"GardenCo"}]});
        let catalog = BTreeMap::from([(
            "42".into(),
            json!({"title":"Blue Garden","creator":"GardenCo","version":"Ch. 2 v0.14"}),
        )]);
        review_candidates(&mut entry, &catalog);
        assert_eq!(entry["f95Candidates"][0]["id"], "42");
        assert_eq!(entry["f95Candidates"].as_array().unwrap().len(), 2);
        assert!(entry["f95Work"].is_null());
        assert_eq!(entry["f95Reason"], "competing_threads");
        for (installed, save, name, clue) in [
            (
                "Blue Garden 2",
                "",
                "Blue Garden",
                "Listing omits a sequel number",
            ),
            (
                "Blue Garden 2",
                "",
                "Blue Garden 20",
                "Different sequel number",
            ),
            (
                "Blue Garden",
                "",
                "Blue Garden 2",
                "Listing adds a sequel number",
            ),
            ("Garden", "", "Garden City", "Different title or edition"),
            (
                "Garden",
                "TheGarden-1234567",
                "The Garden",
                "Matches the save namespace",
            ),
            (
                "Blue_Garden-0-8-4-beta-pc",
                "",
                "Blue Garden",
                "Title after removing build and platform",
            ),
            ("JAM", "", "Jam", "Exact short title"),
        ] {
            let mut copy = json!({"detectedTitle":installed,"details":{"namespace":save},
                "f95Candidates":[{"title":name,"id":"12"}]});
            review_candidates(&mut copy, &catalog);
            assert_eq!(copy["f95Candidates"][0]["clues"][0], clue);
            assert!(copy["f95Work"].is_null());
        }
    }
}
