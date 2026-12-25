//! Private OmniList preference. Each browser keeps its own F95 session locally.
use super::*;

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct F95Connection {
    pub owner_id: String,
    pub revision: u64,
    pub member_id: Option<String>,
    pub checked_at: Option<String>,
    #[serde(default)]
    pub account_name: String,
}

fn valid_member(value: &str) -> bool {
    (1..=16).contains(&value.len())
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
}

const ENDPOINT: &str = "api/companion/v1/f95-connection";

fn request(
    home: &Path,
    generation: &str,
    observed: Option<(&F95Connection, &str, bool)>,
) -> Result<F95Connection> {
    catalog::with_account(home, |client, account| {
        ensure!(
            !generation.is_empty() && generation == account.generation && account.device.is_some(),
            "Your OmniList session changed. Return to your current library."
        );
        let raw = if let Some((before, member, allow_link)) = observed {
            ensure!(valid_member(member) && account.id == before.owner_id, "Invalid F95 connection.");
            ensure!(
                before.member_id.as_deref().map_or(allow_link, |id| id == member),
                "This F95 member does not match your linked account."
            );
            let body = json!({"memberId":member,"revision":before.revision});
            catalog::authenticated(client, account, |c, a| {
                let req = if before.member_id.is_none() {
                    c.put(a.origin.join(ENDPOINT)?)
                } else {
                    c.post(a.origin.join(&format!("{ENDPOINT}/check"))?)
                };
                Ok(req.bearer_auth(&a.access).json(&body).send()?)
            })?
        } else {
            catalog::authenticated(client, account, |c, a| {
                Ok(c.get(a.origin.join(ENDPOINT)?).bearer_auth(&a.access).send()?)
            })?
        };
        let mut state: F95Connection = serde_json::from_value(raw)?;
        ensure!(
            state.owner_id == account.id && state.member_id.as_deref().is_none_or(valid_member),
            "The Website returned an invalid F95 binding."
        );
        if let Some((before, member, _)) = observed {
            ensure!(
                state.member_id.as_deref() == Some(member)
                    && state.revision == before.revision + u64::from(before.member_id.is_none()),
                "Your F95 connection changed during verification."
            );
        }
        state.account_name = account.name.clone();
        Ok(state)
    })
}

pub fn desktop_f95_connection(home: &Path, generation: &str) -> Result<F95Connection> {
    with_f95_profile(home, generation, |library| request(&library.home, generation, None))
}

// Only a checked provider and the native confirmation flow may report a member.
pub fn desktop_f95_verify(
    home: &Path,
    generation: &str,
    before: &F95Connection,
    member: &str,
    allow_link: bool,
) -> Result<F95Connection> {
    with_f95_profile(home, generation, |library| {
        request(&library.home, generation, Some((before, member, allow_link)))
    })
}

// This is only used by the native matcher. Never expose it as a WebView command.
pub fn desktop_f95_browser(
    home: &Path,
    generation: &str,
    action: &str,
    body: &Value,
) -> Result<Value> {
    ensure!(
        matches!(action, "start" | "status" | "activate" | "lookup" | "poll" | "cancel")
            && body.is_object() && body.to_string().len() <= 4608,
        "Invalid browser lookup"
    );
    // Device approvals use the canonical base directory, even when --data or the
    // default application directory passed to this background task is unqualified.
    let base = directory(home)?;
    catalog::with_account(&base, |client, account| {
        ensure!(
            !generation.is_empty() && generation == account.generation && account.device.is_some(),
            "The signed-in OmniList device changed."
        );
        let url = account.origin.join(&format!("api/companion/v1/f95-browser/{action}"))?;
        let response = catalog::authenticated_response(client, account, |c, a| {
            Ok(c.post(url.clone())
                .timeout(std::time::Duration::from_secs(7))
                .bearer_auth(&a.access)
                .header("X-OmniList-Owner", &a.id)
                .json(body).send()?)
        })?;
        match response.status().as_u16() {
            404 | 503 => Ok(json!({"state":"unavailable"})),
            409 => Ok(json!({"state":"connection_changed"})),
            _ => catalog::body(response),
        }
    })
}

pub(super) fn status(home: &Path, generation: &str) -> Result<Value> {
    Ok(serde_json::to_value(request(home, generation, None)?)?)
}
