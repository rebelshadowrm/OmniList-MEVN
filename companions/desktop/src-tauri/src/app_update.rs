use std::path::Path;

#[cfg(all(windows, feature = "app-updater"))]
mod file_use;

use serde::Serialize;
#[cfg(all(windows, feature = "app-updater"))]
use {
    reqwest::Url,
    std::sync::atomic::{AtomicBool, Ordering},
    std::time::{Duration, Instant},
    tauri::async_runtime::Mutex,
    tauri_plugin_updater::{Update, UpdaterExt},
};

#[derive(Default)]
pub(crate) struct State {
    #[cfg(all(windows, feature = "app-updater"))]
    channel: Option<Channel>,
}

#[cfg(all(windows, feature = "app-updater"))]
struct Channel {
    fixture: bool,
    endpoint: Url,
    beta_endpoint: Option<Url>,
    beta_selected: AtomicBool,
    offer: Mutex<Option<CheckedUpdate>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ReleaseChannel {
    #[default]
    Stable,
    Beta,
}

#[cfg(all(windows, feature = "app-updater"))]
struct CheckedUpdate {
    token: String,
    at: Instant,
    update: Update,
    downloaded: Option<Vec<u8>>,
}

#[cfg(all(windows, feature = "app-updater"))]
impl CheckedUpdate {
    fn offer(&self) -> Offer {
        Offer {
            version: self.update.version.clone(),
            token: self.token.clone(),
            downloaded: self.downloaded.is_some(),
        }
    }
}

impl State {
    pub fn from_launch(home: &Path, config: &tauri::Config) -> anyhow::Result<Self> {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        if !args.iter().any(|arg| arg == "--update-pilot") {
            return Ok(Self::release(home, config));
        }
        #[cfg(not(all(windows, feature = "updater-pilot")))]
        {
            let _ = home;
            anyhow::bail!("This build does not enable app update rehearsal");
        }
        #[cfg(all(windows, feature = "updater-pilot"))]
        {
            use anyhow::{ensure, Context};
            use std::ffi::OsStr;
            let [data_flag, data, pilot_flag, address] = args.as_slice() else {
                anyhow::bail!("Use --data <scratch/data> --update-pilot <loopback feed>");
            };
            ensure!(
                data_flag == "--data" && pilot_flag == "--update-pilot",
                "Explicit pilot arguments required"
            );
            let endpoint = Url::parse(address.to_str().context("Invalid update feed address")?)?;
            ensure!(
                pilot_url(&endpoint, "/latest.json"),
                "Pilot feed must be loopback /latest.json"
            );
            let data = Path::new(data).canonicalize()?;
            let root = data.parent().context("Missing pilot scratch directory")?;
            let root_name = root.file_name().and_then(OsStr::to_str).unwrap_or("");
            ensure!(
                data == home.canonicalize()? && data == root.join("data")
                    && root_name.starts_with("omnilist-updater-")
                    && root.parent().is_some_and(|p| std::env::temp_dir().canonicalize().is_ok_and(|t| p == t))
                    && std::env::current_exe()?.canonicalize()?.parent() == Some(root.join("app").as_path())
                    && std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
                        .and_then(|path| Path::new(&path).canonicalize().ok()) == Some(root.join("webview"))
                    && std::env::var_os("RENPY_PATH_TO_SAVES")
                        .and_then(|path| Path::new(&path).canonicalize().ok()) == Some(data.join("RenPy")),
                "Pilot requires isolated app, data, WebView and save directories within a temporary rehearsal directory"
            );
            Ok(Self {
                channel: Some(Channel {
                    fixture: true,
                    endpoint,
                    beta_endpoint: None,
                    beta_selected: AtomicBool::new(false),
                    offer: Mutex::new(None),
                }),
            })
        }
    }
    fn release(_home: &Path, _config: &tauri::Config) -> Self {
        #[cfg(all(windows, feature = "updater-release"))]
        if let Some(endpoint) = option_env!("OMNILIST_UPDATE_FEED")
            .and_then(|address| Url::parse(address).ok())
            .filter(valid_release_feed)
            .filter(|_| signing_configured(_config, false))
        {
            let beta_endpoint = production_beta_endpoint(&endpoint);
            let beta_selected =
                beta_endpoint.is_some() && ReleaseChannel::load(_home) == ReleaseChannel::Beta;
            return Self {
                channel: Some(Channel {
                    fixture: false,
                    endpoint,
                    beta_endpoint,
                    beta_selected: AtomicBool::new(beta_selected),
                    offer: Mutex::new(None),
                }),
            };
        }
        Self::default()
    }
    #[cfg(all(windows, feature = "updater-pilot"))]
    pub(crate) fn fixture(&self) -> bool {
        self.channel.as_ref().is_some_and(|channel| channel.fixture)
    }
    pub(crate) fn enabled(&self) -> bool {
        #[cfg(all(windows, feature = "app-updater"))]
        return self.channel.is_some();
        #[cfg(not(all(windows, feature = "app-updater")))]
        false
    }
}

#[cfg(all(windows, feature = "app-updater"))]
fn signing_configured(config: &tauri::Config, fixture: bool) -> bool {
    use base64::Engine;
    let Some(config) = config.plugins.0.get("updater") else {
        return false;
    };
    if config["requireSignedVersion"] != true {
        return false;
    }
    if !fixture
        && (config["dangerousInsecureTransportProtocol"] == true
            || config["dangerousAcceptInvalidCerts"] == true
            || config["dangerousAcceptInvalidHostnames"] == true
            || config["allowDowngrades"] == true)
    {
        return false;
    }
    config["pubkey"]
        .as_str()
        .and_then(|key| {
            base64::engine::general_purpose::STANDARD
                .decode(key.trim())
                .ok()
        })
        .and_then(|key| String::from_utf8(key).ok())
        .and_then(|text| {
            text.lines().nth(1).and_then(|line| {
                base64::engine::general_purpose::STANDARD
                    .decode(line.trim())
                    .ok()
            })
        })
        .is_some_and(|bytes| bytes.len() == 42 && bytes.starts_with(b"Ed"))
}

#[cfg(all(windows, feature = "app-updater"))]
const RELEASE_PREFIX: &str = "/windows/x86_64/";

#[cfg(all(windows, feature = "app-updater"))]
const OMNILIST_RAW_REPO: &str = "/rebelshadowrm/OmniList-MEVN/";

#[cfg(all(windows, feature = "updater-release"))]
fn production_beta_endpoint(stable: &Url) -> Option<Url> {
    if stable.as_str() != "https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/omnilist-desktop-updates/windows/x86_64/latest.json" {
        return None;
    }
    let mut beta = stable.clone();
    beta.set_path(&format!(
        "{OMNILIST_RAW_REPO}omnilist-desktop-beta{RELEASE_PREFIX}latest.json"
    ));
    Some(beta)
}

#[cfg(all(windows, feature = "updater-release"))]
fn valid_release_feed(url: &Url) -> bool {
    cfg!(target_arch = "x86_64")
        && url.scheme() == "https"
        && url.host_str().is_some_and(|host| {
            host.contains('.')
                && !host.ends_with('.')
                && host.parse::<std::net::IpAddr>().is_err()
                && ![".test", ".example", ".invalid", ".localhost", ".local"]
                    .iter()
                    .any(|end| host.ends_with(end))
                && !["example.com", "example.org", "example.net"]
                    .iter()
                    .any(|reserved| {
                        host == *reserved
                            || host
                                .strip_suffix(reserved)
                                .is_some_and(|prefix| prefix.ends_with('.'))
                    })
        })
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && if url.host_str() == Some("raw.githubusercontent.com") {
            ["omnilist-desktop-updates", "omnilist-desktop-verification"]
                .iter()
                .any(|branch| {
                    url.path() == format!("{OMNILIST_RAW_REPO}{branch}{RELEASE_PREFIX}latest.json")
                })
        } else {
            url.path() == format!("{RELEASE_PREFIX}latest.json")
        }
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Startup {
    previous_version: String,
    expected_version: String,
    state: StartupState,
}

#[derive(serde::Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum StartupState {
    Pending,
    Verified,
    HandoffFailed,
}

impl Startup {
    const FILE: &str = "desktop-update-startup.json";

