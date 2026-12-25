use crate::f95_session::Provider;
mod browser;
use browser::Source;
use omnilist_desktop::{
    desktop_action, desktop_f95_catalogue, desktop_f95_connection, desktop_f95_cover_queue,
    desktop_f95_queue, desktop_f95_record, desktop_f95_save_cover, desktop_f95_verify,
    desktop_f95_watched,
    f95_discovery::{CoverWork, Decision, Installation},
    update_barrier, F95Connection, Request,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    active: bool,
    state: &'static str,
    total: usize,
    completed: usize,
    failure: Option<String>,
    retry_at: u64,
    scan_warnings: usize,
    covers_only: bool,
    covers_saved: usize,
    catalogue_threads: usize,
    more: bool,
    watched: bool,
    watched_added: usize,
    via_browser: Option<bool>,
    #[cfg(all(windows, feature = "updater-pilot"))]
    browser_fixture: Option<String>,
}

pub(crate) struct Job {
    generation: String,
    automatic: bool,
    interactive: bool,
    setup_revision: Option<u64>,
    cancelled: AtomicBool,
    prefer_app: AtomicBool,
    input: Mutex<Option<ChildStdin>>,
    #[cfg(all(windows, feature = "app-updater"))]
    worker: Mutex<Option<std::os::windows::io::OwnedHandle>>,
    status: Mutex<Status>,
}

