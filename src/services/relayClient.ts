import type { RelayBoardMessage } from './syncStateMachine';

export type RelayConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface RelayClientCallbacks {
  onStatusChange: (status: RelayConnectionState, detail?: string) => void;
  onBoardUpdate: (msg: RelayBoardMessage) => void;
}

interface TauriWsInstance {
  addListener(cb: (msg: { type: string; data?: unknown }) => void): () => void;
  send(message: string): Promise<void>;
  disconnect(): Promise<void>;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Cross-platform LAN WebSocket Relay Client:
 * - Inside Tauri v2 (Windows .exe & Android .apk): uses `@tauri-apps/plugin-websocket`
 *   (registered in src-tauri/src/lib.rs with `websocket:allow-connect` & `websocket:allow-send`).
 * - Inside plain browser preview (`npm run dev`): falls back cleanly to standard `WebSocket`.
 * - Exponential backoff reconnect (`1s -> 1.5s -> 2.25s -> 3s`, capped at `3s`) if the phone
 *   screen sleeps or Wi-Fi briefly drops, plus immediate reconnect on window wake/online.
 */
export class RelayClient {
  private url = '';
  private desiredConnected = false;
  private status: RelayConnectionState = 'disconnected';
  private callbacks: RelayClientCallbacks;
  private browserWs: WebSocket | null = null;
  private tauriWs: TauriWsInstance | null = null;
  private tauriUnlisten: (() => void) | null = null;
  private generation = 0;
  private finishCheck?: (tag: string | null) => void;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 300;
  private readonly minBackoffMs = 300;
  private readonly maxBackoffMs = 2000;
  private readonly heartbeatIntervalMs = 6000;
  private readonly pongDeadlineMs = 4000;

