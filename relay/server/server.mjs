import os from 'node:os';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-terminal';

const PORT = Number.parseInt(process.env.PORT ?? '8765', 10) || 8765;
const HOST = process.env.HOST ?? '0.0.0.0';

function detectLanIpv4() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Prefer common private Wi-Fi/Ethernet subnets over virtual adapters
      const lower = name.toLowerCase();
      const isVirtual =
        lower.includes('vethernet') ||
        lower.includes('docker') ||
        lower.includes('wsl') ||
        lower.includes('virtual') ||
        lower.includes('tailscale');
      const isPrivate =
        addr.address.startsWith('192.168.') ||
        addr.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address);
      candidates.push({
        address: addr.address,
        name,
        score: (isPrivate ? 10 : 0) + (isVirtual ? -5 : 5),
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address ?? '127.0.0.1';
}

const wss = new WebSocketServer({ host: HOST, port: PORT });

/** @type {Set<import('ws').WebSocket>} */
const companions = new Set();
/** @type {string | null} */
let latestBoardPayload = null;
/** @type {string} */
let latestDedupeKey = '';

wss.on('connection', (ws, req) => {
  req.socket.setNoDelay(true);
  const remote = req.socket.remoteAddress ?? 'unknown';
  let role = 'companion';
  let isAlive = true;
  ws.on('pong', () => {
    isAlive = true;
  });
  ws._isAliveCheck = () => {
    if (!isAlive) {
      companions.delete(ws);
      ws.terminate();
      return;
    }
    isAlive = false;
    try {
      ws.ping();
    } catch {
      companions.delete(ws);
      ws.terminate();
    }
  };
  companions.add(ws);

  // Immediately push the latest known board FEN to newly connected / waking phone clients
  if (latestBoardPayload) {
    try {
      ws.send(latestBoardPayload);
    } catch {
      // ignore
    }
  }

  ws.on('message', (raw) => {
    isAlive = true;
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', t: msg.t ?? Date.now() }));
      } catch {
        // ignore
      }
      return;
    }

    if (msg.type === 'hello') {
      role = msg.role === 'observer' ? 'observer' : 'companion';
      if (role === 'observer') {
        companions.delete(ws);
      } else {
        companions.add(ws);
        if (latestBoardPayload) {
          try {
            ws.send(latestBoardPayload);
          } catch {
            // ignore
          }
        }
      }
      console.log(`[relay] Client identified as ${role} (${remote}). Companions: ${companions.size}`);
      return;
    }

    if (msg.type === 'board_state' && typeof msg.fen === 'string') {
      // Mark sender as an observer so we don't echo back to it
      if (role !== 'observer') {
        role = 'observer';
        companions.delete(ws);
      }

      const orientation =
        msg.orientation === 'black' || msg.orientation === 'white'
          ? msg.orientation
          : undefined;
      const dedupeKey = `${msg.fen.trim()}|${orientation ?? ''}`;
      if (dedupeKey === latestDedupeKey) {
        return;
      }

      latestDedupeKey = dedupeKey;
      const outbound = JSON.stringify({
        type: 'board_state',
        fen: msg.fen.trim(),
        orientation,
        timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now(),
        source: typeof msg.source === 'string' ? msg.source : 'pc-relay',
      });
      latestBoardPayload = outbound;

      for (const client of companions) {
        if (client.readyState === 1) {
          try {
            client.send(outbound);
          } catch {
            // ignore dropped client
          }
        }
      }
    }
  });

  ws.on('close', () => {
    companions.delete(ws);
  });

  ws.on('error', () => {
    companions.delete(ws);
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (typeof ws._isAliveCheck === 'function') {
      ws._isAliveCheck();
    }
  }
}, 15000);

wss.on('listening', () => {
  const lanIp = detectLanIpv4();
  const wsUrl = `ws://${lanIp}:${PORT}`;

  console.log('\n======================================================');
  console.log('  RyanEngine Silent LAN Relay Server (Read-Only)');
  console.log('======================================================');
  console.log(`  Local observer endpoint : ws://localhost:${PORT}`);
  console.log(`  Phone LAN endpoint      : ${wsUrl}`);
  console.log('------------------------------------------------------');
  console.log('  Scan this QR code in RyanEngine -> Settings -> Scan QR:\n');

  qrcode.generate(wsUrl, { small: true });

  console.log('\n  Zero overlays, zero clicks, zero automation.');
  console.log('  Waiting for board updates...\n');
});
