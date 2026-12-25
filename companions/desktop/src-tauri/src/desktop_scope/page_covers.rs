//! Archived covers belong to the OmniList game ID, never an installation or a
//! suggested thread. A disposable per-profile cache has its own SQLite writer
//! so a scan or a failed sync cannot block existing covers.
use super::*;
use crate::local_thumbnail;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::blocking::Client;
use rusqlite::OpenFlags;
use std::sync::OnceLock;

const MAX_ROWS: usize = 16;
const MAX_JPEGS: usize = 3;

struct Page {
    id: String,
    tracking: String,
    signature: String,
    identified: bool,
    known: Option<String>,
    requested: bool,
}
struct Batch {
    pages: Vec<Page>,
    body: Value,
    more: bool,
}

fn cache(home: &Path, create: bool) -> Result<Option<Connection>> {
    let path = home.join("page-thumbnails.sqlite3");
    if path.exists() {
        ordinary(&path)?;
    } else if !create {
        return Ok(None);
    }
    let flags = if create {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(&path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::from_millis(800))?;
    if create {
        crate::database::initialize(&db, &path,
            "CREATE TABLE IF NOT EXISTS preview(
            page TEXT PRIMARY KEY, signature TEXT NOT NULL, revision TEXT,
            source TEXT, data TEXT, due INTEGER NOT NULL, need INTEGER NOT NULL)",
        )?;
    }
    Ok(Some(db))
}

