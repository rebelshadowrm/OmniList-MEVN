use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::RwLock,
};

impl Library {
    fn sync_desktop(&mut self, enroll: bool) -> Result<Value> {
        catalog::with_account(&self.home.clone(), |client, account| {
            self.fetch_companion(client, account, false)?;
            self.link_desktop_account(account)?;
            let mut added = 0;
            if enroll {
                added = self.enroll_desktop_roots(client, account)?;
                if added > 0 {
                    self.fetch_companion(client, account, false)?;
                    self.link_desktop_account(account)?;
                }
            }
            Ok(json!({"enrolled":added}))
        })
    }

    fn desktop_tracking(&self, account: &catalog::Account) -> Result<Vec<(String, u64, Value)>> {
        let mut query = self.db.prepare("SELECT resource,revision,value FROM companion_change WHERE origin=? AND account=? AND kind='tracking' AND value!='null' ORDER BY resource")?;
        let rows = query.query_map(params![account.origin.as_str(), account.id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, u64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (resource, revision, stored) = row?;
            Ok((resource, revision, serde_json::from_str(&stored)?))
        })
        .collect()
    }

    fn link_desktop_account(&mut self, account: &catalog::Account) -> Result<()> {
        let rows = self.desktop_tracking(account)?;
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM desktop_account_media", [])?;
        let mut seen = BTreeSet::new();
        for (resource, _, remote) in rows {
            let Some(entity) = remote["media"]["id"].as_str() else {
                continue;
            };
            if !seen.insert(entity.to_owned()) {
                continue;
            }
            let title = remote["media"]["title"].as_str().unwrap_or("OmniList game");
            let mut candidates = BTreeSet::new();
            {
                let mut q = tx.prepare("SELECT media FROM desktop_enrollment WHERE entity=?1
                    UNION SELECT media FROM catalog_cache WHERE origin=?2 AND entity=?3
                    UNION SELECT media FROM localgen_catalog_link WHERE origin=?2 AND entity=?3 AND media IN (SELECT media_id FROM installation)
                    UNION SELECT media FROM companion_link WHERE origin=?2 AND entity=?3 AND media IN (SELECT media_id FROM installation)")?;
                for row in q.query_map(params![resource, account.origin.as_str(), entity], |r| {
                    r.get::<_, String>(0)
                })? {
                    candidates.insert(row?);
                }
            }
            for refer in remote["media"]["externalRefs"]
                .as_array()
                .into_iter()
                .flatten()
            {
                let found:Option<String> = tx.query_row("SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=? AND external_id=?",
                    params![refer["provider"].as_str(),refer["externalId"].as_str()], |r|r.get(0)).optional()?;
                candidates.extend(found);
            }
            let candidate = if candidates.len() == 1 {
                candidates.pop_first()
            } else {
                None
            };
            let previous: Option<String> = tx
                .query_row(
                    "SELECT media FROM companion_link WHERE origin=? AND entity=?",
                    params![account.origin.as_str(), entity],
                    |r| r.get(0),
                )
                .optional()?;
            let media = candidate.or(previous).unwrap_or_else(id);
            let already_claimed: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_account_media WHERE media=?)",
                [&media],
                |r| r.get(0),
            )?;
            let media = if already_claimed { id() } else { media };
            tx.execute(
                "INSERT OR IGNORE INTO media VALUES(?,?)",
                params![media, title],
            )?;
            tx.execute("INSERT INTO companion_link VALUES(?,?,?) ON CONFLICT(origin,entity) DO UPDATE SET media=excluded.media",
                params![account.origin.as_str(),entity,media])?;
            tx.execute(
                "INSERT INTO desktop_account_media VALUES(?,?)",
                params![media, entity],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    fn desktop_overlay(&self, view: &mut Value) -> Result<()> {
        let mut lookup = BTreeMap::<String, Value>::new();
        let mut q = self.db.prepare("SELECT d.media,c.value FROM desktop_account_media d
            JOIN companion_change c ON c.kind='tracking' AND c.value!='null' AND json_extract(c.value,'$.media.id')=d.entity
            ORDER BY c.revision DESC")?;
        for row in q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (media, value) = row?;
            if let std::collections::btree_map::Entry::Vacant(entry) = lookup.entry(media) {
                entry.insert(serde_json::from_str(&value)?);
            }
        }
        let saves: BTreeSet<_> = view["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|e| {
                e["details"]["locations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|s| s["persistent"] == true)
                    || e["details"]["versionEvidence"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|s| s["source"] == "Ren'Py save JSON")
            })
            .filter_map(|e| e["media"].as_str().map(str::to_owned))
            .collect();
        for row in view["media"].as_array_mut().into_iter().flatten() {
            let id = row["id"].as_str().unwrap_or("").to_owned();
            row["savesFound"] = json!(
                saves.contains(&id)
                    || row["historical"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|s| s["evidence"]["slot"] == true
                            || s["evidence"]["persistent"] == true)
            );
            if let Some(remote) = lookup.get(&id) {
                row["accountTracked"] = json!(true);
                row["accountStatus"] = remote["status"].clone();
                if remote["media"]["title"].is_string() {
                    row["title"] = remote["media"]["title"].clone();
                }
                row["rating"] = remote["rating"].clone();
                row["accountProgress"] = remote["progress"].clone();
                row["personalState"] = json!(remote["status"]
                    .as_str()
                    .map(companion::status)
                    .unwrap_or("unstarted"));
                row["playedVersion"] = remote["playedVersion"].clone();
                row["followed"] = remote["following"].clone();
                if row["installed"] == false && row["savesFound"] == false {
                    row["review"] = json!([]);
                }
            }
        }
        Ok(())
    }

    fn enroll_desktop_roots(
        &self,
        client: &reqwest::blocking::Client,
        account: &mut catalog::Account,
    ) -> Result<usize> {
        let tracked = self.desktop_tracking(account)?;
        let linked_titles: BTreeSet<_> = tracked
            .iter()
            .filter_map(|(_, _, r)| r["media"]["title"].as_str())
            .map(metadata::identity_key)
            .collect();
        let mut query = self.db.prepare("SELECT i.media_id,m.title,max(r.provisional) FROM installation i
            JOIN desktop_root_sync r ON r.path=i.root JOIN media m ON m.id=i.media_id
            WHERE i.available=1 AND i.id NOT IN (SELECT installation FROM embedded_copy)
              AND i.media_id NOT IN (SELECT media FROM desktop_account_media UNION SELECT media FROM desktop_enrollment)
            GROUP BY i.media_id,m.title ORDER BY i.media_id")?;
        let candidates = query
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut added = 0;
        let mut exact_seen = BTreeSet::new();
        let mut title_counts = BTreeMap::new();
        for (_, title, _) in &candidates {
            *title_counts
                .entry(metadata::identity_key(title))
                .or_insert(0) += 1;
        }
        for group in candidates.chunks(25) {
            let mut lookup = vec![];
            let mut choices = BTreeMap::new();
            for (media, title, provisional) in group {
                if !catalog_resolve::display_text(title) || title.len() > 200 {
                    continue;
                }
                let mut refs = self.db.prepare("SELECT provider,external_id FROM provider_ref WHERE domain='GAME' AND media_id=? ORDER BY provider,external_id")?;
                let refs = refs
                    .query_map([media], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                    .into_iter()
                    .filter(|(provider, id)| catalog_resolve::valid_id(provider, id))
                    .collect::<Vec<_>>();
                if refs.len() > 1 {
                    continue;
                }
                let title_key = metadata::identity_key(title);
                let eligible_private = *provisional
                    && title_counts[&title_key] == 1
                    && !linked_titles.contains(&title_key)
                    && !title_key.is_empty();
                if let Some((provider, id)) = refs.first() {
                    lookup.push(json!({"key":media,"provider":provider,"providerId":id}));
                } else if eligible_private {
                    lookup.push(json!({"key":media,"title":title}));
                } else {
                    continue;
                }
                choices.insert(media.as_str(), (title, eligible_private && refs.is_empty()));
            }
            if lookup.is_empty() {
                continue;
            }
            let response = catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/catalog/resolve")?)
                    .bearer_auth(&a.access)
                    .json(&json!({"items":lookup}))
                    .send()?)
            })?;
            let mut rows = vec![];
            let mut ids = vec![];
            let items = response["items"]
                .as_array()
                .context("Invalid account catalog response")?;
            ensure!(
                items.len() == choices.len(),
                "Incomplete account catalog response"
            );
            for item in items {
                let key = item["key"].as_str().context("Missing catalog key")?;
                let (title, private) = choices.remove(key).context("Unexpected catalog key")?;
                let media = match item["state"].as_str() {
                    Some("exact") if !private => {
                        let entity =
                            catalog::entity_id(item["omniListId"].as_str().unwrap_or_default())?;
                        if !exact_seen.insert(entity.to_owned()) {
                            continue;
                        }
                        json!({"id":entity})
                    }
                    Some("unmatched") if private => {
                        json!({"kind":"GAME","title":title,"localKey":format!("desktop:{key}")})
                    }
                    _ => continue,
                };
                rows.push(json!({"media":media,"baseRevision":0,"patch":{}}));
                ids.push(key.to_owned());
            }
            if rows.is_empty() {
                continue;
            }
            let payload = json!({"existing":"skip","rows":rows});
            let key = format!("{:x}", Sha256::digest(payload.to_string()));
            let result = catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/imports")?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", &key)
                    .json(&payload)
                    .send()?)
            })?;
            for row in result["results"]
                .as_array()
                .context("Invalid account import response")?
            {
                let index = row["row"].as_u64().context("Invalid import position")? as usize;
                let media = ids.get(index).context("Unknown import position")?;
                let resource = catalog::entity_id(row["id"].as_str().unwrap_or_default())?;
                self.db.execute(
                    "INSERT OR IGNORE INTO desktop_enrollment VALUES(?,?)",
                    params![media, resource],
                )?;
                added += 1;
            }
        }
        Ok(added)
    }

    fn edit_desktop_tracking(
        &mut self,
        media: &str,
        rating: Option<f64>,
        status: Option<&str>,
        played: Option<&str>,
        following: Option<bool>,
    ) -> Result<Value> {
        let mut patch = serde_json::Map::new();
        if let Some(rating) = rating {
            ensure!(
                (0.0..=10.0).contains(&rating),
                "Rating must be between 0 and 10"
            );
            patch.insert("rating".into(), json!(rating));
        }
        if let Some(status) = status {
            ensure!(
                matches!(
                    status,
                    "unstarted" | "in_progress" | "caught_up" | "completed" | "dropped" | "on_hold"
                ),
                "Invalid play status"
            );
            patch.insert("status".into(), json!(companion::outbound_state(status)));
        }
        if let Some(played) = played.filter(|s| !s.trim().is_empty()) {
            ensure!(
                played.len() <= 120 && catalog_resolve::display_text(played),
                "Enter a plain release version"
            );
            patch.insert("lastPlayedVersion".into(), json!({"value":played}));
        }
        if let Some(following) = following {
            patch.insert("following".into(), json!(following));
        }
        ensure!(!patch.is_empty(), "No account tracking change selected");
        catalog::with_account(&self.home.clone(), |client, account| {
            let entity: String = self.db.query_row(
                "SELECT entity FROM desktop_account_media WHERE media=?",
                [media],
                |r| r.get(0),
            )?;
            let mut rows = self
                .desktop_tracking(account)?
                .into_iter()
                .filter(|(_, _, r)| r["media"]["id"] == entity);
            let (resource, revision, _) = rows.next().context("Refresh account tracking first")?;
            ensure!(
                rows.next().is_none(),
                "Account has conflicting records for this game"
            );
            let body =
                json!({"type":"tracking","id":resource,"baseRevision":revision,"patch":patch});
            let key = format!("{:x}", Sha256::digest(body.to_string()));
            catalog::authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/companion/v1/mutations")?)
                    .bearer_auth(&a.access)
                    .header("Idempotency-Key", &key)
                    .json(&body)
                    .send()?)
            })?;
            self.fetch_companion(client, account, false)?;
            self.link_desktop_account(account)?;
            Ok(json!(true))
        })
    }
}

