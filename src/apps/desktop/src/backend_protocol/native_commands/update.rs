//! In-app updates of the native (NSH) desktop.
//!
//! The native app keeps OpenBitFun's own update channel instead of NSH's
//! package updater: the same release manifests (`latest-v1.json` on GitHub,
//! mirrored on openbitfun.com), the same minisign release key, the same
//! staged-download semantics (download never installs; `pending.json` is
//! committed last; an unreadable record is kept, never deleted) and the same
//! command and event shapes, so the UI's update menu works unchanged.
//!
//! The native bundle is its own installation format: it reads the manifest's
//! `<os>-<arch>-nsh` platform entry (for example `darwin-aarch64-nsh`), keeps
//! its cache apart from the Tauri build's (`app-updates-nsh`), and only an
//! archive that carries the native runner and UI can replace it. The feed can
//! serve a signed macOS bundle, Windows setup executable or portable ZIP,
//! and Linux portable tarball under their native platform keys.

use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{arg_or_default, DispatchFuture};
use crate::api::update_api::{
    self, DownloadCancellation, InstallPendingUpdateRequest, PendingUpdateRecord, CANCEL_DOWNLOAD,
    PROGRESS_EVENT, UPDATE,
};
use crate::host::NativeHost;

mod schedule;

/// `package_kind` of a staged native bundle.
fn package_kind() -> Result<&'static str, String> {
    #[cfg(windows)]
    if crate::update_maintenance::windows_setup_managed()? {
        return Ok("nsh-setup");
    }
    Ok(match std::env::consts::OS {
        "windows" => "nsh-zip",
        "linux" => "nsh-tar",
        _ => "nsh-app",
    })
}

fn local_update_supported() -> bool {
    cfg!(any(target_os = "macos", windows, target_os = "linux"))
}

fn is_v2_beta(version: &semver::Version) -> bool {
    (version.major, version.minor, version.patch) == (2, 0, 0)
        && version.build.is_empty()
        && version
            .pre
            .as_str()
            .strip_prefix("beta.")
            .is_some_and(|number| {
                !number.is_empty()
                    && !number.starts_with('0')
                    && number.bytes().all(|byte| byte.is_ascii_digit())
            })
}

pub(crate) fn start_automatic_updates(host: &Arc<NativeHost>) {
    if !local_update_supported() || release_pubkey().is_none() || cfg!(debug_assertions) {
        return;
    }
    use openbitfun_core::service::config::{subscribe_config_updates, ConfigUpdateEvent};
    let mut foreground = host.shell().update_foreground();
    let host = Arc::downgrade(host);
    tokio::spawn(async move {
        let mut config_events = subscribe_config_updates();
        let mut started = None;
        let mut startup = true;
        let mut previous_foreground = false;
        let mut previous_enabled = None;
        let mut force_check = false;
        loop {
            let Some(host) = host.upgrade() else { return };
            let active = *foreground.borrow_and_update();
            let enabled = automatic_updates_enabled(&host).await;
            force_check |= previous_enabled == Some(false) && enabled;
            if previous_foreground != active || previous_enabled != Some(enabled) {
                let _ = host.emit("update://state", Value::Null);
            }
            previous_foreground = active;
            previous_enabled = Some(enabled);
            let mut delay = 60_000;
            if active && enabled {
                let now = schedule::now();
                let first_check = *started.get_or_insert_with(|| {
                    tokio::time::Instant::now() + std::time::Duration::from_secs(5)
                });
                let remaining = first_check.saturating_duration_since(tokio::time::Instant::now());
                if !remaining.is_zero() {
                    delay = remaining.as_millis().max(1) as u64;
                } else if let Ok((kind, dir)) =
                    package_kind().and_then(|kind| cache_dir(kind).map(|dir| (kind, dir)))
                {
                    let due = schedule::policy(&dir).due(crate::VERSION, now, startup);
                    if force_check || due <= now {
                        delay = 1_000;
                        if let Ok(_update) = UPDATE.get_or_init(Default::default).try_lock() {
                            if let Ok(_check) = schedule::CHECK.try_lock() {
                                force_check = false;
                                startup = false;
                                if let Err(error) = check_and_record(&host, &dir, kind).await {
                                    log::warn!("Automatic desktop update check failed: {error}");
                                }
                                delay = 0;
                            }
                        }
                    } else {
                        startup = false;
                        delay = schedule::policy(&dir)
                            .due(crate::VERSION, now, false)
                            .saturating_sub(now);
                    }
                }
            }
            drop(host);
            tokio::select! {
                _ = schedule::wait(&mut foreground, delay) => {},
                _ = async {
                    if let Some(events) = &mut config_events {
                        loop {
                            match events.recv().await {
                                Ok(ConfigUpdateEvent::AppUpdated | ConfigUpdateEvent::ConfigReloaded)
                                | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                                Ok(_) => {}
                            }
                        }
                        config_events = None;
                    }
                    std::future::pending::<()>().await;
                } => {},
            }
        }
    });
}

