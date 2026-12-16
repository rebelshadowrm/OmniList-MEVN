use omnilist_desktop::{
    desktop_action, desktop_f95_cover_queue, desktop_f95_queue, desktop_f95_record,
    desktop_f95_save_cover,
    f95_discovery::{CoverWork, Decision, Installation},
    Request,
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
    time::{SystemTime, UNIX_EPOCH},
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
}

pub(crate) struct Job {
    generation: String,
    cancelled: AtomicBool,
    input: Mutex<Option<ChildStdin>>,
    status: Mutex<Status>,
}

impl Job {
    fn set_state(&self, state: &'static str) {
        self.status.lock().unwrap().state = state;
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Some(input) = self.input.lock().unwrap().take() {
            drop(input);
        }
        self.set_state("stopping");
    }

    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub(crate) struct Jobs(Mutex<Option<Arc<Job>>>);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Browser {
    Vivaldi,
    Edge,
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum Event {
    Progress {
        state: String,
    },
    Row {
        installation: String,
        decision: Decision,
        cover: Option<String>,
    },
    Cover {
        thread: String,
        url: Option<String>,
        complete: bool,
    },
    Finished,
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
    browser: Browser,
    scan: bool,
    retry: bool,
    covers_only: Option<bool>,
) -> Result<(), String> {
    let exe = helper(&app).ok_or("F95 discovery is unavailable in this build.")?;
    let _activity = storage
        .operations
        .try_read()
        .map_err(|_| "OmniList Desktop is installing an app update")?;
    let covers_only = covers_only.unwrap_or_default();
    let job = Arc::new(Job {
        generation,
        cancelled: AtomicBool::new(false),
        input: Mutex::new(None),
        status: Mutex::new(Status {
            active: true,
            state: if scan && !covers_only {
                "scanning"
            } else {
                "preparing"
            },
            covers_only,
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
        discover(&home, &exe, &running, browser, scan, retry, covers_only)
    })
    .await;
    let mut status = job.status.lock().unwrap();
    status.active = false;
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
    home: &Path,
    exe: &Path,
    job: &Job,
    browser: Browser,
    scan: bool,
    retry: bool,
    covers_only: bool,
) -> anyhow::Result<()> {
    if covers_only {
        let covers = desktop_f95_cover_queue(home, &job.generation)?;
        job.status.lock().unwrap().total = covers.len();
        return if covers.is_empty() || job.cancelled() {
            Ok(())
        } else {
            run_worker(home, exe, job, browser, &[], &covers)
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
    run_worker(home, exe, job, browser, &rows, &[])
}

fn run_worker(
    home: &Path,
    exe: &Path,
    job: &Job,
    browser: Browser,
    rows: &[Installation],
    covers: &[CoverWork],
) -> anyhow::Result<()> {
    use anyhow::{ensure, Context};
    job.set_state("preparing");
    let mut command = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut worker = Worker(
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("Could not start the bundled F95 connector.")?,
    );
    let mut input = worker
        .0
        .stdin
        .take()
        .context("The F95 connector input is unavailable.")?;
    serde_json::to_writer(
        &mut input,
        &json!({"browser":browser, "rows":rows, "covers":covers}),
    )?;
    input.write_all(b"\n")?;
    let mut slot = job.input.lock().unwrap();
    if !job.cancelled() {
        *slot = Some(input);
    } else {
        drop(input);
    }
    drop(slot);

    let mut outstanding: HashMap<_, _> = rows
        .iter()
        .map(|row| (row.installation.as_str(), row.evidence.as_str()))
        .collect();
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
                Event::Progress { state } => {
                    if !job.cancelled() {
                        job.set_state(match state.as_str() {
                            "opening_browser" => "opening_browser",
                            "waiting_for_signin" => "waiting_for_signin",
                            "searching" => "searching",
                            "fetching_covers" => "fetching_covers",
                            _ => "preparing",
                        });
                    }
                }
                Event::Row {
                    installation,
                    decision,
                    cover,
                } => {
                    let evidence = outstanding
                        .remove(installation.as_str())
                        .context("The F95 connector returned an unexpected installation.")?;
                    if job.cancelled() {
                        continue;
                    }
                    let committed = desktop_f95_record(
                        home,
                        &job.generation,
                        &installation,
                        evidence,
                        &decision,
                    )?;
                    job.status.lock().unwrap().completed += 1;
                    if let (true, Some(thread), Some(url)) =
                        (committed, decision.accepted_thread(), cover.as_deref())
                    {
                        if !job.cancelled()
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
                Event::Finished => {
                    ensure!(
                        (outstanding.is_empty() && cover_queue.is_empty()) || job.cancelled(),
                        "The F95 connector left unfinished installations."
                    );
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
                                now() + retry_after.unwrap_or(300.0).clamp(1.0, 86_400.0) as u64;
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