fn revision(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Library {
    pub(crate) fn page_artwork(&self, media: &str) -> Result<Option<(String, String)>> {
        if !self.scoped {
            return Ok(None);
        }
        let entity: Option<String> = self
            .db
            .query_row(
                "SELECT entity FROM desktop_account_media WHERE media=?",
                [media],
                |r| r.get(0),
            )
            .optional()?;
        let Some(entity) = entity else {
            return Ok(None);
        };
        let Some(db) = cache(&self.home, false)? else {
            return Ok(None);
        };
        Ok(db
            .query_row(
                "SELECT data,source FROM preview WHERE page=? AND data IS NOT NULL",
                [entity],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    fn next_pages(&self, db: &Connection, origin: &str, owner: &str) -> Result<Vec<Page>> {
        let mut entries = self.db.prepare_cached(
            "SELECT d.entity,d.media,c.resource,
                    coalesce(json_extract(c.value,'$.media.workState'),''),
                    coalesce(json_extract(c.value,'$.media.revision'),0),
                    coalesce(json_extract(c.value,'$.verifiedProviders'),'[]')
             FROM companion_change c JOIN desktop_account_media d
               ON d.entity=json_extract(c.value,'$.media.id')
             WHERE c.kind='tracking' AND c.value!='null' AND c.origin=? AND c.account=?
               AND coalesce(json_extract(c.value,'$.media.provisional'),0)=0
             ORDER BY d.entity,d.media",
        )?;
        let mut cache_rows = db.prepare("SELECT page,signature,revision,due,need FROM preview")?;
        let cache = cache_rows
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, bool>(4)?,
                    ),
                ))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        let mut by_id = BTreeMap::<String, Page>::new();
        let mut conflict = BTreeSet::new();
        let now = requests::now();
        let mut rows = entries.query(params![origin, owner])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let tracking: String = row.get(2)?;
            if catalog::entity_id(&id).is_err() || catalog::entity_id(&tracking).is_err() {
                continue;
            }
            let state: String = row.get(3)?;
            let rev: i64 = row.get(4)?;
            let providers: String = row.get(5)?;
            let signature = format!("{tracking}:{state}:{rev}:{providers}");
            let saved = cache.get(&id);
            let current = saved.filter(|(sig, _, _, _)| sig == &signature);
            if current.is_some_and(|(_, _, due, _)| *due > now) {
                continue;
            }
            let p = Page {
                id: id.clone(),
                tracking,
                signature,
                identified: state == "identified" || providers != "[]",
                known: saved
                    .and_then(|(_, v, _, _)| v.clone())
                    .filter(|s| revision(s)),
                requested: current.is_some_and(|(_, _, _, need)| *need),
            };
            if let Some(first) = by_id.get(&id) {
                if first.tracking != p.tracking {
                    conflict.insert(id);
                }
            } else {
                by_id.insert(id, p);
            }
        }
        let mut pages = by_id
            .into_values()
            .filter(|p| !conflict.contains(&p.id))
            .collect::<Vec<_>>();
        pages.sort_by_key(|row| (!row.identified, row.known.is_some(), row.requested));
        Ok(pages)
    }

    fn supply_package(
        &self,
        page: &Page,
        no_f95_account: bool,
        origin: &str,
        owner: &str,
    ) -> Result<Option<String>> {
        if page.identified || !page.requested || organization::scanning(&self.home) {
            return Ok(None);
        }
        // For multiple locations require a single chosen primary. Do not draw
        // evidence from a different game, a disconnected root or an old scan.
        let mut q=self.db.prepare(
            "SELECT i.id,i.path,i.root,i.title,i.launcher,o.details,i.id IS a.installation,s.state,d.media
             FROM desktop_account_media d JOIN desktop_enrollment e ON e.media=d.media
             JOIN installation i ON i.media_id=d.media JOIN observation o ON o.installation=i.id
             JOIN scan_state s ON s.path=i.root LEFT JOIN active_installation a ON a.media=d.media
             WHERE d.entity=? AND e.entity=? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM embedded_copy r WHERE r.installation=i.id)
             ORDER BY 7 DESC LIMIT 2")?;
        let mut rows = q.query(params![page.id, page.tracking])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        if row.get::<_, String>(7)? != "complete" {
            return Ok(None);
        }
        let id: String = row.get(0)?;
        let path: String = row.get(1)?;
        let root: String = row.get(2)?;
        let title: String = row.get(3)?;
        let launcher: Option<String> = row.get(4)?;
        let details: Value = serde_json::from_str(&row.get::<_, String>(5)?)?;
        let primary: bool = row.get(6)?;
        let media: String = row.get(8)?;
        if let Some(other) = rows.next()? {
            if !primary || other.get::<_, bool>(6)? {
                return Ok(None);
            }
        }
        drop(rows);
        drop(q);
        let (thread, reason) = self.f95_entry(&id, &path, &title, launcher.as_deref(), &details)?;
        let mut ids = self.strings(
            "SELECT CASE WHEN upper(provider)='F95' THEN external_id ELSE upper(provider)||':'||external_id END
             FROM provider_ref WHERE media_id=? AND domain='GAME'", [&media],
        )?;
        if let Some(thread) = thread {
            let Some(id) = thread["id"].as_str() else {
                return Ok(None);
            };
            ids.push(id.to_owned());
        }
        // An explicitly missing ID can fall through to the package. An
        // unanswered, conflicting or rate-limited lookup never can.
        if let [id] = ids.as_slice() {
            let missing = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_link_attempt WHERE origin=? AND account=?
                 AND identity=? AND state='no-match' AND expected IS NULL)",
                params![origin, owner, id],
                |r| r.get::<_, bool>(0),
            )?;
            if !missing {
                return Ok(None);
            }
        } else if !ids.is_empty()
            || reason == "not_searched" && !no_f95_account
            || !matches!(
                reason.as_str(),
                Some(
                    "no_title_candidate"
                        | "missing_file_title"
                        | "different_named_part"
                        | "forum_suggestions"
                        | "competing_threads"
                        | "not_searched"
                )
            )
        {
            return Ok(None);
        }
        let Some(fingerprint) = details["fingerprint"].as_str().filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        if !self.package_unchanged(&id, fingerprint, &details["fileIdentity"], None)? {
            return Ok(None);
        }
        Ok(local_thumbnail::package_jpeg(
            Path::new(&path),
            Path::new(&root),
            details["engine"].as_str().unwrap_or_default(),
        ))
    }

    fn prepare_thumbnails(&self, origin: &str, owner: &str, no_f95_account: bool) -> Result<Batch> {
        let db = cache(&self.home, true)?.unwrap();
        let mut pages = self.next_pages(&db, origin, owner)?;
        let scanning = organization::scanning(&self.home);
        // Do not repeatedly ask for an upload while the scanner owns a root.
        if scanning {
            pages.retain(|page| !page.requested || page.identified);
        }
        let mut payload = Vec::new();
        let mut selected = Vec::new();
        let mut supplies = 0;
        let mut more = false;
        for (index, page) in pages.into_iter().enumerate() {
            if index >= MAX_ROWS || supplies >= MAX_JPEGS {
                more = true;
                break;
            }
            let mut item = json!({"mediaId":page.id,"trackingId":page.tracking});
            if let Some(value) = &page.known {
                item["known"] = json!(value);
            }
            if page.requested && !page.identified {
                if let Some(jpeg) = self
                    .supply_package(&page, no_f95_account, origin, owner)
                    .unwrap_or_default()
                {
                    item["package"] = json!(jpeg);
                    supplies += 1;
                } else {
                    // No eligible art. Avoid a second request that could
                    // only repeat the Website's needs-package answer.
                    db.execute(
                        "UPDATE preview SET need=0,due=? WHERE page=?",
                        params![
                            requests::now() + if no_f95_account { 1800 } else { 300 },
                            page.id
                        ],
                    )?;
                    continue;
                }
            }
            payload.push(item);
            selected.push(page);
        }
        Ok(Batch {
            pages: selected,
            body: json!({"rows":payload}),
            more,
        })
    }
}

