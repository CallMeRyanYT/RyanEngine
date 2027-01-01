//! Unified Cross-Platform GitHub Releases Auto-Updater (Windows `.exe` + Android `.apk`).
//!
//! - Uses `reqwest` with `rustls-tls` so it compiles identically on Windows and Android NDK.
//! - Connects directly to the public `CallMeRyanYT/RyanEngine` GitHub Releases with ZERO tokens.
//! - Falls back to GitHub's web `/releases/latest` redirect if `api.github.com` hits the
//!   unauthenticated 60/hr IP rate limit, and downloads assets directly from `browser_download_url`.
//! - Streams bytes to disk with throttled `update-download-progress` events and mandatory
//!   SHA-256 verification whenever GitHub provides an asset `digest`.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::Emitter;
use tokio::io::AsyncWriteExt;

const REPO_OWNER: &str = "CallMeRyanYT";
const REPO_NAME: &str = "RyanEngine";
const USER_AGENT: &str = "RyanEngine-Updater";
const PUBLIC_DOWNLOAD_PREFIX: &str =
    "https://github.com/CallMeRyanYT/RyanEngine/releases/download/";
const PUBLIC_RELEASES_LATEST_WEB: &str =
    "https://github.com/CallMeRyanYT/RyanEngine/releases/latest";

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubReleaseAsset {
    pub id: u64,
    pub name: String,
    pub size: u64,
    pub digest: Option<String>,
    pub browser_download_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseResponse {
    tag_name: String,
    body: Option<String>,
    assets: Vec<GitHubReleaseAsset>,
    draft: bool,
    published_at: Option<String>,
}

#[derive(Deserialize)]
struct GitHubError {
    message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_notes: String,
    pub asset_id: Option<u64>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub expected_sha256: Option<String>,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
    pub phase: String,
}

pub fn parse_tag_from_release_location(location: &str) -> Option<String> {
    let trimmed = location.trim();
    let idx = trimmed.find("/releases/tag/")?;
    let after = &trimmed[idx + "/releases/tag/".len()..];
    let tag = after.split(['?', '#', '/']).next()?.trim();
    if parse_semver(tag).is_ok() {
        Some(tag.to_owned())
    } else {
        None
    }
}

pub fn validate_public_download_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with(PUBLIC_DOWNLOAD_PREFIX) || trimmed.contains("..") {
        return Err("Refusing untrusted update download URL.".into());
    }
    Ok(trimmed.to_owned())
}

pub fn parse_semver(raw: &str) -> Result<(u64, u64, u64), String> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    if trimmed.is_empty() || trimmed.len() > 48 {
        return Err("Unrecognized release version tag.".into());
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if !(2..=3).contains(&parts.len()) {
        return Err("Unrecognized release version tag.".into());
    }
    let mut nums = [0u64; 3];
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Unrecognized release version tag.".into());
        }
        nums[idx] = part
            .parse::<u64>()
            .map_err(|_| "Unrecognized release version tag.".to_owned())?;
    }
    Ok((nums[0], nums[1], nums[2]))
}

pub fn compare_semver(latest: &str, current: &str) -> Result<Ordering, String> {
    Ok(parse_semver(latest)?.cmp(&parse_semver(current)?))
}

pub fn select_release_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    android: bool,
    arm64: bool,
) -> Option<&'a GitHubReleaseAsset> {
    if android {
        let apks: Vec<&GitHubReleaseAsset> = assets
            .iter()
            .filter(|a| a.name.to_ascii_lowercase().ends_with(".apk"))
            .collect();
        if arm64 {
            if let Some(found) = apks
                .iter()
                .find(|a| a.name.to_ascii_lowercase().contains("arm64"))
            {
                return Some(*found);
            }
        }
        if let Some(found) = apks
            .iter()
            .find(|a| a.name.to_ascii_lowercase().contains("universal"))
        {
            return Some(*found);
        }
        return apks.first().copied();
    }

    let exes: Vec<&GitHubReleaseAsset> = assets
        .iter()
        .filter(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
        .collect();
    if let Some(nsis) = exes
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with("-setup.exe"))
    {
        return Some(*nsis);
    }
    exes.first().copied()
}

