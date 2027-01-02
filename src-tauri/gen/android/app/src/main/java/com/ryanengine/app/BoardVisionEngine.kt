package com.ryanengine.app

import android.content.Context
import android.graphics.Rect
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Theme-agnostic 8x8 chessboard detector, 2-frame stability filter, and auto-calibrating
 * template + move-diff feature extractor for Phone App Sync (native Chess.com Android app).
 *
 * Works purely on downscaled RGBA_8888 capture buffers (~720px wide) at ~1.5-2 FPS with
 * low memory churn and emits compact JSON square observations to TypeScript's `BoardDiffTracker`
 * for exact `chess.js` legal-move matching (normal, capture, en passant, castling, promotion).
 */
class BoardVisionEngine(private val context: Context) {

  data class FrameEmission(
    val payload: JSONObject,
    val boardFound: Boolean,
  )

  private data class SquareFeatures(
    val patch: FloatArray,      // 8x8 = 64 raw luma values (0..255)
    val normPatch: FloatArray,  // 64 zero-mean unit-variance values
    val edgeEnergy: Float,      // inner mean gradient magnitude
    val cornerLuma: Float,      // background square luma estimated from outer margin corners
    val pieceLuma: Float,       // foreground pixel mean luma (distinguishes white vs black pieces)
    val fgContrast: Float,      // foreground contrast vs background corner luma
  )

  private data class PieceTemplate(
    val piece: String,          // 'P','N','B','R','Q','K','p','n','b','r','q','k'
    val normPatch: FloatArray,
    val edgeEnergy: Float,
    val pieceLuma: Float,
  )

  private var lockedBoard: Rect? = null
  private var lockedWidth: Int = 0
  private var lockedHeight: Int = 0
  private var manualOrientation: String? = null
  private var detectedOrientation: String = "white"

  // 2-frame stability & committed state
  private var prevFeatures: Array<SquareFeatures>? = null
  private var committedFeatures: Array<SquareFeatures>? = null
  private var stableFrameCount: Int = 0
  private var hasEmittedStartPos: Boolean = false
  private var lastBoardFound: Boolean = false
  private var emptyEdgeBaseline: Float = 8.0f
  private var whitePieceLumaMean: Float = 210.0f
  private var blackPieceLumaMean: Float = 55.0f
  private var templates: List<PieceTemplate> = emptyList()
  private var pendingForceRescan: Boolean = false

  fun resetForResize() {
    lockedBoard = null
    lockedWidth = 0
    lockedHeight = 0
    prevFeatures = null
    committedFeatures = null
    stableFrameCount = 0
    hasEmittedStartPos = false
    lastBoardFound = false
  }

  fun requestRescan() {
    lockedBoard = null
    pendingForceRescan = true
    prevFeatures = null
    stableFrameCount = 0
  }

  fun refreshManualBox() {
    lockedBoard = null
    pendingForceRescan = true
    prevFeatures = null
    stableFrameCount = 0
  }

  fun flipOrientation(): String {
    val current = manualOrientation ?: detectedOrientation
    val next = if (current == "black") "white" else "black"
    manualOrientation = next
    detectedOrientation = next
    pendingForceRescan = true
    return next
  }

  fun currentOrientation(): String = manualOrientation ?: detectedOrientation

