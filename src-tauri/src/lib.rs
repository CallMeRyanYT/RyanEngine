use tauri_plugin_opener::OpenerExt;

mod overlay;
mod relay;
mod updater;
mod updates;

#[cfg(desktop)]
pub struct TrayBehaviorState {
    pub minimize_to_tray: std::sync::atomic::AtomicBool,
    pub relay_status_item: std::sync::Mutex<Option<tauri::menu::MenuItem<tauri::Wry>>>,
}

#[cfg(desktop)]
impl Default for TrayBehaviorState {
    fn default() -> Self {
        Self {
            minimize_to_tray: std::sync::atomic::AtomicBool::new(true),
            relay_status_item: std::sync::Mutex::new(None),
        }
    }
}

#[cfg(desktop)]
fn restore_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn set_minimize_to_tray(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use std::sync::atomic::Ordering;
        use tauri::Manager;
        let state = app.state::<TrayBehaviorState>();
        state.minimize_to_tray.store(enabled, Ordering::Relaxed);
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, enabled);
    }
    Ok(())
}

#[tauri::command]
fn set_tray_relay_status(app: tauri::AppHandle, status: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        let clean = status.trim();
        if !clean.is_empty() && clean.len() <= 96 {
            let state = app.state::<TrayBehaviorState>();
            let item = state
                .relay_status_item
                .lock()
                .ok()
                .and_then(|guard| guard.clone());
            if let Some(item) = item {
                let _ = item.set_text(clean);
            }
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, status);
    }
    Ok(())
}

#[tauri::command]
async fn quit_app(app: tauri::AppHandle, host: tauri::State<'_, relay::Host>) -> Result<(), String> {
    relay::shutdown_host(&host).await;
    app.exit(0);
    Ok(())
}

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
            "icon-16.png",
            include_bytes!("../../relay/extension/icon-16.png").as_slice(),
        ),
        (
            "icon-32.png",
            include_bytes!("../../relay/extension/icon-32.png").as_slice(),
        ),
        (
            "icon-48.png",
            include_bytes!("../../relay/extension/icon-48.png").as_slice(),
        ),
        (
            "icon-128.png",
            include_bytes!("../../relay/extension/icon-128.png").as_slice(),
        ),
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
    let builder = tauri::Builder::default();

    // Handle repeat launches before starting another window, tray icon or relay.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        restore_main_window(app);
    }));

    let builder = builder
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_opener::init())
        .manage(relay::Host::default())
        .manage(overlay::FloatingWindowState::default());

    #[cfg(desktop)]
    let builder = builder
        .manage(TrayBehaviorState::default())
        .setup(|app| {
            use tauri::menu::{Menu, MenuItem};
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
            use tauri::Manager;

            #[cfg(windows)]
            relay::listen_on_startup(app.state::<relay::Host>().inner());

            let open_item = MenuItem::with_id(app, "open", "Open RyanEngine", true, None::<&str>)?;
            let status_item = MenuItem::with_id(
                app,
                "relay_status",
                "Relay Status: Standby",
                false,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit RyanEngine", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &status_item, &quit_item])?;

            if let Ok(mut guard) = app.state::<TrayBehaviorState>().relay_status_item.lock() {
                *guard = Some(status_item);
            }

            let mut tray_builder = TrayIconBuilder::with_id("ryanengine-tray")
                .tooltip("RyanEngine (Background Sync Ready)")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => restore_main_window(app),
                    "quit" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let host = handle.state::<relay::Host>();
                            relay::shutdown_host(&host).await;
                            handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        restore_main_window(tray.app_handle());
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    use std::sync::atomic::Ordering;
                    use tauri::Manager;
                    let should_hide = window
                        .app_handle()
                        .state::<TrayBehaviorState>()
                        .minimize_to_tray
                        .load(Ordering::Relaxed);
                    if should_hide {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        let handle = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            let host = handle.state::<relay::Host>();
                            relay::shutdown_host(&host).await;
                        });
                    }
                }
            }
        });

    #[cfg(windows)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_releases,
        updates::open_update,
        open_extension,
        updates::download_installer,
        updates::show_installer,
        updater::check_app_update,
        updater::download_and_install_update,
        updater::can_install_packages,
        updater::request_install_permission,
        set_minimize_to_tray,
        set_tray_relay_status,
        quit_app,
        relay::interfaces,
        relay::start_host,
        relay::stop_host,
        relay::discover_host,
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
        overlay::cancel_accessibility_move,
        overlay::start_phone_app_sync,
        overlay::stop_phone_app_sync,
        overlay::rescan_phone_app_board,
        overlay::flip_phone_app_orientation,
        overlay::export_phone_web_connector
    ]);

    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        open_releases,
        updates::open_update,
        updater::check_app_update,
        updater::download_and_install_update,
        updater::can_install_packages,
        updater::request_install_permission,
        set_minimize_to_tray,
        set_tray_relay_status,
        quit_app,
        relay::stop_host,
        relay::discover_host,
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
        overlay::cancel_accessibility_move,
        overlay::start_phone_app_sync,
        overlay::stop_phone_app_sync,
        overlay::rescan_phone_app_board,
        overlay::flip_phone_app_orientation,
        overlay::export_phone_web_connector
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running RyanEngine");
}
