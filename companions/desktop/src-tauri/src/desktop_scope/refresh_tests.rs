use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread,
};

const FIRST: &str = "111111111111111111111111";
const SECOND: &str = "222222222222222222222222";
const DAY: i64 = 86_400;
const NOW: i64 = 1_850_000_000;

struct Fixture {
    requests: usize,
    batches: Vec<(String, Value)>,
    revision: u64,
    follow: bool,
    played: &'static str,
    status: u16,
}

fn serve(stream: TcpStream, state: &Mutex<Fixture>) -> Result<bool> {
    let mut stream = BufReader::new(stream);
    let mut line = String::new();
    if stream.read_line(&mut line)? == 0 {
        return Ok(false);
    }
    let path = line
        .split_whitespace()
        .nth(1)
        .context("no path")?
        .to_owned();
    let mut key = String::new();
    let mut size = 0;
    loop {
        line.clear();
        if stream.read_line(&mut line)? == 0 || line.trim().is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').context("no header")?;
        if name.eq_ignore_ascii_case("Content-Length") {
            size = value.trim().parse()?;
        }
        if name.eq_ignore_ascii_case("Idempotency-Key") {
            key = value.trim().to_owned();
        }
    }
    let mut raw = vec![0; size];
    stream.read_exact(&mut raw)?;
    let mut api = state.lock().unwrap();
    api.requests += 1;
    let mut status = 200;
    let body = if path.ends_with("/capabilities") {
        json!({"available":true,"savedWork":{"revision":1,"gameEnrollment":true,"gameRefresh":{"revision":1}}})
    } else if path.contains("/sync?") {
        let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}"))?;
        let after = url
            .query_pairs()
            .find(|(k, _)| k == "after")
            .unwrap()
            .1
            .parse::<u64>()?;
        let mut changes = vec![];
        let revision = api.revision;
        for (entity, resource, number) in [
            (FIRST, "aaaaaaaaaaaaaaaaaaaaaaaa", revision),
            (SECOND, "bbbbbbbbbbbbbbbbbbbbbbbb", 1),
        ] {
            if number <= after {
                continue;
            }
            let tracking = json!({"status":"playing","lastPlayedVersion":{"value":api.played},"installedVersion":null,
                "rating":6,"progress":10,"following":api.follow && entity==FIRST});
            let value = if path.contains("savedWorkRevision=1") {
                json!({"tracking":tracking,"mediaId":entity,"trackingId":resource,"trackingRevision":number})
            } else {
                let mut value = tracking;
                value["media"] = json!({"id":entity,"kind":"GAME","title":"Synthetic fixture"});
                value
            };
            changes.push(json!({"type":"tracking","id":resource,"revision":number,"value":value}));
        }
        changes.reverse();
        json!({"cursor":revision,"changes":changes,"hasMore":false})
    } else {
        ensure!(
            path.ends_with("/game-refresh-batches") && !key.is_empty(),
            "Unknown test request"
        );
        let value: Value = serde_json::from_slice(&raw)?;
        let ids = value["gameIds"].as_array().context("missing ids")?;
        api.batches.push((key, json!(ids)));
        status = api.status;
        let rows = ids
            .iter()
            .map(|id| json!({"gameId":id,"state":"missing-source","sources":[]}))
            .collect::<Vec<_>>();
        json!({"batchId":"cccccccccccccccccccccccc","state":"complete","rows":rows})
    };
    let raw = body.to_string();
    let retry = if status == 429 {
        "Retry-After: 90\r\n"
    } else {
        ""
    };
    write!(stream.get_mut(),"HTTP/1.1 {status} Fixture\r\n{retry}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{raw}",raw.len())?;
    Ok(true)
}

struct Local {
    origin: reqwest::Url,
    state: Arc<Mutex<Fixture>>,
    handler: Option<thread::JoinHandle<()>>,
}
impl Local {
    fn listen() -> Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let origin = reqwest::Url::parse(&format!("http://{}/", listener.local_addr()?))?;
        let state = Arc::new(Mutex::new(Fixture {
            requests: 0,
            batches: vec![],
            revision: 2,
            follow: true,
            played: "0.9",
            status: 200,
        }));
        let shared = state.clone();
        let handler = thread::spawn(move || {
            for stream in listener.incoming() {
                if !serve(stream.unwrap(), &shared).unwrap() {
                    break;
                }
            }
        });
        Ok(Self {
            origin,
            state,
            handler: Some(handler),
        })
    }
    fn account(&self) -> catalog::Account {
        catalog::Account {
            origin: self.origin.clone(),
            id: "dddddddddddddddddddddddd".into(),
            name: "Test".into(),
            access: id(),
            refresh: id(),
            generation: id(),
            device: None,
        }
    }
    fn count(&self) -> usize {
        self.state.lock().unwrap().batches.len()
    }
    fn calls(&self) -> usize {
        self.state.lock().unwrap().requests
    }
}
impl Drop for Local {
    fn drop(&mut self) {
        let _ = TcpStream::connect(("127.0.0.1", self.origin.port().unwrap()));
        let _ = self.handler.take().unwrap().join();
    }
}

