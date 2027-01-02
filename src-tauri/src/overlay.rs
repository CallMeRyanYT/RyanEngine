//! Cross-platform Floating Window & Android Accessibility Bridge.
//!
//! - On Windows desktop: toggles Always-on-Top and compact corner mini-widget sizing
//!   while saving/restoring the full desktop window bounds.
//! - On Android: invokes `com.ryanengine.app.OverlayBridge` via JNI using the
//!   application `ClassLoader` so background command threads reliably locate Kotlin classes.

use std::sync::Mutex;

#[cfg(desktop)]
#[derive(Default)]
pub struct SavedBounds {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    pub x: i32,
    pub y: i32,
}

#[derive(Default)]
pub struct FloatingWindowState {
    #[cfg(desktop)]
    pub saved: Mutex<Option<SavedBounds>>,
    pub active: Mutex<bool>,
}

#[cfg(target_os = "android")]
pub(crate) mod android_jni {
    use jni::objects::{JClass, JObject, JValue};
    use jni::{JNIEnv, JavaVM};
    use std::mem::ManuallyDrop;

    fn with_overlay_bridge<F, T>(f: F) -> Result<T, String>
    where
        F: for<'local> FnOnce(&mut JNIEnv<'local>, JClass<'local>) -> Result<T, String>,
    {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }
            .map_err(|e| format!("JavaVM init failed: {e}"))?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("JNI attach failed: {e}"))?;

        let context_obj = ManuallyDrop::new(unsafe { JObject::from_raw(ctx.context().cast()) });
        let class_loader = env
            .call_method(
                &*context_obj,
                "getClassLoader",
                "()Ljava/lang/ClassLoader;",
                &[],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                format!("getClassLoader failed: {e}")
            })?
            .l()
            .map_err(|e| format!("getClassLoader object unwrap failed: {e}"))?;

        let class_name = env
            .new_string("com.ryanengine.app.OverlayBridge")
            .map_err(|e| format!("new_string failed: {e}"))?;
        let cls_obj = env
            .call_method(
                class_loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&class_name)],
            )
            .map_err(|e| {
                let _ = env.exception_clear();
                format!("loadClass OverlayBridge failed: {e}")
            })?
            .l()
            .map_err(|e| format!("loadClass unwrap failed: {e}"))?;

        let cls = JClass::from(cls_obj);
        let result = f(&mut env, cls);
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        result
    }

    pub fn call_bool_0(method: &str) -> Result<bool, String> {
        with_overlay_bridge(|env, cls| {
            env.call_static_method(cls, method, "()Z", &[])
                .map_err(|e| format!("{method} failed: {e}"))?
                .z()
                .map_err(|e| format!("{method} bool unwrap failed: {e}"))
        })
    }

    pub fn call_void_0(method: &str) -> Result<(), String> {
        with_overlay_bridge(|env, cls| {
            env.call_static_method(cls, method, "()V", &[])
                .map_err(|e| format!("{method} failed: {e}"))?;
            Ok(())
        })
    }

    pub fn call_bool_str(method: &str, arg: &str) -> Result<bool, String> {
        with_overlay_bridge(|env, cls| {
            let jstr = env
                .new_string(arg)
                .map_err(|e| format!("new_string: {e}"))?;
            env.call_static_method(
                cls,
                method,
                "(Ljava/lang/String;)Z",
                &[JValue::Object(&jstr)],
            )
            .map_err(|e| format!("{method} failed: {e}"))?
            .z()
            .map_err(|e| format!("{method} bool unwrap failed: {e}"))
        })
    }

    pub fn call_void_str(method: &str, arg: &str) -> Result<(), String> {
        with_overlay_bridge(|env, cls| {
            let jstr = env
                .new_string(arg)
                .map_err(|e| format!("new_string: {e}"))?;
            env.call_static_method(
                cls,
                method,
                "(Ljava/lang/String;)V",
                &[JValue::Object(&jstr)],
            )
            .map_err(|e| format!("{method} failed: {e}"))?;
            Ok(())
        })
    }

    pub fn save_to_downloads(
        file_name: &str,
        mime_type: &str,
        data: &[u8],
    ) -> Result<String, String> {
        with_overlay_bridge(|env, cls| {
            let j_name = env
                .new_string(file_name)
                .map_err(|e| format!("new_string file_name: {e}"))?;
            let j_mime = env
                .new_string(mime_type)
                .map_err(|e| format!("new_string mime_type: {e}"))?;
            let j_bytes = env
                .byte_array_from_slice(data)
                .map_err(|e| format!("byte_array_from_slice: {e}"))?;
            let j_bytes_obj = JObject::from(j_bytes);
            let out_obj = env
                .call_static_method(
                    cls,
                    "saveToDownloads",
                    "(Ljava/lang/String;Ljava/lang/String;[B)Ljava/lang/String;",
                    &[
                        JValue::Object(&j_name),
                        JValue::Object(&j_mime),
                        JValue::Object(&j_bytes_obj),
                    ],
                )
                .map_err(|e| format!("saveToDownloads failed: {e}"))?
                .l()
                .map_err(|e| format!("saveToDownloads unwrap failed: {e}"))?;
            if out_obj.is_null() {
                return Err("Could not save file to Android Downloads".into());
            }
            let jstr = jni::objects::JString::from(out_obj);
            let rust_str: String = env
                .get_string(&jstr)
                .map_err(|e| format!("get_string failed: {e}"))?
                .into();
            Ok(rust_str)
        })
    }

    pub fn execute_accessibility_move(
        from_sq: &str,
        to_sq: &str,
        orientation: &str,
        delay_ms: u64,
    ) -> Result<bool, String> {
        with_overlay_bridge(|env, cls| {
            let j_from = env
                .new_string(from_sq)
                .map_err(|e| format!("new_string: {e}"))?;
            let j_to = env
                .new_string(to_sq)
                .map_err(|e| format!("new_string: {e}"))?;
            let j_ori = env
                .new_string(orientation)
                .map_err(|e| format!("new_string: {e}"))?;
            let j_delay = delay_ms.min(15_000) as i64;
            env.call_static_method(
                cls,
                "executeAccessibilityMove",
                "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;J)Z",
                &[
                    JValue::Object(&j_from),
                    JValue::Object(&j_to),
                    JValue::Object(&j_ori),
                    JValue::Long(j_delay),
                ],
            )
            .map_err(|e| format!("executeAccessibilityMove failed: {e}"))?
            .z()
            .map_err(|e| format!("executeAccessibilityMove unwrap failed: {e}"))
        })
    }
}

