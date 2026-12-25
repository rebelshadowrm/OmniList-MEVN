//! F95 searches via the approved OmniList Browser on this account.
//! Desktop knows only the pairing reference, member number, and game data.
use super::{allow_member, now, F95Connection, Job, Provider};
use omnilist_desktop::desktop_f95_browser;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::atomic::Ordering,
    thread,
    time::{Duration, Instant},
};

pub(super) enum Source {
    App(Provider),
    Browser(String),
}

type Result<T> = std::result::Result<T, &'static str>;

fn reference(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| {
            s.len() == 32
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or("connection_changed")
}

fn post(home: &Path, job: &Job, action: &str, value: Value) -> Result<Value> {
    desktop_f95_browser(home, &job.generation, action, &value).map_err(|_| "request_interrupted")
}

fn cancel(home: &Path, job: &Job, id: &str) {
    let _ = post(home, job, "cancel", json!({"id":id}));
}

fn failure(job: &Job, reply: &Value) -> &'static str {
    match reply["state"].as_str() {
        Some("rate_limited") => {
            let wait = reply["retryAfter"]
                .as_u64()
                .unwrap_or(300)
                .clamp(300, 86_400);
            job.status.lock().unwrap().retry_at = now() + wait;
            "rate_limited"
        }
        Some("member_mismatch") => "member_mismatch",
        Some("connection_changed") => "connection_changed",
        Some("member_unavailable") => "member_unavailable",
        Some("site_challenge") => "site_challenge",
        Some("login_required") => "login_required",
        Some("parser_failure") => "parser_failure",
        Some("access_denied") => "access_denied",
        Some("provider_http_error") => "provider_http_error",
        Some("provider_error") => "provider_error",
        Some("unavailable" | "declined") => "browser_unavailable",
        _ => "request_interrupted",
    }
}

fn command(operation: &str, args: &Value) -> Result<()> {
    if !args.is_object() || args.to_string().len() > 4096 {
        return Err("connector_failed");
    }
    match operation {
        "member" if args == &json!({}) => Ok(()),
        "thread"
            if args["id"]
                .as_str()
                .is_some_and(omnilist_desktop::f95_discovery::public_thread)
                && args["versions"].as_array().is_some_and(|v| {
                    v.len() <= 24
                        && v.iter().all(|s| {
                            s.as_str().is_some_and(|s| {
                                s.len() <= 48
                                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
                            })
                        })
                })
                && args.as_object().unwrap().len() == 2 =>
        {
            Ok(())
        }
        "forum" | "search" => {
            let term = args["term"].as_str().ok_or("connector_failed")?;
            let field = if operation == "forum" {
                args["mode"] == "forum"
            } else {
                matches!(args["field"].as_str(), Some("search" | "creator"))
            };
            if field
                && args.as_object().unwrap().len() == 3
                && args["page"].as_u64().is_some_and(|n| (1..=10).contains(&n))
                && !term.trim().is_empty()
                && term.chars().count() <= 200
                && !term.contains(['/', '\\', ':', '<', '>', '=', '@'])
                && !term.chars().any(char::is_control)
            {
                Ok(())
            } else {
                Err("connector_failed")
            }
        }
        _ => Err("connector_failed"),
    }
}

fn project(operation: &str, mut data: Value) -> Result<Value> {
    match operation {
        "member" if data == json!({}) => Ok(data),
        "search"
            if data["items"]
                .as_array()
                .is_some_and(|rows| rows.len() <= 15) =>
        {
            // Keep the bundled matcher's original parser, ranking and evidence limits.
            let payload = json!({"status":"ok","msg":{"data":data["items"].take()}});
            Ok(
                json!({"status":200,"url":"https://f95zone.to/sam/latest_alpha/latest_data.php","body":payload.to_string()}),
            )
        }
        "forum" if data["items"].is_array() && data["more"].is_boolean() => Ok(data),
        "thread" if data["id"].is_string() && data["clues"].is_object() => {
            data["status"] = json!(200);
            data["challenge"] = json!(false);
            data["login"] = json!(false);
            Ok(data)
        }
        _ => Err("parser_failure"),
    }
}

pub(super) fn request(
    home: &Path,
    job: &Job,
    pair: &str,
    member: &str,
    operation: &str,
    args: &Value,
) -> Result<Value> {
    command(operation, args)?;
    if job.cancelled() {
        return Err("cancelled");
    }
    let mut reply = post(
        home,
        job,
        "lookup",
        json!({"pair":pair,"operation":operation,"args":args}),
    )?;
    let deadline = Instant::now() + Duration::from_secs(26);
    while reply["state"] == "waiting" {
        let id = reference(&reply["id"])?;
        if job.cancelled() || job.prefer_app.load(Ordering::Acquire) || Instant::now() >= deadline {
            cancel(home, job, id);
            return Err(if job.cancelled() {
                "cancelled"
            } else {
                "request_interrupted"
            });
        }
        reply = post(home, job, "poll", json!({"id":id}))?;
    }
    if job.cancelled() {
        return Err("cancelled");
    }
    if reply["state"] != "ready" {
        return Err(failure(job, &reply));
    }
    if reply["memberId"] != member {
        return Err("member_mismatch");
    }
    project(operation, reply["data"].take())
}

