mod browser_inbox;
mod catalog;
mod catalog_resolve;
mod cleanup;
mod companion;
mod database;
mod desktop_scope;
mod device_link;
mod engines;
mod everything;
mod f95_artwork;
#[doc(hidden)]
pub mod f95_discovery;
mod file_identity;
mod list;
mod game_credit;
mod game_inventory;
mod installation_check;
mod indexing;
mod interests;
mod library_review;
mod launcher_choice;
mod lifecycle;
mod local_thumbnail;
mod localgen;
mod localgen_match;
mod metadata;
mod organization;
mod play_evidence;
mod preservation;
mod reconcile;
mod release_download;
mod renpy;
mod renpy_archive;
mod renpy_compiled;
mod requests;
mod sessions;
mod storage_review;
mod sync;
#[doc(hidden)]
pub mod update_barrier;
mod updates;
mod version_audit;
mod zip_install;
use anyhow::{ensure, Context, Result};
pub use desktop_scope::{
    desktop_watch, desktop_generation_active,
    desktop_f95_browser, desktop_f95_connection, desktop_f95_verify, F95Connection,
    desktop_action, desktop_f95_catalogue, desktop_f95_cover_queue, desktop_f95_queue, desktop_f95_record,
    desktop_f95_save_cover, desktop_f95_watched, GradePick, LinkPick, PageHold, RELEASE_ORIGIN,
};
pub use device_link::verification_uri;
#[doc(hidden)]
pub use desktop_scope::classify_review;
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
        .join(if cfg!(feature = "personal-local") {
            "OmniListDesktop-Local"
        } else {
            "OmniListDesktop"
        }))
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
#[derive(Deserialize, Default, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ArtworkMode {
    #[default]
    Normal,
    Preview,
    Package,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    PreviewZip { source: PathBuf, root: PathBuf },
    StageZip { source: PathBuf, root: PathBuf, expected: String },
    ZipInstallations,
    ReviewZip { operation: String },
    InstallZip { operation: String, review: String, approved: bool },
    AbandonZip { operation:String },
    Register {
        path: PathBuf,
    },
    Scan,
    CheckInstalled,
    ScanChanges,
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
    F95Discovery { media: Option<Vec<String>> },
    F95CacheReview {
        profile: String,
        mode: String,
        #[serde(default)]
        rows: Vec<Value>,
        approval: Option<String>,
    },
    F95ReviewThread {
        installation: String,
        evidence: String,
        reference: String,
        mode: String,
        #[serde(rename = "reviewToken")]
        review_token: Option<String>,
    },
    ReleaseReminder {
        media: String,
        version: String,
        mode: String,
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
    StorageMove {
        source: PathBuf,
        destination: PathBuf,
        installations: Vec<String>,
        #[serde(default)]
        digest: Option<String>,
    },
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
        #[serde(default)]
        with_source: bool,
        #[serde(default)]
        mode: ArtworkMode,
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
        #[serde(default)]
        preserve_rating: bool,
    },
    RateLocal {
        media: String,
        rating: Option<f64>,
    },
    CatalogSearch {
        origin: String,
        query: String,
        media: Option<String>,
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
        #[serde(default)]
        reference: Option<catalog_resolve::Alias>,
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
    DeviceResume,
    DeviceValidate,
    DeviceDisconnect,
    DesktopTarget { check: bool },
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
    DesktopWatch,
    DesktopBackupImport {
        path: PathBuf,
        review: Option<String>,
        confirm_owner: Option<String>,
        #[serde(default)]
        source_owned: bool,
    },
    DesktopHistoryReview {
        media: String,
    },
    DesktopRatingImport {
        path: PathBuf,
        #[serde(default)]
        selected: Vec<String>,
    },
    DesktopGrades {
        picks: Vec<GradePick>,
        review: Option<String>,
        #[serde(default)]
        approved: bool,
        #[serde(default)]
        replacements: Vec<String>,
    },
    DesktopArchiveRecord {
        media: String,
    },
    DesktopReviewEnrollment {
        media: String,
        approval: Option<String>,
    },
    DesktopLinkReview,
    DesktopF95Connection,
    DesktopLinkInitial { #[serde(default)] compare_catalog: bool },
    DesktopLinkConfirm { thread: String, snapshot: String },
    DesktopLinkSafe {
        mode: String,
        approval: Option<String>,
        receipt: Option<String>,
    },
    DesktopPageHold { pages: Vec<PageHold> },
    DesktopPageReview {
        #[serde(rename = "vndbId")]
        vndb_id: Option<String>,
        mode: String,
        approval: Option<String>,
        receipt: Option<String>,
        media: Option<String>,
    },
    DesktopWarmCovers {
        #[serde(default)]
        retry_attachments: bool,
        #[serde(default)]
        no_f95_account: bool,
    },
    DesktopLinkPages {
        media: Vec<String>,
        #[serde(default)]
        await_f95: bool,
    },
    DesktopLinkPreview { media: Vec<String> },
    DesktopLinkApply { picks: Vec<LinkPick> },
    DesktopLinkEvidence { path: PathBuf, approval: Option<String> },
    DesktopLinkCandidates { media: Vec<String> },
    DesktopGameRefresh {
        mode: String,
    },
    DesktopPublicPlaceholder {
        media: String,
        title: String,
    },
    DesktopHistoryApply {
        media: String,
        review: String,
        fields: Vec<String>,
    },
    DesktopTracking {
        media: String,
        rating: Option<f64>,
        status: Option<String>,
        played: Option<String>,
        following: Option<bool>,
        reviewed_revision: Option<u64>,
        #[serde(default)]
        queue_only: bool,
    },
    DesktopPendingWrite {
        media: String,
        key: String,
        discard: bool,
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
    PurgePreview {
        id: String,
    },
    FinishRemoval {
        id: String,
        purge: bool,
        confirmation: String,
        review: Option<String>,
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
    GameInbox,
    BeginRelease {external_id:String, expected:Option<String>},
    ReleaseDownloads {external_id:Option<String>},
    ReleaseFiles {folder:PathBuf},
    AttachRelease {pending:String, source:PathBuf,root:PathBuf,installation:Option<String>},
    StageRelease {pending:String,review:String},
    CancelRelease {pending:String},
    GameViews { name: Option<String>, filters: Option<Value>, #[serde(default)] remove: bool },
    GameEvidence {
        selection: Vec<String>,
        path: Option<PathBuf>,
        digest: Option<String>,
    },
    LibraryReview {
        localgen: Option<PathBuf>,
        grade_seeds: bool,
    },
    RefreshReviewAccount,
    GameDraft {
        media: String,
        creator: String,
        description: String,
    },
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
    GroupConfirmed {
        media: String,
        installations: Vec<String>,
    },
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
    LibraryChanges,
    LibraryTitle { media: String, title: Option<String> },
    LibraryFamily { thread: String, grouped: Option<bool> },
    LibraryPart { edits: Vec<desktop_scope::PartEdit> },
    LibrarySummary {
        #[serde(default)]
        media: Option<Vec<String>>,
    },
    LibraryDetail { media: String },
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
    PinPreoperationSnapshot {
        snapshot: String,
        pinned: bool,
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
        #[serde(default)] reset_launcher: bool,
        expected_launcher: Option<String>,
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
        expected: Option<String>,
    },
    Review {
        operation: String,
    },
    Activate {
        operation: String,
        discard_previous: Option<String>,
        reviewed_previous: Option<String>,
    },
    CleanupPreview {
        operation: String,
    },
    RevealRetained {
        operation: String,
    },
    RevealInstallation {
        installation: String,
        saves: bool,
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
    // Only populated after Desktop validates the active account generation.
    scan_session: Option<(PathBuf, String)>,
}
impl Library {
    pub fn open(home: &Path) -> Result<Self> {
        // A test fixture must explicitly opt in to a synthetic external save root.
        let external = if cfg!(test) { None } else { renpy::external_base() };
        Self::open_with_external(home, external)
    }
    #[cfg(all(windows, feature = "updater-pilot"))]
    pub fn open_updater_fixture(home: &Path) -> Result<Self> {
        Self::open_with_external(home, None)
    }
    /// Open a library with an explicitly selected external Ren’Py save base.
    pub fn open_with_external(home: &Path, external: Option<PathBuf>) -> Result<Self> {
        fs::create_dir_all(home)?;
        let home = directory(home)?;
        let file = home.join("library.sqlite3");
        let db = Connection::open(&file)?;
        database::initialize(&db, &file, include_str!("schema.sql"))?;
        Ok(Self {
            db,
            home,
            external,
            scoped: false,
            scan_session: None,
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
                let key = installation_check::directory_key(&path);
                let tx = database::writer(&self.db, "register")?;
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
                tx.execute("INSERT INTO root VALUES(?)", [path_text(&path)?])?;
                indexing::record_anchor(&tx, path_text(&path)?, key.as_ref())?;
                tx.commit()?;
                Ok(json!(path))
            }
            Request::Scan => self.scan(),
            Request::CheckInstalled => self.check_installed(),
            Request::ScanChanges => self.scan_folders(None, true),
            Request::ScanRoot { path } => self.scan_roots(Some(&directory(&path)?)),
            Request::ScanStatus => Ok(organization::scan_status(&self.home)),
            Request::CancelScan => Ok(organization::cancel_scan(&self.home)),
            Request::F95Discovery { media } => self.f95_selection(media.as_deref()),
            Request::F95CacheReview { profile, mode, rows, approval } => {
                self.f95_cache_review(&profile, &mode, &rows, approval.as_deref())
            }
            Request::F95ReviewThread {
                installation,
                evidence,
                reference,
                mode,
                review_token,
            } => match review_token {
                Some(token) => self.f95_review_choice(&installation, &evidence, &reference, &mode, Some(&token)),
                None => self.f95_review_thread(&installation, &evidence, &reference, &mode),
            },
            Request::ReleaseReminder {
                media,
                version,
                mode,
            } => self.release_reminder(&media, &version, &mode),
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
            Request::StorageMove {
                source,
                destination,
                installations,
                digest,
            } => self.storage_move(
                &source,
                &destination,
                &installations,
                digest.as_deref(),
                |path| fs2::available_space(path).ok(),
            ),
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
            Request::ArtworkData { media, with_source, mode } => self.artwork_data(&media, with_source, mode),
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
                preserve_rating,
            } => self.organize(
                &media,
                aliases,
                tags,
                collection,
                category,
                rating,
                preserve_rating,
            ),
            Request::RateLocal { media, rating } => {
                let tx = database::writer(&self.db, "local_rating")?;
                Self::write_rating(&tx, &media, rating)?;
                tx.commit()?;
                Ok(json!(true))
            }
            Request::CatalogSearch {
                origin,
                query,
                media,
            } => self.catalog_search(&origin, &query, media.as_deref()),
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
            Request::LocalgenLink {
                media,
                entity,
                reference,
            } => self.localgen_link(RELEASE_ORIGIN, &media, &entity, reference.as_ref()),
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
            Request::DeviceResume | Request::DeviceValidate => anyhow::bail!("Use the Desktop sign-in window"),
            Request::DeviceDisconnect => device_link::disconnect(&self.home),
            Request::DesktopTarget { .. }
            | Request::DesktopSync { .. }
            | Request::DesktopAdopt { .. }
            | Request::DesktopSetup
            | Request::DesktopWatch
            | Request::DesktopBackupImport { .. }
            | Request::DesktopHistoryReview { .. }
            | Request::DesktopArchiveRecord { .. }
            | Request::DesktopRatingImport { .. }
            | Request::DesktopGrades { .. }
            | Request::DesktopReviewEnrollment { .. }
            | Request::DesktopLinkReview
            | Request::DesktopF95Connection
            | Request::DesktopLinkInitial { .. }
            | Request::DesktopLinkConfirm { .. }
            | Request::DesktopLinkSafe { .. }
            | Request::DesktopPageHold { .. }
            | Request::DesktopPageReview { .. }
            | Request::DesktopWarmCovers { .. }
            | Request::DesktopLinkPages { .. }
            | Request::DesktopLinkPreview { .. }
            | Request::DesktopLinkApply { .. }
            | Request::DesktopLinkEvidence { .. }
            | Request::DesktopLinkCandidates { .. }
            | Request::DesktopGameRefresh { .. }
            | Request::DesktopPublicPlaceholder { .. }
            | Request::DesktopHistoryApply { .. }
            | Request::DesktopPendingWrite { .. }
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
                audit["compiledCandidate"] = d.version_evidence.iter()
                    .find(|v| v["confidence"] == "candidate").cloned().unwrap_or_default();
                audit["historical"] = json!(d
                    .version_evidence
                    .into_iter()
                    .filter(|v| v["confidence"] == "historical")
                    .collect::<Vec<_>>());
                Ok(audit)
            }
            Request::Detect { path } => {
                let d = engines::detect(&directory(&path)?, self.external.as_deref())?;
                Ok(d.map_or(Value::Null,|d|json!({"engine":d.engine,"title":d.title,"version":d.version,"launcher":d.launcher,"saves":d.saves,"coverage":d.coverage,"locations":d.evidence,"launchers":d.launchers,"titleSource":d.title_source,"catalogTitleHint":d.catalog_title_hint,"fileIdentity":d.file_identity})))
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
                let tx = database::writer(&self.db, "save_mapping")?;
                tx.execute(
                    "INSERT OR IGNORE INTO manual_save VALUES(?,?)",
                    params![installation, path_text(&path)?],
                )?;
                tx.commit()?;
                Ok(json!(true))
            }
            Request::RemoveSave { installation, path } => {
                let tx = database::writer(&self.db, "save_mapping")?;
                tx.execute(
                    "DELETE FROM manual_save WHERE installation=? AND path=?",
                    params![installation, path_text(&path)?],
                )?;
                tx.commit()?;
                Ok(json!(true))
            }
            Request::Configure {
                installation,
                launcher,
                reset_launcher,
                expected_launcher,
                title,
                version,
                post_backup,
            } => {
                let choice = launcher_choice::Choice::prepare(self, &installation, launcher, reset_launcher, expected_launcher.as_deref())?;
                let tx = database::writer(&self.db, "preferences")?;
                tx.execute(
                    "INSERT OR IGNORE INTO preference(installation) VALUES(?)",
                    [&installation],
                )?;
                if let Some(change) = choice {change.save(&tx,&installation)?;}
                if let Some(value) = title {
                    ensure!(!value.trim().is_empty(), "Empty title");
                    tx.execute("UPDATE media SET title=? WHERE id=(SELECT media_id FROM installation WHERE id=?)",params![value,installation])?;
                    tx.execute("INSERT OR REPLACE INTO desktop_title SELECT media_id,?1 FROM installation WHERE id=?2",params![value,installation])?;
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
            Request::PreviewZip{source,root}=>self.preview_zip(&source,&root),
            Request::StageZip{source,root,expected}=>self.stage_zip(&source,&root,&expected),
            Request::ZipInstallations=>self.zip_installations(),
            Request::ReviewZip{operation}=>self.review_zip(&operation),
            Request::InstallZip{operation,review,approved}=>self.install_zip(&operation,&review,approved),
            Request::AbandonZip{operation}=>self.abandon_zip(&operation),
            Request::Plan {
                installation,
                root,
                source,
            } => {
                let mut plan = self.plan(&installation, &root, source.as_deref())?;
                plan["reviewDigest"] = json!(lifecycle::staging_receipt(&plan)?);
                Ok(plan)
            }
            Request::Stage {
                installation,
                root,
                source,
                expected,
            } => {
                if let Some(expected) = expected {
                    let plan = self.plan(&installation, &root, source.as_deref())?;
                    ensure!(lifecycle::staging_receipt(&plan)? == expected, "The installation or package changed. Preview it again.");
                    self.stage_plan(&installation, plan, None)
                } else {
                    self.stage(&installation, &root, source.as_deref())
                }
            }
            Request::Review { operation } => self.review(&operation),
            Request::Activate { operation, discard_previous, reviewed_previous } => self.activate_reviewed(&operation, discard_previous.as_deref(), reviewed_previous.as_deref()),
            Request::CleanupPreview { operation } => self.review_cleanup(&operation, false),
            Request::RevealRetained { operation } => self.review_cleanup(&operation, true),
            Request::RevealInstallation {
                installation,
                saves,
            } => self.reveal_installation(&installation, saves),
            Request::Rollback { operation } => self.switch(&operation, true),
            Request::Abandon { operation } => {
                ensure!(self.db.execute("UPDATE managed SET status='abandoned' WHERE id=? AND status IN ('staging','ready','failed')",[&operation])?==1,"Operation already active or closed");
                self.db.execute("UPDATE release_download SET state='abandoned' WHERE operation=? AND state IN ('staging','ready')",[operation])?;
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
            Request::PurgePreview { id } => self.purge_preview(&id),
            Request::FinishRemoval {
                id,
                purge,
                confirmation,
                review,
            } => self.finish_removal(&id, purge, &confirmation, review.as_deref()),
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
            Request::GameInbox => self.game_inbox(),
            Request::BeginRelease{external_id,expected}=>self.begin_release(&external_id,expected.as_deref()),
            Request::ReleaseDownloads{external_id}=>self.review_downloads(external_id.as_deref()),
            Request::ReleaseFiles{folder}=>self.release_files(&folder),
            Request::AttachRelease{pending,source,root,installation}=>self.attach_download(&pending,&source,&root,installation.as_deref()),
            Request::StageRelease{pending,review}=>self.stage_download(&pending,&review),
            Request::CancelRelease{pending}=>self.cancel_download(&pending),
            Request::GameViews {name,filters,remove} => self.game_views(name.as_deref(),filters.as_ref(),remove),
            Request::GameEvidence { selection, path, digest } => {
                self.export_game_evidence(&selection, path.as_deref(), digest.as_deref())
            }
            Request::LibraryReview {
                localgen,
                grade_seeds,
            } => self.library_review(localgen.as_deref(), grade_seeds),
            Request::RefreshReviewAccount => self.refresh_review_account(),
            Request::GameDraft { media, creator, description } => {
                self.game_draft(&media, &creator, &description)
            }
            Request::ReviewNote { media, note } => self.review_note(&media, &note),
            Request::BrowserDecision {
                provider,
                external_id,
                decision,
                media,
            } => self.browser_decision(&provider, &external_id, &decision, media.as_deref()),
            Request::MatchGroups => self.matching_groups(RELEASE_ORIGIN),
            Request::GroupConfirmed {
                media,
                installations,
            } => self.group_confirmed(RELEASE_ORIGIN, &media, &installations),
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
            Request::LibraryChanges | Request::LibraryTitle {..} | Request::LibraryFamily {..}
            | Request::LibraryPart {..} => anyhow::bail!("Use the signed-in library"),
            Request::LibrarySummary { media } => self.read_library(true, media.as_deref()),
            Request::LibraryDetail { media } => self.read_library(false, Some(&[media])),
            Request::AcknowledgeExit { session } => {
                self.reconcile_observers()?;
                let tx = database::writer(&self.db, "acknowledge_exit")?;
                ensure!(tx.execute("UPDATE session SET state='closed by user; end unobserved' WHERE id=? AND state IN ('observer lost','launcher ended; game exit unknown')",[session])?==1,"Only an unobserved exit can be acknowledged");
                tx.commit()?;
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
                    "storageWrites": database::diagnostics(&self.db)?,
                    "databaseCheck":self.strings("PRAGMA quick_check",[])?}),
                )
            }
            Request::Dismiss {
                installation,
                media,
            } => {
                let tx = database::writer(&self.db, "dismiss_match")?;
                tx.execute(
                    "INSERT OR IGNORE INTO decision VALUES(?,?)",
                    params![installation, media],
                )?;
                tx.commit()?;
                Ok(json!(true))
            }
            Request::Link {
                installation,
                media,
            } => self.group(&installation, Some(&media)),
            Request::Backup { installation } => self.backup(&installation),
            Request::PinPreoperationSnapshot { snapshot, pinned } => self.pin_preoperation_snapshot(&snapshot, pinned),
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
        self.scan_folders(only, false)
    }
    fn scan_folders(&mut self, only: Option<&Path>, changes: bool) -> Result<Value> {
        let job = organization::ScanJob::begin(self)?;
        if changes {
            job.phase("discovery");
        }
        let result = self.scan_directories(only, changes);
        // Cover persistence is optional. Do not fail a completed scan or
        // obscure a scan error if the cache has to be filled again later.
        let _ = job.finish(&self.db);
        result
    }

    fn scan_exclusions(db: &Connection) -> Result<std::collections::HashSet<PathBuf>> {
        let mut q = db.prepare("SELECT path FROM retained UNION SELECT path FROM excluded_path
            UNION SELECT container FROM managed WHERE status NOT IN ('active') AND container NOT IN (SELECT container FROM managed m JOIN installation i ON i.path=m.destination)
            UNION SELECT container FROM zip_install WHERE state!='active'")?;
        let paths = q
            .query_map([], |r| r.get::<_, String>(0).map(PathBuf::from))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(paths)
    }

    fn scan_directories(&mut self, only: Option<&Path>, changes: bool) -> Result<Value> {
        let roots = self.strings("SELECT path FROM root ORDER BY path", [])?;
        use installation_check::{Detection, Found, RootView};
        if let Some(path) = only {
            ensure!(
                roots.iter().any(|r| Path::new(r) == path),
                "Choose a registered root"
            );
        }
        let mut visited = 0;
        let mut recovered = 0;
        let mut cancelled = false;
        let mut warnings = vec![];
        let mut count = 0;
        let total = if only.is_some() { 1 } else { roots.len() };
        for (index, root) in roots
            .into_iter()
            .filter(|r| only.is_none_or(|p| p == Path::new(r)))
            .enumerate()
        {
            update_barrier::checkpoint()?;
            organization::folder(&self.home, index + 1, total);
            organization::progress(&self.home, &root, visited, count);
            let previous = count;
            // No game is known absent just because the whole volume is offline.
            let ready = if changes {
                self.check_volume(&root,None)
            } else {
                directory(Path::new(&root)).and_then(|_| indexing::verify_registered(&self.db,&root))
            };
            if let Err(e) = ready {
                warnings.push(format!("{root}: {e}"));
                let tx = database::writer(&self.db, "scan")?;
                tx.execute("INSERT INTO scan_state(path,state) VALUES(?1,?2)
                    ON CONFLICT(path) DO UPDATE SET state=excluded.state",
                    params![root,indexing::failure(&e)])?;
                tx.commit()?;
                continue;
            }
            let snapshot = RootView::capture(self, &root)?;
            let mut skip = snapshot.exclusions().clone();
            let known = if changes { installation_check::known_packages(&self.db, &root)? } else { None };
            let mut parents = std::collections::HashSet::new();
            let mut found = Vec::new();
            let mut complete = true;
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
                    update_barrier::checkpoint()?;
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
                    || p.ancestors().any(|parent| skip.contains(parent))
                {
                    walk.skip_current_dir();
                    continue;
                }
                if let Err(error) = ordinary(p) {
                    complete = false;
                    warnings.push(format!("{}: {error}",p.display()));
                    walk.skip_current_dir();
                    continue;
                }
                // The direct path check already handled every saved package,
                // including nested copies. Only inspect new locations here.
                if let Some(index) = &known {
                    if index.skip_package(p, &mut skip, &mut walk) {
                        continue;
                    }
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
                    let parent = path_text(&parent)?;
                    if parents.contains(parent) || self.db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM installation WHERE path=? AND available=1)",
                        [parent], |r| r.get::<_,bool>(0))? {
                        found.push(Found::Embedded {path:path.to_owned(),parent:parent.to_owned()});
                        walk.skip_current_dir();
                        continue;
                    }
                }
                for child in ["game", "lib", "renpy"] {
                    skip.insert(p.join(child));
                }
                if d.engine == "Electron" {
                    skip.insert(p.join("resources"));
                }
                if changes && known.is_some() {
                    installation_check::skip_assets(&mut skip, p, d.engine, d.launcher.as_deref());
                }
                parents.insert(path.to_owned());
                found.push(Found::Package(Box::new(Detection::new(path,d))));
                count += 1;
            }
            if cancelled {
                count = previous;
                break;
            }
            // Resolve rename evidence before reserving the writer. Every
            // observation and relative save mapping is ready at this point.
            let moves = installation_check::Moves::load(&self.db)?;
            for item in &mut found {
                if let Found::Package(package) = item {
                    update_barrier::checkpoint()?;
                    package.prepare(&self.db, &moves)?;
                }
            }
            let tx = snapshot.reserve(self,true)?;
            let mut seen = Vec::new();
            for item in found {
                if organization::cancelled(&self.home) {
                    cancelled = true;
                    break;
                }
                if let Some(id) = item.store(&tx,&root)? {
                    seen.push(id);
                }
            }
            if cancelled || organization::cancelled(&self.home) {
                cancelled = true;
                count = previous;
                break;
            }
            // Only a full walk proves absence. Skipping a known game must
            // never make it or any of its nested installations unavailable.
            if complete && known.is_none() {
                if changes { recovered += 1; }
                tx.execute_batch(
                    "CREATE TEMP TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY); DELETE FROM seen;",
                )?;
                for i in seen {
                    tx.execute("INSERT INTO seen VALUES(?)", [i])?;
                }
                Self::mark_scan_absence(&tx,&root,None)?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO scan_state(path,state) VALUES(?,?)",
                params![root, if complete { "complete" } else { "partial" }],
            )?;
            tx.commit()?;
            if complete && !changes {
                indexing::scan_committed(self, &root);
            }
        }
        let mut result = json!({"detected":count,"visited":visited,"cancelled":cancelled,"warnings":warnings});
        if changes { result["changed"] = json!(count > 0 || recovered > 0); }
        Ok(result)
    }
    fn store_detection(tx:&Connection, root:&str, path:&str, d:&renpy::Detection, details:&Value) -> Result<String> {
        ensure!(Self::protected_scan_path(tx,path,d,details)?.is_none(),
            "Review the active session or managed installation before replacing this package.");
        Self::store_checked_detection(tx,root,path,d,details)
    }
    fn store_checked_detection(tx:&Connection, root:&str, path:&str, d:&renpy::Detection, details:&Value) -> Result<String> {
        let launcher = d.launcher.as_deref().map(path_text).transpose()?;
        let mut prior=Self::prior_scan_matches(tx)?;
        let scanned = prior.query_map(params![path, d.engine], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })?;
        let mut old = None;
        for row in scanned {
            let (id, title, signature, title_source, prior_launcher) = row?;
            let display_cleanup = title != d.title
                && renpy::display_fallback(&title) == d.title
                && matches!(
                    d.title_source,
                    "launcher stem" | "package name" | "directory name"
                )
                && title_source.as_deref() == Some(d.title_source);
            let recovered_title = title != d.title
                && matches!(
                    d.title_source,
                    "RPA options.rpy config.name"
                        | "RPA options.rpyc config.name"
                        | "RPA nested options.rpyc config.name"
                        | "loose options.rpyc config.name"
                        | "RPA gui.rpyc config.name"
                )
                && signature.is_some()
                // Compare the same detector evidence we store. Packed or
                // compiled scripts may have only a package fingerprint.
                && signature.as_deref() == details["fingerprint"].as_str()
                && matches!(
                    title_source.as_deref(),
                    Some("launcher stem" | "package name" | "directory name")
                );
            let recovered_spelling_without_signature = title != d.title
                && matches!(
                    d.title_source,
                    "RPA options.rpyc config.name" | "RPA nested options.rpyc config.name"
                )
                && title_source.as_deref() == Some("launcher stem")
                && signature.is_none()
                && d.fingerprint.is_none()
                && launcher.is_some()
                && launcher == prior_launcher.as_deref()
                && metadata::identity_key(&title) == metadata::identity_key(&d.title);
            let manifest_cleanup = title != d.title
                && d.title_source == "Ren'Py packaged build manifest"
                && title_source.as_deref() == Some(d.title_source)
                && d.version
                    .as_deref()
                    .is_some_and(|version| renpy::manifest_title(&title, version) == d.title);
            let unity_title_recovered = title != d.title
                && d.engine == "Unity"
                && d.title_source == "Unity app.info"
                && title_source.as_deref() == Some("launcher stem")
                && launcher.is_some()
                && launcher == prior_launcher.as_deref()
                && launcher
                    .and_then(|path| Path::new(path).file_stem())
                    .is_some_and(|stem| stem == title.as_str())
                && d.title
                    .split(|c: char| c.is_whitespace() || ":<>\"|?*/\\".contains(c))
                    .filter(|word| !word.is_empty())
                    .eq(title.split_whitespace());
            if title == d.title
                || display_cleanup
                || recovered_title
                || manifest_cleanup
                || unity_title_recovered
                || recovered_spelling_without_signature
                || (signature.is_some() && signature == d.fingerprint)
                || (signature.is_none()
                    && metadata::package(&title).is_some_and(|(base, _)| {
                        metadata::identity_key(&base) == metadata::identity_key(&d.title)
                    }))
            {
                old = Some((
                    id,
                    (display_cleanup
                        || recovered_title
                        || recovered_spelling_without_signature
                        || manifest_cleanup
                        || unity_title_recovered)
                        .then_some(title),
                ));
                break;
            }
        }
        drop(prior);
        tx.execute("UPDATE installation SET available=0 WHERE path=?", [path])?;
        let inst = if let Some((i, old_title)) = old {
            if let Some(old_title) = old_title {
                tx.execute(
                    "UPDATE media SET title=?1 WHERE title=?2
                     AND id IN (SELECT i.media_id FROM installation i JOIN discovery_origin d
                       ON d.installation=i.id AND d.media=i.media_id WHERE i.id=?3)
                     AND id NOT IN (SELECT media FROM desktop_account_media)
                     AND id NOT IN (SELECT media FROM desktop_title)
                     AND id NOT IN (SELECT media FROM companion_link)
                     AND id NOT IN (SELECT media FROM catalog_cache)
                     AND id NOT IN (SELECT media FROM localgen_catalog_link)
                     AND NOT EXISTS (SELECT 1 FROM provider_ref WHERE media_id=media.id)
                     AND (SELECT count(*) FROM installation WHERE media_id=media.id)=1",
                    params![d.title, old_title, i],
                )?;
            }
            i
        } else {
            Self::new_installation(tx, path, root, &d.title)?.0
        };
        tx.execute("DELETE FROM embedded_copy WHERE installation=?", [&inst])?;
        tx.execute(
            "UPDATE installation SET available=1,title=?,version=?,launcher=?,root=coalesce(root,?) WHERE id=?",
            params![d.title, d.version, launcher, root, inst],
        )?;
        Self::store_observation(tx, &inst, d, details)?;
        Ok(inst)
    }
    fn new_installation(db:&Connection,path:&str,root:&str,title:&str)->Result<(String,String)>{
        let media=id();
        let installation=id();
        db.execute("INSERT INTO media VALUES(?,?)",params![media,title])?;
        db.execute("INSERT INTO installation(id,media_id,path,root,title,available) VALUES(?,?,?,?,?,0)",
            params![installation,media,path,root,title])?;
        db.execute("INSERT INTO discovery_origin VALUES(?,?)",params![installation,media])?;
        Ok((installation,media))
    }

    fn observe(db: &Connection, i: &str, d: &renpy::Detection) -> Result<()> {
        let path: String = db.query_row("SELECT path FROM installation WHERE id=?", [i], |r| {
            r.get(0)
        })?;
        Self::store_observation(db, i, d, &Self::observed_details(d, Path::new(&path)))
    }
    fn store_observation(db: &Connection, i: &str, d: &renpy::Detection, details: &Value) -> Result<()> {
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
        db.execute(
            "INSERT OR REPLACE INTO observation VALUES(?,?)",
            params![i, details.to_string()],
        )?;
        Ok(())
    }
    fn observed_details(d:&renpy::Detection, folder:&Path) -> Value {
        let mut details = json!({"engine":d.engine,"locations":d.evidence,"coverage":d.coverage,"launchers":d.launchers,"titleSource":d.title_source,"saveSuggestions":d.suggestions,"versionSource":d.version_source,"versionConfidence":d.version_confidence,"versionEvidence":d.version_evidence,"fingerprint":engines::package_fingerprint(d),"namespace":d.namespace,"namespaceSource":d.namespace_source,"expectedSave":d.expected_save,"primarySave":d.primary_save,"playCandidate":d.play_candidate});
        if let Some(title) = &d.catalog_title_hint {
            details["catalogTitleHint"] = json!(title);
        }
        details["fileIdentity"] = json!(d.file_identity);
        details["launcherKeys"] = Value::Object(d.launchers.iter().filter_map(|p| {
            if !p.starts_with(folder) || ordinary(p).is_err() { return None; }
            Some((path_text(p).ok()?.to_owned(), json!(indexing::launcher_key(p)?.0)))
        }).collect());
        installation_check::sample_launcher(folder, d.launcher.as_deref(), &mut details);
        if let Some((stamp, _)) = installation_check::stamp(folder, d.launcher.as_deref(), &details)
        {
            details["installStamp"] = json!(stamp);
            details["directoryKey"] = json!(installation_check::directory_key(folder));
        }
        details
    }
    fn objects(&self, sql: &str, i: &str) -> Result<Vec<Value>> {
        Ok(self
            .strings(sql, [i])?
            .iter()
            .map(|s| serde_json::from_str(s))
            .collect::<serde_json::Result<_>>()?)
    }
    fn library(&self) -> Result<Value> {
        self.read_library(false, None)
    }
    fn detailed_entries(&self, selected: Option<&str>) -> Result<Vec<Value>> {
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
        let mut stmt=self.db.prepare("SELECT i.id,i.media_id,m.title,i.path,coalesce(p.version,i.version),coalesce(p.launcher,i.launcher),i.available,i.title,p.version IS NOT NULL,i.root,i.launcher,p.launcher IS NOT NULL FROM installation i JOIN media m ON m.id=i.media_id LEFT JOIN preference p ON p.installation=i.id
            WHERE ?1 IS NULL OR i.media_id IN (SELECT value FROM json_each(?1))
            OR i.id IN (SELECT e.installation FROM embedded_copy e JOIN installation p ON p.id=e.package
                WHERE p.media_id IN (SELECT value FROM json_each(?1))) ORDER BY m.title,i.path")?;
        let mut rows = stmt.query([selected])?;
        while let Some(r) = rows.next()? {
            let i: String = r.get(0)?;
            let media: String = r.get(1)?;
            let detected: String = r.get(7)?;
            let dismissed =
                self.strings("SELECT target FROM decision WHERE installation=?", [&i])?;
            let candidates:Vec<_>=by_title.get(&metadata::identity_key(&detected)).into_iter().flatten().filter(|(target,_)|target!=&media&&!dismissed.contains(target))
                .map(|(id,title)|json!({"media":id,"title":title,"confidence":0.65,"reason":"Normalized title only"})).collect();
            let snapshots=self.objects("SELECT json_object('id',s.id,'created',s.created,'coverage',json_extract(s.manifest,'$.coverage'),'fileCount',json_array_length(s.manifest,'$.files'),'preoperation',p.snapshot IS NOT NULL,'pinned',p.pinned) FROM snapshot s LEFT JOIN snapshot_preoperation p ON p.snapshot=s.id WHERE s.installation=? ORDER BY s.rowid DESC",&i)?;
            let mut details=self.objects("SELECT details FROM observation WHERE installation=?",&i)?.pop().unwrap_or(json!({"coverage":"Scan to refresh save locations","locations":[],"launchers":[]}));
            details["launcherChosen"] = json!(r.get::<_,bool>(11)?);
            if r.get::<_, bool>(8)? {
                details["versionSource"] = json!("user confirmed");
                details["versionConfidence"] = json!("manual");
            }
            let manual = self.strings(
                "SELECT path FROM manual_save WHERE installation=? ORDER BY path",
                [&i],
            )?;
            let sessions=self.objects("SELECT json_object('id',id,'started',started,'state',state,'seconds',seconds,'backup',backup) FROM session WHERE installation=? ORDER BY rowid DESC",&i)?;
            let operations=self.objects("SELECT json_object('id',m.id,'kind',m.kind,'status',CASE WHEN m.status='active' AND EXISTS(SELECT 1 FROM removal r WHERE r.original=m.original AND r.installation=m.installation AND r.retained=1 AND r.state='purged') THEN 'previous game removed' ELSE m.status END,'original',m.original,'destination',m.destination,'container',m.container) FROM managed m WHERE m.installation=? ORDER BY m.rowid DESC",&i)?;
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
            let path: String = r.get(3)?;
            let launcher: Option<String> = r.get(10)?;
            let available: bool = r.get(6)?;
            let (f95, reason) = if available && embedded.is_none() && !details["fileIdentity"].is_null() {
                self.f95_entry(&i, &path, &detected, launcher.as_deref(), &details)?
            } else {
                (None, json!("scan_required"))
            };
            let folder_grade = r.get::<_,Option<String>>(9)?.as_deref().and_then(|root| localgen::tier(Path::new(&path), Path::new(root)));
            entries.push(json!({"f95Reason":reason,"folderGrade":folder_grade,"importEvidence":imported,"embeddedIn":embedded,"canUnlink":reversible,"details":details,"manual":manual,"sessions":sessions,"operations":operations,"postBackup":post_backup,"id":i,"media":media,"title":r.get::<_,String>(2)?,"detectedTitle":detected,"path":path,"root":r.get::<_,Option<String>>(9)?,"version":r.get::<_,Option<String>>(4)?,"launcher":r.get::<_,Option<String>>(5)?,"available":available,"f95Work":f95,"saves":self.strings("SELECT path FROM save_location WHERE installation=? ORDER BY path",[&i])?,"candidates":candidates,"snapshots":snapshots,"launches":self.strings("SELECT started FROM launch WHERE installation=? ORDER BY rowid DESC",[&i])?,"versions":self.strings("SELECT version FROM version_seen WHERE installation=? ORDER BY rowid",[&i])?}))
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests;