fn seed(
    db: &mut Library,
    client: &reqwest::blocking::Client,
    account: &mut catalog::Account,
) -> Result<()> {
    db.fetch_companion(client, account, false)?;
    db.fetch_revised_game_tracking(client, account)?;
    db.link_desktop_account(account)
}

#[test]
fn daily_followed_checks_acknowledgement_unstar_catch_up_and_manual_override() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut db = Library::open_with_external(temp.path(), None)?;
    let api = Local::listen()?;
    let mut account = api.account();
    let client = catalog::client()?;
    seed(&mut db, &client, &mut account)?;
    let before = api.calls();
    db.run_refresh("scheduled", &client, &mut account, NOW)?;
    assert_eq!(api.calls(), before);
    db.desktop_game_refresh("enable")?;
    db.run_refresh("scheduled", &client, &mut account, NOW)?;
    assert_eq!(api.count(), 1);
    assert_eq!(api.state.lock().unwrap().batches[0].1, json!([FIRST]));
    let media = db
        .strings(
            "SELECT media FROM desktop_account_media WHERE entity=?",
            [FIRST],
        )?
        .pop()
        .unwrap();
    db.db.execute(
        "INSERT INTO published_release VALUES(?,'F95','99101','0.10',0)",
        [&media],
    )?;
    let before = api.calls();
    db.run_refresh("scheduled", &client, &mut account, NOW + 1)?;
    drop(db);
    let mut db = Library::open_with_external(temp.path(), None)?;
    db.run_refresh("scheduled", &client, &mut account, NOW + DAY)?;
    assert_eq!(
        api.calls(),
        before,
        "no traffic while the update is outstanding"
    );
    db.release_reminder(&media, "0.10", "skip")?;
    db.run_refresh("scheduled", &client, &mut account, NOW + 2 * DAY)?;
    assert_eq!(api.count(), 2);
    db.db.execute(
        "UPDATE published_release SET version='0.11' WHERE media=?",
        [&media],
    )?;
    db.run_refresh("scheduled", &client, &mut account, NOW + 3 * DAY)?;
    assert_eq!(api.count(), 2);
    {
        let mut state = api.state.lock().unwrap();
        state.played = "0.11";
        state.revision += 1;
    }
    seed(&mut db, &client, &mut account)?;
    db.run_refresh("scheduled", &client, &mut account, NOW + 4 * DAY)?;
    assert_eq!(api.count(), 3);
    {
        let mut state = api.state.lock().unwrap();
        state.follow = false;
        state.revision += 1;
    }
    db.run_refresh("scheduled", &client, &mut account, NOW + 5 * DAY)?;
    assert_eq!(
        api.count(),
        3,
        "a fresh owner read stops an unfollowed title"
    );
    db.run_refresh("start", &client, &mut account, NOW + 5 * DAY + 1)?;
    assert_eq!(api.count(), 4);
    assert_eq!(
        api.state.lock().unwrap().batches[3].1,
        json!([FIRST, SECOND])
    );
    Ok(())
}

#[test]
fn pending_release_check_respects_backoff_restart_retry_budget_and_unfollow() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut db = Library::open_with_external(temp.path(), None)?;
    let api = Local::listen()?;
    let mut account = api.account();
    let client = catalog::client()?;
    seed(&mut db, &client, &mut account)?;
    db.desktop_game_refresh("enable")?;
    api.state.lock().unwrap().status = 429;
    assert!(db
        .run_refresh("scheduled", &client, &mut account, NOW)
        .is_err());
    assert_eq!(api.count(), 1);
    let before = api.calls();
    drop(db);
    let mut db = Library::open_with_external(temp.path(), None)?;
    let waiting = db.run_refresh("advance", &client, &mut account, NOW + 89)?;
    assert_eq!(waiting["nextAttempt"], NOW + 90);
    assert_eq!(api.calls(), before);
    api.state.lock().unwrap().status = 503;
    assert!(db
        .run_refresh("advance", &client, &mut account, NOW + 90)
        .is_err());
    let waiting = db.run_refresh("advance", &client, &mut account, NOW + 91)?;
    assert!(waiting["nextAttempt"].as_i64().unwrap() >= NOW + 120);
    assert_eq!(api.count(), 2);
    assert!(db
        .run_refresh("advance", &client, &mut account, NOW + 130)
        .is_err());
    assert_eq!(
        db.run_refresh("advance", &client, &mut account, NOW + 400)?["paused"],
        true
    );
    assert_eq!(api.count(), 3);
    api.state.lock().unwrap().status = 200;
    let success = db.run_refresh("resume", &client, &mut account, NOW + 401)?;
    assert_eq!(success["pending"], false);
    {
        let state = api.state.lock().unwrap();
        assert_eq!(state.batches.len(), 4);
        assert!(state.batches.iter().all(|b| b == &state.batches[0]));
    }
    api.state.lock().unwrap().status = 429;
    assert!(db
        .run_refresh("scheduled", &client, &mut account, NOW + DAY)
        .is_err());
    {
        let mut state = api.state.lock().unwrap();
        state.follow = false;
        state.revision += 1;
    }
    assert_eq!(
        db.run_refresh("advance", &client, &mut account, NOW + DAY + 91)?["pending"],
        false
    );
    assert_eq!(api.count(), 5);
    Ok(())
}
