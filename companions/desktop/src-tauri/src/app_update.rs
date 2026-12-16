use std::path::Path;

use serde::Serialize;
#[cfg(all(windows, feature = "app-updater"))]
use {
    reqwest::Url,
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
    offer: Mutex<Option<CheckedUpdate>>,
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
            return Ok(Self::release(config));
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
                    offer: Mutex::new(None),
                }),
            })
        }
    }
    fn release(_config: &tauri::Config) -> Self {
        #[cfg(all(windows, feature = "updater-release"))]
        if let Some(endpoint) = option_env!("OMNILIST_UPDATE_FEED")
            .and_then(|address| Url::parse(address).ok())
            .filter(valid_release_feed)
            .filter(|_| signing_configured(_config, false))
        {
            return Self {
                channel: Some(Channel {
                    fixture: false,
                    endpoint,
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
        use std::io::Write;
        let mut temp = tempfile::NamedTempFile::new_in(home)?;
        temp.write_all(&serde_json::to_vec_pretty(self)?)?;
        temp.as_file().sync_all()?;
        temp.persist(home.join(Self::FILE))?;
        Ok(())
    }
}

pub(crate) fn confirm_startup(home: &Path, current_version: &str) -> anyhow::Result<()> {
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
    fn accepts_package(&self, update: &Update) -> bool {
        let url = &update.download_url;
        if url.origin() != self.endpoint.origin() || update.signature.trim().is_empty() {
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
    offer: Option<Offer>,
}

#[derive(Serialize)]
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
) -> Result<Status, String> {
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
    Ok(Status {
        current_version: app.package_info().version.to_string(),
        enabled: state.enabled(),
        offer,
        last_startup: Startup::load(&storage.home)
            .map_err(|_| "Could not read the last app update status.")?,
    })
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
            .endpoints(vec![channel.endpoint.clone()])
            .map_err(|e| e.to_string())?
            .version_comparator(|current, release| release.version > current)
            .configure_client(|builder| {
                builder
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
            })
            .timeout(Duration::from_secs(20))
            .restart_after_install(true)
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
    state: tauri::State<'_, State>,
    token: String,
) -> Result<Offer, String> {
    #[cfg(not(all(windows, feature = "app-updater")))]
    {
        let _ = (state, token);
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
        Ok(checked.offer())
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
        let _exclusive = tokio::time::timeout(Duration::from_secs(2), storage.operations.write())
            .await
            .map_err(|_| "Wait for the active library operation to finish.")?;
        let mut startup = Startup {
            previous_version: app.package_info().version.to_string(),
            expected_version: checked.update.version.clone(),
            state: StartupState::Pending,
        };
        startup
            .save(&storage.home)
            .map_err(|_| "Could not record the app update. The installer was not started.")?;
        if let Err(error) = checked.update.install(bytes) {
            startup.state = StartupState::HandoffFailed;
            let _ = startup.save(&storage.home);
            return Err(error.to_string());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
