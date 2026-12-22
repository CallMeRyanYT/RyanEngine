package com.ryanengine.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.webkit.WebView
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * JNI-callable singleton bridge connecting Tauri Rust commands <-> Android native
 * FloatingWindowService, 2-Corner Calibration, and RyanAccessibilityService.
 */
object OverlayBridge {
  const val PREFS_CALIBRATION = "ryan_board_calibration"

  @Volatile private var appContext: Context? = null
  @Volatile private var activityRef: WeakReference<Activity>? = null
  @Volatile private var webViewRef: WeakReference<WebView>? = null
  @Volatile var latestStateJson: String = "{}"
  private val mainHandler = Handler(Looper.getMainLooper())

  fun init(context: Context, activity: Activity?) {
    appContext = context.applicationContext
    if (activity != null) {
      activityRef = WeakReference(activity)
    }
  }

  fun attachWebView(webView: WebView) {
    webViewRef = WeakReference(webView)
  }

  @JvmStatic
  fun hasOverlayPermission(): Boolean {
    val ctx = appContext ?: return false
    return Settings.canDrawOverlays(ctx)
  }

  @JvmStatic
  fun requestOverlayPermission() {
    val ctx = appContext ?: return
    mainHandler.post {
      try {
        val intent = Intent(
          Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
          Uri.parse("package:${ctx.packageName}")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(intent)
      } catch (_: Throwable) {
        val fallback = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(fallback)
      }
    }
  }

  @JvmStatic
  fun enterFloatingMode(stateJson: String): Boolean {
    val ctx = appContext ?: return false
    if (!Settings.canDrawOverlays(ctx)) {
      return false
    }
    latestStateJson = stateJson
    val intent = Intent(ctx, FloatingWindowService::class.java).apply {
      action = FloatingWindowService.ACTION_SHOW
      putExtra(FloatingWindowService.EXTRA_STATE_JSON, stateJson)
    }
    ContextCompat.startForegroundService(ctx, intent)
    mainHandler.postDelayed({
      try {
        activityRef?.get()?.moveTaskToBack(true)
      } catch (_: Throwable) {
        // Activity may already be backgrounded
      }
    }, 120)
    return true
  }

  @JvmStatic
  fun exitFloatingMode() {
    val ctx = appContext ?: return
    val intent = Intent(ctx, FloatingWindowService::class.java).apply {
      action = FloatingWindowService.ACTION_STOP
    }
    try {
      ctx.startService(intent)
    } catch (_: Throwable) {
      ctx.stopService(Intent(ctx, FloatingWindowService::class.java))
    }
  }

  @JvmStatic
  fun updateFloatingState(stateJson: String) {
    latestStateJson = stateJson
    mainHandler.post {
      FloatingWindowService.instance?.applyStateJson(stateJson)
    }
  }

  @JvmStatic
  fun isAccessibilityEnabled(): Boolean {
    if (RyanAccessibilityService.instance != null) return true
    val ctx = appContext ?: return false
    val enabled = Settings.Secure.getString(
      ctx.contentResolver,
      Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
    ) ?: return false
    return enabled.contains("${ctx.packageName}/${RyanAccessibilityService::class.java.name}") ||
      enabled.contains("${ctx.packageName}/.RyanAccessibilityService")
  }

  @JvmStatic
  fun openAccessibilitySettings() {
    val ctx = appContext ?: return
    mainHandler.post {
      val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      ctx.startActivity(intent)
    }
  }

  @JvmStatic
  fun isBoardCalibrated(): Boolean {
    val ctx = appContext ?: return false
    val prefs = ctx.getSharedPreferences(PREFS_CALIBRATION, Context.MODE_PRIVATE)
    return prefs.getBoolean("calibrated", false)
  }

  @JvmStatic
  fun startBoardCalibration() {
    val ctx = appContext ?: return
    if (!Settings.canDrawOverlays(ctx)) {
      requestOverlayPermission()
      return
    }
    val intent = Intent(ctx, FloatingWindowService::class.java).apply {
      action = FloatingWindowService.ACTION_CALIBRATE
    }
    ContextCompat.startForegroundService(ctx, intent)
    mainHandler.postDelayed({
      try {
        activityRef?.get()?.moveTaskToBack(true)
      } catch (_: Throwable) {
        // ignore
      }
    }, 120)
  }

  @JvmStatic
  fun executeAccessibilityMove(
    fromSq: String,
    toSq: String,
    orientation: String,
    delayMs: Long
  ): Boolean {
    val svc = RyanAccessibilityService.instance ?: return false
    return svc.scheduleHumanMove(fromSq, toSq, orientation, delayMs)
  }

  @JvmStatic
  fun cancelAccessibilityMove() {
    RyanAccessibilityService.instance?.cancelPendingMove()
  }

  fun bringAppToFront() {
    val ctx = appContext ?: return
    mainHandler.post {
      val intent = Intent(ctx, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
            Intent.FLAG_ACTIVITY_SINGLE_TOP
        )
      }
      ctx.startActivity(intent)
    }
  }

  fun emitToWebView(event: JSONObject) {
    val payload = JSONObject.quote(event.toString())
    mainHandler.post {
      val wv = webViewRef?.get() ?: return@post
      try {
        wv.evaluateJavascript(
          "window.__RYAN_NATIVE_EVENT__&&window.__RYAN_NATIVE_EVENT__($payload);",
          null
        )
      } catch (_: Throwable) {
        // WebView unavailable
      }
    }
  }
}
