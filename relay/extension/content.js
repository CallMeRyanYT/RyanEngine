/**
 * RyanEngine Read-Only Board Observer (ISOLATED World Content Script)
 *
 * STRICT ZERO-AUTOMATION GUARANTEE:
 * - Never injects DOM elements, styles, arrows, buttons, or overlays.
 * - Never simulates clicks, pointer events, or keyboard input.
 * - Purely observes chessboard DOM attributes/elements via passive MutationObserver
 *   and posts { type: 'board_state', fen, orientation } to the local relay.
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
   * Strategy 1: Explicit `data-fen` board container (used by /test-board/index.html
   * and any standard HTML board exposing data-fen + data-orientation).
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

    return { fen, orientation, source: 'data-fen' };
  }

  /**
   * Strategy 2: Passive read of standard `cg-board` (Chessground) DOM transform layout.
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

      const fileIdx = Number(sqToken[7]) - 1; // 1..8 -> 0..7
      const rankNum = Number(sqToken[8]); // 1..8
      const rankFromTop = 8 - rankNum;
      if (fileIdx < 0 || fileIdx > 7 || rankFromTop < 0 || rankFromTop > 7) continue;

      if (grid[rankFromTop][fileIdx]) return null;
      const letter = pieceToken[1];
      grid[rankFromTop][fileIdx] = pieceToken[0] === 'w' ? letter.toUpperCase() : letter;
      pieceCount += 1;
    }

    if (pieceCount < 2) return null;
    // When joining midgame, the occupied last-move highlight identifies
    // who just played. With ambiguous highlights leave turn inference to the app.
    const marks = board.querySelectorAll('.highlight');
    const occupied = [];
    for (const mark of marks) {
      const sq = Array.from(mark.classList).find(c => /^square-[1-8][1-8]$/.test(c));
      if (!sq) continue;
      const piece = grid[8 - Number(sq[8])][Number(sq[7]) - 1];
      if (piece) occupied.push(piece);
    }
    const turn = marks.length === 2 && occupied.length === 1
      ? occupied[0] === occupied[0].toUpperCase() ? 'b' : 'w' : '?';
    return {
      fen: `${matrixToPlacement(grid)} ${turn} - - 0 1`,
      orientation,
      source: 'square-class-board',
    };
  }

  function scanAndRelay(refresh = false) {
    const reading = readSquareClassBoard() || readChessgroundBoard() || readExplicitDataFen();
    if (!reading) return;

    const dedupeKey = `${reading.fen}|${reading.orientation || ''}`;
    if (!refresh && dedupeKey === lastSentKey) return;
    lastSentKey = dedupeKey;

    try {
      runtimeApi.sendMessage({
        type: 'board_state',
        fen: reading.fen,
        orientation: reading.orientation,
        timestamp: Date.now(),
        source: reading.source,
      })?.catch(() => { lastSentKey = ''; });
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

  // Initial passive read once loaded
  scanAndRelay();
  // Wake a suspended extension worker and replay the current position on reconnect.
  setInterval(() => { if (!document.hidden) scanAndRelay(true); }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scanAndRelay(true);
  });
})();
