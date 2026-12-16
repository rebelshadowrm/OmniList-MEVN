use super::*;
use reqwest::{
    blocking::{Client, Response},
    Url,
};
use std::{io::Read, sync::Mutex};

pub(super) struct Account {
    pub(super) origin: Url,
    pub(super) access: String,
    pub(super) refresh: String,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) generation: String,
    pub(super) device: Option<device_link::Session>,
}
pub(super) static ACCOUNT: Mutex<Option<Account>> = Mutex::new(None);

pub(super) fn review_scope(home: &Path) -> Option<(String, String)> {
    let account = ACCOUNT.lock().unwrap();
    let account = account.as_ref()?;
    (!account.access.is_empty()
        && account
            .device
            .as_ref()
            .is_some_and(|s| desktop_scope::session_home(account, &s.home, home)))
    .then(|| (account.origin.to_string(), account.id.clone()))
}

pub(super) fn origin(value: &str) -> Result<Url> {
    let url = Url::parse(value)?;
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/",
        "Enter the OmniList server origin"
    );
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
        "Use an HTTPS OmniList server"
    );
    Ok(url)
}
pub(super) fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(20))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}
pub(super) fn body(response: Response) -> Result<Value> {
    let status = response.status();
    ensure!(status.is_success(), "OmniList returned HTTP {status}");
    response_json(response)
}
pub(super) fn response_json(response: Response) -> Result<Value> {
    let mut buffer = vec![];
    response
        .take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut buffer)?;
    ensure!(
        buffer.len() <= 2 * 1024 * 1024,
        "OmniList response exceeded the size limit"
    );
    Ok(serde_json::from_slice(&buffer)?)
}
pub(super) fn entity_id(value: &str) -> Result<&str> {
    ensure!(
        value.len() == 24 && value.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid OmniList entity ID"
    );
    Ok(value)
}
pub(super) fn with_account<T>(
    home: &Path,
    action: impl FnOnce(&Client, &mut Account) -> Result<T>,
) -> Result<T> {
    let mut account = ACCOUNT.lock().unwrap();
    let account = account
        .as_mut()
        .filter(|account| {
            !account.access.is_empty()
                && account
                    .device
                    .as_ref()
                    .is_none_or(|session| desktop_scope::session_home(account, &session.home, home))
        })
        .context("Connect your OmniList account first")?;
    action(&client()?, account)
}
pub(super) fn authenticated(
    client: &Client,
    account: &mut Account,
    send: impl Fn(&Client, &Account) -> Result<Response>,
) -> Result<Value> {
    let mut response = send(client, account)?;
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        if account.device.is_some() {
            device_link::renew(client, account)?;
            return body(send(client, account)?);
        }
        let refreshed = body(
            client
                .post(account.origin.join("api/refresh")?)
                .json(&json!({"refreshToken":account.refresh}))
                .send()?,
        )?;
        account.access = refreshed["accessToken"]
            .as_str()
            .context("Reconnect your OmniList account")?
            .to_owned();
        response = send(client, account)?;
    }
    body(response)
}
pub fn search(server: &str, query: &str) -> Result<Value> {
    let query = query.trim();
    ensure!(
        !query.is_empty() && query.len() <= 200,
        "Enter a title of 1 to 200 bytes"
    );
    let url = origin(server)?.join("api/catalog/games/search")?;
    body(
        client()?
            .get(url)
            .query(&[
                ("search", query),
                ("paginated", "true"),
                ("includeAdult", "true"),
            ])
            .send()?,
    )
}
pub fn connect(server: &str, email: String, password: String) -> Result<Value> {
    let mut current = ACCOUNT.lock().unwrap();
    ensure!(
        current
            .as_ref()
            .is_none_or(|account| account.device.is_none()),
        "Sign out of the linked OmniList account first"
    );
    let server = origin(server)?;
    let result = body(
        client()?
            .post(server.join("api/login")?)
            .json(&json!({"email":email,"password":password}))
            .send()?,
    )?;
    let account = Account {
        origin: server,
        access: result["accessToken"]
            .as_str()
            .context("No access token")?
            .to_owned(),
        refresh: result["refreshToken"]
            .as_str()
            .context("No refresh token")?
            .to_owned(),
        id: entity_id(result["user"]["_id"].as_str().context("No account ID")?)?.to_owned(),
        name: String::new(),
        generation: id(),
        device: None,
    };
    *current = Some(account);
    Ok(json!({"user":result["user"]["userName"]}))
}
pub fn disconnect() -> Result<Value> {
    let mut current = ACCOUNT.lock().unwrap();
    ensure!(
        current
            .as_ref()
            .is_none_or(|account| account.device.is_none()),
        "Sign out in the OmniList account panel"
    );
    let account = current.take();
    if let Some(a) = account {
        let _ = client().and_then(|c| {
            Ok(c.delete(a.origin.join("api/logout")?)
                .json(&json!({"refreshToken":a.refresh}))
                .send()?)
        });
    }
    Ok(json!(true))
}
pub(super) fn game_reference<'a>(
    provider: &str,
    external: &'a str,
) -> Option<(&'static str, &'a str)> {
    let (kind, number) = match provider {
        "F95" => ("F95", external),
        "VNDB" => ("VNDB", external.strip_prefix('v')?),
        _ => return None,
    };
    (!number.is_empty()
        && number.len() <= 16
        && !number.starts_with('0')
        && number.bytes().all(|b| b.is_ascii_digit()))
    .then_some((kind, external))
}

