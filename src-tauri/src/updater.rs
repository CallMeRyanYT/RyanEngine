//! Unified Cross-Platform GitHub Releases Auto-Updater (Windows `.exe` + Android `.apk`).
//!
//! - Uses `reqwest` with `rustls-tls` so it compiles identically on Windows and Android NDK.
//! - Supports private GitHub repositories via user-provided read-only token OR optional
//!   gitignored build-time env var `RYANENGINE_UPDATE_TOKEN`.
//! - Strips `Authorization` on cross-host redirects to GitHub's signed S3 download URLs
//!   so private release downloads never return HTTP 400/403.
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

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubReleaseAsset {
    pub id: u64,
    pub name: String,
    pub size: u64,
    pub digest: Option<String>,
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
    pub phase: String,
}

fn resolve_token(user_token: Option<String>) -> Option<String> {
    if let Some(tok) = user_token {
        let trimmed = tok.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    if let Some(build_tok) = option_env!("RYANENGINE_UPDATE_TOKEN") {
        let trimmed = build_tok.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    None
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

async fn fetch_release(base: &str, token: Option<&str>) -> Result<GitHubReleaseResponse, String> {
    let client = build_api_client(true)?;
    let request = |suffix: &str| {
        let mut req = client
            .get(format!("{base}{suffix}"))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(Duration::from_secs(20));
        if let Some(tok) = token {
            req = req.bearer_auth(tok);
        }
        req.send()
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
    if !latest.status().is_success() {
        return Err(github_error(latest).await);
    }
    latest.json().await.map_err(parse_error)
}

#[tauri::command]
pub async fn check_app_update(github_token: Option<String>) -> Result<UpdateCheckResult, String> {
    let token = resolve_token(github_token);
    let base = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases");
    let release = fetch_release(&base, token.as_deref()).await?;

    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let cmp = compare_semver(&release.tag_name, &current_version)?;
    let has_update = cmp == Ordering::Greater;

    let selected = select_release_asset(
        &release.assets,
        cfg!(target_os = "android"),
        cfg!(target_arch = "aarch64"),
    );

    Ok(UpdateCheckResult {
        has_update,
        current_version,
        latest_version: release.tag_name,
        release_notes: release.body.unwrap_or_default(),
        asset_id: selected.map(|a| a.id),
        asset_name: selected.map(|a| a.name.clone()),
        asset_size: selected.map(|a| a.size),
        expected_sha256: selected.and_then(|a| a.digest.clone()),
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
    asset_id: u64,
    destination: &Path,
    expected_sha256: Option<&str>,
    token: Option<String>,
) -> Result<(), String> {
    // Request 1: GitHub API asset endpoint with redirect::Policy::none() so we can
    // strip the Authorization header on the cross-host redirect to S3/Azure blob storage.
    let no_redirect_client = build_api_client(false)?;
    let api_url = format!(
        "https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases/assets/{asset_id}"
    );
    let mut req = no_redirect_client
        .get(&api_url)
        .header("Accept", "application/octet-stream")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .timeout(Duration::from_secs(30));
    if let Some(ref tok) = token {
        req = req.header("Authorization", format!("Bearer {tok}"));
    }

    let first_resp = req
        .send()
        .await
        .map_err(|e| format!("Could not start update download: {e}"))?;

    let status = first_resp.status();
    let stream_resp = if status.is_redirection() {
        let loc = first_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| "GitHub redirect missing Location header.".to_owned())?
            .to_owned();
        // Request 2: Plain client WITHOUT Authorization header for the signed blob URL
        let blob_client = build_api_client(true)?;
        let resp = blob_client
            .get(&loc)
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
    } else if status.is_success() {
        first_resp
    } else {
        return Err(github_error(first_resp).await);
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
fn launch_windows_installer(
    installer_path: &Path,
    silent_install: bool,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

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
        let escape_ps = |s: &str| s.replace('\'', "''");
        let ps_script = format!(
            "Start-Sleep -Seconds 2; \
             $p = Start-Process -FilePath '{}' -ArgumentList '/S' -Wait -PassThru; \
             $exe = '{}'; \
             if (-not (Test-Path $exe)) {{ $exe = Join-Path $env:LOCALAPPDATA 'RyanEngine\\ryanengine.exe' }}; \
             if (Test-Path $exe) {{ Start-Process -FilePath $exe }}; \
             Remove-Item -Force -ErrorAction SilentlyContinue '{}'",
            escape_ps(&installer_str),
            escape_ps(&current_exe),
            escape_ps(&installer_str),
        );

        std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &ps_script,
            ])
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn()
            .map_err(|e| format!("Could not launch silent update helper: {e}"))?;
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
    asset_id: u64,
    asset_name: String,
    expected_sha256: Option<String>,
    github_token: Option<String>,
    silent_install: Option<bool>,
) -> Result<String, String> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = BUSY
        .try_lock()
        .map_err(|_| "An update download is already in progress.".to_owned())?;

    let is_android = cfg!(target_os = "android");
    let safe_name = sanitize_asset_name(&asset_name, is_android)?;
    let destination = update_destination_path(&app, &safe_name)?;
    let token = resolve_token(github_token);

    download_verified_asset(
        &app,
        asset_id,
        &destination,
        expected_sha256.as_deref(),
        token,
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
    #[ignore = "requires a GitHub token with read access to RyanEngine"]
    async fn live_release_check() {
        let token = std::env::var("RYAN_LIVE_TEST_TOKEN").expect("missing test token");
        let result = check_app_update(Some(format!("  {token}\r\n")))
            .await
            .unwrap();
        assert!(result.asset_id.is_some() && result.expected_sha256.is_some());
        println!("{} {:?}", result.latest_version, result.asset_name);
    }

    #[tokio::test]
    async fn release_fallback_preserves_headers_and_skips_drafts() {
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
                    r#"{"message":"Resource not accessible"}"#,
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
                for expected in [
                    "authorization: bearer sample",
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
        let token = resolve_token(Some("  sample\n".to_owned()));
        let result = fetch_release(&base, token.as_deref()).await.unwrap();
        assert_eq!(result.tag_name, "v3.0");
        let error = fetch_release(&base, token.as_deref()).await.unwrap_err();
        assert_eq!(
            error,
            "GitHub HTTP 403 · CallMeRyanYT/RyanEngine · Resource not accessible"
        );
        task.await.unwrap();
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
            },
            GitHubReleaseAsset {
                id: 2,
                name: "RyanEngine_1.4.5_x64-setup.exe".into(),
                size: 72_000_000,
                digest: Some("sha256:aaaa".into()),
            },
            GitHubReleaseAsset {
                id: 3,
                name: "RyanEngine-1.4.5-arm64.apk".into(),
                size: 82_000_000,
                digest: Some("sha256:bbbb".into()),
            },
            GitHubReleaseAsset {
                id: 4,
                name: "RyanEngine-1.4.5-universal.apk".into(),
                size: 320_000_000,
                digest: Some("sha256:cccc".into()),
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
}
