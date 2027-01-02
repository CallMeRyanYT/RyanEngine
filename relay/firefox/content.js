/**
 * RyanEngine Firefox Live Sync — Content Script (Mobile & Desktop Chess.com)
 *
 * Reads live board state from Chess.com (/play/computer, /play/online, /game/live,
 * /puzzles) using `board.game.getFEN()` (via `wrappedJSObject` on Firefox) with
 * automatic visible-DOM square-class fallback for mobile layouts.
 */
(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const STARTING_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

  let lastSentKey = '';
  let scanTimer = null;
  let maxWaitTimer = null;
  let collisionRetryTimer = null;

  function pickLargestVisible(selector) {
    const nodes = document.querySelectorAll(selector);
    let best = null;
    let bestArea = 0;
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width < 110 || r.height < 110) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function findBoardElement() {
    return (
      pickLargestVisible('wc-chess-board, chess-board') ||
      pickLargestVisible('.board') ||
      document.querySelector('wc-chess-board, chess-board')
    );
  }

  function normalizeColor(val) {
    if (val === 1 || val === 'w' || val === 'white' || val === 'W') return 'white';
    if (val === 2 || val === 'b' || val === 'black' || val === 'B') return 'black';
    return null;
  }

  function readGameApiBoard(boardEl) {
    if (!boardEl) return null;
    const rawBoard = boardEl.wrappedJSObject || boardEl;
    const game = rawBoard && rawBoard.game;
    if (!game || typeof game.getFEN !== 'function') return null;

    let fen = null;
    try {
      fen = game.getFEN();
    } catch {
      return null;
    }
    if (typeof fen !== 'string' || !fen.includes('/')) return null;

    let orientation = null;
    try {
      if (typeof game.getPlayingAs === 'function') {
        orientation = normalizeColor(game.getPlayingAs());
      }
    } catch {
      // ignore
    }
    if (!orientation) {
      try {
        if (typeof game.getOptions === 'function') {
          const opts = game.getOptions();
          if (opts && typeof opts.flipped === 'boolean') {
            orientation = opts.flipped ? 'black' : 'white';
          }
        }
      } catch {
        // ignore
      }
    }
    if (!orientation) {
      orientation = boardEl.classList.contains('flipped') ? 'black' : 'white';
    }

    const parts = fen.trim().split(/\s+/);
    const turn = parts[1] === 'b' ? 'b' : 'w';
    return {
      fen: fen.trim(),
      orientation,
      playerColor: orientation,
      color: orientation,
      turn,
    };
  }

  function matrixToPlacement(grid) {
    const ranks = [];
    for (let r = 0; r < 8; r += 1) {
      let empty = 0;
      let rowStr = '';
      for (let f = 0; f < 8; f += 1) {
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

  function inferTurnFromDom(root, grid, orientation) {
    const bottomTurn = document.querySelector(
      '.clock-bottom.clock-player-turn, .player-bottom .clock-player-turn, .board-layout-bottom .clock-player-turn'
    );
    const topTurn = document.querySelector(
      '.clock-top.clock-player-turn, .player-top .clock-player-turn, .board-layout-top .clock-player-turn'
    );
    if (bottomTurn && !topTurn) return orientation === 'black' ? 'b' : 'w';
    if (topTurn && !bottomTurn) return orientation === 'black' ? 'w' : 'b';

    const listRoot = document.querySelector(
      'wc-simple-move-list, .move-list, vertical-move-list, .move-list-wrapper'
    );
    if (listRoot) {
      const selected = listRoot.querySelector('.node.selected, .selected[data-ply], .selected[data-node]');
      const all = listRoot.querySelectorAll('.node[data-node], [data-ply], .main-line-ply');
      const node = selected || (all.length > 0 ? all[all.length - 1] : null);
      if (node) {
        const plyAttr = node.getAttribute('data-ply');
        if (plyAttr && /^\d+$/.test(plyAttr)) {
          return Number(plyAttr) % 2 === 1 ? 'b' : 'w';
        }
        const dn = node.getAttribute('data-node');
        if (dn && /^\d+-[01]$/.test(dn)) {
          return dn.endsWith('-0') ? 'b' : 'w';
        }
      }
    }

    const highlights = root.querySelectorAll('.highlight');
    const occupied = [];
    for (const hl of highlights) {
      const m = hl.className.match(/square-(\d)(\d)/);
      if (!m) continue;
      const fileIdx = Number(m[1]) - 1;
      const rankFromTop = 8 - Number(m[2]);
      if (fileIdx >= 0 && fileIdx <= 7 && rankFromTop >= 0 && rankFromTop <= 7) {
        const p = grid[rankFromTop][fileIdx];
        if (p) occupied.push(p);
      }
    }
    if (occupied.length === 1 || occupied.length === 2) {
      if (occupied.every((p) => p === p.toUpperCase())) return 'b';
      if (occupied.every((p) => p === p.toLowerCase())) return 'w';
    }
    return '?';
  }

  function readDomFallbackBoard(boardEl) {
    if (!boardEl) return null;
    const root = boardEl.shadowRoot || boardEl;
    if (root.querySelector('.piece.dragging')) return { transient: true };
    const pieces = root.querySelectorAll('.piece');
    if (pieces.length < 2) return null;

    const orientation = boardEl.classList.contains('flipped') ? 'black' : 'white';
    const grid = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let count = 0;

    for (const el of pieces) {
      const cls = typeof el.className === 'string' ? el.className : '';
      const pm = cls.match(/\b([wb])([pnbrqk])\b/i);
      const sm = cls.match(/\bsquare-(\d)(\d)\b/);
      if (!pm || !sm) continue;
      const fileIdx = Number(sm[1]) - 1;
      const rankFromTop = 8 - Number(sm[2]);
      if (fileIdx < 0 || fileIdx > 7 || rankFromTop < 0 || rankFromTop > 7) continue;
      if (grid[rankFromTop][fileIdx]) return { transient: true };
      const ch = pm[1].toLowerCase() === 'w' ? pm[2].toUpperCase() : pm[2].toLowerCase();
      grid[rankFromTop][fileIdx] = ch;
      count += 1;
    }

    if (count < 2) return null;
    const placement = matrixToPlacement(grid);
    const turn = placement === STARTING_PLACEMENT ? 'w' : inferTurnFromDom(root, grid, orientation);
    return {
      fen: `${placement} ${turn} KQkq - 0 1`,
      orientation,
      playerColor: orientation,
      color: orientation,
      turn: turn === 'b' ? 'b' : 'w',
    };
  }

  function readCurrentBoard() {
    const boardEl = findBoardElement();
    if (!boardEl) return null;
    return readGameApiBoard(boardEl) || readDomFallbackBoard(boardEl);
  }

  function syncNow(force = false) {
    const reading = readCurrentBoard();
    if (!reading) return;
    if (reading.transient) {
      if (collisionRetryTimer === null) {
        collisionRetryTimer = setTimeout(() => {
          collisionRetryTimer = null;
          syncNow(force);
        }, 45);
      }
      return;
    }
    const key = `${reading.fen}|${reading.orientation}`;
    if (!force && key === lastSentKey) return;
    lastSentKey = key;

    try {
      const res = api.runtime.sendMessage({
        type: 'sync_board',
        fen: reading.fen,
        orientation: reading.orientation,
        playerColor: reading.playerColor,
        color: reading.color,
        turn: reading.turn,
        url: location.href,
        timestamp: Date.now(),
      });
      if (res && typeof res.catch === 'function') res.catch(() => undefined);
    } catch {
      // ignore
    }
  }

  function scheduleScan() {
    if (scanTimer !== null) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (maxWaitTimer !== null) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      syncNow(false);
    }, 25);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (scanTimer !== null) {
          clearTimeout(scanTimer);
          scanTimer = null;
        }
        syncNow(false);
      }, 90);
    }
  }

  if (api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'request_board') {
        lastSentKey = '';
        syncNow(true);
      }
    });
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'style'],
  });

  const onTouchOrPointerUp = () => {
    setTimeout(() => syncNow(false), 30);
    setTimeout(() => syncNow(false), 120);
  };
  document.addEventListener('pointerup', onTouchOrPointerUp, { capture: true, passive: true });
  document.addEventListener('touchend', onTouchOrPointerUp, { capture: true, passive: true });

  syncNow(true);
  setInterval(() => {
    if (!document.hidden) syncNow(false);
  }, 1500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastSentKey = '';
      syncNow(true);
    }
  });
})();