pub fn normalize_sha256_hex(raw: &str) -> Option<String> {
    let hex = raw.trim().strip_prefix("sha256:").unwrap_or(raw.trim());
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

fn sanitize_asset_name(name: &str, android: bool) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("Invalid update asset filename.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if android && !lower.ends_with(".apk") {
        return Err("Android updates must be .apk files.".into());
    }
    if !android && !lower.ends_with(".exe") {
        return Err("Windows updates must be .exe installers.".into());
    }
    Ok(trimmed.to_owned())
}

fn build_api_client(follow_redirects: bool) -> Result<reqwest::Client, String> {
    let policy = if follow_redirects {
        reqwest::redirect::Policy::limited(5)
    } else {
        reqwest::redirect::Policy::none()
    };
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .redirect(policy)
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Could not initialize HTTP client: {e}"))
}

async fn github_error(resp: reqwest::Response) -> String {
    let status = resp.status();
    let message = resp
        .json::<GitHubError>()
        .await
        .map(|err| err.message)
        .unwrap_or_else(|_| {
            status
                .canonical_reason()
                .unwrap_or("Request failed")
                .to_owned()
        });
    format!(
        "GitHub HTTP {} · {REPO_OWNER}/{REPO_NAME} · {message}",
        status.as_u16()
    )
}

async fn fetch_release_via_web_redirect(
    web_latest_url: &str,
    android: bool,
    arm64: bool,
) -> Result<GitHubReleaseResponse, String> {
    let no_redirect = build_api_client(false)?;
    let resp = no_redirect
        .get(web_latest_url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "Could not reach GitHub. Check your internet connection.".to_owned())?;

    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "GitHub Releases did not return a latest release redirect.".to_owned())?;
    let tag = parse_tag_from_release_location(location)
        .ok_or_else(|| "Could not parse latest release version from GitHub.".to_owned())?;
    let ver = tag.strip_prefix('v').unwrap_or(&tag);

    let candidates: Vec<String> = if android {
        if arm64 {
            vec![
                format!("RyanEngine-{ver}-arm64.apk"),
                format!("RyanEngine-{ver}-universal.apk"),
            ]
        } else {
            vec![format!("RyanEngine-{ver}-universal.apk")]
        }
    } else {
        vec![format!("RyanEngine_{ver}_x64-setup.exe")]
    };

    let head_client = build_api_client(true)?;
    let mut assets = Vec::new();
    for name in candidates {
        let url = format!("{PUBLIC_DOWNLOAD_PREFIX}{tag}/{name}");
        if let Ok(head) = head_client
            .head(&url)
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            if head.status().is_success() {
                assets.push(GitHubReleaseAsset {
                    id: 0,
                    name,
                    size: head.content_length().unwrap_or(0),
                    digest: None,
                    browser_download_url: Some(url),
                });
                break;
            }
        }
    }

    Ok(GitHubReleaseResponse {
        tag_name: tag,
        body: Some(String::new()),
        assets,
        draft: false,
        published_at: None,
    })
}