async fn automatic_updates_enabled(host: &NativeHost) -> bool {
    let Ok(state) = host.command_state::<crate::api::app_state::AppState>("automatic update")
    else {
        return false;
    };
    state
        .config_service
        .get_config::<bool>(Some("app.auto_update"))
        .await
        .unwrap_or(false)
}

/// The release key the build was signed for. Packaging passes the public key
/// the Tauri build injects into its updater config (`TAURI_UPDATER_PUBKEY`).
fn release_pubkey() -> Option<&'static str> {
    option_env!("OPENBITFUN_NATIVE_UPDATER_PUBKEY")
        .or(option_env!("TAURI_UPDATER_PUBKEY"))
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

const NO_RELEASE_KEY: &str = "In-app updates are not available in this build: it was not packaged with the release signing key. Download the latest version from openbitfun.com";

/// The manifest platform entry of the native bundle on this machine.
fn platform_key() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    format!("{os}-{}-nsh", std::env::consts::ARCH)
}

/// Manifest URLs in the order they are tried. Development builds may point at
/// a local manifest with `OPENBITFUN_NATIVE_UPDATER_ENDPOINT`.
fn endpoints() -> Vec<String> {
    if cfg!(any(debug_assertions, feature = "devtools")) {
        if let Ok(endpoint) = std::env::var("OPENBITFUN_NATIVE_UPDATER_ENDPOINT") {
            if !endpoint.trim().is_empty() {
                return vec![endpoint.trim().to_string()];
            }
        }
    }
    vec![
        crate::api::system_api::GITHUB_UPDATER_ENDPOINT.to_string(),
        crate::api::system_api::OPENBITFUN_UPDATER_ENDPOINT.to_string(),
    ]
}

fn current_version() -> Result<semver::Version, String> {
    semver::Version::parse(crate::VERSION).map_err(|error| error.to_string())
}

fn cache_dir(kind: &str) -> Result<PathBuf, String> {
    let cache_name = if current_version().is_ok_and(|version| is_v2_beta(&version)) {
        "app-updates-nsh-v2-beta"
    } else {
        "app-updates-nsh"
    };
    let cache_name = if kind == "nsh-setup" {
        format!("{cache_name}-setup")
    } else {
        cache_name.to_string()
    };
    if crate::e2e_storage_guard_enabled() {
        return Ok(openbitfun_core::infrastructure::get_path_manager_arc()
            .user_data_dir()
            .join(cache_name));
    }
    dirs::cache_dir()
        .map(|dir| dir.join("com.openbitfun.desktop").join(cache_name))
        .ok_or_else(|| "The cache directory of this user is unavailable".to_string())
}

#[derive(Debug, Clone, Deserialize)]
struct ManifestPlatform {
    #[serde(flatten)]
    package: DownloadAsset,
    #[serde(default)]
    setup: Option<DownloadAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct DownloadAsset {
    url: String,
    signature: String,
}

#[derive(Debug, Clone, Deserialize)]
struct Manifest {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    platforms: std::collections::HashMap<String, ManifestPlatform>,
}

/// A newer native release, as the manifest describes it.
#[derive(Debug, Clone)]
struct Release {
    version: semver::Version,
    notes: Option<String>,
    date: Option<String>,
    platform: Option<DownloadAsset>,
}

/// Reads `manifest` for `platform`: `None` when it is not newer than
/// `current`.
fn release_from_manifest(
    manifest: Manifest,
    current: &semver::Version,
    platform: &str,
    kind: &str,
) -> Result<Option<Release>, String> {
    let version = semver::Version::parse(manifest.version.trim_start_matches('v'))
        .map_err(|error| format!("The update manifest has an invalid version: {error}"))?;
    if is_v2_beta(current) && !is_v2_beta(&version) {
        return Err("The 2.0 Beta update feed returned a version outside its channel".into());
    }
    if version <= *current {
        return Ok(None);
    }
    Ok(Some(Release {
        version,
        notes: manifest.notes,
        date: manifest.pub_date,
        platform: manifest.platforms.get(platform).and_then(|entry| {
            if kind == "nsh-setup" {
                entry.setup.clone()
            } else {
                Some(entry.package.clone())
            }
        }),
    }))
}

fn http_client() -> Result<reqwest::Client, String> {
    crate::ensure_rustls_crypto_provider();
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .read_timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())
}