#[tauri::command]
pub fn check_overlay_permission() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_bool_0("hasOverlayPermission")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

#[tauri::command]
pub fn request_overlay_permission() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("requestOverlayPermission")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn enter_floating_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, FloatingWindowState>,
    state_json: String,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        let started = android_jni::call_bool_str("enterFloatingMode", &state_json)?;
        if let Ok(mut guard) = state.active.lock() {
            *guard = started;
        }
        Ok(started)
    }
    #[cfg(desktop)]
    {
        use tauri::{LogicalSize, Manager, PhysicalPosition, Size};
        let _ = state_json;
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main window unavailable".to_string())?;

        let mut saved = state.saved.lock().map_err(|e| e.to_string())?;
        if saved.is_some() {
            return Ok(true);
        }
        let maximized = window.is_maximized().map_err(|e| e.to_string())?;
        let size = window.inner_size().map_err(|e| e.to_string())?;
        let pos = window.outer_position().map_err(|e| e.to_string())?;
        window.set_always_on_top(true).map_err(|e| e.to_string())?;
        let enter = || -> tauri::Result<()> {
            if maximized {
                window.unmaximize()?;
            }
            window.set_size(Size::Logical(LogicalSize::new(360.0, 520.0)))?;
            if let Some(monitor) = window.current_monitor()? {
                let m_pos = monitor.position();
                let scale = monitor.scale_factor();
                let margin = (20.0 * scale) as i32;
                let width = window.outer_size()?.width as i32;
                let x = m_pos.x + (monitor.size().width as i32 - width - margin).max(0);
                window.set_position(PhysicalPosition::new(x, m_pos.y + margin))?;
            }
            Ok(())
        };
        if let Err(error) = enter() {
            let _ = window.set_always_on_top(false);
            let _ = window.set_size(size);
            let _ = window.set_position(pos);
            if maximized {
                let _ = window.maximize();
            }
            return Err(error.to_string());
        }
        *saved = Some(SavedBounds {
            width: size.width,
            height: size.height,
            x: pos.x,
            y: pos.y,
            maximized,
        });

        if let Ok(mut guard) = state.active.lock() {
            *guard = true;
        }
        Ok(true)
    }
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, state, state_json);
        Ok(false)
    }
}

