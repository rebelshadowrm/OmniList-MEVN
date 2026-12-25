//! Coordination is per database, not per request or account. Never hold a
//! permit across an HTTP request, a game scan or a user interaction.
use crate::{installation_check, update_barrier, Result};
use anyhow::{ensure, Context};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    ops::Deref,
    path::Path,
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

type Ready = ([u64; 3], i64);
#[derive(Default)]
struct Lane {
    state: Mutex<State>,
    ready: Mutex<Option<Ready>>,
    changed: Condvar,
}
#[derive(Default)]
struct State {
    next: u64,
    holder: Option<(u64, &'static str)>,
    waiting: VecDeque<u64>,
    records: VecDeque<Value>,
    journal_open: Option<Value>,
}
impl State {
    fn record(&mut self, event: Value) {
        if self.records.len() >= 72 {
            self.records.pop_front();
        }
        self.records.push_back(event);
    }
}

fn lane(db: &Connection) -> Arc<Lane> {
    let Some(name) = db.path().filter(|s| !s.is_empty()) else {
        return Default::default();
    };
    static LANES: OnceLock<Mutex<HashMap<String, Arc<Lane>>>> = OnceLock::new();
    let mut map = LANES.get_or_init(Default::default).lock().unwrap();
    if map.len() >= 48 {
        map.retain(|_, v| Arc::strong_count(v) > 1);
    }
    // sqlite3_db_filename is canonical for connections opened by Desktop.
    #[cfg(windows)]
    let name = name.trim_start_matches(r"\\?\").to_lowercase();
    map.entry(name.to_owned()).or_default().clone()
}

pub(crate) fn diagnostics(db: &Connection) -> Result<Value> {
    let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    let lane = lane(db);
    let state = lane.state.lock().unwrap();
    Ok(
        json!({"pid":std::process::id(),"journal":mode,"writer":state.holder,
        "queued":state.waiting.len(),"journalOpen":state.journal_open,"recent":state.records}),
    )
}

#[cfg(windows)]
pub(crate) fn local_disk(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let (Prefix::Disk(disk) | Prefix::VerbatimDisk(disk)) = prefix.kind() else {
        return false;
    };
    let root = [disk as u16, 58, 92, 0];
    // SAFETY: NUL-terminated drive root. DRIVE_FIXED excludes mapped drives.
    unsafe { GetDriveTypeW(root.as_ptr()) == 3 }
}
#[cfg(not(windows))]
fn local_disk(_path: &Path) -> bool {
    false
}

const OPEN_BUSY: Duration = Duration::from_millis(1500);

// PRAGMA journal_mode=WAL upgrades a read lock. SQLite may return BUSY
// immediately to avoid a deadlock with another opener or a pre-WAL writer.
// A retry is safe only outside a transaction, with the previous statement
// finalized. Re-read first: another process may already have enabled WAL.
fn negotiate_journal(db: &Connection, lane: &Lane) -> Result<()> {
    ensure!(
        db.is_autocommit(),
        "Finish the current operation before opening this library."
    );
    let started = Instant::now();
    let mut attempts = 0u32;
    let mut last = None;
    let read_mode = |sql: &str| db.query_row(sql, [], |r| r.get::<_, String>(0));
    db.busy_timeout(Duration::ZERO)?;
    let result = (|| -> Result<()> {
        loop {
            update_barrier::checkpoint()?;
            attempts += 1;
            let change = read_mode("PRAGMA journal_mode").and_then(|mode| {
                if mode.eq_ignore_ascii_case("wal") {
                    Ok(mode)
                } else {
                    read_mode("PRAGMA journal_mode=WAL")
                }
            });
            match change {
                Ok(mode) if mode.eq_ignore_ascii_case("wal") => return Ok(()),
                // If SQLite declined a mode switch without an error, it
                // cannot be assumed to be a temporary locking conflict.
                Ok(_) => anyhow::bail!("Concurrent reads are unavailable on this local disk. Check the library location and try again."),
                Err(error) => {
                    last=extended(&error);
                    if !last.is_some_and(|code| matches!(code & 255, 5 | 6)) ||
                        !db.is_autocommit() {
                        return Err(error.into());
                    }
                    let remaining=OPEN_BUSY.saturating_sub(started.elapsed());
                    if remaining.is_zero() {
                        return Err(error).context("Another application is using the library during its first upgrade. Finish the other operation and retry.");
                    }
                    let ms=(2u64 << attempts.min(4)) + u64::from(std::process::id() % 11);
                    std::thread::sleep(remaining.min(Duration::from_millis(ms)));
                }
            }
        }
    })();
    // Normal writes retain their own SQLite timeout on every exit path.
    db.busy_timeout(OPEN_BUSY)?;
    lane.state.lock().unwrap().journal_open = Some(json!({"pid":std::process::id(),
        "operation":"journal_open","attempts":attempts,
        "elapsedUs":started.elapsed().as_micros() as u64,"lastContention":last,
        "outcome":if result.is_ok() {"ready"} else {"deferred"}}));
    result
}

// The three bundled schemas only add named objects with IF NOT EXISTS.
// Let SQLite expand them in memory instead of parsing SQL or maintaining a
// second list of every table, partial index and trigger. No user data leaves
// the file. This runs at most once per file and schema cookie in a process.
fn needs_schema_upgrade(db: &Connection, schema: &str) -> Result<bool> {
    fn objects(db: &Connection) -> Result<HashSet<(String, String)>> {
        let mut statement = db.prepare(
            "SELECT type, lower(name) FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
        )?;
        let names = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(names.collect::<rusqlite::Result<_>>()?)
    }
    let expected = Connection::open_in_memory()?;
    expected.execute_batch(schema)?;
    Ok(!objects(&expected)?.is_subset(&objects(db)?))
}

/// Only the first opener of this database issues DDL. Re-check both file
/// identity and SQLite's schema cookie after a restore or external migration.
pub(crate) fn initialize(db: &Connection, file: &Path, schema: &str) -> Result<()> {
    db.busy_timeout(OPEN_BUSY)?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
    let lane = lane(db);
    let mut ready = lane.ready.lock().unwrap();
    let key = installation_check::file_id(file, false).filter(|v| !v.contains(&0));
    let cookie = || db.query_row("PRAGMA schema_version", [], |r| r.get::<_, i64>(0));
    let version = cookie()?;
    let initialized = key.is_some() && *ready == key.map(|k| (k, version));
    if local_disk(file) {
        // A maintenance process can revert WAL without changing schema_version.
        // Never change journalling on remote disks or relax durability.
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            negotiate_journal(db, &lane)?;
        }
    }
    if initialized {
        return Ok(());
    }
    // A current library can open while another process holds a write
    // reservation. Never upgrade a read transaction in place.
    let ready_version = if version == 0 || needs_schema_upgrade(db, schema)? {
        // The probe has released its statements. Reserve the writer before
        // any change and publish the *entire* upgrade with one durable commit.
        // A competing opener may have finished it already. Never retry a
        // partially executed batch or a commit with an uncertain result.
        let operation = if version == 0 {
            "schema_create"
        } else {
            "schema_upgrade"
        };
        let tx = writer(db, operation)?;
        tx.execute_batch(schema)
            .context("Could not prepare the library schema.")?;
        let upgraded = cookie()?;
        tx.commit()?;
        upgraded
    } else {
        version
    };
    *ready = key.map(|k| (k, ready_version));
    Ok(())
}

fn extended(error: &rusqlite::Error) -> Option<i32> {
    match error {
        rusqlite::Error::SqliteFailure(e, _) => Some(e.extended_code),
        _ => None,
    }
}
struct Lease {
    lane: Arc<Lane>,
    operation: &'static str,
    ticket: u64,
    owner: Option<(u64, &'static str)>,
    queued: Instant,
    granted: Instant,
    begun: Option<Instant>,
    outcome: &'static str,
    error: Option<i32>,
}

impl Lease {
    fn enter(lane: Arc<Lane>, operation: &'static str) -> Result<Self> {
        let queued = Instant::now();
        let mut state = lane.state.lock().unwrap();
        state.next += 1;
        let ticket = state.next;
        let owner = state.holder;
        state.waiting.push_back(ticket);
        while state.holder.is_some() || state.waiting.front() != Some(&ticket) {
            let cancelled = update_barrier::checkpoint();
            if queued.elapsed() >= Duration::from_secs(3) || cancelled.is_err() {
                state.waiting.retain(|v| *v != ticket);
                lane.changed.notify_all();
                state.record(
                    json!({"operation":operation,"writer":ticket,"competing":owner,
                    "queueUs":queued.elapsed().as_micros() as u64,"outcome":"deferred"}),
                );
                cancelled?;
                anyhow::bail!("Another library change is still saving. Retry after it finishes.");
            }
            state = lane
                .changed
                .wait_timeout(state, Duration::from_millis(60))
                .unwrap()
                .0;
        }
        state.waiting.pop_front();
        state.holder = Some((ticket, operation));
        drop(state);
        Ok(Self {
            lane,
            operation,
            ticket,
            owner,
            queued,
            granted: Instant::now(),
            begun: None,
            outcome: "deferred",
            error: None,
        })
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let ended = Instant::now();
        let mut s = self.lane.state.lock().unwrap();
        let begun = self.begun.unwrap_or(ended);
        s.record(
            json!({"writer":self.ticket,"operation":self.operation,"competing":self.owner,
            "queueUs":(self.granted-self.queued).as_micros() as u64,
            "sqliteWaitUs":(begun-self.granted).as_micros() as u64,
            "transactionUs":(ended-begun).as_micros() as u64,
            "outcome":self.outcome,"sqlite":self.error}),
        );
        s.holder = None;
        drop(s);
        self.lane.changed.notify_all();
    }
}

pub(crate) struct Write<'c> {
    // The transaction is released before the queue permit and updater guard.
    tx: Option<Transaction<'c>>,
    lease: Lease,
    _saving: update_barrier::Active<'static>,
}
impl<'c> Deref for Write<'c> {
    type Target = Transaction<'c>;
    fn deref(&self) -> &Self::Target {
        self.tx.as_ref().unwrap()
    }
}
impl Write<'_> {
    pub(crate) fn commit(mut self) -> Result<()> {
        match self.tx.take().unwrap().commit() {
            Ok(()) => {
                self.lease.outcome = "committed";
                Ok(())
            }
            Err(e) => {
                self.lease.error = extended(&e);
                self.lease.outcome = "commit-failed";
                Err(e).context("Could not commit this library change. Reopen it and retry.")
            }
        }
    }
}
impl Drop for Write<'_> {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            // SAFETY: this thread exclusively uses the live connection and
            // reads its last error before the explicit rollback can clear it.
            let code = unsafe { rusqlite::ffi::sqlite3_extended_errcode(tx.handle()) };
            if code > 0 && code != 100 && code != 101 {
                self.lease.error = Some(code);
            }
            self.lease.outcome = if tx.rollback().is_ok() {
                "rolled-back"
            } else {
                "rollback-failed"
            };
        }
    }
}

