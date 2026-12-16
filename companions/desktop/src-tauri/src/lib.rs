mod browser_inbox;
mod catalog;
mod catalog_resolve;
mod cleanup;
mod companion;
mod desktop_scope;
mod device_link;
mod engines;
mod everything;
mod library_review;
mod lifecycle;
mod localgen;
mod localgen_match;
mod metadata;
mod organization;
mod play_evidence;
mod preservation;
mod reconcile;
mod renpy;
mod sessions;
mod storage_review;
mod sync;
mod version_audit;
use anyhow::{ensure, Context, Result};
pub use desktop_scope::{desktop_action, RELEASE_ORIGIN};
pub use device_link::verification_uri;
use renpy::{directory, ordinary, path_text};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use walkdir::WalkDir;

pub fn default_home() -> Result<PathBuf> {
    Ok(dirs::data_local_dir()
        .context("No local data directory")?
        .join("OmniListDesktop"))
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Register {
        path: PathBuf,
    },
    Scan,
    ScanRoot {
        path: PathBuf,
    },
    ScanStatus,
    CancelScan,
    Discover {
        path: Option<PathBuf>,
    },
    DiscoverEverything {
        helper: Option<PathBuf>,
        path: PathBuf,
    },
    EverythingStatus {
        helper: Option<PathBuf>,
    },
    SaveHistory,
    KeepHistory {
        path: PathBuf,
        title: String,
    },
    AttachHistory {
        path: PathBuf,
        media: String,
    },
    RootSettings {
        path: PathBuf,
        name: String,
        role: String,
    },
    SetExcluded {
        path: PathBuf,
        excluded: bool,
    },
    Storage,
    StorageReview {
        current: String,
        incoming: String,
        destination: Option<PathBuf>,
        verify_duplicate: bool,
        policy: storage_review::Policy,
    },
    MeasureStorage {
        path: PathBuf,
    },
    Artwork {
        media: String,
        path: PathBuf,
    },
    ArtworkData {
        media: String,
    },
    CatalogArtwork {
        media: String,
    },
    Unlink {
        installation: String,
    },
    SetActive {
        installation: String,
    },
    LocalReplacement {
        installation: String,
        preview: bool,
        expected: Option<Value>,
    },
    Organize {
        media: String,
        aliases: Vec<String>,
        tags: Vec<String>,
        collection: String,
        category: String,
        rating: Option<f64>,
    },
    CatalogSearch {
        origin: String,
        query: String,
    },
    CatalogResolve {
        origin: String,
        items: Vec<catalog_resolve::ResolveItem>,
    },
    WrapperPreview {
        canonical_title: String,
        omni_list_id: String,
        #[serde(default)]
        provider_aliases: Vec<catalog_resolve::Alias>,
    },
    CatalogLink {
        origin: String,
        media: String,
        entity: String,
    },
    FollowSource {
        provider: String,
        external_id: String,
        media: Option<String>,
    },
    CatalogRefresh {
        media: String,
    },
    LocalgenPreview {
        #[serde(default)]
        grades: bool,
    },
    LocalgenExport {
        path: PathBuf,
        digest: String,
        #[serde(default)]
        grades: bool,
    },
    LocalgenLink {
        media: String,
        entity: String,
    },
    LocalgenInspect {
        entity: String,
    },
    LocalgenMatch {
        media: Vec<String>,
        legacy_dir: Option<PathBuf>,
        #[serde(default)]
        titles: bool,
        #[serde(default)]
        expected_entities: std::collections::BTreeMap<String, String>,
    },
    LocalgenEvidence {
        legacy_dir: Option<PathBuf>,
    },
    PlayPreview {
        #[serde(default)]
        offset: u32,
        #[serde(default)]
        suggest: bool,
    },
    Connect {
        origin: String,
        email: String,
        password: String,
    },
    Disconnect,
    DeviceStart {
        origin: String,
    },
    DevicePoll {
        attempt: String,
    },
    DeviceCancel {
        attempt: String,
    },
    DeviceRestore,
    DeviceDisconnect,
    DesktopSync {
        generation: String,
        scan: bool,
        #[serde(default)]
        enroll: bool,
    },
    DesktopAdopt {
        path: Option<PathBuf>,
        legacy: bool,
        #[serde(default)]
        enroll: bool,
        provisional: bool,
    },
    DesktopSetup,
    DesktopTracking {
        media: String,
        rating: Option<f64>,
        status: Option<String>,
        played: Option<String>,
        following: Option<bool>,
    },
    AccountPull {
        media: String,
    },
    AccountPush {
        media: String,
        rating: Option<f64>,
    },
    Progress {
        media: String,
        state: String,
        played_version: Option<String>,
        followed: bool,
    },
    SaveBackupRoot {
        path: Option<PathBuf>,
    },
    SaveInventory,
    BackupHistorical {
        media: String,
    },
    ImportSnapshot {
        path: PathBuf,
        media: String,
    },
    RecoverFiles {
        snapshot: String,
        mode: String,
        target: Option<PathBuf>,
        preview: bool,
    },
    CleanupCandidates,
    RemovalPreview {
        selections: Vec<cleanup::Selection>,
    },
    Quarantine {
        selections: Vec<cleanup::Selection>,
        approved: bool,
        acknowledge: bool,
    },
    RemovalHistory,
    FinishRemoval {
        id: String,
        purge: bool,
        confirmation: String,
    },
    InspectImport {
        path: PathBuf,
        rules: Vec<reconcile::Rule>,
    },
    ImportQueue,
    ImportBrowser {
        path: PathBuf,
        preview: bool,
    },
    BrowserInbox,
    LibraryReview {
        localgen: Option<PathBuf>,
        grade_seeds: bool,
    },
    RefreshReviewAccount,
    ReviewNote {
        media: String,
        note: String,
    },
    BrowserDecision {
        provider: String,
        external_id: String,
        decision: String,
        media: Option<String>,
    },
    ApplyImport {
        path: PathBuf,
        rules: Vec<reconcile::Rule>,
        digest: String,
        approved: bool,
    },
    MatchGroups,
    GroupBatch {
        media: String,
        installations: Vec<String>,
        approved: bool,
    },
    CompanionPreview {
        reset: bool,
    },
    CompanionApply {
        plan: String,
        entities: Vec<String>,
        direction: String,
        publish_collections: bool,
    },
    SyncPreview,
    SyncApply {
        plan: String,
        entities: Vec<String>,
        direction: String,
    },
    Library,
    Detect {
        path: PathBuf,
    },
    VersionAudit {
        path: PathBuf,
        #[serde(default)]
        packaged_only: bool,
    },
    Link {
        installation: String,
        media: String,
    },
    Dismiss {
        installation: String,
        media: String,
    },
    Backup {
        installation: String,
    },
    Verify {
        snapshot: String,
    },
    Preview {
        snapshot: String,
    },
    Restore {
        snapshot: String,
    },
    Launch {
        installation: String,
        #[serde(default)]
        wait: bool,
    },
    Compatibility {
        path: PathBuf,
    },
    AddSave {
        installation: String,
        path: PathBuf,
    },
    RemoveSave {
        installation: String,
        path: PathBuf,
    },
    Configure {
        installation: String,
        launcher: Option<PathBuf>,
        title: Option<String>,
        version: Option<String>,
        post_backup: Option<bool>,
    },
    Plan {
        installation: String,
        root: PathBuf,
        source: Option<PathBuf>,
    },
    Stage {
        installation: String,
        root: PathBuf,
        source: Option<PathBuf>,
    },
    Review {
        operation: String,
    },
    Activate {
        operation: String,
    },
    CleanupPreview {
        operation: String,
    },
    RevealRetained {
        operation: String,
    },
    Rollback {
        operation: String,
    },
    Abandon {
        operation: String,
    },
    Reassociate {
        installation: String,
        discovered: String,
    },
    AcknowledgeExit {
        session: String,
    },
    Diagnostics,
}
pub struct Library {
    db: Connection,
    home: PathBuf,
    external: Option<PathBuf>,
    scoped: bool,
}
impl Library {
    pub fn open(home: &Path) -> Result<Self> {
        Self::open_with_external(home, renpy::external_base())
    }
    #[cfg(all(windows, feature = "updater-pilot"))]
    pub fn open_updater_fixture(home: &Path) -> Result<Self> {
        Self::open_with_external(home, None)
    }
    /// Open a library with an explicitly selected external Ren’Py save base.
    pub fn open_with_external(home: &Path, external: Option<PathBuf>) -> Result<Self> {
        fs::create_dir_all(home)?;
        let home = directory(home)?;
        let db = Connection::open(home.join("library.sqlite3"))?;
        db.busy_timeout(Duration::from_secs(15))?;
        db.execute_batch(include_str!("schema.sql"))?;
        Ok(Self {
            db,
            home,
            external,
            scoped: false,
        })
    }
    fn strings(&self, sql: &str, arg: impl rusqlite::Params) -> Result<Vec<String>> {
        let mut q = self.db.prepare_cached(sql)?;
        let rows = q
            .query_map(arg, |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }
    pub fn execute(&mut self, req: Request) -> Result<Value> {
        match req {
            Request::Register { path } => {
                let path = directory(&path)?;
                ensure!(
                    !path.starts_with(&self.home) && !self.home.starts_with(&path),
                    "Library and app data must be separate directories"
                );
                for root in self.strings("SELECT path FROM root", [])? {
                    let r = Path::new(&root);
                    if r == path {
                        return Ok(json!(path));
                    }
                    ensure!(
                        !r.starts_with(&path) && !path.starts_with(r),
                        "Root overlaps a registered root"
                    );
                }
                self.db
                    .execute("INSERT INTO root VALUES(?)", [path_text(&path)?])?;
                Ok(json!(path))
            }
            Request::Scan => self.scan(),
            Request::ScanRoot { path } => self.scan_roots(Some(&directory(&path)?)),
            Request::ScanStatus => Ok(organization::scan_status(&self.home)),
            Request::CancelScan => Ok(organization::cancel_scan(&self.home)),
            Request::Discover { path } => self.discover(path.as_deref()),
            Request::DiscoverEverything { helper, path } => {
                self.discover_everything(helper.as_deref(), &path)
            }
            Request::EverythingStatus { helper } => Ok(everything::status(
                &helper.unwrap_or_else(|| self.home.join("tools/es.exe")),
            )),
            Request::SaveHistory => self.history_saves(),
            Request::KeepHistory { path, title } => self.keep_history(&path, &title),
            Request::AttachHistory { path, media } => self.attach_history(&path, &media),
            Request::RootSettings { path, name, role } => self.root_settings(&path, &name, &role),
            Request::SetExcluded { path, excluded } => self.set_excluded(&path, excluded),
            Request::Storage => self.storage(),
            Request::StorageReview {
                current,
                incoming,
                destination,
                verify_duplicate,
                policy,
            } => self.storage_review(
                &current,
                &incoming,
                destination.as_deref(),
                verify_duplicate,
                policy,
            ),
            Request::MeasureStorage { path } => self.measure_storage(&path),
            Request::Artwork { media, path } => self.artwork(&media, &path),
            Request::ArtworkData { media } => self.artwork_data(&media),
            Request::CatalogArtwork { media } => self.catalog_artwork(&media),
            Request::Unlink { installation } => self.group(&installation, None),
            Request::SetActive { installation } => self.set_active(&installation),
            Request::LocalReplacement {
                installation,
                preview,
                expected,
            } => self.local_replacement(&installation, preview, expected.as_ref()),
            Request::Organize {
                media,
                aliases,
                tags,
                collection,
                category,
                rating,
            } => self.organize(&media, aliases, tags, collection, category, rating),
            Request::CatalogSearch { origin, query } => catalog::search(&origin, &query),
            Request::CatalogResolve { origin, items } => {
                catalog_resolve::resolve(&self.home, &origin, &items)
            }
            Request::WrapperPreview {
                canonical_title,
                omni_list_id,
                provider_aliases,
            } => catalog_resolve::wrapper(&canonical_title, &omni_list_id, &provider_aliases),
            Request::CatalogLink {
                origin,
                media,
                entity,
            } => self.catalog_link(&origin, &media, &entity),
            Request::FollowSource {
                provider,
                external_id,
                media,
            } => self.follow_source(&provider, &external_id, media.as_deref()),
            Request::CatalogRefresh { media } => self.catalog_refresh(&media),
            Request::LocalgenPreview { grades } => self.localgen_preview(RELEASE_ORIGIN, grades),
            Request::LocalgenExport {
                path,
                digest,
                grades,
            } => self.localgen_export(RELEASE_ORIGIN, &path, &digest, grades),
            Request::LocalgenLink { media, entity } => {
                self.localgen_link(RELEASE_ORIGIN, &media, &entity)
            }
            Request::LocalgenInspect { entity } => localgen::inspect(RELEASE_ORIGIN, &entity),
            Request::LocalgenMatch { .. } => {
                anyhow::bail!("Use a signed-in Desktop session for batch matching")
            }
            Request::LocalgenEvidence { legacy_dir } => {
                self.localgen_evidence(RELEASE_ORIGIN, legacy_dir.as_deref())
            }
            Request::PlayPreview { offset, suggest } => self.play_preview(offset, suggest),
            Request::Connect {
                origin,
                email,
                password,
            } => catalog::connect(&origin, email, password),
            Request::Disconnect => catalog::disconnect(),
            Request::DeviceStart { origin } => device_link::start(&self.home, &origin),
            Request::DevicePoll { attempt } => device_link::poll(&self.home, &attempt),
            Request::DeviceCancel { attempt } => {
                Ok(device_link::cancel(&self.home, Some(&attempt)))
            }
            Request::DeviceRestore => device_link::restore(&self.home),
            Request::DeviceDisconnect => device_link::disconnect(&self.home),
            Request::DesktopSync { .. }
            | Request::DesktopAdopt { .. }
            | Request::DesktopSetup
            | Request::DesktopTracking { .. } => anyhow::bail!("Use the signed-in Desktop window"),
            Request::AccountPull { media } => self.account(&media, None),
            Request::AccountPush { media, rating } => self.account(&media, Some(rating)),
            Request::VersionAudit {
                path,
                packaged_only,
            } => {
                let path = directory(&path)?;
                if packaged_only {
                    return Ok(version_audit::packaged_receipt(&path));
                }
                let d = renpy::detect(&path, self.external.as_deref())?
                    .context("No Ren'Py installation")?;
                let mut audit = version_audit::evidence(&path)?;
                audit["installed"] = json!(d.version);
                audit["source"] = json!(d.version_source);
                audit["confidence"] = json!(d.version_confidence);
                audit["titleSource"] = json!(d.title_source);
                audit["historical"] = json!(d
                    .version_evidence
                    .into_iter()
                    .filter(|v| v["confidence"] == "historical")
                    .collect::<Vec<_>>());
                Ok(audit)
            }
            Request::Detect { path } => {
                let d = engines::detect(&directory(&path)?, self.external.as_deref())?;
                Ok(d.map_or(Value::Null,|d|json!({"engine":d.engine,"title":d.title,"version":d.version,"launcher":d.launcher,"saves":d.saves,"coverage":d.coverage,"locations":d.evidence,"launchers":d.launchers,"titleSource":d.title_source})))
            }
            Request::Compatibility { path } => {
                let path = directory(&path)?;
                let d = renpy::detect(&path, self.external.as_deref())?
                    .context("No supported layout")?;
                Ok(
                    json!({"layout":if path.ends_with("Contents/Resources/autorun"){"app bundle"}else{"directory"},"looseOptions":path.join("game/options.rpy").is_file(),"compiledOptions":path.join("game/options.rpyc").is_file(),"archives":fs::read_dir(path.join("game"))?.filter_map(Result::ok).filter(|f|f.path().extension().is_some_and(|e|e=="rpa")).count(),"titleSource":d.title_source,"knownVersion":d.version.is_some(),"launcherCandidates":d.launchers.len(),"selectedLauncher":d.launcher.is_some(),"saveSources":d.evidence.iter().map(|e|e.provenance).collect::<Vec<_>>(),"manualSuggestions":d.suggestions.len(),"versionSource":d.version_source,"persistentLocations":d.evidence.iter().filter(|e|e.persistent).count(),"coverage":d.coverage}),
                )
            }
            Request::AddSave { installation, path } => {
                let path = directory(&path)?;
                ensure!(
                    !path.starts_with(&self.home) && !self.home.starts_with(&path),
                    "Save directory overlaps app data"
                );
                self.db.execute(
                    "INSERT OR IGNORE INTO manual_save VALUES(?,?)",
                    params![installation, path_text(&path)?],
                )?;
                Ok(json!(true))
            }
            Request::RemoveSave { installation, path } => {
                self.db.execute(
                    "DELETE FROM manual_save WHERE installation=? AND path=?",
                    params![installation, path_text(&path)?],
                )?;
                Ok(json!(true))
            }
            Request::Configure {
                installation,
                launcher,
                title,
                version,
                post_backup,
            } => {
                let tx = self.db.transaction()?;
                tx.execute(
                    "INSERT OR IGNORE INTO preference(installation) VALUES(?)",
                    [&installation],
                )?;
                if let Some(path) = launcher {
                    let details: String = tx.query_row(
                        "SELECT details FROM observation WHERE installation=?",
                        [&installation],
                        |r| r.get(0),
                    )?;
                    ordinary(&path)?;
                    let path = path.canonicalize()?;
                    let details: Value = serde_json::from_str(&details)?;
                    ensure!(
                        details["launchers"]
                            .as_array()
                            .is_some_and(|l| l.contains(&json!(path))),
                        "Choose one of the detected launchers"
                    );
                    tx.execute(
                        "UPDATE preference SET launcher=? WHERE installation=?",
                        params![path_text(&path)?, installation],
                    )?;
                }
                if let Some(value) = title {
                    ensure!(!value.trim().is_empty(), "Empty title");
                    tx.execute("UPDATE media SET title=? WHERE id=(SELECT media_id FROM installation WHERE id=?)",params![value,installation])?;
                }
                if let Some(value) = version {
                    if !value.is_empty() {
                        tx.execute(
                            "INSERT OR IGNORE INTO version_seen(installation,version) VALUES(?,?)",
                            params![installation, value],
                        )?;
                    }
                    tx.execute(
                        "UPDATE preference SET version=nullif(?,'') WHERE installation=?",
                        params![value, installation],
                    )?;
                }
                if let Some(value) = post_backup {
                    tx.execute(
                        "UPDATE preference SET post_backup=? WHERE installation=?",
                        params![value, installation],
                    )?;
                }
                tx.commit()?;
                Ok(json!(true))
            }
            Request::Plan {
                installation,
                root,
                source,
            } => self.plan(&installation, &root, source.as_deref()),
            Request::Stage {
                installation,
                root,
                source,
            } => self.stage(&installation, &root, source.as_deref()),
            Request::Review { operation } => self.review(&operation),
            Request::Activate { operation } => self.switch(&operation, false),
            Request::CleanupPreview { operation } => self.review_cleanup(&operation, false),
            Request::RevealRetained { operation } => self.review_cleanup(&operation, true),
            Request::Rollback { operation } => self.switch(&operation, true),
            Request::Abandon { operation } => {
                ensure!(self.db.execute("UPDATE managed SET status='abandoned' WHERE id=? AND status IN ('staging','ready','failed')",[operation])?==1,"Operation already active or closed");
                Ok(json!(true))
            }
            Request::Reassociate {
                installation,
                discovered,
            } => self.reassociate(&installation, &discovered),
            Request::Progress {
                media,
                state,
                played_version,
                followed,
            } => self.progress(&media, &state, played_version.as_deref(), followed),
            Request::SaveBackupRoot { path } => self.save_backup_root(path.as_deref()),
            Request::SaveInventory => self.save_inventory(),
            Request::BackupHistorical { media } => self.backup_historical(&media),
            Request::ImportSnapshot { path, media } => self.import_snapshot(&path, &media),
            Request::RecoverFiles {
                snapshot,
                mode,
                target,
                preview,
            } => self.recover_files(&snapshot, &mode, target.as_deref(), preview),
            Request::CleanupCandidates => self.cleanup_candidates(),
            Request::RemovalPreview { selections } => self.removal_preview(&selections),
            Request::Quarantine {
                selections,
                approved,
                acknowledge,
            } => self.quarantine(&selections, approved, acknowledge),
            Request::RemovalHistory => self.removal_history(),
            Request::FinishRemoval {
                id,
                purge,
                confirmation,
            } => self.finish_removal(&id, purge, &confirmation),
            Request::InspectImport { path, rules } => {
                self.reconciliation_import(&path, &rules, None)
            }
            Request::ApplyImport {
                path,
                rules,
                digest,
                approved,
            } => {
                ensure!(approved, "Confirm the reconciliation preview");
                self.reconciliation_import(&path, &rules, Some(&digest))
            }
            Request::ImportQueue => self.import_queue(),
            Request::ImportBrowser { path, preview } => self.import_browser(&path, preview),
            Request::BrowserInbox => self.browser_inbox(),
            Request::LibraryReview {
                localgen,
                grade_seeds,
            } => self.library_review(localgen.as_deref(), grade_seeds),
            Request::RefreshReviewAccount => self.refresh_review_account(),
            Request::ReviewNote { media, note } => self.review_note(&media, &note),
            Request::BrowserDecision {
                provider,
                external_id,
                decision,
                media,
            } => self.browser_decision(&provider, &external_id, &decision, media.as_deref()),
            Request::MatchGroups => self.matching_groups(),
            Request::GroupBatch {
                media,
                installations,
                approved,
            } => {
                ensure!(
                    approved && !installations.is_empty() && installations.len() <= 100,
                    "Confirm 1 to 100 installations for this game"
                );
                let mut rows = vec![];
                for installation in installations {
                    let result = self.group(&installation, Some(&media));
                    rows.push(json!({"installation":installation,"error":result.err().map(|e|e.to_string())}));
                }
                Ok(json!({"rows":rows}))
            }
            Request::CompanionPreview { reset } => self.companion_preview(reset),
            Request::CompanionApply {
                plan,
                entities,
                direction,
                publish_collections,
            } => self.companion_apply(&plan, &entities, &direction, publish_collections),
            Request::SyncPreview => self.sync_preview(),
            Request::SyncApply {
                plan,
                entities,
                direction,
            } => self.sync_apply(&plan, &entities, &direction),
            Request::Library => self.library(),
            Request::AcknowledgeExit { session } => {
                self.reconcile_observers()?;
                ensure!(self.db.execute("UPDATE session SET state='closed by user; end unobserved' WHERE id=? AND state IN ('observer lost','launcher ended; game exit unknown')",[session])?==1,"Only an unobserved exit can be acknowledged");
                Ok(json!(true))
            }
            Request::Diagnostics => {
                let counts = self.db.query_row(
                    "SELECT (SELECT count(*) FROM root), count(*), coalesce(sum(available),0),
                    (SELECT count(*) FROM save_location), (SELECT count(*) FROM snapshot)
                    FROM installation",
                    [],
                    |r| {
                        Ok([
                            r.get::<_, i64>(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                        ])
                    },
                )?;
                Ok(
                    json!({"appVersion":env!("CARGO_PKG_VERSION"),"os":std::env::consts::OS,
                    "roots":counts[0],"installations":counts[1],"available":counts[2],
                    "saveLocations":counts[3],"snapshots":counts[4],
                    "databaseCheck":self.strings("PRAGMA quick_check",[])?}),
                )
            }
            Request::Dismiss {
                installation,
                media,
            } => {
                self.db.execute(
                    "INSERT OR IGNORE INTO decision VALUES(?,?)",
                    params![installation, media],
                )?;
                Ok(json!(true))
            }
            Request::Link {
                installation,
                media,
            } => self.group(&installation, Some(&media)),
            Request::Backup { installation } => self.backup(&installation),
            Request::Verify { snapshot } => self.check_snapshot(&snapshot, false, false),
            Request::Preview { snapshot } => self.check_snapshot(&snapshot, true, false),
            Request::Restore { snapshot } => self.check_snapshot(&snapshot, true, true),
            Request::Launch { installation, wait } => self.launch(&installation, wait),
        }
    }
    fn scan(&mut self) -> Result<Value> {
        self.scan_roots(None)
    }
    fn scan_roots(&mut self, only: Option<&Path>) -> Result<Value> {
        let _job = organization::ScanJob::begin(&self.home)?;
        let roots = self.strings("SELECT path FROM root ORDER BY path", [])?;
        if let Some(path) = only {
            ensure!(
                roots.iter().any(|r| Path::new(r) == path),
                "Choose a registered root"
            );
        }
        let excluded: Vec<PathBuf> = self
            .strings("SELECT path FROM excluded_path", [])?
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let mut visited = 0;
        let mut cancelled = false;
        let mut warnings = vec![];
        let mut count = 0;
        for root in roots
            .into_iter()
            .filter(|r| only.is_none_or(|p| p == Path::new(r)))
        {
            organization::progress(&self.home, &root, visited, count);
            let previous = count;
            let tx = self
                .db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let mut q=tx.prepare("SELECT path FROM retained UNION SELECT container FROM managed WHERE status NOT IN ('active') AND container NOT IN (SELECT container FROM managed m JOIN installation i ON i.path=m.destination)")?;
            let mut skip = q
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .map(PathBuf::from)
                .collect::<std::collections::HashSet<_>>();
            drop(q);
            let mut seen = vec![];
            let mut complete = true;
            if let Err(e) = directory(Path::new(&root)) {
                warnings.push(format!("{root}: {e}"));
                tx.execute(
                    "INSERT OR REPLACE INTO scan_state(path,state) VALUES(?,'offline')",
                    [&root],
                )?;
                tx.execute("UPDATE installation SET available=0 WHERE root=?", [&root])?;
                tx.commit()?;
                continue;
            }
            let mut walk = WalkDir::new(&root)
                .follow_root_links(false)
                .follow_links(false)
                .into_iter();
            while let Some(entry) = walk.next() {
                if organization::cancelled(&self.home) {
                    cancelled = true;
                    break;
                }
                visited += 1;
                if visited % 128 == 0 {
                    organization::progress(&self.home, &root, visited, count);
                }
                let e = match entry {
                    Ok(e) => e,
                    Err(e) => {
                        warnings.push(e.to_string());
                        complete = false;
                        continue;
                    }
                };
                if !e.file_type().is_dir() {
                    continue;
                }
                let p = e.path();
                if p.file_name()
                    .is_some_and(|name| name == ".omnilist-cleanup")
                    || skip.contains(p)
                    || excluded.iter().any(|x| p.starts_with(x))
                    || ordinary(p).is_err()
                {
                    walk.skip_current_dir();
                    continue;
                }
                let d = match engines::detect(p, self.external.as_deref()) {
                    Ok(Some(d)) => d,
                    Ok(None) => continue,
                    Err(e) => {
                        warnings.push(format!("{}: {e}", p.display()));
                        complete = false;
                        continue;
                    }
                };
                let path = path_text(p)?;
                if let Some(parent) = renpy::embedded_parent(p, &d) {
                    let package: Option<String> = tx
                        .query_row(
                            "SELECT id FROM installation WHERE path=? AND available=1",
                            [path_text(&parent)?],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(package) = package {
                        tx.execute("INSERT OR REPLACE INTO embedded_copy SELECT id,? FROM installation WHERE path=?",params![package,path])?;
                        tx.execute("UPDATE installation SET available=0 WHERE path=?", [path])?;
                        walk.skip_current_dir();
                        continue;
                    }
                }
                let mut prior=tx.prepare_cached("SELECT i.id,i.title,json_extract(o.details,'$.fingerprint') FROM installation i LEFT JOIN observation o ON o.installation=i.id WHERE i.path=? AND coalesce(json_extract(o.details,'$.engine'),'Ren''Py')=? ORDER BY i.available DESC,i.rowid DESC")?;
                let scanned = prior.query_map(params![path, d.engine], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })?;
                let mut old = None;
                for row in scanned {
                    let (id, title, signature) = row?;
                    if title == d.title
                        || (signature.is_some() && signature == d.fingerprint)
                        || (signature.is_none()
                            && metadata::package(&title).is_some_and(|(base, _)| {
                                metadata::identity_key(&base) == metadata::identity_key(&d.title)
                            }))
                    {
                        old = Some(id);
                        break;
                    }
                }
                drop(prior);
                tx.execute("UPDATE installation SET available=0 WHERE path=?", [path])?;
                let inst = if let Some(i) = old {
                    i
                } else {
                    let m = id();
                    let i = id();
                    tx.execute("INSERT INTO media VALUES(?,?)", params![m, d.title])?;
                    tx.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES(?,?,?,?,?,0)",params![i,m,path,root,d.title])?;
                    tx.execute("INSERT INTO discovery_origin VALUES(?,?)", params![i, m])?;
                    i
                };
                tx.execute("DELETE FROM embedded_copy WHERE installation=?", [&inst])?;
                tx.execute(
                    "UPDATE installation SET available=1,title=?,version=?,launcher=? WHERE id=?",
                    params![
                        d.title,
                        d.version,
                        d.launcher.as_deref().map(path_text).transpose()?,
                        inst
                    ],
                )?;
                Self::observe(&tx, &inst, &d)?;
                for child in ["game", "lib", "renpy"] {
                    skip.insert(p.join(child));
                }
                if d.engine == "Electron" {
                    skip.insert(p.join("resources"));
                }
                seen.push(inst);
                count += 1;
            }
            if cancelled {
                count = previous;
                break;
            }
            if complete {
                tx.execute_batch(
                    "CREATE TEMP TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY); DELETE FROM seen;",
                )?;
                for i in seen {
                    tx.execute("INSERT INTO seen VALUES(?)", [i])?;
                }
                tx.execute("UPDATE installation SET available=0 WHERE root=? AND id NOT IN (SELECT id FROM seen)",[&root])?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO scan_state(path,state) VALUES(?,?)",
                params![root, if complete { "complete" } else { "partial" }],
            )?;
            tx.commit()?;
        }
        Ok(json!({"detected":count,"visited":visited,"cancelled":cancelled,"warnings":warnings}))
    }
    fn observe(db: &Connection, i: &str, d: &renpy::Detection) -> Result<()> {
        if let Some(v) = &d.version {
            db.execute(
                "INSERT OR IGNORE INTO version_seen(installation,version) VALUES(?,?)",
                params![i, v],
            )?;
        }
        db.execute("DELETE FROM save_location WHERE installation=?", [i])?;
        for p in &d.saves {
            db.execute(
                "INSERT INTO save_location VALUES(?,?)",
                params![i, path_text(p)?],
            )?;
        }
        let details = json!({"engine":d.engine,"locations":d.evidence,"coverage":d.coverage,"launchers":d.launchers,"titleSource":d.title_source,"saveSuggestions":d.suggestions,"versionSource":d.version_source,"versionConfidence":d.version_confidence,"versionEvidence":d.version_evidence,"fingerprint":d.fingerprint,"namespace":d.namespace,"expectedSave":d.expected_save,"playCandidate":d.play_candidate});
        db.execute(
            "INSERT OR REPLACE INTO observation VALUES(?,?)",
            params![i, details.to_string()],
        )?;
        Ok(())
    }
    fn objects(&self, sql: &str, i: &str) -> Result<Vec<Value>> {
        Ok(self
            .strings(sql, [i])?
            .iter()
            .map(|s| serde_json::from_str(s))
            .collect::<serde_json::Result<_>>()?)
    }
    fn library(&self) -> Result<Value> {
        self.reconcile_observers()?;
        let mut entries = vec![];
        let mut by_title = std::collections::HashMap::<String, Vec<(String, String)>>::new();
        let mut names=self.db.prepare("SELECT DISTINCT m.id,m.title FROM media m JOIN installation i ON i.media_id=m.id WHERE i.id NOT IN (SELECT installation FROM embedded_copy)")?;
        for row in names.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (id, title) = row?;
            by_title
                .entry(metadata::identity_key(&title))
                .or_default()
                .push((id, title));
        }
        let mut stmt=self.db.prepare("SELECT i.id,i.media_id,m.title,i.path,coalesce(p.version,i.version),coalesce(p.launcher,i.launcher),i.available,i.title,p.version IS NOT NULL FROM installation i JOIN media m ON m.id=i.media_id LEFT JOIN preference p ON p.installation=i.id ORDER BY m.title,i.path")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let i: String = r.get(0)?;
            let media: String = r.get(1)?;
            let detected: String = r.get(7)?;
            let dismissed =
                self.strings("SELECT target FROM decision WHERE installation=?", [&i])?;
            let candidates:Vec<_>=by_title.get(&metadata::identity_key(&detected)).into_iter().flatten().filter(|(target,_)|target!=&media&&!dismissed.contains(target))
                .map(|(id,title)|json!({"media":id,"title":title,"confidence":0.65,"reason":"Normalized title only"})).collect();
            let snapshots=self.strings("SELECT json_object('id',id,'created',created,'coverage',json_extract(manifest,'$.coverage'),'fileCount',json_array_length(manifest,'$.files')) FROM snapshot WHERE installation=? ORDER BY rowid DESC",[&i])?.iter().map(|s|serde_json::from_str(s)).collect::<serde_json::Result<Vec<Value>>>()?;
            let mut details=self.objects("SELECT details FROM observation WHERE installation=?",&i)?.pop().unwrap_or(json!({"coverage":"Scan to refresh save locations","locations":[],"launchers":[]}));
            if r.get::<_, bool>(8)? {
                details["versionSource"] = json!("user confirmed");
                details["versionConfidence"] = json!("manual");
            }
            let manual = self.strings(
                "SELECT path FROM manual_save WHERE installation=? ORDER BY path",
                [&i],
            )?;
            let sessions=self.objects("SELECT json_object('id',id,'started',started,'state',state,'seconds',seconds,'backup',backup) FROM session WHERE installation=? ORDER BY rowid DESC",&i)?;
            let operations=self.objects("SELECT json_object('id',id,'kind',kind,'status',status,'original',original,'destination',destination,'container',container) FROM managed WHERE installation=? ORDER BY rowid DESC",&i)?;
            let post_backup = self
                .db
                .query_row(
                    "SELECT post_backup FROM preference WHERE installation=?",
                    [&i],
                    |r| r.get::<_, bool>(0),
                )
                .optional()?
                .unwrap_or(false);
            let embedded: Option<String> = self
                .db
                .query_row(
                    "SELECT package FROM embedded_copy WHERE installation=?",
                    [&i],
                    |r| r.get(0),
                )
                .optional()?;
            let reversible:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM grouping WHERE installation=?1) OR EXISTS(SELECT 1 FROM discovery_origin WHERE installation=?1 AND media!=?2)",params![i,media],|r|r.get(0))?;
            let imported=self.objects("SELECT json_object('category',category,'grade',grade,'source',source) FROM import_evidence WHERE installation=?",&i)?.pop();
            entries.push(json!({"importEvidence":imported,"embeddedIn":embedded,"canUnlink":reversible,"details":details,"manual":manual,"sessions":sessions,"operations":operations,"postBackup":post_backup,"id":i,"media":media,"title":r.get::<_,String>(2)?,"detectedTitle":detected,"path":r.get::<_,String>(3)?,"version":r.get::<_,Option<String>>(4)?,"launcher":r.get::<_,Option<String>>(5)?,"available":r.get::<_,bool>(6)?,"saves":self.strings("SELECT path FROM save_location WHERE installation=? ORDER BY path",[&i])?,"candidates":candidates,"snapshots":snapshots,"launches":self.strings("SELECT started FROM launch WHERE installation=? ORDER BY rowid DESC",[&i])?,"versions":self.strings("SELECT version FROM version_seen WHERE installation=? ORDER BY rowid",[&i])?}))
        }
        Ok(
            json!({"roots":self.strings("SELECT path FROM root ORDER BY path",[])?, "entries":entries,"media":self.summarize(&entries)?,"directories":self.roots_info()?}),
        )
    }
}

#[cfg(test)]
mod tests;
