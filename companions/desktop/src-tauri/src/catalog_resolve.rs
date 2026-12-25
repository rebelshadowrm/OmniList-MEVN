use super::*;
use reqwest::{blocking::Client, Url};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashSet},
    sync::{LazyLock, Mutex},
    time::Instant,
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveItem {
    pub(super) key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) developer: Option<String>,
}

type TitleKey = (String, String, String, Option<String>);
type TitleCache = BTreeMap<TitleKey, (Instant, Value)>;
static TITLE_CACHE: LazyLock<Mutex<TitleCache>> = LazyLock::new(Default::default);

pub(super) fn cached_candidates(home: &Path, origin: &str, items: &[ResolveItem]) -> Result<Value> {
    let scope = catalog::review_scope(home);
    let Some((server, owner)) = scope else {
        return resolve(home, origin, items);
    };
    if server.trim_end_matches('/') != origin.trim_end_matches('/') {
        return resolve(home, origin, items);
    }
    ensure!(
        !items.is_empty() && items.len() <= 25,
        "Choose 1 to 25 catalog items"
    );
    let mut keys = BTreeMap::new();
    let mut cached = Vec::new();
    let mut pending = Vec::new();
    {
        let mut cache = TITLE_CACHE.lock().unwrap();
        cache.retain(|_, (at, row)| {
            at.elapsed() < Duration::from_secs(if row["state"] == "unmatched" { 60 } else { 300 })
        });
        for item in items {
            let title = item
                .title
                .as_deref()
                .filter(|t| t.len() <= 200 && display_text(t));
            if let Some(title) =
                title.filter(|_| item.provider.is_none() && item.provider_id.is_none())
            {
                let key = (
                    server.clone(),
                    owner.clone(),
                    title.to_owned(),
                    item.developer.clone(),
                );
                if let Some((_, hit)) = cache.get(&key) {
                    let mut hit = hit.clone();
                    hit["key"] = json!(item.key);
                    cached.push(hit);
                    continue;
                }
                keys.insert(item.key.as_str(), key);
            }
            pending.push(ResolveItem {
                key: item.key.clone(),
                provider: item.provider.clone(),
                provider_id: item.provider_id.clone(),
                title: item.title.clone(),
                developer: item.developer.clone(),
            });
        }
    }
    let hits = cached.len();
    if !pending.is_empty() {
        let fresh = resolve(home, origin, &pending)?;
        let mut cache = TITLE_CACHE.lock().unwrap();
        for row in fresh["items"].as_array().into_iter().flatten() {
            if let Some(key) = row["key"].as_str().and_then(|k| keys.remove(k)) {
                if matches!(row["state"].as_str(), Some("candidates" | "unmatched")) {
                    if cache.len() >= 512 {
                        cache.pop_first();
                    }
                    cache.insert(key, (Instant::now(), row.clone()));
                }
            }
            cached.push(row.clone());
        }
    }
    Ok(json!({"items":cached,"cached":hits}))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Alias {
    pub(super) provider: String,
    pub(super) provider_id: String,
}

fn provider(id: &str) -> Option<&'static str> {
    match id.to_ascii_lowercase().as_str() {
        "f95" => Some("f95"),
        "vndb" => Some("vndb"),
        "itch" | "itchio" => Some("itch"),
        _ => None,
    }
}

/// Parse a known provider reference locally. Only its normalized ID crosses the network.
pub(super) fn reference_url(raw: &str) -> Option<(&'static str, String)> {
    if raw.len() > 2048 || raw.contains('\\') || raw.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    let (kind, id) = match url.host_str()? {
        "f95zone.to" | "www.f95zone.to" | "f95zone.com" | "www.f95zone.com"
        | "f95zone.ninja" | "www.f95zone.ninja" => {
            let path = url.path().strip_prefix("/threads/")?;
            if path.to_ascii_lowercase().contains("/threads/") {
                return None;
            }
            let thread = path.split('/').next()?;
            let digits = if let Some((raw_slug, suffix)) = thread.rsplit_once('.') {
                static CONTROL: LazyLock<regex::Regex> =
                    LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}]").unwrap());
                let slug = percent_encoding::percent_decode_str(raw_slug).decode_utf8().ok()?;
                if slug.trim().is_empty() || slug.chars().all(|c| c == '.')
                    || slug.contains(['/', '\\', '?', '#', '@', ':', '%'])
                    || CONTROL.is_match(&slug)
                {
                    return None;
                }
                suffix
            } else {
                thread
            };
            // Ignore versions in the slug and normalize padding in a URL only.
            ("F95", digits.trim_start_matches('0'))
        }
        "vndb.org" | "www.vndb.org" => ("VNDB", url.path().trim_matches('/')),
        _ => return None,
    };
    catalog::game_reference(kind, id)?;
    Some((kind, id.to_owned()))
}