  /**
   * Analyze one RGBA_8888 frame buffer from ImageReader.
   * Returns a [FrameEmission] only when a stable board change or forced rescan occurs.
   */
  fun processRgbaFrame(
    buffer: ByteBuffer,
    width: Int,
    height: Int,
    pixelStride: Int,
    rowStride: Int,
  ): FrameEmission? {
    if (width < 120 || height < 120) return null

    // Convert RGBA_8888 to compact luminance array (0..255)
    val luma = ByteArray(width * height)
    var dstIdx = 0
    for (y in 0 until height) {
      val rowOffset = y * rowStride
      for (x in 0 until width) {
        val px = rowOffset + x * pixelStride
        if (px + 2 < buffer.limit()) {
          val r = buffer.get(px).toInt() and 0xFF
          val g = buffer.get(px + 1).toInt() and 0xFF
          val b = buffer.get(px + 2).toInt() and 0xFF
          luma[dstIdx] = ((77 * r + 150 * g + 29 * b) shr 8).toByte()
        }
        dstIdx += 1
      }
    }

    // 1. Locate board (prefer user 2-corner calibrated box if present, else auto-detect)
    if (lockedBoard == null || lockedWidth != width || lockedHeight != height) {
      val box = loadManualBoardBox(width, height) ?: detectBoardRect(luma, width, height)
      if (box == null) {
        lastBoardFound = false
        return null
      }
      lockedBoard = box
      lockedWidth = width
      lockedHeight = height
    }
    val board = lockedBoard ?: return null
    lastBoardFound = true

    // 2. Extract 64 square feature vectors
    val features = extractAllSquares(luma, width, height, board)

    // 3. Require 2 consecutive stable frames (ignores drag/animation frames)
    val prev = prevFeatures
    prevFeatures = features
    if (prev == null) {
      stableFrameCount = 0
      return null
    }

    var maxInterFrameDiff = 0f
    for (i in 0 until 64) {
      val d = patchDelta(prev[i].patch, features[i].patch)
      if (d > maxInterFrameDiff) maxInterFrameDiff = d
    }
    if (maxInterFrameDiff > 0.055f) {
      stableFrameCount = 0
      return null
    }
    stableFrameCount += 1
    if (stableFrameCount < 2 && !pendingForceRescan) {
      return null
    }

    // 4. Adaptive occupancy threshold from the quietest squares on the board
    val sortedEdges = features.map { it.edgeEnergy }.sorted()
    val emptyMedianEdge = sortedEdges[12] // ~20th percentile square is almost always empty
    emptyEdgeBaseline = emptyMedianEdge.coerceIn(2.0f, 18.0f)
    val occEdgeThreshold = max(emptyEdgeBaseline * 2.1f + 4.5f, 11.0f)
    val occContrastThreshold = 20.0f

    val occupied = BooleanArray(64) { idx ->
      features[idx].edgeEnergy >= occEdgeThreshold || features[idx].fgContrast >= occContrastThreshold
    }

    // 5. Check for fresh starting position (rows 0..1 and 6..7 occupied, rows 2..5 empty)
    var topOcc = 0
    var botOcc = 0
    var midOcc = 0
    for (r in 0 until 8) {
      for (c in 0 until 8) {
        if (!occupied[r * 8 + c]) continue
        when {
          r <= 1 -> topOcc += 1
          r >= 6 -> botOcc += 1
          else -> midOcc += 1
        }
      }
    }
    val looksLikeStartPos = topOcc >= 13 && botOcc >= 13 && midOcc <= 2

    if (looksLikeStartPos) {
      // Auto-detect orientation from piece foreground brightness (bottom 2 rows vs top 2 rows)
      var topLumaSum = 0f
      var botLumaSum = 0f
      for (c in 0 until 8) {
        topLumaSum += features[0 * 8 + c].pieceLuma + features[1 * 8 + c].pieceLuma
        botLumaSum += features[6 * 8 + c].pieceLuma + features[7 * 8 + c].pieceLuma
      }
      val topMean = topLumaSum / 16f
      val botMean = botLumaSum / 16f
      val autoOri = if (botMean >= topMean) "white" else "black"
      detectedOrientation = autoOri
      val orientation = manualOrientation ?: autoOri

      if (orientation == "white") {
        whitePieceLumaMean = botMean
        blackPieceLumaMean = topMean
      } else {
        whitePieceLumaMean = topMean
        blackPieceLumaMean = botMean
      }

      // Snapshot theme-agnostic templates directly from the 32 starting pieces
      calibrateTemplatesFromStartPos(features, orientation)

      val wasAlreadyCommittedStart = hasEmittedStartPos && !pendingForceRescan &&
        committedFeatures != null && maxPatchDelta(committedFeatures!!, features) < 0.06f

      committedFeatures = features
      hasEmittedStartPos = true
      pendingForceRescan = false

      if (wasAlreadyCommittedStart) {
        return null
      }

      val payload = JSONObject()
        .put("type", "phone_app_frame")
        .put("event", "startpos")
        .put("orientation", orientation)
        .put("boardRect", rectJson(board, width, height))
      return FrameEmission(payload, true)
    }

    // 6. Regular stable frame: check if anything actually changed since last committed frame
    val committed = committedFeatures
    val forceRescan = pendingForceRescan
    pendingForceRescan = false

    val changeScores = FloatArray(64)
    var maxChange = 0f
    if (committed != null) {
      for (i in 0 until 64) {
        val score = combinedSquareChange(committed[i], features[i])
        changeScores[i] = score
        if (score > maxChange) maxChange = score
      }
      if (!forceRescan && maxChange < 0.065f) {
        return null
      }
    } else {
      for (i in 0 until 64) changeScores[i] = if (occupied[i]) 0.5f else 0f
    }

    committedFeatures = features
    hasEmittedStartPos = false
    val orientation = currentOrientation()

    val squaresJson = JSONArray()
    val midLuma = (whitePieceLumaMean + blackPieceLumaMean) * 0.5f
    for (row in 0 until 8) {
      for (col in 0 until 8) {
        val idx = row * 8 + col
        val sqName = screenCellToSquare(row, col, orientation)
        val f = features[idx]
        val isOcc = occupied[idx]
        val (tplPiece, tplConf) = if (isOcc && templates.isNotEmpty()) {
          classifyWithTemplates(f)
        } else {
          Pair(null, 0f)
        }
        val colorGuess = if (!isOcc) {
          null
        } else if (tplPiece != null && tplConf >= 0.52f) {
          if (tplPiece[0].isUpperCase()) "w" else "b"
        } else {
          if (f.pieceLuma >= midLuma) "w" else "b"
        }

        val item = JSONObject()
          .put("sq", sqName)
          .put("d", ((changeScores[idx] * 1000f).roundToInt() / 1000.0))
          .put("occ", isOcc)
        if (colorGuess != null) item.put("col", colorGuess)
        if (tplPiece != null) {
          item.put("tpl", tplPiece)
          item.put("conf", ((tplConf * 100f).roundToInt() / 100.0))
        }
        squaresJson.put(item)
      }
    }

    val eventKind = if (committed == null || forceRescan) "rescan" else "diff"
    val payload = JSONObject()
      .put("type", "phone_app_frame")
      .put("event", eventKind)
      .put("orientation", orientation)
      .put("hasTemplates", templates.isNotEmpty())
      .put("boardRect", rectJson(board, width, height))
      .put("squares", squaresJson)
    return FrameEmission(payload, true)
  }