/// Asks the endpoints in order; like Tauri's updater, only an unreachable
/// endpoint or an HTTP error falls through to the next one.
async fn latest_release(client: &reqwest::Client, kind: &str) -> Result<Option<Release>, String> {
    let current = current_version()?;
    let platform = platform_key();
    let mut last_error = String::from("no update endpoint is configured");
    for endpoint in endpoints() {
        let response = match client
            .get(&endpoint)
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
        {
            Ok(response) => response,
            Err(error) => {
                log::warn!(
                    "Native updater endpoint unavailable: endpoint={}, error={}",
                    endpoint,
                    error
                );
                last_error = error.to_string();
                continue;
            }
        };
        let manifest: Manifest = response
            .json()
            .await
            .map_err(|error| format!("The update manifest could not be read: {error}"))?;
        return release_from_manifest(manifest, &current, &platform, kind);
    }
    Err(format!("Could not reach the update service: {last_error}"))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckResponse {
    update_available: bool,
    current_version: String,
    latest_version: Option<String>,
    release_notes: Option<String>,
    release_date: Option<String>,
}

fn check_response(release: Option<&Release>) -> CheckResponse {
    match release {
        Some(release) if release.platform.is_some() => CheckResponse {
            update_available: true,
            current_version: crate::VERSION.to_string(),
            latest_version: Some(release.version.to_string()),
            release_notes: release.notes.clone(),
            release_date: release.date.clone(),
        },
        _ => CheckResponse {
            update_available: false,
            current_version: crate::VERSION.to_string(),
            latest_version: None,
            release_notes: None,
            release_date: None,
        },
    }
}

async fn check_and_record(
    host: &NativeHost,
    dir: &std::path::Path,
    kind: &str,
) -> Result<CheckResponse, String> {
    let started = schedule::now();
    let result = match http_client() {
        Ok(client) => latest_release(&client, kind)
            .await
            .map(|release| check_response(release.as_ref())),
        Err(error) => Err(error),
    };
    schedule::policy(dir).record(dir, started, &result);
    schedule::WAKE.notify_one();
    let _ = host.emit("update://state", Value::Null);
    result
}

pub(in crate::backend_protocol) fn check_for_updates(
    host: &Arc<NativeHost>,
    args: Value,
) -> DispatchFuture<'_> {
    let _ = args;
    Box::pin(async move {
        if release_pubkey().is_none() {
            return Err(NO_RELEASE_KEY.to_string());
        }
        let kind = package_kind()?;
        let dir = cache_dir(kind)?;
        let response = if let Ok(_check) = schedule::CHECK.try_lock() {
            check_and_record(host, &dir, kind).await?
        } else {
            let _check = schedule::CHECK.lock().await;
            let previous = schedule::policy(&dir).last_result();
            match previous {
                Some(result) => result?,
                None => check_and_record(host, &dir, kind).await?,
            }
        };
        serde_json::to_value(response).map_err(|error| error.to_string())
    })
}

pub(in crate::backend_protocol) fn get_pending_update(
    host: &Arc<NativeHost>,
    args: Value,
) -> DispatchFuture<'_> {
    Box::pin(async move {
        #[derive(Default, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct StatusRequest {
            #[serde(default)]
            include_download: bool,
        }
        let request: StatusRequest = arg_or_default(&args, "request", "get_pending_update")?;
        if request.include_download {
            let active = download_progress().clone();
            if active.is_some() {
                return Ok(json!({ "pending": null, "download": active }));
            }
        }
        let kind = package_kind()?;
        let dir = cache_dir(kind)?;
        let current = current_version()?;
        let pending = tokio::task::spawn_blocking(move || {
            update_api::read_record_for_kind(&dir, &current, &update_api::platform(), kind)?
                .map(|record| update_api::pending_response(&dir, record))
                .transpose()
        })
        .await
        .map_err(|error| error.to_string())??;
        if request.include_download {
            let enabled = automatic_updates_enabled(host).await;
            let dir = cache_dir(kind)?;
            let policy = schedule::policy(&dir);
            let now = schedule::now();
            let available = policy.available(crate::VERSION, now);
            let reminder_at = match &pending {
                Some(pending) if pending.install_error.is_none() => {
                    policy.reminder(schedule::Stage::Ready, &pending.version, now)
                }
                None if enabled && !cfg!(debug_assertions) => available
                    .and_then(|version| policy.reminder(schedule::Stage::Available, version, now)),
                _ => None,
            };
            Ok(
                json!({ "pending": pending, "download": null, "available": available.map(|version| json!({ "version": version })), "reminderAt": reminder_at }),
            )
        } else {
            serde_json::to_value(pending).map_err(|error| error.to_string())
        }
    })
}

