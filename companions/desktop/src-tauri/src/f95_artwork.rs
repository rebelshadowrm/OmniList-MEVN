use crate::{f95_discovery::public_thread, organization::with_scan_covers, Library, Result};
use base64::Engine;
use image::{ImageFormat, ImageReader, Limits};
use reqwest::{blocking::Client, redirect::Policy, Url};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Read},
    sync::OnceLock,
    time::Duration,
};

// Bound both the fetched preview and the smaller, reusable library thumbnail.
const MAX_PREVIEW: u64 = 4 * 1024 * 1024;
const MAX_COVER: usize = 512 * 1024;

// Scans own SQLite's writer for an entire root. Keep the small, validated
// previews available to the grid during that window, scoped to the same
// profile as the scan. The scan commits them once its transaction is over.
#[derive(Default)]
pub(super) struct ScanCovers {
    images: BTreeMap<String, Option<String>>,
    bytes: usize,
}

impl ScanCovers {
    fn store(&mut self, thread: &str, data: Option<&str>) -> bool {
        if self.images.get(thread).is_some_and(Option::is_some) {
            return true;
        }
        let bytes = data.map_or(0, str::len);
        if self.images.len() >= 2048 || self.bytes + bytes > 24 * 1024 * 1024 {
            return false;
        }
        self.images.insert(thread.to_owned(), data.map(str::to_owned));
        self.bytes += bytes;
        true
    }

    pub(super) fn flush(self, db: &Connection) -> Result<()> {
        if !self.images.is_empty() {
            let tx = db.unchecked_transaction()?;
            for (id, data) in self.images {
                persist(&tx, &id, data.as_deref())?;
            }
            tx.commit()?;
        }
        Ok(())
    }
}

fn persist(db: &Connection, thread: &str, data: Option<&str>) -> Result<()> {
    db.prepare_cached(
        "INSERT INTO f95_thumbnail(thread,data,checked) VALUES(?,?,unixepoch())
         ON CONFLICT(thread) DO UPDATE SET data=coalesce(excluded.data,f95_thumbnail.data),checked=excluded.checked",
    )?.execute(params![thread, data])?;
    Ok(())
}

fn cover_url(raw: &str) -> Option<Url> {
    if raw.len() > 2048 || raw.chars().any(char::is_whitespace) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("preview.f95zone.to" | "attachments.f95zone.to")
        )
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() != "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

pub(super) fn download(raw: &str) -> Option<String> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    let url = cover_url(raw)?;
    let client = CLIENT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .connect_timeout(Duration::from_secs(4))
                .timeout(Duration::from_secs(10))
                .build()
                .ok()
        })
        .as_ref()?;
    let response = client
        .get(url)
        .header("Accept", "image/webp,image/png,image/jpeg,image/gif")
        .send()
        .ok()?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > MAX_PREVIEW)
    {
        return None;
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_PREVIEW + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    image_data(&bytes)
}

