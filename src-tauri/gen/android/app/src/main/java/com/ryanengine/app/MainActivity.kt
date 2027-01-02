package com.ryanengine.app

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private lateinit var notificationPermissionLauncher: ActivityResultLauncher<String>
  private lateinit var screenCaptureLauncher: ActivityResultLauncher<Intent>
  private var pendingScreenCaptureRequest = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()

    notificationPermissionLauncher =
      registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
        if (pendingScreenCaptureRequest) {
          pendingScreenCaptureRequest = false
          launchScreenCapturePrompt()
        }
      }

    screenCaptureLauncher =
      registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
          val serviceIntent = Intent(this, ScreenSyncService::class.java).apply {
            action = ScreenSyncService.ACTION_START
            putExtra(ScreenSyncService.EXTRA_RESULT_CODE, result.resultCode)
            putExtra(ScreenSyncService.EXTRA_RESULT_DATA, data)
          }
          ContextCompat.startForegroundService(this, serviceIntent)
        } else {
          OverlayBridge.emitToWebView(
            JSONObject()
              .put("type", "phone_app_status")
              .put("status", "idle")
              .put("detail", "Screen capture cancelled")
          )
        }
      }

    super.onCreate(savedInstanceState)
    OverlayBridge.init(applicationContext, this)
  }

  override fun onResume() {
    super.onResume()
    OverlayBridge.init(applicationContext, this)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    OverlayBridge.attachWebView(webView)
  }

  fun requestPhoneAppScreenCapture() {
    runOnUiThread {
      if (
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
          PackageManager.PERMISSION_GRANTED
      ) {
        pendingScreenCaptureRequest = true
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        return@runOnUiThread
      }
      launchScreenCapturePrompt()
    }
  }

  private fun launchScreenCapturePrompt() {
    try {
      val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      screenCaptureLauncher.launch(mgr.createScreenCaptureIntent())
    } catch (t: Throwable) {
      OverlayBridge.emitToWebView(
        JSONObject()
          .put("type", "phone_app_status")
          .put("status", "idle")
          .put("detail", "Could not open screen capture prompt: ${t.message ?: "error"}")
      )
    }
  }
}