pub(in crate::backend_protocol) fn app_update_reminder(
    host: &Arc<NativeHost>,
    args: Value,
) -> DispatchFuture<'_> {
    Box::pin(async move {
        #[derive(Deserialize)]
        struct Request {
            stage: schedule::Stage,
            version: String,
            action: schedule::Action,
        }
        let request: Request = super::arg(&args, "request", "app_update_reminder")?;
        let kind = package_kind()?;
        let dir = cache_dir(kind)?;
        let now = schedule::now();
        let current = current_version()?;
        let applicable = match request.stage {
            schedule::Stage::Available => {
                schedule::policy(&dir).available(crate::VERSION, now)
                    == Some(request.version.as_str())
            }
            schedule::Stage::Ready => {
                update_api::read_record_for_kind(&dir, &current, &update_api::platform(), kind)?
                    .is_some_and(|pending| pending.version == request.version)
            }
        };
        if !applicable {
            return Err("This update is no longer available".into());
        }
        schedule::policy(&dir).update_reminder(
            &dir,
            request.stage,
            request.version,
            request.action,
            now,
        )?;
        let _ = host.emit("update://state", Value::Null);
        Ok(Value::Null)
    })
}

const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);
const UNSUPPORTED_IN_PLACE_UPDATE: &str = "This installation does not support in-place updates; download the new version from GitHub Releases";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    version: String,
    phase: DownloadPhase,
    downloaded: u64,
    total: Option<u64>,
    fraction: Option<f64>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum DownloadPhase {
    Downloading,
    Verifying,
}

fn download_progress() -> std::sync::MutexGuard<'static, Option<DownloadProgress>> {
    static PROGRESS: std::sync::Mutex<Option<DownloadProgress>> = std::sync::Mutex::new(None);
    PROGRESS.lock().unwrap_or_else(|error| error.into_inner())
}

struct DownloadActivity<'a> {
    host: &'a NativeHost,
    version: String,
}

impl DownloadActivity<'_> {
    fn report(&self, phase: DownloadPhase, downloaded: u64, total: Option<u64>) {
        let progress = DownloadProgress {
            version: self.version.clone(),
            phase,
            downloaded,
            total,
            fraction: total
                .filter(|total| *total > 0)
                .map(|total| downloaded.min(total) as f64 / total as f64),
        };
        *download_progress() = Some(progress.clone());
        let _ = self.host.emit(PROGRESS_EVENT, progress);
    }
}

impl Drop for DownloadActivity<'_> {
    fn drop(&mut self) {
        *download_progress() = None;
    }
}

