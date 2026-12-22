use tauri_plugin_opener::OpenerExt;

mod overlay;
mod relay;
mod updates;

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
        .plugin(tauri_plugin_opener::init())
        .manage(relay::Host::default())
        .manage(overlay::FloatingWindowState::default());

    #[cfg(windows)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_releases,
        updates::open_update,
        open_extension,
        updates::download_installer,
        updates::show_installer,
        relay::interfaces,
        relay::start_host,
        relay::stop_host,
        relay::start_phone_relay,
        relay::stop_phone_relay,
        relay::latest_version,
        overlay::check_overlay_permission,
        overlay::request_overlay_permission,
        overlay::enter_floating_mode,
        overlay::exit_floating_mode,
        overlay::update_floating_state,
        overlay::check_accessibility_enabled,
        overlay::open_accessibility_settings,
        overlay::check_board_calibrated,
        overlay::start_board_calibration,
        overlay::execute_accessibility_move,
        overlay::cancel_accessibility_move
    ]);

    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_releases,
        updates::open_update,
        relay::stop_host,
        relay::start_phone_relay,
        relay::stop_phone_relay,
        overlay::check_overlay_permission,
        overlay::request_overlay_permission,
        overlay::enter_floating_mode,
        overlay::exit_floating_mode,
        overlay::update_floating_state,
        overlay::check_accessibility_enabled,
        overlay::open_accessibility_settings,
        overlay::check_board_calibrated,
        overlay::start_board_calibration,
        overlay::execute_accessibility_move,
        overlay::cancel_accessibility_move
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running RyanEngine");
}
