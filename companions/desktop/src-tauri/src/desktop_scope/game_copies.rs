//! One catalog entry can have several installed builds. Folder names and
//! normalized titles are search hints. Only stable, corroborated identities
//! participate in grouping. This module never changes a file or a save path.
use super::*;

// Protected histories can keep their own local media records. The Library
// still has one card for the exact same tracking ID on the exact same page.
// Installation IDs and the records used for storage actions stay untouched.
pub(super) fn library_cards(view: &mut Value) {
    let available = view["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["available"] == true && e["embeddedIn"].is_null())
        .filter_map(|e| e["id"].as_str().map(str::to_owned))
        .collect::<BTreeSet<_>>();
    let Some(cards) = view["media"].as_array_mut() else {
        return;
    };
    let mut groups = BTreeMap::<(String, String), Vec<usize>>::new();
    for (index, row) in cards.iter().enumerate() {
        if let (Some(page), Some(tracking)) = (
            row["accountEntity"].as_str(),
            row["accountTracking"].as_str(),
        ) {
            if row["accountTracked"] == true && !page.is_empty() && !tracking.is_empty() {
                groups
                    .entry((page.to_owned(), tracking.to_owned()))
                    .or_default()
                    .push(index);
            }
        }
    }
    if !groups.values().any(|group| group.len() > 1) {
        return;
    }
    for members in groups.into_values().filter(|v| v.len() > 1) {
        let mut rows = members
            .iter()
            .map(|&index| cards[index].take())
            .collect::<Vec<_>>();
        // Keep the card ID stable across a change of primary or an offline drive.
        rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        let mut card = rows[0].clone();
        card["localMediaIds"] = json!(rows.iter().map(|row| &row["id"]).collect::<Vec<_>>());
        // The stable card ID may belong to an unavailable copy. Combine the
        // evidence from every local history of this exact account record.
        let ids: BTreeSet<_> = rows
            .iter()
            .filter_map(|r| r["identity"]["id"].as_str())
            .collect();
        if rows.iter().any(|r| r["identity"].is_object()) {
            let strongest = rows
                .iter()
                .max_by_key(|r| {
                    (
                        r["identity"]["confirmed"] == true,
                        r["identity"]["local"] == true,
                        r["identity"]["title"].is_string(),
                        r["identity"]["id"].is_string(),
                    )
                })
                .unwrap();
            let conflict =
                ids.len() > 1 || rows.iter().any(|r| r["identity"]["state"] == "conflict");
            let mut proof = if conflict {
                json!({"state":"conflict","confirmed":rows.iter().any(|r| r["identity"]["confirmed"]==true)})
            } else {
                strongest["identity"].clone()
            };
            let metadata: BTreeSet<_> = rows
                .iter()
                .flat_map(|r| {
                    r["identity"]["metadataFrom"]
                        .as_array()
                        .into_iter()
                        .flatten()
                })
                .filter_map(Value::as_str)
                .collect();
            proof["metadataFrom"] = json!(metadata);
            for field in ["separated", "local"] {
                if rows.iter().any(|r| r["identity"][field] == true) {
                    proof[field] = json!(true);
                }
            }
            let preferred = rows
                .iter()
                .find(|r| r["identity"]["titleSource"] == "user")
                .unwrap_or(if conflict { &rows[0] } else { strongest });
            if conflict
                && matches!(
                    preferred["identity"]["titleSource"].as_str(),
                    Some("f95" | "suggestion")
                )
            {
                proof["titleSource"] = json!("page");
                card["displayTitle"] = Value::Null;
            } else {
                proof["titleSource"] = preferred["identity"]["titleSource"].clone();
                card["displayTitle"] = preferred["displayTitle"].clone();
                if preferred["identity"]["titleSource"] == "user" {
                    proof["titleOwner"] = preferred["id"].clone();
                }
            }
            card["identity"] = proof;
        }
        if let Some(user) = rows.iter().find(|r| r["artwork"] == true) {
            card["artwork"] = json!(true);
            card["artworkMedia"] = user["id"].clone();
        }
        let choices = rows
            .iter()
            .filter(|r| {
                r["primaryChosen"] == true
                    && r["active"]
                        .as_str()
                        .is_some_and(|id| available.contains(id))
            })
            .collect::<Vec<_>>();
        let current = if choices.len() == 1 {
            Some(choices[0])
        } else {
            rows.iter().find(|r| r["installed"] == true)
        };
        if let Some(chosen) = current {
            for field in [
                "active",
                "version",
                "engine",
                "trustedInstalledVersion",
                "installState",
                "installed",
            ] {
                card[field] = chosen[field].clone();
            }
        }
        card["primaryChosen"] = json!(choices.len() == 1);
        card["newest"] = Value::Null;
        card["update"] = Value::Null;
        for field in ["savePlayed", "savesFound"] {
            card[field] = json!(rows.iter().any(|r| r[field] == true));
        }
        for field in [
            "installations",
            "embedded",
            "historical",
            "historicalSnapshots",
            "pendingEdits",
            "aliases",
            "published",
            "providers",
            "review",
        ] {
            let mut union = Vec::new();
            for item in rows.iter().filter_map(|r| r[field].as_array()).flatten() {
                if !union.contains(item) {
                    union.push(item.clone());
                }
            }
            card[field] = Value::Array(union);
        }
        let count = card["installations"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v.as_str().is_some_and(|id| available.contains(id)))
            .count();
        let review = card["review"].as_array_mut().unwrap();
        review.retain(|v| {
            v != "Choose a primary installation" && (count == 0 || v != "Save-only history")
        });
        if count > 1 && choices.len() != 1 {
            review.push(json!("Choose a primary installation"));
        }
        card["seconds"] = json!(rows
            .iter()
            .map(|r| r["seconds"].as_u64().unwrap_or(0))
            .sum::<u64>());
        card["lastPlayed"] = json!(rows.iter().filter_map(|r| r["lastPlayed"].as_str()).max());
        if card["savePlayed"] == true
            && card["statusChosen"] != true
            && card["personalState"] == "unstarted"
            && card["accountStatus"] == "planning"
        {
            card["personalState"] = json!("in_progress");
        }
        cards[members[0]] = card;
    }
    cards.retain(|card| !card.is_null());
    updates::classify(view);
}

#[derive(Clone)]
struct Build {
    id: String,
    root: String,
    path: String,
    version: String,
    launcher: Option<String>,
    details: Value,
}

impl Build {
    fn package(&self) -> Option<(String, String)> {
        let d = &self.details;
        let file = &d["fileIdentity"];
        let title = file["title"].as_str()?;
        if d["engine"] == "Unity" {
            // app.info is authored by the project. Compare the full product
            // and studio, retaining punctuation, editions and part numbers.
            let creator = file["creator"].as_str()?;
            if file["source"] != "Unity app.info"
                || !file_identity::meaningful(title)
                || !file_identity::meaningful(creator)
                || !file["conflictingTitles"].as_array()?.is_empty()
                || d["fingerprint"].as_str()?.is_empty()
                || matches!(
                    metadata::identity_key(creator).as_str(),
                    "" | "company"
                        | "companyname"
                        | "unknown"
                        | "yourcompany"
                        | "developer"
                        | "unnamed"
                        | "anonymous"
                        | "default"
                        | "studio"
                        | "none"
                        | "na"
                )
                || matches!(
                    metadata::identity_key(title).as_str(),
                    "" | "newunityproject" | "myproject" | "untitledproject"
                )
            {
                return None;
            }
            return Some((
                format!("unity:{}", title.to_lowercase()),
                creator.to_lowercase(),
            ));
        }
        let namespace = d["namespace"].as_str()?;
        let (project, stamp) = namespace.rsplit_once('-')?;
        if d["engine"] != "Ren'Py"
            || !file_identity::meaningful(title)
            || !file["source"].as_str()?.ends_with("config.name")
            || !file["conflictingTitles"].as_array()?.is_empty()
            || !matches!(
                d["namespaceSource"].as_str()?,
                "RPA options.rpy" | "loose Ren’Py script"
            )
            || !file_identity::meaningful(project)
            || !(4..=20).contains(&stamp.len())
            || !stamp.bytes().all(|b| b.is_ascii_digit())
            || !d["fingerprint"].is_string()
        {
            return None;
        }
        Some((metadata::identity_key(title), namespace.to_owned()))
    }

    fn parts(&self) -> [&str; 3] {
        [
            self.details["fileIdentity"]["title"]
                .as_str()
                .unwrap_or_default(),
            Path::new(&self.path)
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or_default(),
            &self.version,
        ]
    }

    fn unchanged(&self) -> Result<bool> {
        let path = directory(Path::new(&self.path))?;
        if !path.starts_with(directory(Path::new(&self.root))?) {
            return Ok(false);
        }
        // Re-read just the package. An old observation never authorizes a merge
        // after a folder was replaced, even if the path has not changed.
        Ok(engines::detect(&path, None)?.is_some_and(|now| {
            now.engine == self.details["engine"]
                && self.details["fingerprint"].is_string()
                && json!(engines::package_fingerprint(&now)) == self.details["fingerprint"]
                && json!(now.file_identity) == self.details["fileIdentity"]
                && json!(now.namespace) == self.details["namespace"]
                && json!(now.namespace_source) == self.details["namespaceSource"]
        }))
    }
}

#[derive(Default, Clone)]
struct Game {
    media: String,
    builds: Vec<Build>,
    refs: BTreeMap<String, BTreeSet<String>>,
    hints: BTreeMap<String, BTreeSet<String>>,
    tracked: String,
    page: String,
    linked: Option<String>,
    revision: u64,
    enrolled: bool,
    edited: bool,
    playing: bool,
    identified: bool,
    blocked: bool,
}

impl Game {
    fn rank(&self) -> (bool, bool, bool, bool, bool) {
        (
            self.revision > 0,
            self.edited,
            self.identified,
            self.playing,
            self.enrolled,
        )
    }

    // Package verification can overlap a user's provider decision or a
    // completed lookup. Never attach a new build using stale page evidence.
    fn same_links(&self, db: &Connection) -> Result<bool> {
        let (enrolled, linked): (Option<String>, Option<String>) = db.query_row(
            "SELECT (SELECT entity FROM desktop_enrollment WHERE media=?1),
                    (SELECT entity FROM desktop_account_media WHERE media=?1)",
            [&self.media],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if enrolled.as_deref() != self.enrolled.then_some(self.tracked.as_str())
            || linked != self.linked
        {
            return Ok(false);
        }
        let mut q = db.prepare_cached(
            "SELECT upper(provider),external_id FROM provider_ref WHERE media_id=?1 AND domain='GAME'
             UNION SELECT upper(s.provider),s.external_id FROM installation_source s
             JOIN installation i ON i.id=s.installation WHERE i.media_id=?1",
        )?;
        let mut hints = BTreeMap::<String, BTreeSet<String>>::new();
        let mut rows = q.query([&self.media])?;
        while let Some(row) = rows.next()? {
            hints.entry(row.get(0)?).or_default().insert(row.get(1)?);
        }
        if hints != self.hints {
            return Ok(false);
        }
        let thread = self.refs.get("F95").and_then(BTreeSet::first);
        Ok(db.query_row(
            "SELECT NOT EXISTS(
              SELECT 1 FROM installation i WHERE i.media_id=?1 AND (
                EXISTS(SELECT 1 FROM desktop_link_candidate c WHERE c.installation=i.id
                    AND (c.approved=0 OR json_extract(c.thread,'$.id') IS NOT ?2))
                OR EXISTS(SELECT 1 FROM f95_confirmation f WHERE f.installation=i.id
                    AND json_extract(f.thread,'$.id') IS NOT ?2)
                OR EXISTS(SELECT 1 FROM f95_lookup d WHERE d.installation=i.id
                    AND ((json_extract(d.decision,'$.thread.id') IS NOT NULL AND
                          json_extract(d.decision,'$.thread.id') IS NOT ?2)
                      OR json_extract(d.decision,'$.reason') IN
                           ('conflicting_file_titles','conflicting_bundled_threads','conflicting_recorded_links')))))",
            params![self.media, thread], |r| r.get(0),
        )?)
    }
}

struct Family {
    keep: Game,
    others: Vec<Game>,
}

impl Family {
    fn builds(&self) -> impl Iterator<Item = &Build> {
        std::iter::once(&self.keep)
            .chain(&self.others)
            .flat_map(|game| &game.builds)
    }

    fn stable(&self) -> bool {
        self.builds().all(|b| b.unchanged().unwrap_or(false))
    }

    fn clear(&self, db: &Connection) -> Result<bool> {
        for game in std::iter::once(&self.keep).chain(&self.others) {
            if !game.same_links(db)? {
                return Ok(false);
            }
            for thread in game
                .refs
                .get("F95")
                .into_iter()
                .chain(game.hints.get("F95"))
                .flatten()
            {
                if db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM desktop_family_view WHERE thread=? AND grouped=0)",
                    [thread],
                    |r| r.get::<_, bool>(0),
                )? {
                    return Ok(false);
                }
            }
            let count: usize = db.query_row(
                "SELECT count(*) FROM installation WHERE media_id=?",
                [&game.media],
                |r| r.get(0),
            )?;
            if count != game.builds.len() {
                return Ok(false);
            }
            for build in &game.builds {
                // A part label, split, preferred copy or custom launcher is a
                // deliberate choice on either side. Keep its local owner even
                // when the package looks identical to another installation.
                let current: Option<String> = db
                    .query_row(
                        "SELECT o.details FROM installation i JOIN scan_state s ON i.root=s.path
                     JOIN observation o ON i.id=o.installation
                     WHERE i.id=? AND i.media_id=? AND i.path=? AND i.root=?
                     AND i.launcher IS ? AND coalesce(i.version,'')=?
                     AND i.available=1 AND s.state='complete'
                     AND NOT EXISTS(SELECT 1 FROM desktop_part_view WHERE installation=i.id)
                     AND NOT EXISTS(SELECT 1 FROM desktop_copy_role WHERE installation=i.id)
                     AND NOT EXISTS(SELECT 1 FROM preference WHERE installation=i.id)
                     AND NOT EXISTS(SELECT 1 FROM embedded_copy WHERE installation=i.id)
                     AND NOT EXISTS(SELECT 1 FROM removed_installation WHERE installation=i.id)",
                        params![
                            build.id,
                            game.media,
                            build.path,
                            build.root,
                            build.launcher,
                            build.version
                        ],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(details) = current else {
                    return Ok(false);
                };
                if !build.details["fingerprint"].is_string()
                    || serde_json::from_str::<Value>(&details)? != build.details
                {
                    return Ok(false);
                }
                for other in std::iter::once(&self.keep).chain(&self.others) {
                    if db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM decision WHERE installation=? AND target=?)",
                        params![build.id, other.media],
                        |r| r.get::<_, bool>(0),
                    )? {
                        return Ok(false);
                    }
                }
            }
        }
        for source in &self.others {
            if !source.tracked.is_empty()
                || source.edited
                || source.identified && source.tracked != self.keep.tracked
                || source.playing && !self.keep.playing && !source.tracked.is_empty()
                || reconcile::preserve_copy_record(db, &source.media, false)?
                || db.query_row(
                    "SELECT EXISTS(
                    SELECT 1 FROM source_candidate WHERE media_id=?1
                    UNION ALL SELECT 1 FROM localgen_catalog_link WHERE media=?1
                    UNION ALL SELECT 1 FROM desktop_title WHERE media=?1
                    UNION ALL SELECT 1 FROM desktop_history_migration WHERE media=?1
                    UNION ALL SELECT 1 FROM published_release WHERE media=?1
                    UNION ALL SELECT 1 FROM provider_ref WHERE media_id=?1)",
                    [&source.media],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

fn families(games: &BTreeMap<String, Game>) -> Vec<Family> {
    let mut index = BTreeMap::<String, BTreeSet<String>>::new();
    for game in games.values() {
        if !game.page.is_empty() {
            index
                .entry(format!("account:{}", game.page))
                .or_default()
                .insert(game.media.clone());
        }
        for (provider, ids) in &game.refs {
            for id in ids {
                index
                    .entry(format!("provider:{provider}:{id}"))
                    .or_default()
                    .insert(game.media.clone());
            }
        }
        for build in &game.builds {
            if let Some((name, ns)) = build.package() {
                index
                    .entry(format!("package:{name}:{ns}"))
                    .or_default()
                    .insert(game.media.clone());
            }
        }
    }
    // Some sequels reuse a save namespace. Keep their part markers out
    // of the other builds' group even if all of them arrive in one scan.
    let mut candidates = Vec::<BTreeSet<String>>::new();
    for set in index
        .into_values()
        .filter(|set| set.len() > 1 && set.len() <= 25)
    {
        let mut editions = Vec::<BTreeSet<String>>::new();
        for id in set {
            let Some(build) = games[&id].builds.first() else {
                continue;
            };
            if let Some(edition) = editions.iter_mut().find(|edition| {
                updates::same_installment(
                    games[edition.first().unwrap()].builds[0].parts(),
                    build.parts(),
                )
            }) {
                edition.insert(id);
            } else {
                editions.push(BTreeSet::from([id]));
            }
        }
        candidates.extend(editions.into_iter().filter(|set| set.len() > 1));
    }
    candidates.sort_by_key(|set| std::cmp::Reverse(set.len()));
    let mut used = BTreeSet::new();
    let mut plans = Vec::new();
    for set in candidates {
        if set.len() > 25 || !used.is_disjoint(&set) {
            continue;
        }
        let mut group = set.iter().map(|k| &games[k]).collect::<Vec<_>>();
        if group.iter().any(|g| g.blocked || g.builds.is_empty()) {
            continue;
        }
        let mut providers = BTreeMap::<&str, BTreeSet<&String>>::new();
        let mut creators = BTreeSet::new();
        let mut packages = BTreeSet::new();
        let mut launchers = BTreeSet::new();
        let first = &group[0].builds[0];
        let mut ok = true;
        for game in &group {
            for (key, ids) in game.refs.iter().chain(&game.hints) {
                providers.entry(key).or_default().extend(ids)
            }
            for build in &game.builds {
                packages.insert(build.package());
                launchers.insert(
                    build
                        .launcher
                        .as_deref()
                        .and_then(|v| Path::new(v).file_stem()?.to_str())
                        .map(metadata::identity_key),
                );
                if let Some(credit) = build.details["fileIdentity"]["creator"]
                    .as_str()
                    .filter(|v| !v.trim().is_empty())
                {
                    creators.insert(metadata::identity_key(credit));
                }
                ok &= updates::same_installment(first.parts(), build.parts());
            }
        }
        let same_page = !group[0].page.is_empty() && group.iter().all(|g| g.page == group[0].page);
        let same_provider = providers
            .keys()
            .any(|k| group.iter().all(|g| g.refs.contains_key(*k)));
        if !ok
            || creators.len() > 1
            || providers.values().any(|ids| ids.len() != 1)
            || !(same_page
                || same_provider
                || (packages.len() == 1 && !packages.contains(&None) && launchers.len() == 1))
        {
            continue;
        }
        group.sort_by_key(|g| std::cmp::Reverse(g.rank()));
        let keep = group[0];
        // Same-page histories already share a card. Other pages can be
        // stacked reversibly without discarding an enrollment or user edit.
        if group[1..].iter().any(|g| !g.tracked.is_empty()) || (keep.revision == 0 && keep.enrolled)
        {
            continue;
        }
        used.extend(set);
        plans.push(Family {
            keep: keep.clone(),
            others: group[1..].iter().map(|g| (*g).clone()).collect(),
        });
    }
    plans
}

impl Library {
    fn copy_families(&self, account: &catalog::Account) -> Result<Vec<Family>> {
        let current = self.desktop_tracking(account)?;
        let by_id: BTreeMap<_, _> = current.iter().map(|r| (r.0.as_str(), r)).collect();
        let by_page: BTreeMap<_, _> = current
            .iter()
            .filter_map(|r| Some((r.2["media"]["id"].as_str()?, r)))
            .collect();
        let observations = self.inventory_plan()?;
        let pending = self.pending_account_edits(account.origin.as_str(), &account.id)?;
        let mut games = BTreeMap::<String, Game>::new();
        let mut q=self.db.prepare(
            "SELECT i.media_id,i.id,i.root,i.path,coalesce(p.version,i.version,''),o.details,e.entity,a.entity,
                EXISTS(SELECT 1 FROM active_installation t WHERE t.media=i.media_id),
                EXISTS(SELECT 1 FROM provider_ref t WHERE t.media_id=i.media_id),
                EXISTS(SELECT 1 FROM f95_lookup d WHERE d.installation=i.id AND json_extract(d.decision,'$.reason')
                    IN ('conflicting_file_titles','conflicting_bundled_threads','conflicting_recorded_links')),i.launcher
             FROM installation i JOIN observation o ON o.installation=i.id JOIN scan_state s ON s.path=i.root
             LEFT JOIN preference p ON p.installation=i.id
             LEFT JOIN desktop_enrollment e ON e.media=i.media_id
             LEFT JOIN desktop_account_media a ON a.media=i.media_id
             WHERE s.state='complete' AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM embedded_copy WHERE installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation WHERE installation=i.id)
             ORDER BY i.media_id,i.id")?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let media: String = row.get(0)?;
            let g = games.entry(media.clone()).or_default();
            let details: Value = serde_json::from_str(&row.get::<_, String>(5)?)?;
            g.builds.push(Build {
                id: row.get(1)?,
                root: row.get(2)?,
                path: row.get(3)?,
                version: row.get(4)?,
                launcher: row.get(11)?,
                details,
            });
            g.blocked |= row.get::<_, bool>(10)?;
            if !g.media.is_empty() {
                continue;
            }
            let enrollment: Option<String> = row.get(6)?;
            let linked: Option<String> = row.get(7)?;
            g.linked = linked.clone();
            g.media = media.clone();
            g.edited =
                row.get::<_, bool>(8)? || row.get::<_, bool>(9)? || pending.contains_key(&media);
            g.enrolled = enrollment.is_some();
            g.tracked = enrollment.unwrap_or_default();
            let remote = if g.enrolled {
                by_id.get(g.tracked.as_str())
            } else {
                linked.as_deref().and_then(|id| by_page.get(id))
            };
            if let Some((id, revision, value)) = remote {
                g.tracked = id.clone();
                g.revision = *revision;
                g.page = value["media"]["id"].as_str().unwrap_or_default().to_owned();
                g.identified = value["media"]["workState"] == "identified";
                g.playing = value["status"] == "playing";
                g.edited |= value["rating"].is_number()
                    || value["progress"].is_number()
                    || value["statusChosen"] == true
                    || value["following"] == true
                    || value["playedVersion"].is_string()
                    || value["personalTags"]
                        .as_array()
                        .is_some_and(|v| !v.is_empty())
                    || !matches!(value["status"].as_str(), Some("planning" | "playing"));
                g.blocked |= value["media"]["provisional"] == true
                    || value["visibility"] != "public"
                    || linked.as_ref().is_some_and(|id| id != &g.page);
                for (p, id) in companion::verified_game_refs(value) {
                    g.refs.entry(p).or_default().insert(id);
                }
            } else if linked.is_some() {
                g.blocked = true;
            }
            if let Some(e) = observations.get(&media) {
                g.blocked |= e.ambiguous;
                g.playing |= g.tracked.is_empty() && e.played;
                if !e.threads.is_empty() {
                    g.refs
                        .entry("F95".into())
                        .or_default()
                        .extend(e.threads.iter().cloned());
                }
            }
        }
        let mut q=self.db.prepare(
            "SELECT media_id,upper(provider),external_id FROM provider_ref WHERE domain='GAME'
             UNION SELECT i.media_id,upper(s.provider),s.external_id FROM installation_source s JOIN installation i ON i.id=s.installation")?;
        for row in q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (media, provider, id) = row?;
            if let Some(g) = games.get_mut(&media) {
                // Imported hints can veto a mismatch but never establish identity.
                g.hints.entry(provider).or_default().insert(id);
            }
        }
        let mut safe = Vec::new();
        for family in families(&games) {
            if family.clear(&self.db)?
                && family
                    .builds()
                    .all(|b| self.check_volume(&b.root, Some(Path::new(&b.path))).is_ok())
                && family.stable()
            {
                safe.push(family)
            }
        }
        Ok(safe)
    }

    fn apply_copy_family(&self, family: &Family) -> Result<bool> {
        let tx = database::writer(&self.db, "group_copies")?;
        if !family.clear(&tx)? {
            return Ok(false);
        }
        let target = &family.keep.media;
        let chosen: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM active_installation WHERE media=?)",
            [target],
            |r| r.get(0),
        )?;
        for source in &family.others {
            for build in &source.builds {
                Self::group_installation(&tx, &build.id, Some(target))?;
            }
        }
        // Automatic recognition is not a choice of which build to launch.
        if !chosen {
            tx.execute("DELETE FROM active_installation WHERE media=?", [target])?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub(super) fn combine_installations(&mut self, account: &catalog::Account) -> Result<usize> {
        let mut combined = 0;
        for family in self.copy_families(account)? {
            if self.apply_copy_family(&family)? {
                combined += 1;
            }
        }
        if combined > 0 {
            self.link_desktop_account(account)?;
        }
        Ok(combined)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn game(id: &str) -> Game {
        Game {
            media: id.to_owned(),
            builds: vec![Build {
                id: format!("install-{id}"),
                root: "group".into(),
                path: format!("group/OpenGarden-{id}"),
                version: "0.9".into(),
                launcher: Some("OpenGarden.exe".into()),
                details: json!({"engine":"Ren'Py","fileIdentity":{"title":"Open Garden","source":"options.rpy config.name","conflictingTitles":[]},
                    "namespaceSource":"RPA options.rpy","namespace":"OpenGarden-1588390234","fingerprint":id}),
            }],
            ..Default::default()
        }
    }

    fn planned_pair() -> Result<(tempfile::TempDir, Library, Family)> {
        let dir = tempfile::tempdir()?;
        let library = Library::open_with_external(dir.path(), None)?;
        library.db.execute_batch(
            "INSERT INTO root VALUES('group');
             INSERT INTO scan_state(path,state) VALUES('group','complete');
             INSERT INTO media VALUES('first','Open Garden'), ('second','Open Garden');",
        )?;
        let mut keep = game("first");
        keep.refs
            .insert("F95".into(), BTreeSet::from(["101".into()]));
        let plan = Family {
            keep,
            others: vec![game("second")],
        };
        for game in std::iter::once(&plan.keep).chain(&plan.others) {
            let build = &game.builds[0];
            library.db.execute(
                "INSERT INTO installation VALUES(?1,?2,?3,?4,'Open Garden',?5,?6,1)",
                params![
                    build.id,
                    game.media,
                    build.path,
                    build.root,
                    build.version,
                    build.launcher
                ],
            )?;
            library.db.execute(
                "INSERT INTO observation VALUES(?,?)",
                params![build.id, build.details.to_string()],
            )?;
        }
        assert!(plan.clear(&library.db)?);
        Ok((dir, library, plan))
    }

    #[test]
    fn automatic_grouping_yields_to_a_part_edit_on_either_copy() -> Result<()> {
        for media in ["first", "second"] {
            for choice in [
                json!({"family":"separate","preferred":false}),
                json!({"family":"61fd298c-7350-4745-a918-11b904aebe71","preferred":false}),
                json!({"label":"Epilogue","preferred":false}),
                json!({"preferred":true}),
            ] {
                let (dir, library, plan) = planned_pair()?;
                let editing = Library::open_with_external(dir.path(), None)?;
                let id = format!("install-{media}");
                editing.choose_parts(&[serde_json::from_value(json!({
                    "installation":id,"media":media,"before":null,"after":choice
                }))?])?;
                assert!(!library.apply_copy_family(&plan)?, "{media} {choice}");
                assert_eq!(
                    library.strings("SELECT media_id FROM installation ORDER BY id", [])?,
                    ["first", "second"]
                );
                assert_eq!(
                    library.strings("SELECT installation FROM desktop_part_view", [])?,
                    [id]
                );
            }
        }
        Ok(())
    }

    #[test]
    fn automatic_grouping_rechecks_manual_separation_and_launch_preferences() -> Result<()> {
        for sql in [
            "INSERT INTO desktop_family_view VALUES('101',0)",
            "INSERT INTO preference(installation,launcher) VALUES('install-second','Bonus.exe')",
            "INSERT INTO preference(installation,version) VALUES('install-first','Episode 2')",
            "UPDATE installation SET launcher='Bonus.exe' WHERE media_id='second'",
            "INSERT INTO desktop_title VALUES('second','My Garden')",
            "INSERT INTO personal(media_id,rating) VALUES('second',9)",
            "INSERT INTO decision VALUES('install-second','first')",
            "INSERT INTO active_installation VALUES('second','install-second')",
        ] {
            let (dir, library, plan) = planned_pair()?;
            let peer = Connection::open(dir.path().join("library.sqlite3"))?;
            peer.execute(sql, [])?;
            assert!(!library.apply_copy_family(&plan)?, "{sql}");
            assert_eq!(
                library.strings("SELECT media_id FROM installation ORDER BY id", [])?,
                ["first", "second"]
            );
        }
        Ok(())
    }

    #[test]
    fn automatic_grouping_rechecks_provider_and_page_decisions() -> Result<()> {
        for edit in [
            r#"INSERT INTO desktop_link_candidate VALUES('install-second','seen','sample','{"id":"102"}','held',0)"#,
            r#"INSERT INTO f95_confirmation VALUES('install-second','seen','{"id":"102"}')"#,
            r#"INSERT INTO f95_lookup VALUES('install-second','seen','{"thread":{"id":"102"}}')"#,
            "INSERT INTO installation_source VALUES('install-second','F95','102')",
            "INSERT INTO desktop_account_media VALUES('first','different-page')",
            "INSERT INTO desktop_enrollment VALUES('first','another-tracking-record')",
        ] {
            let (dir, library, plan) = planned_pair()?;
            let peer = Connection::open(dir.path().join("library.sqlite3"))?;
            peer.execute(edit, [])?;
            assert!(!library.apply_copy_family(&plan)?, "{edit}");
            assert_eq!(
                library.strings("SELECT media_id FROM installation ORDER BY id", [])?,
                ["first", "second"]
            );
        }
        Ok(())
    }

    #[test]
    fn untouched_copies_group_once_preserving_the_existing_primary_and_undo() -> Result<()> {
        let (_dir, mut library, plan) = planned_pair()?;
        library.db.execute(
            r#"INSERT INTO f95_confirmation VALUES('install-first','seen','{"id":"101"}')"#,
            [],
        )?;
        library.set_active("install-first")?;
        assert!(library.apply_copy_family(&plan)?);
        assert!(!library.apply_copy_family(&plan)?);
        assert_eq!(
            library.strings("SELECT installation FROM active_installation", [])?,
            ["install-first"]
        );
        assert_eq!(
            library.strings("SELECT media_id FROM installation ORDER BY id", [])?,
            ["first", "first"]
        );
        library.group("install-second", None)?;
        assert_eq!(
            library.strings("SELECT media_id FROM installation ORDER BY id", [])?,
            ["first", "second"]
        );
        assert!(!library.apply_copy_family(&plan)?);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn unity_declared_copies_require_stable_package_and_credit() -> Result<()> {
        use std::fs;
        let tmp = tempfile::tempdir()?;
        let make = |id: &str, version: &str| -> Result<Game> {
            let dir = tmp.path().join(format!("Open_Garden_{version}_Windows64"));
            let data = dir.join("Open Garden_Data");
            fs::create_dir_all(&data)?;
            fs::write(dir.join("Open Garden.exe"), b"MZ-launcher")?;
            fs::write(dir.join("UnityPlayer.dll"), b"runtime")?;
            fs::write(data.join("globalgamemanagers"), version)?;
            fs::write(data.join("app.info"), "Sunrise Studio\nOpen: Garden\n")?;
            let observed = engines::detect(&dir, None)?.unwrap();
            let mut item = game(id);
            item.builds[0] = Build {
                id: id.to_owned(),
                root: tmp.path().to_string_lossy().into(),
                path: dir.to_string_lossy().into(),
                version: String::new(),
                launcher: Some("Open Garden.exe".into()),
                details: json!({"engine":observed.engine, "fileIdentity":observed.file_identity,
                    "fingerprint":engines::package_fingerprint(&observed)}),
            };
            Ok(item)
        };
        let pair = |a: &Game, b: &Game| {
            families(&BTreeMap::from([
                (a.media.clone(), a.clone()),
                (b.media.clone(), b.clone()),
            ]))
        };
        let mut a = make("first", "0244p")?;
        let mut b = make("second", "038")?;
        assert_ne!(
            a.builds[0].details["fingerprint"],
            b.builds[0].details["fingerprint"]
        );
        a.identified = true;
        a.refs
            .insert("VNDB".into(), BTreeSet::from(["v100".into()]));
        b.refs.insert("F95".into(), BTreeSet::from(["9001".into()]));
        let grouped = pair(&a, &b);
        assert_eq!(grouped.len(), 1);
        assert!(grouped[0].stable());
        assert_eq!(grouped[0].keep.media, a.media);
        for (key, value) in [
            ("creator", json!(null)),
            ("creator", json!("DefaultCompany")),
            ("creator", json!("Studio")),
            ("creator", json!("Other Studio")),
            ("title", json!("Open Garden")),
            ("source", json!("launcher stem")),
            ("conflictingTitles", json!(["Other"])),
        ] {
            let mut other = b.clone();
            other.builds[0].details["fileIdentity"][key] = value;
            assert!(pair(&a, &other).is_empty(), "{key}");
        }
        let mut other = b.clone();
        other.builds[0].path = "group/Open Garden Season 2".into();
        assert!(pair(&a, &other).is_empty());
        let mut other = b.clone();
        other
            .refs
            .insert("VNDB".into(), BTreeSet::from(["v200".into()]));
        assert!(pair(&a, &other).is_empty());
        let root = Path::new(&b.builds[0].path);
        fs::write(root.join("Open Garden_Data/globalgamemanagers"), b"039")?;
        assert!(!grouped[0].stable());
        fs::write(root.join("Open Garden_Data/globalgamemanagers"), b"038")?;
        fs::write(
            root.join("Open Garden_Data/app.info"),
            "Other Studio\nOpen: Garden\n",
        )?;
        assert!(!grouped[0].stable());
        fs::remove_file(root.join("Open Garden_Data/app.info"))?;
        let launcher_only = engines::detect(root, None)?.unwrap();
        assert!(engines::package_fingerprint(&launcher_only).is_none());
        Ok(())
    }

    #[test]
    fn shared_namespace_does_not_authorize_another_launcher_or_page() {
        let mut a = game("first");
        let mut b = game("second");
        let pair = |a: &Game, b: &Game| {
            families(&BTreeMap::from([
                (a.media.clone(), a.clone()),
                (b.media.clone(), b.clone()),
            ]))
        };
        b.builds[0].launcher = Some("AnotherStory.exe".into());
        assert!(pair(&a, &b).is_empty());
        b.builds[0].launcher = a.builds[0].launcher.clone();
        a.tracked = "a".into();
        b.tracked = "b".into();
        a.revision = 1;
        b.revision = 1;
        a.enrolled = true;
        b.enrolled = true;
        assert!(pair(&a, &b).is_empty());
        b.tracked = a.tracked.clone();
        assert!(pair(&a, &b).is_empty());
    }

    #[test]
    fn hints_veto_conflicts_but_cannot_prove_a_match() {
        let pair = |a: &Game, b: &Game| {
            families(&BTreeMap::from([
                (a.media.clone(), a.clone()),
                (b.media.clone(), b.clone()),
            ]))
            .len()
        };
        let mut a = game("first");
        let mut b = game("second");
        assert_eq!(pair(&a, &b), 1);
        a.hints.insert("F95".into(), BTreeSet::from(["42".into()]));
        b.hints.insert("F95".into(), BTreeSet::from(["76".into()]));
        assert_eq!(pair(&a, &b), 0);
        b.hints = a.hints.clone();
        b.builds[0].details["namespace"] = json!("OtherGarden-1588390234");
        assert_eq!(pair(&a, &b), 0);
        b.builds[0].details["namespace"] = json!("OpenGarden-1588390234");
        a.builds[0].details["fileIdentity"]["creator"] = json!("Sunrise Studio");
        b.builds[0].details["fileIdentity"]["creator"] = json!("Moon Studio");
        assert_eq!(pair(&a, &b), 0);
    }

    #[test]
    fn one_page_with_protected_records_keeps_both_histories_and_a_stable_card() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut library = Library::open(dir.path())?;
        library.scoped = true;
        library.db.execute_batch("INSERT INTO media VALUES('a','Open Garden'),('b','Open Garden');
            INSERT INTO installation(id,media_id,path,available) VALUES('A','a','first',1),('B','b','second',1);
            INSERT INTO desktop_account_media VALUES('a','page'),('b','page');
            INSERT INTO personal(media_id,rating) VALUES('a',9),('b',7);")?;
        let card = |id: &str, active: &str| {
            json!({"id":id,"installed":true,"installations":[active],"active":active,
            "title":"Open Garden","accountTracked":true,"accountTracking":"work","accountEntity":"page","version":active,
            "primaryChosen":false,"review":[],"seconds":7,"historical":[{"source":active}]})
        };
        let original = json!({"entries":[{"id":"A","media":"a","available":true},{"id":"B","media":"b","available":true}],
            "media":[card("b","B"),card("a","A"),{"id":"other","title":"Open Garden","accountTracked":true,"accountTracking":"separate","accountEntity":"another-page"}]});
        let mut view = original.clone();
        library_cards(&mut view);
        assert_eq!(view["media"].as_array().unwrap().len(), 2);
        let shown = &view["media"][0];
        assert_eq!(shown["id"], "a");
        assert_eq!(shown["installations"], json!(["A", "B"]));
        assert_eq!(shown["historical"].as_array().unwrap().len(), 2);
        assert_eq!(shown["seconds"], 14);
        assert_eq!(shown["primaryChosen"], false);
        assert_eq!(view["entries"], original["entries"]);
        library.set_active("A")?;
        library.set_active("B")?;
        assert_eq!(
            library.strings("SELECT installation FROM active_installation", [])?,
            vec!["B"]
        );
        let mut conflict = original.clone();
        conflict["media"][0]["identity"] =
            json!({"id":"45","local":true,"confirmed":true,"titleSource":"user"});
        conflict["media"][0]["displayTitle"] = json!("My garden");
        conflict["media"][0]["artwork"] = json!(true);
        conflict["media"][1]["identity"] =
            json!({"id":"46","confirmed":false,"titleSource":"suggestion"});
        library_cards(&mut conflict);
        assert_eq!(conflict["media"][0]["identity"]["state"], "conflict");
        assert_eq!(conflict["media"][0]["displayTitle"], "My garden");
        assert_eq!(conflict["media"][0]["artworkMedia"], "b");
        let mut after = original;
        after["media"][0]["primaryChosen"] = json!(true);
        library_cards(&mut after);
        assert_eq!(after["media"][0]["id"], "a");
        assert_eq!(after["media"][0]["active"], "B");
        assert_eq!(after["media"][0]["primaryChosen"], true);
        assert_eq!(
            library.db.query_row(
                "SELECT count(*) FROM personal WHERE rating IN (7,9)",
                [],
                |r| r.get::<_, usize>(0)
            )?,
            2
        );
        Ok(())
    }
}
