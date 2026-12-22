/**
 * RyanEngine Board Observer & Optional Mobile Browser Bridge (ISOLATED World)
 *
 * - Strictly ZERO injected DOM elements, buttons, styles, or visible overlays.
 * - PC Sync mode: 100% read-only passive MutationObserver (PC relay never emits move commands).
 * - Phone Sync mode (Android browsers only, when Mobile Auto-Move is explicitly armed):
 *   Waits the natural `timing.ts` pace delay, cancels immediately if the user touches the
 *   board first, and dispatches realistic jittered pointer events on the mobile web board.
 */
(() => {
  'use strict';

  const runtimeApi = typeof browser !== 'undefined' ? browser.runtime : chrome.runtime;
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

  // Pending Mobile Browser Bridge move state (Phone Sync mode only)
  let pendingMoveTimer = null;
  let pendingSecondTapTimer = null;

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
    const board = document.querySelector('cg-board');
    if (!board) return null;

    const wrap = board.closest('.cg-wrap') || board.parentElement;
    const isFlipped = Boolean(wrap && wrap.classList.contains('orientation-black'));
    const orientation = isFlipped ? 'black' : 'white';

    const rect = board.getBoundingClientRect();
    if (rect.width < 64 || rect.height < 64) return null;
    const sqW = rect.width / 8;
    const sqH = rect.height / 8;

    const grid = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let pieceCount = 0;

    const pieces = board.querySelectorAll('piece');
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
    return {
      fen: `${matrixToPlacement(grid)} ? - - 0 1`,
      orientation,
      source: 'cg-board',
      element: board,
    };
  }

  /**
   * Strategy 3: Passive read of standard square-class boards (`piece wp square-52` etc.).
   */
  function readSquareClassBoard() {
    const board = document.querySelector('wc-chess-board, chess-board') || document.querySelector('.board');
    if (!board) return null;

    const isFlipped = board.classList.contains('flipped');
    const orientation = isFlipped ? 'black' : 'white';
    const pieces = board.querySelectorAll('.piece');
    if (pieces.length < 2) return null;

    const grid = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let pieceCount = 0;

    for (const p of pieces) {
      const classes = Array.from(p.classList);
      const pieceToken = classes.find((c) => /^[wb][pnbrqk]$/.test(c));
      const sqToken = classes.find((c) => /^square-[1-8][1-8]$/.test(c));
      if (!pieceToken || !sqToken || p.classList.contains('ghost')) continue;

      const fileIdx = Number(sqToken[7]) - 1;
      const rankNum = Number(sqToken[8]);
      const rankFromTop = 8 - rankNum;
      if (fileIdx < 0 || fileIdx > 7 || rankFromTop < 0 || rankFromTop > 7) continue;

      if (grid[rankFromTop][fileIdx]) return null;
      const letter = pieceToken[1];
      grid[rankFromTop][fileIdx] = pieceToken[0] === 'w' ? letter.toUpperCase() : letter;
      pieceCount += 1;
    }

    if (pieceCount < 2) return null;
    const marks = board.querySelectorAll('.highlight');
    const occupied = [];
    for (const mark of marks) {
      const sq = Array.from(mark.classList).find((c) => /^square-[1-8][1-8]$/.test(c));
      if (!sq) continue;
      const piece = grid[8 - Number(sq[8])][Number(sq[7]) - 1];
      if (piece) occupied.push(piece);
    }
    const turn =
      marks.length === 2 && occupied.length === 1
        ? occupied[0] === occupied[0].toUpperCase()
          ? 'b'
          : 'w'
        : '?';
    return {
      fen: `${matrixToPlacement(grid)} ${turn} - - 0 1`,
      orientation,
      source: 'square-class-board',
      element: board,
    };
  }

  function getActiveReading() {
    return readSquareClassBoard() || readChessgroundBoard() || readExplicitDataFen();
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
      if (!reading || !reading.element) return;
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
        if (!latest || !latest.element) return;
        dispatchSquareTap(latest.element, latest.orientation || 'white', toSq);

        // If promotion picker opened (Chess.com / Lichess), click chosen promotion piece cleanly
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

  function scanAndRelay(refresh = false) {
    const reading = getActiveReading();
    if (!reading) return;

    const dedupeKey = `${reading.fen}|${reading.orientation || ''}`;
    if (!refresh && dedupeKey === lastSentKey) return;
    lastSentKey = dedupeKey;

    try {
      runtimeApi
        .sendMessage({
          type: 'board_state',
          fen: reading.fen,
          orientation: reading.orientation,
          timestamp: Date.now(),
          source: reading.source,
        })
        ?.catch(() => {
          lastSentKey = '';
        });
    } catch {
      // Extension context may be reloading; ignore silently
    }
  }

  function scheduleScan() {
    if (debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      scanAndRelay();
    }, 45);
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-fen', 'data-orientation', 'class', 'style'],
  });

  scanAndRelay();
  setInterval(() => {
    if (!document.hidden) scanAndRelay(true);
  }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scanAndRelay(true);
  });
})();
