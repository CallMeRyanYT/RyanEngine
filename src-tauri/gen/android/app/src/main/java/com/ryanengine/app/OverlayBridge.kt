package com.ryanengine.app

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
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

  @JvmStatic
  fun startPhoneAppSync(): Boolean {
    val act = activityRef?.get() as? MainActivity ?: return false
    act.requestPhoneAppScreenCapture()
    return true
  }

  @JvmStatic
  fun stopPhoneAppSync() {
    val ctx = appContext ?: return
    val intent = Intent(ctx, ScreenSyncService::class.java).apply {
      action = ScreenSyncService.ACTION_STOP
    }
    try {
      ctx.startService(intent)
    } catch (_: Throwable) {
      ctx.stopService(Intent(ctx, ScreenSyncService::class.java))
    }
  }

  @JvmStatic
  fun rescanPhoneAppBoard() {
    val ctx = appContext ?: return
    if (!ScreenSyncService.isRunning) return
    val intent = Intent(ctx, ScreenSyncService::class.java).apply {
      action = ScreenSyncService.ACTION_RESCAN
    }
    try {
      ctx.startService(intent)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun flipPhoneAppOrientation() {
    val ctx = appContext ?: return
    if (!ScreenSyncService.isRunning) return
    val intent = Intent(ctx, ScreenSyncService::class.java).apply {
      action = ScreenSyncService.ACTION_FLIP
    }
    try {
      ctx.startService(intent)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun notifyBoardBoxUpdated() {
    val ctx = appContext ?: return
    if (!ScreenSyncService.isRunning) return
    val intent = Intent(ctx, ScreenSyncService::class.java).apply {
      action = ScreenSyncService.ACTION_REFRESH_BOX
    }
    try {
      ctx.startService(intent)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun saveToDownloads(fileName: String, mimeType: String, data: ByteArray): String? {
    val ctx = appContext ?: return null
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = ctx.contentResolver
        // Remove previous copy with same display name in Downloads if owned by this app
        try {
          resolver.delete(
            MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            "${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
            arrayOf(fileName)
          )
        } catch (_: Throwable) {
          // ignore if not owned or absent
        }

        val values = ContentValues().apply {
          put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
          put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
          put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
          put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          ?: return null
        resolver.openOutputStream(uri)?.use { out ->
          out.write(data)
          out.flush()
        } ?: return null
        val done = ContentValues().apply {
          put(MediaStore.MediaColumns.IS_PENDING, 0)
        }
        resolver.update(uri, done, null, null)
        "Downloads/$fileName"
      } else {
        @Suppress("DEPRECATION")
        val publicDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        val targetDir = if (publicDir != null && (publicDir.exists() || publicDir.mkdirs()) && publicDir.canWrite()) {
          publicDir
        } else {
          ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir
        }
        val outFile = File(targetDir, fileName)
        FileOutputStream(outFile).use { out ->
          out.write(data)
          out.flush()
        }
        outFile.absolutePath
      }
    } catch (_: Throwable) {
      null
    }
  }

  @JvmStatic
  fun canInstallPackages(): Boolean {
    val ctx = appContext ?: return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ctx.packageManager.canRequestPackageInstalls()
    } else {
      true
    }
  }

  @JvmStatic
  fun requestInstallPermission() {
    val ctx = appContext ?: return
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    mainHandler.post {
      try {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${ctx.packageName}")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(intent)
      } catch (_: Throwable) {
        val fallback = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(fallback)
      }
    }
  }

  @Suppress("DEPRECATION")
  @JvmStatic
  fun compatibleUpdate(filePath: String): Boolean {
    val ctx = appContext ?: return false
    return try {
      val pm = ctx.packageManager
      // GET_SIGNATURES reports the oldest certificate after signing key rotation.
      val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
                  else PackageManager.GET_SIGNATURES
      val current = pm.getPackageInfo(ctx.packageName, flags)
      val next = pm.getPackageArchiveInfo(filePath, flags) ?: return false
      if (next.packageName != ctx.packageName) return false
      if (Build.VERSION.SDK_INT >= 28) {
        val signer = current.signingInfo?.apkContentsSigners?.singleOrNull() ?: return false
        next.longVersionCode > current.longVersionCode &&
          next.signingInfo?.apkContentsSigners?.singleOrNull() == signer
      } else {
        val signer = current.signatures?.singleOrNull() ?: return false
        next.versionCode > current.versionCode && next.signatures?.singleOrNull() == signer
      }
    } catch (_: Exception) { false }
  }

  @JvmStatic
  fun installApk(filePath: String): Boolean {
    val ctx = appContext ?: return false
    val apkFile = File(filePath)
    if (!apkFile.isFile) return false
    return try {
      val contentUri = FileProvider.getUriForFile(
        ctx,
        "${ctx.packageName}.fileprovider",
        apkFile
      )
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      ctx.startActivity(intent)
      true
    } catch (_: Throwable) {
      false
    }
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
