use super::*;
use catalog::{Account, ACCOUNT};
use reqwest::{
    blocking::{Client, Response},
    header::RETRY_AFTER,
    StatusCode, Url,
};
use serde::Serialize;
use std::{sync::Mutex, time::Instant};

const CLIENT: &str = "omnilist-desktop";
const GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const SESSION_FILE: &str = "companion-session.dpapi";
const MAX_SESSION_BYTES: u64 = 32 * 1024;

struct Link {
    home: PathBuf,
    attempt: String,
    origin: Url,
    handoff: Url,
    device_code: String,
    expires: Instant,
    next: Instant,
    interval: Duration,
}
static PENDING: Mutex<Option<Link>> = Mutex::new(None);

#[derive(Deserialize, Serialize)]
struct Credentials {
    origin: String,
    id: String,
    #[serde(default)]
    name: String,
    access: String,
    refresh: String,
}

pub(super) struct Session {
    pub home: PathBuf,
    #[cfg(windows)]
    _lock: fs::File,
}

impl Session {
    fn open(home: &Path) -> Result<Self> {
        #[cfg(windows)]
        let lock = {
            use fs2::FileExt;
            let path = home.join("companion-session.lock");
            if fs::symlink_metadata(&path).is_ok() {
                ordinary(&path)?;
            }
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)?;
            FileExt::try_lock_exclusive(&file)
                .context("This library's OmniList session is open in another Desktop process")?;
            file
        };
        Ok(Self {
            home: home.to_owned(),
            #[cfg(windows)]
            _lock: lock,
        })
    }

    fn save(&self, credentials: &Credentials) -> Result<()> {
        #[cfg(windows)]
        {
            use std::io::Write;
            let bytes = protect(&serde_json::to_vec(credentials)?, true)?;
            let mut file = tempfile::NamedTempFile::new_in(&self.home)?;
            file.write_all(&bytes)?;
            file.as_file().sync_all()?;
            file.persist(self.home.join(SESSION_FILE))
                .context("Could not replace protected OmniList credentials")?;
        }
        #[cfg(not(windows))]
        let _ = credentials;
        Ok(())
    }

    fn load(&self) -> Result<Credentials> {
        let path = self.home.join(SESSION_FILE);
        ordinary(&path)?;
        ensure!(
            fs::metadata(&path)?.len() <= MAX_SESSION_BYTES,
            "Invalid protected OmniList credentials"
        );
        let credentials = protect(&fs::read(path)?, false)?;
        serde_json::from_slice(&credentials).context("Invalid protected OmniList credentials")
    }

    fn clear(&self) -> Result<()> {
        let path = self.home.join(SESSION_FILE);
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                ordinary(&path)?;
                fs::remove_file(path).context("Could not clear protected OmniList credentials")
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e).context("Could not check protected OmniList credentials"),
        }
    }
}