  private fun rectJson(r: Rect, w: Int, h: Int): JSONObject =
    JSONObject()
      .put("left", r.left)
      .put("top", r.top)
      .put("size", r.width())
      .put("frameWidth", w)
      .put("frameHeight", h)

  private fun screenCellToSquare(row: Int, col: Int, orientation: String): String {
    val fileIdx = if (orientation == "black") 7 - col else col
    val rankIdx = if (orientation == "black") row else 7 - row // 0 = rank 1 .. 7 = rank 8
    val fileChar = ('a'.code + fileIdx).toChar()
    val rankChar = ('1'.code + rankIdx).toChar()
    return "$fileChar$rankChar"
  }

  private fun loadManualBoardBox(frameW: Int, frameH: Int): Rect? {
    val prefs = context.getSharedPreferences(OverlayBridge.PREFS_CALIBRATION, Context.MODE_PRIVATE)
    if (!prefs.getBoolean("calibrated", false)) return null
    val left = prefs.getFloat("left", -1f)
    val top = prefs.getFloat("top", -1f)
    val right = prefs.getFloat("right", -1f)
    val bottom = prefs.getFloat("bottom", -1f)
    val screenW = prefs.getFloat("screenW", 0f)
    val screenH = prefs.getFloat("screenH", 0f)
    if (left < 0f || right <= left + 40f || bottom <= top + 40f) return null

    val dm = context.resources.displayMetrics
    val refW = if (screenW > 100f) screenW else dm.widthPixels.toFloat()
    val refH = if (screenH > 100f) screenH else dm.heightPixels.toFloat()
    if (refW <= 0f || refH <= 0f) return null

    val sx = frameW / refW
    val sy = frameH / refH
    val l = (left * sx).roundToInt().coerceIn(0, frameW - 64)
    val t = (top * sy).roundToInt().coerceIn(0, frameH - 64)
    val w = ((right - left) * sx).roundToInt()
    val h = ((bottom - top) * sy).roundToInt()
    val side = min(min(w, h), min(frameW - l, frameH - t))
    if (side < 80) return null
    return Rect(l, t, l + side, t + side)
  }

