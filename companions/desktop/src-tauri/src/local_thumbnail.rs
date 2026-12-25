use crate::{ordinary, renpy_archive, version_audit, Library, Result};
use base64::Engine;
use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader, Limits};
use rusqlite::{params, OptionalExtension};
use std::{
    fs::{self, File},
    io::{Cursor, Read},
    path::{Component, Path},
    sync::Mutex,
};

const MAX_IMAGE: u64 = 16 * 1024 * 1024;
const MAX_ARCHIVES: usize = 10;
const MAX_DIMENSION: u32 = 4096;
const CACHE_VERSION: &str = "1";
const EXTENSIONS: [&str; 4] = ["png", "webp", "jpg", "jpeg"];
const COVERS: [&str; 5] = ["cover", "poster", "key_art", "keyart", "capsule"];
const MENUS: [&str; 6] = [
    "main_menu",
    "mainmenu",
    "title_screen",
    "title-screen",
    "title_screen_bg",
    "title_background",
];
const LOOSE_COVER_DIRS: [&str; 7] = [
    "",
    "game",
    "game/gui",
    "game/images",
    "game/assets",
    "assets",
    "assets/images",
];
const LOOSE_MENU_DIRS: [&str; 7] = [
    "game/gui",
    "game/images/gui",
    "game/gui/menu",
    "game/images",
    "game",
    "",
    "assets",
];
const ARCHIVE_ART_DIRS: [&str; 8] = [
    "",
    "gui",
    "images",
    "images/gui",
    "gui/menu",
    "images/menu",
    "assets",
    "assets/images",
];

// The library grid can request a row of large package images concurrently.
static DECODING: Mutex<()> = Mutex::new(());

struct Thumbnail {
    data: String,
    source: &'static str,
}

fn read_bounded(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || !(1..=limit).contains(&meta.len()) {
        return None;
    }
    ordinary(path).ok()?;
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

fn image_path(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 260
        && !name.contains(['\\', ':'])
        && !name.chars().any(char::is_control)
        && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && Path::new(name)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        && Path::new(name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                EXTENSIONS
                    .iter()
                    .any(|known| known.eq_ignore_ascii_case(ext))
            })
}

fn declared_menu(game: &Path) -> Option<String> {
    let mut found = None;
    for name in ["gui.rpy", "options.rpy"] {
        let Some(bytes) = read_bounded(&game.join(name), 128 * 1024) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let mut delimiter = None;
        for line in text.trim_start_matches('\u{feff}').lines() {
            if version_audit::inside_text(line, &mut delimiter) {
                continue;
            }
            let Some((left, _)) = line.split_once('=') else {
                continue;
            };
            if left.trim() != "define gui.main_menu_background" {
                continue;
            }
            let path = version_audit::declared(line, "define gui.main_menu_background")?;
            if !image_path(&path) || found.as_ref().is_some_and(|before| before != &path) {
                return None;
            }
            found = Some(path);
        }
    }
    found
}

fn render(bytes: &[u8]) -> Option<String> {
    let format = image::guess_format(bytes).ok()?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(64 * 1024 * 1024);
    let reader = || {
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        reader.limits(limits.clone());
        reader
    };
    let (w, h) = reader().into_dimensions().ok()?;
    if !(160..=MAX_DIMENSION).contains(&w)
        || !(120..=MAX_DIMENSION).contains(&h)
        || w * h > 12_000_000
        || w > h * 4
        || h > w * 4
    {
        return None;
    }
    let preview = reader().decode().ok()?.thumbnail(480, 300).into_rgba8();
    let opaque = preview.pixels().filter(|pixel| pixel[3] >= 225).count();
    if opaque * 2 < preview.len() / 4 {
        return None;
    }
    let mut min_luma = u16::MAX;
    let mut max_luma = 0;
    let rgb = image::RgbImage::from_fn(preview.width(), preview.height(), |x, y| {
        let [r, g, b, a] = preview.get_pixel(x, y).0;
        let blend = |channel: u8| {
            ((u16::from(channel) * u16::from(a) + 24 * u16::from(255 - a)) / 255) as u8
        };
        let channels = [blend(r), blend(g), blend(b)];
        let luma = (54 * u16::from(channels[0])
            + 183 * u16::from(channels[1])
            + 19 * u16::from(channels[2]))
            / 256;
        min_luma = min_luma.min(luma);
        max_luma = max_luma.max(luma);
        image::Rgb(channels)
    });
    if max_luma - min_luma < 12 {
        return None;
    }
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 80)
        .encode_image(&rgb)
        .ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