async fn fetch_release(base: &str) -> Result<GitHubReleaseResponse, String> {
    let client = build_api_client(true)?;
    let request = |suffix: &str| {
        client
            .get(format!("{base}{suffix}"))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(Duration::from_secs(20))
            .send()
    };
    let network_error = |_| "Could not reach GitHub. Check your internet connection.".to_owned();
    let parse_error = |e| format!("Failed to parse GitHub release metadata: {e}");
    let latest = request("/latest").await.map_err(network_error)?;
    if latest.status() == reqwest::StatusCode::NOT_FOUND {
        let list = request("?per_page=5").await.map_err(network_error)?;
        if !list.status().is_success() {
            return Err(github_error(list).await);
        }
        let releases = list
            .json::<Vec<GitHubReleaseResponse>>()
            .await
            .map_err(parse_error)?;
        if let Some(release) = releases
            .into_iter()
            .filter(|r| !r.draft)
            .max_by(|a, b| a.published_at.cmp(&b.published_at))
        {
            return Ok(release);
        }
        return Err(format!(
            "{} · No published release found.",
            github_error(latest).await
        ));
    }
    if latest.status() == reqwest::StatusCode::FORBIDDEN
        || latest.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        if base.starts_with("https://api.github.com/") {
            if let Ok(fallback) = fetch_release_via_web_redirect(
                PUBLIC_RELEASES_LATEST_WEB,
                cfg!(target_os = "android"),
                cfg!(target_arch = "aarch64"),
            )
            .await
            {
                return Ok(fallback);
            }
        }
        return Err(github_error(latest).await);
    }
    if !latest.status().is_success() {
        return Err(github_error(latest).await);
    }
    latest.json().await.map_err(parse_error)
}

#[tauri::command]
pub async fn check_app_update(github_token: Option<String>) -> Result<UpdateCheckResult, String> {
    // Public repository: intentionally ignore any legacy token so stale/expired tokens
    // from earlier versions can never cause HTTP 401 failures.
    let _ = github_token;
    let base = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases");
    let release = fetch_release(&base).await?;

    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let cmp = compare_semver(&release.tag_name, &current_version)?;
    let has_update = cmp == Ordering::Greater;

    let selected = select_release_asset(
        &release.assets,
        cfg!(target_os = "android"),
        cfg!(target_arch = "aarch64"),
    );

    let download_url = selected.and_then(|a| {
        a.browser_download_url.clone().or_else(|| {
            Some(format!(
                "{PUBLIC_DOWNLOAD_PREFIX}{}/{}",
                release.tag_name, a.name
            ))
        })
    });

    Ok(UpdateCheckResult {
        has_update,
        current_version,
        latest_version: release.tag_name,
        release_notes: release.body.unwrap_or_default(),
        asset_id: selected.filter(|a| a.id > 0).map(|a| a.id),
        asset_name: selected.map(|a| a.name.clone()),
        asset_size: selected.map(|a| a.size),
        expected_sha256: selected.and_then(|a| a.digest.clone()),
        download_url,
    })
}

fn emit_progress(app: &tauri::AppHandle, downloaded: u64, total: u64, phase: &str) {
    let percent = if total > 0 {
        ((downloaded.saturating_mul(100)) / total).min(100) as u8
    } else {
        0
    };
    let _ = app.emit(
        "update-download-progress",
        UpdateProgressEvent {
            downloaded,
            total,
            percent,
            phase: phase.to_owned(),
        },
    );
}

#[cfg(target_os = "windows")]
fn update_destination_path(
    _app: &tauri::AppHandle,
    safe_name: &str,
) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("RyanEngine-Updates");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not prepare temp update folder: {e}"))?;
    Ok(dir.join(format!("RyanEngine-Update-{safe_name}")))
}

#[cfg(target_os = "android")]
fn update_destination_path(
    app: &tauri::AppHandle,
    _safe_name: &str,
) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Android cache directory unavailable: {e}"))?
        .join("updates");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create Android updates cache dir: {e}"))?;
    // Clean up older cached APKs before writing the new one
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.eq_ignore_ascii_case("apk"))
                .unwrap_or(false)
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    Ok(dir.join("ryanengine-update.apk"))
}

#[cfg(not(any(target_os = "windows", target_os = "android")))]
fn update_destination_path(
    _app: &tauri::AppHandle,
    safe_name: &str,
) -> Result<PathBuf, String> {
    Ok(std::env::temp_dir().join(safe_name))
}