  /**
   * Auto-locate the largest square 8x8 chessboard region using periodic 8-grid edge projections
   * combined with checkerboard alternating parity verification.
   */
  private fun detectBoardRect(luma: ByteArray, w: Int, h: Int): Rect? {
    val minSide = (min(w, h) * 0.50f).roundToInt().coerceAtLeast(120)
    val maxSide = min(w, h)

    // Horizontal & vertical edge energy projections
    val rowEdge = FloatArray(h)
    val colEdge = FloatArray(w)
    for (y in 1 until h - 1) {
      val rowOff = y * w
      val upOff = (y - 1) * w
      var rSum = 0f
      for (x in 1 until w - 1) {
        val cur = luma[rowOff + x].toInt() and 0xFF
        val gx = abs(cur - (luma[rowOff + x - 1].toInt() and 0xFF))
        val gy = abs(cur - (luma[upOff + x].toInt() and 0xFF))
        colEdge[x] += gx.toFloat()
        rSum += gy.toFloat()
      }
      rowEdge[y] = rSum / w
    }
    for (x in 0 until w) {
      colEdge[x] /= h.toFloat()
    }

    var bestScore = -1f
    var bestRect: Rect? = null

    // On portrait phones, the Chess.com board almost always spans near full width (`w`),
    // while in split-screen/landscape it can be smaller. Search coarse-to-fine.
    val stepSize = max(4, (maxSide - minSide) / 16)
    var side = maxSide
    while (side >= minSide) {
      val cell = side / 8f
      val maxX = max(0, w - side)
      val maxY = max(0, h - side)
      val xStep = max(2, maxX / 8).coerceAtLeast(1)
      val yStep = max(6, maxY / 32).coerceAtLeast(4)

      var x = 0
      while (x <= maxX) {
        var gridX = 0f
        for (k in 1..7) {
          val gx = (x + k * cell).roundToInt().coerceIn(1, w - 2)
          gridX += max(colEdge[gx], max(colEdge[gx - 1], colEdge[gx + 1]))
        }
        var y = 0
        while (y <= maxY) {
          var gridY = 0f
          for (k in 1..7) {
            val gy = (y + k * cell).roundToInt().coerceIn(1, h - 2)
            gridY += max(rowEdge[gy], max(rowEdge[gy - 1], rowEdge[gy + 1]))
          }
          val edgeScore = gridX + gridY
          if (edgeScore > bestScore * 0.55f) {
            val parity = checkerboardParityScore(luma, w, h, x, y, side)
            val total = edgeScore * 0.55f + parity * 1.45f
            if (parity >= 10f && total > bestScore) {
              bestScore = total
              bestRect = Rect(x, y, x + side, y + side)
            }
          }
          y += yStep
        }
        x += if (maxX == 0) 1 else xStep
      }
      side -= stepSize
    }

    // Refine best candidate vertically/horizontally by +/- 8px
    val coarse = bestRect ?: return null
    var refined = coarse
    var refinedScore = bestScore
    val s = coarse.width()
    val cell = s / 8f
    for (dy in -8..8 step 2) {
      val ny = (coarse.top + dy).coerceIn(0, h - s)
      for (dx in -4..4 step 2) {
        val nx = (coarse.left + dx).coerceIn(0, w - s)
        var grid = 0f
        for (k in 1..7) {
          val gx = (nx + k * cell).roundToInt().coerceIn(1, w - 2)
          val gy = (ny + k * cell).roundToInt().coerceIn(1, h - 2)
          grid += colEdge[gx] + rowEdge[gy]
        }
        val parity = checkerboardParityScore(luma, w, h, nx, ny, s)
        val total = grid * 0.55f + parity * 1.45f
        if (parity >= 10f && total > refinedScore) {
          refinedScore = total
          refined = Rect(nx, ny, nx + s, ny + s)
        }
      }
    }
    return refined
  }

