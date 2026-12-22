use tauri_plugin_opener::OpenerExt;

// A tag can come from a paired PC. Never accept a URL, command or path from it.
fn asset_name(tag: &str, android: bool, arm64: bool) -> Result<String, String> {
    let version = tag.strip_prefix('v').unwrap_or(tag);
    if version.len() > 48
        || !(2..=3).contains(&version.split('.').count())
        || version
            .split('.')
            .any(|part| part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit()))
    {
        return Err("Invalid release version.".into());
    }
    if android {
        let abi = if arm64 { "arm64" } else { "universal" };
        Ok(format!("RyanEngine-{version}-{abi}.apk"))
    } else {
        Ok(format!("RyanEngine_{version}_x64-setup.exe"))
    }
}

#[tauri::command]
pub fn open_update(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    let asset = asset_name(
        &tag,
        cfg!(target_os = "android"),
        cfg!(target_arch = "aarch64"),
    )?;
    app.opener()
        .open_url(
            format!("https://github.com/CallMeRyanYT/RyanEngine/releases/download/{tag}/{asset}"),
            None::<String>,
        )
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
fn installer_path(app: &tauri::AppHandle, tag: &str) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .download_dir()
        .map_err(|_| "Downloads folder unavailable.")?;
    Ok(dir.join(asset_name(tag, false, false)?))
}

#[cfg(windows)]
#[tauri::command]
pub fn show_installer(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    let path = installer_path(&app, &tag)?;
    if !path.is_file() {
        return Err("Installer no longer in Downloads. Download it again.".into());
    }
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
#[tauri::command]
pub async fn download_installer(app: tauri::AppHandle, tag: String) -> Result<(), String> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = BUSY
        .try_lock()
        .map_err(|_| "A download is already in progress.")?;
    let path = installer_path(&app, &tag)?;
    save_installer(&tag, &path).await
}

#[cfg(windows)]
async fn save_installer(tag: &str, destination: &std::path::Path) -> Result<(), String> {
    use crate::relay::github_cli;
    use sha2::{Digest, Sha256};
    use std::{fs::File, io::Read, process::Stdio, time::Duration};
    use tokio::time::timeout;

    fn matches(path: &std::path::Path, digest: &str) -> bool {
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        let mut hash = Sha256::new();
        let mut buf = [0u8; 65536];
        loop {
            match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => hash.update(&buf[..n]),
                Err(_) => return false,
            }
        }
        let hex: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        digest.strip_prefix("sha256:") == Some(hex.as_str())
    }

    let name = asset_name(tag, false, false)?;
    let manifest = timeout(
        Duration::from_secs(20),
        github_cli()?
            .args([
                "api",
                "--hostname",
                "github.com",
                &format!("repos/CallMeRyanYT/RyanEngine/releases/tags/{tag}"),
                "--jq",
                &format!(r#".assets[] | select(.name=="{name}") | .digest"#),
            ])
            .output(),
    )
    .await
    .map_err(|_| "GitHub timed out.")?
    .map_err(|_| "Cannot start GitHub CLI.")?;
    let digest = String::from_utf8_lossy(&manifest.stdout).trim().to_owned();
    if !manifest.status.success() || !digest.starts_with("sha256:") || digest.len() != 71 {
        return Err("Could not find a verified Windows installer on GitHub.".into());
    }
    if destination.exists() {
        return if matches(destination, &digest) {
            Ok(())
        } else {
            Err(
                "A different file with this name already exists in Downloads. Move it first."
                    .into(),
            )
        };
    }

    // Stream into a temporary file. No partial executable, overwrite or auto-run.
    let temp =
        tempfile::NamedTempFile::new_in(destination.parent().ok_or("Missing download folder.")?)
            .map_err(|_| "Cannot write to Downloads.")?;
    let output = temp
        .reopen()
        .map_err(|_| "Cannot open the temporary download.")?;
    let status = timeout(
        Duration::from_secs(600),
        github_cli()?
            .args([
                "release",
                "download",
                tag,
                "--repo",
                "github.com/CallMeRyanYT/RyanEngine",
                "--pattern",
                &name,
                "--output",
                "-",
            ])
            .stdout(Stdio::from(output))
            .stderr(Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| "Download timed out.")?
    .map_err(|_| "Cannot start GitHub CLI.")?;
    if !status.success() {
        return Err("Download failed. Check your connection or GitHub CLI sign-in.".into());
    }
    if !matches(temp.path(), &digest) {
        return Err("The installer did not match GitHub’s checksum. Download discarded.".into());
    }
    temp.persist_noclobber(destination)
        .map_err(|_| "Cannot save the installer in Downloads.")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_release_assets() {
        assert_eq!(
            asset_name("v1.4.0", false, false).unwrap(),
            "RyanEngine_1.4.0_x64-setup.exe"
        );
        assert_eq!(
            asset_name("v1.4.0", true, true).unwrap(),
            "RyanEngine-1.4.0-arm64.apk"
        );
        assert_eq!(
            asset_name("1.4.0", true, false).unwrap(),
            "RyanEngine-1.4.0-universal.apk"
        );
        for tag in [
            "",
            "../evil",
            "-v",
            "1..3",
            "v1.2.3?x",
            "1.2/other",
            "v1.2.3\n",
            "1.2.3.4",
        ] {
            assert!(asset_name(tag, false, false).is_err());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires private GitHub release access"]
    async fn download_and_verify_release() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder
            .path()
            .join(asset_name("v1.4.0", false, false).unwrap());
        save_installer("v1.4.0", &file).await.unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().len(), 72_013_423);
        save_installer("v1.4.0", &file).await.unwrap();
        std::fs::write(&file, b"existing").unwrap();
        assert!(save_installer("v1.4.0", &file).await.is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"existing");
    }
}
