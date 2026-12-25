//! The F95 website signs the user in inside an account-specific WebView2 profile.
//! Only a member number and public search results leave the provider view.
//! It has no Tauri capabilities and cannot issue Desktop commands.
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

type Result<T> = std::result::Result<T, &'static str>;
const ACCOUNT: &str = "https://f95zone.to/account/";
const LOGIN: &str = "https://f95zone.to/login/";
const VISITOR: &str = include_str!("../../tools/f95_web/visitor.js");
const SESSION: &str = include_str!("../../tools/f95_web/session.js");
const SEARCH: &str = include_str!("../../tools/f95_web/search.js");
const FORUM: &str = include_str!("../../tools/f95_web/forum.js");
const THREAD: &str = include_str!("../../tools/f95_web/thread.js");

fn provider_url(url: &tauri::Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("f95zone.to")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn directory(catalogue: &Path) -> Result<PathBuf> {
    // The profile key is scoped to the Website origin and signed-in owner.
    let key = catalogue
        .parent()
        .and_then(Path::file_name)
        .and_then(|s| s.to_str())
        .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("connection_changed")?;
    let root = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("view_unavailable")?;
    Ok(root
        .join("OmniListDesktopF95")
        .join("accounts")
        .join(key)
        .join("in-app"))
}

#[derive(Default)]
pub(crate) struct Sessions(Mutex<Option<SavedView>>);
#[derive(Clone)]
struct SavedView {
    generation: String,
    window: WebviewWindow,
    loaded: Arc<AtomicBool>,
}

impl Sessions {
    pub(crate) fn close(&self) {
        let old = self.0.lock().unwrap().take();
        if let Some(old) = old {
            let _ = old.window.destroy();
        }
    }
}

pub(super) struct Provider {
    view: SavedView,
}
impl Drop for Provider {
    fn drop(&mut self) {
        // Park the same webview between batches. Session cookies can remain valid
        // until Desktop closes without leaving the forum running in the background.
        let _ = self.view.window.hide();
        let _ = self
            .view
            .window
            .navigate(tauri::Url::parse("about:blank").unwrap());
    }
}

impl Provider {
    pub(super) fn open(
        app: &AppHandle,
        generation: &str,
        catalogue: &Path,
        interactive: bool,
    ) -> Result<Self> {
        let directory = directory(catalogue)?;
        let pool = app.state::<Sessions>();
        let existing = pool.0.lock().unwrap().clone();
        if let Some(view) = existing {
            if view.generation == generation
                && app.get_webview_window(view.window.label()).is_some()
            {
                let current = Self { view };
                current.go(ACCOUNT)?;
                return Ok(current);
            }
            pool.close();
        }
        // A clean OS install has no provider session to test yet.
        if !interactive && !directory.is_dir() {
            return Err("login_required");
        }
        let loaded = Arc::new(AtomicBool::new(false));
        let ready = loaded.clone();
        let id = format!("f95-{}", uuid::Uuid::new_v4());
        let window =
            WebviewWindowBuilder::new(app, id, WebviewUrl::External(ACCOUNT.parse().unwrap()))
                .title("Sign in to F95 · OmniList Desktop")
                .data_directory(directory)
                .visible(false)
                .focused(false)
                .inner_size(855., 735.)
                .min_inner_size(480., 380.)
                .center()
                .disable_drag_drop_handler()
                .devtools(false)
                .on_navigation(|url| provider_url(url) || url.as_str() == "about:blank")
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .on_page_load(move |_, event| {
                    ready.store(
                        event.event() == PageLoadEvent::Finished && provider_url(event.url()),
                        Ordering::Release,
                    );
                })
                .build()
                .map_err(|_| "view_unavailable")?;
        let view = SavedView {
            generation: generation.to_owned(),
            window,
            loaded,
        };
        *pool.0.lock().unwrap() = Some(view.clone());
        Ok(Self { view })
    }

    fn go(&self, url: &str) -> Result<()> {
        self.view.loaded.store(false, Ordering::Release);
        self.view
            .window
            .navigate(url.parse().unwrap())
            .map_err(|_| "site_navigation_failed")
    }

    fn window_open(&self) -> bool {
        let w = &self.view.window;
        w.app_handle().get_webview_window(w.label()).is_some()
    }

    fn eval(&self, source: String) -> Result<Value> {
        if !self.window_open() {
            return Err("signin_window_closed");
        }
        let (tx, rx) = mpsc::sync_channel(1);
        self.view
            .window
            .eval_with_callback(source, move |reply| {
                let _ = tx.try_send(reply);
            })
            .map_err(|_| "site_navigation_failed")?;
        let raw = rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "request_interrupted")?;
        if raw.len() > 3_500_000 {
            return Err("parser_failure");
        }
        serde_json::from_str(&raw).map_err(|_| "parser_failure")
    }

    fn state(&self) -> Result<Value> {
        if !self.window_open() {
            return Err("signin_window_closed");
        }
        if !self.view.loaded.load(Ordering::Acquire) {
            return Ok(json!({"state":"loading"}));
        }
        self.eval(format!(
            r#"location.origin === 'https://f95zone.to' ? ({SESSION})(({VISITOR})) : null"#
        ))
    }

    pub(super) fn member(
        &self,
        expected: Option<&str>,
        interactive: bool,
        cancelled: impl Fn() -> bool,
        waiting: impl Fn(),
    ) -> Result<String> {
        let mut deadline = Instant::now() + Duration::from_secs(32);
        let mut shown = false;
        let mut unknown = None;
        let mut account_retry = false;
        let mut previous_problem = None;
        loop {
            if cancelled() {
                return Err("cancelled");
            }
            let now = Instant::now();
            if now > deadline {
                return Err(if shown {
                    "signin_pending"
                } else {
                    "site_navigation_failed"
                });
            }
            let state = self.state()?;
            let kind = state["state"].as_str().unwrap_or("loading");
            let problem = match kind {
                "ready" => {
                    let member = state["member"].as_str().ok_or("member_unavailable")?;
                    if expected.is_none_or(|id| id == member) {
                        if shown {
                            let _ = self.view.window.hide();
                        }
                        return Ok(member.to_owned());
                    }
                    "member_mismatch"
                }
                "rate_limited" => return Err("rate_limited"),
                "login_required" => "login_required",
                "site_challenge" => "site_challenge",
                "member_unavailable" | "site_navigation_failed" => {
                    // Let a freshly navigated account page finish rendering.
                    if now.duration_since(*unknown.get_or_insert(now)) < Duration::from_secs(2) {
                        thread::sleep(Duration::from_millis(200));
                        continue;
                    }
                    if kind == "member_unavailable" && !account_retry {
                        account_retry = true;
                        self.go(ACCOUNT)?;
                        unknown = None;
                        continue;
                    }
                    return Err(if kind == "member_unavailable" {
                        "member_unavailable"
                    } else {
                        "site_navigation_failed"
                    });
                }
                _ => {
                    thread::sleep(Duration::from_millis(150));
                    continue;
                }
            };
            unknown = None;
            if !interactive {
                return Err(problem);
            }
            if previous_problem != Some(problem) {
                // A visitor can select the wrong member after the window opens.
                // Keep the expected account visible without modifying the F95 page.
                let title = if let Some(id) = expected {
                    if problem == "member_mismatch" {
                        format!("Different F95 account · Sign out and use member #{id} · OmniList")
                    } else {
                        format!("Sign in as F95 member #{id} · OmniList")
                    }
                } else {
                    "Sign in to F95 · OmniList Desktop".to_owned()
                };
                let _ = self.view.window.set_title(&title);
                previous_problem = Some(problem);
            }
            if !shown {
                // A sign-in page is shown only after checking the saved session.
                if problem == "login_required" {
                    self.go(LOGIN)?;
                }
                waiting();
                self.view.window.show().map_err(|_| "view_unavailable")?;
                let _ = self.view.window.set_focus();
                shown = true;
                deadline = Instant::now() + Duration::from_secs(900);
            }
            thread::sleep(Duration::from_millis(550));
        }
    }

    pub(super) fn request(
        &self,
        member: &str,
        operation: &str,
        args: &Value,
        watched: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<Value> {
        // Only the built-in, read-only operations may run. No URL or script is
        // accepted from the matcher. The provider always supplies its own session.
        let script = match operation {
            "search" => SEARCH,
            "thread"
                if args["id"]
                    .as_str()
                    .is_some_and(omnilist_desktop::f95_discovery::public_thread) =>
            {
                THREAD
            }
            "forum" if args["mode"] == if watched { "watched" } else { "forum" } => FORUM,
            _ => return Err("connector_failed"),
        };
        if args.to_string().len() > 4096 || !args.is_object() {
            return Err("connector_failed");
        }
        if cancelled() {
            return Err("cancelled");
        }
        let slot = format!("ol_{}", uuid::Uuid::new_v4().simple());
        let member = json!(member);
        let started = self.eval(format!(
            r#"(() => {{
            if (location.origin !== 'https://f95zone.to') return 'blocked'
            const account = ({SESSION})(({VISITOR}))
            if (account.state !== 'ready') return account.state
            if (account.member !== {member}) return 'member_mismatch'
            window['{slot}'] = null
            Promise.resolve(({script})({args})).then(
                data => {{ window['{slot}'] = {{data}} }},
                () => {{ window['{slot}'] = {{failed:true}} }})
            return 'started'
        }})()"#
        ))?;
        match started.as_str() {
            Some("started") => {}
            Some("member_mismatch") => return Err("member_mismatch"),
            Some("login_required") => return Err("login_required"),
            Some("site_challenge") => return Err("site_challenge"),
            Some("rate_limited") => return Err("rate_limited"),
            _ => return Err("site_navigation_failed"),
        }
        let deadline = Instant::now() + Duration::from_secs(25);
        let read = format!(
            r#"(() => {{
            if (location.origin !== 'https://f95zone.to' || !Object.hasOwn(window,'{slot}')) return {{failed:true}}
            const done = window['{slot}']
            if (done) delete window['{slot}']
            return done
        }})()"#
        );
        loop {
            if cancelled() {
                return Err("cancelled");
            }
            if Instant::now() > deadline {
                return Err("request_interrupted");
            }
            thread::sleep(Duration::from_millis(140));
            let mut response = self.eval(read.clone())?;
            if response.is_null() {
                continue;
            }
            if !response["data"].is_object() {
                return Err("request_interrupted");
            }
            return Ok(response["data"].take());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn f95_only() {
        for good in [LOGIN, ACCOUNT, "https://f95zone.to/login/two-step"] {
            assert!(provider_url(&good.parse().unwrap()));
        }
        for bad in [
            "https://notf95zone.to/",
            "https://f95zone.to.bad.test/",
            "http://f95zone.to/",
            "https://example@f95zone.to/",
            "https://f95zone.to:8443/",
            "tauri://localhost/",
        ] {
            assert!(!provider_url(&bad.parse().unwrap()));
        }
        assert!(directory(Path::new("guest/f95-catalogue.sqlite3")).is_err());
    }
}
