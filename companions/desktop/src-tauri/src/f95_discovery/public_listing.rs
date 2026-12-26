//! An optional public listing is local evidence for one manual confirmation.
//! Neither fetching nor previewing inserts a search receipt or account claim.
use super::{json, public_thread, Context, Digest, Library, Result, Row, Sha256, Value};
use crate::update_barrier;
use anyhow::{bail, ensure};
use std::{
    io::Read,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const STALE: &str = "The listing or installation changed. Preview it again.";
const EXPIRED: &str = "This F95 title check expired. Look up the title again.";
const PACKAGE: &str = "This installation changed or is unavailable. Check saved locations before looking up the title.";
const UNAVAILABLE: &str =
    "F95Checker did not return a valid public game listing. Check the number or try again later.";
const TTL: Duration = Duration::from_secs(5 * 60);
const ORIGIN: &str = "https://api.f95checker.dev";

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(super) fn review_key(
    db: &Library,
    row: &Row,
    thread: &Value,
    flags: (bool, bool, bool, bool, bool),
    fingerprint: Option<String>,
    prior: Option<String>,
) -> Result<String> {
    // No path, profile, account or package fields leave Desktop. Bind changes
    // that can happen without replacing the lookup key (including a re-scan).
    let binding: String = db.db.query_row(
        "SELECT json_array(a.entity,e.entity,o.details,r.receipt)
         FROM installation i JOIN observation o ON o.installation=i.id
         LEFT JOIN desktop_account_media a ON a.media=i.media_id
         LEFT JOIN desktop_enrollment e ON e.media=i.media_id
         LEFT JOIN f95_review_reference r ON r.installation=i.id WHERE i.id=?",
        [&row.install.installation],
        |r| r.get(0),
    )?;
    let inputs = serde_json::to_vec(&(
        "f95-review-v2",
        db.home.as_os_str().as_encoded_bytes(),
        db.scoped,
        db.scan_session.as_ref().map(|(_, generation)| generation),
        update_barrier::generation(),
        &row.install,
        &row.media,
        &row.display_version,
        &row.previous,
        binding,
        fingerprint,
        prior,
        thread,
        flags,
    ))?;
    Ok(format!("{:x}", Sha256::digest(inputs)))
}

// Reading the package must never overlap the review transaction or a provider
// wait. Use the inventory's bounded stat set, including the preferred launcher.
pub(crate) fn package(db: &Library, installation: &str) -> Result<()> {
    update_barrier::checkpoint()?;
    ensure!(
        db.db.is_autocommit(),
        "Finish the current library change before reviewing this game."
    );
    let (root, path, launcher, details) = db
        .db
        .query_row(
            "SELECT i.root,i.path,i.launcher,o.details FROM installation i
            JOIN observation o ON o.installation=i.id WHERE i.id=? AND i.available=1",
            [installation],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .context(PACKAGE)?;
    let details = serde_json::from_str::<Value>(&details)?;
    let folder = Path::new(&path);
    db.check_volume(&root, Some(folder))?;
    ensure!(
        crate::renpy::directory(folder)
            .context(PACKAGE)?
            .starts_with(Path::new(&root)),
        PACKAGE
    );
    if let Some(key) = details["directoryKey"].as_str() {
        ensure!(
            crate::installation_check::directory_key(folder).as_deref() == Some(key),
            PACKAGE
        );
    }
    if let Some(path) = &launcher {
        ensure!(Path::new(path).starts_with(folder), PACKAGE);
        if let Some(key) = details["launcherKeys"][path].as_str() {
            ensure!(
                crate::indexing::launcher_key(Path::new(path))
                    .is_some_and(|(actual, _)| actual == key),
                PACKAGE
            );
        }
    }
    let (stamp, _) =
        crate::installation_check::stamp(folder, launcher.as_deref().map(Path::new), &details)
            .context(PACKAGE)?;
    ensure!(details["installStamp"].as_str() == Some(&stamp), PACKAGE);
    update_barrier::checkpoint()
}

#[derive(Clone)]
struct Ticket {
    key: String,
    preview: Value,
    until: Instant,
}
impl Ticket {
    fn valid(&self) -> bool {
        self.until > Instant::now()
            && self.preview["expiresAt"]
                .as_u64()
                .is_some_and(|n| n > now())
    }
}

#[derive(Default)]
struct Cache {
    entries: Vec<Ticket>,
    busy: bool,
    retry: u64,
}
static CACHE: Mutex<Cache> = Mutex::new(Cache {
    entries: Vec::new(),
    busy: false,
    retry: 0,
});

fn cache() -> std::sync::MutexGuard<'static, Cache> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) struct Check {
    key: String,
    ticket: Option<Ticket>,
}

impl Check {
    // Called after reloading current choices inside the write reservation.
    // No file, session, cache lock or network access here.
    pub(super) fn verified(self, key: &str) -> Result<Option<Value>> {
        ensure!(self.key == key, STALE);
        let Some(ticket) = self.ticket else {
            return Ok(None);
        };
        ensure!(ticket.valid(), EXPIRED);
        Ok(Some(ticket.preview["thread"].clone()))
    }
}

pub(super) fn preflight(
    db: &Library,
    installation: &str,
    evidence: &str,
    id: &str,
    token: &str,
) -> Result<Option<Check>> {
    let preview = db.f95_review_thread(installation, evidence, id, "preview")?;
    let key = preview["reviewToken"].as_str().context(STALE)?.to_owned();
    let ticket = if token == key {
        if preview["byId"] != true {
            return Ok(None);
        }
        None
    } else {
        ensure!(preview["canLookup"] == true, STALE);
        let ticket = cache()
            .entries
            .iter()
            .find(|t| t.preview["reviewToken"] == token)
            .cloned()
            .context(EXPIRED)?;
        ensure!(
            ticket.key == key && ticket.preview["thread"]["id"] == id,
            STALE
        );
        ensure!(ticket.valid(), EXPIRED);
        Some(ticket)
    };
    package(db, installation)?;
    Ok(Some(Check { key, ticket }))
}

struct Fetching;
impl Drop for Fetching {
    fn drop(&mut self) {
        cache().busy = false;
    }
}

pub(super) fn lookup(
    db: &Library,
    installation: &str,
    evidence: &str,
    id: &str,
    key: &str,
) -> Result<Value> {
    lookup_with(db, installation, evidence, id, key, || {
        let client = reqwest::blocking::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(4))
            .build()
            .map_err(|_| anyhow::anyhow!("Could not start the public title check."))?;
        let deadline = Instant::now() + Duration::from_secs(8);
        fetch(id, |url, limit| get(&client, url, limit, deadline))
    })
}