fn image_data(bytes: &[u8]) -> Option<String> {
    if bytes.len() as u64 > MAX_PREVIEW {
        return None;
    }
    // Some attachment URLs end in .png but contain a still AVIF. WebView2
    // decodes these directly. Validate the container and the color and alpha
    // bitstreams before handing a bounded image to the WebView.
    if bytes.get(4..12) == Some(b"ftypavif") {
        if bytes.len() > MAX_COVER {
            return None;
        }
        let avif = avif_parse::AvifData::from_reader(&mut Cursor::new(bytes)).ok()?;
        let main = avif.primary_item_metadata().ok()?;
        let w = main.max_frame_width.get();
        let h = main.max_frame_height.get();
        if !main.still_picture || !cover_dimensions(w, h) {
            return None;
        }
        if let Some(alpha) = avif.alpha_item_metadata().ok()? {
            if !alpha.still_picture || alpha.max_frame_width.get() != w || alpha.max_frame_height.get() != h {
                return None;
            }
        }
        return Some(format!("data:image/avif;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)));
    }
    let format = image::guess_format(bytes).ok()?;
    let mime = match format {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png | ImageFormat::Gif => "png",
        ImageFormat::WebP => "webp",
        _ => return None,
    };
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(24 * 1024 * 1024);
    reader.limits(limits);
    let picture = reader.decode().ok()?;
    if !cover_dimensions(picture.width(), picture.height()) {
        return None;
    }
    // Decode one frame. Keep large files and animated payloads out of SQLite
    // and the WebView. A 448 by 280 RGBA image fits the existing thumbnail cap.
    let mut thumbnail = Cursor::new(Vec::new());
    let (mime, data) = if format == ImageFormat::Gif || bytes.len() > MAX_COVER {
        let still = picture.thumbnail(448, 280).into_rgba8();
        still.write_to(&mut thumbnail, ImageFormat::Png).ok()?;
        ("png", thumbnail.get_ref().as_slice())
    } else {
        (mime, bytes)
    };
    (data.len() <= MAX_COVER).then(|| {
        format!(
            "data:image/{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(data)
        )
    })
}

fn cover_dimensions(w: u32, h: u32) -> bool {
    (120..=2048).contains(&w) && (60..=2048).contains(&h) && w <= h * 8 && h <= w * 8
}

impl Library {
    // Artwork may also come from a verified account game added on another
    // device. A suggestion must never replace that game's provider identity.
    pub(super) fn account_cover_threads(
        &self,
        media: Option<&str>,
    ) -> Result<Vec<(String, String, String)>> {
        let Some((origin, owner)) = crate::catalog::review_scope(&self.home) else {
            return Ok(Vec::new());
        };
        self.cover_threads_for(&origin, &owner, media)
    }

    pub(super) fn cover_threads_for(
        &self,
        origin: &str,
        owner: &str,
        media: Option<&str>,
    ) -> Result<Vec<(String, String, String)>> {
        // A visible card usually has an enrollment. Use its tracking ID only
        // when the account and the current page binding also agree. An older
        // binding or an account-only card still uses the full identity lookup.
        if let Some(key) = media {
            let row: Option<String> = self.db.query_row(
                "SELECT c.value FROM desktop_enrollment e
                 JOIN desktop_account_media d ON d.media=e.media
                 JOIN companion_change c ON c.resource=e.entity AND c.kind='tracking'
                   AND c.origin=?1 AND c.account=?2 AND c.value!='null'
                   AND json_extract(c.value,'$.media.id')=d.entity WHERE e.media=?3",
                params![origin,owner,key], |r| r.get(0),
            ).optional()?;
            if let Some(data) = row {
                return cover_refs(key, &data);
            }
        }
        let mut query = self.db.prepare(
            "SELECT d.media,c.value FROM desktop_account_media d JOIN companion_change c
             ON c.kind='tracking' AND c.value!='null' AND c.origin=?1 AND c.account=?2
             AND json_extract(c.value,'$.media.id')=d.entity WHERE (?3 IS NULL OR d.media=?3)",
        )?;
        let rows = query.query_map(params![origin, owner, media], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut found = Vec::new();
        for row in rows {
            let (key, data) = row?;
            found.extend(cover_refs(&key, &data)?);
        }
        Ok(found)
    }

    // The search worker already cached the public URLs. Fill only current,
    // unambiguous IDs, including matches made before automatic covers existed.
    // Never repeat a search, send cookies or pass a URL from the renderer.
    pub(super) fn cached_f95_covers(&self, retry_attachments: bool) -> Result<Vec<(String, String)>> {
        let file = self.home.join("f95-catalogue.sqlite3");
        if !file.is_file() || crate::ordinary(&file).is_err() {
            return Ok(Vec::new());
        }
        let catalog = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut lookup = catalog.prepare(
            "SELECT json_extract(metadata,'$.cover') FROM listing WHERE thread=?
             AND seen>=unixepoch()-604800 AND json_type(metadata,'$.cover')='text' ORDER BY seen DESC LIMIT 4")?;
        // An older app stored an empty result for AVIF. On the first batch
        // only, retry recent misses from the attachments host. Never discard
        // a good cached image or retry unrelated failures in the same run.
        let retry: BTreeSet<_> = if retry_attachments {
            self.strings("SELECT thread FROM f95_thumbnail WHERE data IS NULL
                AND checked >= unixepoch()-86400", [])?.into_iter().collect()
        } else {
            BTreeSet::new()
        };
        let mut batch = Vec::new();
        for work in self.pending_covers(&retry)? {
            let rows = lookup.query_map([&work.thread], |r| r.get::<_, String>(0))?;
            for row in rows {
                let url = row?;
                let Some(parsed) = cover_url(&url) else { continue };
                if retry.contains(&work.thread) && parsed.host_str() != Some("attachments.f95zone.to") {
                    continue;
                }
                batch.push((work.thread, url));
                break;
            }
            if batch.len() >= 12 {
                break;
            }
        }
        Ok(batch)
    }

    // A local confirmation can illustrate a page awaiting details on this
    // device. It cannot change the page, override a verified source or turn
    // a filename suggestion into provider verification.
    fn local_cover_for_pending_page(&self, media: &str, origin: &str, owner: &str) -> Result<Option<String>> {
        let mut page = self.db.prepare(
            "SELECT c.value FROM desktop_account_media d JOIN companion_change c
             ON c.kind='tracking' AND c.value!='null' AND c.origin=?1 AND c.account=?2
             AND json_extract(c.value,'$.media.id')=d.entity WHERE d.media=?3 LIMIT 2")?;
        let mut current = page.query(params![origin,owner,media])?;
        let Some(row) = current.next()? else { return Ok(None) };
        let value: serde_json::Value = serde_json::from_str(&row.get::<_,String>(0)?)?;
        if current.next()?.is_some() || value["media"]["workState"] != "details-under-review"
            || value["verifiedProviders"].as_array().is_some_and(|v| !v.is_empty())
            || crate::companion::verified_game_refs(&value).next().is_some() {
            return Ok(None);
        }
        let mut copies = self.db.prepare_cached(
            "SELECT i.id,i.path,i.title,i.launcher,o.details FROM installation i
             JOIN observation o ON o.installation=i.id WHERE i.media_id=? AND i.available=1
             AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
             AND NOT EXISTS(SELECT 1 FROM removed_installation x WHERE x.installation=i.id)")?;
        let mut rows = copies.query([media])?;
        let mut thread = None;
        let mut confirmed = false;
        while let Some(row) = rows.next()? {
            let (work, reason) = self.f95_entry(&row.get::<_,String>(0)?, &row.get::<_,String>(1)?,
                &row.get::<_,String>(2)?, row.get::<_,Option<String>>(3)?.as_deref(),
                &serde_json::from_str(&row.get::<_,String>(4)?)?)?;
            let Some(work) = work else { continue };
            let Some(id) = work["id"].as_str().filter(|s| public_thread(s)) else {return Ok(None)};
            if thread.as_deref().is_some_and(|other| other != id) {return Ok(None)}
            thread = Some(id.to_owned());
            confirmed |= matches!(reason.as_str(), Some("confirmed_thread" | "bundled_thread"));
        }
        Ok(thread.filter(|_| confirmed))
    }

    pub(super) fn f95_artwork(&self, media: &str) -> Result<Option<String>> {
        let verified = if self.scoped {
            self.account_cover_threads(Some(media))?
        } else {
            Vec::new()
        };
        let thread = match verified.as_slice() {
            [(_, id, _)] => Some(id.clone()),
            [] if self.scoped && self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM desktop_account_media WHERE media=?)",
                [media], |row| row.get::<_, bool>(0),
            )? => match crate::catalog::review_scope(&self.home) {
                Some((origin,owner)) => self.local_cover_for_pending_page(media, &origin, &owner)?,
                None => None,
            },
            [] => self.f95_cover_hint(media)?,
            _ => None,
        };
        let Some(thread) = thread else {
            return Ok(None);
        };
        if let Some(Some(data)) = with_scan_covers(&self.home, |covers| covers.images.get(&thread).cloned().flatten()) {
            return Ok(Some(data));
        }
        Ok(self
            .db
            .query_row(
                "SELECT data FROM f95_thumbnail WHERE thread=? AND data IS NOT NULL",
                [thread],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub(super) fn fresh_f95_artwork(&self, thread: &str) -> Result<bool> {
        if with_scan_covers(&self.home, |covers| covers.images.get(thread).is_some_and(Option::is_some)) == Some(true) {
            return Ok(true);
        }
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM f95_thumbnail WHERE thread=? AND data IS NOT NULL AND checked >= unixepoch()-2592000)",
            [thread], |row| row.get(0),
        )?)
    }

    pub(super) fn save_f95_artwork(&self, thread: &str, data: Option<&str>) -> Result<()> {
        anyhow::ensure!(public_thread(thread), "Invalid F95 cover thread");
        if with_scan_covers(&self.home, |covers| covers.store(thread, data)) == Some(true) {
            return Ok(());
        }
        persist(&self.db, thread, data)
    }

    pub(super) fn staged_cover_ids(&self) -> BTreeSet<String> {
        with_scan_covers(&self.home, |covers| covers.images.keys().cloned().collect()).unwrap_or_default()
    }
}

fn cover_refs(key: &str, data: &str) -> Result<Vec<(String, String, String)>> {
    let value: serde_json::Value = serde_json::from_str(data)?;
    let title = value["media"]["title"].as_str().unwrap_or_default();
    let ids: BTreeSet<_> = crate::companion::verified_game_refs(&value)
        .filter(|(p, id)| p == "F95" && public_thread(id))
        .map(|(_, id)| id).collect();
    Ok(ids.into_iter().map(|id| (key.to_owned(), id, title.to_owned())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pending_cover_requires_a_current_confirmation_and_the_right_page() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let library = Library::open_with_external(temp.path(), None)?;
        library.db.execute_batch("INSERT INTO media VALUES ('a','A');
            INSERT INTO installation VALUES ('i','a','test',NULL,'A',NULL,NULL,1);
            INSERT INTO observation VALUES ('i','{}');
            INSERT INTO desktop_account_media VALUES ('a','first');
            INSERT INTO companion_change VALUES ('site','owner','tracking','record',1,
                '{\"media\":{\"id\":\"first\",\"workState\":\"details-under-review\"}}')")?;
        let key = crate::f95_discovery::key("test","A",None,&json!({}))?;
        library.db.execute("INSERT INTO f95_lookup VALUES('i',?,?)",
            params![key, json!({"thread":{"id":"42"},"reason":"filename_match"}).to_string()])?;
        let pick = |owner| library.local_cover_for_pending_page("a", "site", owner);
        assert_eq!(pick("owner")?,None);
        library.db.execute("INSERT INTO f95_confirmation VALUES('i',?,?)",params![key,json!({"id":"42"}).to_string()])?;
        assert_eq!(pick("owner")?.as_deref(),Some("42"));
        assert_eq!(pick("other")?,None);
        library.db.execute("UPDATE companion_change SET value=json_set(value,'$.verifiedProviders',json_array('VNDB'))",[])?;
        assert_eq!(pick("owner")?,None);
        library.db.execute("UPDATE companion_change SET value=json_remove(value,'$.verifiedProviders')",[])?;
        library.db.execute("UPDATE installation SET path='changed'",[])?;
        assert_eq!(pick("owner")?,None);
        Ok(())
    }

    #[test]
    fn verified_threads_are_first_and_ambiguous_accounts_do_not_fall_back_to_suggestions() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let library = Library::open_with_external(dir.path(), None)?;
        library.db.execute_batch("INSERT INTO media VALUES ('a','A'),('b','B'),('c','C');
            INSERT INTO provider_ref VALUES('GAME','F95','11','a'),('GAME','F95','12','b'),('GAME','F95','13','c')")?;
        let account = [("b","999"),("c","98"),("c","97"),("copy","999")].map(
            |(key, thread)| (key.to_string(),thread.to_string(),"Confirmed".to_string()));
        let order = library.cover_candidates(&BTreeSet::new(),account.to_vec())?;
        assert_eq!(order.iter().map(|item| item.thread.as_str()).collect::<Vec<_>>(),["999","11"]);
        Ok(())
    }

    #[test]
    fn covers_are_visible_with_the_scanner_holding_the_writer_then_survive_restart() -> Result<()> {
        let profile = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let mut scanner = Library::open_with_external(profile.path(), None)?;
        let foreign = Library::open_with_external(other.path(), None)?;
        for db in [&scanner.db,&foreign.db] {
            db.execute_batch("INSERT INTO media VALUES ('local','Sample');
                INSERT INTO provider_ref VALUES('GAME','F95','99','local')")?;
        }
        let job = crate::organization::ScanJob::begin(&scanner)?;
        let lock = scanner.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let worker = Library::open_with_external(profile.path(), None)?;
        worker.db.busy_timeout(Duration::ZERO)?;
        let card = Library::open_with_external(profile.path(), None)?;
        assert_eq!(worker.f95_cover_queue()?.len(),1);
        worker.save_f95_artwork("99",Some("preview"))?;
        worker.save_f95_artwork("99",None)?;
        assert!(worker.fresh_f95_artwork("99")?);
        assert!(worker.f95_cover_queue()?.is_empty());
        assert_eq!(card.f95_artwork("local")?.as_deref(),Some("preview"));
        assert!(foreign.f95_artwork("local")?.is_none());
        assert_eq!(card.db.query_row("SELECT COUNT(*) FROM f95_thumbnail",[],|r|r.get::<_,u32>(0))?,0);
        lock.commit()?;
        job.finish(&scanner.db)?;
        assert!(card.staged_cover_ids().is_empty());
        let reopened = Library::open_with_external(profile.path(), None)?;
        assert_eq!(reopened.f95_artwork("local")?.as_deref(),Some("preview"));
        Ok(())
    }

    #[test]
    fn still_avif_is_bounded_and_not_inferred_from_the_file_extension() {
        // 160x90 solid-color AVIF, with no external requests or account data.
        let encoded = "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAhAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAACgAAAAWgAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAApbWRhdAoGGB2n7LQBMhcSAAAAFAAEAcV6WtKvk35Omt+Zz/rMsA==";
        let data = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        assert_eq!(image_data(&data), Some(format!("data:image/avif;base64,{encoded}")));
        assert!(image_data(&data[..20]).is_none());
        let mut oversized = data;
        oversized.resize(MAX_COVER + 1, 0);
        assert!(image_data(&oversized).is_none());
        assert!(!cover_dimensions(4096, 512));
        assert!(!cover_dimensions(120, 10));
        assert!(!cover_dimensions(1600, 70));
    }

    #[test]
    fn cover_lookup_checks_owner_and_current_page_before_reusing_an_enrollment() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let library = Library::open_with_external(temp.path(), None)?;
        library.db.execute_batch("INSERT INTO media VALUES ('a','A'), ('b','B');
            INSERT INTO desktop_account_media VALUES ('a','first'), ('b','second');
            INSERT INTO desktop_enrollment VALUES ('a','link');")?;
        for (account,resource,page,thread) in [
            ("one","link","first","42"), ("two","link","first","89"), ("one","other","second","63")
        ] {
            let value = json!({"media":{"id":page,"workState":"identified","title":"Game",
                "externalRefs":[{"provider":"F95","domain":"GAME","externalId":thread}]},
                "sourceClaims":[{"provider":"F95","verification":"verified","externalId":thread}]});
            library.db.execute("INSERT INTO companion_change VALUES ('site',?,'tracking',?,1,?)",
                params![account,resource,value.to_string()])?;
        }
        let threads = |account: &str, media: &str| -> Result<Vec<String>> {
            Ok(library.cover_threads_for("site",account,Some(media))?
                .into_iter().map(|(_,id,_)|id).collect())
        };
        assert_eq!(threads("one","a")?, ["42"]);
        assert_eq!(threads("two","a")?, ["89"]);
        assert!(threads("two","b")?.is_empty());
        assert_eq!(threads("one","b")?, ["63"]);
        library.db.execute("UPDATE desktop_account_media SET entity='second' WHERE media='a'", [])?;
        assert_eq!(threads("one","a")?, ["63"]);
        library.db.execute("UPDATE companion_change SET value='null' WHERE account='one' AND resource='other'", [])?;
        assert!(threads("one","a")?.is_empty());
        Ok(())
    }

    #[test]
    fn retry_only_recent_missing_attachment_covers_and_keep_existing_images() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let library = Library::open_with_external(temp.path(), None)?;
        let catalogue = Connection::open(temp.path().join("f95-catalogue.sqlite3"))?;
        catalogue.execute_batch("CREATE TABLE listing(thread TEXT,metadata TEXT,seen INTEGER);")?;
        for (id,host) in [("11","attachments"),("12","preview"),("13","attachments")] {
            library.db.execute("INSERT INTO media VALUES (?, 'Sample')",[id])?;
            library.db.execute("INSERT INTO provider_ref VALUES('GAME','F95',?,?)",[id,id])?;
            let url = format!("https://{host}.f95zone.to/cover.png");
            catalogue.execute("INSERT INTO listing VALUES (?,?,unixepoch())",params![id,json!({"cover":url}).to_string()])?;
            library.save_f95_artwork(id,(id=="13").then_some("stored"))?;
        }
        assert!(library.cached_f95_covers(false)?.is_empty());
        assert_eq!(library.cached_f95_covers(true)?, [("11".to_owned(),"https://attachments.f95zone.to/cover.png".to_owned())]);
        assert_eq!(library.f95_artwork("13")?.as_deref(),Some("stored"));
        Ok(())
    }

    #[test]
    fn gif_and_large_previews_become_small_still_thumbnails() {
        let check = |bytes: &[u8]| {
            let result = image_data(bytes).expect("usable cover");
            let image = base64::engine::general_purpose::STANDARD
                .decode(result.strip_prefix("data:image/png;base64,").unwrap())
                .unwrap();
            assert!(image.len() <= MAX_COVER);
            let still = image::load_from_memory(&image).unwrap();
            assert!(still.width() <= 448 && still.height() <= 280);
        };
        let mut gif = Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(320, 160, image::Rgba([80, 10, 40, 255]))
            .write_to(&mut gif, ImageFormat::Gif)
            .unwrap();
        check(gif.get_ref());
        let mut png = Cursor::new(Vec::new());
        let mut seed = 1u32;
        let large = image::RgbImage::from_fn(800, 450, |_, _| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            image::Rgb([seed as u8, (seed >> 8) as u8, (seed >> 16) as u8])
        });
        large.write_to(&mut png, ImageFormat::Png).unwrap();
        assert!(png.get_ref().len() > MAX_COVER);
        check(png.get_ref());
        assert!(image_data(&vec![0; MAX_PREVIEW as usize + 1]).is_none());
        assert!(image_data(b"GIF89a").is_none());
    }

    #[test]
    fn accepts_only_known_cover_hosts_and_rejects_invalid_images() {
        assert!(cover_url("https://preview.f95zone.to/2023/12/cover.webp").is_some());
        for rejected in [
            "https://preview.f95zone.to.example.org/cover.webp",
            "https://f95zone.to/threads/42/",
            "https://preview.f95zone.to/cover.webp?private=1",
            "https://login@attachments.f95zone.to/cover.webp",
            "https://attachments.f95zone.to:8443/cover.webp",
            "http://preview.f95zone.to/cover.webp",
        ] {
            assert!(cover_url(rejected).is_none());
        }
        assert!(image_data(b"<!doctype html><html>Not an image</html>").is_none());
    }
}
