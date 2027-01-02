package com.ryanengine.app

import android.animation.ValueAnimator
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.animation.LinearInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.tanh

/**
 * Native Android SYSTEM_ALERT_WINDOW Floating Chess Overlay + 2-Corner Calibration Service.
 *
 * Features:
 * - Draggable anywhere on screen with optional edge-snap
 * - Minimize to compact movable Chess Bubble (shows move SAN like `Nf3`) & tap to expand
 * - Resizable compact playable card (~55% screen width default) with Eval strip,
 *   interactive MiniChessBoardView, Move Pill + Pace Ring, Low-Time & <1000/1000+ toggles,
 *   Auto-Move 1-tap kill switch, and Expand-to-App / Close buttons
 * - 2-Corner Board Calibration scrim for optional Android Accessibility Tapper
 */
class FloatingWindowService : Service() {
  companion object {
    const val ACTION_SHOW = "com.ryanengine.app.ACTION_SHOW_FLOAT"
    const val ACTION_STOP = "com.ryanengine.app.ACTION_STOP_FLOAT"
    const val ACTION_CALIBRATE = "com.ryanengine.app.ACTION_CALIBRATE_BOARD"
    const val EXTRA_STATE_JSON = "state_json"

    private const val CHANNEL_ID = "ryanengine_floating_channel"
    private const val NOTIF_ID = 8765

    @Volatile
    var instance: FloatingWindowService? = null
  }

  private lateinit var windowManager: WindowManager
  private var overlayRoot: View? = null
  private var overlayParams: WindowManager.LayoutParams? = null
  private var calibrationView: View? = null

  private var isMinimized = false
  private var currentCardWidthPx = 0

  // Card subviews
  private var cardContainer: LinearLayout? = null
  private var bubbleContainer: LinearLayout? = null
  private var bubbleMoveText: TextView? = null
  private var bubbleAutoDot: View? = null
  private var evalBarView: MiniEvalBarView? = null
  private var boardView: MiniChessBoardView? = null
  private var paceRingView: MiniPaceRingView? = null
  private var moveTextView: TextView? = null
  private var subTextView: TextView? = null
  private var lowTimeBtn: TextView? = null
  private var bracketBtn: TextView? = null
  private var blunderBtn: TextView? = null
  private var closeLossBtn: TextView? = null
  private var outcomePulse: ValueAnimator? = null
  private var boardRowContainer: LinearLayout? = null
  private var autoKillBtn: TextView? = null

  private var lastStateJson: String = "{}"
  private var lastMoveKey: String = ""