    // Startup history is informational. An unreadable previous receipt must
    // never disable update checks or count as a successful handoff.
    fn report(home: &Path) -> (Option<Self>, Option<&'static str>) {
        match Self::load(home) {
            Ok(receipt) => (receipt, None),
            Err(_) => (
                None,
                Some("Could not read the last app update status. The previous update is unverified."),
            ),
        }
    }

    fn load(home: &Path) -> anyhow::Result<Option<Self>> {
        let path = home.join(Self::FILE);
        match std::fs::symlink_metadata(&path) {
            Ok(file) => anyhow::ensure!(
                file.file_type().is_file() && file.len() <= 4096,
                "Invalid update status file"
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        Ok(Some(serde_json::from_slice(&std::fs::read(path)?)?))
    }

    fn save(&self, home: &Path) -> anyhow::Result<()> {
        write_update_state(home, Self::FILE, self)
    }
}

fn write_update_state(home: &Path, name: &str, value: &impl Serialize) -> anyhow::Result<()> {
    use std::io::Write;
    let mut temp = tempfile::NamedTempFile::new_in(home)?;
    temp.write_all(&serde_json::to_vec_pretty(value)?)?;
    temp.as_file().sync_all()?;
    temp.persist(home.join(name))?;
    Ok(())
}

#[cfg(all(windows, feature = "updater-release"))]
impl ReleaseChannel {
    const FILE: &str = "desktop-update-channel.json";

    fn load(home: &Path) -> Self {
        use std::io::Read;
        let path = home.join(Self::FILE);
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            return Self::default();
        };
        if !metadata.is_file() || metadata.len() > 64 {
            return Self::default();
        }
        let mut data = Vec::new();
        std::fs::File::open(path)
            .and_then(|file| file.take(65).read_to_end(&mut data))
            .ok()
            .and_then(|_| serde_json::from_slice(&data).ok())
            .unwrap_or_default()
    }

    fn save(self, home: &Path) -> anyhow::Result<()> {
        std::fs::create_dir_all(home)?;
        write_update_state(home, Self::FILE, &self)
    }
}

pub(crate) fn confirm_startup(home: &Path, current_version: &str) -> anyhow::Result<()> {
    // This runs after the library worker returns. Do not let an old receipt
    // overwrite a newer installer's pending receipt during a restart.
    let _active = omnilist_desktop::update_barrier::critical("confirming the previous update")?;
    if let Some(mut startup) = Startup::load(home)? {
        if startup.state == StartupState::Pending && startup.expected_version == current_version {
            startup.state = StartupState::Verified;
            startup.save(home)?;
        }
    }
    Ok(())
}

#[cfg(all(windows, feature = "app-updater"))]
fn nsis_package(bytes: &[u8]) -> bool {
    const NSIS: &[u8] = b"\xef\xbe\xad\xdeNullsoftInst";
    const HEADER_LEN: usize = 28;
    let Some(pointer) = bytes.get(60..64) else {
        return false;
    };
    let pe = u32::from_le_bytes(pointer.try_into().unwrap()) as usize;
    bytes.starts_with(b"MZ")
        && (64..512 * 1024).contains(&pe)
        && bytes.get(pe..pe + 4) == Some(b"PE\0\0")
        && (512..bytes.len().min(2 * 1024 * 1024))
            .step_by(512)
            .any(|offset| {
                let Some(header) = bytes.get(offset..offset + HEADER_LEN) else {
                    return false;
                };
                let length = u32::from_le_bytes(header[24..28].try_into().unwrap()) as usize;
                &header[4..20] == NSIS && (HEADER_LEN..=bytes.len() - offset).contains(&length)
            })
}

#[cfg(all(windows, feature = "app-updater"))]
impl Channel {
    fn selection(&self) -> Option<ReleaseChannel> {
        self.beta_endpoint.as_ref().map(|_| {
            if self.beta_selected.load(Ordering::Relaxed) {
                ReleaseChannel::Beta
            } else {
                ReleaseChannel::Stable
            }
        })
    }