impl Job {
    fn set_state(&self, state: &'static str) {
        self.status.lock().unwrap().state = state;
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        // A worker can be writing a provider reply. Never wait on its pipe
        // here. That writer closes the input itself if cancellation won.
        if let Ok(mut input) = self.input.try_lock() {
            input.take();
        }
        self.set_state("stopping");
    }

    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub(crate) struct Jobs(Mutex<Option<Arc<Job>>>);

impl Jobs {
    #[cfg(all(windows, feature = "app-updater"))]
    pub(crate) fn helper_running(&self) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject};
        let job = self.0.lock().unwrap().clone();
        job.is_some_and(|job| {
            let worker = job.worker.lock().unwrap();
            // The helper's executable is part of the upgrade. Check the actual
            // process handle, even if a provider request is still waiting.
            worker.as_ref().is_some_and(|child| unsafe {
                WaitForSingleObject(child.as_raw_handle(), 0) != WAIT_OBJECT_0
            })
        })
    }

    pub(crate) fn cancel_active(&self) {
        let job = self.0.lock().unwrap().clone();
        if let Some(job) = job.filter(|j| j.status.lock().unwrap().active) {
            job.stop();
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum Event {
    Provider {
        operation: String,
        args: serde_json::Value,
    },
    Watched {
        games: Vec<(String, String)>,
    },
    Catalogue {
        threads: usize,
    },
    Progress {
        state: String,
    },
    Row {
        installation: String,
        decision: Decision,
        cover: Option<String>,
        #[serde(default)]
        revision: bool,
    },
    Cover {
        thread: String,
        url: Option<String>,
        complete: bool,
    },
    Finished {
        #[serde(default)]
        more: bool,
    },
    Stopped {
        failure: String,
        #[serde(rename = "retryAfter")]
        retry_after: Option<f64>,
    },
}

struct Worker(Child);

impl Drop for Worker {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn helper(app: &tauri::AppHandle) -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let exe = app
        .path()
        .resource_dir()
        .ok()?
        .join("omnilist-f95-worker.exe");
    exe.is_file().then_some(exe)
}

#[tauri::command]
pub(crate) fn f95_status(
    app: tauri::AppHandle,
    storage: tauri::State<'_, super::Storage>,
    generation: String,
) -> serde_json::Value {
    let jobs = storage.f95.0.lock().unwrap();
    let job = jobs.as_ref().filter(|job| job.generation == generation);
    json!({"enabled":helper(&app).is_some(), "job":job.map(|job| job.status.lock().unwrap().clone())})
}

#[tauri::command]
pub(crate) fn f95_use_app(
    storage: tauri::State<'_, super::Storage>,
    generation: String,
) {
    let jobs = storage.f95.0.lock().unwrap();
    if let Some(job) = jobs.as_ref().filter(|job| job.generation == generation && job.interactive) {
        job.prefer_app.store(true, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) async fn f95_stop(
    storage: tauri::State<'_, super::Storage>,
    generation: String,
) -> Result<(), String> {
    let job = storage.f95.0.lock().unwrap().clone();
    if let Some(job) =
        job.filter(|job| job.generation == generation && job.status.lock().unwrap().active)
    {
        let scanning = job.status.lock().unwrap().state == "scanning";
        job.stop();
        if scanning {
            let home = storage.home.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                desktop_action(&home, Request::CancelScan, &generation, false, None)
            })
            .await;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn f95_start(
    app: tauri::AppHandle,
    storage: tauri::State<'_, super::Storage>,
    generation: String,
    scan: bool,
    retry: bool,
    covers_only: Option<bool>,
    watched: Option<bool>,
    automatic: Option<bool>,
    interactive: Option<bool>,
    setup_revision: Option<u64>,
) -> Result<(), String> {
    let exe = helper(&app).ok_or("F95 discovery is unavailable in this build.")?;
    let activity = update_barrier::background().map_err(|e| e.to_string())?;
    let covers_only = covers_only.unwrap_or_default();
    let watched = watched.unwrap_or_default();
    let automatic = automatic.unwrap_or(false);
    let interactive = automatic && interactive.unwrap_or(false);
    if automatic && (generation.is_empty() || scan || retry || covers_only || watched) {
        return Err("Automatic discovery requires a signed-in game library.".into());
    }
    if generation.is_empty() || interactive != setup_revision.is_some() {
        return Err("Sign in to OmniList before setting up F95.".into());
    }
    if watched && (scan || retry || covers_only) {
        return Err("Run watched import separately".into());
    }
    let job = Arc::new(Job {
        generation,
        automatic,
        interactive,
        setup_revision,
        cancelled: AtomicBool::new(false),
        prefer_app: AtomicBool::new(false),
        input: Mutex::new(None),
        #[cfg(all(windows, feature = "app-updater"))]
        worker: Mutex::new(None),
        status: Mutex::new(Status {
            active: true,
            state: if scan && !covers_only {
                "scanning"
            } else {
                "preparing"
            },
            covers_only,
            watched,
            ..Status::default()
        }),
    });
    {
        let mut slot = storage.f95.0.lock().unwrap();
        if let Some(existing) = slot.as_ref() {
            let status = existing.status.lock().unwrap();
            if status.active {
                return Err("F95 discovery is already running.".into());
            }
            if status.retry_at > now() {
                return Err("F95 asked Desktop to wait before searching again.".into());
            }
        }
        *slot = Some(job.clone());
    }
    let home = storage.home.clone();
    let running = job.clone();
    let run = tauri::async_runtime::spawn_blocking(move || {
        let Ok(_activity) = activity.enter() else {
            // The update can begin and roll back while a queued job is
            // waiting for a worker. This was a pause, not a provider error.
            running.stop();
            return Ok(());
        };
        discover(&app, &home, &exe, &running, scan, retry, covers_only)
    })
    .await;
    let mut status = job.status.lock().unwrap();
    status.active = false;
    if job.cancelled() || update_barrier::restart_pending() {
        status.state = "paused";
        return Ok(());
    }
    match run {
        Ok(Ok(())) => {
            if matches!(status.state, "stopping" | "cancelled") || job.cancelled() {
                status.state = "paused";
            } else if status.failure.is_some() {
                status.state = "blocked";
            } else {
                status.state = "finished";
            }
        }
        Ok(Err(error)) => {
            status.state = "blocked";
            status.failure = Some("desktop_error".into());
            return Err(error.to_string());
        }
        Err(_) => {
            status.state = "blocked";
            status.failure = Some("connector_failed".into());
            return Err("The F95 discovery task stopped unexpectedly.".into());
        }
    }
    Ok(())
}

fn discover(
    app: &tauri::AppHandle,
    home: &Path,
    exe: &Path,
    job: &Job,
    scan: bool,
    retry: bool,
    covers_only: bool,
) -> anyhow::Result<()> {
    if job.setup_revision.is_some() || job.status.lock().unwrap().watched {
        return run_worker(app, home, exe, job, &[], &[], false);
    }
    if covers_only {
        let covers = desktop_f95_cover_queue(home, &job.generation)?;
        job.status.lock().unwrap().total = covers.len();
        return if covers.is_empty() || job.cancelled() {
            Ok(())
        } else {
            run_worker(app, home, exe, job, &[], &covers, false)
        };
    }
    if scan {
        let result = desktop_action(home, Request::Scan, &job.generation, false, None)?;
        job.status.lock().unwrap().scan_warnings =
            result["warnings"].as_array().map_or(0, Vec::len);
        if result["cancelled"] == true || job.cancelled() {
            job.set_state("cancelled");
            return Ok(());
        }
    }
    let rows = desktop_f95_queue(home, &job.generation, retry)?;
    job.status.lock().unwrap().total = rows.len();
    if rows.is_empty() || job.cancelled() {
        return Ok(());
    }
    run_worker(app, home, exe, job, &rows, &[], retry)
}

fn allow_member(
    app: &tauri::AppHandle,
    home: &Path,
    job: &Job,
    connection: &mut F95Connection,
    member: &str,
) -> Result<(), &'static str> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    if member.is_empty()
        || member.len() > 16
        || member.starts_with('0')
        || !member.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("member_unavailable");
    }
    if job.cancelled() {
        return Err("cancelled");
    }
    if let Some(expected) = connection.member_id.as_deref() {
        if expected != member {
            return Err("member_mismatch");
        }
    } else {
        if job.setup_revision != Some(connection.revision) {
            return Err("link_required");
        }
        job.set_state("confirming_member");
        let approved = app.dialog().message(format!(
            "Use F95 member #{member} for {} on OmniList?\n\nOmniList remembers this member across installations. Desktop will search F95 for games it cannot identify. Your F95 sign-in stays in the browser where you signed in.",
            connection.account_name
        )).title("Confirm your F95 account")
          .buttons(MessageDialogButtons::OkCancelCustom("Confirm member".into(), "Cancel".into()))
          .blocking_show();
        if !approved || job.cancelled() {
            return Err("link_cancelled");
        }
    }
    let _link = job.setup_revision.is_some()
        .then(|| update_barrier::critical("saving your F95 account connection"))
        .transpose().map_err(|_| "cancelled")?;
    update_barrier::checkpoint().map_err(|_| "cancelled")?;
    *connection = desktop_f95_verify(
        home,
        &job.generation,
        connection,
        member,
        job.setup_revision.is_some(),
    )
    .map_err(|_| "connection_changed")?;
    Ok(())
}

fn check_session(
    app: &tauri::AppHandle,
    home: &Path,
    catalogue: &Path,
    job: &Job,
    connection: &mut F95Connection,
) -> Result<Source, &'static str> {
    if job.cancelled() {
        return Err("cancelled");
    }
    job.set_state("checking_session");
    if connection.member_id.is_none() && !job.interactive {
        return Err("link_required");
    }
    // Watching is a separate, explicit action. Never send private watch lists through the Website.
    let watched = job.status.lock().unwrap().watched;
    if !watched && !job.prefer_app.load(Ordering::Acquire) {
        if let Some(browser) = browser::connect(app, home, job, connection)? {
            job.status.lock().unwrap().via_browser = Some(true);
            return Ok(browser);
        }
    }
    if job.cancelled() {
        return Err("cancelled");
    }
    job.set_state("checking_session");
    let provider = Provider::open(app, &job.generation, catalogue, job.interactive)?;
    let member = provider.member(
        connection.member_id.as_deref(),
        job.interactive,
        || job.cancelled(),
        || job.set_state("waiting_for_signin"),
    )?;
    allow_member(app, home, job, connection, &member)?;
    job.status.lock().unwrap().via_browser = Some(false);
    Ok(Source::App(provider))
}

fn blocked(job: &Job, problem: &str) {
    let mut status = job.status.lock().unwrap();
    if problem == "rate_limited" {
        status.retry_at = status.retry_at.max(now() + 300);
    }
    if problem == "cancelled" || job.cancelled() {
        status.state = "cancelled";
    } else {
        status.failure = Some(problem.into());
    }
}

fn run_worker(
    app: &tauri::AppHandle,
    home: &Path,
    exe: &Path,
    job: &Job,
    rows: &[Installation],
    covers: &[CoverWork],
    retry: bool,
) -> anyhow::Result<()> {
    use anyhow::{ensure, Context};
    job.set_state("preparing");
    let mut connection = desktop_f95_connection(home, &job.generation)?;
    if job
        .setup_revision
        .is_some_and(|revision| revision != connection.revision)
    {
        job.status.lock().unwrap().failure = Some("connection_changed".into());
        return Ok(());
    }
    if job.cancelled() {
        return Ok(());
    }
    let catalogue = desktop_f95_catalogue(home, &job.generation)?;
    if job.interactive {
        if let Err(problem) = check_session(app, home, &catalogue, job, &mut connection) {
            blocked(job, problem);
        }
        return Ok(());
    }
    let mut provider = None;
    let mut checked = Instant::now();
    let mut command = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let launch = update_barrier::critical("starting the F95 search helper")?;
    if job.cancelled() {
        return Ok(());
    }
    let mut worker = Worker(
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("Could not start the bundled F95 connector.")?,
    );
    #[cfg(all(windows, feature = "app-updater"))]
    {
        use std::os::windows::io::AsHandle;
        *job.worker.lock().unwrap() = Some(worker.0.as_handle().try_clone_to_owned()?);
    }
    drop(launch);
    if job.cancelled() {
        return Ok(());
    }
    let mut input = worker
        .0
        .stdin
        .take()
        .context("The F95 connector input is unavailable.")?;
    let watched = job.status.lock().unwrap().watched;
    let mut watched_games = Vec::new();
    serde_json::to_writer(
        &mut input,
        &json!({"transport":"desktop", "rows":rows, "covers":covers, "catalogue":catalogue, "retry":retry,
            "watched":watched, "automatic":job.automatic}),
    )?;
    input.write_all(b"\n")?;
    let mut slot = job.input.lock().unwrap();
    if !job.cancelled() {
        *slot = Some(input);
    } else {
        drop(input);
    }
    drop(slot);
    // stop() does not wait for a busy pipe. Check *after* releasing the
    // slot, so a cancellation racing with publication cannot miss this end.
    if job.cancelled() {
        job.input.lock().unwrap().take();
        return Ok(());
    }

    let mut outstanding: HashMap<_, _> = rows
        .iter()
        .map(|row| (row.installation.as_str(), row.evidence.as_str()))
        .collect();
    let mut revisable = HashMap::new();
    let mut cover_queue: HashSet<_> = covers.iter().map(|work| work.thread.as_str()).collect();
    let mut output = BufReader::new(
        worker
            .0
            .stdout
            .take()
            .context("The F95 connector output is unavailable.")?,
    );
    let mut line = Vec::new();
    let outcome = (|| -> anyhow::Result<()> {
        loop {
            line.clear();
            let count = output
                .by_ref()
                .take(256 * 1024)
                .read_until(b'\n', &mut line)?;
            ensure!(
                count > 0 && line.ends_with(b"\n"),
                "The F95 connector stopped without completing this lookup."
            );
            let event: Event = serde_json::from_slice(&line)
                .context("The F95 connector returned an invalid response.")?;
            match event {
                Event::Provider { operation, args } => {
                    let reply = (|| -> Result<serde_json::Value, &'static str> {
                        if job.cancelled() {
                            return Err("cancelled");
                        }
                        // Warm catalog matches never need an F95 session.
                        if provider.is_none() {
                            provider =
                                Some(check_session(app, home, &catalogue, job, &mut connection)?);
                            checked = Instant::now();
                            job.set_state(if watched { "watched" } else { "searching" });
                        }
                        let member = connection.member_id.clone().ok_or("link_required")?;
                        if checked.elapsed() >= Duration::from_secs(25) {
                            allow_member(app, home, job, &mut connection, &member)?;
                            checked = Instant::now();
                        }
                        match provider.as_ref().unwrap() {
                            Source::App(view) => view.request(&member,&operation,&args,watched,|| job.cancelled()),
                            Source::Browser(pair) => browser::request(home,job,pair,&member,&operation,&args),
                        }
                    })();
                    let result = match reply {
                        Ok(value) => value,
                        Err(problem) => {
                            blocked(job, problem);
                            break;
                        }
                    };
                    let mut guard = job.input.lock().unwrap();
                    let Some(input) = guard.as_mut() else { break };
                    serde_json::to_writer(&mut *input, &json!({"result":result}))?;
                    input.write_all(b"\n")?;
                    input.flush()?;
                    drop(guard);
                    if job.cancelled() {
                        job.input.lock().unwrap().take();
                        break;
                    }
                }
                Event::Watched { games } => {
                    ensure!(
                        watched && watched_games.len() + games.len() <= 15000,
                        "Unexpected watched games"
                    );
                    watched_games.extend(games);
                    job.status.lock().unwrap().completed = watched_games.len();
                }
                Event::Catalogue { threads } => {
                    job.status.lock().unwrap().catalogue_threads = threads
                }
                Event::Progress { state } => {
                    if !job.cancelled() {
                        job.set_state(match state.as_str() {
                            "checking_session" => "checking_session",
                            "waiting_for_signin" => "waiting_for_signin",
                            "searching" => "searching",
                            "watched" => "watched",
                            "fetching_covers" => "fetching_covers",
                            _ => "preparing",
                        });
                    }
                }
                Event::Row {
                    installation,
                    decision,
                    cover,
                    revision,
                } => {
                    let evidence = if revision {
                        revisable.remove(installation.as_str())
                    } else {
                        outstanding.remove(installation.as_str())
                    }
                    .context("The F95 connector returned an unexpected installation.")?;
                    if job.cancelled() {
                        continue;
                    }
                    // commit_search reserves the writer at the point of mutation.
                    // Do not hold up restart while this result waits for its turn.
                    let committed = desktop_f95_record(
                        home, &job.generation, &installation, evidence, &decision,
                    )?;
                    if !revision {
                        // The record path revalidates the scan key and manual links
                        // on both writes. A stale row can safely be skipped twice.
                        revisable.insert(installation.clone(), evidence);
                        job.status.lock().unwrap().completed += 1;
                    }
                    if let (true, Some(thread), Some(url)) =
                        (committed, decision.accepted_thread(), cover.as_deref())
                    {
                        // Automatic searches save the URL in the catalogue. Warm
                        // those covers off the search path at the next checkpoint.
                        if !job.automatic
                            && !job.cancelled()
                            && desktop_f95_save_cover(home, &job.generation, thread, Some(url))?
                        {
                            job.status.lock().unwrap().covers_saved += 1;
                        }
                    }
                }
                Event::Cover {
                    thread,
                    url,
                    complete,
                } => {
                    ensure!(
                        cover_queue.remove(thread.as_str()),
                        "The F95 connector returned an unexpected cover."
                    );
                    if job.cancelled() {
                        continue;
                    }
                    if (complete || url.is_some())
                        && desktop_f95_save_cover(home, &job.generation, &thread, url.as_deref())?
                    {
                        job.status.lock().unwrap().covers_saved += 1;
                    }
                    job.status.lock().unwrap().completed += 1;
                }
                Event::Finished { more } => {
                    let continuation = more && job.automatic && outstanding.len() < rows.len();
                    ensure!(
                        ((outstanding.is_empty() || continuation) && cover_queue.is_empty())
                            || job.cancelled(),
                        "The F95 connector left unfinished installations."
                    );
                    job.status.lock().unwrap().more = continuation;
                    if watched && !job.cancelled() {
                        let _import = update_barrier::critical("importing watched games")?;
                        let report = desktop_f95_watched(
                            home,
                            &job.generation,
                            std::mem::take(&mut watched_games),
                        )?;
                        job.status.lock().unwrap().watched_added =
                            report["added"].as_u64().unwrap_or_default() as usize;
                    }
                    break;
                }
                Event::Stopped {
                    failure,
                    retry_after,
                } => {
                    let mut status = job.status.lock().unwrap();
                    if failure == "cancelled" || job.cancelled() {
                        status.state = "cancelled";
                    } else {
                        if failure == "rate_limited" {
                            status.retry_at =
                                now() + retry_after.unwrap_or(300.0).clamp(1.0, 86_400.0).ceil() as u64;
                        }
                        status.failure = Some(failure);
                    }
                    break;
                }
            }
        }
        Ok(())
    })();
    drop(job.input.lock().unwrap().take());
    if outcome.is_ok() {
        worker
            .0
            .wait()
            .context("Could not close the F95 connector.")?;
    }
    outcome
}
