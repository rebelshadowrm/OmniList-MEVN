#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use omnilist_desktop::{default_home, desktop_action, Request};
use tauri::{Emitter, Manager};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

mod app_update;
#[cfg(windows)]
mod desktop_instance;
mod f95_job;
mod f95_session;

struct Storage {
    home: PathBuf,
    smoke: bool,
    startup_checked: AtomicBool,
    f95: f95_job::Jobs,
    #[cfg(all(windows, feature = "updater-pilot"))]
    updater_fixture: bool,
}

#[tauri::command]
fn verification_link(
    storage: tauri::State<'_, Storage>,
    attempt: String,
) -> Result<String, String> {
    // Only the short-lived user approval URL may be transferred between
    // browsers. The device grant and refresh credentials stay native.
    omnilist_desktop::verification_uri(&storage.home, &attempt).map_err(|e|e.to_string())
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
fn open_catalog_game(storage: tauri::State<'_, Storage>, id: String, private_page: Option<bool>) -> Result<Option<String>, String> {
    if id.len() != 24 || !id.bytes().all(|ch| ch.is_ascii_hexdigit()) {
        return Err("Invalid OmniList game ID".into());
    }
    let path = if private_page.unwrap_or(false) { format!("/library#tracking-{id}") } else { format!("/games/{id}") };
    #[cfg(all(windows, feature = "updater-pilot"))]
    if storage.updater_fixture {
        return Ok(Some(path));
    }
    let _ = storage;
    open_public_url(&format!("{}{path}", omnilist_desktop::RELEASE_ORIGIN))?;
    Ok(None)
}

#[tauri::command]
fn f95_manage_account() -> Result<(), String> {
    open_public_url(&format!("{}/link#f95-connection", omnilist_desktop::RELEASE_ORIGIN))
}

#[tauri::command]
fn vndb_open_work(id: String) -> Result<(), String> {
    if !id.strip_prefix('v').is_some_and(|n| !n.is_empty() && n.len() <= 12 && !n.starts_with('0')
        && n.bytes().all(|c| c.is_ascii_digit())) {
        return Err("Invalid VNDB game number".into());
    }
    open_public_url(&format!("https://vndb.org/{id}"))
}

#[tauri::command]
fn f95_open_thread(id: String) -> Result<(), String> {
    if !omnilist_desktop::f95_discovery::public_thread(&id) {
        return Err("Invalid F95 thread number".into());
    }
    open_public_url(&format!("https://f95zone.to/threads/{id}/"))
}

#[tauri::command]
fn open_interest_link(
    storage: tauri::State<'_, Storage>,
    id: String,
    url: String,
) -> Result<Option<String>, String> {
    let link = omnilist_desktop::f95_discovery::return_link(&id, &url)
        .ok_or("This is not a return link for the saved F95 thread.")?;
    #[cfg(all(windows, feature = "updater-pilot"))]
    if storage.updater_fixture {
        return Ok(Some(link));
    }
    let _ = storage;
    open_public_url(&link)?;
    Ok(None)
}

#[tauri::command]
fn open_private_game(storage: tauri::State<'_, Storage>, id: String) -> Result<Option<String>, String> {
    if !omnilist_desktop::f95_discovery::public_thread(&id) {
        return Err("Invalid F95 thread number".into());
    }
    #[cfg(all(windows, feature = "updater-pilot"))]
    if storage.updater_fixture {
        return Ok(Some(format!("/discovery/games/{id}")));
    }
    let _ = storage;
    open_public_url(&format!("{}/discovery/games/{id}", omnilist_desktop::RELEASE_ORIGIN))?;
    Ok(None)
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
    let activity = omnilist_desktop::update_barrier::operation(&request)
        .map_err(|e| e.to_string())?;
    let library_request = matches!(&request, Request::Library | Request::LibrarySummary { media: None });
    let diagnostics = matches!(&request, Request::Diagnostics);
    if matches!(&request, Request::DeviceDisconnect) {
        storage.f95.cancel_active();
        app.state::<f95_session::Sessions>().close();
    }
    let home = storage.home.clone();
    #[cfg(all(windows, feature = "updater-pilot"))]
    let fixture = storage.updater_fixture;
    #[cfg(not(all(windows, feature = "updater-pilot")))]
    let fixture = false;
    let fixture_origin = fixture
        .then(|| std::env::var("OMNILIST_TEST_ORIGIN").ok())
        .flatten();
    let channel = app.clone();
    let active = generation.clone().unwrap_or_default();
    let response = tauri::async_runtime::spawn_blocking(move || {
        let _activity = activity.enter()?;
        if matches!(request, Request::DesktopWatch) {
            return omnilist_desktop::desktop_watch(&home, generation.as_deref().unwrap_or_default(),
                fixture, move |message| { let _ = channel.emit("storage-index", message); });
        }
        desktop_action(
            &home,
            request,
            generation.as_deref().unwrap_or_default(),
            fixture,
            fixture_origin.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    if !active.is_empty() && !omnilist_desktop::desktop_generation_active(&active) {
        let _ = app.emit("desktop-session-ended", &active);
    }
    let mut result = response.map_err(|e| format!("{e:#}"))?;
    if diagnostics {
        // Packaged versions can differ from the version of the shared crate.
        result["appVersion"] = app.package_info().version.to_string().into();
    }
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
    #[cfg(windows)]
    let Some((_owner, activation)) = desktop_instance::claim(&home)
        .expect("Could not check for an open OmniList Desktop window") else { return; };
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.setup(move |app| {
        activation.listen(app.handle().clone())?;
        Ok(())
    });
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
            startup_checked: AtomicBool::new(false),
            f95: Default::default(),
            #[cfg(all(windows, feature = "updater-pilot"))]
            updater_fixture: updater.fixture(),
        })
        .manage(updater)
        .manage(f95_session::Sessions::default())
        .on_window_event(|window, event| {
            if window.label()=="main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<Storage>().f95.cancel_active();
                window.state::<f95_session::Sessions>().close();
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler({
            let commands: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            library_action,
            website_origin,
            open_device_verification,
            verification_link,
            f95_open_thread,
            vndb_open_work,
            f95_manage_account,
            open_catalog_game,
            open_interest_link,
            open_private_game,
            f95_job::f95_start,
            f95_job::f95_stop,
            f95_job::f95_use_app,
            f95_job::f95_status,
            app_update::app_update_status,
            app_update::set_app_update_channel,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update
            ];
            move |invoke| {
                // Remote sign-in content must never reach the Desktop command surface.
                if invoke.message.webview().label() != "main" {
                    invoke.resolver.reject("This window has no Desktop permissions.");
                    return true;
                }
                commands(invoke)
            }
        })
        .run(context)
        .expect("desktop runtime failed");
}