pub(super) fn valid_id(kind: &str, value: &str) -> bool {
    let number = |v: &str| !v.is_empty() && v.len() <= 20 && v.bytes().all(|b| b.is_ascii_digit());
    let slug = |v: &str| {
        !v.is_empty()
            && v.len() <= 80
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    match provider(kind) {
        Some("f95") => f95_discovery::public_thread(value),
        Some("vndb") => value.strip_prefix('v').is_some_and(number),
        Some("itch") => value
            .split_once('/')
            .is_some_and(|(author, game)| slug(author) && slug(game)),
        _ => false,
    }
}

fn valid_key(key: &str) -> bool {
    if let Some(id) = key.strip_prefix("game:itch:") {
        if id.contains('/') {
            return valid_id("itch", id) && id == id.to_ascii_lowercase();
        }
    }
    (1..=128).contains(&key.len())
        && key.as_bytes()[0].is_ascii_alphanumeric()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub(super) fn display_text(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    !value.trim().is_empty()
        && !value.contains('\\')
        && ![":/", "file:", "http:", "https:", "ftp:", "www."]
            .iter()
            .any(|part| lower.contains(part))
        && !value.split_whitespace().any(|word| {
            ["/", "./", "../", "~/"]
                .iter()
                .any(|prefix| word.starts_with(prefix))
        })
        && !value.chars().any(char::is_control)
}

pub fn resolve(home: &Path, origin: &str, items: &[ResolveItem]) -> Result<Value> {
    let endpoint = Url::parse(origin)?;
    ensure!(
        (endpoint.as_str().trim_end_matches('/') == desktop_scope::RELEASE_ORIGIN
            || matches!(endpoint.scheme(), "http" | "https")
                && matches!(
                    endpoint.host_str(),
                    Some("127.0.0.1" | "[::1]" | "localhost")
                ))
            && endpoint.username().is_empty()
            && endpoint.password().is_none()
            && endpoint.path() == "/"
            && endpoint.query().is_none()
            && endpoint.fragment().is_none(),
        "Use a local OmniList resolver origin"
    );
    ensure!(
        !items.is_empty() && items.len() <= 25,
        "Choose 1 to 25 catalog items"
    );
    let mut keys = HashSet::new();
    let mut normalized = Vec::with_capacity(items.len());
    let mut references = BTreeMap::new();
    for item in items {
        ensure!(
            valid_key(&item.key) && keys.insert(item.key.as_str()),
            "Use distinct opaque catalog keys"
        );
        if let Some(input) = item.provider_id.as_deref() {
            let id = input.trim().to_ascii_lowercase();
            let (kind, id) = if let Some((kind, id)) = reference_url(input) {
                (kind.to_ascii_lowercase(), id)
            } else {
                let kind = item
                    .provider
                    .as_deref()
                    .and_then(provider)
                    .context("Choose a provider or enter a recognized thread or game URL")?;
                let valid = match kind {
                    "f95" => catalog::game_reference("F95", &id).is_some(),
                    "vndb" => catalog::game_reference("VNDB", &id).is_some(),
                    _ => valid_id(kind, &id),
                };
                ensure!(valid, "Enter a valid provider ID or recognized URL");
                (kind.to_owned(), id)
            };
            references.insert(
                item.key.as_str(),
                json!({"provider":kind.to_ascii_uppercase(),"externalId":id}),
            );
            normalized.push(ResolveItem {
                key: item.key.clone(),
                provider: Some(kind),
                provider_id: Some(id),
                title: None,
                developer: None,
            });
            continue;
        }
        ensure!(
            item.provider.is_none()
                && item.title.is_some()
                && item
                    .title
                    .as_deref()
                    .is_none_or(|s| s.len() <= 200 && display_text(s))
                && item
                    .developer
                    .as_deref()
                    .is_none_or(|s| s.len() <= 160 && display_text(s)),
            "Catalog items use provider IDs and plain title or developer text"
        );
        normalized.push(ResolveItem {
            key: item.key.clone(),
            provider: None,
            provider_id: None,
            title: item.title.clone(),
            developer: item.developer.clone(),
        });
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .no_proxy()
        .resolve(
            "localhost",
            std::net::SocketAddr::from((
                [127, 0, 0, 1],
                endpoint.port_or_known_default().unwrap_or(80),
            )),
        )
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let raw = catalog::with_account(home, |_, account| {
        ensure!(
            account.origin == endpoint,
            "Connect to this local OmniList origin in Settings"
        );
        catalog::authenticated(&client, account, |client, account| {
            Ok(client
                .post(endpoint.join("api/companion/catalog/resolve")?)
                .bearer_auth(&account.access)
                .json(&json!({"items":normalized}))
                .send()?)
        })
    })?;
    let rows = raw["items"]
        .as_array()
        .context("Invalid catalog resolver response")?;
    ensure!(
        rows.len() == items.len(),
        "Catalog resolver returned the wrong number of items"
    );
    let mut result = vec![];
    for row in rows {
        let key = row["key"].as_str().context("Catalog result missing key")?;
        ensure!(
            keys.remove(key),
            "Catalog resolver returned an unexpected or duplicate key"
        );
        let state = row["state"]
            .as_str()
            .context("Catalog result missing state")?;
        let mut item = json!({"key":key,"state":state});
        if let Some(reference) = references.get(key) {
            item["reference"] = reference.clone();
        }
        match state {
            "exact" => {
                let id = catalog::entity_id(
                    row["omniListId"]
                        .as_str()
                        .context("An exact result needs an OmniList ID")?,
                )?;
                if references.contains_key(key) {
                    item["omniListId"] = json!(id);
                } else {
                    item["state"] = json!("candidates");
                    item["candidates"] = json!([{"omniListId":id}]);
                }
            }
            "candidates" => {
                let candidates = row["candidates"]
                    .as_array()
                    .context("A candidate result needs a list")?;
                ensure!(
                    !candidates.is_empty() && candidates.len() <= 8,
                    "Invalid catalog candidate count"
                );
                let candidates = candidates
                    .iter()
                    .map(|candidate| {
                        let id = catalog::entity_id(
                            candidate["omniListId"]
                                .as_str()
                                .context("Catalog candidate missing OmniList ID")?,
                        )?;
                        let mut candidate_result = json!({"omniListId":id});
                        for (field, limit) in [("title", 500), ("developer", 160)] {
                            if let Some(text) = candidate[field]
                                .as_str()
                                .filter(|text| text.len() <= limit && display_text(text))
                            {
                                candidate_result[field] = json!(text);
                            }
                        }
                        if let Some(reasons) = candidate["reasons"].as_array() {
                            candidate_result["reasons"] = json!(reasons
                                .iter()
                                .filter_map(Value::as_str)
                                .filter(|r| matches!(
                                    *r,
                                    "provider_conflict"
                                        | "title_variant"
                                        | "developer"
                                        | "alias"
                                        | "title"
                                ))
                                .take(8)
                                .collect::<Vec<_>>());
                        }
                        Ok(candidate_result)
                    })
                    .collect::<Result<Vec<_>>>()?;
                item["candidates"] = json!(candidates);
            }
            "unmatched" => {}
            _ => anyhow::bail!("Unsupported catalog resolution state"),
        }
        result.push(item);
    }
    Ok(json!({"items":result}))
}

pub fn wrapper(title: &str, id: &str, aliases: &[Alias]) -> Result<Value> {
    let id = catalog::entity_id(id)?.to_ascii_lowercase();
    ensure!(
        !title.trim().is_empty() && title.len() <= 240 && !title.chars().any(char::is_control),
        "Enter the canonical title as plain text"
    );
    ensure!(aliases.len() <= 12, "Choose at most 12 optional aliases");
    let mut unique = HashSet::new();
    for alias in aliases {
        ensure!(
            valid_id(&alias.provider, &alias.provider_id)
                && unique.insert((
                    provider(&alias.provider),
                    alias.provider_id.to_ascii_lowercase()
                )),
            "Invalid or duplicate portable provider alias"
        );
    }
    let stem = title
        .chars()
        .take(70)
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                ' '
            }
        })
        .collect::<String>();
    let stem = stem.split_whitespace().collect::<Vec<_>>().join(" ");
    ensure!(!stem.is_empty(), "Canonical title needs letters or numbers");
    let name = format!("{stem} [{id}]");
    ensure!(
        lifecycle::safe_component(&name),
        "Invalid portable folder name"
    );
    let mut manifest = json!({"schemaVersion":1,"omniListId":id});
    if !aliases.is_empty() {
        manifest["providerAliases"] = json!(aliases);
    }
    Ok(
        json!({"wrapperName":name,"manifestFile":"omnilist.json","manifest":manifest,"changesApplied":false}),
    )
}
