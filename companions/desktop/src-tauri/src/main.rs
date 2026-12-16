#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use omnilist_desktop::{default_home, desktop_action, Request};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

mod app_update;
mod f95_job;

struct Storage {
    home: PathBuf,
    smoke: bool,
    operations: tauri::async_runtime::RwLock<()>,
    startup_checked: AtomicBool,
    f95: f95_job::Jobs,
    #[cfg(all(windows, feature = "updater-pilot"))]
    updater_fixture: bool,
}

#[tauri::command]
fn open_device_verification(
    storage: tauri::State<'_, Storage>,
    attempt: String,
) -> Result<Option<String>, String> {
    let url =
        omnilist_desktop::verification_uri(&storage.home, &attempt).map_err(|e| e.to_string())?;
    // The headless pilot opens loopback consent in a disposable browser profile.
    #[cfg(all(windows, feature = "updater-pilot"))]
    if storage.updater_fixture && url.starts_with("http://127.0.0.1:") {
        return Ok(Some(url));
    }
    open_public_url(&url)?;
    Ok(None)
}

#[tauri::command]
fn f95_open_thread(id: String) -> Result<(), String> {
    if !omnilist_desktop::f95_discovery::public_thread(&id) {
        return Err("Invalid F95 thread number".into());
    }
    open_public_url(&format!("https://f95zone.to/threads/{id}/"))
}

fn open_public_url(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::ptr::null;
        use windows_sys::{
            w,
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                w!("open"),
                url.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err("Could not open the OmniList website in your browser".into());
        }
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(opener)
            .arg(url)
            .spawn()
            .map_err(|_| "Could not open the OmniList website in your browser")?;
    }
    Ok(())
}

#[tauri::command]
async fn library_action(
    request: Request,
    generation: Option<String>,
    app: tauri::AppHandle,
    storage: tauri::State<'_, Storage>,
) -> Result<serde_json::Value, String> {
    let _activity = storage
        .operations
        .try_read()
        .map_err(|_| "OmniList Desktop is installing an app update")?;
    let library_request = matches!(&request, Request::Library);
    let home = storage.home.clone();
    #[cfg(all(windows, feature = "updater-pilot"))]
    let fixture = storage.updater_fixture;
    #[cfg(not(all(windows, feature = "updater-pilot")))]
    let fixture = false;
    let fixture_origin = fixture
        .then(|| std::env::var("OMNILIST_TEST_ORIGIN").ok())
        .flatten();
    let result = tauri::async_runtime::spawn_blocking(move || {
        desktop_action(
            &home,
            request,
            generation.as_deref().unwrap_or_default(),
            fixture,
            fixture_origin.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))?;
    if library_request {
        if storage.smoke {
            app.exit(0);
        } else if !storage.startup_checked.swap(true, Ordering::AcqRel)
            && app_update::confirm_startup(&storage.home, &app.package_info().version.to_string())
                .is_err()
        {
            storage.startup_checked.store(false, Ordering::Release);
        }
    }
    Ok(result)
}

#[tauri::command]
fn website_origin() -> &'static str {
    omnilist_desktop::RELEASE_ORIGIN
}
fn main() {
    let smoke = std::env::args_os().any(|v| v == "--smoke-test");
    let temporary = smoke
        .then(tempfile::tempdir)
        .transpose()
        .expect("temporary smoke-test directory");
    let home = match &temporary {
        Some(t) => t.path().canonicalize().expect("smoke-test directory"),
        None => {
            let mut args = std::env::args_os().skip(1);
            match args.next() {
                Some(flag) if flag == "--data" => {
                    PathBuf::from(args.next().expect("--data requires a directory"))
                }
                _ => default_home().expect("local application data directory"),
            }
        }
    };
    let context = tauri::generate_context!();
    let updater = app_update::State::from_launch(&home, context.config())
        .expect("Invalid app update pilot launch");
    let builder = tauri::Builder::default();
    #[cfg(all(windows, feature = "app-updater"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(all(windows, feature = "updater-release"))]
    let builder = if updater.enabled() {
        use tauri::{
            menu::{Menu, MenuItem, Submenu},
            Emitter,
        };
        builder
            .menu(|app| {
                let updates = MenuItem::with_id(
                    app,
                    "desktop_updates",
                    "Desktop updates",
                    true,
                    None::<&str>,
                )?;
                let help = Submenu::with_items(app, "Help", true, &[&updates])?;
                Menu::with_items(app, &[&help])
            })
            .on_menu_event(|app, event| {
                if event.id() == "desktop_updates" {
                    let _ = app.emit("show-desktop-updates", ());
                }
            })
    } else {
        builder
    };
    builder
        .manage(Storage {
            home,
            smoke,
            operations: Default::default(),
            startup_checked: AtomicBool::new(false),
            f95: Default::default(),
            #[cfg(all(windows, feature = "updater-pilot"))]
            updater_fixture: updater.fixture(),
        })
        .manage(updater)
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            library_action,
            website_origin,
            open_device_verification,
            f95_open_thread,
            f95_job::f95_start,
            f95_job::f95_stop,
            f95_job::f95_status,
            app_update::app_update_status,
            app_update::set_app_update_channel,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update
        ])
        .run(context)
        .expect("desktop runtime failed");
}
