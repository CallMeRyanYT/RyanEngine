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
    color = Color.argb(225, 255, 170, 0)
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
  }
  private val arrowHeadPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(225, 255, 170, 0)
    style = Paint.Style.FILL
  }
  private val replyLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(165, 30, 41, 59)
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    pathEffect = DashPathEffect(floatArrayOf(10f, 8f), 0f)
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

    // Optional expected reply dashed arrow
    val rf = replyFrom
    val rt = replyTo
    if (rf != null && rt != null) {
      val p1 = squareCenter(rf, sqSize)
      val p2 = squareCenter(rt, sqSize)
      if (p1 != null && p2 != null) {
        replyLinePaint.strokeWidth = sqSize * 0.11f
        canvas.drawLine(p1.first, p1.second, p2.first, p2.second, replyLinePaint)
      }
    }

    // Recommended move bold vivid orange arrow
    val bf = bestFrom
    val bt = bestTo
    if (bf != null && bt != null) {
      val p1 = squareCenter(bf, sqSize)
      val p2 = squareCenter(bt, sqSize)
      if (p1 != null && p2 != null) {
        drawArrow(canvas, p1.first, p1.second, p2.first, p2.second, sqSize)
      }
    }
  }

  private fun drawArrow(
    canvas: Canvas,
    x1: Float,
    y1: Float,
    x2: Float,
    y2: Float,
    sqSize: Float
  ) {
    val angle = atan2((y2 - y1).toDouble(), (x2 - x1).toDouble())
    val headLen = sqSize * 0.42f
    val headWidth = sqSize * 0.34f
    val endX = x2 - (cos(angle) * headLen * 0.65).toFloat()
    val endY = y2 - (sin(angle) * headLen * 0.65).toFloat()

    arrowLinePaint.strokeWidth = sqSize * 0.19f
    canvas.drawLine(x1, y1, endX, endY, arrowLinePaint)

    val path = Path().apply {
      moveTo(x2, y2)
      lineTo(
        x2 - (cos(angle - Math.PI / 6.0) * headLen).toFloat(),
        y2 - (sin(angle - Math.PI / 6.0) * headLen).toFloat()
      )
      lineTo(
        x2 - (cos(angle + Math.PI / 6.0) * headLen).toFloat(),
        y2 - (sin(angle + Math.PI / 6.0) * headLen).toFloat()
      )
      close()
    }
    canvas.drawPath(path, arrowHeadPaint)
    // Subtle center dot at origin square
    val r = headWidth * 0.25f
    canvas.drawOval(RectF(x1 - r, y1 - r, x1 + r, y1 + r), arrowHeadPaint)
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