    fn selected_endpoint(&self) -> &Url {
        if self.beta_selected.load(Ordering::Relaxed) {
            self.beta_endpoint.as_ref().unwrap_or(&self.endpoint)
        } else {
            &self.endpoint
        }
    }

    fn accepts_package(&self, update: &Update) -> bool {
        let url = &update.download_url;
        if url.origin() != self.selected_endpoint().origin() || update.signature.trim().is_empty() {
            return false;
        }
        if self.fixture {
            return pilot_url(url, "/pilot-setup.exe");
        }
        let package_path = format!(
            "{RELEASE_PREFIX}{}/OmniList-Desktop-setup.exe",
            update.version
        );
        let path = url.path();
        let version_path = if url.host_str() == Some("raw.githubusercontent.com") {
            let Some(path) = path.strip_prefix(OMNILIST_RAW_REPO) else {
                return false;
            };
            let Some((revision, path)) = path.split_once('/') else {
                return false;
            };
            if revision.len() != 40
                || !revision
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return false;
            }
            path == package_path.trim_start_matches('/')
        } else {
            path == package_path
        };
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && version_path
    }
}

#[cfg(all(windows, feature = "app-updater"))]
fn pilot_url(url: &Url, path: &str) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.path() == path
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    current_version: String,
    enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_startup: Option<Startup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    startup_warning: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offer: Option<Offer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel: Option<ReleaseChannel>,
}