#[cfg(windows)]
fn protect(input: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let data = CRYPT_INTEGER_BLOB {
        cbData: input.len().try_into()?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI binds this blob to the current Windows user. No machine-wide flag or OS UI.
    let ok = unsafe {
        if encrypt {
            CryptProtectData(
                &data,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &data,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    ensure!(
        ok != 0,
        "Windows could not protect or read the OmniList session"
    );
    let bytes = unsafe {
        if output.pbData.is_null() {
            vec![]
        } else {
            let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData.cast());
            bytes
        }
    };
    ensure!(!bytes.is_empty(), "Invalid protected OmniList credentials");
    Ok(bytes)
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> Result<Vec<u8>> {
    anyhow::bail!("OmniList credentials are session-only on this operating system")
}

fn origin(value: &str) -> Result<Url> {
    let origin = catalog::origin(value)?;
    ensure!(
        origin.scheme() == "https" || origin.host_str() == Some("127.0.0.1"),
        "Use HTTPS or the personal OmniList loopback origin"
    );
    Ok(origin)
}

fn endpoint(origin: &Url, name: &str) -> Result<Url> {
    Ok(origin.join(&format!("api/companion/link/{name}"))?)
}

fn secret(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn scope(value: &Value) -> bool {
    let mut words: Vec<_> = value
        .as_str()
        .unwrap_or_default()
        .split_whitespace()
        .collect();
    words.sort_unstable();
    words == ["companion.catalog", "companion.tracking"]
}

fn credentials(raw: Value, origin: &Url) -> Result<Credentials> {
    let access = raw["access_token"].as_str().unwrap_or_default();
    let refresh = raw["refresh_token"].as_str().unwrap_or_default();
    ensure!(
        raw["token_type"] == "Bearer"
            && scope(&raw["scope"])
            && (1..=8192).contains(&access.len())
            && access
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            && secret(refresh),
        "Unexpected OmniList credential response"
    );
    Ok(Credentials {
        origin: origin.to_string(),
        id: String::new(),
        name: String::new(),
        access: access.into(),
        refresh: refresh.into(),
    })
}

#[derive(Debug)]
struct WebsiteUnavailable;

impl std::fmt::Display for WebsiteUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OmniList is temporarily unavailable")
    }
}

impl std::error::Error for WebsiteUnavailable {}

fn account_response(request: reqwest::blocking::RequestBuilder) -> Result<Response> {
    let response = request.send().map_err(|error| -> anyhow::Error {
        if error.is_connect() || error.is_timeout() {
            WebsiteUnavailable.into()
        } else {
            error.into()
        }
    })?;
    if response.status().is_server_error() || response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err(WebsiteUnavailable.into());
    }
    Ok(response)
}

fn account_identity(
    client: &Client,
    origin: &Url,
    access: &str,
) -> Result<Option<(String, String)>> {
    let response = account_response(client.get(endpoint(origin, "account")?).bearer_auth(access))?;
    if inactive(&response) {
        return Ok(None);
    }
    let account = catalog::body(response)?;
    let id = catalog::entity_id(account["id"].as_str().unwrap_or_default())?;
    let name = account["username"].as_str().filter(|name| {
        !name.trim().is_empty() && name.len() <= 200 && !name.chars().any(char::is_control)
    });
    ensure!(
        account["client_id"] == CLIENT && scope(&account["scope"]) && name.is_some(),
        "Could not verify the OmniList Desktop account and permissions"
    );
    Ok(Some((id.to_owned(), name.unwrap_or_default().to_owned())))
}

fn inactive(response: &Response) -> bool {
    matches!(
        response.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    )
}

fn request_refresh(client: &Client, origin: &Url, old: &str) -> Result<Option<Credentials>> {
    let response = account_response(
        client
            .post(endpoint(origin, "token")?)
            .json(&json!({"grant_type":"refresh_token","client_id":CLIENT,"refresh_token":old})),
    )?;
    if inactive(&response) {
        return Ok(None);
    }
    if response.status() == StatusCode::BAD_REQUEST {
        if catalog::response_json(response)?["error"] == "invalid_grant" {
            return Ok(None);
        }
        anyhow::bail!("OmniList could not renew the linked session")
    }
    credentials(catalog::body(response)?, origin).map(Some)
}

fn verify(client: &Client, origin: &Url, stored: &mut Credentials) -> Result<String> {
    let (id, name) = account_identity(client, origin, &stored.access)?
        .context("OmniList did not confirm the linked session")?;
    ensure!(
        stored.id.is_empty() || stored.id == id,
        "OmniList returned a different account for the linked session"
    );
    stored.id = id;
    stored.name = name.clone();
    Ok(name)
}

fn install_account(
    current: &mut Option<Account>,
    origin: Url,
    stored: Credentials,
    name: String,
    session: Session,
) -> Value {
    let account = Account {
        origin,
        id: stored.id,
        name,
        access: stored.access,
        refresh: stored.refresh,
        generation: id(),
        device: Some(session),
    };
    let result = connected(&account);
    desktop_scope::select_profile(&account);
    *current = Some(account);
    result
}

fn connected(account: &Account) -> Value {
    json!({"state":"connected","user":account.name,"accountId":account.id,
        "origin":account.origin.origin().ascii_serialization(),"generation":account.generation})
}

fn handoff_url(origin: &Url, response: &Value) -> Result<Url> {
    let mut uri = origin.join("/link")?;
    let code = response["user_code"].as_str().unwrap_or_default();
    let letters = b"BCDFGHJKLMNPQRSTVWXYZ23456789";
    ensure!(
        response["verification_uri"].as_str() == Some(uri.as_str())
            && code.len() == 11
            && code.bytes().enumerate().all(|(i, b)| if i == 5 {
                b == b'-'
            } else {
                letters.contains(&b)
            }),
        "Invalid OmniList sign-in response or verification address"
    );
    // The Website clears the fragment from history. The device secret and tokens
    // go only to the native token endpoint, never into the browser address.
    uri.set_fragment(Some(&format!("omnilist-code={code}")));
    Ok(uri)
}

pub(super) fn start(home: &Path, address: &str) -> Result<Value> {
    let origin = origin(address)?;
    let mut current = ACCOUNT.lock().unwrap();
    if current
        .as_ref()
        .is_some_and(|a| a.access.is_empty() && a.device.as_ref().is_some_and(|s| s.home == home))
    {
        *current = None;
    }
    ensure!(
        current.is_none(),
        "Sign out of the current OmniList account first"
    );
    let mut pending = PENDING.lock().unwrap();
    ensure!(
        !home.join(SESSION_FILE).try_exists()?,
        "Resume or sign out of the saved OmniList session before connecting"
    );
    *pending = None;
    let client = catalog::client()?;
    let capabilities = requests::capabilities(&client,&origin)?;
    ensure!(
        capabilities["linkHandoff"] == true,
        "OmniList browser sign-in is currently unavailable. Try again later."
    );
    let response = catalog::body(
        client
            .post(endpoint(&origin, "device")?)
            .json(&json!({"client_id":CLIENT}))
            .send()?,
    )?;
    let device = response["device_code"].as_str().unwrap_or_default();
    let handoff = handoff_url(&origin, &response)?;
    let lifetime = response["expires_in"].as_u64().unwrap_or_default();
    let interval = response["interval"].as_u64().unwrap_or_default();
    ensure!(
        secret(device) && (1..=600).contains(&lifetime) && (1..=lifetime).contains(&interval),
        "Invalid OmniList sign-in response or verification address"
    );
    let now = Instant::now();
    let attempt = id();
    *pending = Some(Link {
        home: home.into(),
        attempt: attempt.clone(),
        origin,
        handoff,
        device_code: device.into(),
        expires: now + Duration::from_secs(lifetime),
        next: now + Duration::from_secs(interval),
        interval: Duration::from_secs(interval),
    });
    Ok(json!({"attempt":attempt,"retryAfterMs":interval*1000}))
}

pub fn verification_uri(home: &Path, attempt: &str) -> Result<String> {
    let home = directory(home)?;
    let pending = PENDING.lock().unwrap();
    let link = pending
        .as_ref()
        .filter(|link| {
            link.home == home && link.attempt == attempt && Instant::now() < link.expires
        })
        .context("Start a new OmniList sign-in")?;
    Ok(link.handoff.clone().into())
}

pub(super) fn cancel(home: &Path, attempt: Option<&str>) -> Value {
    let mut pending = PENDING.lock().unwrap();
    if pending
        .as_ref()
        .is_some_and(|link| link.home == home && attempt.is_none_or(|id| link.attempt == id))
    {
        *pending = None;
    }
    json!({"state":"disconnected"})
}

fn waiting(link: &Link, retry: Duration) -> Value {
    let remaining = link.expires.saturating_duration_since(Instant::now());
    let delay = retry.min(remaining);
    json!({"state":"pending","retryAfterMs": (delay.as_nanos().div_ceil(1_000_000) as u64).max(1)})
}

pub(super) fn poll(home: &Path, attempt: &str) -> Result<Value> {
    let mut current = ACCOUNT.lock().unwrap();
    ensure!(
        current.is_none(),
        "Sign out of the current OmniList account first"
    );
    let mut pending = PENDING.lock().unwrap();
    let link = pending
        .as_mut()
        .filter(|link| link.home == home && link.attempt == attempt)
        .context("Start a new OmniList sign-in")?;
    let now = Instant::now();
    if now >= link.expires {
        *pending = None;
        return Ok(json!({"state":"expired"}));
    }
    if now < link.next {
        return Ok(waiting(link, link.next - now));
    }
    let session = Session::open(home)?;
    ensure!(
        !home.join(SESSION_FILE).try_exists()?,
        "An OmniList session is already saved for this library"
    );
    let client = catalog::client()?;
    requests::verify_personal(&client, &link.origin)?;
    let url = endpoint(&link.origin, "token")?;
    let response = client
        .post(url)
        .json(&json!({"client_id":CLIENT,"grant_type":GRANT,"device_code":link.device_code}))
        .send();
    let response = match response {
        Ok(response) => response,
        Err(e) if e.is_timeout() || e.is_connect() => {
            link.interval = link
                .interval
                .max((2 * link.interval).min(Duration::from_secs(60)));
            link.next = Instant::now() + link.interval;
            return Ok(waiting(link, link.interval));
        }
        Err(_) => {
            *pending = None;
            anyhow::bail!("Could not contact the OmniList website")
        }
    };
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        let delay = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .map(Duration::from_secs)
            .unwrap_or(Duration::from_secs(60))
            .max(link.interval);
        let delay = delay.min(link.expires.saturating_duration_since(Instant::now()));
        link.next = Instant::now() + delay;
        return Ok(waiting(link, delay));
    }
    if status == StatusCode::BAD_REQUEST {
        let error = catalog::response_json(response)?;
        match error["error"].as_str() {
            Some("authorization_pending" | "slow_down") => {
                if error["error"] == "slow_down" {
                    link.interval += Duration::from_secs(5);
                }
                link.next = Instant::now() + link.interval;
                return Ok(waiting(link, link.interval));
            }
            Some("access_denied" | "expired_token") => {
                *pending = None;
                return Ok(
                    json!({"state":if error["error"] == "access_denied" {"denied"} else {"expired"}}),
                );
            }
            _ => {
                *pending = None;
                anyhow::bail!("The website rejected this sign-in request")
            }
        }
    }
    let origin = link.origin.clone();
    *pending = None;
    let mut stored = credentials(catalog::body(response)?, &origin)?;
    let name = verify(&client, &origin, &mut stored)?;
    if let Err(error) = session.save(&stored) {
        let _ = revoke(
            &client,
            &origin,
            &stored.id,
            &stored.access,
            &stored.refresh,
        );
        return Err(error);
    }
    Ok(install_account(&mut current, origin, stored, name, session))
}

pub(super) fn restore(home: &Path) -> Result<Value> {
    restore_for(home, None)
}

pub(super) fn restore_for(home: &Path, allowed: Option<&str>) -> Result<Value> {
    open_profile(home, allowed, false)
}

pub(super) fn open_profile(home: &Path, allowed: Option<&str>, resume: bool) -> Result<Value> {
    let mut current = ACCOUNT.lock().unwrap();
    if let Some(account) = current.as_ref() {
        if account
            .device
            .as_ref()
            .is_some_and(|session| session.home == home)
            && !account.access.is_empty()
        {
            ensure!(allowed.is_none_or(|url| Url::parse(url).is_ok_and(|u| u == account.origin)),
                "This sign-in belongs to a different website.");
            let mut status = connected(account);
            status["cached"] = json!(resume);
            return Ok(status);
        }
        return Ok(json!({"state":"disconnected"}));
    }
    if !cfg!(windows) || !home.join(SESSION_FILE).try_exists()? {
        return Ok(json!({"state":"disconnected"}));
    }
    let session = Session::open(home)?;
    let mut stored = session.load()?;
    let origin = origin(&stored.origin)?;
    ensure!(
        allowed.is_none_or(|allowed| Url::parse(allowed).is_ok_and(|expected| origin == expected)),
        "This saved sign-in belongs to a different website. Clear it and sign in again."
    );
    catalog::entity_id(&stored.id)?;
    // Reuse exactly the identity previously verified by the device flow, never
    // an ID from the renderer, a directory listing or a database preference.
    if resume && allowed.is_some() && !stored.name.trim().is_empty()
        && stored.name.len() <= 200 && !stored.name.chars().any(char::is_control)
        && secret(&stored.refresh) && (1..=8192).contains(&stored.access.len())
        && stored.access.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        let path = desktop_scope::saved_database(home, &origin, &stored.id);
        if path.try_exists()? {
            ordinary(&path)?;
            ensure!(fs::metadata(&path)?.is_file(), "Invalid local account database");
            let name = stored.name.clone();
            let mut status = install_account(&mut current, origin, stored, name, session);
            status["cached"] = json!(true);
            return Ok(status);
        }
    }
    let client = catalog::client()?;
    let current_name = (|| -> Result<Option<String>> {
        requests::verify_personal(&client, &origin).map_err(|_| WebsiteUnavailable)?;
        if let Some((id, name)) = account_identity(&client, &origin, &stored.access)? {
            ensure!(
                id == stored.id,
                "OmniList returned a different account for the saved session"
            );
            if stored.name != name {
                stored.name.clone_from(&name);
                session.save(&stored)?;
            }
            Ok(Some(name))
        } else {
            let Some(mut rotated) = request_refresh(&client, &origin, &stored.refresh)? else {
                session.clear()?;
                return Ok(None);
            };
            rotated.id.clone_from(&stored.id);
            let name = verify(&client, &origin, &mut rotated)?;
            session.save(&rotated)?;
            stored = rotated;
            Ok(Some(name))
        }
    })();
    match current_name {
        Ok(Some(name)) => Ok(install_account(&mut current, origin, stored, name, session)),
        Ok(None) => Ok(json!({"state":"disconnected"})),
        Err(error) if error.is::<WebsiteUnavailable>() => {
            // DPAPI and the configured origin bind the previously verified identity.
            // Remote operations still require the server and its normal authentication.
            let name = if stored.name.is_empty() {
                "Your account".into()
            } else {
                stored.name.clone()
            };
            Ok(install_account(&mut current, origin, stored, name, session))
        }
        Err(error) => Err(error),
    }
}