#[tauri::command]
pub fn exit_floating_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, FloatingWindowState>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        android_jni::call_void_0("exitFloatingMode")?;
        if let Ok(mut guard) = state.active.lock() {
            *guard = false;
        }
        Ok(())
    }
    #[cfg(desktop)]
    {
        use tauri::{Manager, PhysicalPosition, PhysicalSize};
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main window unavailable".to_string())?;
        window.set_always_on_top(false).map_err(|e| e.to_string())?;

        let mut saved = state.saved.lock().map_err(|e| e.to_string())?;
        if let Some(bounds) = saved.as_ref() {
            window
                .set_position(PhysicalPosition::new(bounds.x, bounds.y))
                .map_err(|e| e.to_string())?;
            window
                .set_size(PhysicalSize::new(bounds.width, bounds.height))
                .map_err(|e| e.to_string())?;
            if bounds.maximized {
                window.maximize().map_err(|e| e.to_string())?;
            }
            *saved = None;
        }

        if let Ok(mut guard) = state.active.lock() {
            *guard = false;
        }
        Ok(())
    }
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, state);
        Ok(())
    }
}

#[tauri::command]
pub fn update_floating_state(state_json: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_str("updateFloatingState", &state_json)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = state_json;
        Ok(())
    }
}

#[tauri::command]
pub fn check_accessibility_enabled() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_bool_0("isAccessibilityEnabled")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn open_accessibility_settings() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("openAccessibilitySettings")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn check_board_calibrated() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_bool_0("isBoardCalibrated")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn start_board_calibration() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("startBoardCalibration")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn execute_accessibility_move(
    from_sq: String,
    to_sq: String,
    orientation: String,
    delay_ms: u64,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let valid_sq = |s: &str| {
            let b = s.as_bytes();
            b.len() == 2 && (b'a'..=b'h').contains(&b[0]) && (b'1'..=b'8').contains(&b[1])
        };
        if !valid_sq(&from_sq) || !valid_sq(&to_sq) {
            return Err("Invalid chess square coordinates".into());
        }
        let ori = if orientation == "b" || orientation == "black" {
            "black"
        } else {
            "white"
        };
        android_jni::execute_accessibility_move(&from_sq, &to_sq, ori, delay_ms)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (from_sq, to_sq, orientation, delay_ms);
        Err("Android Accessibility Tapper is only available on Android.".into())
    }
}

#[tauri::command]
pub fn cancel_accessibility_move() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("cancelAccessibilityMove")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn start_phone_app_sync() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_bool_0("startPhoneAppSync")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn stop_phone_app_sync() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("stopPhoneAppSync")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn rescan_phone_app_board() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("rescanPhoneAppBoard")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn flip_phone_app_orientation() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android_jni::call_void_0("flipPhoneAppOrientation")
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn export_phone_web_connector(app: tauri::AppHandle, kind: String) -> Result<String, String> {
    const XPI_BYTES: &[u8] = include_bytes!("../../relay/firefox/dist/ryanengine-firefox-sync.xpi");
    const USERSCRIPT_BYTES: &[u8] =
        include_bytes!("../../relay/firefox/ryanengine-live-sync.user.js");

    let (file_name, mime_type, bytes): (&str, &str, &[u8]) = match kind.as_str() {
        "xpi" => (
            "ryanengine-firefox-sync.xpi",
            "application/x-xpinstall",
            XPI_BYTES,
        ),
        "userscript" => (
            "ryanengine-live-sync.user.js",
            "application/javascript",
            USERSCRIPT_BYTES,
        ),
        _ => return Err(format!("Unsupported connector kind: {kind}")),
    };

    #[cfg(target_os = "android")]
    {
        let _ = app;
        android_jni::save_to_downloads(file_name, mime_type, bytes)
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri::Manager;
        let _ = mime_type;
        let target_dir = app
            .path()
            .download_dir()
            .or_else(|_| app.path().app_local_data_dir())
            .map_err(|e| format!("Could not resolve Downloads directory: {e}"))?;
        std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
        let dest = target_dir.join(file_name);
        std::fs::write(&dest, bytes).map_err(|e| e.to_string())?;
        Ok(dest.to_string_lossy().into_owned())
    }
}