fn lookup_with(
    db: &Library,
    installation: &str,
    evidence: &str,
    id: &str,
    key: &str,
    request: impl FnOnce() -> Result<Listing>,
) -> Result<Value> {
    ensure!(public_thread(id), "Preview the F95 thread number first.");
    let recheck = || -> Result<()> {
        update_barrier::checkpoint()?;
        let preview = db.f95_review_thread(installation, evidence, id, "preview")?;
        ensure!(
            preview["reviewToken"] == key && preview["canLookup"] == true,
            STALE
        );
        package(db, installation)
    };
    recheck()?;
    let _fetching = {
        let mut state = cache();
        state.entries.retain(Ticket::valid);
        if let Some(t) = state.entries.iter().find(|t| t.key == key) {
            return Ok(t.preview.clone());
        }
        let wait = state.retry.saturating_sub(now());
        ensure!(
            wait == 0,
            "F95Checker is busy. Try again in {wait} seconds."
        );
        ensure!(
            !state.busy,
            "Another F95 title check is running. Wait for it to finish."
        );
        state.busy = true;
        Fetching
    };
    // Importantly, no SQLite snapshot or cache lock survives this call.
    let listing = request()?;
    recheck()?;
    let ticket = listing.ticket(id, key, db.scoped)?;
    let mut state = cache();
    if state.entries.len() >= 32 {
        state.entries.remove(0);
    }
    state.entries.push(ticket.clone());
    Ok(ticket.preview)
}