async fn download_verified_asset(
    app: &tauri::AppHandle,
    asset_id: Option<u64>,
    download_url: Option<&str>,
    destination: &Path,
    expected_sha256: Option<&str>,
) -> Result<(), String> {
    // Public releases download directly from github.com/releases/download/... (zero API rate limit,
    // zero token required). Falls back to unauthenticated GitHub API asset endpoint if only asset_id
    // was supplied.
    let stream_resp = if let Some(raw_url) = download_url.filter(|s| !s.trim().is_empty()) {
        let verified_url = validate_public_download_url(raw_url)?;
        let client = build_api_client(true)?;
        let resp = client
            .get(&verified_url)
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(|e| format!("Failed downloading update file: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Update file download failed with HTTP {}.",
                resp.status().as_u16()
            ));
        }
        resp
    } else if let Some(id) = asset_id.filter(|id| *id > 0) {
        let client = build_api_client(true)?;
        let api_url = format!(
            "https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases/assets/{id}"
        );
        let resp = client
            .get(&api_url)
            .header("Accept", "application/octet-stream")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(|e| format!("Could not start update download: {e}"))?;
        if !resp.status().is_success() {
            return Err(github_error(resp).await);
        }
        resp
    } else {
        return Err("No downloadable update URL or asset ID was provided.".into());
    };

    let total = stream_resp.content_length().unwrap_or(0);
    emit_progress(app, 0, total, "downloading");

    let part_path = destination.with_extension("part");
    let _ = tokio::fs::remove_file(&part_path).await;
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("Could not create temp update file: {e}"))?;

    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = stream_resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("Download interrupted: {e}"));
            }
        };
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!("Disk write error during download: {e}"));
        }
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);

        if last_emit.elapsed() >= Duration::from_millis(120) {
            emit_progress(app, downloaded, total, "downloading");
            last_emit = Instant::now();
        }
    }

    if let Err(e) = file.flush().await {
        drop(file);
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(format!("Failed flushing downloaded file: {e}"));
    }
    drop(file);

    let effective_total = if total > 0 { total } else { downloaded };
    emit_progress(app, downloaded, effective_total, "verifying");

    let actual_hex: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    if let Some(expected_raw) = expected_sha256 {
        if let Some(expected_hex) = normalize_sha256_hex(expected_raw) {
            if actual_hex != expected_hex {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(
                    "SHA-256 checksum mismatch. Downloaded update was discarded for safety.".into(),
                );
            }
        }
    }

    let _ = tokio::fs::remove_file(destination).await;
    tokio::fs::rename(&part_path, destination)
        .await
        .map_err(|e| format!("Could not finalize downloaded update: {e}"))?;

    emit_progress(app, downloaded, effective_total, "installing");
    Ok(())
}

#[cfg(target_os = "windows")]
fn windows_powershell_exe() -> PathBuf {
    let sys_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let full = sys_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    if full.is_file() {
        full
    } else {
        PathBuf::from("powershell.exe")
    }
}

#[cfg(target_os = "windows")]
fn spawn_hidden_powershell_file(script_path: &Path) -> Result<std::process::Child, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    // IMPORTANT: NEVER combine DETACHED_PROCESS with CREATE_NO_WINDOW!
    // Win32 treats them as mutually exclusive for console apps like powershell.exe,
    // causing powershell.exe to exit immediately with code 0 without running the script.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    std::process::Command::new(windows_powershell_exe())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Could not launch silent update helper: {e}"))
}

