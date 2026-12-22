import {
  StockfishUciController,
  UnavailablePolicyModel,
  type HumanPolicyResult,
  type IHumanPolicyModel,
  type IUciTransport,
  type ModelLoadDiagnostics,
} from '../engine';

export interface WorkerHealthStatus {
  maiaReady: boolean;
  maiaModelName: string;
  maiaIsFallback: boolean;
  maiaWarning?: string;
  maiaDiagnostics: ModelLoadDiagnostics;
  stockfishReady: boolean;
  stockfishError?: string;
}

/**
 * Browser / Tauri WebView adapter implementing IHumanPolicyModel over the local Maia-2 Web Worker.
 * Keeps the worker pre-warmed from startup so inference never hits cold boot, and supports
 * loading a local `.onnx` file on the fly from Settings if none was bundled.
 */
export class WorkerMaiaPolicyModel implements IHumanPolicyModel {
  public name = 'Maia-2 ONNX (Loading...)';
  public isFallback = false;
  public warning: string | undefined;
  public diagnostics: ModelLoadDiagnostics = {
    status: 'loading',
    modelName: 'Loading Maia-2...',
    loadedFrom: null,
    modelBytes: null,
    wasmBytes: null,
    loadMs: null,
    errorDetail: null,
  };

  private worker: Worker;
  private ready = false;
  private closed = false;
  private crashed = false;
  private loading?: { resolve: () => void; reject: (error: Error) => void };
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (r: HumanPolicyResult) => void; reject: (e: Error) => void }
  >();
  private onStatusChange?: () => void;

  private readonly modelUrl: string;

  constructor(options?: { variant?: "normal" | "rapid"; onStatusChange?: () => void }) {
    this.modelUrl = options?.variant === 'rapid'
      ? '/models/maia2-rapid.fp16.onnx'
      : '/models/maia2_int8_fp16.onnx';
    this.onStatusChange = options?.onStatusChange;
    this.worker = new Worker(new URL('../workers/maia.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (ev: MessageEvent) => this.handleMessage(ev.data);
    this.worker.onerror = (err) => {
      const msg = `Maia worker crashed: ${err.message || 'Unknown error'}`;
      this.crashed = true;
      this.rejectAll(new Error(msg));
      this.isFallback = true;
      this.name = 'Maia Missing · SF-Human';
      this.warning = `Maia-2 ONNX missing — running Stockfish-only fallback (${msg})`;
      this.diagnostics = {
        ...this.diagnostics,
        status: 'fallback',
        modelName: this.name,
        errorDetail: msg,
      };
      this.ready = true;
      this.onStatusChange?.();
    };
  }

  public isReady(): boolean {
    return this.ready;
  }

  private rejectAll(error: Error) {
    this.loading?.reject(error);
    this.loading = undefined;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private load(message: object, transfer: Transferable[] = []) {
    if (this.closed || this.crashed) return Promise.reject(new Error('Maia worker unavailable'));
    if (this.loading) return Promise.reject(new Error('Another model is still loading'));
    return new Promise<void>((resolve, reject) => {
      this.loading = { resolve, reject };
      try {
        this.worker.postMessage(message, transfer);
      } catch (error) {
        this.loading = undefined;
        reject(error);
      }
    });
  }

  public async warmup(): Promise<void> {
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.load({ type: 'init', modelUrls: [this.modelUrl] });
    try { await this.initPromise; }
    finally { this.initPromise = null; }
  }

  public async loadLocalModelFile(file: File): Promise<void> {
    await this.warmup();
    const bytes = await file.arrayBuffer();
    await this.load({ type: 'load_bytes', bytes, fileName: file.name }, [bytes]);
  }

  public async predict(
    fen: string,
    selfElo: number,
    oppoElo: number
  ): Promise<HumanPolicyResult> {
    if (!this.ready) {
      await this.warmup();
    }
    if (this.closed) throw new Error('Maia worker disposed');
    if (this.crashed) return new UnavailablePolicyModel(this.warning).predict(fen, selfElo, oppoElo);
    const id = this.nextId++;
    return new Promise<HumanPolicyResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'predict', id, fen, selfElo, oppoElo });
    });
  }

  private applyReadyState(data: {
    modelName?: string;
    isFallback?: boolean;
    warning?: string;
    diagnostics?: ModelLoadDiagnostics;
  }): void {
    this.name = data.modelName ?? 'Maia-2 ONNX';
    this.isFallback = Boolean(data.isFallback);
    this.warning = data.warning;
    if (data.diagnostics) {
      this.diagnostics = data.diagnostics;
    }
    this.ready = true;
    this.onStatusChange?.();
  }

  private handleMessage(data: {
    type?: string;
    id?: number;
    result?: HumanPolicyResult;
    message?: string;
    modelName?: string;
    isFallback?: boolean;
    warning?: string;
    diagnostics?: ModelLoadDiagnostics;
  }): void {
    if (this.closed) return;
    if (data.type === 'ready') {
      this.loading?.resolve();
      this.loading = undefined;
      this.applyReadyState(data);
      return;
    }
    if (data.type === 'error' && data.id === undefined) {
      this.loading?.reject(new Error(data.message || 'Maia initialization failed'));
      this.loading = undefined;
      return;
    }
    if (data.type === 'result' && typeof data.id === 'number' && data.result) {
      const entry = this.pending.get(data.id);
      if (entry) {
        this.pending.delete(data.id);
        entry.resolve(data.result);
      }
    } else if (data.type === 'error' && typeof data.id === 'number') {
      const entry = this.pending.get(data.id);
      if (entry) {
        this.pending.delete(data.id);
        entry.reject(new Error(data.message || 'Maia inference error'));
      }
    }
  }

  public dispose(): void {
    this.closed = true;
    this.worker.onmessage = this.worker.onerror = null;
    this.rejectAll(new Error('Maia worker disposed'));
    this.worker.terminate();
    this.ready = false;
  }
}