struct Listing {
    title: String,
    creator: String,
    version: String,
    change: u64,
}
impl Listing {
    fn ticket(self, id: &str, key: &str, scoped: bool) -> Result<Ticket> {
        let thread = json!({"id":id, "title":self.title,"creator":self.creator});
        let expires = now() + TTL.as_secs();
        let token = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(
                "f95-checker-public-v1",
                key,
                &thread,
                self.change,
                &self.version,
                expires,
                uuid::Uuid::new_v4().to_string(),
            ))?)
        );
        Ok(Ticket {
            key: key.to_owned(),
            until: Instant::now() + TTL,
            preview: json!({"thread":thread,"byId":true,"listingSource":"checker-cache","fromSearch":false,
                "canLookup":false,"canEnrich":scoped,"listedVersion":self.version,"expiresAt":expires,"reviewToken":token}),
        })
    }
}

fn positive_token(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_str()
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))?
            .parse()
            .ok()
    })
}

fn visible(value: &Value, limit: usize, required: bool) -> Result<String> {
    let s = value.as_str().context(UNAVAILABLE)?.trim();
    ensure!(
        s.len() <= limit
            && (!required || !s.is_empty())
            && !s
                .chars()
                .any(|c| c.is_control()
                    || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')),
        UNAVAILABLE
    );
    Ok(s.to_owned())
}

fn fetch(id: &str, mut read: impl FnMut(&str, usize) -> Result<Value>) -> Result<Listing> {
    ensure!(public_thread(id), "Enter a valid F95 thread number.");
    let fast = read(&format!("{ORIGIN}/fast?ids={id}"), 4096)?;
    let change = positive_token(&fast[id])
        .filter(|n| *n <= now())
        .context(UNAVAILABLE)?;
    update_barrier::checkpoint()?;
    let full = read(&format!("{ORIGIN}/full/{id}?ts={change}"), 1024 * 1024)?;
    let error = &full["INDEX_ERROR"];
    ensure!(
        error.is_null() || error == false || error == 0 || error == "",
        UNAVAILABLE
    );
    for field in ["id", "thread_id", "threadId"] {
        if let Some(v) = full.get(field) {
            ensure!(
                v == id || v.as_u64().is_some_and(|n| n.to_string() == id),
                UNAVAILABLE
            );
        }
    }
    Ok(Listing {
        title: visible(&full["name"], 1600, true)?,
        creator: visible(&full["developer"], 1000, true)?,
        version: visible(&full["version"], 120, false)?,
        change,
    })
}

fn retry_seconds(value: Option<&str>, at: u64) -> u64 {
    value
        .and_then(|s| {
            s.trim().parse::<u64>().ok().or_else(|| {
                let date = chrono::DateTime::parse_from_rfc2822(s).ok()?.timestamp();
                Some(u64::try_from(date).ok()?.saturating_sub(at))
            })
        })
        .unwrap_or(60)
        .max(1)
}

fn bounded(mut reader: impl Read, limit: usize, deadline: Instant) -> Result<Value> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        update_barrier::checkpoint()?;
        ensure!(
            Instant::now() < deadline,
            "The F95 title check timed out. Try again."
        );
        let n = reader
            .read(&mut chunk)
            .map_err(|_| anyhow::anyhow!(UNAVAILABLE))?;
        ensure!(
            Instant::now() < deadline,
            "The F95 title check timed out. Try again."
        );
        if n == 0 {
            break;
        }
        ensure!(bytes.len() + n <= limit, UNAVAILABLE);
        bytes.extend_from_slice(&chunk[..n]);
    }
    serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!(UNAVAILABLE))
}