  override fun onCreate() {
    super.onCreate()
    instance = this
    windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    startOverlayForeground()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        removeOverlay()
        removeCalibrationOverlay()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_CALIBRATE -> {
        showCalibrationOverlay()
      }
      else -> {
        val stateJson = intent?.getStringExtra(EXTRA_STATE_JSON) ?: OverlayBridge.latestStateJson
        ensureOverlayAttached()
        applyStateJson(stateJson)
      }
    }
    return START_STICKY
  }

  override fun onDestroy() {
    removeOverlay()
    removeCalibrationOverlay()
    if (instance === this) instance = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  // Subtract the card and row padding, eval strip and its margin at device density.
  private fun boardSidePx(cardWidth: Int): Int =
    cardWidth - 2 * (dp(8) + dp(2)) - dp(10) - dp(5)

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).roundToInt()

  private fun startOverlayForeground() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(NotificationManager::class.java)
      val channel = NotificationChannel(
        CHANNEL_ID,
        "RyanEngine Floating Window",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Keeps RyanEngine floating board active over chess apps"
      }
      mgr.createNotificationChannel(channel)
    }

    val openIntent = Intent(this, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val openPending = PendingIntent.getActivity(
      this,
      0,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_menu_compass)
      .setContentTitle("RyanEngine Floating Mode")
      .setContentText("Tap to return to full RyanEngine app")
      .setOngoing(true)
      .setContentIntent(openPending)
      .build()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(
        NOTIF_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
      )
    } else {
      startForeground(NOTIF_ID, notification)
    }
  }

  private fun overlayWindowType(): Int {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
      @Suppress("DEPRECATION")
      WindowManager.LayoutParams.TYPE_PHONE
    }
  }

  private fun roundedBg(fillHex: String, strokeHex: String? = null, radiusDp: Int = 12): GradientDrawable {
    return GradientDrawable().apply {
      setColor(Color.parseColor(fillHex))
      cornerRadius = dp(radiusDp).toFloat()
      if (strokeHex != null) {
        setStroke(dp(1), Color.parseColor(strokeHex))
      }
    }
  }

  private fun ensureOverlayAttached() {
    if (overlayRoot != null) return

    val dm = resources.displayMetrics
    currentCardWidthPx = (dm.widthPixels * 0.56f).roundToInt().coerceIn(dp(205), dp(340))

    val rootFrame = FrameLayout(this)

    // ==================== 1. COMPACT PLAYABLE CARD ====================
    val card = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      background = roundedBg("#F0111C2C", "#4A64748B", 14)
      setPadding(dp(8), dp(6), dp(8), dp(8))
      elevation = dp(10).toFloat()
    }
    cardContainer = card

    // Header bar (draggable)
    val header = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(2), dp(2), dp(2), dp(6))
    }

    val gripTitle = TextView(this).apply {
      text = "⠿ Ryan"
      setTextColor(Color.parseColor("#F8FAFC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      setTypeface(null, Typeface.BOLD)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    header.addView(gripTitle)

    // 1-Tap Auto-Move Kill Switch Pill (visible whenever Phone Auto-Move is armed)
    val killBtn = TextView(this).apply {
      text = "AUTO ✕"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
      setTypeface(null, Typeface.BOLD)
      background = roundedBg("#DC2626", "#FCA5A5", 99)
      setPadding(dp(7), dp(3), dp(7), dp(3))
      visibility = View.GONE
      setOnClickListener {
        OverlayBridge.cancelAccessibilityMove()
        OverlayBridge.emitToWebView(JSONObject().put("type", "toggle_auto_move_kill"))
      }
    }
    autoKillBtn = killBtn
    header.addView(killBtn, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { marginEnd = dp(4) })

    // Compact match outcome control mirrored in the floating header
    val clBtn = TextView(this).apply {
      text = "Normal"
      contentDescription = "Cycle match outcome"
      setTextColor(Color.parseColor("#94A3B8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
      setTypeface(null, Typeface.BOLD)
      background = roundedBg("#0F172A", "#475569", 99)
      setPadding(dp(7), dp(3), dp(7), dp(3))
      setOnClickListener {
        OverlayBridge.emitToWebView(JSONObject().put("type", "toggle_close_loss"))
      }
    }
    closeLossBtn = clBtn
    header.addView(clBtn, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.WRAP_CONTENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { marginEnd = dp(4) })

    fun makeHeaderBtn(label: String, desc: String, onClick: () -> Unit): TextView {
      return TextView(this).apply {
        text = label
        contentDescription = desc
        setTextColor(Color.parseColor("#CBD5E1"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        gravity = Gravity.CENTER
        background = roundedBg("#1E293B", "#334155", 7)
        setOnClickListener { onClick() }
      }
    }

    val minBtn = makeHeaderBtn("—", "Minimize to bubble") { setMinimized(true) }
    val expandBtn = makeHeaderBtn("⤢", "Expand to full app") {
      OverlayBridge.emitToWebView(JSONObject().put("type", "expand_app"))
      OverlayBridge.bringAppToFront()
      removeOverlay()
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
    val closeBtn = makeHeaderBtn("✕", "Close floating window") {
      OverlayBridge.emitToWebView(JSONObject().put("type", "close_float"))
      removeOverlay()
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }

    val btnLp = {
      LinearLayout.LayoutParams(dp(26), dp(24)).apply { marginStart = dp(4) }
    }
    header.addView(minBtn, btnLp())
    header.addView(expandBtn, btnLp())
    header.addView(closeBtn, btnLp())
    card.addView(header)

    // Board row: Eval strip + Live Interactive Mini Chessboard
    val boardRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(2), dp(2), dp(2), dp(2))
    }
    boardRowContainer = boardRow
    val evalBar = MiniEvalBarView(this)
    evalBarView = evalBar
    val board = MiniChessBoardView(this).apply {
      onTapMove = { fromSq, toSq ->
        OverlayBridge.emitToWebView(
          JSONObject()
            .put("type", "tap_move")
            .put("from", fromSq)
            .put("to", toSq)
        )
      }
    }
    boardView = board
    val boardPixelSide = boardSidePx(currentCardWidthPx)
    boardRow.addView(evalBar, LinearLayout.LayoutParams(dp(10), boardPixelSide).apply { marginEnd = dp(5) })
    boardRow.addView(board, LinearLayout.LayoutParams(boardPixelSide, boardPixelSide))
    card.addView(boardRow)

    // Suggestion pill + Pace Ring
    val sugRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = roundedBg("#16283B", "#2F6F62", 10)
      setPadding(dp(7), dp(5), dp(7), dp(5))
    }
    val paceRing = MiniPaceRingView(this)
    paceRingView = paceRing
    sugRow.addView(paceRing, LinearLayout.LayoutParams(dp(24), dp(24)).apply { marginEnd = dp(7) })

    val textCol = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    val moveTv = TextView(this).apply {
      text = "Ready"
      setTextColor(Color.parseColor("#F8FAFC"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      setTypeface(null, Typeface.BOLD)
      maxLines = 1
    }
    val subTv = TextView(this).apply {
      text = "RyanEngine"
      setTextColor(Color.parseColor("#94A3B8"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
      maxLines = 1
    }
    moveTextView = moveTv
    subTextView = subTv
    textCol.addView(moveTv)
    textCol.addView(subTv)
    sugRow.addView(textCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
    card.addView(sugRow, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = dp(6) })

    // Bottom quick toggles + resize grip
    val footerRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    val lowBtn = TextView(this).apply {
      text = "⚡ Low"
      setTextColor(Color.parseColor("#CBD5E1"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = roundedBg("#1E293B", "#334155", 8)
      setPadding(dp(6), dp(5), dp(6), dp(5))
      setOnClickListener {
        OverlayBridge.emitToWebView(JSONObject().put("type", "toggle_low_time"))
      }
    }
    lowTimeBtn = lowBtn

    val brkBtn = TextView(this).apply {
      text = "1000+"
      setTextColor(Color.parseColor("#6AEBC1"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = roundedBg("#113433", "#2A7A68", 8)
      setPadding(dp(6), dp(5), dp(6), dp(5))
      setOnClickListener {
        OverlayBridge.emitToWebView(JSONObject().put("type", "toggle_bracket"))
      }
    }
    bracketBtn = brkBtn

    val blndBtn = TextView(this).apply {
      text = "B 0/1"
      setTextColor(Color.parseColor("#FDE68A"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
      setTypeface(null, Typeface.BOLD)
      gravity = Gravity.CENTER
      background = roundedBg("#3B2A12", "#D97706", 8)
      setPadding(dp(5), dp(5), dp(5), dp(5))
      visibility = View.GONE
      setOnClickListener {
        OverlayBridge.emitToWebView(JSONObject().put("type", "toggle_arm_blunder"))
      }
    }
    blunderBtn = blndBtn

    val resizeHandle = TextView(this).apply {
      text = "◢"
      setTextColor(Color.parseColor("#64748B"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      gravity = Gravity.CENTER
      setPadding(dp(6), dp(2), dp(2), dp(2))
    }
    attachResizeHandler(resizeHandle)

    footerRow.addView(lowBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(4) })
    footerRow.addView(brkBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(4) })
    footerRow.addView(blndBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(2) })
    footerRow.addView(resizeHandle, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
    card.addView(footerRow, LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = dp(6) })

    // ==================== 2. MINIMIZED FLOATING CHESS BUBBLE ====================
    val bubble = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = roundedBg("#F2111C2C", "#10B981", 99)
      setPadding(dp(12), dp(9), dp(12), dp(9))
      elevation = dp(12).toFloat()
      visibility = View.GONE
    }
    bubbleContainer = bubble

    val dot = View(this).apply {
      background = roundedBg("#10B981", null, 99)
    }
    bubbleAutoDot = dot
    bubble.addView(dot, LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(6) })

    val bubbleTv = TextView(this).apply {
      contentDescription = "RyanEngine"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      setTypeface(null, Typeface.BOLD)
    }
    bubbleMoveText = bubbleTv
    setBubbleLabel("")
    bubble.addView(bubbleTv)

    rootFrame.addView(card, FrameLayout.LayoutParams(currentCardWidthPx, FrameLayout.LayoutParams.WRAP_CONTENT))
    rootFrame.addView(bubble, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT))

    val params = WindowManager.LayoutParams(
      WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.WRAP_CONTENT,
      overlayWindowType(),
      WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      x = dp(12)
      y = dp(76)
    }

    attachDragHandler(header, snapToEdge = false, onTap = null)
    attachDragHandler(bubble, snapToEdge = true, onTap = { setMinimized(false) })

    overlayRoot = rootFrame
    overlayParams = params
    windowManager.addView(rootFrame, params)
  }

  private fun setBubbleLabel(label: String) {
    val view = bubbleMoveText ?: return
    val idle = label.isBlank()
    if (idle != (view.compoundDrawables[0] != null)) {
      val icon = if (idle) getDrawable(R.mipmap.ic_launcher)?.apply {
        setBounds(0, 0, dp(20), dp(20))
      } else null
      view.setCompoundDrawables(icon, null, null, null)
    }
    view.text = label
  }

  private fun setMinimized(minimized: Boolean) {
    isMinimized = minimized
    cardContainer?.visibility = if (minimized) View.GONE else View.VISIBLE
    bubbleContainer?.visibility = if (minimized) View.VISIBLE else View.GONE
    if (minimized) {
      snapWindowToNearestEdge()
    }
  }

  private fun snapWindowToNearestEdge() {
    val root = overlayRoot ?: return
    val lp = overlayParams ?: return
    val screenW = resources.displayMetrics.widthPixels
    val viewW = max(root.width, dp(72))
    lp.x = if (lp.x + viewW / 2 < screenW / 2) dp(8) else max(dp(8), screenW - viewW - dp(8))
    try {
      windowManager.updateViewLayout(root, lp)
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun attachDragHandler(target: View, snapToEdge: Boolean, onTap: (() -> Unit)?) {
    var startX = 0
    var startY = 0
    var touchStartX = 0f
    var touchStartY = 0f
    var moved = false

    target.setOnTouchListener { _, event ->
      val root = overlayRoot ?: return@setOnTouchListener false
      val lp = overlayParams ?: return@setOnTouchListener false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          startX = lp.x
          startY = lp.y
          touchStartX = event.rawX
          touchStartY = event.rawY
          moved = false
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = (event.rawX - touchStartX).roundToInt()
          val dy = (event.rawY - touchStartY).roundToInt()
          if (abs(dx) > dp(5) || abs(dy) > dp(5)) moved = true
          lp.x = (startX + dx).coerceIn(0, max(0, resources.displayMetrics.widthPixels - dp(56)))
          lp.y = (startY + dy).coerceIn(dp(24), max(dp(40), resources.displayMetrics.heightPixels - dp(64)))
          try {
            windowManager.updateViewLayout(root, lp)
          } catch (_: Throwable) {
            // ignore
          }
          true
        }
        MotionEvent.ACTION_UP -> {
          if (!moved && onTap != null) {
            onTap()
          } else if (snapToEdge) {
            snapWindowToNearestEdge()
          }
          true
        }
        else -> false
      }
    }
  }

  private fun attachResizeHandler(handle: View) {
    var initialW = 0
    var startRawX = 0f
    handle.setOnTouchListener { _, event ->
      val card = cardContainer ?: return@setOnTouchListener false
      val board = boardView ?: return@setOnTouchListener false
      val eval = evalBarView ?: return@setOnTouchListener false
      val dm = resources.displayMetrics
      val minW = (dm.widthPixels * 0.42f).roundToInt().coerceAtLeast(dp(180))
      val maxW = (dm.widthPixels * 0.88f).roundToInt().coerceAtMost(dp(420))
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          initialW = currentCardWidthPx
          startRawX = event.rawX
          true
        }
        MotionEvent.ACTION_MOVE -> {
          val newW = (initialW + (event.rawX - startRawX).roundToInt()).coerceIn(minW, maxW)
          currentCardWidthPx = newW
          card.layoutParams = (card.layoutParams as FrameLayout.LayoutParams).apply { width = newW }
          val boardSide = boardSidePx(newW)
          board.layoutParams = (board.layoutParams as LinearLayout.LayoutParams).apply {
            width = boardSide
            height = boardSide
          }
          eval.layoutParams = (eval.layoutParams as LinearLayout.LayoutParams).apply {
            height = boardSide
          }
          card.requestLayout()
          true
        }
        else -> false
      }
    }
  }

  fun applyStateJson(raw: String) {
    lastStateJson = raw
    val json = try {
      JSONObject(raw)
    } catch (_: Throwable) {
      return
    }

    val fen = json.optString("fen", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
    val orientation = json.optString("orientation", "w")
    val evalWhiteCp = json.optInt("evalWhiteCp", 0)
    val evalWhiteMate = if (json.isNull("evalWhiteMate")) null else json.optInt("evalWhiteMate")
    val bestSan = json.optString("bestMoveSan", "")
    val bestFrom = json.optString("bestMoveFrom", "").ifBlank { null }
    val bestTo = json.optString("bestMoveTo", "").ifBlank { null }
    val replyFrom = json.optString("replyFrom", "").ifBlank { null }
    val replyTo = json.optString("replyTo", "").ifBlank { null }
    val lastFrom = json.optString("lastMoveFrom", "").ifBlank { null }
    val lastTo = json.optString("lastMoveTo", "").ifBlank { null }
    val maiaPct = if (json.isNull("maiaPct")) null else json.optInt("maiaPct")
    val paceMs = json.optLong("paceMs", 0L)
    val thinking = json.optBoolean("thinking", false)
    val lowTimeMode = json.optBoolean("lowTimeMode", false)
    val bracket = json.optString("bracket", "1000-plus")
    val syncActive = json.optBoolean("syncActive", false)
    val autoMoveArmed = json.optBoolean("autoMoveArmed", false)
    val safeBlundersEnabled = json.optBoolean("safeBlundersEnabled", false)
    val safeBlundersMade = json.optInt("safeBlundersMade", 0)
    val safeBlunderBudget = json.optInt("safeBlunderBudget", 1)
    val armedBlunder = json.optBoolean("armedBlunder", false)
    val outcome = json.optString("matchOutcome", "normal")
    val fullLoss = outcome == "full-loss"
    val lossActive = fullLoss || outcome == "close-loss"
    val glow = if (fullLoss) "#EF4444" else "#F97316"
    val closeLossPhase = json.optString("closeLossPhase", "off")
    val statusText = json.optString("statusText", "")

    boardView?.updateOverlayState(
      fen = fen,
      orientation = orientation,
      bestFromSq = bestFrom,
      bestToSq = bestTo,
      replyFromSq = replyFrom,
      replyToSq = replyTo,
      lastFromSq = lastFrom,
      lastToSq = lastTo,
      theme = json.optString("boardTheme"),
      allowInteractive = !syncActive && !json.optBoolean("gameOver")
    )

    evalBarView?.updateEval(evalWhiteCp, evalWhiteMate, orientation == "b" || orientation == "black", json.optBoolean("fast"))

    // Move pill & bubble label
    val displayMove = when {
      thinking -> "Thinking..."
      bestSan.isNotBlank() -> "Play $bestSan"
      statusText.isNotBlank() -> statusText
      else -> "Waiting..."
    }
    val phaseTag = when (closeLossPhase) {
      "opening" -> if (fullLoss) "FL · Opening" else "CL · Opening"
      "giving-edge" -> "FL · Giving Edge"
      "trading-down" -> "FL · Trading Down"
      "drifting" -> "CL: Drifting"
      "fighting-down" -> "CL: Fighting"
      else -> "CL ON"
    }
    moveTextView?.text = displayMove
    subTextView?.text = when {
      fullLoss && json.optBoolean("resignCue", false) -> "Safe to Resign"
      thinking -> if (lowTimeMode) "Scramble <120ms" else if (lossActive) "$phaseTag…" else "Analyzing..."
      bestSan.isNotBlank() -> buildString {
        if (lossActive) {
          append(phaseTag)
          append(" · ")
        }
        if (maiaPct != null) append("Human $maiaPct%")
        if (paceMs > 0) {
          if (isNotEmpty()) append(" · ")
          append(String.format("%.1fs", paceMs / 1000.0))
        }
        if (isEmpty()) append("RyanEngine")
      }
      lossActive -> phaseTag
      syncActive -> "Live Sync"
      else -> "Tap board to move"
    }

    setBubbleLabel(if (thinking) "…" else bestSan)
    bubbleAutoDot?.background = roundedBg(
      if (autoMoveArmed) "#EF4444" else if (lossActive) glow else if (bestSan.isNotBlank()) "#10B981" else "#64748B",
      null,
      99
    )

    // Paint inside the reserved two-pixel rail without changing the board bounds.
    cardContainer?.background = GradientDrawable().apply {
      setColor(Color.parseColor("#F0111C2C"))
      cornerRadius = dp(14).toFloat()
      setStroke(
        if (lossActive) dp(2) else dp(1),
        Color.parseColor(if (lossActive) glow else "#64748B")
      )
    }
    boardRowContainer?.background = if (lossActive) {
      GradientDrawable().apply {
        setColor(Color.TRANSPARENT)
        cornerRadius = dp(6).toFloat()
        setStroke(dp(2), Color.parseColor(glow))
      }
    } else null
    boardRowContainer?.apply {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        elevation = if (lossActive) dp(5).toFloat() else 0f
        outlineAmbientShadowColor = Color.parseColor(glow)
        outlineSpotShadowColor = Color.parseColor(glow)
      }
    }
    closeLossBtn?.apply {
      isEnabled = json.optBoolean("outcomeEnabled", true)
      text = if (fullLoss) "FL ON" else if (lossActive) "CL ON" else "Normal"
      contentDescription = "Match outcome $text. " + if (fullLoss) "Turn off" else if (lossActive) "Switch to Full Loss" else "Switch to Close Loss"
      if (fullLoss && outcomePulse == null) {
        outcomePulse = ValueAnimator.ofFloat(1f, 0.74f).apply {
          duration = 950
          repeatMode = ValueAnimator.REVERSE
          repeatCount = ValueAnimator.INFINITE
          addUpdateListener { closeLossBtn?.alpha = it.animatedValue as Float }
          start()
        }
      } else if (!fullLoss) {
        outcomePulse?.cancel()
        outcomePulse = null
        alpha = if (isEnabled) 1f else 0.5f
      }
      setTextColor(Color.parseColor(if (lossActive) "#FFFBEB" else "#94A3B8"))
      background = if (lossActive) {
        GradientDrawable(
          GradientDrawable.Orientation.LEFT_RIGHT,
          if (fullLoss) intArrayOf(Color.parseColor("#9F1239"), Color.parseColor("#DC2626"))
          else intArrayOf(Color.parseColor("#DC2626"), Color.parseColor("#F59E0B"))
        ).apply {
          cornerRadius = dp(99).toFloat()
          setStroke(dp(1), Color.parseColor(if (fullLoss) "#FF8181" else "#FED7AA"))
        }
      } else {
        roundedBg("#0F172A", "#475569", 99)
      }
    }

    // Pace ring animation on new suggestion
    val moveKey = "$fen|$bestSan|$paceMs"
    if (bestSan.isNotBlank() && paceMs > 0 && moveKey != lastMoveKey) {
      lastMoveKey = moveKey
      paceRingView?.startPace(paceMs)
    } else if (bestSan.isBlank()) {
      lastMoveKey = ""
      paceRingView?.reset()
    }

    // Quick toggles
    lowTimeBtn?.apply {
      background = if (lowTimeMode) roundedBg("#452C12", "#F59E0B", 8) else roundedBg("#1E293B", "#334155", 8)
      setTextColor(Color.parseColor(if (lowTimeMode) "#FBBF24" else "#CBD5E1"))
    }
    bracketBtn?.text = if (bracket == "under-1000") "<1000 Elo" else "1000+ Elo"
    blunderBtn?.apply {
      visibility = if (safeBlundersEnabled) View.VISIBLE else View.GONE
      val label = when (json.optString("blunderLabel")) {
        "Again?" -> "AGAIN?"
        "Done" -> "DONE"
        "Paused" -> "PAUSE"
        "Ready" -> "READY"
        else -> if (armedBlunder) "ARM" else "B"
      }
      text = "$label $safeBlundersMade/$safeBlunderBudget"
      contentDescription = "$text. " + json.optString("blunderHint")
      background = if (armedBlunder) roundedBg("#B45309", "#FDE68A", 8) else roundedBg("#2B2112", "#92400E", 8)
      setTextColor(Color.parseColor(if (armedBlunder) "#FFFBEB" else "#FCD34D"))
    }
    autoKillBtn?.visibility = if (autoMoveArmed) View.VISIBLE else View.GONE
  }

  private fun removeOverlay() {
    outcomePulse?.cancel()
    outcomePulse = null
    val root = overlayRoot ?: return
    overlayRoot = null
    overlayParams = null
    try {
      windowManager.removeView(root)
    } catch (_: Throwable) {
      // ignore
    }
  }

  // ==================== 2-CORNER BOARD CALIBRATION OVERLAY ====================
  private fun showCalibrationOverlay() {
    removeCalibrationOverlay()

    val container = FrameLayout(this).apply {
      setBackgroundColor(Color.argb(125, 11, 18, 30))
    }

    var topLeftX = -1f
    var topLeftY = -1f

    val markerView = object : View(this) {
      private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#10B981") }
      private val boxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#10B981")
        style = Paint.Style.STROKE
        strokeWidth = dp(3).toFloat()
      }
      var bottomRightX = -1f
      var bottomRightY = -1f

      override fun onDraw(canvas: Canvas) {
        if (topLeftX >= 0f && topLeftY >= 0f) {
          canvas.drawCircle(topLeftX, topLeftY, dp(10).toFloat(), dotPaint)
        }
        if (topLeftX >= 0f && bottomRightX >= 0f) {
          canvas.drawRect(
            min(topLeftX, bottomRightX),
            min(topLeftY, bottomRightY),
            max(topLeftX, bottomRightX),
            max(topLeftY, bottomRightY),
            boxPaint
          )
        }
      }
    }

    val banner = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = roundedBg("#F0111C2C", "#10B981", 12)
      setPadding(dp(14), dp(10), dp(14), dp(10))
    }
    val promptTv = TextView(this).apply {
      text = "Step 1/2: Tap TOP-LEFT corner of board (a8 / h1)"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      setTypeface(null, Typeface.BOLD)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val cancelBtn = TextView(this).apply {
      text = "Cancel"
      setTextColor(Color.parseColor("#FDA4AF"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      setTypeface(null, Typeface.BOLD)
      setPadding(dp(10), dp(4), dp(4), dp(4))
      setOnClickListener {
        removeCalibrationOverlay()
        OverlayBridge.bringAppToFront()
      }
    }
    banner.addView(promptTv)
    banner.addView(cancelBtn)

    container.addView(markerView, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.MATCH_PARENT
    ))
    container.addView(banner, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.WRAP_CONTENT,
      Gravity.TOP
    ).apply {
      topMargin = dp(42)
      marginStart = dp(16)
      marginEnd = dp(16)
    })

    markerView.setOnTouchListener { _, event ->
      if (event.actionMasked == MotionEvent.ACTION_UP) {
        if (topLeftX < 0f) {
          topLeftX = event.rawX
          topLeftY = event.rawY
          promptTv.text = "Step 2/2: Tap BOTTOM-RIGHT corner of board (h1 / a8)"
          markerView.invalidate()
        } else {
          val brX = event.rawX
          val brY = event.rawY
          markerView.bottomRightX = brX
          markerView.bottomRightY = brY
          markerView.invalidate()

          val left = min(topLeftX, brX)
          val right = max(topLeftX, brX)
          val top = min(topLeftY, brY)
          val bottom = max(topLeftY, brY)

          val dm = resources.displayMetrics
          getSharedPreferences(OverlayBridge.PREFS_CALIBRATION, Context.MODE_PRIVATE)
            .edit()
            .putBoolean("calibrated", true)
            .putFloat("left", left)
            .putFloat("top", top)
            .putFloat("right", right)
            .putFloat("bottom", bottom)
            .putFloat("screenW", dm.widthPixels.toFloat())
            .putFloat("screenH", dm.heightPixels.toFloat())
            .apply()
          OverlayBridge.notifyBoardBoxUpdated()

          OverlayBridge.emitToWebView(
            JSONObject()
              .put("type", "calibration_saved")
              .put("left", left.toDouble())
              .put("top", top.toDouble())
              .put("right", right.toDouble())
              .put("bottom", bottom.toDouble())
          )
          promptTv.text = "Board calibrated!"
          container.postDelayed({
            removeCalibrationOverlay()
            OverlayBridge.bringAppToFront()
          }, 380)
        }
        true
      } else {
        event.actionMasked == MotionEvent.ACTION_DOWN
      }
    }

    val params = WindowManager.LayoutParams(
      WindowManager.LayoutParams.MATCH_PARENT,
      WindowManager.LayoutParams.MATCH_PARENT,
      overlayWindowType(),
      WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
      PixelFormat.TRANSLUCENT
    )
    calibrationView = container
    windowManager.addView(container, params)
  }

  private fun removeCalibrationOverlay() {
    val v = calibrationView ?: return
    calibrationView = null
    try {
      windowManager.removeView(v)
    } catch (_: Throwable) {
      // ignore
    }
  }

  /** Thin vertical eval bar inside the floating card */
  private class MiniEvalBarView(context: Context) : View(context) {
    private var whiteShare = 0.5f
    private var flipped = false
    private val darkPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#1E293B") }
    private val whitePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#E2E8F0") }

    private var motion: ValueAnimator? = null
    fun updateEval(whiteCp: Int, whiteMate: Int?, isBlackBottom: Boolean, fast: Boolean) {
      flipped = isBlackBottom
      val target = when {
        whiteMate != null -> if (whiteMate > 0) 0.96f else 0.04f
        else -> (0.5 + 0.45 * tanh(whiteCp / 420.0)).toFloat().coerceIn(0.05f, 0.95f)
      }
      motion?.cancel()
      motion = ValueAnimator.ofFloat(whiteShare, target).apply {
        duration = if (fast) 65L else 250L
        addUpdateListener { whiteShare = it.animatedValue as Float; invalidate() }
        start()
      }
    }

    override fun onDetachedFromWindow() {
      motion?.cancel()
      super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
      val w = width.toFloat()
      val h = height.toFloat()
      canvas.drawRoundRect(0f, 0f, w, h, 4f, 4f, darkPaint)
      val whiteH = h * whiteShare
      if (flipped) {
        canvas.drawRoundRect(0f, 0f, w, whiteH, 4f, 4f, whitePaint)
      } else {
        canvas.drawRoundRect(0f, h - whiteH, w, h, 4f, 4f, whitePaint)
      }
    }
  }

  /** Circular Human Pace Ring synced to cognitive timing delay */
  private class MiniPaceRingView(context: Context) : View(context) {
    private var progress = 0f
    private var animator: ValueAnimator? = null
    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#334155")
      style = Paint.Style.STROKE
      strokeWidth = 5f
    }
    private val arcPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.parseColor("#10B981")
      style = Paint.Style.STROKE
      strokeWidth = 5f
      strokeCap = Paint.Cap.ROUND
    }
    private val oval = RectF()

    override fun onDetachedFromWindow() {
      animator?.cancel()
      super.onDetachedFromWindow()
    }

    fun startPace(durationMs: Long) {
      animator?.cancel()
      val clamped = durationMs.coerceIn(350L, 12000L)
      animator = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = clamped
        interpolator = LinearInterpolator()
        addUpdateListener {
          progress = it.animatedValue as Float
          invalidate()
        }
        start()
      }
    }

    fun reset() {
      animator?.cancel()
      progress = 0f
      invalidate()
    }

    override fun onDraw(canvas: Canvas) {
      val pad = 4f
      oval.set(pad, pad, width - pad, height - pad)
      canvas.drawOval(oval, trackPaint)
      if (progress > 0f) {
        canvas.drawArc(oval, -90f, 360f * progress, false, arcPaint)
      }
    }
  }
}
