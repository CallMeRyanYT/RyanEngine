package com.ryanengine.app

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.view.MotionEvent
import android.view.View
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

/**
 * Interactive mini chessboard rendered natively in the Android Floating Overlay:
 * - Exact Chess.com Classic Green palette (#ebecd0 light, #739552 dark) & parity
 * - Vivid orange move arrow + optional dashed expected-reply arrow
 * - Tap-to-move interaction synced straight back to the main Tauri WebView
 */
class MiniChessBoardView(context: Context) : View(context) {
  private val grid = Array(8) { CharArray(8) { ' ' } }
  private var orientationBlack = false
  private var bestFrom: String? = null
  private var bestTo: String? = null
  private var replyFrom: String? = null
  private var replyTo: String? = null
  private var lastFrom: String? = null
  private var lastTo: String? = null
  private var selectedSq: String? = null
  private var interactive = true
  private var position = ""

  var onTapMove: ((fromSq: String, toSq: String) -> Unit)? = null

  private val lightSqPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#EBECD0") }
  private val darkSqPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#739552") }
  private val lastLightPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#F5F682") }
  private val lastDarkPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#B9CA43") }
  private val selectedPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(120, 255, 170, 0) }

  private val whitePieceFill = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.WHITE
    textAlign = Paint.Align.CENTER
  }
  private val whitePieceStroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#111827")
    style = Paint.Style.STROKE
    textAlign = Paint.Align.CENTER
  }
  private val blackPieceFill = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.parseColor("#111827")
    textAlign = Paint.Align.CENTER
  }
  private val blackPieceHalo = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(170, 248, 250, 252)
    style = Paint.Style.STROKE
    textAlign = Paint.Align.CENTER
  }

  private val arrowLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(226, 245, 158, 11) // Amber-gold #F59E0B
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val arrowHeadPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(232, 245, 158, 11)
    style = Paint.Style.FILL
  }
  private val replyHaloPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(170, 248, 250, 252)
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
    pathEffect = DashPathEffect(floatArrayOf(9f, 7f), 0f)
  }
  private val replyLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(205, 56, 189, 248) // Cool slate-cyan #38BDF8
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
    pathEffect = DashPathEffect(floatArrayOf(9f, 7f), 0f)
  }
  private val replyHeadPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(215, 56, 189, 248)
    style = Paint.Style.FILL
  }

  init {
    setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
  }

  fun setFen(fen: String) {
    val placement = fen.trim().split(" ").firstOrNull() ?: return
    val ranks = placement.split("/")
    if (ranks.size != 8) return
    for (r in 0 until 8) {
      var f = 0
      for (ch in ranks[r]) {
        if (ch in '1'..'8') {
          val count = ch - '0'
          repeat(count) {
            if (f < 8) {
              grid[r][f] = ' '
              f++
            }
          }
        } else if (f < 8) {
          grid[r][f] = ch
          f++
        }
      }
      while (f < 8) {
        grid[r][f] = ' '
        f++
      }
    }
    selectedSq = null
    invalidate()
  }

  fun updateOverlayState(
    fen: String,
    orientation: String,
    bestFromSq: String?,
    bestToSq: String?,
    replyFromSq: String?,
    replyToSq: String?,
    lastFromSq: String?,
    lastToSq: String?,
    theme: String,
    allowInteractive: Boolean
  ) {
    val flipped = orientation == "b" || orientation == "black"
    if (flipped != orientationBlack || !allowInteractive) selectedSq = null
    orientationBlack = flipped
    val colors = when (theme) {
      "tournament-wood" -> listOf("#f0d9b5", "#ad7856", "#ffdf80", "#da9f42")
      "slate-dark" -> listOf("#cbd5e1", "#475569", "#d9f99d", "#4d7c0f")
      else -> listOf("#ebecd0", "#739552", "#f5f682", "#b9ca43")
    }
    lightSqPaint.color = Color.parseColor(colors[0])
    darkSqPaint.color = Color.parseColor(colors[1])
    lastLightPaint.color = Color.parseColor(colors[2])
    lastDarkPaint.color = Color.parseColor(colors[3])
    bestFrom = bestFromSq?.takeIf { it.length == 2 }
    bestTo = bestToSq?.takeIf { it.length == 2 }
    replyFrom = replyFromSq?.takeIf { it.length == 2 }
    replyTo = replyToSq?.takeIf { it.length == 2 }
    lastFrom = lastFromSq?.takeIf { it.length == 2 }
    lastTo = lastToSq?.takeIf { it.length == 2 }
    interactive = allowInteractive
    if (position != fen) {
      position = fen
      setFen(fen)
    } else invalidate()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    val size = if (h > 0) min(w, h) else w
    setMeasuredDimension(size, size)
  }

  private fun squareCenter(sq: String, sqSize: Float): Pair<Float, Float>? {
    if (sq.length != 2) return null
    val fileIdx = sq[0] - 'a'
    val rankIdx = sq[1] - '1'
    if (fileIdx !in 0..7 || rankIdx !in 0..7) return null
    val col = if (orientationBlack) 7 - fileIdx else fileIdx
    val row = if (orientationBlack) rankIdx else 7 - rankIdx
    return Pair((col + 0.5f) * sqSize, (row + 0.5f) * sqSize)
  }

  private fun pieceGlyph(ch: Char): String = when (ch) {
    'K', 'k' -> "\u265A"
    'Q', 'q' -> "\u265B"
    'R', 'r' -> "\u265C"
    'B', 'b' -> "\u265D"
    'N', 'n' -> "\u265E"
    'P', 'p' -> "\u265F"
    else -> ""
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val boardSize = min(width, height).toFloat()
    if (boardSize <= 0f) return
    val sqSize = boardSize / 8f

    whitePieceFill.textSize = sqSize * 0.78f
    whitePieceStroke.textSize = sqSize * 0.78f
    whitePieceStroke.strokeWidth = sqSize * 0.055f
    blackPieceFill.textSize = sqSize * 0.78f
    blackPieceHalo.textSize = sqSize * 0.78f
    blackPieceHalo.strokeWidth = sqSize * 0.045f

    val fm = whitePieceFill.fontMetrics
    val textBaselineOffset = -(fm.ascent + fm.descent) / 2f

    for (row in 0 until 8) {
      for (col in 0 until 8) {
        val fileIdx = if (orientationBlack) 7 - col else col
        val rankIdx = if (orientationBlack) row else 7 - row // 0=rank1 .. 7=rank8
        val sqName = "${('a' + fileIdx)}${('1' + rankIdx)}"
        val isLight = (fileIdx + rankIdx) % 2 == 1
        val isLast = sqName == lastFrom || sqName == lastTo

        val left = col * sqSize
        val top = row * sqSize
        val paint = when {
          isLast && isLight -> lastLightPaint
          isLast -> lastDarkPaint
          isLight -> lightSqPaint
          else -> darkSqPaint
        }
        canvas.drawRect(left, top, left + sqSize, top + sqSize, paint)

        if (sqName == selectedSq) {
          canvas.drawRect(left, top, left + sqSize, top + sqSize, selectedPaint)
        }

        val gridRow = 7 - rankIdx
        val piece = grid[gridRow][fileIdx]
        if (piece != ' ') {
          val glyph = pieceGlyph(piece)
          val cx = left + sqSize / 2f
          val cy = top + sqSize / 2f + textBaselineOffset
          if (piece.isUpperCase()) {
            canvas.drawText(glyph, cx, cy, whitePieceStroke)
            canvas.drawText(glyph, cx, cy, whitePieceFill)
          } else {
            canvas.drawText(glyph, cx, cy, blackPieceHalo)
            canvas.drawText(glyph, cx, cy, blackPieceFill)
          }
        }
      }
    }

    // Secondary dashed cool slate-cyan arrow (opponent's best reply / threat)
    val rf = replyFrom
    val rt = replyTo
    if (rf != null && rt != null) {
      drawSleekArrow(canvas, rf, rt, sqSize, isSecondary = true)
    }

    // Primary amber-gold arrow (your recommended move, with bent L-shaped Knight paths!)
    val bf = bestFrom
    val bt = bestTo
    if (bf != null && bt != null) {
      drawSleekArrow(canvas, bf, bt, sqSize, isSecondary = false)
    }
  }

  private fun drawSleekArrow(
    canvas: Canvas,
    fromSq: String,
    toSq: String,
    sqSize: Float,
    isSecondary: Boolean
  ) {
    val p1 = squareCenter(fromSq, sqSize) ?: return
    val p2 = squareCenter(toSq, sqSize) ?: return

    val df = kotlin.math.abs(fromSq[0] - toSq[0])
    val dr = kotlin.math.abs(fromSq[1] - toSq[1])
    val isKnight = (df == 1 && dr == 2) || (df == 2 && dr == 1)

    val originOffset = sqSize * 0.18f
    val headLen = sqSize * (if (isSecondary) 0.32f else 0.38f)
    val headHalfW = sqSize * (if (isSecondary) 0.22f else 0.26f)
    val shaftGap = if (isSecondary) sqSize * 0.06f else 0f

    val path = Path()
    val angle: Double
    val tipX: Float
    val tipY: Float

    if (isKnight) {
      val dx = p2.first - p1.first
      val dy = p2.second - p1.second
      val horizFirst = kotlin.math.abs(dx) > kotlin.math.abs(dy)
      val cx = if (horizFirst) p2.first else p1.first
      val cy = if (horizFirst) p1.second else p2.second

      val l1Len = kotlin.math.hypot((cx - p1.first).toDouble(), (cy - p1.second).toDouble()).toFloat().coerceAtLeast(1f)
      val u1x = (cx - p1.first) / l1Len
      val u1y = (cy - p1.second) / l1Len

      val l2Len = kotlin.math.hypot((p2.first - cx).toDouble(), (p2.second - cy).toDouble()).toFloat().coerceAtLeast(1f)
      val u2x = (p2.first - cx) / l2Len
      val u2y = (p2.second - cy) / l2Len

      val sx = p1.first + u1x * originOffset
      val sy = p1.second + u1y * originOffset
      tipX = p2.first - u2x * (sqSize * 0.1f)
      tipY = p2.second - u2y * (sqSize * 0.1f)
      val baseX = tipX - u2x * (headLen + shaftGap)
      val baseY = tipY - u2y * (headLen + shaftGap)

      val r = sqSize * 0.28f
      path.moveTo(sx, sy)
      path.lineTo(cx - u1x * r, cy - u1y * r)
      path.quadTo(cx, cy, cx + u2x * r, cy + u2y * r)
      path.lineTo(baseX, baseY)
      angle = atan2(u2y.toDouble(), u2x.toDouble())
    } else {
      val dx = p2.first - p1.first
      val dy = p2.second - p1.second
      val len = kotlin.math.hypot(dx.toDouble(), dy.toDouble()).toFloat().coerceAtLeast(1f)
      val ux = dx / len
      val uy = dy / len

      val sx = p1.first + ux * originOffset
      val sy = p1.second + uy * originOffset
      tipX = p2.first - ux * (sqSize * 0.1f)
      tipY = p2.second - uy * (sqSize * 0.1f)
      val baseX = tipX - ux * (headLen + shaftGap)
      val baseY = tipY - uy * (headLen + shaftGap)

      path.moveTo(sx, sy)
      path.lineTo(baseX, baseY)
      angle = atan2(uy.toDouble(), ux.toDouble())
    }

    if (isSecondary) {
      replyHaloPaint.strokeWidth = sqSize * 0.16f
      replyLinePaint.strokeWidth = sqSize * 0.10f
      canvas.drawPath(path, replyHaloPaint)
      canvas.drawPath(path, replyLinePaint)
    } else {
      arrowLinePaint.strokeWidth = sqSize * 0.17f
      canvas.drawPath(path, arrowLinePaint)
    }

    val ux = cos(angle).toFloat()
    val uy = sin(angle).toFloat()
    val px = -uy
    val py = ux
    val hBaseX = tipX - ux * headLen
    val hBaseY = tipY - uy * headLen

    val headPath = Path().apply {
      moveTo(tipX, tipY)
      lineTo(hBaseX + px * headHalfW, hBaseY + py * headHalfW)
      lineTo(hBaseX - px * headHalfW, hBaseY - py * headHalfW)
      close()
    }
    canvas.drawPath(headPath, if (isSecondary) replyHeadPaint else arrowHeadPaint)
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!interactive) return false
    if (event.action == MotionEvent.ACTION_UP) {
      val boardSize = min(width, height).toFloat()
      if (event.x < 0 || event.y < 0 || event.x >= boardSize || event.y >= boardSize) return true
      val sqSize = boardSize / 8f
      val col = (event.x / sqSize).toInt().coerceIn(0, 7)
      val row = (event.y / sqSize).toInt().coerceIn(0, 7)
      val fileIdx = if (orientationBlack) 7 - col else col
      val rankIdx = if (orientationBlack) row else 7 - row
      val tapped = "${('a' + fileIdx)}${('1' + rankIdx)}"

      val prev = selectedSq
      if (prev == null) {
        val piece = grid[7 - rankIdx][fileIdx]
        if (piece != ' ') {
          selectedSq = tapped
          invalidate()
        } else {
          // Support smart one-tap move by delegating target square to main WebView
          onTapMove?.invoke("", tapped)
        }
      } else if (prev == tapped) {
        selectedSq = null
        invalidate()
      } else {
        selectedSq = null
        invalidate()
        onTapMove?.invoke(prev, tapped)
      }
      performClick()
      return true
    }
    return event.action == MotionEvent.ACTION_DOWN
  }

  override fun performClick(): Boolean {
    return super.performClick()
  }
}
