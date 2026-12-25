//! Coordinate Windows updater handoff with the Desktop workers.
//!
//! Admission and the transition to draining share a short mutex, never a
//! database, filesystem or network wait. An odd generation defers new work.
//! Even after a failed handoff, callbacks from an older generation cannot
//! commit their results. Dropping the restart ticket restores admission.
use crate::Request;
use anyhow::{ensure, Result};
use std::{
    cell::Cell,
    collections::BTreeMap,
    marker::PhantomData,
    rc::Rc,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};

const PAUSED: &str = "Paused for the Desktop update. Retry after restarting or closing the update.";
const LAUNCHING: &str = "starting a game";
const PLAYING: &str = "tracking a running game";
static GATE: Gate = Gate::new();

struct Gate {
    epoch: AtomicU64,
    blockers: Mutex<BTreeMap<&'static str, usize>>,
}

#[derive(Clone, Copy)]
struct Context {
    epoch: u64,
    protected: bool,
}

thread_local! {
    static CURRENT: Cell<Option<Context>> = const { Cell::new(None) };
}

impl Gate {
    const fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            blockers: Mutex::new(BTreeMap::new()),
        }
    }

    fn generation(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    fn ready(&self, context: Option<Context>) -> bool {
        let epoch = self.generation();
        context.is_some_and(|c| c.protected)
            || (epoch.is_multiple_of(2) && context.is_none_or(|c| c.epoch == epoch))
    }

    fn admit(
        &self,
        reason: Option<&'static str>,
        parent: Option<Context>,
    ) -> Result<Operation<'_>> {
        let mut current = self.blockers.lock().unwrap();
        ensure!(self.ready(parent), PAUSED);
        if let Some(label) = reason {
            *current.entry(label).or_default() += 1;
        }
        Ok(Operation {
            gate: self,
            reason,
            context: Context {
                epoch: self.generation(),
                protected: reason.is_some(),
            },
        })
    }

    fn start(&self) -> Result<Restart<'_>> {
        let blockers = self.blockers.lock().unwrap();
        ensure!(
            self.generation().is_multiple_of(2),
            "An app update is already starting."
        );
        // A game may run for hours. Keep the current generation running and
        // the download staged. Checking under the admission lock covers the
        // gap between scheduling a launch and attaching its observer.
        ensure!(
            !blockers.contains_key(PLAYING),
            "Desktop is still tracking a running game. Finish playing and let Desktop save the session before restarting. Your update is ready."
        );
        ensure!(
            !blockers.contains_key(LAUNCHING),
            "Desktop is still starting a game. Finish playing before restarting. Your update is ready."
        );
        self.epoch.fetch_add(1, Ordering::AcqRel);
        Ok(Restart(self))
    }
}

/// Reserved before a request is sent to the blocking pool. The reservation
/// moves into the worker, so abandoning an IPC future cannot release a write.
#[must_use]
pub struct Operation<'a> {
    gate: &'a Gate,
    reason: Option<&'static str>,
    context: Context,
}

impl<'a> Operation<'a> {
    pub fn enter(self) -> Result<Active<'a>> {
        ensure!(self.gate.ready(Some(self.context)), PAUSED);
        let previous = CURRENT.with(|slot| slot.replace(Some(self.context)));
        Ok(Active {
            _held: self,
            previous,
            _local: PhantomData,
        })
    }
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        if let Some(reason) = self.reason {
            let mut blockers = self.gate.blockers.lock().unwrap();
            let count = blockers.get_mut(reason).unwrap();
            *count -= 1;
            if *count == 0 {
                blockers.remove(reason);
            }
        }
    }
}

#[must_use]
pub struct Active<'a> {
    _held: Operation<'a>,
    previous: Option<Context>,
    // A critical section must remain on the worker that entered it.
    _local: PhantomData<Rc<()>>,
}

impl Drop for Active<'_> {
    fn drop(&mut self) {
        CURRENT.with(|slot| slot.set(self.previous));
    }
}