async fn download(
    host: &NativeHost,
    request: update_api::DownloadUpdateRequest,
) -> Result<update_api::PendingUpdateResponse, String> {
    let current = current_version()?;
    if !local_update_supported() {
        return Err(UNSUPPORTED_IN_PLACE_UPDATE.to_string());
    }
    let pubkey = release_pubkey().ok_or_else(|| NO_RELEASE_KEY.to_string())?;
    let kind = package_kind()?;
    let _operation = UPDATE.get_or_init(Default::default).lock().await;
    let dir = cache_dir(kind)?;
    // A second request may have waited for the first download to finish.
    // Reuse the staged version even if the feed advances or goes offline.
    let expected = request
        .expected_version
        .as_deref()
        .and_then(|value| semver::Version::parse(value).ok());
    let cached = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || {
            let record =
                update_api::read_record_for_kind(&dir, &current, &update_api::platform(), kind)?;
            if let Some(record) = &record {
                update_api::verify_package_file(&dir.join(record.package_name()?), record, pubkey)?;
            }
            Ok::<_, String>(record)
        }
    })
    .await
    .map_err(|error| error.to_string())?;
    // A manual retry can replace an unreadable record after verifying a fresh download.
    let cached = cached.ok().flatten();
    if let (Some(record), Some(expected)) = (&cached, &expected) {
        if staged_version_satisfies(record, expected) {
            return Ok(record.response());
        }
    }
    let release = latest_release(&http_client()?, kind)
        .await?
        .ok_or_else(|| "No update available".to_string())?;
    let version = release.version.to_string();
    request.validate_version(&version)?;
    if let Some(record) = cached {
        if staged_version_satisfies(&record, &release.version) {
            return Ok(record.response());
        }
    }
    let platform = release.platform.ok_or_else(|| {
        format!("Version {version} has no package for this installation format yet")
    })?;
    schedule::policy(&dir).update_reminder(
        &dir,
        schedule::Stage::Available,
        version.clone(),
        schedule::Action::Restore,
        schedule::now(),
    )?;
    let activity = DownloadActivity { host, version };
    activity.report(DownloadPhase::Downloading, 0, None);
    let result = stage_download(&activity, platform, dir, pubkey, kind).await;
    let version = activity.version.clone();
    drop(activity);
    schedule::WAKE.notify_one();
    match &result {
        Ok(pending) => {
            let _ = host.emit("openbitfun-update-ready", pending);
        }
        Err(error) => {
            let _ = host.emit(
                "openbitfun-update-failed",
                json!({ "version": version, "error": error }),
            );
        }
    }
    result
}

fn staged_version_satisfies(record: &PendingUpdateRecord, expected: &semver::Version) -> bool {
    semver::Version::parse(&record.version).is_ok_and(|pending| pending >= *expected)
}

