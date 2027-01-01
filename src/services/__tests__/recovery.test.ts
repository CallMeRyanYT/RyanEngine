import { Chess } from 'chess.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StockfishUciController } from '../../engine';
import { RelayClient } from '../relayClient';
import { SearchWatchdog } from '../searchWatchdog';
import { replaySnapshot } from '../syncStateMachine';

const nativeConnect = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/plugin-websocket', () => ({ default: { connect: nativeConnect } }));

class Socket {
  static sockets: Socket[] = [];
  send = vi.fn();
  close = vi.fn();
  onopen!: () => void;
  onclose!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor() { Socket.sockets.push(this); }
  receive(message: object) { this.onmessage({ data: JSON.stringify(message) }); }
}
beforeEach(() => {
  vi.useFakeTimers();
  Socket.sockets = [];
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('settles the obsolete search immediately and ignores its late reply', async () => {
  const stop = vi.fn();
  const restart = vi.fn();
  const guard = new SearchWatchdog(stop, restart);
  let late!: (value: string) => void;
  const first = guard.run(() => new Promise<string>(resolve => { late = resolve; }));
  const second = guard.run(async () => 'g1f3');
  expect(await first).toBeNull();
  late('e2e4');
  expect(await second).toBe('g1f3');
  vi.advanceTimersByTime(10000);
  expect(stop).toHaveBeenCalledOnce();
  expect(restart).not.toHaveBeenCalled();
});

it('stops and disposes a hung UCI worker after 8s, then searches the latest board', async () => {
  const send = vi.fn();
  const dispose = vi.fn();
  let line!: (raw: string) => void;
  const sf = new StockfishUciController({ send, dispose, onLine(cb) { line = cb; return vi.fn(); } });
  const board = new Chess();
  const retry = vi.fn(async (fen: string) => fen);
  const guard = new SearchWatchdog(() => sf.stop(), () => {
    sf.dispose();
    void guard.run(() => retry(board.fen()));
  });
  const pending = guard.run(() => sf.analyze(board.fen(), { movetimeMs: 12000, multiPv: 6 }));
  for (const reply of ['uciok', 'readyok', 'readyok']) {
    line(reply);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(send).toHaveBeenCalledWith(expect.stringMatching(/^go /));
  board.move('d4');
  await vi.advanceTimersByTimeAsync(7999);
  expect(dispose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toBeNull();
  expect(send).toHaveBeenCalledWith('stop');
  expect(dispose).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledWith(board.fen());
  expect(vi.getTimerCount()).toBe(0);
});

it('recovers when the UCI worker reports a timeout before the outer deadline', async () => {
  const restart = vi.fn();
  const guard = new SearchWatchdog(vi.fn(), restart);
  const pending = guard.run(async () => { throw new Error('Stockfish search timed out'); });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toBeNull();
  expect(restart).toHaveBeenCalledOnce();
});

it('routes a remote recovery request to the desktop even with a hung Maia promise', async () => {
  const stop = vi.fn();
  const reload = vi.fn();
  const guard = new SearchWatchdog(stop, reload);
  const pending = guard.run(() => new Promise(() => {}));
  const relay = new RelayClient({
    onBoardUpdate: vi.fn(), onStatusChange: vi.fn(), onRecover: () => guard.recover(),
  });
  relay.connect('localhost');
  Socket.sockets[0].onopen();
  Socket.sockets[0].receive({ type: 'recover' });
  expect(await pending).toBeNull();
  expect(stop).toHaveBeenCalledOnce();
  expect(reload).toHaveBeenCalledOnce();
  relay.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it('reconnects on wake, sends recover after hello and restores missed moves from the snapshot', () => {
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  const onBoardUpdate = vi.fn();
  const relay = new RelayClient({ onBoardUpdate, onStatusChange: vi.fn() });
  relay.connect('ws://192.168.1.2:8765/pair');
  Socket.sockets[0].onopen();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(Socket.sockets[0].close).toHaveBeenCalledOnce();
  events.dispatchEvent(new Event('online'));
  expect(Socket.sockets[1].close).toHaveBeenCalledOnce();
  relay.recover();
  const ws = Socket.sockets[3];
  ws.onopen();
  expect(ws.send.mock.calls.slice(0, 2).map(([raw]) => JSON.parse(raw).type)).toEqual(['hello', 'recover']);
  const board = new Chess();
  const initialFen = board.fen();
  const moves = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
  for (const move of moves) board.move(move);
  ws.receive({ type: 'board_state', initialFen, fen: board.fen(), turn: 'w', moves, mode: 'human-weighted' });
  const snapshot = onBoardUpdate.mock.calls[0][0].snapshot;
  expect(replaySnapshot(snapshot)?.moves.map(m => m.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
  expect(replaySnapshot({ ...snapshot, turn: 'b' })).toBeNull();
  relay.dispose();
});

it('keeps retrying with 500/1000/2000ms delays and times out stuck handshakes', () => {
  const relay = new RelayClient({ onBoardUpdate: vi.fn(), onStatusChange: vi.fn() });
  relay.connect('localhost');
  vi.advanceTimersByTime(4000);
  expect(Socket.sockets[0].close).toHaveBeenCalledOnce();
  for (const delay of [500, 1000, 2000, 2000, 2000]) {
    const count = Socket.sockets.length;
    vi.advanceTimersByTime(delay - 1);
    expect(Socket.sockets).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(Socket.sockets).toHaveLength(count + 1);
    Socket.sockets[count].onclose();
  }
  relay.dispose();
});

it('uses native LAN rediscovery after an IP change while retaining the paired path', async () => {
  const token = '0123456789abcdef0123456789abcdef';
  const invoke = vi.fn().mockResolvedValue('192.168.1.42');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke } }));
  vi.stubGlobal('document', new EventTarget());
  const ws = {
    send: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    addListener: vi.fn(() => vi.fn()),
  };
  nativeConnect.mockRejectedValueOnce(new Error('unreachable')).mockResolvedValueOnce(ws);
  const onAddressChange = vi.fn();
  const relay = new RelayClient({ onBoardUpdate: vi.fn(), onStatusChange: vi.fn(), onAddressChange });
  relay.connect('ws://192.168.1.2:8765/' + token);
  await vi.dynamicImportSettled();
  expect(invoke.mock.calls[0].slice(0, 2)).toEqual(['discover_host', { token }]);
  const restored = 'ws://192.168.1.42:8765/' + token;
  expect(onAddressChange).toHaveBeenCalledWith(restored);
  await vi.advanceTimersByTimeAsync(500);
  await vi.dynamicImportSettled();
  expect(nativeConnect).toHaveBeenLastCalledWith(restored);
  expect(relay.getStatus()).toBe('connected');
  relay.dispose();
  expect(ws.disconnect).toHaveBeenCalledOnce();
});