/// Acquire SQLite's write reservation *before* reading state to be changed.
/// SQLite may wait for another process while acquiring the reservation. Never
/// retry a body, commit or external side effect after an ambiguous failure.
pub(crate) fn writer<'c>(db: &'c Connection, operation: &'static str) -> Result<Write<'c>> {
    ensure!(db.is_autocommit(), "Nested library write in {operation}");
    let mut lease = Lease::enter(lane(db), operation)?;
    let saving = update_barrier::critical(match operation {
        "account_edit" | "local_title" | "library_part" | "local_family" | "organize"
        | "local_rating" | "local_progress" | "game_draft" | "review_note" | "acknowledge_exit" => {
            "saving your edit"
        }
        "active_copy" => "updating an installation",
        "manual_group" | "dismiss_match" | "lookup" | "review" | "confirm_pending" => {
            "saving a game match"
        }
        "index" | "scan" => "saving the folder index",
        "cover" => "saving cover artwork",
        "schema_create" => "creating the library",
        "schema_upgrade" => "updating the library database",
        "preferences" | "root_settings" | "save_mapping" => "saving installation settings",
        "storage_measure" => "saving storage measurements",
        "register" => "registering a storage folder",
        "cache_assets" => "remembering checked folders",
        "notice" | "notice_done" => "saving pending folder checks",
        _ => "saving library changes",
    })?;
    let tx = match Transaction::new_unchecked(db, TransactionBehavior::Immediate) {
        Ok(t) => t,
        Err(e) => {
            lease.error = extended(&e);
            lease.outcome = "begin-failed";
            if lease.error.is_some_and(|v| matches!(v & 255, 5 | 6)) {
                return Err(e).context("Another program is writing to this library. Your change was not saved. Please retry.");
            }
            return Err(e.into());
        }
    };
    lease.begun = Some(Instant::now());
    Ok(Write {
        tx: Some(tx),
        lease,
        _saving: saving,
    })
}