pub(super) fn game_references(
    metadata: &Value,
) -> std::collections::BTreeSet<(&'static str, &str)> {
    let refs = metadata["externalRefs"].as_array().into_iter().flatten();
    let sources = metadata["sources"].as_array().into_iter().flatten();
    refs.filter(|row| row["domain"] == "GAME")
        .filter_map(|row| game_reference(row["provider"].as_str()?, row["externalId"].as_str()?))
        .chain(
            sources.filter_map(|row| {
                game_reference(row["source"].as_str()?, row["externalId"].as_str()?)
            }),
        )
        .collect()
}

pub(super) fn game_detail(server: &Url, entity: &str, reviewed: bool) -> Result<Value> {
    entity_id(entity)?;
    let mut endpoint = server.join(&format!("api/catalog/games/{entity}"))?;
    if reviewed {
        endpoint.query_pairs_mut().append_pair("refresh", "false");
    }
    let metadata = body(client()?.get(endpoint).send()?)?;
    ensure!(
        metadata["id"] == entity && metadata["mediaType"] == "GAME",
        "Unexpected catalog identity"
    );
    Ok(metadata)
}

impl Library {
    pub(super) fn catalog_link(
        &mut self,
        server: &str,
        media: &str,
        entity: &str,
    ) -> Result<Value> {
        let server = origin(server)?;
        let metadata = game_detail(&server, entity, false)?;
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM provider_ref WHERE media_id=? AND domain='GAME' AND provider IN ('F95','VNDB')",[media])?;
        tx.execute("DELETE FROM published_release WHERE media=?", [media])?;
        for (provider, id) in game_references(&metadata) {
            let existing: Option<String> = tx.query_row("SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=? AND external_id=?",params![provider,id],|r|r.get(0)).optional()?;
            ensure!(existing.is_none_or(|owner| owner == media), "Provider identity is already linked to a different game. Reconcile those games first.");
            tx.execute(
                "INSERT OR IGNORE INTO provider_ref VALUES('GAME',?,?,?)",
                params![provider, id, media],
            )?;
        }
        for src in metadata["sources"].as_array().into_iter().flatten() {
            if let (Some(provider @ ("VNDB" | "F95")), Some(id)) =
                (src["source"].as_str(), src["externalId"].as_str())
            {
                if let Some(version) = src["metadata"]["currentVersion"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                {
                    tx.execute(
                        "INSERT OR REPLACE INTO published_release VALUES(?,?,?,?,?)",
                        params![
                            media,
                            provider,
                            id,
                            version,
                            src["stale"].as_bool().unwrap_or(true)
                        ],
                    )?;
                }
            }
        }
        tx.execute("INSERT INTO catalog_cache(media,origin,entity,metadata) VALUES(?,?,?,?) ON CONFLICT(media) DO UPDATE SET origin=excluded.origin,entity=excluded.entity,metadata=excluded.metadata,refreshed=CURRENT_TIMESTAMP",params![media,server.as_str(),entity,metadata.to_string()])?;
        tx.commit()?;
        Ok(metadata)
    }
    pub(super) fn follow_source(
        &mut self,
        provider: &str,
        external: &str,
        requested: Option<&str>,
    ) -> Result<Value> {
        let valid = match provider {
            "F95" => !external.is_empty() && external.bytes().all(|n| n.is_ascii_digit()),
            "VNDB" => external
                .strip_prefix('v')
                .is_some_and(|v| !v.is_empty() && v.bytes().all(|n| n.is_ascii_digit())),
            _ => false,
        };
        ensure!(valid && external.len() <= 40, "Invalid provider ID");
        let (server, data) = with_account(&self.home, |client, account| {
            ensure!(
                account.device.is_none(),
                "Use Companion sync for a linked account"
            );
            let data = authenticated(client, account, |c, a| {
                Ok(c.post(a.origin.join("api/catalog/games/import")?)
                    .json(&json!({"source":provider,"externalId":external}))
                    .bearer_auth(&a.access)
                    .send()?)
            })?;
            Ok((account.origin.as_str().to_owned(), data))
        })?;
        let entity = entity_id(
            data["id"]
                .as_str()
                .context("Website returned no game identity")?,
        )?;
        let existing:Option<String>=self.db.query_row("SELECT media FROM catalog_cache WHERE origin=?1 AND entity=?2 UNION SELECT media_id FROM provider_ref WHERE domain='GAME' AND provider=?3 AND external_id=?4 LIMIT 1",params![server,entity,provider,external],|r|r.get(0)).optional()?;
        ensure!(
            requested
                .zip(existing.as_deref())
                .is_none_or(|(wanted, current)| wanted == current),
            "This provider identity belongs to another game. Review grouping first."
        );
        let media = if let Some(media) = requested.or(existing.as_deref()) {
            media.to_owned()
        } else {
            let title = data["title"]["userPreferred"]
                .as_str()
                .context("Website returned no game title")?;
            let new = id();
            self.db
                .execute("INSERT INTO media VALUES(?,?)", params![new, title])?;
            new
        };
        self.catalog_link(&server, &media, entity)?;
        self.db.execute("INSERT INTO progress_record VALUES(?,'unstarted',NULL,1,CURRENT_TIMESTAMP) ON CONFLICT(media) DO UPDATE SET followed=1", [&media])?;
        self.db.execute(
            "DELETE FROM import_queue WHERE provider=? AND external_id=?",
            params![provider, external],
        )?;
        Ok(json!({"media":media}))
    }
    pub(super) fn catalog_artwork(&self, media: &str) -> Result<Value> {
        let metadata: String = self.db.query_row(
            "SELECT metadata FROM catalog_cache WHERE media=?",
            [media],
            |r| r.get(0),
        )?;
        let metadata: Value = serde_json::from_str(&metadata)?;
        let url = Url::parse(
            metadata["coverImage"]["large"]
                .as_str()
                .context("No catalog artwork")?,
        )?;
        ensure!(
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && matches!(
                    url.host_str(),
                    Some("t.vndb.org" | "attachments.f95zone.to" | "f95zone.to")
                ),
            "Artwork host is outside the supported provider endpoints"
        );
        let response = client()?.get(url).send()?.error_for_status()?;
        let mut data = vec![];
        response.take(512 * 1024 + 1).read_to_end(&mut data)?;
        self.cache_artwork(media, &data)
    }
    pub(super) fn catalog_refresh(&mut self, media: &str) -> Result<Value> {
        let (server, entity): (String, String) = self.db.query_row(
            "SELECT origin,entity FROM catalog_cache WHERE media=?1 UNION ALL SELECT origin,entity FROM companion_link WHERE media=?1 LIMIT 1",
            [media],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        self.catalog_link(&server, media, &entity)
    }
    pub(super) fn account(&mut self, media: &str, push: Option<Option<f64>>) -> Result<Value> {
        let (server, entity): (String, String) = self.db.query_row(
            "SELECT origin,entity FROM catalog_cache WHERE media=?",
            [media],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut account = ACCOUNT.lock().unwrap();
        let account = account
            .as_mut()
            .context("Connect your OmniList account first")?;
        ensure!(
            account.device.is_none(),
            "Use Companion sync for a linked account"
        );
        ensure!(
            account.origin.as_str() == server,
            "Connect the account for this game's OmniList server"
        );
        let client = client()?;
        let url = account
            .origin
            .join(&format!("api/library/games/{}", entity_id(&entity)?))?;
        let send = |token: &str| -> Result<Response> {
            let request = if let Some(rating) = push {
                let rating = rating.unwrap_or(0.);
                ensure!(
                    (0.0..=10.0).contains(&rating),
                    "Rating must be from 0 to 10"
                );
                client.put(url.clone()).json(&json!({"rating":rating}))
            } else {
                client.get(url.clone())
            };
            Ok(request.bearer_auth(token).send()?)
        };
        let mut response = send(&account.access)?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            || response.status() == reqwest::StatusCode::FORBIDDEN
        {
            let refreshed = body(
                client
                    .post(account.origin.join("api/refresh")?)
                    .json(&json!({"refreshToken":account.refresh}))
                    .send()?,
            )?;
            account.access = refreshed["accessToken"]
                .as_str()
                .context("Reconnect your OmniList account")?
                .to_owned();
            response = send(&account.access)?;
        }
        let result = body(response)?;
        // Only cache the rating, status, and progress shown by this client.
        let item = json!({"rating":result["rating"],"status":result["status"],"progress":result["progress"]});
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO account_cache VALUES(?,?,?,?)",
            params![server, account.id, entity, item.to_string()],
        )?;
        if let Some(rating) = item["rating"].as_f64() {
            tx.execute("INSERT INTO personal(media_id,rating,status,progress) VALUES(?,?,?,?) ON CONFLICT(media_id) DO UPDATE SET rating=excluded.rating,status=excluded.status,progress=excluded.progress",params![media,rating,item["status"].as_str(),item["progress"].as_f64().map(|x|x.to_string())])?;
        }
        tx.commit()?;
        Ok(item)
    }
}
