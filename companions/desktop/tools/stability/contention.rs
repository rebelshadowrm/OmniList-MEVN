//! Compiled into an isolated probe by tools/stability/prepare.py.
//! This file never gets linked into an installed client.
use super::*;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use std::{
    cell::RefCell,
    sync::{Barrier, Mutex, OnceLock},
    thread,
    time::Instant,
};

static CLOCK: OnceLock<Instant> = OnceLock::new();
static EVENTS: Mutex<Vec<Value>> = Mutex::new(Vec::new());
#[derive(Default)]
struct Spans {
    id: usize,
    start: u64,
    txn: u64,
    first: bool,
    op: &'static str,
    statements: u64,
}
thread_local! { static S:RefCell<Spans>=RefCell::new(Spans::default()); }

fn now() -> u64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_micros() as u64
}
fn mark(s: &Spans, phase: &str, elapsed: u64) {
    EVENTS.lock().unwrap().push(json!({"us":now(),"connection":s.id,"operation":s.op,"phase":phase,
       "wallUs":elapsed,"txnUs":if s.txn==0{0}else{now().saturating_sub(s.txn)},"statements":s.statements}))
}
fn trace(evt: TraceEvent<'_>) {
    // Never record SQL text, values or names from the profile.
    S.with(|s| {
        let mut st = s.borrow_mut();
        match evt {
            TraceEvent::Stmt(_, sql) => {
                st.statements += 1;
                let head = sql.trim_start().split_whitespace().next().unwrap_or("");
                st.start = now();
                if head.eq_ignore_ascii_case("BEGIN") {
                    st.txn = st.start;
                    st.first = false;
                    mark(
                        &st,
                        if sql.contains("IMMEDIATE") {
                            "request-writer"
                        } else {
                            "begin-deferred"
                        },
                        0,
                    );
                } else if matches!(head, "UPDATE" | "INSERT" | "DELETE" | "REPLACE") && !st.first {
                    mark(&st, "first-write", 0);
                    st.first = true;
                } else if matches!(head, "COMMIT" | "END" | "ROLLBACK") {
                    mark(
                        &st,
                        if head == "ROLLBACK" {
                            "rollback-start"
                        } else {
                            "commit-start"
                        },
                        0,
                    );
                }
            }
            TraceEvent::Profile(stmt, _) => {
                let sql = stmt.sql();
                let head = sql.trim_start().split_whitespace().next().unwrap_or("");
                let elapsed = now().saturating_sub(st.start);
                match head {
                    "BEGIN" => mark(&st, "begin-returned", elapsed),
                    "COMMIT" | "END" | "ROLLBACK" => {
                        mark(
                            &st,
                            if head == "ROLLBACK" {
                                "rollback-returned"
                            } else {
                                "commit-returned"
                            },
                            elapsed,
                        );
                        st.txn = 0;
                    }
                    _ if elapsed >= 4000 => mark(
                        &st,
                        if matches!(head, "UPDATE" | "INSERT" | "DELETE" | "REPLACE") {
                            "write-wait"
                        } else {
                            "statement"
                        },
                        elapsed,
                    ),
                    _ => (),
                }
            }
            _ => {}
        }
    });
}
fn span(id: usize, name: &'static str) {
    S.with(|s| {
        let mut s = s.borrow_mut();
        *s = Spans {
            id,
            op: name,
            ..Default::default()
        };
        mark(&s, "start", 0)
    })
}
// Each worker must report readiness, even if opening its connection failed.
// An early return before Barrier::wait used to strand the remaining workers.
struct Arrival<'a>(Option<&'a Barrier>);
impl Drop for Arrival<'_> {
    fn drop(&mut self) {
        if let Some(gate) = self.0.take() {
            gate.wait();
        }
    }
}
fn code(error: &anyhow::Error) -> Option<i32> {
    match error.downcast_ref::<rusqlite::Error>() {
        Some(rusqlite::Error::SqliteFailure(err, _)) => Some(err.extended_code),
        _ => None,
    }
}

// The harness captures stderr and accepts only these value-free markers.
// Keep the last stage of each worker even if the process misses its deadline.
fn progress(connection: usize, stage: &str) {
    eprintln!("probe-step {} {} {}", now(), connection, stage);
}

