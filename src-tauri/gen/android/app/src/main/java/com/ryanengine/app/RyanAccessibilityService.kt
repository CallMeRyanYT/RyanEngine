package com.ryanengine.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import kotlin.random.Random

/**
 * Optional Android Accessibility Tapper for Native Chess Apps (Phone Sync Mode ONLY).
 *
 * - OFF by default; only runs when explicitly enabled in Android Accessibility Settings
 *   AND armed by the user inside RyanEngine's Phone Sync hub.
 * - Uses calibrated 2-corner board coordinates (`Top-Left a8` + `Bottom-Right h1`).
 * - Waits the cognitive `timing.ts` pace delay, adds sub-square tap jitter (±16%,
 *   never dead-center pixel clicks), and performs a smooth quadratic Bezier human drag.
 * - Immediately cancellable if board deviates or user taps the Floating Window kill switch.
 */
class RyanAccessibilityService : AccessibilityService() {
  companion object {
    @Volatile
    var instance: RyanAccessibilityService? = null
  }

  private val handler = Handler(Looper.getMainLooper())
  private var pendingRunnable: Runnable? = null

  override fun onServiceConnected() {
    super.onServiceConnected()
    instance = this
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    // Strictly gesture-only helper; does not scrape or read accessibility trees
  }

  override fun onInterrupt() {
    cancelPendingMove()
  }

  override fun onDestroy() {
    cancelPendingMove()
    if (instance === this) instance = null
    super.onDestroy()
  }

  fun cancelPendingMove() {
    pendingRunnable?.let { handler.removeCallbacks(it) }
    pendingRunnable = null
  }

  fun scheduleHumanMove(
    fromSq: String,
    toSq: String,
    orientation: String,
    delayMs: Long
  ): Boolean {
    if (fromSq.length != 2 || toSq.length != 2) return false
    val prefs = getSharedPreferences(OverlayBridge.PREFS_CALIBRATION, Context.MODE_PRIVATE)
    if (!prefs.getBoolean("calibrated", false)) return false

    val left = prefs.getFloat("left", 0f)
    val top = prefs.getFloat("top", 0f)
    val right = prefs.getFloat("right", 0f)
    val bottom = prefs.getFloat("bottom", 0f)
    val boardW = right - left
    val boardH = bottom - top
    if (boardW < 100f || boardH < 100f) return false

    val isBlack = orientation == "b" || orientation == "black"
    val p1 = squareToJitteredPoint(fromSq, left, top, boardW, boardH, isBlack) ?: return false
    val p2 = squareToJitteredPoint(toSq, left, top, boardW, boardH, isBlack) ?: return false

    cancelPendingMove()
    val safeDelay = delayMs.coerceIn(120L, 12_000L)
    val runnable = Runnable {
      pendingRunnable = null
      dispatchCurvedDrag(p1.first, p1.second, p2.first, p2.second, boardW / 8f)
    }
    pendingRunnable = runnable
    handler.postDelayed(runnable, safeDelay)
    return true
  }

  private fun squareToJitteredPoint(
    sq: String,
    left: Float,
    top: Float,
    boardW: Float,
    boardH: Float,
    isBlack: Boolean
  ): Pair<Float, Float>? {
    val fileIdx = sq[0] - 'a'
    val rankIdx = sq[1] - '1'
    if (fileIdx !in 0..7 || rankIdx !in 0..7) return null

    val col = if (isBlack) 7 - fileIdx else fileIdx
    val row = if (isBlack) rankIdx else 7 - rankIdx

    val sqW = boardW / 8f
    val sqH = boardH / 8f
    // Randomized human sub-square offset (±16% of square size — never dead center)
    val jitterX = (Random.nextFloat() * 2f - 1f) * sqW * 0.16f
    val jitterY = (Random.nextFloat() * 2f - 1f) * sqH * 0.16f

    val x = left + (col + 0.5f) * sqW + jitterX
    val y = top + (row + 0.5f) * sqH + jitterY
    return Pair(x, y)
  }

  private fun dispatchCurvedDrag(x1: Float, y1: Float, x2: Float, y2: Float, sqW: Float) {
    // Subtle human arc midpoint offset
    val midX = (x1 + x2) / 2f + (Random.nextFloat() * 2f - 1f) * sqW * 0.22f
    val midY = (y1 + y2) / 2f + (Random.nextFloat() * 2f - 1f) * sqW * 0.22f

    val path = Path().apply {
      moveTo(x1, y1)
      quadTo(midX, midY, x2, y2)
    }
    val durationMs = Random.nextLong(145L, 245L)
    val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    dispatchGesture(gesture, null, null)
  }
}