/// Validate the cached grant in the background. A network outage retains
/// the same offline access as restore_for. A known rejection revokes it.
pub(super) fn validate(home: &Path, generation: &str, server: &str) -> Result<Value> {
    let mut guard = ACCOUNT.lock().unwrap();
    let expected = origin(server)?;
    let account = guard.as_mut().filter(|a| a.generation == generation
        && a.origin == expected && a.device.as_ref().is_some_and(|s| s.home == home))
        .context("Your OmniList session changed. Refresh the library.")?;
    if account.access.is_empty() {
        return Ok(json!({"state":"disconnected"}));
    }
    let client = catalog::client()?;
    let result = (|| -> Result<()> {
        requests::verify_personal(&client, &account.origin).map_err(|_| WebsiteUnavailable)?;
        if let Some((id, name)) = account_identity(&client, &account.origin, &account.access)? {
            ensure!(account.id == id, "OmniList returned a different account");
            if name != account.name {
                let session = account.device.as_ref().unwrap();
                // A refreshed display name is optional. A temporarily busy
                // credentials file must not delete an otherwise valid grant.
                if let Ok(mut stored) = session.load() {
                    if stored.id == id && stored.access == account.access && stored.refresh == account.refresh {
                        stored.name.clone_from(&name);
                        let _ = session.save(&stored);
                    }
                }
                account.name = name;
            }
            Ok(())
        } else {
            renew(&client, account)
        }
    })();
    match result {
        Ok(()) => Ok(connected(account)),
        Err(e) if e.is::<WebsiteUnavailable>() => {
            let mut status = connected(account);
            status["offline"] = json!(true);
            Ok(status)
        }
        Err(_) => {
            desktop_scope::forget_profile(generation);
            account.access.clear();
            account.refresh.clear();
            account.device.as_ref().unwrap().clear()?;
            Ok(json!({"state":"disconnected"}))
        }
    }
}