#[derive(Clone, Serialize)]
pub(crate) struct Offer {
    version: String,
    token: String,
    downloaded: bool,
}

#[tauri::command]
pub(crate) fn app_update_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
    storage: tauri::State<'_, super::Storage>,
) -> Status {
    #[cfg(all(windows, feature = "app-updater"))]
    let offer = state
        .channel
        .as_ref()
        .and_then(|channel| channel.offer.try_lock().ok())
        .and_then(|slot| {
            slot.as_ref()
                .filter(|item| item.downloaded.is_some())
                .map(CheckedUpdate::offer)
        });
    #[cfg(not(all(windows, feature = "app-updater")))]
    let offer = None;
    #[cfg(all(windows, feature = "app-updater"))]
    let channel = state.channel.as_ref().and_then(Channel::selection);
    #[cfg(not(all(windows, feature = "app-updater")))]
    let channel = None;
    let (last_startup, startup_warning) = Startup::report(&storage.home);
    Status {
        current_version: app.package_info().version.to_string(),
        enabled: state.enabled(),
        offer,
        channel,
        last_startup,
        startup_warning,
    }
}

#[tauri::command]
pub(crate) fn set_app_update_channel(
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
    storage: tauri::State<'_, super::Storage>,
    selection: ReleaseChannel,
) -> Result<ReleaseChannel, String> {
    #[cfg(not(all(windows, feature = "updater-release")))]
    {
        let _ = (app, state, storage, selection);
        Err("This installation uses a fixed update channel.".into())
    }
    #[cfg(all(windows, feature = "updater-release"))]
    {
        use tauri::Emitter;
        let channel = state
            .channel
            .as_ref()
            .ok_or("App updates are disabled in this installation.")?;
        let mut offer = channel
            .offer
            .try_lock()
            .map_err(|_| "An update operation is already active.")?;
        let current = channel
            .selection()
            .ok_or("This installation uses a fixed update channel.")?;
        if selection != current {
            selection
                .save(&storage.home)
                .map_err(|_| "Could not save the update channel.")?;
            channel
                .beta_selected
                .store(selection == ReleaseChannel::Beta, Ordering::Relaxed);
            *offer = None;
            let _ = app.emit("desktop-update-channel-changed", selection);
        }
        Ok(selection)
    }
}