/// Requests with a durable replay path, pure reads and work which explicitly
/// protects its short writes can yield. Unclassified mutations default to safe.
fn blocker(request: &Request) -> Option<&'static str> {
    use Request::*;
    let reason = match request {
        DesktopGameRefresh { mode } if mode != "enable" && mode != "disable" => return None,
        DesktopSync { .. }
        | DesktopLinkInitial { .. }
        | DesktopLinkApply { .. }
        | DesktopLinkConfirm { .. }
        | DesktopLinkSafe { .. }
        | DesktopPageReview { .. }
        | DesktopLinkPages { .. }
        | DesktopPendingWrite { discard: false, .. }
        | DesktopWarmCovers { .. }
        | DesktopWatch
        | DesktopSetup
        | DesktopTarget { .. }
        | DesktopF95Connection
        | DeviceValidate
        | DesktopLinkReview
        | DesktopLinkPreview { .. }
        | DesktopLinkCandidates { .. }
        | DesktopHistoryReview { .. }
        | Library
        | LibrarySummary { .. }
        | LibraryChanges
        | LibraryDetail { .. }
        | ArtworkData { .. }
        | F95Discovery { .. }
        | CatalogSearch { .. }
        | CatalogResolve { .. }
        | WrapperPreview { .. }
        | LocalgenInspect { .. }
        | PlayPreview { .. }
        | SaveHistory
        | InspectImport { .. }
        | ImportQueue
        | GameViews { name: None, .. }
        | GameEvidence { path: None, .. }
        | LibraryReview { .. }
        | RefreshReviewAccount
        | Scan
        | ScanRoot { .. }
        | CheckInstalled
        | ScanChanges
        | ScanStatus
        | CancelScan
        | Discover { .. }
        | DiscoverEverything { .. }
        | EverythingStatus { .. }
        | Storage
        | MeasureStorage { .. }
        | StorageReview { .. }
        | SaveInventory
        | CleanupCandidates
        | CleanupPreview { .. }
        | RemovalHistory
        | RemovalPreview { .. }
        | PurgePreview { .. }
        | Preview { .. }
        | Verify { .. }
        | PreviewZip { .. }
        | ReviewZip { .. }
        | ZipInstallations
        | Review { .. }
        | Plan { .. }
        | Detect { .. }
        | Compatibility { .. }
        | ReleaseDownloads { .. }
        | ReleaseFiles { .. }
        | VersionAudit { .. }
        | Diagnostics
        | GameInbox
        | BrowserInbox
        | MatchGroups => return None,

        DesktopTracking { .. }
        | DesktopPendingWrite { .. }
        | DesktopHistoryApply { .. }
        | RateLocal { .. }
        | Progress { .. }
        | Organize { .. }
        | LibraryTitle { .. }
        | LibraryFamily { .. }
        | LibraryPart { .. }
        | GameViews { .. }
        | ReleaseReminder { .. }
        | BrowserDecision { .. }
        | Dismiss { .. }
        | AcknowledgeExit { .. }
        | ReviewNote { .. }
        | GameDraft { .. }
        | Artwork { .. } => "saving your edit",
        Launch { .. } => LAUNCHING,
        DeviceDisconnect | Disconnect => "disconnecting your account",
        DeviceStart { .. }
        | DevicePoll { .. }
        | DeviceResume
        | DeviceRestore
        | DeviceCancel { .. }
        | Connect { .. } => "updating your sign-in",
        Backup { .. }
        | BackupHistorical { .. }
        | PinPreoperationSnapshot { .. }
        | KeepHistory { .. }
        | AttachHistory { .. }
        | Restore { .. }
        | RecoverFiles { .. }
        | ImportSnapshot { .. }
        | SaveBackupRoot { .. }
        | AddSave { .. }
        | RemoveSave { .. } => "saving or recovering game data",
        StorageMove { .. }
        | InstallZip { .. }
        | StageZip { .. }
        | AbandonZip { .. }
        | Stage { .. }
        | Activate { .. }
        | Rollback { .. }
        | Abandon { .. }
        | AttachRelease { .. }
        | StageRelease { .. }
        | LocalReplacement { .. }
        | Reassociate { .. }
        | Configure { .. }
        | Register { .. }
        | RootSettings { .. }
        | SetExcluded { .. }
        | DesktopAdopt { .. }
        | BeginRelease { .. }
        | CancelRelease { .. }
        | SetActive { .. } => "updating an installation",
        Quarantine { .. } | FinishRemoval { .. } => "finishing storage cleanup",
        DesktopBackupImport { .. }
        | DesktopRatingImport { .. }
        | DesktopGrades { .. }
        | ApplyImport { .. }
        | ImportBrowser { .. } => "importing library records",
        GameEvidence { .. } | LocalgenExport { .. } => "writing the export",
        F95ReviewThread { mode, .. } if matches!(mode.as_str(), "preview" | "lookup") => return None,
        DesktopPublicPlaceholder { .. }
        | DesktopReviewEnrollment { .. }
        | DesktopLinkEvidence { .. }
        | F95CacheReview { .. }
        | F95ReviewThread { .. }
        | CatalogLink { .. }
        | Link { .. }
        | Unlink { .. }
        | GroupConfirmed { .. }
        | GroupBatch { .. } => "saving game matches",
        _ => "saving library changes",
    };
    Some(reason)
}

