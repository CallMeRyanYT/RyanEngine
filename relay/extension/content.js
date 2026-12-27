/**
 * RyanEngine Board Observer & Optional Mobile Browser Bridge (ISOLATED World)
 *
 * - Strictly ZERO injected DOM elements, buttons, styles, or visible overlays.
 * - PC Sync mode: 100% read-only passive MutationObserver (PC relay never emits move commands).
 * - Symmetric White & Black move detection with multi-signal active color (clock, move list,
 *   filtered last-move highlights), trailing debounce + max-wait, and capture-collision retry.
 * - Phone Sync mode (Android browsers only, when Mobile Auto-Move is explicitly armed):
 *   Waits the natural `timing.ts` pace delay, cancels immediately if the user touches the
 *   board first, and dispatches realistic jittered pointer events on the mobile web board.
 */
(() => {
  'use strict';

  const runtimeApi = typeof browser !== 'undefined' ? browser.runtime : chrome.runtime;
  const STARTING_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  const PIECE_LETTERS = {
    king: 'k',
    queen: 'q',
    rook: 'r',
    bishop: 'b',
    knight: 'n',
    pawn: 'p',
    k: 'k',
    q: 'q',
    r: 'r',
    b: 'b',
    n: 'n',
    p: 'p',
  };

  let lastSentKey = '';
  let debounceTimer = null;
  let maxWaitTimer = null;
  let collisionRetryTimer = null;
  let collisionRetries = 0;

  // Persistent MV3 Port to background service worker (keeps SW warm & eliminates 30s idle stalls)
  let bgPort = null;
  let portReconnectTimer = null;

  // Pending Mobile Browser Bridge move state (Phone Sync mode only)
  let pendingMoveTimer = null;
  let pendingSecondTapTimer = null;

  function connectBackgroundPort() {
    if (bgPort || !runtimeApi?.connect) return;
    try {
      const port = runtimeApi.connect({ name: 'ryanengine-board' });
      bgPort = port;
      port.onMessage.addListener((message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'cancel_move') {
          cancelPendingAutoMove();
        } else if (message.type === 'execute_move' && message.mode === 'phone-auto-move') {
          schedulePhoneAutoMove(message.uci, message.delayMs, message.fen);
        } else if (message.type === 'request_board') {
          // Relay just connected or reconnected — push freshest position immediately!
          scanAndRelay(true);
        }
      });
      port.onDisconnect.addListener(() => {
        if (bgPort === port) bgPort = null;
        lastSentKey = '';
        if (portReconnectTimer !== null) return;
        portReconnectTimer = setTimeout(() => {
          portReconnectTimer = null;
          connectBackgroundPort();
          scanAndRelay(true);
        }, 150);
      });
    } catch {
      bgPort = null;
    }
  }

  function cancelPendingAutoMove() {
    if (pendingMoveTimer !== null) {
      clearTimeout(pendingMoveTimer);
      pendingMoveTimer = null;
    }
    if (pendingSecondTapTimer !== null) {
      clearTimeout(pendingSecondTapTimer);
      pendingSecondTapTimer = null;
    }
  }

  // Cancel any queued mobile auto-move immediately if the user physically touches the page
  const onTrustedUserTouch = (ev) => {
    if (ev && ev.isTrusted) {
      cancelPendingAutoMove();
    }
  };
  document.addEventListener('pointerdown', onTrustedUserTouch, { capture: true, passive: true });
  document.addEventListener('touchstart', onTrustedUserTouch, { capture: true, passive: true });

  /**
   * Pick the largest visible board matching `selector` so hidden sidebar thumbnails
   * never shadow the active live chessboard.
   */
  function pickLargestVisible(selector) {
    const nodes = document.querySelectorAll(selector);
    let best = null;
    let bestArea = 0;
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 120) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  /**
   * Convert an 8x8 matrix (row 0 = rank 8 .. row 7 = rank 1, col 0 = file a .. col 7 = file h)
   * into standard FEN piece-placement string.
   */
  function matrixToPlacement(grid) {
    const ranks = [];
    for (let r = 0; r < 8; r++) {
      let empty = 0;
      let rowStr = '';
      for (let f = 0; f < 8; f++) {
        const ch = grid[r][f];
        if (!ch) {
          empty += 1;
        } else {
          if (empty > 0) {
            rowStr += String(empty);
            empty = 0;
          }
          rowStr += ch;
        }
      }
      if (empty > 0) rowStr += String(empty);
      ranks.push(rowStr);
    }
    return ranks.join('/');
  }

  /**
   * Infer active color (`w` or `b`) from last-move highlighted pieces on the board.
   * Handles both regular moves (1 occupied highlight square) and castling (2 same-color
   * occupied highlight squares: K + R).
   */
  function inferTurnFromOccupiedPieces(occupiedPieces) {
    if (!occupiedPieces || occupiedPieces.length === 0) return null;
    const allWhite = occupiedPieces.every((p) => p === p.toUpperCase());
    const allBlack = occupiedPieces.every((p) => p === p.toLowerCase());
    if (allWhite && (occupiedPieces.length === 1 || occupiedPieces.length === 2)) {
      return 'b'; // White just moved -> Black to move
    }
    if (allBlack && (occupiedPieces.length === 1 || occupiedPieces.length === 2)) {
      return 'w'; // Black just moved -> White to move
    }
    return null;
  }

  /**
   * Detect Chess.com active side-to-move from the active clock indicator (`.clock-player-turn`).
   */
  function readChessComClockTurn(orientation) {
    const bottomTurn = document.querySelector(
      '.clock-bottom.clock-player-turn, .player-bottom .clock-player-turn, .board-layout-bottom .clock-player-turn'
    );
    const topTurn = document.querySelector(
      '.clock-top.clock-player-turn, .player-top .clock-player-turn, .board-layout-top .clock-player-turn'
    );
    if (bottomTurn && !topTurn) {
      return orientation === 'black' ? 'b' : 'w';
    }
    if (topTurn && !bottomTurn) {
      return orientation === 'black' ? 'w' : 'b';
    }
    return null;
  }

  /**
   * Detect Chess.com active side-to-move from the move list (selected/latest played ply).
   */
  function readChessComMoveListTurn() {
    const listRoot = document.querySelector(
      'wc-simple-move-list, .move-list, vertical-move-list, .move-list-wrapper'
    );
    if (!listRoot) return null;

    // Prefer explicitly selected ply node (when reviewing/live), otherwise latest played node
    const selectedNode = listRoot.querySelector('.node.selected, .selected[data-ply], .selected[data-node]');
    const allNodes = listRoot.querySelectorAll('.node[data-node], [data-ply], .main-line-ply');
    const activeNode = selectedNode || (allNodes.length > 0 ? allNodes[allNodes.length - 1] : null);
    if (!activeNode) return null;

    const dataPly = activeNode.getAttribute('data-ply');
    if (dataPly && /^\d+$/.test(dataPly)) {
      const ply = Number(dataPly);
      if (ply > 0) return ply % 2 === 1 ? 'b' : 'w';
    }

    // Chess.com data-node format: "0-0" = White move 1 (ply 1 -> b), "0-1" = Black move 1 (ply 2 -> w)
    const dataNode = activeNode.getAttribute('data-node');
    if (dataNode && /^\d+-[01]$/.test(dataNode)) {
      return dataNode.endsWith('-0') ? 'b' : 'w';
    }

    if (activeNode.classList.contains('white')) return 'b';
    if (activeNode.classList.contains('black')) return 'w';
    return null;
  }

  /**
   * Filter out user right-click annotations (red/blue/green/orange custom highlights)
   * so only genuine last-move yellow highlights remain.
   */
  function isUserAnnotationHighlight(el) {
    const bg = (el.style && el.style.backgroundColor ? el.style.backgroundColor : '').toLowerCase();
    if (!bg) return false;
    // Chess.com right-click red highlight is rgb(235, 97, 80); blue/orange/green also have low R-G yellow signature
    if (bg.includes('235, 97, 80') || bg.includes('235,97,80')) return true;
    if (bg.includes('82, 176, 220') || bg.includes('82,176,220')) return true;
    if (bg.includes('172, 206, 89') || bg.includes('172,206,89')) return true;
    return false;
  }

  /**
   * Strategy 1: Explicit `data-fen` board container (/test-board/index.html etc.)
   */
  function readExplicitDataFen() {
    const el = document.querySelector('[data-fen]');
    if (!el) return null;
    const fen = el.getAttribute('data-fen')?.trim();
    if (!fen || !fen.includes('/')) return null;

    const rawOrient = (el.getAttribute('data-orientation') || '').toLowerCase();
    const orientation =
      rawOrient === 'black' || rawOrient === 'b'
        ? 'black'
        : rawOrient === 'white' || rawOrient === 'w'
        ? 'white'
        : undefined;

    return { fen, orientation, source: 'data-fen', element: el };
  }

  /**
   * Strategy 2: Passive read of standard `cg-board` (Chessground / Lichess) DOM layout.
   */
  function readChessgroundBoard() {
    const board = pickLargestVisible('cg-board');
    if (!board) return null;

    const wrap = board.closest('.cg-wrap') || board.parentElement;
    const isFlipped = Boolean(wrap && wrap.classList.contains('orientation-black'));
    const orientation = isFlipped ? 'black' : 'white';

    const rect = board.getBoundingClientRect();
    const sqW = rect.width / 8;
    const sqH = rect.height / 8;

    const grid = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let pieceCount = 0;

    const pieces = board.querySelectorAll('piece');
    if (board.querySelector('piece.dragging')) return { transientDrag: true };
    for (const p of pieces) {
      if (p.classList.contains('ghost') || p.classList.contains('dragging')) continue;
      const isWhite = p.classList.contains('white');
      const isBlack = p.classList.contains('black');
      if (!isWhite && !isBlack) continue;

      let letter = null;
      for (const cls of p.classList) {
        if (PIECE_LETTERS[cls]) {
          letter = PIECE_LETTERS[cls];
          break;
        }
      }
      if (!letter) continue;

      const pr = p.getBoundingClientRect();
      const cx = pr.left + pr.width / 2 - rect.left;
      const cy = pr.top + pr.height / 2 - rect.top;
      const col = Math.floor(cx / sqW);
      const row = Math.floor(cy / sqH);
      if (col < 0 || col > 7 || row < 0 || row > 7) continue;

      const fileIdx = isFlipped ? 7 - col : col;
      const rankFromTop = isFlipped ? 7 - row : row;
      grid[rankFromTop][fileIdx] = isWhite ? letter.toUpperCase() : letter;
      pieceCount += 1;
    }

    if (pieceCount < 2) return null;
    const placement = matrixToPlacement(grid);

    let turn = placement === STARTING_PLACEMENT ? 'w' : null;
    if (!turn) {
      // Lichess marks last-move squares via <square class="last-move">
      const lastSquares = board.querySelectorAll('square.last-move');
      if (lastSquares.length >= 2) {
        const occupied = [];
        for (const sqEl of lastSquares) {
          const sr = sqEl.getBoundingClientRect();
          const col = Math.floor((sr.left + sr.width / 2 - rect.left) / sqW);
          const row = Math.floor((sr.top + sr.height / 2 - rect.top) / sqH);
          if (col < 0 || col > 7 || row < 0 || row > 7) continue;
          const fileIdx = isFlipped ? 7 - col : col;
          const rankFromTop = isFlipped ? 7 - row : row;
          const piece = grid[rankFromTop][fileIdx];
          if (piece) occupied.push(piece);
        }
        turn = inferTurnFromOccupiedPieces(occupied);
      }
    }
    if (!turn) {
      const bottomRun = document.querySelector('.rclock-bottom.running');
      const topRun = document.querySelector('.rclock-top.running');
      if (bottomRun && !topRun) turn = orientation === 'black' ? 'b' : 'w';
      else if (topRun && !bottomRun) turn = orientation === 'black' ? 'w' : 'b';
    }

    return {
      fen: `${placement} ${turn || '?'} KQkq - 0 1`,
      orientation,
      source: 'cg-board',
      element: board,
    };
  }

  /**
   * Strategy 3: Passive read of standard square-class boards (`piece wp square-52` etc.).
   */
  function readSquareClassBoard() {
    const board =
      pickLargestVisible('wc-chess-board, chess-board') || pickLargestVisible('.board');
    if (!board) return null;

    const root = board.shadowRoot || board;
    const isFlipped = board.classList.contains('flipped');
    const orientation = isFlipped ? 'black' : 'white';
    const pieces = root.querySelectorAll('.piece');
    if (pieces.length < 2) return null;
    // The dragged piece can temporarily disappear from its original square.
    // Wait for the drop/cancel instead of publishing a board missing that piece.
    if (root.querySelector('.piece.dragging')) return { transientDrag: true };

    const grid = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let pieceCount = 0;

    for (const p of pieces) {
      if (p.classList.contains('ghost') || p.classList.contains('dragging')) continue;
      const classes = Array.from(p.classList);
      const pieceToken = classes.find((c) => /^[wb][pnbrqk]$/i.test(c));
      const sqToken = classes.find((c) => /^square-[1-8][1-8]$/.test(c));
      if (!pieceToken || !sqToken) continue;

      const fileIdx = Number(sqToken[7]) - 1;
      const rankNum = Number(sqToken[8]);
      const rankFromTop = 8 - rankNum;
      if (fileIdx < 0 || fileIdx > 7 || rankFromTop < 0 || rankFromTop > 7) continue;

      // Temporary overlap during capture animation -> return transient flag so caller retries in 65ms
      if (grid[rankFromTop][fileIdx]) {
        return { transientCollision: true };
      }
      const sideChar = pieceToken[0].toLowerCase();
      const letter = pieceToken[1].toLowerCase();
      grid[rankFromTop][fileIdx] = sideChar === 'w' ? letter.toUpperCase() : letter;
      pieceCount += 1;
    }

    if (pieceCount < 2) return null;
    const placement = matrixToPlacement(grid);

    // A selection can add highlighted squares without a move. Prefer the clock
    // and move list, falling back to highlights when neither is available.
    let turn = placement === STARTING_PLACEMENT ? 'w'
      : readChessComClockTurn(orientation) || readChessComMoveListTurn();
    if (!turn) {
      const marks = Array.from(root.querySelectorAll('.highlight')).filter(
        (m) => !isUserAnnotationHighlight(m)
      );
      const occupied = [];
      for (const mark of marks) {
        const sq = Array.from(mark.classList).find((c) => /^square-[1-8][1-8]$/.test(c));
        if (!sq) continue;
        const piece = grid[8 - Number(sq[8])][Number(sq[7]) - 1];
        if (piece) occupied.push(piece);
      }
      if (marks.length === 2 || marks.length === 3) {
        turn = inferTurnFromOccupiedPieces(occupied);
      }
    }

    return {
      fen: `${placement} ${turn || '?'} KQkq - 0 1`,
      orientation,
      source: 'square-class-board',
      element: board,
    };
  }

  function getActiveReading() {
    const sq = readSquareClassBoard();
    if (sq) return sq;
    return readChessgroundBoard() || readExplicitDataFen();
  }

  /**
   * Dispatch realistic human-jittered pointer events on a board square.
   * ONLY called in Phone Sync mode when explicitly commanded via `execute_move`.
   */
  function dispatchSquareTap(boardEl, orientation, sq) {
    const directEl = boardEl.querySelector(`[data-square="${sq}"]`);
    let clientX;
    let clientY;
    let targetEl;

    if (directEl) {
      const r = directEl.getBoundingClientRect();
      const jx = (Math.random() * 2 - 1) * r.width * 0.15;
      const jy = (Math.random() * 2 - 1) * r.height * 0.15;
      clientX = r.left + r.width / 2 + jx;
      clientY = r.top + r.height / 2 + jy;
      targetEl = directEl;
    } else {
      const rect = boardEl.getBoundingClientRect();
      if (rect.width < 64 || rect.height < 64) return false;
      const fileIdx = sq.charCodeAt(0) - 97; // 0..7
      const rankIdx = Number(sq[1]) - 1; // 0..7
      if (fileIdx < 0 || fileIdx > 7 || rankIdx < 0 || rankIdx > 7) return false;

      const isFlipped = orientation === 'black';
      const col = isFlipped ? 7 - fileIdx : fileIdx;
      const row = isFlipped ? rankIdx : 7 - rankIdx;
      const sqW = rect.width / 8;
      const sqH = rect.height / 8;
      const jx = (Math.random() * 2 - 1) * sqW * 0.15;
      const jy = (Math.random() * 2 - 1) * sqH * 0.15;
      clientX = rect.left + (col + 0.5) * sqW + jx;
      clientY = rect.top + (row + 0.5) * sqH + jy;
      targetEl = document.elementFromPoint(clientX, clientY) || boardEl;
    }

    const common = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true,
    };

    try {
      targetEl.dispatchEvent(new PointerEvent('pointerdown', common));
      targetEl.dispatchEvent(new MouseEvent('mousedown', common));
      targetEl.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0 }));
      targetEl.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
      targetEl.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
      return true;
    } catch {
      return false;
    }
  }

  function schedulePhoneAutoMove(uci, delayMs, expectedFen) {
    cancelPendingAutoMove();
    if (typeof uci !== 'string' || uci.length < 4) return;
    const fromSq = uci.slice(0, 2);
    const toSq = uci.slice(2, 4);
    const promo = uci.length === 5 ? uci[4] : null;
    const waitMs = Math.max(120, Math.min(12000, Number(delayMs) || 850));

    pendingMoveTimer = setTimeout(() => {
      pendingMoveTimer = null;
      const reading = getActiveReading();
      if (!reading || reading.transientCollision || reading.transientDrag || !reading.element) return;
      // Abort if the position on the board already moved/changed
      if (expectedFen) {
        const expectedPlacement = expectedFen.split(' ')[0];
        const currentPlacement = reading.fen.split(' ')[0];
        if (expectedPlacement && currentPlacement && expectedPlacement !== currentPlacement) {
          return;
        }
      }

      const okFirst = dispatchSquareTap(reading.element, reading.orientation || 'white', fromSq);
      if (!okFirst) return;

      const tapGapMs = 60 + Math.round(Math.random() * 65);
      pendingSecondTapTimer = setTimeout(() => {
        pendingSecondTapTimer = null;
        const latest = getActiveReading();
        if (!latest || latest.transientCollision || latest.transientDrag || !latest.element) return;
        dispatchSquareTap(latest.element, latest.orientation || 'white', toSq);

        if (promo) {
          setTimeout(() => {
            const promoBtn = document.querySelector(
              `.promotion-piece.w${promo}, .promotion-piece.b${promo}, square.promotion-choice piece.${
                promo === 'q' ? 'queen' : promo === 'r' ? 'rook' : promo === 'b' ? 'bishop' : 'knight'
              }`
            );
            if (promoBtn) {
              promoBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            }
          }, 90);
        }
      }, tapGapMs);
    }, waitMs);
  }

  if (runtimeApi?.onMessage) {
    runtimeApi.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'cancel_move') {
        cancelPendingAutoMove();
      } else if (message.type === 'execute_move' && message.mode === 'phone-auto-move') {
        schedulePhoneAutoMove(message.uci, message.delayMs, message.fen);
      }
    });
  }

  function scheduleCollisionRetry(isDrag) {
    if (collisionRetryTimer !== null) return;
    // Active drag can last several seconds while thinking — NEVER exhaust retry budget on drag!
    if (!isDrag && collisionRetries >= 24) return;
    if (!isDrag) collisionRetries += 1;
    collisionRetryTimer = setTimeout(() => {
      collisionRetryTimer = null;
      scanAndRelay();
    }, isDrag ? 45 : 25);
  }

  function postBoardPayload(payload) {
    if (!bgPort && runtimeApi?.connect) {
      connectBackgroundPort();
    }
    if (bgPort) {
      try {
        bgPort.postMessage(payload);
        return;
      } catch {
        bgPort = null;
        lastSentKey = '';
      }
    }
    try {
      const res = runtimeApi.sendMessage(payload);
      if (res && typeof res.catch === 'function') {
        res.catch(() => {
          lastSentKey = '';
        });
      }
    } catch {
      lastSentKey = '';
    }
  }

  function scanAndRelay(refresh = false) {
    const reading = getActiveReading();
    if (!reading) return;
    if (reading.transientDrag) {
      scheduleCollisionRetry(true);
      return;
    }
    if (reading.transientCollision) {
      // Two pieces briefly overlapped on a square during capture animation -> retry fast (25ms)!
      scheduleCollisionRetry(false);
      return;
    }
    collisionRetries = 0;
    if (collisionRetryTimer !== null) {
      clearTimeout(collisionRetryTimer);
      collisionRetryTimer = null;
    }

    const dedupeKey = `${reading.fen}|${reading.orientation || ''}`;
    if (!refresh && dedupeKey === lastSentKey) return;
    lastSentKey = dedupeKey;

    postBoardPayload({
      type: 'board_state',
      fen: reading.fen,
      orientation: reading.orientation,
      timestamp: Date.now(),
      source: reading.source,
      heartbeat: refresh,
    });
  }

  function isBoardRelatedMutation(records) {
    for (const rec of records) {
      const t = rec.target;
      if (!t || t.nodeType !== 1) continue;
      const el = /** @type {Element} */ (t);
      const tag = el.tagName;
      if (
        tag === 'WC-CHESS-BOARD' ||
        tag === 'CHESS-BOARD' ||
        tag === 'CG-BOARD' ||
        tag === 'PIECE' ||
        tag === 'SQUARE'
      ) {
        return true;
      }
      const cls = typeof el.className === 'string' ? el.className : '';
      if (
        cls.includes('piece') ||
        cls.includes('board') ||
        cls.includes('highlight') ||
        cls.includes('last-move') ||
        cls.includes('move-list') ||
        cls.includes('node') ||
        el.hasAttribute('data-fen')
      ) {
        return true;
      }
    }
    return false;
  }

  // Fast trailing debounce (10ms) + tight max-wait ceiling (30ms) for piece/board mutations
  // so moves reach RyanEngine in < 25ms and clock/UI mutations never starve board updates!
  function scheduleScan(records) {
    const fast = !records || isBoardRelatedMutation(records);
    if (fast) {
      collisionRetries = 0;
    }
    const debounceMs = fast ? 10 : 40;
    const maxWaitMs = fast ? 30 : 95;

    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (maxWaitTimer !== null) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      scanAndRelay();
    }, debounceMs);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        scanAndRelay();
      }, maxWaitMs);
    }
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-fen', 'data-orientation', 'class', 'style'],
  });

  // Trigger fast settled scans immediately after releasing a drag/click on the board
  const onInteractionSettled = () => {
    collisionRetries = 0;
    setTimeout(() => scanAndRelay(), 0);
    setTimeout(() => scanAndRelay(), 28);
    setTimeout(() => scanAndRelay(), 80);
    setTimeout(() => scanAndRelay(), 180);
  };
  document.addEventListener('pointerup', onInteractionSettled, { capture: true, passive: true });
  document.addEventListener('touchend', onInteractionSettled, { capture: true, passive: true });

  connectBackgroundPort();
  scanAndRelay();
  // Lightweight 2.5s liveness heartbeat keeps MV3 service worker + relay synced without ever stalling
  setInterval(() => {
    if (!document.hidden) scanAndRelay(true);
  }, 2500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      connectBackgroundPort();
      scanAndRelay(true);
    }
  });
})();