fn open(_app: &tauri::AppHandle, _job: &Job, id: &str) -> bool {
    #[cfg(all(windows, feature = "updater-pilot"))]
    {
        use tauri::Manager;
        if _app.state::<crate::Storage>().updater_fixture {
            // Only the disposable pilot can redirect this handoff to an isolated browser.
            _job.status.lock().unwrap().browser_fixture = Some(id.to_owned());
            return true;
        }
    }
    crate::open_public_url(&format!(
        "{}/f95-connect#{id}",
        omnilist_desktop::RELEASE_ORIGIN
    ))
    .is_ok()
}

pub(super) fn connect(
    app: &tauri::AppHandle,
    home: &Path,
    job: &Job,
    connection: &mut F95Connection,
) -> Result<Option<Source>> {
    job.set_state("checking_browser");
    let start = |interactive, renew| {
        let mut value = json!({"revision":connection.revision,"interactive":interactive});
        if renew {
            value["renew"] = json!(true);
        }
        post(home, job, "start", value)
    };
    let Ok(mut reply) = start(job.interactive, false) else {
        return Ok(None);
    };
    if reply["state"] == "available" {
        let pair = reference(&reply["pair"])?.to_owned();
        let member = connection.member_id.clone().ok_or("connection_changed")?;
        match request(home, job, &pair, &member, "member", &json!({})) {
            Ok(_) if !job.prefer_app.load(Ordering::Acquire) => {
                allow_member(app, home, job, connection, &member)?;
                return Ok(Some(Source::Browser(pair)));
            }
            Err(
                "login_required" | "site_challenge" | "member_unavailable" | "access_denied"
                | "member_mismatch",
            ) if job.interactive => {
                reply = start(true, true)?;
            }
            Ok(_) | Err("browser_unavailable" | "request_interrupted" | "login_required") => {
                return Ok(None)
            }
            Err(reason) => return Err(reason),
        }
    }
    if reply["state"] == "connection_changed" {
        return Err("connection_changed");
    }
    if !job.interactive || reply["state"] != "open" {
        return Ok(None);
    }
    let id = reference(&reply["id"])?.to_owned();
    job.set_state("detecting_browser");
    if job.cancelled() || job.prefer_app.load(Ordering::Acquire) || !open(app, job, &id) {
        cancel(home, job, &id);
        return Ok(None);
    }
    let started = Instant::now();
    let mut claimed = false;
    let result = (|| {
        loop {
            if job.cancelled() {
                return Err("cancelled");
            }
            if job.prefer_app.load(Ordering::Acquire)
                || started.elapsed() > Duration::from_secs(if claimed { 180 } else { 7 })
            {
                return Ok(None);
            }
            let reply = post(home, job, "status", json!({"id":id}))?;
            if job.cancelled() {
                return Err("cancelled");
            }
            if job.prefer_app.load(Ordering::Acquire) {
                return Ok(None);
            }
            match reply["state"].as_str() {
                Some("opening") => continue,
                Some("confirm" | "authorizing") => {
                    claimed = true;
                    job.set_state("waiting_for_browser");
                }
                Some("ready") => {
                    let member = reply["memberId"].as_str().ok_or("member_unavailable")?;
                    let pair = reference(&reply["pair"])?.to_owned();
                    allow_member(app, home, job, connection, member)?;
                    if job.cancelled() {
                        return Err("cancelled");
                    }
                    let response = post(home, job, "activate", json!({"id":id,"pair":pair}))?;
                    if response["state"] != "active" {
                        return Err("connection_changed");
                    }
                    // Wait for the approved extension to resume before the first automatic batch.
                    let deadline = Instant::now() + Duration::from_secs(6);
                    while Instant::now() < deadline && !job.cancelled() {
                        let state = post(
                            home,
                            job,
                            "start",
                            json!({"revision":connection.revision,"interactive":false}),
                        )?;
                        if state["state"] == "available" && state["pair"] == pair {
                            return Ok(Some(Source::Browser(pair)));
                        }
                        thread::sleep(Duration::from_millis(275));
                    }
                    return Err(if job.cancelled() {
                        "cancelled"
                    } else {
                        "browser_unavailable"
                    });
                }
                Some("unavailable" | "declined") => return Ok(None),
                _ => return Err(failure(job, &reply)),
            }
        }
    })();
    if !matches!(result, Ok(Some(_))) {
        cancel(home, job, &id);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn f95_browser_only_fixed_public_queries() {
        assert!(command("member", &json!({})).is_ok());
        assert!(command(
            "search",
            &json!({"field":"creator","term":"Studio","page":2})
        )
        .is_ok());
        assert!(command("forum", &json!({"mode":"watched","term":"Game","page":1})).is_err());
        assert!(command("thread", &json!({"id":"123","versions":["1.3"]})).is_ok());
        assert!(command("fetch", &json!({"url":"https://example.test"})).is_err());
        for term in [
            "C:\\Games\\Test",
            "https://example.test/",
            "authorization=secret",
            "name@example.test",
            "test\n",
        ] {
            assert!(command("search", &json!({"field":"search","term":term,"page":1})).is_err());
        }
        assert!(reference(&json!("../wrong")).is_err());
        assert!(project("search", json!({"html":"raw"})).is_err());
        let v = project(
            "search",
            json!({"items":[{"title":"Test","thread_id":"12"}]}),
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(v["body"].as_str().unwrap()).unwrap();
        assert_eq!(parsed["msg"]["data"][0]["thread_id"], "12");
    }
}