fn conventional(install: &Path, dirs: &[&str], stems: &[&str]) -> Option<String> {
    dirs.iter().find_map(|dir| {
        stems.iter().find_map(|stem| {
            EXTENSIONS.iter().find_map(|ext| {
                let path = install.join(dir).join(format!("{stem}.{ext}"));
                render(&read_bounded(&path, MAX_IMAGE)?)
            })
        })
    })
}

fn archived_menu(game: &Path, declared: Option<&str>) -> Option<Thumbnail> {
    ordinary(game).ok()?;
    let mut archives: Vec<_> = fs::read_dir(game)
        .ok()?
        .take(512)
        .filter_map(std::result::Result::ok)
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("rpa"))
        })
        .map(|entry| entry.path())
        .collect();
    archives.sort_by_cached_key(|path| {
        let name = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase();
        let order = ["gui", "images", "assets", "archive", "data"]
            .iter()
            .position(|candidate| name == *candidate)
            .unwrap_or(5);
        (order, name)
    });
    let priority = |name: &str| {
        if !image_path(name) {
            return None;
        }
        if declared.is_some_and(|declared| declared == name) {
            return Some(0);
        }
        let (folder, leaf) = name.rsplit_once('/').unwrap_or(("", name));
        let dir_rank = ARCHIVE_ART_DIRS
            .iter()
            .position(|candidate| folder.eq_ignore_ascii_case(candidate))?;
        let (stem, _) = leaf.rsplit_once('.')?;
        COVERS
            .iter()
            .position(|candidate| stem.eq_ignore_ascii_case(candidate))
            .map(|rank| 1 + dir_rank * COVERS.len() + rank)
            .or_else(|| {
                MENUS
                    .iter()
                    .position(|candidate| stem.eq_ignore_ascii_case(candidate))
                    .map(|rank| 100 + dir_rank * MENUS.len() + rank)
            })
    };
    let mut best = None;
    for archive in archives.into_iter().take(MAX_ARCHIVES) {
        if let Some((rank, data)) = renpy_archive::artwork(&archive, MAX_IMAGE, priority, render) {
            if best.as_ref().is_none_or(|(previous, _)| rank < *previous) {
                best = Some((rank, data));
            }
            if rank == 0 {
                break;
            }
        }
    }
    best.map(|(rank, data)| Thumbnail {
        data,
        source: if (1..100).contains(&rank) {
            "archived_cover"
        } else {
            "archived_title_screen"
        },
    })
}

// Shared pages may use only game assets, never a user-selected file, the
// local thumbnail cache, or an arbitrary path mentioned by a script.
pub(super) fn package_jpeg(install:&Path,root:&Path,engine:&str)->Option<String> {
    if !install.is_absolute() || !root.is_absolute() || !install.starts_with(root) || install==root {
        return None;
    }
    ordinary(install).ok()?;
    let _decode=DECODING.lock().unwrap_or_else(|e|e.into_inner());
    let game=install.join("game");
    let image=conventional(install,&LOOSE_COVER_DIRS[1..],&COVERS)
        .or_else(||conventional(install,&["game/gui","game/images/gui","game/gui/menu","game/images","game","assets"],&MENUS))
        .or_else(||{
            if engine!="Ren'Py" { return None; }
            let declared=declared_menu(&game).filter(|name|{
                let Some((folder,leaf))=name.rsplit_once('/') else {return false};
                ["gui","images","gui/menu","images/menu","images/gui","assets","visuals"]
                    .contains(&folder) && leaf.rsplit_once('.').is_some_and(|(stem,_)|
                        MENUS.contains(&stem) || COVERS.contains(&stem) || ["splash","menu","titlescreen","title"].contains(&stem))
            });
            declared.as_ref().and_then(|path|read_bounded(&game.join(path),MAX_IMAGE))
                .as_deref().and_then(render)
                .or_else(||archived_menu(&game,declared.as_deref()).map(|image|image.data))
        })?;
    let jpeg=image.strip_prefix("data:image/jpeg;base64,")?;
    (jpeg.len()<=128*1024).then(||jpeg.to_owned())
}

