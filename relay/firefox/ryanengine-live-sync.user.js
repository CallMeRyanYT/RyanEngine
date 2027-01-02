// ==UserScript==
// @name         RyanEngine Live Sync (Phone Web)
// @namespace    https://ryanengine.local/
// @version      1.6.5
// @description  Syncs Chess.com boards (mobile & desktop) directly to RyanEngine Phone Web Sync via http://127.0.0.1:8765/sync (CSP-safe via GM_xmlhttpRequest).
// @author       RyanEngine
// @match        https://*.chess.com/play/computer*
// @match        https://*.chess.com/play/online*
// @match        https://*.chess.com/game/live*
// @match        https://*.chess.com/game/daily*
// @match        https://*.chess.com/puzzles*
// @match        https://*.chess.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const SYNC_URL = 'http://127.0.0.1:8765/sync';
  const PING_URL = 'http://127.0.0.1:8765/ping';
  const STARTING_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

  let lastSentKey = '';
  let isLive = false;
  let scanTimer = null;
  let maxWaitTimer = null;
  let retryTimer = null;
  let badgeEl = null;

  function ensureBadge() {
    if (badgeEl && document.body && document.body.contains(badgeEl)) return badgeEl;
    if (!document.body) return null;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'ryanengine-sync-badge';
    btn.textContent = 'RE: Offline';
    btn.title = 'Tap to resync RyanEngine Phone Web';
    Object.assign(btn.style, {
      position: 'fixed',
      left: '8px',
      bottom: '8px',
      zIndex: '2147483646',
      padding: '4px 9px',
      borderRadius: '999px',
      border: '1px solid rgba(255,255,255,0.22)',
      background: 'rgba(15, 23, 42, 0.88)',
      color: '#fda4af',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '11px',
      fontWeight: '700',
      letterSpacing: '0.02em',
      boxShadow: '0 2px 8px rgba(0,0,0,0.35)',
      cursor: 'pointer',
      touchAction: 'manipulation',
      lineHeight: '1.2',
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      lastSentKey = '';
      setBadgeState(isLive, 'RE: Syncing...');
      pingServer(() => syncNow(true));
    });
    document.body.appendChild(btn);
    badgeEl = btn;
    return btn;
  }

  function setBadgeState(live, customLabel) {
    isLive = live;
    const el = ensureBadge();
    if (!el) return;
    el.textContent = customLabel || (live ? 'RE: Live' : 'RE: Offline');
    el.style.color = live ? '#6ee7b7' : '#fda4af';
    el.style.borderColor = live ? 'rgba(16, 185, 129, 0.55)' : 'rgba(244, 63, 94, 0.45)';
  }

  function gmRequest(method, url, body, onDone) {
    if (typeof GM_xmlhttpRequest !== 'function') {
      if (onDone) onDone(false);
      return;
    }
    try {
      GM_xmlhttpRequest({
        method,
        url,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        data: body || undefined,
        timeout: 3000,
        onload: (res) => {
          const ok = res.status >= 200 && res.status < 300;
          if (onDone) onDone(ok);
        },
        onerror: () => {
          if (onDone) onDone(false);
        },
        ontimeout: () => {
          if (onDone) onDone(false);
        },
      });
    } catch {
      if (onDone) onDone(false);
    }
  }

  function pingServer(after) {
    gmRequest('GET', PING_URL, null, (ok) => {
      setBadgeState(ok);
      if (after) after(ok);
    });
  }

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

  function syncNow(force) {
    ensureBadge();
    const reading = readCurrentBoard();
    if (!reading) return;
    if (reading.transient) {
      if (retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          syncNow(force);
        }, 45);
      }
      return;
    }

    const key = `${reading.fen}|${reading.orientation}`;
    if (!force && key === lastSentKey) return;

    const payload = JSON.stringify({
      fen: reading.fen,
      orientation: reading.orientation,
      playerColor: reading.playerColor,
      color: reading.color,
      turn: reading.turn,
      source: 'phone-web',
      url: location.href,
      timestamp: Date.now(),
    });

    gmRequest('POST', SYNC_URL, payload, (ok) => {
      setBadgeState(ok);
      if (ok) {
        lastSentKey = key;
      } else {
        lastSentKey = '';
      }
    });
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
    }, 30);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (scanTimer !== null) {
          clearTimeout(scanTimer);
          scanTimer = null;
        }
        syncNow(false);
      }, 100);
    }
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'style'],
  });

  const onTouchEnd = () => {
    setTimeout(() => syncNow(false), 35);
    setTimeout(() => syncNow(false), 140);
  };
  document.addEventListener('pointerup', onTouchEnd, { capture: true, passive: true });
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });

  ensureBadge();
  pingServer(() => syncNow(true));

  setInterval(() => {
    if (!document.hidden) {
      if (!isLive) {
        pingServer((ok) => {
          if (ok) syncNow(true);
        });
      } else {
        syncNow(false);
      }
    }
  }, 2000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastSentKey = '';
      pingServer(() => syncNow(true));
    }
  });
})();
