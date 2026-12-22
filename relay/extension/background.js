/**
 * RyanEngine Board Relay — Background Service Worker
 *
 * Compatible with Chrome, Edge, Kiwi, Mises, and Firefox (Desktop & Android).
 * - PC Sync mode: strictly read-only (PC relay never sends move commands).
 * - Phone Sync mode (127.0.0.1:8765 on Android): optionally forwards explicit
 *   `play_move` / `cancel_move` commands from RyanEngine to the active mobile
 *   chess tab ONLY when the user explicitly armed Mobile Auto-Move.
 */

const RELAY_URL = 'ws://127.0.0.1:8765';
const api = typeof browser !== 'undefined' ? browser : chrome;
const runtimeApi = api.runtime;
const tabsApi = api.tabs;

/** @type {WebSocket | null} */
let socket = null;
let reconnectDelayMs = 1000;
let reconnectTimer = null;
let pendingLatestPayload = null;
let activeBoardTabId = null;

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const wait = reconnectDelayMs;
  reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.5));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureSocket();
  }, wait);
}

function sendToActiveBoardTab(payload) {
  if (activeBoardTabId === null || !tabsApi?.sendMessage) return;
  try {
    const res = tabsApi.sendMessage(activeBoardTabId, payload);
    if (res && typeof res.catch === 'function') {
      res.catch(() => undefined);
    }
  } catch {
    // Tab may have closed or navigated
  }
}

function handleRelayMessage(rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  // Only honored when originating from Phone Sync localhost relay (`mode: 'phone-auto-move'`)
  if (msg.type === 'play_move' && msg.mode === 'phone-auto-move' && typeof msg.uci === 'string') {
    sendToActiveBoardTab({
      type: 'execute_move',
      uci: msg.uci,
      delayMs: typeof msg.delayMs === 'number' ? msg.delayMs : 900,
      fen: typeof msg.fen === 'string' ? msg.fen : null,
      mode: 'phone-auto-move',
    });
  } else if (msg.type === 'cancel_move') {
    sendToActiveBoardTab({ type: 'cancel_move' });
  }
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
      }
    };

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        handleRelayMessage(event.data);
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

  pendingLatestPayload = payload;
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(payload);
      return;
    } catch {
      // Fall through to queue + reconnect
    }
  }

  ensureSocket();
}

runtimeApi.onMessage.addListener((message, sender) => {
  if (sender && sender.tab && typeof sender.tab.id === 'number') {
    activeBoardTabId = sender.tab.id;
  }
  if (message && message.type === 'board_state' && typeof message.fen === 'string') {
    forwardBoardState(message);
  }
});