pub const RELEASE_ORIGIN: &str = "https://omnilist-mevn.herokuapp.com";
static SCOPE: RwLock<()> = RwLock::new(());

fn owner(account: &catalog::Account) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("{}\0{}", account.origin, account.id))
    )
}

fn profile(base: &Path, owner: &str) -> PathBuf {
    base.join("profiles").join(owner)
}

pub(super) fn session_home(account: &catalog::Account, base: &Path, home: &Path) -> bool {
    base == home || profile(base, &owner(account)) == home
}

fn identity(base: &Path) -> Option<(String, String)> {
    let guard = catalog::ACCOUNT.lock().unwrap();
    let account = guard.as_ref()?;
    (account.device.as_ref()?.home == base && !account.access.is_empty())
        .then(|| (owner(account), account.generation.clone()))
}

pub fn desktop_action(
    home: &Path,
    req: Request,
    generation: &str,
    fixture: bool,
    fixture_origin: Option<&str>,
) -> Result<Value> {
    fs::create_dir_all(home)?;
    let base = directory(home)?;
    let server = fixture_origin.filter(|_| fixture).unwrap_or(RELEASE_ORIGIN);
    catalog::origin(server)?;
    match req {
        Request::DeviceStart { .. } => {
            let _lock = SCOPE.write().unwrap();
            return device_link::start(&base, server);
        }
        Request::DevicePoll { attempt } => {
            let _lock = SCOPE.write().unwrap();
            return device_link::poll(&base, &attempt);
        }
        Request::DeviceRestore => {
            let _lock = SCOPE.write().unwrap();
            return device_link::restore_for(&base, Some(server));
        }
        Request::DeviceDisconnect => {
            let _lock = SCOPE.write().unwrap();
            if let Some((_, active)) = identity(&base) {
                ensure!(
                    active == generation,
                    "Your OmniList session changed. Refresh the library."
                );
            }
            return device_link::disconnect(&base);
        }
        Request::DeviceCancel { attempt } => return Ok(device_link::cancel(&base, Some(&attempt))),
        Request::Connect { .. } | Request::Disconnect => {
            anyhow::bail!("Sign in through the OmniList website")
        }
        _ => {}
    }
    let _lock = SCOPE.read().unwrap();
    let identity = identity(&base);
    let expected = identity.as_ref().map_or("", |(_, g)| g.as_str());
    ensure!(
        generation == expected,
        "Your OmniList session changed. Refresh the library."
    );
    let account = identity.as_ref().map(|(owner, _)| owner.as_str());
    let data = profile(&base, account.unwrap_or("guest"));
    let mut library = Library::open_with_external(
        &data,
        if account.is_some() && !fixture {
            renpy::external_base()
        } else {
            None
        },
    )?;
    // A Windows profile may hold save namespaces from several accounts. Only
    // evidence matched by detection under a claimed root belongs in this view.
    library.scoped = true;
    match req {
        Request::DesktopSetup => {
            let Some(owner) = account else {
                return Ok(json!({"legacyRoots":0}));
            };
            let registry = root_registry(&base)?;
            let claimed: Option<String> = registry
                .query_row(
                    "SELECT owner FROM desktop_legacy_claim WHERE slot=1",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            let imported: bool = library.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_migration)",
                [],
                |r| r.get(0),
            )?;
            let legacy_roots = if !imported && claimed.as_deref().is_none_or(|a| a == owner) {
                original_roots(&base)?.len()
            } else {
                0
            };
            Ok(json!({"legacyRoots":legacy_roots}))
        }
        Request::DesktopAdopt {
            path,
            legacy,
            enroll,
            provisional,
        } => {
            let owner = account.context("Sign in before adding folders")?;
            adopt(
                &base,
                &mut library,
                owner,
                path.as_deref(),
                legacy,
                enroll.then_some(provisional),
            )?;
            Ok(json!(true))
        }
        Request::DesktopSync {
            generation: requested,
            scan,
            enroll,
        } => {
            ensure!(
                account.is_some() && requested == expected,
                "Your OmniList session changed. Sign in and refresh."
            );
            if scan {
                library.scan()?;
            }
            library.sync_desktop(scan || enroll)
        }
        Request::DesktopTracking {
            media,
            rating,
            status,
            played,
            following,
        } => {
            ensure!(account.is_some(), "Sign in to edit account tracking");
            library.edit_desktop_tracking(
                &media,
                rating,
                status.as_deref(),
                played.as_deref(),
                following,
            )
        }
        Request::Register { .. } => {
            anyhow::bail!("Use Add / sync results to assign a folder to your account")
        }
        Request::Library => {
            let mut view = library.library()?;
            if account.is_some() {
                library.desktop_overlay(&mut view)?;
            }
            Ok(view)
        }
        Request::LocalgenLink { media, entity } => {
            ensure!(account.is_some(), "Sign in to review a catalog link");
            library.localgen_link(server, &media, &entity)
        }
        Request::LocalgenInspect { entity } => {
            ensure!(account.is_some(), "Sign in to review a catalog link");
            localgen::inspect(server, &entity)
        }
        Request::LocalgenMatch {
            media,
            legacy_dir,
            titles,
            expected_entities,
        } => {
            ensure!(account.is_some(), "Sign in to look for catalog matches");
            library.localgen_match(
                server,
                &media,
                legacy_dir.as_deref(),
                titles,
                &expected_entities,
            )
        }
        Request::LocalgenEvidence { legacy_dir } => {
            library.localgen_evidence(server, legacy_dir.as_deref())
        }
        Request::LocalgenPreview { grades } => library.localgen_preview(server, grades),
        Request::LocalgenExport {
            path,
            digest,
            grades,
        } => library.localgen_export(server, &path, &digest, grades),
        other => library.execute(other),
    }
}