/// Build a plan from one read snapshot. If a different connection committed
/// meanwhile, recompute only the pure local plan. There are no side effects to
/// retry. Bound retries under a sustained stream of index/connector writes.
pub(crate) fn plan<'a, T>(
    db: &'a Connection,
    operation: &'static str,
    mut read: impl FnMut() -> Result<T>,
) -> Result<(Write<'a>, T)> {
    let revision = || db.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0));
    for _ in 0..2 {
        update_barrier::checkpoint()?;
        let view = db.unchecked_transaction()?;
        let before = revision()?;
        let result = read()?;
        view.commit()?;
        let tx = writer(db, operation)?;
        if revision()? == before {
            return Ok((tx, result));
        }
        drop(tx);
    }
    // The next reader prepares under reservation, guaranteeing progress.
    // Callers may only perform local database and memory work in this closure.
    let tx = writer(db, operation)?;
    let result = read()?;
    Ok((tx, result))
}

#[cfg(test)]
mod tests {
    use super::*;
    const TEST_SCHEMA: &str =
        "CREATE TABLE IF NOT EXISTS tally(key INTEGER PRIMARY KEY, val INTEGER);";
    fn open(file: &Path) -> Result<Connection> {
        let db = Connection::open(file)?;
        initialize(&db, file, TEST_SCHEMA)?;
        Ok(db)
    }