fn run(
    home: &Path,
    job: usize,
    gate: &Barrier,
    origin: &str,
    media: &str,
    receipts: &[(String, String, String)],
    undo: &(String, String, String),
    phase: &str,
) -> Value {
    let label = match job {
        0 => "sync-map",
        1 => "search-receipts",
        2 => "queued-edit",
        3 => "details",
        4 => "full-list",
        5 => "interests",
        6 => "watcher",
        7 => "review-undo",
        8 => "edit-retry",
        _ => "provider-read",
    };
    let arrival = Arrival(Some(gate));
    let open = now();
    progress(job, "open");
    let connection = (|| -> Result<_> {
        if job == 9 && std::env::var_os("OMNI_PROBE_FAIL_OPEN").is_some() {
            anyhow::bail!("Injected probe connection failure")
        }
        let lib = Library::open_with_external(home, None)?;
        if job == 6 {
            lib.db.busy_timeout(Duration::from_millis(250))?;
        }
        Ok(lib)
    })();
    let open_us = now() - open;
    let mut lib = match connection {
        Ok(lib) => lib,
        Err(e) => {
            progress(job, "open-error");
            return json!({"operation":label,"phase":"open","us":open_us,"connection":job,
              "openUs":open_us,"batchWaitUs":0,"sqlite":code(&e),"success":false,
              "other":code(&e).is_none(),"result":0,"autocommit":true});
        }
    };
    progress(job, "client");
    lib.scoped = true;
    lib.db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT | TraceEventCodes::SQLITE_TRACE_PROFILE,
        Some(trace),
    );
    let mut account = catalog::Account {
        origin: origin.parse().unwrap(),
        id: "101010101010101010101010".into(),
        name: "Replay".into(),
        access: "test".into(),
        refresh: String::new(),
        generation: "test".into(),
        device: None,
    };
    let client = catalog::client().unwrap();
    progress(job, "ready");
    let go = now();
    drop(arrival);
    progress(job, "working");
    let wait = now() - go;
    let start = now();
    span(job, label);
    let mut result = 0;
    let work = (|| -> Result<()> {
        match job {
            0 => {
                lib.link_desktop_account(&account)?;
                result = 1;
            }
            1 => {
                thread::sleep(Duration::from_millis(18));
                for f in receipts {
                    let decision: f95_discovery::Decision = serde_json::from_str(&f.2)?;
                    result += lib.f95_record(&f.0, &f.1, &decision)? as usize;
                    thread::sleep(Duration::from_millis(7));
                }
            }
            2 | 8 => {
                thread::sleep(Duration::from_millis(if job == 2 { 10 } else { 27 }));
                let body = json!({"baseRevision":1,"patch":{"status":"playing"}});
                lib.queue_account_write(&account, media, "replay-edit-1", &body)?;
                if job == 2 {
                    lib.choose_display_title(media, Some("Checked local title"))?;
                }
                result = 1;
            }
            3 | 4 => {
                let ids = lib.list_family(&[media.to_string()])?;
                let read = lib.db.unchecked_transaction()?;
                let mut view =
                    lib.read_library(job == 4, if job == 3 { Some(&ids) } else { None })?;
                lib.desktop_overlay_for(&mut view, origin, &account.id)?;
                game_copies::library_cards(&mut view);
                result = view["media"].as_array().unwrap().len();
                read.commit()?;
            }
            5 => {
                lib.refresh_interests(
                    &client,
                    &mut account,
                    &json!({"gameInterests":{"revision":1}}),
                )?;
                result = 1;
            }
            6 => {
                thread::sleep(Duration::from_millis(5));
                // Actual per-root index checkpoint SQL, no access to the stored paths.
                let (path, stamp): (String, String) = lib.db.query_row(
                    "SELECT path,identity FROM storage_identity LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                crate::indexing::replay_checkpoint(&lib, &path, &stamp)?;
                result = lib.db.query_row(
                    "SELECT count(*) FROM storage_identity WHERE path=? AND audit_after='replay'",
                    [path],
                    |r| r.get(0),
                )?;
            }
            7 => {
                lib.f95_review_thread(&undo.0, &undo.1, &undo.2, "undo")?;
                result = 1;
            }
            _ => {
                result = lib.f95_queue(false)?.len();
            }
        }
        Ok(())
    })();
    let error = work.as_ref().err();
    let sqlite = error.and_then(code);
    let other = error.is_some() && sqlite.is_none();
    if other && std::env::var_os("LOCAL_REPLAY_DEBUG").is_some() {
        eprintln!("Private diagnostic {} {:?}", label, error);
    }
    S.with(|s| {
        mark(
            &s.borrow(),
            if work.is_ok() { "ok" } else { "error" },
            now() - start,
        )
    });
    progress(job, if work.is_ok() { "done" } else { "failed" });
    json!({"operation":label,"phase":phase,"us":now()-start,"connection":job,"batchWaitUs":wait,"openUs":open_us,
        "sqlite":sqlite,"success":work.is_ok(),"other":other,"result":result,"autocommit":lib.db.is_autocommit()})
}

