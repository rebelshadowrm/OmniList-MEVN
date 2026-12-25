//! Bounded retries for idempotent Website reads. Writes use a separate
//! owner-scoped journal and reconcile server state before any retransmission.
use super::*;
use reqwest::{
    blocking::{Client, Response},
    Url,
};
use std::{
    cell::Cell,
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Debug)]
pub(super) struct RetryLater(pub i64);

impl std::fmt::Display for RetryLater {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "OmniList requested a pause. Try again in {} seconds.",
            self.0
        )
    }
}
impl std::error::Error for RetryLater {}

fn delay(value: &str, now: i64) -> Option<i64> {
    let value = value.trim();
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        return Some(value.parse::<i64>().unwrap_or(i64::MAX));
    }
    let when = chrono::DateTime::parse_from_rfc2822(value)
        .ok()?
        .timestamp();
    Some(when.saturating_sub(now).max(0))
}

pub(super) fn retry_after(response: &Response, now: i64) -> Option<i64> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| delay(raw, now))
}

pub(super) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub(super) fn pause(seconds: i64) {
    // One short retry only. A longer Retry-After is returned to the client or
    // persisted with its queued action instead of blocking the UI thread.
    let jitter = u64::from(uuid::Uuid::new_v4().as_bytes()[0]);
    std::thread::sleep(Duration::from_millis(
        500 + jitter + 1000 * seconds.clamp(0, 2) as u64,
    ));
}

fn get(mut send: impl FnMut() -> Result<Response>, budget: &Cell<bool>) -> Result<Response> {
    loop {
        let result = send();
        let wait = match &result {
            Ok(response) if response.status() == 429 || response.status().is_server_error() => {
                let delay = retry_after(response, now()).unwrap_or(0);
                if (delay > 2 || !budget.get()) && (response.status() == 429 || delay > 0) {
                    return Err(RetryLater(delay.max(1)).into());
                }
                delay
            }
            Err(error)
                if error.downcast_ref::<reqwest::Error>().is_some_and(|e| {
                    e.is_connect() || e.is_timeout() || e.is_request() || e.is_body()
                }) =>
            {
                0
            }
            _ => return result,
        };
        if !budget.replace(false) {
            return result;
        }
        drop(result);
        pause(wait);
    }
}

pub(super) fn read(
    client: &Client,
    account: &mut catalog::Account,
    budget: &Cell<bool>,
    send: impl Fn(&Client, &catalog::Account) -> Result<Response>,
) -> Result<Value> {
    catalog::body(get(
        || catalog::authenticated_response(client, account, &send),
        budget,
    )?)
}

// Public server capabilities only. Concurrent clients in one process share
// the in-flight wake-up and its short-lived result. No timer sends requests.
struct Wake {
    origin: Url,
    received: Instant,
    result: Value,
    retry_at: i64,
}
static WAKE: Mutex<Option<Wake>> = Mutex::new(None);

pub(super) fn capabilities(client: &Client, origin: &Url) -> Result<Value> {
    let mut slot = WAKE.lock().unwrap();
    if let Some(cache) = slot.as_ref().filter(|cache| &cache.origin == origin) {
        let remaining = cache.retry_at.saturating_sub(now());
        if remaining > 0 {
            return Err(RetryLater(remaining).into());
        }
        if cache.result.is_object() && cache.received.elapsed() < Duration::from_secs(5) {
            return Ok(cache.result.clone());
        }
    }
    let url = origin.join("api/companion/v1/capabilities")?;
    let response = get(|| Ok(client.get(url.clone()).send()?), &Cell::new(true));
    let result = response.and_then(catalog::body).and_then(|body| {
        ensure!(
            body.is_object() && body["available"] != false,
            "OmniList is not available for companion sync"
        );
        Ok(body)
    });
    let retry_at = if let Err(error) = &result {
        now().saturating_add(error.downcast_ref::<RetryLater>().map(|d| d.0).unwrap_or(2))
    } else {
        0
    };
    *slot = Some(Wake {
        origin: origin.clone(),
        received: Instant::now(),
        result: result.as_ref().ok().cloned().unwrap_or_default(),
        retry_at,
    });
    result
}

// A rehearsal can expose the same API on a loopback port. Never give that
// server a saved session from the persistent edition.
pub(super) fn verify_personal(client: &Client, origin: &Url) -> Result<()> {
    if cfg!(feature = "personal-local") {
        ensure!(
            origin.origin().ascii_serialization() == RELEASE_ORIGIN
                && capabilities(client, origin)?["libraryMode"] == "personal",
            "Start the persistent PC library. This Website is not the personal server."
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn respect_retry_after_seconds_and_http_dates() {
        assert_eq!(delay(" 17 ", 0), Some(17));
        assert_eq!(delay("Sun, 06 Nov 1994 08:49:37 GMT", 784111767), Some(10));
        assert_eq!(delay("Sun, 06 Nov 1994 08:49:37 GMT", 784111900), Some(0));
        assert_eq!(delay("bad", 0), None);
        assert_eq!(delay("99999999999999999999999", 0), Some(i64::MAX));
    }
}
