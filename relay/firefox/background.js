/**
 * RyanEngine Firefox Live Sync — Background Script (Manifest V2)
 *
 * Sends board positions to RyanEngine's dual HTTP + WebSocket local server on
 * http://127.0.0.1:8765/sync using fetch() from the privileged background context
 * (completely bypassing Chess.com page CSP restrictions).
 */
(() => {
  'use strict';

  const SYNC_URL = 'http://127.0.0.1:8765/sync';
  const PING_URL = 'http://127.0.0.1:8765/ping';
  const WS_URL = 'ws://127.0.0.1:8765/ws';
  const api = typeof browser !== 'undefined' ? browser : chrome;

  let ws = null;
  let wsReconnectTimer = null;
  let latestPayload = null;
  let activeTabId = null;

  async function postBoard(payload) {
    latestPayload = payload;
    try {
      const res = await fetch(SYNC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function checkPing() {
    try {
      const res = await fetch(PING_URL, { method: 'GET', cache: 'no-store' });
      return res.ok;
    } catch {
      return false;
    }
  }

  function requestFreshBoard() {
    if (activeTabId === null || !api.tabs || !api.tabs.sendMessage) return;
    try {
      const res = api.tabs.sendMessage(activeTabId, { type: 'request_board' });
      if (res && typeof res.catch === 'function') res.catch(() => undefined);
    } catch {
      // ignore
    }
  }

  function scheduleWsReconnect() {
    if (wsReconnectTimer !== null) return;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      ensureWs();
    }, 2500);
  }

  // Optional background WebSocket channel for instant resync / recovery commands
  function ensureWs() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const sock = new WebSocket(WS_URL);
      ws = sock;
      sock.onopen = () => {
        if (ws !== sock) return;
        try {
          sock.send(JSON.stringify({ type: 'hello', role: 'observer', client: 'ryanengine-firefox-xpi' }));
          if (latestPayload) {
            void postBoard(latestPayload);
          }
        } catch {
          // ignore
        }
      };
      sock.onmessage = (ev) => {
        if (ws !== sock || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.type === 'request_board') {
            requestFreshBoard();
          } else if (msg && msg.type === 'ping') {
            sock.send(JSON.stringify({ type: 'pong', t: msg.t }));
          }
        } catch {
          // ignore
        }
      };
      sock.onclose = () => {
        if (ws === sock) {
          ws = null;
          scheduleWsReconnect();
        }
      };
      sock.onerror = () => {
        // handled on close
      };
    } catch {
      ws = null;
      scheduleWsReconnect();
    }
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (sender && sender.tab && typeof sender.tab.id === 'number') {
      activeTabId = sender.tab.id;
    }
    if (msg.type === 'sync_board') {
      ensureWs();
      postBoard({
        fen: msg.fen,
        orientation: msg.orientation,
        playerColor: msg.playerColor,
        color: msg.color,
        turn: msg.turn,
        source: 'phone-web',
        url: msg.url || (sender && sender.tab ? sender.tab.url : ''),
        timestamp: msg.timestamp || Date.now(),
      }).then((ok) => sendResponse({ ok }));
      return true;
    }
    if (msg.type === 'ping_server') {
      checkPing().then((ok) => sendResponse({ ok }));
      return true;
    }
    return false;
  });

  ensureWs();
})();
