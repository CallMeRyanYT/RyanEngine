/**
 * RyanEngine Board Relay — Background Service Worker
 *
 * Compatible with Chrome, Edge, Kiwi, Mises, and Firefox (Desktop & Android).
 * - Keeps an active persistent Port from board tabs + 2.5s WebSocket ping/pong heartbeat
 *   so Chrome Manifest V3 never suspends the worker mid-game or leaves zombie sockets.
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
let reconnectDelayMs = 250;
let reconnectTimer = null;
let connectWatchdogTimer = null;
let heartbeatTimer = null;
let pongDeadlineTimer = null;
let pendingLatestPayload = null;
let lastSentSocketPayload = null;
let activeBoardTabId = null;

/** @type {Set<chrome.runtime.Port>} */
const boardPorts = new Set();
/** @type {chrome.runtime.Port | null} */
let activeBoardPort = null;

function clearTimers() {
  if (connectWatchdogTimer !== null) {
    clearTimeout(connectWatchdogTimer);
    connectWatchdogTimer = null;
  }
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pongDeadlineTimer !== null) {
    clearTimeout(pongDeadlineTimer);
    pongDeadlineTimer = null;
  }
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeStaleSocket() {
  clearTimers();
  const prev = socket;
  socket = null;
  lastSentSocketPayload = null;
  if (prev) {
    prev.onopen = null;
    prev.onmessage = null;
    prev.onclose = null;
    prev.onerror = null;
    try {
      prev.close();
    } catch {
      // ignore
    }
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const wait = reconnectDelayMs;
  reconnectDelayMs = Math.min(2000, Math.round(reconnectDelayMs * 1.6));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureSocket();
  }, wait);
}

function sendToActiveBoardTab(payload) {
  if (activeBoardPort) {
    try {
      activeBoardPort.postMessage(payload);
      return;
    } catch {
      boardPorts.delete(activeBoardPort);
      activeBoardPort = null;
    }
  }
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

function requestFreshBoardFromPorts() {
  for (const port of boardPorts) {
    try {
      port.postMessage({ type: 'request_board' });
    } catch {
      boardPorts.delete(port);
    }
  }
}

function startHeartbeat(ws) {
  clearTimers();
  heartbeatTimer = setInterval(() => {
    if (socket !== ws || ws.readyState !== WebSocket.OPEN) {
      clearTimers();
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      if (pongDeadlineTimer !== null) return;
      pongDeadlineTimer = setTimeout(() => {
        if (socket === ws) {
          // Half-open zombie socket detected — drop & reconnect immediately
          closeStaleSocket();
          reconnectDelayMs = 250;
          ensureSocket();
        }
      }, 4000);
    } catch {
      closeStaleSocket();
      reconnectDelayMs = 250;
      ensureSocket();
    }
  }, 2500);
}

function handleRelayMessage(rawText) {
  if (pongDeadlineTimer !== null) {
    clearTimeout(pongDeadlineTimer);
    pongDeadlineTimer = null;
  }
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'pong') return;
  if (msg.type === 'request_board') {
    lastSentSocketPayload = null;
    requestFreshBoardFromPorts();
    return;
  }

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
  clearReconnectTimer();
  closeStaleSocket();

  try {
    const ws = new WebSocket(RELAY_URL);
    socket = ws;

    connectWatchdogTimer = setTimeout(() => {
      if (socket === ws && ws.readyState === WebSocket.CONNECTING) {
        closeStaleSocket();
        scheduleReconnect();
      }
    }, 2500);

    ws.onopen = () => {
      if (socket !== ws) return;
      reconnectDelayMs = 250;
      lastSentSocketPayload = null;
      startHeartbeat(ws);
      try {
        ws.send(JSON.stringify({ type: 'hello', role: 'observer', client: 'ryanengine-extension' }));
        if (pendingLatestPayload) {
          ws.send(pendingLatestPayload);
          lastSentSocketPayload = pendingLatestPayload;
        }
      } catch {
        closeStaleSocket();
        scheduleReconnect();
        return;
      }
      requestFreshBoardFromPorts();
    };

    ws.onmessage = (event) => {
      if (socket !== ws) return;
      if (typeof event.data === 'string') {
        handleRelayMessage(event.data);
      }
    };

    ws.onclose = () => {
      if (socket === ws) {
        closeStaleSocket();
        scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // Followed by onclose
    };
  } catch {
    closeStaleSocket();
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

  const isHeartbeat = Boolean(msg.heartbeat);
  pendingLatestPayload = payload;

  if (socket && socket.readyState === WebSocket.OPEN) {
    // Heartbeats only resend if the board actually changed since our last successful write
    if (isHeartbeat && payload === lastSentSocketPayload) {
      return;
    }
    try {
      socket.send(payload);
      lastSentSocketPayload = payload;
      return;
    } catch {
      closeStaleSocket();
    }
  }

  // Real move arrived while disconnected -> wake up immediately without waiting for backoff timer!
  if (!isHeartbeat) {
    reconnectDelayMs = 250;
    clearReconnectTimer();
  }
  ensureSocket();
}

// Persistent MV3 Port handler from content.js
if (runtimeApi?.onConnect) {
  runtimeApi.onConnect.addListener((port) => {
    if (port.name !== 'ryanengine-board') return;
    boardPorts.add(port);
    activeBoardPort = port;
    if (port.sender?.tab && typeof port.sender.tab.id === 'number') {
      activeBoardTabId = port.sender.tab.id;
    }
    ensureSocket();

    port.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      activeBoardPort = port;
      if (port.sender?.tab && typeof port.sender.tab.id === 'number') {
        activeBoardTabId = port.sender.tab.id;
      }
      if (message.type === 'board_state' && typeof message.fen === 'string') {
        forwardBoardState(message);
      }
    });

    port.onDisconnect.addListener(() => {
      boardPorts.delete(port);
      if (activeBoardPort === port) {
        activeBoardPort = boardPorts.values().next().value ?? null;
      }
    });
  });
}

// Legacy one-shot message fallback
runtimeApi.onMessage.addListener((message, sender) => {
  if (sender && sender.tab && typeof sender.tab.id === 'number') {
    activeBoardTabId = sender.tab.id;
  }
  if (message && message.type === 'board_state' && typeof message.fen === 'string') {
    forwardBoardState(message);
  }
});