pub fn operation(request: &Request) -> Result<Operation<'static>> {
    GATE.admit(blocker(request), None)
}

pub fn background() -> Result<Operation<'static>> {
    GATE.admit(None, None)
}

/// The observer outlives the launch request. Carry just a reservation
/// across that wait, without holding a writer or changing thread-local state.
#[must_use]
pub(crate) struct PlaySession<'a>(Operation<'a>);

pub(crate) fn observe_game() -> Result<PlaySession<'static>> {
    GATE.admit(Some(PLAYING), CURRENT.with(Cell::get))
        .map(PlaySession)
}

impl<'a> PlaySession<'a> {
    pub(crate) fn finish(self) -> Result<Active<'a>> {
        // Acquire the finalization guard before releasing the observer.
        // There must be no gap between process exit and the backup.
        self.0
            .gate
            .admit(Some("saving your play session"), Some(self.0.context))?
            .enter()
    }
}

/// Wrap the commit or an irreversible side effect, not the work preparing it.
/// Already accepted foreground writes may finish nested work while draining.
pub fn critical(reason: &'static str) -> Result<Active<'static>> {
    GATE.admit(Some(reason), CURRENT.with(Cell::get))?.enter()
}

pub fn checkpoint() -> Result<()> {
    ensure!(GATE.ready(CURRENT.with(Cell::get)), PAUSED);
    Ok(())
}

pub(crate) fn generation() -> u64 {
    GATE.generation()
}

pub fn restart_pending() -> bool {
    !generation().is_multiple_of(2)
}

pub fn begin_restart() -> Result<Restart<'static>> {
    GATE.start()
}

#[must_use]
pub struct Restart<'a>(&'a Gate);

impl Restart<'_> {
    pub fn blockers(&self) -> Vec<&'static str> {
        self.0.blockers.lock().unwrap().keys().copied().collect()
    }
}