fn check_status(status: u16, retry: Option<&str>) -> Result<()> {
    if status == 429 || (status == 503 && retry.is_some()) {
        let at = now();
        let wait = retry_seconds(retry, at);
        cache().retry = at.saturating_add(wait);
        bail!("F95Checker is busy. Try again in {wait} seconds.");
    }
    ensure!(status == 200, UNAVAILABLE);
    Ok(())
}

fn get(
    client: &reqwest::blocking::Client,
    url: &str,
    limit: usize,
    deadline: Instant,
) -> Result<Value> {
    update_barrier::checkpoint()?;
    // The test transport is injected above. Even a misrouted unit test cannot
    // contact the provider.
    ensure!(!cfg!(test), "No live F95 requests in tests.");
    let budget = deadline
        .saturating_duration_since(Instant::now())
        .min(Duration::from_secs(4));
    ensure!(
        !budget.is_zero(),
        "The F95 title check timed out. Try again."
    );
    let response = client
        .get(url)
        .timeout(budget)
        .send()
        .map_err(|_| anyhow::anyhow!("Could not reach F95Checker. Try again later."))?;
    update_barrier::checkpoint()?;
    let retry = response
        .headers()
        .get("retry-after")
        .and_then(|h| h.to_str().ok());
    check_status(response.status().as_u16(), retry)?;
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size <= limit as u64),
        UNAVAILABLE
    );
    bounded(response, limit, deadline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::f95_discovery::tests::fixture;
    use rusqlite::params;
    use std::fs;

    // Real, tiny disposable launcher for package checks; all HTTP is replaced.
    fn game() -> Result<(tempfile::TempDir, Library, String, std::path::PathBuf)> {
        let (temp, db) = fixture(1)?;
        let root = temp.path().join("games");
        fs::create_dir(&root)?;
        let root = root.canonicalize()?;
        let path = root.join("one");
        fs::create_dir(&path)?;
        fs::create_dir(path.join("game"))?;
        fs::create_dir(path.join("renpy"))?;
        let launcher = path.join("GardenWalk.exe");
        fs::write(&launcher, b"fixture")?;
        let mut details: Value = serde_json::from_str(&db.db.query_row(
            "SELECT details FROM observation",
            [],
            |r| r.get::<_, String>(0),
        )?)?;
        let stamp = crate::installation_check::stamp(&path, Some(&launcher), &details)
            .unwrap()
            .0;
        details["installStamp"] = json!(stamp);
        details["directoryKey"] = json!(crate::installation_check::directory_key(&path));
        let root = root.to_str().unwrap();
        db.db.execute("INSERT INTO root VALUES(?)", [root])?;
        db.db.execute(
            "UPDATE installation SET path=?,root=?,launcher=?",
            params![path.to_str().unwrap(), root, launcher.to_str().unwrap()],
        )?;
        db.db
            .execute("UPDATE observation SET details=?", [details.to_string()])?;
        let evidence = db.f95_review_rows(None)?.remove(0).install.evidence;
        Ok((temp, db, evidence, launcher))
    }

    fn provider() -> Result<Listing> {
        let mut calls = vec![];
        let result = fetch("314", |url, limit| {
            calls.push(url.to_owned());
            let body = if calls.len() == 1 {
                json!({"314":"12"})
            } else {
                json!({"id":"314","name":"Garden Promenade","developer":"Blue Games","version":"2.1","description":"ignored"})
            };
            bounded(body.to_string().as_bytes(), limit, Instant::now() + TTL)
        })?;
        assert_eq!(
            calls,
            [
                "https://api.f95checker.dev/fast?ids=314",
                "https://api.f95checker.dev/full/314?ts=12"
            ]
        );
        Ok(result)
    }

    fn preview(db: &Library, evidence: &str) -> Result<Value> {
        db.f95_review_thread("copy-0", evidence, "314", "preview")
    }

    fn confirm(db: &Library, evidence: &str, shown: &Value) -> Result<Value> {
        db.f95_review_choice(
            "copy-0",
            evidence,
            "314",
            "confirm",
            shown["reviewToken"].as_str(),
        )
    }

    fn no_upload(db: &Library) -> Result<()> {
        assert!(!db.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_link_candidate WHERE approved=1)",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }

    static TEST_DRIVER: Mutex<()> = Mutex::new(());

    #[test]
    fn scoped_public_check_keeps_the_verified_credit_for_enrollment() -> Result<()> {
        let _guard = TEST_DRIVER.lock().unwrap_or_else(|e| e.into_inner());
        let (_temp, mut db, evidence, _) = game()?;
        db.scoped = true;
        let bare = preview(&db, &evidence)?;
        let looked = lookup_with(&db, "copy-0", &evidence, "314",
            bare["reviewToken"].as_str().unwrap(), provider)?;
        assert_eq!(looked["canEnrich"], true);
        confirm(&db, &evidence, &looked)?;
        let saved: String = db.db.query_row("SELECT thread FROM desktop_link_candidate
            WHERE installation='copy-0' AND reason='manual_review' AND approved=1", [], |r| r.get(0))?;
        assert_eq!(serde_json::from_str::<Value>(&saved)?, looked["thread"]);
        Ok(())
    }

    #[test]
    fn explicit_public_check_only_local_and_reversible() -> Result<()> {
        let _guard = TEST_DRIVER.lock().unwrap_or_else(|e| e.into_inner());
        let (temp, db, evidence, _) = game()?;
        let bare = preview(&db, &evidence)?;
        let key = bare["reviewToken"].as_str().unwrap();
        assert_eq!(bare["thread"]["title"], "Garden Walk");
        assert_eq!(bare["canLookup"], true);
        assert_eq!(bare["canEnrich"], false);
        assert_eq!(bare["byId"], false);
        assert_eq!(bare["listingSource"], "local");
        assert!(db
            .f95_review_choice(
                "copy-0",
                &evidence,
                "https://f95zone.to/threads/314/",
                "lookup",
                Some(key)
            )
            .is_err());
        assert!(db
            .f95_review_choice("copy-0", &evidence, "314", "lookup", None)
            .is_err());
        assert!(db
            .f95_review_choice("copy-0", &evidence, "315", "lookup", Some(key))
            .is_err());

        let looked = lookup_with(&db, "copy-0", &evidence, "314", key, || {
            assert!(db.db.is_autocommit());
            let beside = Library::open_with_external(temp.path(), None)?;
            crate::database::writer(&beside.db, "overlap")?.commit()?;
            assert!(lookup_with(&db, "copy-0", &evidence, "314", key, || panic!(
                "parallel fetch"
            ))
            .is_err());
            provider()
        })?;
        assert_eq!(
            lookup_with(&db, "copy-0", &evidence, "314", key, || panic!(
                "duplicate fetch"
            ))?,
            looked
        );
        assert_eq!(preview(&db, &evidence)?, bare);
        assert_eq!(
            looked["thread"],
            json!({"id":"314","title":"Garden Promenade","creator":"Blue Games"})
        );
        assert_eq!(looked["byId"], true);
        assert_eq!(looked["fromSearch"], false);
        assert_eq!(looked["canEnrich"], false);
        assert_eq!(looked["listingSource"], "checker-cache");
        assert_eq!(looked["listedVersion"], "2.1");
        assert_ne!(bare["reviewToken"], looked["reviewToken"]);
        assert_eq!(confirm(&db, &evidence, &looked)?, looked["thread"]);
        no_upload(&db)?;
        let reopened = Library::open_with_external(temp.path(), None)?;
        assert_eq!(
            reopened.f95_discovery()?["rows"][0]["thread"],
            looked["thread"]
        );
        assert!(confirm(&reopened, &evidence, &looked).is_err());
        reopened.f95_review_thread("copy-0", &evidence, "314", "undo")?;
        assert_eq!(preview(&reopened, &evidence)?["canLookup"], false);
        assert!(confirm(&reopened, &evidence, &looked).is_err());
        no_upload(&reopened)?;
        assert_eq!(reopened.db.query_row("SELECT (SELECT count(*) FROM f95_lookup)+(SELECT count(*) FROM f95_review_reference)+(SELECT count(*) FROM f95_confirmation)",[], |r|r.get::<_,i64>(0))?,0);
        Ok(())
    }

    #[test]
    fn signed_selection_binds_a_saved_listing_to_an_unchanged_installation() -> Result<()> {
        let (_temp, mut db, evidence, launcher) = game()?;
        db.scoped = true;
        db.db.execute("INSERT INTO f95_lookup VALUES('copy-0',?,?)",params![evidence,
            json!({"thread":null,"reason":"no_title_candidate","candidates":[],"queries":[],"failure":null}).to_string()])?;
        db.db.execute("INSERT INTO f95_review_reference VALUES('copy-0','work',?,'known-0',?,'r1')",
            params![evidence,json!({"id":"314","title":"Garden Promenade","creator":"Blue Games"}).to_string()])?;
        let shown = preview(&db, &evidence)?;
        assert_eq!(shown["byId"], true);
        assert_eq!(shown["canEnrich"], true);
        no_upload(&db)?;
        assert_eq!(confirm(&db, &evidence, &shown)?, shown["thread"]);
        assert_eq!(db.db.query_row("SELECT reason FROM desktop_link_candidate WHERE approved=1",
            [], |r| r.get::<_,String>(0))?, "manual_review");
        fs::write(launcher, b"changed executable")?;
        assert!(package(&db, "copy-0").is_err());
        Ok(())
    }

    #[test]
    fn a_saved_reference_does_not_change_a_search_or_claim_a_page() -> Result<()> {
        let (_temp, db, evidence, _) = game()?;
        let decision=json!({"thread":null,"reason":"no_title_candidate","candidates":[],"queries":[],"failure":null}).to_string();
        db.db.execute(
            "INSERT INTO f95_lookup VALUES('copy-0',?,?)",
            params![evidence, decision],
        )?;
        let bare = preview(&db, &evidence)?;
        db.db.execute(
            "INSERT INTO f95_review_reference VALUES('copy-0','work',?,'known-0',?,'r1')",
            params![
                evidence,
                json!({"id":"314","title":"Garden Promenade","creator":"Blue Games"}).to_string()
            ],
        )?;
        let shown = preview(&db, &evidence)?;
        assert_eq!(shown["listingSource"], "saved-id");
        assert_eq!(shown["byId"], true);
        assert_eq!(shown["canLookup"], false);
        assert_eq!(shown["fromSearch"], true);
        assert_eq!(shown["canEnrich"], false);
        assert!(lookup_with(
            &db,
            "copy-0",
            &evidence,
            "314",
            shown["reviewToken"].as_str().unwrap(),
            || panic!("saved reference requested from web")
        )
        .is_err());
        assert!(confirm(&db, &evidence, &bare).is_err());
        assert!(db
            .f95_review_thread("copy-0", &evidence, "314", "confirm")
            .is_err());
        db.db
            .execute("UPDATE f95_review_reference SET receipt='r2'", [])?;
        assert!(confirm(&db, &evidence, &shown).is_err());
        let fresh = preview(&db, &evidence)?;
        assert_eq!(confirm(&db, &evidence, &fresh)?, shown["thread"]);
        no_upload(&db)?;
        db.f95_review_thread("copy-0", &evidence, "314", "undo")?;
        let undone = preview(&db, &evidence)?;
        assert_eq!(undone["canLookup"], false);
        assert_eq!(undone["byId"], false);
        assert_eq!(
            db.db
                .query_row("SELECT decision FROM f95_lookup", [], |r| r
                    .get::<_, String>(0))?,
            decision
        );
        Ok(())
    }

    #[test]
    fn interactive_thread_queries_never_become_id_references() -> Result<()> {
        for (pages, term) in [(1, "314"), (0, "F95 #314")] {
            let (_temp, db, evidence, _) = game()?;
            let decision = json!({"reason":"different_named_part","thread":null,
                "candidates":[{"id":"314","title":"Garden Promenade","creator":"Blue Games"}],
                "queries":[{"field":"thread","term":term,"pages":pages,"results":1,"limited":false}],"failure":null});
            db.db.execute(
                "INSERT INTO f95_lookup VALUES('copy-0',?,?)",
                params![evidence, decision.to_string()],
            )?;
            let shown = preview(&db, &evidence)?;
            assert_eq!(shown["byId"], false);
            assert_eq!(shown["canLookup"], false);
            assert_eq!(shown["fromSearch"], true);
            assert_eq!(shown["listingSource"], "search");
            assert_eq!(shown["canEnrich"], true);
            assert!(lookup_with(
                &db,
                "copy-0",
                &evidence,
                "314",
                shown["reviewToken"].as_str().unwrap(),
                || panic!("searched candidate requested from web")
            )
            .is_err());
        }
        Ok(())
    }

    #[test]
    fn interrupted_stale_expired_or_cross_profile_lookup_never_commits() -> Result<()> {
        let _guard = TEST_DRIVER.lock().unwrap_or_else(|e| e.into_inner());
        let (_temp, mut db, evidence, launcher) = game()?;
        let bare = preview(&db, &evidence)?;
        let key = bare["reviewToken"].as_str().unwrap();
        let get = || lookup_with(&db, "copy-0", &evidence, "314", key, provider);
        assert!(check_status(429, Some("60")).is_err());
        assert!(cache().retry >= now() + 59);
        let held = get().unwrap_err();
        cache().retry = 0;
        assert!(held.to_string().contains("Try again"));
        assert!(lookup_with(&db, "copy-0", &evidence, "314", key, || bail!(
            "simulated failure"
        ))
        .is_err());
        assert!(db.db.is_autocommit());
        assert!(!cache().busy);
        let shown = get()?;
        let mut forged = shown.clone();
        forged["reviewToken"] = json!("000000");
        assert!(confirm(&db, &evidence, &forged).is_err());
        let prepared = preflight(
            &db,
            "copy-0",
            &evidence,
            "314",
            shown["reviewToken"].as_str().unwrap(),
        )?
        .unwrap();
        assert!(prepared.verified("other installation").is_err());
        cache()
            .entries
            .iter_mut()
            .find(|t| t.key == key)
            .unwrap()
            .until = Instant::now();
        assert!(confirm(&db, &evidence, &shown).is_err());
        let checked = get()?;
        assert_ne!(shown["reviewToken"], checked["reviewToken"]);
        let home = db.home.clone();
        db.home.push("other-profile");
        assert!(confirm(&db, &evidence, &checked).is_err());
        db.home = home;
        db.db.execute(
            "INSERT INTO desktop_account_media VALUES('work','new-owner-page')",
            [],
        )?;
        assert!(confirm(&db, &evidence, &checked).is_err());
        db.db.execute("DELETE FROM desktop_account_media", [])?;
        db.db.execute(
            "UPDATE observation SET details=json_set(details,'$.fingerprint','new-fingerprint')",
            [],
        )?;
        assert!(confirm(&db, &evidence, &checked).is_err());
        db.db.execute(
            "UPDATE observation SET details=json_set(details,'$.fingerprint','known-0')",
            [],
        )?;
        fs::write(launcher, b"different launcher contents")?;
        assert!(confirm(&db, &evidence, &checked).is_err());
        assert!(lookup_with(&db, "copy-0", &evidence, "314", key, || panic!(
            "stale lookup"
        ))
        .is_err());
        assert_eq!(
            db.db
                .query_row("SELECT count(*) FROM f95_confirmation", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        no_upload(&db)?;
        Ok(())
    }

    #[test]
    fn changed_mid_request_is_dropped_and_number_only_remains_available() -> Result<()> {
        let _guard = TEST_DRIVER.lock().unwrap_or_else(|e| e.into_inner());
        let (_temp, db, evidence, _) = game()?;
        let bare = preview(&db, &evidence)?;
        assert!(lookup_with(
            &db,
            "copy-0",
            &evidence,
            "314",
            bare["reviewToken"].as_str().unwrap(),
            || {
                db.db.execute(
                    "UPDATE observation SET details=json_set(details,'$.fingerprint','changed')",
                    [],
                )?;
                provider()
            }
        )
        .is_err());
        assert!(!cache().busy);
        assert!(confirm(&db, &evidence, &bare).is_err());
        let local = preview(&db, &evidence)?;
        assert_eq!(
            confirm(&db, &evidence, &local)?,
            json!({"id":"314","title":"Garden Walk","creator":""})
        );
        no_upload(&db)?;
        Ok(())
    }

    #[test]
    fn strict_fixed_origin_and_bounded_protocol() -> Result<()> {
        for id in [
            "",
            "0",
            "01",
            "-1",
            "31&ids=4",
            "12?more",
            "https://example.org",
            "1234567890123456",
        ] {
            assert!(fetch(id, |_, _| panic!("not a numeric ID")).is_err());
        }
        for fast in [
            json!({"315":1}),
            json!({"314":"3&x=foo"}),
            json!({"314":-2}),
            json!({"314":1.5}),
            json!({"314":now()+600}),
        ] {
            let mut count = 0;
            assert!(fetch("314", |_, _| {
                count += 1;
                Ok(fast.clone())
            })
            .is_err());
            assert_eq!(count, 1);
        }
        let valid = json!({"name":"Game","developer":"Studio","version":"1.1"});
        for (field, bad) in [
            ("name", json!("")),
            ("name", json!("Line\nSpoof")),
            ("name", json!("\u{202e}Spoof")),
            ("developer", json!([])),
            ("developer", json!(" ")),
            ("developer", json!("s".repeat(1100))),
            ("version", json!(1)),
            ("version", json!("1".repeat(121))),
            ("INDEX_ERROR", json!(true)),
            ("id", json!("315")),
            ("thread_id", json!(315)),
            ("threadId", json!(false)),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = bad;
            assert!(
                fetch("314", |url, _| Ok(if url.contains("/fast?") {
                    json!({"314":1})
                } else {
                    invalid.clone()
                }))
                .is_err(),
                "{field}"
            );
        }
        let later = Instant::now() + TTL;
        assert!(bounded("{}".as_bytes(), 1, later).is_err());
        assert!(bounded("malformed".as_bytes(), 20, later).is_err());
        assert!(bounded("{}".as_bytes(), 2, Instant::now()).is_err());
        assert_eq!(bounded("{}".as_bytes(), 2, later)?, json!({}));
        assert!(check_status(302, None).is_err());
        assert!(check_status(503, None).is_err());
        assert!(check_status(200, None).is_ok());
        assert_eq!(retry_seconds(Some("123"), 0), 123);
        assert_eq!(
            retry_seconds(Some("Wed, 21 Oct 2015 07:28:00 GMT"), 1445412410),
            70
        );
        assert_eq!(retry_seconds(Some("bad"), 0), 60);
        assert_eq!(retry_seconds(None, 0), 60);
        Ok(())
    }
}