pub fn probe(home: &Path, port: u16, out: &Path, phase: &str) -> Result<()> {
    ensure!(
        home.is_absolute()
            && home.join(".isolated-replay").is_file()
            && home.parent().is_some_and(|d| d
                .file_name()
                .is_some_and(|v| v.to_string_lossy().starts_with("omnilist-contention-"))),
        "Isolated snapshot required"
    );
    let origin = format!("http://127.0.0.1:{port}/");
    progress(100, "opening");
    let mut lib = Library::open_with_external(home, None)?;
    progress(100, "fixture");
    let home = lib.home.clone();
    // No observer recovery, game launches, filesystem scans or personal accounts.
    ensure!(
        lib.db.query_row(
            "SELECT count(*) FROM session WHERE state='observing'",
            [],
            |r| r.get::<_, u32>(0)
        )? == 0,
        "Stop active sessions in the test copy"
    );
    let user = "101010101010101010101010";
    let tuple = |sql: &str| -> Result<_> {
        Ok(lib.db.query_row(sql, [], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?)
    };
    // Echo the request's receipt only when the selected worker protocol
    // provides it. Exercise four distinct accepted discovery writes.
    let mut lookup = Vec::new();
    for row in lib.f95_queue(true)? {
        let request = serde_json::to_value(&row)?;
        let Some(raw) = lib
            .db
            .query_row(
                "SELECT decision FROM f95_lookup WHERE installation=?1
            AND evidence=?2 AND json_extract(decision,'$.reason')='no_title_candidate'",
                params![row.installation, row.evidence],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        else {
            continue;
        };
        let mut decision: Value = serde_json::from_str(&raw)?;
        for key in ["lookupStamp", "replyReceipt"] {
            if !request[key].is_null() {
                decision[key] = request[key].clone();
            }
        }
        lookup.push((row.installation, row.evidence, decision.to_string()));
        if lookup.len() == 4 {
            break;
        }
    }
    ensure!(
        lookup.len() == 4,
        "Need four eligible discovery rows for this fixture"
    );
    let undo=tuple("SELECT f.installation,f.evidence,json_extract(f.thread,'$.id') FROM f95_confirmation f JOIN installation i ON i.id=f.installation JOIN observation o ON o.installation=i.id WHERE i.available=1 AND json_type(o.details,'$.fileIdentity')='object' AND NOT EXISTS(SELECT 1 FROM provider_ref WHERE media_id=i.media_id) LIMIT 1")?;
    let media=lib.db.query_row("SELECT i.media_id FROM installation i JOIN desktop_account_media d ON d.media=i.media_id WHERE i.available=1 LIMIT 1",[],|r|r.get::<_,String>(0))?;
    let journal: String = lib.db.query_row("pragma journal_mode", [], |r| r.get(0))?;
    let n0: u32 = lib
        .db
        .query_row("select count(*) from media", [], |r| r.get(0))?;
    let total: u32 = lib
        .db
        .query_row("select count(*) from companion_interest", [], |r| r.get(0))?;
    let setup = lib.db.transaction()?;
    for table in [
        "companion_interest",
        "companion_cursor",
        "companion_coverage",
        "companion_change",
        "companion_interest_coverage",
        "companion_claim_coverage",
        "companion_revised_cursor",
    ] {
        setup.execute(
            &format!("UPDATE {table} SET origin=?1,account=?2"),
            params![origin, user],
        )?;
    }
    setup.execute("UPDATE companion_link SET origin=?1", [&origin])?;
    setup.commit()?;
    drop(lib);
    let setup_us = now();
    progress(100, "batch");
    let started = now();
    let jobs = if phase == "sync" {
        vec![0, 1, 2, 3, 4, 6, 8, 9]
    } else if phase == "interest" {
        vec![1, 2, 3, 4, 5, 6, 8, 9]
    } else {
        (0..10).collect()
    };
    let gate = Barrier::new(jobs.len());
    let actions = thread::scope(|s| {
        let handles: Vec<_> = jobs
            .into_iter()
            .map(|job| {
                let g = &gate;
                let h = &home;
                let o = &origin;
                let m = &media;
                let l = &lookup;
                let u = &undo;
                s.spawn(move || run(h, job, g, o, m, l, u, phase))
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    let cost = now() - started;
    progress(100, "verify");
    // 0.4.42 requires &mut self for the final account recheck.
    #[allow(unused_mut)]
    let mut db = Library::open_with_external(&home, None)?;
    let account = catalog::Account {
        origin: origin.parse()?,
        id: user.into(),
        name: "Replay".into(),
        access: String::new(),
        refresh: String::new(),
        generation: String::new(),
        device: None,
    };
    let count =
        |db: &Library, sql: &str| -> Result<u32> { Ok(db.db.query_row(sql, [], |r| r.get(0))?) };
    let edits=count(&db,"SELECT count(*) FROM desktop_history_migration h JOIN desktop_write_state w USING(key) WHERE h.key='replay-edit-1'")?;
    let titles = count(
        &db,
        "SELECT count(*) FROM desktop_title WHERE title='Checked local title'",
    )?;
    let check: String = db
        .db
        .query_row("pragma integrity_check", [], |r| r.get(0))?;
    progress(100, "reopen");
    let mut counts = vec![n0];
    for _ in 0..3 {
        db.link_desktop_account(&account)?;
        counts.push(count(&db, "select count(*) from media")?);
    }
    let saved = count(&db, "select count(*) from companion_interest")?;
    progress(100, "report");
    let report = json!({"setupUs":setup_us,"verificationUs":now()-started-cost,"run":phase,"pid":std::process::id(),"journal":journal,"file":"library.sqlite3",
    "writes":writes(&db)?,"wallUs":cost,"media":counts,"initialInterests":total,"finalInterests":saved,
    "pendingEdits":edits,"savedTitles":titles,"integrity":check=="ok","jobs":actions,"events":*EVENTS.lock().unwrap()});
    std::fs::write(out, serde_json::to_vec(&report)?)?;
    Ok(())
}