impl Drop for Restart<'_> {
    fn drop(&mut self) {
        self.0.epoch.fetch_add(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifications_protect_changes_but_allow_saved_work_to_resume() {
        for mode in ["preview", "lookup", "confirm", "undo"] {
            let request = Request::F95ReviewThread {
                installation: "copy".into(), evidence: "package".into(),
                reference: "12345".into(), mode: mode.into(), review_token: None,
            };
            assert_eq!(blocker(&request).is_some(), matches!(mode,"confirm"|"undo"));
        }
        for request in [
            Request::RefreshReviewAccount,
            Request::DesktopSync {
                generation: "test".into(),
                scan: false,
                enroll: false,
            },
            Request::DesktopPendingWrite {
                media: "x".into(),
                key: "y".into(),
                discard: false,
            },
            Request::DesktopWarmCovers {
                retry_attachments: false,
                no_f95_account: false,
            },
            Request::LibraryDetail { media: "x".into() },
            Request::GameViews {
                name: None,
                filters: None,
                remove: false,
            },
            Request::DesktopLinkInitial {
                compare_catalog: false,
            },
            Request::DesktopLinkConfirm {
                thread: "42".into(),
                snapshot: "test".into(),
            },
        ] {
            assert_eq!(blocker(&request), None);
        }
        for request in [
            Request::DesktopPendingWrite {
                media: "x".into(),
                key: "y".into(),
                discard: true,
            },
            Request::Launch {
                installation: "test".into(),
                wait: false,
            },
            Request::RateLocal {
                media: "test".into(),
                rating: Some(1.0),
            },
            Request::LibraryPart { edits: vec![] },
            Request::GameViews {
                name: Some("Keep".into()),
                filters: None,
                remove: true,
            },
            Request::Restore {
                snapshot: "test".into(),
            },
        ] {
            assert!(blocker(&request).is_some());
        }
    }

    #[test]
    fn retry_reopens_admission_but_rejects_stale_callbacks_and_queued_readers() {
        let gate = Gate::new();
        let old = gate.admit(None, None).unwrap();
        let _running = gate.admit(None, None).unwrap().enter().unwrap();
        let handoff = gate.start().unwrap();
        assert!(handoff.blockers().is_empty());
        assert!(gate.start().is_err());
        assert!(gate.admit(Some("new edit"), None).is_err());
        assert!(gate.admit(None, None).is_err());
        assert!(gate.admit(Some("commit"), CURRENT.with(Cell::get)).is_err());
        drop(handoff);
        assert!(old.enter().is_err());
        assert!(gate
            .admit(Some("late commit"), CURRENT.with(Cell::get))
            .is_err());
        assert!(gate.admit(Some("new edit"), None).is_ok());
    }

    #[test]
    fn queued_edits_block_before_the_worker_starts_and_counts_are_not_lost() {
        let gate = Gate::new();
        let held = gate.admit(Some("edit"), None).unwrap();
        let queued = gate.admit(Some("edit"), None).unwrap();
        let handoff = gate.start().unwrap();
        drop(held);
        assert_eq!(handoff.blockers(), vec!["edit"]);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let _write = queued.enter().unwrap();
                assert!(gate.ready(CURRENT.with(Cell::get)));
                let _nested = gate
                    .admit(Some("commit"), CURRENT.with(Cell::get))
                    .unwrap()
                    .enter()
                    .unwrap();
                assert_eq!(handoff.blockers(), vec!["commit", "edit"]);
            });
        });
        assert!(handoff.blockers().is_empty());
    }

    #[test]
    fn a_running_game_refuses_restart_without_interrupting_other_workers() {
        let gate = Gate::new();
        let sync = gate.admit(None, None).unwrap();
        let launch = gate.admit(Some(LAUNCHING), None).unwrap();
        assert!(gate.start().is_err());
        let first = PlaySession(gate.admit(Some(PLAYING), None).unwrap());
        let second = PlaySession(gate.admit(Some(PLAYING), None).unwrap());
        drop(launch);
        assert!(gate
            .start()
            .err()
            .unwrap()
            .to_string()
            .contains("running game"));
        drop(first);
        assert!(gate.start().is_err());
        assert_eq!(gate.generation(), 0);
        assert!(sync.enter().is_ok());
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let saving = second.finish().unwrap();
                let restart = gate.start().unwrap();
                assert_eq!(restart.blockers(), vec!["saving your play session"]);
                assert!(gate.admit(Some(LAUNCHING), None).is_err());
                let commit = gate.admit(Some("backup"), CURRENT.with(Cell::get)).unwrap();
                drop(commit);
                drop(saving);
                assert!(restart.blockers().is_empty());
            });
        });
    }

    #[test]
    fn concurrent_stall_does_not_hold_back_a_durable_edit_or_a_handoff() {
        for _ in 0..5 {
            let gate = Gate::new();
            let (release, stall) = std::sync::mpsc::channel();
            let (started, read) = std::sync::mpsc::channel();
            std::thread::scope(|scope| {
                let sync = gate.admit(None, None).unwrap();
                scope.spawn(move || {
                    let guard = sync.enter().unwrap();
                    started.send(()).unwrap();
                    stall
                        .recv_timeout(std::time::Duration::from_secs(3))
                        .unwrap();
                    assert!(!guard._held.gate.ready(CURRENT.with(Cell::get)));
                });
                read.recv().unwrap();
                let edit = gate
                    .admit(Some("saving the edit"), None)
                    .unwrap()
                    .enter()
                    .unwrap();
                let restart = gate.start().unwrap();
                assert_eq!(restart.blockers(), vec!["saving the edit"]);
                drop(edit);
                assert!(restart.blockers().is_empty());
                drop(restart);
                release.send(()).unwrap();
            });
        }
    }
}