fn jpeg_data(value: &Value) -> Result<String> {
    let text = value
        .as_str()
        .filter(|s| s.len() <= 88_000)
        .context("Missing page preview")?;
    let bytes = STANDARD.decode(text)?;
    ensure!(
        bytes.len() <= 64 * 1024 && bytes.starts_with(&[255, 216, 255]),
        "Invalid page thumbnail"
    );
    let reader =
        image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Jpeg);
    let (w, h) = reader.into_dimensions()?;
    ensure!(
        (1..=480).contains(&w) && (1..=300).contains(&h),
        "Unexpected thumbnail dimensions"
    );
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)?;
    Ok(format!("data:image/jpeg;base64,{text}"))
}

fn save(home: &Path, owner: &str, batch: Batch, result: &Value) -> Result<Value> {
    let records = result["rows"]
        .as_array()
        .context("Missing page thumbnails")?;
    ensure!(
        result["revision"] == 1 && result["ownerId"] == owner && records.len() == batch.pages.len(),
        "Thumbnail reply does not match the active account"
    );
    // Check image size and decode outside the thumbnail writer.
    let validated = records.iter().map(|row| {
        if row["state"]=="ready"{ jpeg_data(&row["jpeg"]).map(Some) } else {Ok(None)}
    }).collect::<Result<Vec<_>>>()?;
    let db = cache(home, true)?.unwrap();
    let mut more = batch.more;
    let mut changed = Vec::new();
    let tx = crate::database::writer(&db,"cover")?;
    for ((page, row), data) in batch.pages.iter().zip(records).zip(validated) {
        ensure!(row["mediaId"] == page.id, "Unexpected OmniList game page");
        let state = row["state"].as_str().unwrap_or_default();
        let mut need = false;
        let now = requests::now();
        let due = match state {
            "ready" | "unchanged" => {
                let source = row["source"].as_str().unwrap_or_default();
                let hash = row["revision"].as_str().unwrap_or_default();
                ensure!(
                    revision(hash) && matches!(source, "package" | "F95" | "VNDB"),
                    "Invalid thumbnail source"
                );
                if state == "unchanged" {
                    ensure!(
                        page.known.as_deref() == Some(hash),
                        "Unexpected thumbnail revision"
                    );
                } else {
                    let data = data.context("The thumbnail is missing")?;
                    tx.execute("INSERT OR REPLACE INTO preview(page,signature,revision,source,data,due,need) VALUES(?,?,?,?,?,0,0)",
                        params![page.id,page.signature,hash,source,data])?;
                    changed.push(&page.id);
                }
                now + if source == "package" { 1800 } else { 6 * 3600 }
            }
            "pending" => now + 90,
            "unavailable" | "missing" | "needs-package" => {
                if state == "needs-package" && !page.identified && !page.requested {
                    need = true;
                    more = true;
                }
                if state=="unavailable" || page.identified && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM preview WHERE page=? AND source='package')",[&page.id],|r|r.get::<_,bool>(0))? {
                    tx.execute("DELETE FROM preview WHERE page=?",[&page.id])?;
                    if page.known.is_some() {changed.push(&page.id);}
                }
                if need {
                    0
                } else {
                    now + if state == "unavailable" { 120 } else { 1800 }
                }
            }
            _ => anyhow::bail!("Unexpected thumbnail result"),
        };
        tx.execute("INSERT INTO preview(page,signature,due,need) VALUES(?,?,?,?)
             ON CONFLICT(page) DO UPDATE SET signature=excluded.signature,due=excluded.due,need=excluded.need",
             params![page.id,page.signature,due,need])?;
    }
    tx.commit()?;
    Ok(json!({"saved":changed.len(),"pages":changed,"threads":[],"more":more}))
}