fn find(install: &Path, root: &Path, engine: &str) -> Option<Thumbnail> {
    if !install.is_absolute() || !root.is_absolute() || !install.starts_with(root) {
        return None;
    }
    ordinary(install).ok()?;
    if let Some(data) = conventional(install, &LOOSE_COVER_DIRS, &COVERS) {
        return Some(Thumbnail {
            data,
            source: "package_cover",
        });
    }
    let game = install.join("game");
    let declared = (engine == "Ren'Py").then(|| declared_menu(&game)).flatten();
    if let Some(data) = declared
        .as_ref()
        .and_then(|path| read_bounded(&game.join(path), MAX_IMAGE))
        .as_deref()
        .and_then(render)
        .or_else(|| conventional(install, &LOOSE_MENU_DIRS, &MENUS))
    {
        return Some(Thumbnail {
            data,
            source: "package_title_screen",
        });
    }
    if engine == "Ren'Py" {
        return archived_menu(&game, declared.as_deref());
    }
    None
}

impl Library {
    pub(super) fn local_artwork(&self, media: &str, preview: bool) -> Result<(Option<(String, String)>, bool)> {
        let mut stmt = self.db.prepare_cached(
            "SELECT i.id,i.path,i.root,coalesce(json_extract(o.details,'$.engine'),''),coalesce(s.scanned,''),coalesce(json_extract(o.details,'$.fingerprint'),'')
             FROM installation i JOIN observation o ON o.installation=i.id
             LEFT JOIN scan_state s ON s.path=i.root
             LEFT JOIN active_installation a ON a.media=i.media_id
             WHERE i.media_id=? AND i.available=1 AND i.root IS NOT NULL
               AND NOT EXISTS(SELECT 1 FROM embedded_copy e WHERE e.installation=i.id)
               AND NOT EXISTS(SELECT 1 FROM removed_installation r WHERE r.installation=i.id)
             ORDER BY (i.id=a.installation) DESC,i.path LIMIT 3",
        )?;
        let installed = stmt
            .query_map([media], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut refresh = false;
        for (id, path, root, engine, scanned, fingerprint) in installed {
            let revision =
                serde_json::to_string(&(CACHE_VERSION, &path, &root, &scanned, &fingerprint))?;
            // A new scan timestamp does not invalidate a working preview of
            // the same build. A changed directory or fingerprint always does.
            let lookup = || -> Result<_> {
                Ok(self.db.query_row(
                    "SELECT revision,data,source FROM local_thumbnail WHERE installation=?",
                    [&id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,
                        r.get::<_,Option<String>>(2)?)))
                    .optional()?.and_then(|(saved, data, source)| {
                        let image = data.map(|s| (s, source.unwrap_or_else(|| "package".into())));
                        if saved == revision { return Some((true, image)); }
                        let fields: Vec<String> = serde_json::from_str(&saved).ok()?;
                        (image.is_some() && !fingerprint.is_empty() && fields.len() == 5
                            && fields[0] == CACHE_VERSION && fields[1] == path
                            && fields[2] == root && fields[4] == fingerprint)
                            .then_some((false, image))
                    }))
            };
            let cached = lookup()?;
            let data = if let Some((true, image)) = cached {
                image
            } else if preview {
                refresh = true;
                cached.and_then(|(_, image)| image)
            } else if self.check_volume(&root, Some(Path::new(&path))).is_err() {
                // Do not create a negative cache entry for an unavailable drive.
                cached.and_then(|(_, image)| image)
            } else {
                let _decode = DECODING.lock().unwrap_or_else(|e| e.into_inner());
                let current = lookup()?;
                if let Some((true, image)) = current {
                    image
                } else {
                    let thumbnail = find(Path::new(&path), Path::new(&root), &engine);
                    if thumbnail.is_none() {
                        if let Some((_, Some(image))) = current {
                            // Keep the old revision too, so a later refresh can retry.
                            return Ok((Some(image), refresh));
                        }
                    }
                    let data = thumbnail.as_ref().map(|image| image.data.as_str());
                    let source = thumbnail.as_ref().map(|image| image.source);
                    if !crate::organization::scanning(&self.home) {
                        // Another worker may have moved or replaced this build while decoding.
                        self.db.execute(
                            "INSERT INTO local_thumbnail(installation,revision,data,source)
                             SELECT ?1,?2,?3,?4 FROM installation i JOIN observation o ON o.installation=i.id
                             WHERE i.id=?1 AND i.media_id=?5 AND i.path=?6 AND i.root=?7 AND i.available=1
                               AND coalesce(json_extract(o.details,'$.fingerprint'),'')=?8
                             ON CONFLICT(installation) DO UPDATE SET revision=excluded.revision,data=excluded.data,source=excluded.source",
                            params![id, revision, data, source, media, path, root, fingerprint],
                        )?;
                    }
                    thumbnail.map(|image| (image.data, image.source.into()))
                }
            };
            if data.is_some() {
                return Ok((data, refresh));
            }
        }
        Ok((None, refresh))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ArtworkMode, Request};
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    fn picture() -> Result<Vec<u8>> {
        let gradient = image::RgbImage::from_fn(640, 360, |x, y| {
            image::Rgb([(x / 3) as u8, (y / 2) as u8, (x / 6 + y / 4) as u8])
        });
        let mut png = Cursor::new(Vec::new());
        gradient.write_to(&mut png, ImageFormat::Png)?;
        Ok(png.into_inner())
    }