  constructor(callbacks: RelayClientCallbacks) {
    this.callbacks = callbacks;
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleNetworkWake);
      document.addEventListener('visibilitychange', this.handleVisibilityWake);
    }
  }

  public getStatus(): RelayConnectionState {
    return this.status;
  }

  public getUrl(): string {
    return this.url;
  }

  public checkVersion(): Promise<string | null> {
    if (this.status !== 'connected' || this.finishCheck) return Promise.resolve(null);
    return new Promise((resolve) => {
      const finish = (tag: string | null) => {
        clearTimeout(timer);
        if (this.finishCheck === finish) this.finishCheck = undefined;
        resolve(tag);
      };
      const timer = setTimeout(() => finish(null), 14000);
      this.finishCheck = finish;
      const request = JSON.stringify({ type: 'check_update' });
      if (this.tauriWs) void this.tauriWs.send(request).catch(() => finish(null));
      else this.browserWs?.send(request);
    });
  }

  /**
   * Phone Sync Mobile Browser Bridge ONLY: queues a human-paced UCI move over
   * `ws://127.0.0.1:8765`. (PC LAN relay strictly ignores/rejects move commands.)
   */
  public sendAutoMove(uci: string, delayMs: number, fen?: string): boolean {
    if (this.status !== 'connected') return false;
    const payload = JSON.stringify({
      type: 'play_move',
      uci,
      delayMs: Math.max(120, Math.min(15000, Math.round(delayMs))),
      fen,
    });
    try {
      if (this.tauriWs) {
        void this.tauriWs.send(payload).catch(() => undefined);
        return true;
      }
      if (this.browserWs && this.browserWs.readyState === WebSocket.OPEN) {
        this.browserWs.send(payload);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /** Cancel any queued Phone Sync Mobile Browser Bridge move immediately. */
  public sendCancelMove(): void {
    if (this.status !== 'connected') return;
    const payload = JSON.stringify({ type: 'cancel_move' });
    try {
      if (this.tauriWs) {
        void this.tauriWs.send(payload).catch(() => undefined);
      } else if (this.browserWs && this.browserWs.readyState === WebSocket.OPEN) {
        this.browserWs.send(payload);
      }
    } catch {
      // ignore
    }
  }

  public connect(rawUrl: string): void {
    const normalized = this.normalizeUrl(rawUrl);
    if (!normalized) {
      this.desiredConnected = false;
      this.disconnectInternal();
      this.setStatus('disconnected', 'Invalid WebSocket URL');
      return;
    }

    this.disconnectInternal();
    this.url = normalized;
    this.desiredConnected = true;
    this.backoffMs = this.minBackoffMs;
    void this.openSocket();
  }

  public disconnect(): void {
    this.desiredConnected = false;
    this.disconnectInternal();
    this.setStatus('disconnected');
  }

  public dispose(): void {
    this.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleNetworkWake);
      document.removeEventListener('visibilitychange', this.handleVisibilityWake);
    }
  }

  private normalizeUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed || /[\s#]/.test(trimmed)) return '';
    try {
      const explicit = trimmed.includes('://');
      const url = new URL(explicit ? trimmed : 'ws://' + trimmed);
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.port === '0') return '';
      if (!explicit && !url.port && !/:\d+(?:[/?]|$)/.test(trimmed)) url.port = '8765';
      return url.href;
    } catch {
      return '';
    }
  }

  private setStatus(next: RelayConnectionState, detail?: string): void {
    this.status = next;
    this.callbacks.onStatusChange(next, detail);
  }

  private handleNetworkWake = (): void => {
    if (!this.desiredConnected) return;
    if (this.status === 'connected') {
      // Probe liveness immediately so silent zombie sockets on Wi-Fi handoff reconnect fast
      this.sendHeartbeatPing(2000);
      return;
    }
    if (this.reconnectTimer !== null) {
      this.backoffMs = this.minBackoffMs;
      this.clearReconnectTimer();
      void this.openSocket();
    }
  };

  private handleVisibilityWake = (): void => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    if (!this.desiredConnected) return;
    if (this.status === 'connected') {
      // Immediately probe liveness on phone/tab wake so dead sockets don't freeze updates!
      this.sendHeartbeatPing(2000);
      return;
    }
    if (this.reconnectTimer !== null) {
      this.backoffMs = this.minBackoffMs;
      this.clearReconnectTimer();
      void this.openSocket();
    }
  };

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimeoutTimer !== null) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private markActivity(): void {
    if (this.pongTimeoutTimer !== null) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeatTimers();
    this.heartbeatTimer = setInterval(() => {
      if (this.status === 'connected' && this.desiredConnected) {
        this.sendHeartbeatPing(this.pongDeadlineMs);
      }
    }, this.heartbeatIntervalMs);
  }

  private sendHeartbeatPing(deadlineMs: number): void {
    if (this.status !== 'connected' || !this.desiredConnected) return;
    const gen = this.generation;
    const ping = JSON.stringify({ type: 'ping', t: Date.now() });

    const armDeadline = () => {
      if (this.pongTimeoutTimer !== null) return;
      this.pongTimeoutTimer = setTimeout(() => {
        if (this.generation !== gen || !this.desiredConnected) return;
        // No pong/traffic arrived in time — socket is a silent zombie; tear down & reconnect!
        this.disconnectInternal();
        this.backoffMs = this.minBackoffMs;
        this.scheduleReconnect('Relay unresponsive — reconnecting');
      }, deadlineMs);
    };

    try {
      if (this.tauriWs) {
        armDeadline();
        void this.tauriWs.send(ping).catch(() => {
          if (this.generation !== gen) return;
          this.disconnectInternal();
          this.backoffMs = this.minBackoffMs;
          this.scheduleReconnect('Socket send failed');
        });
      } else if (this.browserWs) {
        if (
          typeof this.browserWs.readyState === 'number' &&
          this.browserWs.readyState !== WebSocket.OPEN
        ) {
          this.disconnectInternal();
          this.backoffMs = this.minBackoffMs;
          this.scheduleReconnect('Socket not open');
          return;
        }
        armDeadline();
        this.browserWs.send(ping);
      }
    } catch {
      if (this.generation !== gen) return;
      this.disconnectInternal();
      this.backoffMs = this.minBackoffMs;
      this.scheduleReconnect('Socket send error');
    }
  }

  private disconnectInternal(): void {
    this.generation++;
    this.finishCheck?.(null);
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();

    if (this.browserWs) {
      const ws = this.browserWs;
      this.browserWs = null;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }

    if (this.tauriUnlisten) {
      try {
        this.tauriUnlisten();
      } catch {
        // ignore
      }
      this.tauriUnlisten = null;
    }

    if (this.tauriWs) {
      const tws = this.tauriWs;
      this.tauriWs = null;
      void tws.disconnect().catch(() => undefined);
    }
  }

  private scheduleReconnect(reason?: string): void {
    if (!this.desiredConnected) {
      this.setStatus('disconnected');
      return;
    }
    this.setStatus('reconnecting', reason ?? `Retrying in ${(this.backoffMs / 1000).toFixed(1)}s`);
    this.clearReconnectTimer();

    const waitMs = this.backoffMs;
    this.backoffMs = Math.min(this.maxBackoffMs, Math.round(this.backoffMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      if (this.desiredConnected) {
        void this.openSocket();
      }
    }, waitMs);
  }

  private handleIncomingText(rawText: string): void {
    this.markActivity();
    try {
      const parsed = JSON.parse(rawText);
      if (parsed?.type === 'pong') {
        return;
      }
      if (parsed?.type === 'release') {
        this.finishCheck?.(typeof parsed.tag === 'string' ? parsed.tag : null);
        return;
      }
      if (parsed && parsed.type === 'board_state' && typeof parsed.fen === 'string') {
        this.callbacks.onBoardUpdate({
          type: 'board_state',
          fen: parsed.fen,
          orientation:
            parsed.orientation === 'white' || parsed.orientation === 'black'
              ? parsed.orientation
              : undefined,
          timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : Date.now(),
          source: typeof parsed.source === 'string' ? parsed.source : undefined,
        });
      }
    } catch {
      // Ignore non-JSON or ping frames
    }
  }

  private async openSocket(): Promise<void> {
    if (!this.desiredConnected || !this.url) return;
    this.disconnectInternal();
    this.setStatus(this.status === 'reconnecting' ? 'reconnecting' : 'connecting');

    if (isTauriRuntime()) {
      await this.openTauriSocket();
    } else {
      this.openBrowserSocket();
    }
  }

  private async openTauriSocket(): Promise<void> {
    const generation = this.generation;
    try {
      const mod = await import('@tauri-apps/plugin-websocket');
      const WebSocketPlugin = mod.default;
      const ws = (await WebSocketPlugin.connect(this.url)) as unknown as TauriWsInstance;

      if (!this.desiredConnected || generation !== this.generation) {
        await ws.disconnect().catch(() => undefined);
        return;
      }

      this.tauriWs = ws;
      this.backoffMs = this.minBackoffMs;
      this.setStatus('connected', this.url);

      this.tauriUnlisten = ws.addListener((msg) => {
        if (this.tauriWs !== ws) return;
        if (msg.type === 'Text' && typeof msg.data === 'string') {
          this.handleIncomingText(msg.data);
        } else if (msg.type === 'Pong' || msg.type === 'Ping') {
          this.markActivity();
        } else if (msg.type === 'Close' || msg.type === 'Error') {
          this.disconnectInternal();
          this.scheduleReconnect('Relay closed');
        }
      });
      await ws.send(JSON.stringify({ type: 'hello', role: 'companion', client: 'ryanengine' }));
      if (this.tauriWs === ws) {
        this.startHeartbeat();
      }
    } catch (err) {
      if (generation !== this.generation) return;
      this.disconnectInternal();
      this.scheduleReconnect(
        err instanceof Error ? err.message : 'Unable to reach PC relay'
      );
    }
  }

  private openBrowserSocket(): void {
    try {
      const ws = new WebSocket(this.url);
      this.browserWs = ws;

      ws.onopen = () => {
        if (this.browserWs !== ws) return;
        this.backoffMs = this.minBackoffMs;
        this.setStatus('connected', this.url);
        try {
          ws.send(JSON.stringify({ type: 'hello', role: 'companion', client: 'ryanengine' }));
          this.startHeartbeat();
        } catch {
          ws.close();
        }
      };

      ws.onmessage = (event) => {
        if (this.browserWs === ws && typeof event.data === 'string') {
          this.handleIncomingText(event.data);
        }
      };

      ws.onerror = () => {
        // Error will be followed by onclose
      };

      ws.onclose = () => {
        if (this.browserWs !== ws) return;
        this.disconnectInternal();
        this.scheduleReconnect('Connection lost');
      };
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : 'WebSocket error');
    }
  }
}