async fn stage_download(
    activity: &DownloadActivity<'_>,
    platform: DownloadAsset,
    dir: PathBuf,
    pubkey: &str,
    kind: &'static str,
) -> Result<update_api::PendingUpdateResponse, String> {
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
    *CANCEL_DOWNLOAD
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "Download cancellation state is unavailable".to_string())? = Some(cancel_tx);
    let cancellation = DownloadCancellation;
    let transfer_dir = dir.clone();
    let transfer = async {
        use futures::StreamExt;
        use tokio::io::AsyncWriteExt;

        let client = http_client()?;
        let response = client
            .get(&platform.url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| format!("The update download failed: {error}"))?;
        let total = response.content_length();
        if let Some(len) = total {
            if len > MAX_ARCHIVE_BYTES {
                return Err(format!(
                    "Update archive exceeds maximum size limit ({} MiB)",
                    MAX_ARCHIVE_BYTES / (1024 * 1024)
                ));
            }
        }
        activity.report(DownloadPhase::Downloading, 0, total);
        // Stream directly to a temporary file inside the update cache directory
        // so large archives never sit in RAM.
        let temp_file = tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&transfer_dir).map_err(|e| e.to_string())?;
            tempfile::NamedTempFile::new_in(&transfer_dir).map_err(|e| e.to_string())
        })
        .await
        .map_err(|error| error.to_string())??;
        let async_file = temp_file
            .as_file()
            .try_clone()
            .map_err(|error| format!("Failed to prepare update temp file: {error}"))?;
        let mut writer =
            tokio::io::BufWriter::with_capacity(64 * 1024, tokio::fs::File::from_std(async_file));
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit = std::time::Instant::now()
            .checked_sub(PROGRESS_EMIT_INTERVAL)
            .unwrap_or_else(std::time::Instant::now);
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|error| format!("The update download failed: {error}"))?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_ARCHIVE_BYTES {
                return Err(format!(
                    "Update archive exceeds maximum size limit ({} MiB)",
                    MAX_ARCHIVE_BYTES / (1024 * 1024)
                ));
            }
            hasher.update(&chunk);
            writer
                .write_all(&chunk)
                .await
                .map_err(|error| format!("Failed to write update archive: {error}"))?;
            if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                last_emit = std::time::Instant::now();
                activity.report(DownloadPhase::Downloading, downloaded, total);
            }
        }
        writer
            .flush()
            .await
            .map_err(|error| format!("Failed to flush update archive: {error}"))?;
        drop(writer);
        activity.report(DownloadPhase::Verifying, downloaded, total);
        let sha256 = format!("{:x}", hasher.finalize());
        Ok::<_, String>((temp_file, sha256))
    };
    let (temp_file, sha256) = tokio::select! {
        result = transfer => result?,
        _ = cancel_rx => return Err("Update download canceled".into()),
    };
    // Finalization cannot be canceled midway through committing pending.json.
    drop(cancellation);
    let record = PendingUpdateRecord {
        version: activity.version.clone(),
        platform: update_api::platform(),
        signature: platform.signature,
        sha256,
        package_kind: Some(kind.to_string()),
    };
    let pubkey = pubkey.to_string();
    tokio::task::spawn_blocking(move || {
        // Verify before anything is committed: a bad signature leaves no record.
        update_api::verify_package_file(temp_file.path(), &record, &pubkey)?;
        #[cfg(target_os = "macos")]
        validate_native_archive_reader(std::io::BufReader::new(
            temp_file.reopen().map_err(|error| error.to_string())?,
        ))?;
        #[cfg(target_os = "linux")]
        crate::update_maintenance::validate_portable_update(temp_file.path())?;
        #[cfg(windows)]
        if kind == "nsh-setup" {
            crate::update_maintenance::validate_windows_setup(temp_file.path())?;
        } else {
            crate::update_maintenance::validate_portable_update(temp_file.path())?;
        }
        update_api::commit_package_file(&dir, &record, temp_file)?;
        Ok::<_, String>(record.response())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// The archive must hold exactly one application bundle with the native
/// runner in it, so a Tauri package can never be staged for this install.
#[cfg(test)]
fn validate_native_archive(bytes: &[u8]) -> Result<(), String> {
    validate_native_archive_reader(bytes)
}

#[cfg(any(target_os = "macos", test))]
fn validate_native_archive_reader<R: std::io::Read>(reader: R) -> Result<(), String> {
    let runner = std::env::current_exe()
        .ok()
        .and_then(|exe| {
            exe.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "openbitfun-nsh".to_string());
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(reader));
    let mut bundles = std::collections::HashSet::new();
    let mut has_runner = false;
    let mut has_ui_bundle = false;
    for entry in archive.entries().map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry
            .path()
            .map_err(|error| error.to_string())?
            .into_owned();
        let parts: Vec<String> = path
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
                std::path::Component::CurDir => None,
                _ => Some(String::from("..")),
            })
            .collect();
        if parts.iter().any(|part| part == "..") {
            return Err("The update archive has an invalid path".to_string());
        }
        if let Some(bundle) = parts.first().filter(|part| part.ends_with(".app")) {
            bundles.insert(bundle.clone());
            if parts.len() == 4
                && parts[1] == "Contents"
                && parts[2] == "MacOS"
                && parts[3] == runner
            {
                has_runner = true;
            }
            // The NSH UI bundle tells a native bundle from a Tauri one, whose
            // executable may carry the same name.
            if parts.len() == 5
                && parts[1] == "Contents"
                && parts[2] == "Resources"
                && parts[3] == "nsh"
                && parts[4] == "bundle.nshc"
            {
                has_ui_bundle = true;
            }
        }
    }
    if bundles.len() != 1 {
        return Err("The update archive must contain one application bundle".to_string());
    }
    if !has_runner || !has_ui_bundle {
        return Err(format!(
            "The update archive is not a native desktop bundle (it needs Contents/MacOS/{runner} and Contents/Resources/nsh/bundle.nshc)"
        ));
    }
    Ok(())
}

pub(in crate::backend_protocol) fn download_update(
    host: &Arc<NativeHost>,
    args: Value,
) -> DispatchFuture<'_> {
    Box::pin(async move {
        let request: update_api::DownloadUpdateRequest =
            arg_or_default(&args, "request", "download_update")?;
        let response = download(host, request).await?;
        serde_json::to_value(response).map_err(|error| error.to_string())
    })
}