    fn archive(path: &Path, name: &str, data: &[u8]) -> Result<()> {
        let mut index = vec![0x80, 2, b'}', b'X'];
        index.extend((name.len() as u32).to_le_bytes());
        index.extend(name.bytes());
        index.extend([b']', b'K', 34, b'J']);
        index.extend((data.len() as u32).to_le_bytes());
        index.extend([0x86, b'a', b's', b'.']);
        let mut compressed = ZlibEncoder::new(Vec::new(), Compression::default());
        compressed.write_all(&index)?;

        let mut file = File::create(path)?;
        writeln!(file, "RPA-3.0 {:016x} 00000000", 34 + data.len())?;
        file.write_all(data)?;
        file.write_all(&compressed.finish()?)?;
        Ok(())
    }

    #[test]
    fn page_art_only_uses_game_assets_and_excludes_private_files() -> Result<()> {
        let dir=tempfile::tempdir()?;
        let root=dir.path().join("registered");
        let install=root.join("Sample");
        let game=install.join("game");
        fs::create_dir_all(game.join("saves"))?;
        fs::create_dir_all(game.join("gui"))?;
        fs::write(install.join("cover.png"),picture()?)?;
        fs::write(game.join("saves/main_menu.png"),picture()?)?;
        fs::write(game.join("gui.rpy"),"define gui.main_menu_background = 'saves/main_menu.png'\n")?;
        assert!(package_jpeg(&install,&root,"Ren'Py").is_none());
        fs::write(game.join("gui/main_menu.png"),picture()?)?;
        let jpeg=package_jpeg(&install,&root,"Ren'Py").unwrap();
        let raw=base64::engine::general_purpose::STANDARD.decode(jpeg)?;
        assert!(raw.starts_with(&[255,216,255]) && raw.len()<=96*1024);
        assert!(package_jpeg(&install,&game,"Ren'Py").is_none());
        Ok(())
    }

