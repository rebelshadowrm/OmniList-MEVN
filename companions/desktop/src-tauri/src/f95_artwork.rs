use crate::{f95_discovery::public_thread, Library, Result};
use base64::Engine;
use image::{ImageFormat, ImageReader, Limits};
use reqwest::{blocking::Client, redirect::Policy, Url};
use rusqlite::{params, OptionalExtension};
use std::{
    io::{Cursor, Read},
    sync::OnceLock,
    time::Duration,
};

const MAX_COVER: u64 = 512 * 1024;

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
        .header("Accept", "image/webp,image/png,image/jpeg")
        .send()
        .ok()?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > MAX_COVER)
    {
        return None;
    }
    let mut bytes = Vec::new();
    response.take(MAX_COVER + 1).read_to_end(&mut bytes).ok()?;
    image_data(&bytes)
}

fn image_data(bytes: &[u8]) -> Option<String> {
    if bytes.len() as u64 > MAX_COVER {
        return None;
    }
    let format = image::guess_format(bytes).ok()?;
    let mime = match format {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png => "png",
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
    if !(120..=2048).contains(&picture.width())
        || !(60..=2048).contains(&picture.height())
        || picture.width() > picture.height() * 8
        || picture.height() > picture.width() * 8
    {
        return None;
    }
    Some(format!(
        "data:image/{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

impl Library {
    pub(super) fn f95_artwork(&self, media: &str) -> Result<Option<String>> {
        let Some(thread) = self.f95_media_thread(media)? else {
            return Ok(None);
        };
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
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM f95_thumbnail WHERE thread=? AND data IS NOT NULL AND checked >= unixepoch()-2592000)",
            [thread], |row| row.get(0),
        )?)
    }

    pub(super) fn save_f95_artwork(&self, thread: &str, data: Option<&str>) -> Result<()> {
        anyhow::ensure!(public_thread(thread), "Invalid F95 cover thread");
        self.db.execute(
            "INSERT INTO f95_thumbnail(thread,data,checked) VALUES(?,?,unixepoch())
             ON CONFLICT(thread) DO UPDATE SET data=excluded.data,checked=excluded.checked
             WHERE excluded.data IS NOT NULL OR f95_thumbnail.data IS NULL",
            params![thread, data],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