async fn install(host: &NativeHost, version: String) -> Result<(), String> {
    let current = current_version()?;
    if !local_update_supported() {
        return Err(UNSUPPORTED_IN_PLACE_UPDATE.to_string());
    }
    let operation = if cfg!(target_os = "macos") {
        "app.restart"
    } else {
        "app.quit"
    };
    if !host.shell().offers(operation) {
        return Err("The attached desktop shell cannot restart for an update".into());
    }
    let pubkey = release_pubkey().ok_or_else(|| NO_RELEASE_KEY.to_string())?;
    let _operation = UPDATE
        .get_or_init(Default::default)
        .try_lock()
        .map_err(|_| "An update operation is already in progress".to_string())?;
    let kind = package_kind()?;
    let dir = cache_dir(kind)?;
    #[cfg_attr(target_os = "macos", allow(unused_variables))]
    let handoff = tokio::task::spawn_blocking(move || {
        let record =
            update_api::read_record_for_kind(&dir, &current, &update_api::platform(), kind)?
                .ok_or_else(|| "No downloaded update is available".to_string())?;
        if record.version != version {
            return Err("The downloaded update has changed; reopen About before installing".into());
        }
        if update_api::pending_response(&dir, record.clone())
            .is_ok_and(|pending| pending.reboot_required == Some(true))
        {
            return Err("Restart Windows to finish installing the OpenBitFun update.".into());
        }
        let path = dir.join(record.package_name()?);
        update_api::verify_package_file(&path, &record, pubkey)?;
        #[cfg(target_os = "macos")]
        {
            crate::update_maintenance::install_native_app_bundle_file(&path)?;
            Ok::<(), String>(())
        }
        #[cfg(any(windows, target_os = "linux"))]
        {
            #[cfg(windows)]
            if kind == "nsh-setup" {
                return crate::update_maintenance::handoff_windows_setup_update(
                    &path,
                    &record,
                    pubkey,
                    &dir.join(update_api::RECEIPT_NAME),
                );
            }
            crate::update_maintenance::handoff_portable_update(
                &path,
                &version,
                &dir.join(update_api::RECEIPT_NAME),
            )
        }
    })
    .await
    .map_err(|error| error.to_string())??;
    let result = host
        .shell_request(
            operation,
            Value::Null,
            crate::host::shell::SHELL_REQUEST_TIMEOUT,
        )
        .await;
    #[cfg(any(windows, target_os = "linux"))]
    if let Err(error) = &result {
        if let Err(recovery) = handoff.cancel() {
            return Err(format!("{error}; {recovery}"));
        }
    }
    result.map(|_| ())
}