fn original_library(base: &Path) -> Result<Option<Connection>> {
    let path = base.join("library.sqlite3");
    if !path.try_exists()? {
        return Ok(None);
    }
    ordinary(&path)?;
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(15))?;
    Ok(Some(db))
}

fn table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=? AND type='table')",
        [table],
        |r| r.get(0),
    )?)
}

fn original_roots(base: &Path) -> Result<Vec<String>> {
    if let Some(db) = original_library(base)? {
        if table_exists(&db, "root")? {
            let mut q = db.prepare("SELECT path FROM root ORDER BY path")?;
            return Ok(q
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?);
        }
    }
    Ok(vec![])
}

fn root_registry(base: &Path) -> Result<Connection> {
    let path = base.join("storage-owners.sqlite3");
    if fs::symlink_metadata(&path).is_ok() {
        ordinary(&path)?;
    }
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(15))?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS desktop_root_claim(path TEXT PRIMARY KEY,owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_legacy_claim(slot INTEGER PRIMARY KEY CHECK(slot=1),owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ownership_migration(slot INTEGER PRIMARY KEY CHECK(slot=1));")?;
    if tx.execute("INSERT OR IGNORE INTO ownership_migration VALUES(1)", [])? == 1 {
        if let Some(old) = original_library(base)? {
            for (table, field) in [
                ("desktop_root_claim", "path"),
                ("desktop_legacy_claim", "slot"),
            ] {
                if table_exists(&old, table)? {
                    let mut read = old.prepare(&format!("SELECT {field},owner FROM {table}"))?;
                    let mut rows = read.query([])?;
                    let mut write = tx.prepare(&format!("INSERT INTO {table} VALUES(?,?)"))?;
                    while let Some(row) = rows.next()? {
                        write.execute(params![
                            row.get::<_, rusqlite::types::Value>(0)?,
                            row.get::<_, String>(1)?
                        ])?;
                    }
                }
            }
        }
    }
    tx.commit()?;
    Ok(db)
}

fn adopt(
    base: &Path,
    library: &mut Library,
    owner: &str,
    path: Option<&Path>,
    legacy: bool,
    enrollment: Option<bool>,
) -> Result<()> {
    use rusqlite::TransactionBehavior::Immediate;
    ensure!(
        legacy != path.is_some(),
        "Choose a folder or adopt the existing library"
    );
    let old = original_roots(base)?;
    let mut registry = root_registry(base)?;
    let registry_tx = registry.transaction_with_behavior(Immediate)?;
    let roots = if legacy {
        let imported: bool =
            library
                .db
                .query_row("SELECT EXISTS(SELECT 1 FROM desktop_migration)", [], |r| {
                    r.get(0)
                })?;
        ensure!(!imported, "The earlier library was already adopted");
        let prior: Option<String> = registry_tx
            .query_row(
                "SELECT owner FROM desktop_legacy_claim WHERE slot=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(
            prior.as_deref().is_none_or(|a| a == owner),
            "The original folders belong to another account"
        );
        ensure!(!old.is_empty(), "There are no existing roots to adopt");
        old.clone()
    } else {
        let path = directory(path.context("Choose a folder")?)?;
        ensure!(
            !path.starts_with(base) && !base.starts_with(&path),
            "Choose a folder outside application data"
        );
        vec![path_text(&path)?.into()]
    };
    let mut stmt = registry_tx.prepare("SELECT path, owner FROM desktop_root_claim")?;
    let claims = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let overlaps = |a: &str, b: &str| {
        let a = reconcile::path_key(a);
        let b = reconcile::path_key(b);
        Path::new(&a).starts_with(Path::new(&b)) || Path::new(&b).starts_with(Path::new(&a))
    };
    for path in &roots {
        ensure!(
            !claims.iter().any(|(other, account)| overlaps(path, other)
                && (account != owner || reconcile::path_key(path) != reconcile::path_key(other))),
            "This root overlaps an already assigned folder"
        );
        ensure!(
            legacy
                || !old.iter().any(|other| overlaps(path, other)
                    && !claims.iter().any(|(p, a)| p == other && a == owner)),
            "That folder belongs to the original library. Adopt existing roots explicitly."
        );
        registry_tx.execute(
            "INSERT OR IGNORE INTO desktop_root_claim VALUES(?,?)",
            params![path, owner],
        )?;
    }
    if legacy {
        registry_tx.execute(
            "INSERT OR IGNORE INTO desktop_legacy_claim VALUES(1,?)",
            [owner],
        )?;
    }
    // Reserve ownership before copying. If the copy is interrupted, only that
    // account can retry and the migration marker is set after the copy.
    registry_tx.commit()?;
    if legacy {
        library.import_legacy(base)?;
    } else {
        library.execute(Request::Register {
            path: PathBuf::from(&roots[0]),
        })?;
    }
    let tx = library.db.transaction()?;
    if let Some(provisional) = enrollment {
        for path in roots {
            tx.execute(
                "INSERT OR IGNORE INTO desktop_root_sync VALUES(?,?)",
                params![path, provisional],
            )?;
        }
    }
    if legacy {
        tx.execute("INSERT OR IGNORE INTO desktop_migration VALUES(1)", [])?;
    }
    tx.commit()?;
    Ok(())
}

impl Library {
    fn import_legacy(&mut self, base: &Path) -> Result<()> {
        let copy = tempfile::tempdir_in(base)?;
        let original = copy.path().join("library.sqlite3");
        original_library(base)?
            .context("The original library is unavailable")?
            .execute("VACUUM INTO ?", [path_text(&original)?])?;
        // Apply schema additions to the private copy, including older prototypes.
        Connection::open(&original)?.execute_batch(include_str!("schema.sql"))?;
        self.db
            .execute("ATTACH DATABASE ? AS legacy", [path_text(&original)?])?;
        let result = (|| -> Result<()> {
            let tx = self.db.transaction()?;
            // Device sessions, account caches, sync plans and queues stay behind.
            for table in [
                "root",
                "media",
                "installation",
                "provider_ref",
                "version_seen",
                "save_location",
                "snapshot",
                "personal",
                "launch",
                "source_candidate",
                "decision",
                "observation",
                "manual_save",
                "preference",
                "session",
                "managed",
                "retained",
                "discovery_origin",
                "embedded_copy",
                "grouping",
                "active_installation",
                "root_settings",
                "excluded_path",
                "scan_state",
                "media_details",
                "historical_save",
                "artwork",
                "storage_measure",
                "published_release",
                "progress_record",
                "backup_setting",
                "snapshot_store",
                "snapshot_owner",
                "removal",
                "removed_installation",
                "import_evidence",
                "installation_source",
                "review_note",
                "localgen_catalog_link",
            ] {
                tx.execute(
                    &format!("INSERT OR IGNORE INTO main.{table} SELECT * FROM legacy.{table}"),
                    [],
                )?;
            }
            tx.execute(
                "INSERT OR IGNORE INTO snapshot_store SELECT id,? FROM legacy.snapshot",
                [path_text(base)?],
            )?;
            tx.commit()?;
            Ok(())
        })();
        self.db.execute_batch("DETACH DATABASE legacy")?;
        result
    }
}
