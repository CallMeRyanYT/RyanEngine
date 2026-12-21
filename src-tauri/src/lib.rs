use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
mod relay;

#[cfg(windows)]
#[tauri::command]
fn open_extension(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let folder = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("RyanEngine-Extension");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    for (name, content) in [
        (
            "manifest.json",
            include_bytes!("../../relay/extension/manifest.json").as_slice(),
        ),
        (
            "background.js",
            include_bytes!("../../relay/extension/background.js").as_slice(),
        ),
        (
            "content.js",
            include_bytes!("../../relay/extension/content.js").as_slice(),
        ),
    ] {
        std::fs::write(folder.join(name), content).map_err(|e| e.to_string())?;
    }
    let path = folder.to_string_lossy().into_owned();
    app.opener()
        .open_path(&path, None::<String>)
        .map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command]
fn open_releases(app: tauri::AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(
            "https://github.com/CallMeRyanYT/RyanEngine/releases/latest",
            None::<String>,
        )
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(windows)]
    let builder = builder
        .manage(relay::Host::default())
        .invoke_handler(tauri::generate_handler![
            open_releases,
            open_extension,
            relay::interfaces,
            relay::start_host,
            relay::stop_host,
            relay::latest_version
        ]);
    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![open_releases]);
    builder
        .run(tauri::generate_context!())
        .expect("error while running RyanEngine");
}