  /**
   * Measure checkerboard alternating brightness contrast on square corner margins (so pieces
   * sitting in square centers do not hide the light/dark board parity).
   */
  private fun checkerboardParityScore(
    luma: ByteArray,
    w: Int,
    h: Int,
    left: Int,
    top: Int,
    side: Int,
  ): Float {
    val cell = side / 8f
    var evenSum = 0f
    var oddSum = 0f
    var evenCount = 0
    var oddCount = 0
    for (r in 0 until 8) {
      for (c in 0 until 8) {
        // Sample two safe background corners inside each square (10% inset)
        val x1 = (left + (c + 0.10f) * cell).roundToInt().coerceIn(0, w - 1)
        val y1 = (top + (r + 0.10f) * cell).roundToInt().coerceIn(0, h - 1)
        val x2 = (left + (c + 0.88f) * cell).roundToInt().coerceIn(0, w - 1)
        val y2 = (top + (r + 0.10f) * cell).roundToInt().coerceIn(0, h - 1)
        val sample = ((luma[y1 * w + x1].toInt() and 0xFF) + (luma[y2 * w + x2].toInt() and 0xFF)) * 0.5f
        if ((r + c) % 2 == 0) {
          evenSum += sample
          evenCount += 1
        } else {
          oddSum += sample
          oddCount += 1
        }
      }
    }
    val evenMean = evenSum / max(1, evenCount)
    val oddMean = oddSum / max(1, oddCount)
    return abs(evenMean - oddMean)
  }

  private fun extractAllSquares(
    luma: ByteArray,
    w: Int,
    h: Int,
    board: Rect,
  ): Array<SquareFeatures> {
    val cellW = board.width() / 8f
    val cellH = board.height() / 8f
    return Array(64) { idx ->
      val r = idx / 8
      val c = idx % 8
      extractSquare(luma, w, h, board.left + c * cellW, board.top + r * cellH, cellW, cellH)
    }
  }

  private fun extractSquare(
    luma: ByteArray,
    w: Int,
    h: Int,
    sx: Float,
    sy: Float,
    cw: Float,
    ch: Float,
  ): SquareFeatures {
    // Background corner samples (avoiding coordinates in top-left/bottom-right by sampling 4 corners & taking median-like pair)
    val cPts = arrayOf(
      Pair(0.12f, 0.88f),
      Pair(0.88f, 0.12f),
      Pair(0.12f, 0.12f),
      Pair(0.88f, 0.88f),
    )
    val corners = FloatArray(4)
    for (i in 0 until 4) {
      val px = (sx + cPts[i].first * cw).roundToInt().coerceIn(0, w - 1)
      val py = (sy + cPts[i].second * ch).roundToInt().coerceIn(0, h - 1)
      corners[i] = (luma[py * w + px].toInt() and 0xFF).toFloat()
    }
    corners.sort()
    val cornerLuma = (corners[1] + corners[2]) * 0.5f

    // 8x8 downsampled inner patch (from 13%..87% of square)
    val patch = FloatArray(64)
    var sum = 0f
    var fgWeightedSum = 0f
    var fgWeightTotal = 0f
    var fgContrastSum = 0f
    var fgCount = 0

    for (py in 0 until 8) {
      val fy = 0.13f + (py + 0.5f) * (0.74f / 8f)
      val y = (sy + fy * ch).roundToInt().coerceIn(0, h - 1)
      for (px in 0 until 8) {
        val fx = 0.13f + (px + 0.5f) * (0.74f / 8f)
        val x = (sx + fx * cw).roundToInt().coerceIn(0, w - 1)
        val v = (luma[y * w + x].toInt() and 0xFF).toFloat()
        patch[py * 8 + px] = v
        sum += v

        // Center 6x6 region for foreground contrast vs square background
        if (px in 1..6 && py in 1..6) {
          val diff = abs(v - cornerLuma)
          if (diff > 18f) {
            fgWeightedSum += v * diff
            fgWeightTotal += diff
            fgContrastSum += diff
            fgCount += 1
          }
        }
      }
    }

    // Inner edge energy on 8x8 patch
    var edgeSum = 0f
    var edgeCount = 0
    for (py in 0 until 8) {
      for (px in 0 until 8) {
        val cur = patch[py * 8 + px]
        if (px + 1 < 8) {
          edgeSum += abs(cur - patch[py * 8 + px + 1])
          edgeCount += 1
        }
        if (py + 1 < 8) {
          edgeSum += abs(cur - patch[(py + 1) * 8 + px])
          edgeCount += 1
        }
      }
    }
    val edgeEnergy = edgeSum / max(1, edgeCount)

    // Zero-mean unit-variance normalized patch
    val mean = sum / 64f
    var varSum = 0f
    for (i in 0 until 64) {
      val d = patch[i] - mean
      varSum += d * d
    }
    val std = sqrt(varSum / 64f).coerceAtLeast(1e-3f)
    val normPatch = FloatArray(64) { i -> (patch[i] - mean) / std }

    val pieceLuma = if (fgWeightTotal > 1f) fgWeightedSum / fgWeightTotal else mean
    val fgContrast = if (fgCount > 0) fgContrastSum / 36f else 0f

    return SquareFeatures(
      patch = patch,
      normPatch = normPatch,
      edgeEnergy = edgeEnergy,
      cornerLuma = cornerLuma,
      pieceLuma = pieceLuma,
      fgContrast = fgContrast,
    )
  }

