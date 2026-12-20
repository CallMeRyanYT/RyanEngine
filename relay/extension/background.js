/**
 * RyanEngine Read-Only Relay — Background Service Worker
 *
 * Strictly read-only bridge: forwards FEN + board orientation messages
 * from isolated content scripts to the local LAN relay at ws://localhost:8765.
 * Contains ZERO popup UI, ZERO DOM manipulation, and ZERO input automation.
 */

const RELAY_URL = 'ws://localhost:8765';

/** @type {WebSocket | null} */
let socket = null;
let reconnectDelayMs = 1000;
let reconnectTimer = null;
let pendingLatestPayload = null;

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const wait = reconnectDelayMs;
  reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.5));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureSocket();
  }, wait);
}

function ensureSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const ws = new WebSocket(RELAY_URL);
    socket = ws;

    ws.onopen = () => {
      reconnectDelayMs = 1000;
      ws.send(JSON.stringify({ type: 'hello', role: 'observer', client: 'ryanengine-extension' }));
      if (pendingLatestPayload) {
        ws.send(pendingLatestPayload);
        pendingLatestPayload = null;
      }
    };

    ws.onclose = () => {
      if (socket === ws) socket = null;
      scheduleReconnect();
    };

    ws.onerror = () => {
      // Followed by onclose
    };
  } catch {
    socket = null;
    scheduleReconnect();
  }
}

function forwardBoardState(msg) {
  const payload = JSON.stringify({
    type: 'board_state',
    fen: msg.fen,
    orientation: msg.orientation,
    timestamp: msg.timestamp || Date.now(),
    source: msg.source || 'extension',
  });

  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(payload);
      return;
    } catch {
      // Fall through to queue + reconnect
    }
  }

  pendingLatestPayload = payload;
  ensureSocket();
}

const runtimeApi = typeof browser !== 'undefined' ? browser.runtime : chrome.runtime;

runtimeApi.onMessage.addListener((message) => {
  if (message && message.type === 'board_state' && typeof message.fen === 'string') {
    forwardBoardState(message);
  }
});

ensureSocket();