/**
 * Single-threaded Stockfish lite-single Web Worker transport.
 * Requires ZERO SharedArrayBuffer or COOP/COEP headers so it works identically
 * inside Windows WebView2 and Android System WebView.
 */
export class WorkerStockfishTransport implements IUciTransport {
  private worker: Worker | null = null;
  private listeners = new Set<(line: string) => void>();
  private queuedCommands: string[] = [];
  private bootError?: Error;
  private disposed = false;

  constructor() {
    void this.bootWorker().catch(error => {
      this.bootError = error instanceof Error ? error : new Error(String(error));
      this.queuedCommands.length = 0;
    });
  }

  private async bootWorker(): Promise<void> {
    let scriptPath = '/engines/stockfish/stockfish-19-lite-single.js';
    try {
      const res = await fetch('/engines/stockfish/manifest.json');
      if (res.ok) {
        const manifest = (await res.json()) as { js?: string };
        if (manifest.js) {
          scriptPath = `/engines/stockfish/${manifest.js}`;
        }
      }
    } catch {
      // Fallback to default lite-single filename
    }

    if (this.disposed) return;

    const worker = new Worker(scriptPath);
    worker.onmessage = (ev: MessageEvent) => {
      const payload = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
      for (const rawLine of payload.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        for (const fn of this.listeners) {
          fn(trimmed);
        }
      }
    };
    this.worker = worker;

    // Flush commands sent while manifest was resolving
    for (const cmd of this.queuedCommands.splice(0)) {
      worker.postMessage(cmd);
    }
  }

  public send(command: string): void {
    if (this.disposed) return;
    if (this.bootError) throw this.bootError;
    if (this.worker) {
      this.worker.postMessage(command);
    } else {
      this.queuedCommands.push(command);
    }
  }

  public onLine(listener: (line: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.queuedCommands.length = 0;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

export function createBrowserStockfishController(): StockfishUciController {
  return new StockfishUciController(new WorkerStockfishTransport());
}