pub(super) fn renew(client: &Client, account: &mut Account) -> Result<()> {
    let session = account
        .device
        .as_ref()
        .context("Not a Desktop linked session")?;
    // Once rotation is requested, a new grant must replace the previous
    // credential on disk before the updater can hand off to the next process.
    let _rotation = crate::update_barrier::critical("renewing your sign-in")?;
    let Some(mut stored) = request_refresh(client, &account.origin, &account.refresh)? else {
        desktop_scope::forget_profile(&account.generation);
        account.access.clear();
        account.refresh.clear();
        session.clear()?;
        anyhow::bail!("Your OmniList session ended. Sign in again.")
    };
    stored.id = account.id.clone();
    let result = verify(client, &account.origin, &mut stored).and_then(|name| {
        session.save(&stored)?;
        Ok(name)
    });
    match result {
        Ok(name) => {
            account.name = name;
            account.access = stored.access;
            account.refresh = stored.refresh;
            Ok(())
        }
        Err(e) if e.is::<WebsiteUnavailable>() => Err(e),
        Err(e) => {
            desktop_scope::forget_profile(&account.generation);
            account.access.clear();
            account.refresh.clear();
            session.clear()?;
            Err(e)
        }
    }
}

pub(super) fn confirm_active(client: &Client, account: &mut Account) -> Result<()> {
    if account.device.is_none() {
        return Ok(());
    }
    match account_identity(client, &account.origin, &account.access)? {
        Some((id, _)) => {
            ensure!(
                id == account.id,
                "OmniList did not confirm the account used for this preview"
            );
            Ok(())
        }
        None => renew(client, account),
    }
}