    #[test]
    fn interrupted_first_open_is_atomic_and_retryable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("first.sqlite3");
        let db = Connection::open(&file)?;
        let invalid = format!("{TEST_SCHEMA} CREATE TABLE bad(");
        assert!(initialize(&db, &file, &invalid).is_err());
        assert!(db.is_autocommit());
        assert_eq!(
            db.query_row("SELECT count(*) FROM sqlite_master", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        let ready = open(&file)?;
        assert!(ready.is_autocommit());
        assert_eq!(
            ready.query_row("SELECT count(*) FROM tally", [], |r| r.get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            ready.query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))?,
            2
        );
        assert!(ready.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, bool>(0))?);
        Ok(())
    }

    #[test]
    fn interrupted_existing_upgrade_rolls_back_only_the_new_schema() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("prior.sqlite3");
        let db = Connection::open(&file)?;
        db.execute_batch("CREATE TABLE seed(id); INSERT INTO seed VALUES(7);")?;
        // The full script is valid on a new file. On this older schema
        // creating the index fails *after* adding the new tally table.
        let broken = format!(
            "{TEST_SCHEMA} CREATE TABLE IF NOT EXISTS seed(id, added);
            CREATE INDEX IF NOT EXISTS bad ON seed(added);"
        );
        assert!(initialize(&db, &file, &broken).is_err());
        assert!(db.is_autocommit());
        let state = diagnostics(&db)?;
        let failed = state["recent"].as_array().unwrap().last().unwrap();
        assert_eq!(failed["operation"], "schema_upgrade");
        assert_eq!(failed["outcome"], "rolled-back");
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_master WHERE name='tally'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        let reopened = open(&file)?;
        assert_eq!(
            reopened.query_row("SELECT id FROM seed", [], |r| r.get::<_, i64>(0))?,
            7
        );
        assert_eq!(
            reopened.query_row("SELECT count(*) FROM tally", [], |r| r.get::<_, i64>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn already_current_library_opens_without_a_writer_and_repairs_a_missing_index() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("prior.sqlite3");
        let peer = Connection::open(&file)?;
        let schema = include_str!("schema.sql");
        if local_disk(&file) {
            peer.execute_batch("PRAGMA journal_mode=WAL;")?;
        }
        peer.execute_batch(schema)?;
        peer.execute_batch("BEGIN IMMEDIATE;")?;
        let db = Connection::open(&file)?;
        db.busy_timeout(Duration::from_millis(50))?;
        initialize(&db, &file, schema)?;
        assert!(diagnostics(&db)?["recent"].as_array().unwrap().is_empty());
        peer.execute_batch("ROLLBACK; DROP INDEX safe_match_owner;")?;
        initialize(&db, &file, schema)?;
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_master WHERE name='safe_match_owner'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn journal_upgrade_waits_for_a_pre_wal_writer_then_keeps_the_original_row() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("old.sqlite3");
        let competitor = Connection::open(&file)?;
        competitor.execute_batch("PRAGMA journal_mode=DELETE; CREATE TABLE seed(a); INSERT INTO seed VALUES(8); BEGIN IMMEDIATE; UPDATE seed SET a=9;")?;
        let db = Connection::open(&file)?;
        let lane = lane(&db);
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(145));
            competitor.execute_batch("ROLLBACK;")
        });
        negotiate_journal(&db, &lane)?;
        release.join().unwrap()?;
        let state = diagnostics(&db)?;
        assert_eq!(state["journal"], "wal");
        assert!(state["journalOpen"]["attempts"].as_u64().unwrap() > 1);
        assert_eq!(state["journalOpen"]["outcome"], "ready");
        assert_eq!(
            db.query_row("SELECT a FROM seed", [], |r| r.get::<_, i64>(0))?,
            8
        );
        assert_eq!(
            db.query_row("pragma busy_timeout", [], |r| r.get::<_, u64>(0))?,
            1500
        );
        Ok(())
    }

    #[test]
    fn journal_negotiation_cannot_retry_a_write_or_an_io_error() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("guard.sqlite3");
        let db = Connection::open(&file)?;
        let l = lane(&db);
        db.execute_batch("PRAGMA journal_mode=DELETE; CREATE TABLE seed(a); BEGIN IMMEDIATE; INSERT INTO seed VALUES(8);")?;
        assert!(negotiate_journal(&db, &l).is_err());
        assert!(!db.is_autocommit());
        db.execute_batch("COMMIT;")?;
        drop(db);
        let ro = Connection::open_with_flags(&file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        assert!(negotiate_journal(&ro, &l).is_err());
        assert_eq!(diagnostics(&ro)?["journalOpen"]["attempts"], 1);
        assert_eq!(
            ro.query_row("select sum(a) from seed", [], |r| r.get::<_, i64>(0))?,
            8
        );
        Ok(())
    }

    #[test]
    fn a_failed_body_rolls_back_and_does_not_poison_the_next_writer() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let file = scratch.path().join("injected.sqlite3");
        let db = open(&file)?;
        {
            let tx = writer(&db, "bad_body")?;
            assert!(writer(&db, "nested").is_err());
            tx.execute("INSERT INTO tally VALUES(1,0)", [])?;
            assert!(tx.execute("INSERT INTO tally VALUES(1,0)", []).is_err());
        }
        let trace = diagnostics(&db)?;
        let events = trace["recent"].as_array().unwrap();
        assert_eq!(events[0]["operation"], "schema_create");
        assert_eq!(events[0]["outcome"], "committed");
        let failure = events.last().unwrap();
        assert_eq!(failure["operation"], "bad_body");
        assert_eq!(failure["outcome"], "rolled-back");
        assert_eq!(failure["sqlite"].as_i64().unwrap() & 255, 19);
        let tx = writer(&db, "retry")?;
        tx.execute("INSERT INTO tally VALUES(1,42)", [])?;
        tx.commit()?;
        let verify = open(&file)?;
        assert_eq!(
            verify.query_row("SELECT val FROM tally", [], |r| r.get::<_, i64>(0))?,
            42
        );
        assert_eq!(
            verify.query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))?,
            2
        );
        assert_eq!(
            verify.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))?,
            1
        );
        Ok(())
    }

    #[test]
    fn busy_outside_writer_expires_before_work_and_never_blocks_another_profile() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let file = scratch.path().join("busy.sqlite3");
        let db = open(&file)?;
        let other = open(&scratch.path().join("other.sqlite3"))?;
        let peer = Connection::open(&file)?;
        peer.execute_batch("BEGIN IMMEDIATE; INSERT INTO tally VALUES(1,123);")?;
        db.busy_timeout(Duration::from_millis(60))?;
        let started = Instant::now();
        assert!(writer(&db, "first").is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        let state = diagnostics(&db)?;
        let failure = state["recent"].as_array().unwrap().last().unwrap();
        assert_eq!(failure["operation"], "first");
        assert_eq!(failure["outcome"], "begin-failed");
        assert_eq!(failure["sqlite"], 5);
        peer.execute_batch("ROLLBACK")?;
        let tx = writer(&db, "second")?;
        writer(&other, "unrelated")?.commit()?;
        tx.execute("INSERT INTO tally VALUES(1,42)", [])?;
        tx.commit()?;
        assert_eq!(diagnostics(&db)?["queued"], 0);
        Ok(())
    }

    #[test]
    fn read_during_edit_and_replan_after_a_competing_commit() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let file = scratch.path().join("wal.sqlite3");
        let db = open(&file)?;
        let peer = open(&file)?;
        if local_disk(&file) {
            assert_eq!(diagnostics(&db)?["journal"], "wal");
        } else {
            // Local disposable fixture only.
            db.execute_batch("PRAGMA journal_mode=WAL;")?;
        }
        db.execute("INSERT INTO tally VALUES(1,0)", [])?;
        let mut plans = 0;
        let (edit, read) = plan(&db, "apply", || {
            let value = db.query_row("SELECT val FROM tally WHERE key=1", [], |r| {
                r.get::<_, i64>(0)
            })?;
            plans += 1;
            if plans == 1 {
                let tx = writer(&peer, "racing_refresh")?;
                tx.execute("UPDATE tally SET val=val+1", [])?;
                tx.commit()?;
                assert_eq!(
                    db.query_row("SELECT val FROM tally WHERE key=1", [], |r| r
                        .get::<_, i64>(0))?,
                    0
                );
            }
            Ok(value)
        })?;
        assert_eq!((plans, read), (2, 1));
        edit.execute("UPDATE tally SET val=?", [read + 5])?;
        assert_eq!(
            peer.query_row("SELECT val FROM tally", [], |r| r.get::<_, i64>(0))?,
            1
        );
        edit.commit()?;
        assert_eq!(
            peer.query_row("SELECT val FROM tally", [], |r| r.get::<_, i64>(0))?,
            6
        );
        Ok(())
    }

    #[test]
    fn schema_cache_rechecks_the_cookie_but_leaves_ordinary_connections_readable() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let file = scratch.path().join("schema.sqlite3");
        let db = open(&file)?;
        let permit = writer(&db, "independent_work")?;
        let reader = open(&file)?;
        assert_eq!(
            reader.query_row("SELECT count(*) FROM tally", [], |r| r.get::<_, i64>(0))?,
            0
        );
        permit.commit()?;
        db.execute_batch("DROP TABLE tally;")?;
        let other = open(&file)?;
        assert_eq!(
            other.query_row("SELECT count(*) FROM tally", [], |r| r.get::<_, i64>(0))?,
            0
        );
        Ok(())
    }
}
