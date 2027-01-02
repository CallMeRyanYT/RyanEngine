package com.ryanengine.app

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Android 13 / 14 / 15 / 16+ Compliant MediaProjection Foreground Service for Phone App Sync.
 *
 * Strictly enforces the Android 14+ lifecycle order:
 * 1. Called ONLY after Activity receives RESULT_OK from createScreenCaptureIntent().
 * 2. Calls startForeground(NOTIF_ID, notification, FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
 *    FIRST inside onStartCommand().
 * 3. Calls mediaProjectionManager.getMediaProjection(resultCode, data) AFTER startForeground().
 * 4. Registers MediaProjection.Callback (onStop + onCapturedContentResize) BEFORE createVirtualDisplay().
 * 5. Never reuses a consent Intent and never calls createVirtualDisplay() twice on the same token.
 */
class ScreenSyncService : Service() {
  companion object {
    const val ACTION_START = "com.ryanengine.app.ACTION_START_SCREEN_SYNC"
    const val ACTION_STOP = "com.ryanengine.app.ACTION_STOP_SCREEN_SYNC"
    const val ACTION_RESCAN = "com.ryanengine.app.ACTION_RESCAN_SCREEN_SYNC"
    const val ACTION_FLIP = "com.ryanengine.app.ACTION_FLIP_SCREEN_SYNC"
    const val ACTION_REFRESH_BOX = "com.ryanengine.app.ACTION_REFRESH_SCREEN_BOX"

    const val EXTRA_RESULT_CODE = "result_code"
    const val EXTRA_RESULT_DATA = "result_data"

    private const val CHANNEL_ID = "ryanengine_screen_sync_channel"
    private const val NOTIF_ID = 8766
    private const val TARGET_CAPTURE_WIDTH = 720
    private const val MIN_FRAME_INTERVAL_MS = 550L // ~1.8 FPS

    @Volatile
    var instance: ScreenSyncService? = null

    @Volatile
    var isRunning: Boolean = false
  }

  private var mediaProjection: MediaProjection? = null
  private var virtualDisplay: VirtualDisplay? = null
  private var imageReader: ImageReader? = null
  private var captureThread: HandlerThread? = null
  private var captureHandler: Handler? = null
  private var visionEngine: BoardVisionEngine? = null

  private var captureWidth: Int = 720
  private var captureHeight: Int = 1280
  private var captureDpi: Int = 320
  private var lastProcessedMs: Long = 0L
  private var isStopping: Boolean = false
  private var boardLiveReported: Boolean = false

  private val projectionCallback = object : MediaProjection.Callback() {
    override fun onStop() {
      teardownProjection("Screen capture stopped")
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }

    override fun onCapturedContentResize(width: Int, height: Int) {
      if (isStopping || width <= 0 || height <= 0) return
      val handler = captureHandler ?: return
      handler.post {
        resizeCaptureSurface(width, height)
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    instance = this
    visionEngine = BoardVisionEngine(applicationContext)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        teardownProjection("Phone App Sync stopped")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_RESCAN -> {
        captureHandler?.post {
          boardLiveReported = false
          visionEngine?.requestRescan()
          emitStatus("watching", "Rescanning board...")
        }
        return START_STICKY
      }
      ACTION_FLIP -> {
        captureHandler?.post {
          val nextOri = visionEngine?.flipOrientation() ?: "white"
          OverlayBridge.emitToWebView(
            JSONObject()
              .put("type", "phone_app_orientation")
              .put("orientation", nextOri)
          )
        }
        return START_STICKY
      }
      ACTION_REFRESH_BOX -> {
        captureHandler?.post {
          visionEngine?.refreshManualBox()
        }
        return START_STICKY
      }
      ACTION_START -> {
        // Step 1: Enter MediaProjection foreground service BEFORE calling getMediaProjection()
        startProjectionForeground()

        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }

        if (resultCode != Activity.RESULT_OK || resultData == null) {
          emitStatus("idle", "Screen capture permission missing")
          stopForeground(STOP_FOREGROUND_REMOVE)
          stopSelf()
          return START_NOT_STICKY
        }

        // Clean up any previous projection cleanly before starting a fresh single-use token
        teardownProjection(null)
        startCaptureWithToken(resultCode, resultData)
        return START_NOT_STICKY
      }
      else -> {
        return START_NOT_STICKY
      }
    }
  }

  override fun onDestroy() {
    teardownProjection(null)
    if (instance === this) instance = null
    isRunning = false
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun startProjectionForeground() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(NotificationManager::class.java)
      val channel = NotificationChannel(
        CHANNEL_ID,
        "RyanEngine Phone App Sync",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Reads the live Chess.com board on your phone screen"
      }
      mgr.createNotificationChannel(channel)
    }

    val openIntent = Intent(this, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val openPending = PendingIntent.getActivity(
      this,
      1,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val stopIntent = Intent(this, ScreenSyncService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPending = PendingIntent.getService(
      this,
      2,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_menu_view)
      .setContentTitle("RyanEngine Phone App Sync")
      .setContentText("Watching chessboard on screen")
      .setOngoing(true)
      .setContentIntent(openPending)
      .addAction(0, "Stop", stopPending)
      .build()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIF_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
      )
    } else {
      startForeground(NOTIF_ID, notification)
    }
  }

  private fun computeDownscaledSize(srcW: Int, srcH: Int): Pair<Int, Int> {
    val safeW = max(120, srcW)
    val safeH = max(120, srcH)
    if (safeW <= TARGET_CAPTURE_WIDTH) {
      return Pair(safeW and -2, safeH and -2)
    }
    val scale = TARGET_CAPTURE_WIDTH.toFloat() / safeW.toFloat()
    val w = (TARGET_CAPTURE_WIDTH and -2).coerceAtLeast(120)
    val h = ((safeH * scale).roundToInt() and -2).coerceAtLeast(120)
    return Pair(w, h)
  }

  private fun startCaptureWithToken(resultCode: Int, resultData: Intent) {
    isStopping = false
    boardLiveReported = false
    val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
    val projection = try {
      mgr.getMediaProjection(resultCode, resultData)
    } catch (t: Throwable) {
      emitStatus("idle", "Failed to start capture: ${t.message ?: "security error"}")
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      return
    }
    if (projection == null) {
      emitStatus("idle", "MediaProjection unavailable")
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      return
    }

    val thread = HandlerThread("RyanEngineScreenSync").apply { start() }
    val handler = Handler(thread.looper)
    captureThread = thread
    captureHandler = handler
    mediaProjection = projection

    // Step 4: Register callback BEFORE calling createVirtualDisplay() (required on Android 14+)
    projection.registerCallback(projectionCallback, handler)

    val dm = resources.displayMetrics
    captureDpi = dm.densityDpi
    val (w, h) = computeDownscaledSize(dm.widthPixels, dm.heightPixels)
    captureWidth = w
    captureHeight = h

    val reader = createImageReader(w, h, handler)
    imageReader = reader

    try {
      virtualDisplay = projection.createVirtualDisplay(
        "RyanEngineScreenSync",
        w,
        h,
        captureDpi,
        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
        reader.surface,
        null,
        handler
      )
      isRunning = true
      emitStatus("watching", "Watching screen for chessboard")
    } catch (t: Throwable) {
      teardownProjection("VirtualDisplay error: ${t.message ?: "unknown"}")
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  private fun createImageReader(w: Int, h: Int, handler: Handler): ImageReader {
    val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
    reader.setOnImageAvailableListener({ r ->
      val image = try {
        r.acquireLatestImage()
      } catch (_: Throwable) {
        null
      } ?: return@setOnImageAvailableListener

      try {
        if (isStopping) return@setOnImageAvailableListener
        val now = SystemClock.elapsedRealtime()
        if (now - lastProcessedMs < MIN_FRAME_INTERVAL_MS) return@setOnImageAvailableListener
        lastProcessedMs = now

        val plane = image.planes.firstOrNull() ?: return@setOnImageAvailableListener
        val emission = visionEngine?.processRgbaFrame(
          buffer = plane.buffer,
          width = image.width,
          height = image.height,
          pixelStride = plane.pixelStride,
          rowStride = plane.rowStride,
        )
        if (emission != null) {
          if (emission.boardFound && !boardLiveReported) {
            boardLiveReported = true
            emitStatus("live", "Board detected")
          }
          OverlayBridge.emitToWebView(emission.payload)
        }
      } catch (_: Throwable) {
        // Ignore transient frame format errors during rotation/resize
      } finally {
        try {
          image.close()
        } catch (_: Throwable) {
          // ignore
        }
      }
    }, handler)
    return reader
  }

  private fun resizeCaptureSurface(rawW: Int, rawH: Int) {
    val vd = virtualDisplay ?: return
    val handler = captureHandler ?: return
    val (w, h) = computeDownscaledSize(rawW, rawH)
    if (w == captureWidth && h == captureHeight) return

    captureWidth = w
    captureHeight = h
    visionEngine?.resetForResize()
    val oldReader = imageReader
    val newReader = createImageReader(w, h, handler)
    imageReader = newReader
    try {
      vd.resize(w, h, captureDpi)
      vd.surface = newReader.surface
    } catch (_: Throwable) {
      // ignore if display already torn down
    }
    try {
      oldReader?.close()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun teardownProjection(statusDetail: String?) {
    if (isStopping && mediaProjection == null && virtualDisplay == null && imageReader == null) {
      return
    }
    isStopping = true
    isRunning = false
    boardLiveReported = false

    val vd = virtualDisplay
    virtualDisplay = null
    try {
      vd?.release()
    } catch (_: Throwable) {
      // ignore
    }

    val reader = imageReader
    imageReader = null
    try {
      reader?.close()
    } catch (_: Throwable) {
      // ignore
    }

    val proj = mediaProjection
    mediaProjection = null
    try {
      proj?.unregisterCallback(projectionCallback)
      proj?.stop()
    } catch (_: Throwable) {
      // ignore
    }

    val thread = captureThread
    captureThread = null
    captureHandler = null
    try {
      thread?.quitSafely()
    } catch (_: Throwable) {
      // ignore
    }

    visionEngine?.resetForResize()

    if (statusDetail != null) {
      emitStatus("idle", statusDetail)
    }
  }

  private fun emitStatus(status: String, detail: String) {
    OverlayBridge.emitToWebView(
      JSONObject()
        .put("type", "phone_app_status")
        .put("status", status)
        .put("detail", detail)
    )
  }
}