fn revoke(client: &Client, origin: &Url, id: &str, access: &str, refresh: &str) -> Result<bool> {
    requests::verify_personal(client, origin)?;
    let url = endpoint(origin, "revoke")?;
    let result = client.post(url.clone()).bearer_auth(access).send()?;
    if result.status() == StatusCode::NO_CONTENT {
        return Ok(true);
    }
    if !inactive(&result) {
        return Ok(false);
    }
    let Some(mut updated) = request_refresh(client, origin, refresh)? else {
        return Ok(true);
    };
    updated.id = id.to_owned();
    let _ = verify(client, origin, &mut updated)?;
    Ok(client
        .post(url)
        .bearer_auth(updated.access)
        .send()?
        .status()
        == StatusCode::NO_CONTENT)
}

pub(super) fn disconnect(home: &Path) -> Result<Value> {
    let mut current = ACCOUNT.lock().unwrap();
    cancel(home, None);
    let ended = if let Some(a) = current.as_ref() {
        let session = a
            .device
            .as_ref()
            .context("Use legacy disconnect for this session")?;
        ensure!(
            session.home == home,
            "The linked session belongs to another library"
        );
        session.clear()?;
        desktop_scope::forget_profile(&a.generation);
        let a = current.take().unwrap();
        if a.access.is_empty() {
            true
        } else {
            catalog::client()
                .and_then(|client| revoke(&client, &a.origin, &a.id, &a.access, &a.refresh))
                .unwrap_or(false)
        }
    } else if cfg!(windows) && home.join(SESSION_FILE).try_exists()? {
        let session = Session::open(home)?;
        let saved = session.load();
        session.clear()?;
        saved
            .and_then(|saved| {
                revoke(
                    &catalog::client()?,
                    &origin(&saved.origin)?,
                    &saved.id,
                    &saved.access,
                    &saved.refresh,
                )
            })
            .unwrap_or(false)
    } else {
        true
    };
    Ok(json!({"state":"disconnected","revoked":ended}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_passes_only_a_valid_short_code_to_the_pinned_link_page() -> Result<()> {
        let origin = origin("https://omnilist.example")?;
        let response = json!({"verification_uri":"https://omnilist.example/link",
            "user_code":"BCDFG-23456", "device_code":"never passed to the browser"});
        let url = handoff_url(&origin, &response)?;
        assert_eq!(
            url.as_str(),
            "https://omnilist.example/link#omnilist-code=BCDFG-23456"
        );
        for address in [
            "https://other.example/link",
            "https://omnilist.example/link?code=BCDFG-23456",
            "https://omnilist.example/link#omnilist-code=BCDFG-23456",
            "https://omnilist.example/other",
            "https://secret@omnilist.example/link",
        ] {
            let mut altered = response.clone();
            altered["verification_uri"] = json!(address);
            assert!(handoff_url(&origin, &altered).is_err());
        }
        let mut altered = response;
        altered["user_code"] = json!("BCDFG-2345&");
        assert!(handoff_url(&origin, &altered).is_err());
        Ok(())
    }
}