#[tauri::command]
pub(crate) async fn check_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
) -> Result<Option<Offer>, String> {
    #[cfg(not(all(windows, feature = "app-updater")))]
    {
        let _ = (app, state);
        Err("App updates are disabled in this build.".into())
    }
    #[cfg(all(windows, feature = "app-updater"))]
    {
        let channel = state
            .channel
            .as_ref()
            .ok_or("App updates are disabled in this installation.")?;
        let mut slot = channel
            .offer
            .try_lock()
            .map_err(|_| "An update operation is already active.")?;
        if let Some(checked) = slot.as_ref().filter(|checked| checked.downloaded.is_some()) {
            return Ok(Some(checked.offer()));
        }
        *slot = None;
        if !signing_configured(app.config(), channel.fixture) {
            return Err("App update signing is unconfigured.".into());
        }
        let updater = app
            .updater_builder()
            .endpoints(vec![channel.selected_endpoint().clone()])
            .map_err(|e| e.to_string())?
            .version_comparator(|current, release| release.version > current)
            .configure_client(|builder| {
                builder
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
            })
            .timeout(Duration::from_secs(20))
            .restart_after_install(true)
            // On Windows the plugin otherwise destroys Tauri resources and
            // hides every window *before* ShellExecuteW can fail. The gate
            // already drained durable operations. Keep WebView and the signed
            // offer alive on failure. Success exits the process immediately.
            .on_before_exit(|| {})
            .build()
            .map_err(|e| e.to_string())?;
        let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        if !channel.accepts_package(&update) {
            return Err("Update package is outside the approved feed or has no signature.".into());
        }
        let checked = CheckedUpdate {
            token: uuid::Uuid::new_v4().to_string(),
            at: Instant::now(),
            update,
            downloaded: None,
        };
        let offer = checked.offer();
        *slot = Some(checked);
        Ok(Some(offer))
    }
}

#[tauri::command]
pub(crate) async fn download_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
    token: String,
) -> Result<Offer, String> {
    #[cfg(not(all(windows, feature = "app-updater")))]
    {
        let _ = (app, state, token);
        Err("App updates are disabled in this build.".into())
    }
    #[cfg(all(windows, feature = "app-updater"))]
    {
        let channel = state
            .channel
            .as_ref()
            .ok_or("App updates are disabled in this installation.")?;
        let mut slot = channel
            .offer
            .try_lock()
            .map_err(|_| "An update operation is already active.")?;
        let checked = slot
            .as_mut()
            .filter(|item| item.token == token)
            .ok_or("Check for updates and review the current offer again.")?;
        if checked.downloaded.is_none() {
            if checked.at.elapsed() >= Duration::from_secs(900) {
                return Err("Check for updates and review the current offer again.".into());
            }
            checked.update.timeout = Some(Duration::from_secs(60));
            // Only the bytes returned after Tauri's signature and signed-version checks
            // enter the stage. No library lock is needed while transferring the package.
            let bytes = checked
                .update
                .download(|_, _| {}, || {})
                .await
                .map_err(|e| e.to_string())?;
            if !nsis_package(&bytes) {
                return Err("The signed download is not a complete Windows NSIS installer.".into());
            }
            checked.downloaded = Some(bytes);
        }
        let ready = checked.offer();
        drop(slot);
        // The user can switch pages while the transfer runs. Notify the
        // current settings view without scheduling a refresh or a sync.
        use tauri::Emitter;
        let _ = app.emit_to("main", "desktop-update-ready", ready.clone());
        Ok(ready)
    }
}