pub(in crate::backend_protocol) fn install_pending_update(
    host: &Arc<NativeHost>,
    args: Value,
) -> DispatchFuture<'_> {
    Box::pin(async move {
        let request: InstallPendingUpdateRequest =
            super::arg(&args, "request", "install_pending_update")?;
        install(host, request.version).await?;
        Ok(Value::Null)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(version: &str, platforms: Value) -> Manifest {
        serde_json::from_value(json!({
            "version": version,
            "notes": "n",
            "pub_date": "2026-11-20T00:00:00Z",
            "platforms": platforms,
            "futureField": true,
        }))
        .unwrap()
    }

    #[test]
    fn v2_beta_only_accepts_newer_numbered_betas() {
        let current = semver::Version::parse("2.0.0-beta.1").unwrap();
        let platforms = json!({
            "windows-x86_64-nsh": { "url": "https://example.test/update.zip", "signature": "s" },
        });
        let check = |version| {
            release_from_manifest(
                manifest(version, platforms.clone()),
                &current,
                "windows-x86_64-nsh",
                "nsh-zip",
            )
        };
        assert!(check("2.0.0-beta.2").unwrap().unwrap().platform.is_some());
        assert!(check("2.0.0-beta.1").unwrap().is_none());
        for version in ["1.0.13", "2.0.0", "2.0.0-beta.2+other", "2.0.1-beta.1"] {
            assert!(check(version).is_err(), "{version}");
        }
    }

    #[test]
    fn portable_updates_follow_semver_across_release_types() {
        let current = semver::Version::parse("2.0.0-rc.1").unwrap();
        let platforms = json!({
            "windows-x86_64-nsh": { "url": "https://example.test/update.zip", "signature": "s" },
        });
        let check = |version| {
            release_from_manifest(
                manifest(version, platforms.clone()),
                &current,
                "windows-x86_64-nsh",
                "nsh-zip",
            )
        };
        assert!(check("2.0.0-rc.2").unwrap().unwrap().platform.is_some());
        assert!(check("2.0.0").unwrap().unwrap().platform.is_some());
        assert!(check("2.0.0-rc.1").unwrap().is_none());
        assert!(check("1.99.0").unwrap().is_none());
    }

    #[test]
    fn only_the_native_platform_entry_of_a_newer_release_is_offered() {
        let current = semver::Version::parse("1.0.0").unwrap();
        let platforms = json!({
            "darwin-aarch64": { "url": "https://x/tauri.app.tar.gz", "signature": "s" },
            "darwin-aarch64-nsh": { "url": "https://x/nsh.app.tar.gz", "signature": "s2" },
        });
        let release = release_from_manifest(
            manifest("v1.1.0", platforms.clone()),
            &current,
            "darwin-aarch64-nsh",
            "nsh-app",
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            release.platform.as_ref().unwrap().url,
            "https://x/nsh.app.tar.gz"
        );
        let response = check_response(Some(&release));
        assert!(response.update_available);
        assert_eq!(response.latest_version.as_deref(), Some("1.1.0"));
        // A release without a native package is not offered to the native app.
        let tauri_only = release_from_manifest(
            manifest(
                "1.1.0",
                json!({ "darwin-aarch64": platforms["darwin-aarch64"] }),
            ),
            &current,
            "darwin-aarch64-nsh",
            "nsh-app",
        )
        .unwrap();
        assert!(!check_response(tauri_only.as_ref()).update_available);
        // Same or older versions are not updates.
        assert!(release_from_manifest(
            manifest("1.0.0", platforms),
            &current,
            "darwin-aarch64-nsh",
            "nsh-app",
        )
        .unwrap()
        .is_none());
        assert_eq!(
            serde_json::to_value(check_response(None)).unwrap()["updateAvailable"],
            false
        );
    }

    #[test]
    fn windows_setup_and_portable_installations_select_their_own_signed_payload() {
        let version = semver::Version::parse("2.0.0-beta.2").unwrap();
        let platform = "windows-x86_64-nsh";
        let mut assets = json!({
            "windows-x86_64-nsh": {
                "url": "https://example.test/update.zip",
                "signature": "portable-signature",
            },
        });
        let release = |assets: &Value, kind| {
            release_from_manifest(
                manifest("2.0.0-beta.3", assets.clone()),
                &version,
                platform,
                kind,
            )
            .unwrap()
            .unwrap()
            .platform
        };
        assert!(release(&assets, "nsh-setup").is_none());
        assets[platform]["setup"] = json!({
            "url": "https://example.test/update.exe",
            "signature": "setup-signature",
        });
        assert_eq!(
            release(&assets, "nsh-setup").unwrap().signature,
            "setup-signature"
        );
        assert_eq!(
            release(&assets, "nsh-zip").unwrap().signature,
            "portable-signature"
        );
    }

    #[test]
    fn platform_keys_name_the_native_format() {
        assert!(platform_key().ends_with("-nsh"));
        if cfg!(target_os = "macos") {
            assert!(platform_key().starts_with("darwin-"));
        }
    }

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tar = tar::Builder::new(encoder);
        for (name, contents) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(contents.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_data(&mut header, name, *contents).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn only_a_bundle_with_the_running_executable_can_be_staged() {
        let runner = std::env::current_exe()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let own = format!("OpenBitFun.app/Contents/MacOS/{runner}");
        assert!(validate_native_archive(&archive(&[
            ("OpenBitFun.app/Contents/Info.plist", b"p"),
            (own.as_str(), b"x"),
            ("OpenBitFun.app/Contents/Resources/nsh/bundle.nshc", b"b"),
        ]))
        .is_ok());
        // A Tauri bundle whose executable has the same name is refused.
        assert!(validate_native_archive(&archive(&[
            ("OpenBitFun.app/Contents/Info.plist", b"p"),
            (own.as_str(), b"x"),
        ]))
        .is_err());
        assert!(validate_native_archive(&archive(&[(
            "OpenBitFun.app/Contents/MacOS/OpenBitFun",
            b"x"
        )]))
        .is_err());
        assert!(validate_native_archive(&archive(&[
            (own.as_str(), b"x"),
            ("Other.app/Contents/Info.plist", b"p"),
        ]))
        .is_err());
    }

    #[test]
    fn native_records_are_kept_apart_from_tauri_records() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = b"package";
        let record = PendingUpdateRecord {
            version: "2.0.0".into(),
            platform: update_api::platform(),
            signature: "sig".into(),
            sha256: format!("{:x}", Sha256::digest(bytes)),
            package_kind: Some("nsh-app".into()),
        };
        update_api::save_package(dir.path(), &record, bytes).unwrap();
        let current = semver::Version::parse("1.0.0").unwrap();
        assert!(update_api::read_record_for_kind(
            dir.path(),
            &current,
            &update_api::platform(),
            "nsh-app"
        )
        .unwrap()
        .is_some());
        let error =
            update_api::read_record_for_kind(dir.path(), &current, &update_api::platform(), "app")
                .unwrap_err();
        assert!(error.contains("installation format"), "{error}");
    }
}