#[cfg(target_os = "windows")]
fn launch_windows_installer(
    installer_path: &Path,
    silent_install: bool,
) -> Result<(), String> {
    let is_nsis = installer_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().ends_with("-setup.exe"))
        .unwrap_or(false);

    if silent_install && is_nsis {
        let current_exe = std::env::current_exe()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let installer_str = installer_path.to_string_lossy().into_owned();
        let parent_dir = installer_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir);
        let script_path = parent_dir.join("apply-update.ps1");
        let log_path = parent_dir.join("update.log");
        let parent_pid = std::process::id();
        let escape_ps = |s: &str| s.replace('\'', "''");

        let ps_script = format!(
            "$ErrorActionPreference = 'Continue'\r\n\
             $log = '{log}'\r\n\
             $parentPid = {pid}\r\n\
             $installer = '{installer}'\r\n\
             $exe = '{exe}'\r\n\
             function Write-Log([string]$m) {{ \"[$(Get-Date -Format o)] $m\" | Out-File -FilePath $log -Append -Encoding utf8 }}\r\n\
             Remove-Item -Force -ErrorAction SilentlyContinue $log\r\n\
             Write-Log \"Starting RyanEngine update helper (parentPid=$parentPid)\"\r\n\
             $deadline = (Get-Date).AddSeconds(15)\r\n\
             while ((Get-Date) -lt $deadline) {{\r\n\
               if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {{ break }}\r\n\
               Start-Sleep -Milliseconds 250\r\n\
             }}\r\n\
             if (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) {{\r\n\
               Write-Log \"Parent still alive after 15s; forcing exit\"\r\n\
               Stop-Process -Id $parentPid -Force -ErrorAction SilentlyContinue\r\n\
               Start-Sleep -Milliseconds 500\r\n\
             }}\r\n\
             Start-Sleep -Milliseconds 700\r\n\
             Write-Log \"Running NSIS silent installer: $installer\"\r\n\
             $p = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru\r\n\
             Write-Log \"NSIS exit code: $($p.ExitCode)\"\r\n\
             if ($p.ExitCode -ne 0) {{\r\n\
               Write-Log \"Silent install returned non-zero; opening interactive installer\"\r\n\
               Start-Process -FilePath $installer\r\n\
               exit $p.ExitCode\r\n\
             }}\r\n\
             Start-Sleep -Milliseconds 500\r\n\
             if (-not (Test-Path $exe)) {{ $exe = Join-Path $env:LOCALAPPDATA 'RyanEngine\\ryanengine.exe' }}\r\n\
             if (Test-Path $exe) {{\r\n\
               Write-Log \"Relaunching RyanEngine: $exe\"\r\n\
               Start-Process -FilePath $exe\r\n\
             }} else {{\r\n\
               Write-Log \"Installed executable not found at $exe\"\r\n\
             }}\r\n\
             Remove-Item -Force -ErrorAction SilentlyContinue $installer\r\n\
             Remove-Item -Force -ErrorAction SilentlyContinue $MyInvocation.MyCommand.Path\r\n",
            log = escape_ps(&log_path.to_string_lossy()),
            pid = parent_pid,
            installer = escape_ps(&installer_str),
            exe = escape_ps(&current_exe),
        );

        std::fs::write(&script_path, ps_script)
            .map_err(|e| format!("Could not write Windows update helper script: {e}"))?;
        let _child = spawn_hidden_powershell_file(&script_path)?;
    } else {
        std::process::Command::new(installer_path)
            .spawn()
            .map_err(|e| format!("Could not launch installer: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn can_install_packages() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        crate::overlay::android_jni::call_bool_0("canInstallPackages")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

#[tauri::command]
pub fn request_install_permission() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::overlay::android_jni::call_void_0("requestInstallPermission")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub async fn download_and_install_update(
    app: tauri::AppHandle,
    host: tauri::State<'_, crate::relay::Host>,
    asset_id: Option<u64>,
    asset_name: String,
    download_url: Option<String>,
    expected_sha256: Option<String>,
    github_token: Option<String>,
    silent_install: Option<bool>,
) -> Result<String, String> {
    let _ = github_token;
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = BUSY
        .try_lock()
        .map_err(|_| "An update download is already in progress.".to_owned())?;

    let is_android = cfg!(target_os = "android");
    let safe_name = sanitize_asset_name(&asset_name, is_android)?;
    let destination = update_destination_path(&app, &safe_name)?;

    download_verified_asset(
        &app,
        asset_id,
        download_url.as_deref(),
        &destination,
        expected_sha256.as_deref(),
    )
    .await?;

    #[cfg(target_os = "windows")]
    {
        crate::relay::shutdown_host(&host).await;
        launch_windows_installer(&destination, silent_install.unwrap_or(true))?;
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            app_handle.exit(0);
        });
        return Ok("INSTALLING_WINDOWS".into());
    }

    #[cfg(target_os = "android")]
    {
        let _ = (&host, silent_install);
        let allowed = crate::overlay::android_jni::call_bool_0("canInstallPackages")?;
        if !allowed {
            let _ = crate::overlay::android_jni::call_void_0("requestInstallPermission");
            return Ok(
                "PERMISSION_REQUIRED: Allow 'Install unknown apps' for RyanEngine, then tap Update Now again."
                    .into(),
            );
        }
        let path_str = destination.to_string_lossy().into_owned();
        if !crate::overlay::android_jni::call_bool_str("compatibleUpdate", &path_str)? {
            return Err("Update blocked. The APK must be a newer RyanEngine build signed by the same certificate as this installation. Check whether you installed a debug build.".into());
        }
        let launched = crate::overlay::android_jni::call_bool_str("installApk", &path_str)?;
        if !launched {
            return Err("Could not open Android package installer for downloaded APK.".into());
        }
        return Ok("INSTALL_PROMPTED".into());
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = (&host, silent_install);
        Ok(destination.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "hits live public GitHub Releases without any token"]
    async fn live_release_check() {
        let result = check_app_update(None).await.unwrap();
        assert!(result.download_url.is_some());
        println!("{} {:?}", result.latest_version, result.asset_name);
    }

    #[tokio::test]
    async fn public_release_check_sends_no_auth_and_skips_drafts() {
        use tokio::io::AsyncBufReadExt;
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/releases", server.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for (path, status, body) in [
                ("/latest", "404 Not Found", r#"{"message":"Not Found"}"#),
                (
                    "?per_page=5",
                    "200 OK",
                    r#"[
                    {"tag_name":"v4.0","draft":true,"published_at":"2026-03-01","assets":[]},
                    {"tag_name":"v2.0","draft":false,"published_at":"2026-01-01","assets":[]},
                    {"tag_name":"v3.0","draft":false,"published_at":"2026-02-01","assets":[]}
                ]"#,
                ),
                (
                    "/latest",
                    "403 Forbidden",
                    r#"{"message":"API rate limit exceeded"}"#,
                ),
            ] {
                let (mut stream, _) = server.accept().await.unwrap();
                let mut lines = tokio::io::BufReader::new(&mut stream).lines();
                let first = lines.next_line().await.unwrap().unwrap();
                assert_eq!(first, format!("GET /releases{path} HTTP/1.1"));
                let mut headers = Vec::new();
                while let Some(line) = lines.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                    headers.push(line.to_ascii_lowercase());
                }
                assert!(
                    !headers.iter().any(|h| h.starts_with("authorization:")),
                    "public checks must not send Authorization headers"
                );
                for expected in [
                    "user-agent: ryanengine-updater",
                    "accept: application/vnd.github+json",
                    "x-github-api-version: 2022-11-28",
                ] {
                    assert!(headers.iter().any(|h| h == expected));
                }
                let response = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let result = fetch_release(&base).await.unwrap();
        assert_eq!(result.tag_name, "v3.0");
        let error = fetch_release(&base).await.unwrap_err();
        assert_eq!(
            error,
            "GitHub HTTP 403 · CallMeRyanYT/RyanEngine · API rate limit exceeded"
        );
        task.await.unwrap();
    }

    #[test]
    fn parses_web_redirect_tags_and_validates_public_download_urls() {
        assert_eq!(
            parse_tag_from_release_location(
                "https://github.com/CallMeRyanYT/RyanEngine/releases/tag/v1.5.1"
            )
            .as_deref(),
            Some("v1.5.1")
        );
        assert!(parse_tag_from_release_location(
            "https://github.com/CallMeRyanYT/RyanEngine/releases/tag/not-a-ver"
        )
        .is_none());
        assert!(validate_public_download_url(
            "https://github.com/CallMeRyanYT/RyanEngine/releases/download/v1.5.1/RyanEngine_1.5.1_x64-setup.exe"
        )
        .is_ok());
        assert!(validate_public_download_url("https://evil.example/payload.exe").is_err());
        assert!(validate_public_download_url(
            "https://github.com/CallMeRyanYT/RyanEngine/releases/download/../evil.exe"
        )
        .is_err());
    }

    #[test]
    fn compares_semver_tags_accurately() {
        assert_eq!(compare_semver("v1.4.5", "1.4.4").unwrap(), Ordering::Greater);
        assert_eq!(compare_semver("v1.10.0", "1.4.9").unwrap(), Ordering::Greater);
        assert_eq!(compare_semver("1.4", "1.4.0").unwrap(), Ordering::Equal);
        assert_eq!(compare_semver("v1.4.3", "1.4.4").unwrap(), Ordering::Less);
        assert!(compare_semver("invalid-tag", "1.4.4").is_err());
    }

    #[test]
    fn selects_platform_assets_correctly() {
        let assets = vec![
            GitHubReleaseAsset {
                id: 1,
                name: "RyanEngine-Extension.zip".into(),
                size: 8000,
                digest: None,
                browser_download_url: None,
            },
            GitHubReleaseAsset {
                id: 2,
                name: "RyanEngine_1.4.5_x64-setup.exe".into(),
                size: 72_000_000,
                digest: Some("sha256:aaaa".into()),
                browser_download_url: Some(
                    "https://github.com/CallMeRyanYT/RyanEngine/releases/download/v1.4.5/RyanEngine_1.4.5_x64-setup.exe"
                        .into(),
                ),
            },
            GitHubReleaseAsset {
                id: 3,
                name: "RyanEngine-1.4.5-arm64.apk".into(),
                size: 82_000_000,
                digest: Some("sha256:bbbb".into()),
                browser_download_url: None,
            },
            GitHubReleaseAsset {
                id: 4,
                name: "RyanEngine-1.4.5-universal.apk".into(),
                size: 320_000_000,
                digest: Some("sha256:cccc".into()),
                browser_download_url: None,
            },
        ];

        assert_eq!(select_release_asset(&assets, false, false).unwrap().id, 2);
        assert_eq!(select_release_asset(&assets, true, true).unwrap().id, 3);
        assert_eq!(select_release_asset(&assets, true, false).unwrap().id, 4);

        // Fallback to universal when arm64 asset is missing
        let no_arm64 = vec![assets[0].clone(), assets[3].clone()];
        assert_eq!(select_release_asset(&no_arm64, true, true).unwrap().id, 4);
    }

    #[test]
    fn rejects_invalid_sha256_and_unsafe_asset_names() {
        let valid = "a".repeat(64);
        assert_eq!(
            normalize_sha256_hex(&format!("sha256:{valid}")).as_deref(),
            Some(valid.as_str())
        );
        assert!(normalize_sha256_hex("sha256:not-a-hash").is_none());
        assert!(sanitize_asset_name("../evil.exe", false).is_err());
        assert!(sanitize_asset_name("RyanEngine.apk", false).is_err());
        assert!(sanitize_asset_name("RyanEngine.exe", true).is_err());
        assert!(sanitize_asset_name("RyanEngine_1.4.5_x64-setup.exe", false).is_ok());
        assert!(sanitize_asset_name("RyanEngine-1.4.5-arm64.apk", true).is_ok());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn hidden_powershell_helper_actually_executes_script() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("probe.ps1");
        let marker = dir.path().join("marker.txt");
        let marker_escaped = marker.to_string_lossy().replace('\'', "''");
        std::fs::write(
            &script,
            format!("'HELPER_OK' | Out-File -FilePath '{marker_escaped}' -Encoding ascii\r\n"),
        )
        .unwrap();

        let mut child = spawn_hidden_powershell_file(&script).unwrap();
        let status = child.wait().unwrap();
        assert!(status.success(), "helper exited with {status:?}");
        let content = std::fs::read_to_string(&marker).unwrap_or_default();
        assert!(
            content.contains("HELPER_OK"),
            "hidden powershell helper did not execute script body (got: {content:?})"
        );
    }
}