#[cfg(all(windows, feature = "app-updater"))]
fn progress(app: &tauri::AppHandle, phase: &str, blockers: &[&str]) {
    use tauri::Emitter;
    let _ = app.emit_to("main", "desktop-update-progress",
        serde_json::json!({ "phase": phase, "blockers": blockers }));
}

#[cfg(all(windows, feature = "app-updater"))]
async fn wait_for_writes(
    app: &tauri::AppHandle,
    storage: &super::Storage,
    restart: &omnilist_desktop::update_barrier::Restart<'_>,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut previous = Vec::new();
    loop {
        let mut blockers = restart.blockers();
        if storage.f95.helper_running() {
            blockers.push("closing the F95 search helper");
        }
        if blockers.is_empty() {
            return Ok(());
        }
        if blockers != previous {
            progress(app, "waiting", &blockers);
            previous = blockers;
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "Desktop is still {}. Your update is ready. Try Restart and install again when this finishes.",
                previous.join(" and ")
            ));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tauri::command]
pub(crate) async fn install_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
    storage: tauri::State<'_, super::Storage>,
    token: String,
    approved: bool,
) -> Result<(), String> {
    #[cfg(not(all(windows, feature = "app-updater")))]
    {
        let _ = (app, state, storage, token, approved);
        Err("App updates are disabled in this build.".into())
    }
    #[cfg(all(windows, feature = "app-updater"))]
    {
        if !approved {
            return Err("Confirm that OmniList Desktop may close to install the update.".into());
        }
        let channel = state
            .channel
            .as_ref()
            .ok_or("App updates are disabled in this installation.")?;
        let slot = channel
            .offer
            .try_lock()
            .map_err(|_| "An update operation is already active.")?;
        let (checked, bytes) = slot
            .as_ref()
            .filter(|item| item.token == token)
            .and_then(|item| item.downloaded.as_ref().map(|bytes| (item, bytes)))
            .ok_or("Download and verify the app update before restarting.")?;
        // Start draining only after explicit approval of a verified package.
        // A blocked provider or sync page has no restart lock. Accepted edits
        // and filesystem mutations retain theirs until a safe boundary.
        let restart = omnilist_desktop::update_barrier::begin_restart()
            .map_err(|e| e.to_string())?;
        progress(&app, "preparing", &[]);
        storage.f95.cancel_active();
        let result = async {
            wait_for_writes(&app, &storage, &restart).await?;
            progress(&app, "waiting", &["checking for other windows using this installation"]);
            file_use::check_handoff().await?;
            let mut startup = Startup {
                previous_version: app.package_info().version.to_string(),
                expected_version: checked.update.version.clone(),
                state: StartupState::Pending,
            };
            startup
                .save(&storage.home)
                .map_err(|_| "Could not record the app update. The installer was not started.")?;
            progress(&app, "handoff", &[]);
            if let Err(error) = checked.update.install(bytes) {
                startup.state = StartupState::HandoffFailed;
                let _ = startup.save(&storage.home);
                return Err(error.to_string());
            }
            Ok(())
        }.await;
        // On Windows a successful installer launch exits the process. A
        // timeout or handoff failure keeps the verified package for retry.
        drop(restart);
        if result.is_err() {
            progress(&app, "resumed", &[]);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_receipt_is_unverified_and_never_bypasses_the_next_save() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join(Startup::FILE);
        assert!(Startup::report(home.path()).1.is_none());
        let pending = Startup {
            previous_version: "0.4.42".into(),
            expected_version: "0.4.43".into(),
            state: StartupState::Pending,
        };
        for bytes in [b"{\"expectedVersion\":".to_vec(), vec![b' '; 4097]] {
            std::fs::write(&path, &bytes)?;
            let (receipt, warning) = Startup::report(home.path());
            assert!(receipt.is_none() && warning.is_some());
            assert!(confirm_startup(home.path(), "0.4.43").is_err());
            assert_eq!(std::fs::read(&path)?, bytes);
            pending.save(home.path())?;
            let (receipt, warning) = Startup::report(home.path());
            assert!(warning.is_none());
            assert!(receipt.unwrap().state == StartupState::Pending);
        }
        std::fs::remove_file(&path)?;
        std::fs::create_dir(&path)?;
        assert!(Startup::report(home.path()).1.is_some());
        assert!(pending.save(home.path()).is_err());
        assert!(path.is_dir());
        Ok(())
    }

    #[test]
    fn only_the_expected_startup_can_confirm_installer_handoff() -> anyhow::Result<()> {
        let home = tempfile::tempdir()?;
        let previous = "0.4.3";
        let expected = "0.4.4";
        assert!(Startup::load(home.path())?.is_none());
        let mut startup = Startup {
            previous_version: previous.into(),
            expected_version: expected.into(),
            state: StartupState::Pending,
        };
        startup.save(home.path())?;
        confirm_startup(home.path(), previous)?;
        assert!(Startup::load(home.path())?.unwrap().state == StartupState::Pending);
        confirm_startup(home.path(), expected)?;
        assert!(Startup::load(home.path())?.unwrap().state == StartupState::Verified);
        startup.state = StartupState::HandoffFailed;
        startup.save(home.path())?;
        confirm_startup(home.path(), expected)?;
        assert!(Startup::load(home.path())?.unwrap().state == StartupState::HandoffFailed);
        Ok(())
    }

    #[cfg(all(windows, feature = "updater-release", target_arch = "x86_64"))]
    #[test]
    fn release_channel_defaults_to_stable_and_reloads_the_saved_beta_choice() -> anyhow::Result<()>
    {
        let home = tempfile::tempdir()?;
        assert_eq!(ReleaseChannel::load(home.path()), ReleaseChannel::Stable);
        let endpoint = Url::parse("https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/omnilist-desktop-updates/windows/x86_64/latest.json")?;
        let beta = production_beta_endpoint(&endpoint).unwrap();
        assert_eq!(beta.as_str(), "https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/omnilist-desktop-beta/windows/x86_64/latest.json");
        let fixture = Url::parse("https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/omnilist-desktop-verification/windows/x86_64/latest.json")?;
        assert!(production_beta_endpoint(&fixture).is_none());
        ReleaseChannel::Beta.save(home.path())?;
        assert_eq!(ReleaseChannel::load(home.path()), ReleaseChannel::Beta);
        ReleaseChannel::Stable.save(home.path())?;
        assert_eq!(ReleaseChannel::load(home.path()), ReleaseChannel::Stable);
        std::fs::write(home.path().join(ReleaseChannel::FILE), b"invalid")?;
        assert_eq!(ReleaseChannel::load(home.path()), ReleaseChannel::Stable);
        Ok(())
    }

    #[cfg(all(windows, feature = "updater-release", target_arch = "x86_64"))]
    #[test]
    fn release_configuration_rejects_unsafe_urls_and_empty_keys() {
        let address = "/windows/x86_64/latest.json";
        for origin in [
            "http://updates.omnilist.dev",
            "https://127.0.0.1",
            "https://localhost",
            "https://updates.example.org",
            "https://updates.omnilist.dev:8443",
            "https://user@updates.omnilist.dev",
        ] {
            assert!(!valid_release_feed(
                &Url::parse(&format!("{origin}{address}")).unwrap()
            ));
        }
        assert!(valid_release_feed(
            &Url::parse(&format!("https://updates.omnilist.dev{address}")).unwrap()
        ));
        assert!(!valid_release_feed(
            &Url::parse(&format!(
                "https://updates.omnilist.dev{address}?key=changing"
            ))
            .unwrap()
        ));
        assert!(!signing_configured(&tauri::Config::default(), false));
    }
}