// Hold the session mutex only to validate the generation and authorize the
// request. Neither game files nor the network wait should block normal sync.
pub(super) fn warm(base: &Path, generation: &str, no_f95_account: bool) -> Result<Option<Value>> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if CLIENT.get().is_none() {
        let _ = CLIENT.set(catalog::client()?);
    }
    let client = CLIENT.get().unwrap();
    let (origin, account_id) = with_f95_profile(base, generation, |lib| {
        let (url, id) =
            catalog::review_scope(&lib.home).context("Connect your OmniList account")?;
        Ok((catalog::origin(&url)?, id))
    })?;
    requests::verify_personal(client, &origin)?;
    let caps = requests::capabilities(client, &origin)?;
    if caps["savedWork"]["gameThumbnails"]["revision"] != 1 {
        return Ok(None);
    }
    let batch = with_f95_profile(base, generation, |library| {
        library.prepare_thumbnails(origin.as_str(), &account_id, no_f95_account)
    })?;
    if batch.pages.is_empty() {
        return Ok(Some(
            json!({"saved":0,"pages":[],"threads":[],"more":batch.more}),
        ));
    }
    let request = {
        let guard = catalog::ACCOUNT.lock().unwrap();
        let account = guard
            .as_ref()
            .filter(|a| {
                a.generation == generation
                    && a.origin == origin
                    && a.id == account_id
                    && !a.access.is_empty()
                    && a.device.as_ref().is_some_and(|device| device.home == base)
            })
            .context("Account changed before requesting game thumbnails")?;
        client
            .post(origin.join("api/companion/v1/game-thumbnails")?)
            .bearer_auth(&account.access)
    };
    let result = catalog::body(request.json(&batch.body).send()?)?;
    with_f95_profile(base, generation, |library| {
        save(&library.home, &account_id, batch, &result)
    })
    .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    const GAME: &str = "111111111111111111111111";
    const TRACKING: &str = "222222222222222222222222";
    fn seed(library: &mut Library) -> Result<()> {
        library.scoped = true;
        library
            .db
            .execute_batch("INSERT INTO media VALUES('one','Game'),('copy','Game')")?;
        for media in ["one", "copy"] {
            library.db.execute(
                "INSERT INTO desktop_account_media VALUES(?,?)",
                params![media, GAME],
            )?;
        }
        library.db.execute(
            "INSERT INTO companion_change VALUES('site','owner','tracking',?,1,?)",
            params![
                TRACKING,
                json!({"media":{"kind":"GAME","id":GAME,"revision":1,"workState":"identified"},
                "verifiedProviders":["VNDB"]})
                .to_string()
            ],
        )?;
        Ok(())
    }

    #[test]
    fn one_api_thumbnail_for_two_copies_during_scan_and_after_restart() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let mut db = Library::open_with_external(folder.path(), None)?;
        seed(&mut db)?;
        let mut second = Library::open_with_external(other.path(), None)?;
        seed(&mut second)?;
        let mut locker = Library::open_with_external(folder.path(), None)?;
        let lock = locker
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let prepare = || db.prepare_thumbnails("site", "owner", false);
        let batch = prepare()?;
        assert_eq!(
            batch.body,
            json!({"rows":[{"mediaId":GAME,"trackingId":TRACKING}]})
        );
        let mut raw = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(320, 180).write_to(&mut raw, image::ImageFormat::Jpeg)?;
        let jpeg = STANDARD.encode(raw.get_ref());
        let response = json!({"revision":1,"ownerId":"owner","rows":[{"state":"ready","mediaId":GAME,
            "source":"VNDB","jpeg":jpeg,"revision":"a".repeat(64)}]});
        assert!(save(&db.home, "foreign", batch, &response).is_err());
        let mut stale = response.clone();
        stale["rows"][0]["mediaId"] = json!(TRACKING);
        assert!(save(&db.home, "owner", prepare()?, &stale).is_err());
        assert_eq!(db.page_artwork("one")?, None);
        assert_eq!(
            save(&db.home, "owner", prepare()?, &response)?["pages"],
            json!([GAME])
        );
        assert!(prepare()?.pages.is_empty());
        assert_eq!(db.page_artwork("one")?, db.page_artwork("copy")?);
        assert_eq!(second.page_artwork("one")?, None);
        lock.commit()?;
        drop(db);
        let mut opened = Library::open_with_external(folder.path(), None)?;
        opened.scoped = true;
        let image = opened.artwork_data("one", true, ArtworkMode::Preview)?;
        assert_eq!(image["source"], "omnilist");
        assert_eq!(image["via"], "VNDB");
        assert_eq!(image["data"], format!("data:image/jpeg;base64,{jpeg}"));
        opened
            .db
            .execute("INSERT INTO artwork VALUES('one','personal')", [])?;
        assert_eq!(
            opened.artwork_data("one", true, ArtworkMode::Preview)?["source"],
            "chosen"
        );
        opened.db.execute(
            "UPDATE desktop_account_media SET entity='another' WHERE media='copy'",
            [],
        )?;
        assert!(opened.page_artwork("copy")?.is_none());
        Ok(())
    }

    #[test]
    fn an_unverified_local_thread_cannot_override_a_bound_page() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Library::open_with_external(dir.path(), None)?;
        seed(&mut db)?;
        db.db.execute_batch(
            "INSERT INTO provider_ref VALUES('GAME','F95','1234','one');
             INSERT INTO f95_thumbnail VALUES('1234','local suggestion',unixepoch())",
        )?;
        assert_eq!(db.f95_media_thread("one")?.as_deref(), Some("1234"));
        assert_eq!(db.f95_artwork("one")?, None);
        Ok(())
    }

    #[test]
    fn invalid_or_repeated_result_does_not_replace_a_game() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Library::open_with_external(dir.path(), None)?;
        seed(&mut db)?;
        let mut result = json!({"ownerId":"owner","revision":1,"rows":[{"state":"ready","mediaId":GAME,
            "source":"F95","revision":"b".repeat(64),"jpeg":"/9j/AAAA"}]});
        let prepare = || db.prepare_thumbnails("site", "owner", false);
        assert!(save(&db.home, "owner", prepare()?, &result).is_err());
        result["rows"][0]["state"] = json!("unchanged");
        assert!(save(&db.home, "owner", prepare()?, &result).is_err());
        result["rows"][0]["state"] = json!("needs-package");
        assert_eq!(save(&db.home, "owner", prepare()?, &result)?["more"], false);
        assert!(prepare()?.pages.is_empty());
        assert!(db
            .prepare_thumbnails("site", "other", false)?
            .pages
            .is_empty());
        Ok(())
    }
}