    #[test]
    fn normal_artwork_request_uses_local_images_and_preserves_curated_art() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("library");
        let install = root.join("Sample");
        let game = install.join("game");
        fs::create_dir_all(game.join("visuals"))?;
        fs::create_dir_all(install.join("renpy"))?;
        File::create(install.join("renpy/bootstrap.py"))?;
        fs::write(game.join("options.rpy"), "define config.name = 'Sample'\n")?;
        fs::write(
            game.join("gui.rpy"),
            "define gui.main_menu_background = 'visuals/splash.png'\n",
        )?;
        fs::write(game.join("visuals/splash.png"), picture()?)?;
        let mut library = Library::open_with_external(&temp.path().join("app"), None)?;
        library.execute(Request::Register { path: root })?;
        assert_eq!(library.execute(Request::Scan)?["detected"], 1);
        let media = library.library()?["media"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let auto = library.artwork_data(&media, false, ArtworkMode::Normal)?;
        let image = auto
            .as_str()
            .unwrap()
            .strip_prefix("data:image/jpeg;base64,")
            .unwrap();
        let raw = base64::engine::general_purpose::STANDARD.decode(image)?;
        let dimensions =
            ImageReader::with_format(Cursor::new(raw), ImageFormat::Jpeg).into_dimensions()?;
        assert_eq!(dimensions, (480, 270));
        fs::remove_file(game.join("visuals/splash.png"))?;
        assert_eq!(library.artwork_data(&media, false, ArtworkMode::Normal)?, auto);
        library.db.execute("UPDATE scan_state SET scanned='later'", [])?;
        let preview = library.artwork_data(&media, true, ArtworkMode::Preview)?;
        assert_eq!(preview["data"],auto);
        assert_eq!(preview["via"],"package_title_screen");
        assert_eq!(preview["refresh"],true);
        assert_eq!(library.artwork_data(&media, false, ArtworkMode::Normal)?, auto);
        assert_eq!(library.artwork_data(&media, true, ArtworkMode::Preview)?, preview);
        library.db.execute("UPDATE observation SET details=json_set(details,'$.fingerprint','changed')",[])?;
        let replaced = library.artwork_data(&media, true, ArtworkMode::Preview)?;
        assert!(replaced["data"].is_null());
        assert_eq!(replaced["refresh"],true);
        assert!(library.artwork_data(&media, false, ArtworkMode::Normal)?.is_null());
        library.db.execute(
            "INSERT INTO provider_ref VALUES('GAME','F95','42',?)",
            [&media],
        )?;
        let provider = "data:image/webp;base64,fixture";
        library.save_f95_artwork("42", Some(provider))?;
        assert_eq!(library.artwork_data(&media, true, ArtworkMode::Preview)?["data"], provider);
        assert_eq!(library.artwork_data(&media, true, ArtworkMode::Normal)?["source"], "f95");
        assert!(library.artwork_data(&media, false, ArtworkMode::Package)?.is_null());
        library.cache_artwork(&media, &picture()?)?;
        assert!(library
            .artwork_data(&media, false, ArtworkMode::Normal)?
            .as_str()
            .unwrap()
            .starts_with("data:image/png;"));
        Ok(())
    }

    #[test]
    fn archive_thumbnail_uses_validated_members_only() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let install = root.join("Package");
        let game = install.join("game");
        fs::create_dir_all(&game)?;
        let packed = game.join("images.rpa");
        archive(&packed, "../gui/main_menu.png", &picture()?)?;
        assert!(find(&install, root, "Ren'Py").is_none());
        archive(&packed, "gui/main_menu.png", &picture()?)?;
        assert!(find(&install, root, "Unity").is_none());
        assert_eq!(
            find(&install, root, "Ren'Py").unwrap().source,
            "archived_title_screen"
        );
        Ok(())
    }
}
