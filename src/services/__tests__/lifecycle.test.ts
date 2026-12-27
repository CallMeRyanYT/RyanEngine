import { afterEach, describe, expect, it, vi } from 'vitest';
import { hitSquare } from '../../components/useBoardPointer';
import { StockfishUciController } from '../../engine';
import { RelayClient } from '../relayClient';
import { WorkerMaiaPolicyModel } from '../workerBridge';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('board hit testing', () => {
  const bounds = { left: 10, top: 15, width: 320, height: 320 } as DOMRect;
  it('rotates both axes and excludes the far edges', () => {
    expect(hitSquare(10, 15, bounds, 'w')).toBe('a8');
    expect(hitSquare(10, 15, bounds, 'b')).toBe('h1');
    expect(hitSquare(329.9, 334, bounds, 'b')).toBe('a8');
    expect(hitSquare(330, 334, bounds, 'w')).toBeNull();
    expect(hitSquare(329, 335, bounds, 'b')).toBeNull();
    expect(hitSquare(9, 15, bounds, 'w')).toBeNull();
  });
});

describe('relay lifecycle', () => {
  it('invalid replacement closes the old socket and cancels pending checks and retries', async () => {
    vi.useFakeTimers();
    class FakeSocket {
      static instances: FakeSocket[] = [];
      onopen?: () => void;
      onclose?: () => void;
      close = vi.fn();
      send = vi.fn();
      constructor() { FakeSocket.instances.push(this); }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new RelayClient({ onStatusChange: vi.fn(), onBoardUpdate: vi.fn() });
    client.connect('localhost');
    const first = FakeSocket.instances[0];
    first.onopen!();
    const check = client.checkVersion();
    const staleClose = first.onclose!;
    client.connect('https://invalid.test');
    expect(first.close).toHaveBeenCalledOnce();
    expect(await check).toBeNull();
    staleClose();
    expect(client.getStatus()).toBe('disconnected');
    client.connect('ws://127.0.0.1:8765/pair');
    FakeSocket.instances[1].onclose!();
    expect(client.getStatus()).toBe('reconnecting');
    client.disconnect();
    vi.advanceTimersByTime(15000);
    expect(FakeSocket.instances).toHaveLength(2);
    client.dispose();
  });

  it('detects silent zombie sockets via ping/pong timeout and reconnects automatically', () => {
    vi.useFakeTimers();
    class FakeSocket {
      static instances: FakeSocket[] = [];
      readyState = 1;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: () => void;
      close = vi.fn();
      send = vi.fn();
      constructor() { FakeSocket.instances.push(this); }
    }
    vi.stubGlobal('WebSocket', Object.assign(FakeSocket, { OPEN: 1 }));
    const client = new RelayClient({ onStatusChange: vi.fn(), onBoardUpdate: vi.fn() });
    client.connect('ws://127.0.0.1:8765');
    const first = FakeSocket.instances[0];
    first.onopen!();

    // Healthy cycle: pong clears deadline -> socket stays alive
    vi.advanceTimersByTime(6000);
    expect(first.send).toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));
    first.onmessage!({ data: JSON.stringify({ type: 'pong', t: 1 }) });
    vi.advanceTimersByTime(5000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(client.getStatus()).toBe('connected');

    // Zombie cycle: no pong arrives after next ping -> tears down and reconnects automatically
    vi.advanceTimersByTime(6000);
    expect(first.close).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe('reconnecting');
    vi.advanceTimersByTime(400);
    expect(FakeSocket.instances).toHaveLength(2);
    client.dispose();
  });
});

describe('engine shutdown', () => {
  it('rejects pending handshakes and clears timeouts', async () => {
    vi.useFakeTimers();
    const sf = new StockfishUciController({ send: vi.fn(), onLine: () => () => {} });
    const ready = sf.warmup();
    sf.dispose();
    await expect(ready).rejects.toThrow(/disposed/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles pending model loads and inference on shutdown', async () => {
    class WorkerMock {
      static last: WorkerMock;
      onmessage?: (event: {data: object}) => void;
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() { WorkerMock.last = this; }
    }
    vi.stubGlobal('Worker', WorkerMock);
    const first = new WorkerMaiaPolicyModel();
    const initial = first.warmup();
    first.dispose();
    await expect(initial).rejects.toThrow(/disposed/);
    const onStatusChange = vi.fn();
    const second = new WorkerMaiaPolicyModel({ onStatusChange });
    const ready = second.warmup();
    WorkerMock.last.onmessage!({ data: { type: 'ready' } });
    await ready;
    expect(onStatusChange).toHaveBeenCalledOnce();
    const prediction = second.predict('test', 1400, 1400);
    second.dispose();
    await expect(prediction).rejects.toThrow(/disposed/);
    expect(WorkerMock.last.terminate).toHaveBeenCalledOnce();
  });
});