  private fun patchDelta(a: FloatArray, b: FloatArray): Float {
    var sumSq = 0f
    for (i in 0 until 64) {
      val d = (a[i] - b[i]) / 255f
      sumSq += d * d
    }
    return sqrt(sumSq / 64f)
  }

  private fun maxPatchDelta(a: Array<SquareFeatures>, b: Array<SquareFeatures>): Float {
    var m = 0f
    for (i in 0 until 64) {
      val d = patchDelta(a[i].patch, b[i].patch)
      if (d > m) m = d
    }
    return m
  }

  /**
   * Combine raw patch difference and structural edge/normalized-shape difference so both
   * quiet moves and captures onto differently-highlighted squares yield strong change scores.
   */
  private fun combinedSquareChange(a: SquareFeatures, b: SquareFeatures): Float {
    val raw = patchDelta(a.patch, b.patch)
    var dot = 0f
    for (i in 0 until 64) dot += a.normPatch[i] * b.normPatch[i]
    val corr = (dot / 64f).coerceIn(-1f, 1f)
    val shapeDiff = (1f - corr) * 0.5f
    val edgeDiff = (abs(a.edgeEnergy - b.edgeEnergy) / 64f).coerceAtMost(1f)
    return (raw * 0.55f + shapeDiff * 0.30f + edgeDiff * 0.35f).coerceIn(0f, 1f)
  }

  private fun calibrateTemplatesFromStartPos(
    features: Array<SquareFeatures>,
    orientation: String,
  ) {
    // Map starting square -> piece symbol
    val startMap = mapOf(
      "a1" to "R", "b1" to "N", "c1" to "B", "d1" to "Q", "e1" to "K", "f1" to "B", "g1" to "N", "h1" to "R",
      "a2" to "P", "b2" to "P", "c2" to "P", "d2" to "P", "e2" to "P", "f2" to "P", "g2" to "P", "h2" to "P",
      "a7" to "p", "b7" to "p", "c7" to "p", "d7" to "p", "e7" to "p", "f7" to "p", "g7" to "p", "h7" to "p",
      "a8" to "r", "b8" to "n", "c8" to "b", "d8" to "q", "e8" to "k", "f8" to "b", "g8" to "n", "h8" to "r",
    )
    val list = ArrayList<PieceTemplate>(32)
    for (r in 0 until 8) {
      for (c in 0 until 8) {
        val sq = screenCellToSquare(r, c, orientation)
        val piece = startMap[sq] ?: continue
        val f = features[r * 8 + c]
        list.add(PieceTemplate(piece, f.normPatch.copyOf(), f.edgeEnergy, f.pieceLuma))
      }
    }
    templates = list
  }

  private fun classifyWithTemplates(f: SquareFeatures): Pair<String?, Float> {
    var bestPiece: String? = null
    var bestScore = -1f
    for (tpl in templates) {
      var dot = 0f
      for (i in 0 until 64) dot += f.normPatch[i] * tpl.normPatch[i]
      val corr = (dot / 64f).coerceIn(-1f, 1f)
      val lumaSim = 1f - (abs(f.pieceLuma - tpl.pieceLuma) / 255f)
      val score = corr * 0.72f + lumaSim * 0.28f
      if (score > bestScore) {
        bestScore = score
        bestPiece = tpl.piece
      }
    }
    return Pair(bestPiece, bestScore.coerceIn(0f, 1f))
  }
}
