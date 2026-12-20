import type { IUciEngine, UciAnalysisResult, UciAnalyzeOptions, UciCandidateLine } from './types';

export interface IUciTransport {
  send(command: string): void;
  onLine(listener: (line: string) => void): () => void;
  dispose?(): void;
}

export function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

const MATE_SCORE_BASE = 30000;

/**
 * Convert a mate-in-N value (side-to-move perspective) into a comparable centipawn scalar.
 */
export function mateToCentipawns(mate: number): number {
  if (mate > 0) {
    return MATE_SCORE_BASE - mate * 100;
  }
  return -MATE_SCORE_BASE - mate * 100;
}

/**
 * Parse a UCI `info ...` line containing a score and pv.
 * Returns null for non-PV info lines (e.g. currmove, string, nodes-only).
 */
export function parseUciInfoLine(line: string): UciCandidateLine | null {
  if (!line.startsWith('info ')) return null;
  // Skip upperbound/lowerbound partial Aspiration Window lines unless no exact score exists
  const pvIdx = line.indexOf(' pv ');
  if (pvIdx === -1) return null;

  const header = line.slice(0, pvIdx);
  const pvStr = line.slice(pvIdx + 4).trim();
  if (!pvStr) return null;

  const pv = pvStr.split(/\s+/);
  const uci = pv[0];
  if (!uci || uci.length < 4) return null;

  const depthMatch = /\bdepth\s+(\d+)/.exec(header);
  const multipvMatch = /\bmultipv\s+(\d+)/.exec(header);
  const cpMatch = /\bscore\s+cp\s+(-?\d+)/.exec(header);
  const mateMatch = /\bscore\s+mate\s+(-?\d+)/.exec(header);

  if (!cpMatch && !mateMatch) return null;

  const depth = depthMatch ? Number.parseInt(depthMatch[1], 10) : 1;
  const multipv = multipvMatch ? Number.parseInt(multipvMatch[1], 10) : 1;

  let cp = 0;
  let mate: number | null = null;
  if (mateMatch) {
    mate = Number.parseInt(mateMatch[1], 10);
    cp = mate === 0 ? -MATE_SCORE_BASE : mateToCentipawns(mate);
  } else if (cpMatch) {
    cp = Number.parseInt(cpMatch[1], 10);
  }

  return {
    multipv,
    uci,
    cp,
    mate,
    depth,
    pv,
  };
}

export function parseBestMoveLine(line: string): string | null {
  if (!line.startsWith('bestmove ')) return null;
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || parts[1] === '(none)' || parts[1] === '0000') {
    return null;
  }
  return parts[1];
}

/**
 * Stateful UCI controller over any line-oriented transport (Web Worker or Node child process).
 * Supports clean warm startup, MultiPV parsing, and instant `stop` cancellation on user deviation.
 */
export class StockfishUciController implements IUciEngine {
  private readonly transport: IUciTransport;
  private ready = false;
  private warmingPromise: Promise<void> | null = null;
  private currentMultiPv = 1;
  private unsubscribe: (() => void) | null = null;
  private activeJob: {
    lines: Map<number, UciCandidateLine>;
    bestDepth: number;
    startedAt: number;
    resolve: (result: UciAnalysisResult) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  } | null = null;
  private readyWaiters: Array<() => void> = [];
  private uciOkWaiters: Array<() => void> = [];

  constructor(transport: IUciTransport) {
    this.transport = transport;
    this.unsubscribe = this.transport.onLine((raw) => this.handleLine(raw.trim()));
  }

  public isReady(): boolean {
    return this.ready;
  }

  private waitForUciOk(timeoutMs = 15000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Stockfish UCI handshake timed out'));
      }, timeoutMs);
      this.uciOkWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.transport.send('uci');
    });
  }

  private waitForReadyOk(timeoutMs = 15000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Stockfish isready timed out'));
      }, timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.transport.send('isready');
    });
  }

  public async warmup(): Promise<void> {
    if (this.ready) return;
    if (this.warmingPromise) return this.warmingPromise;

    this.warmingPromise = (async () => {
      await this.waitForUciOk();
      this.transport.send('setoption name Threads value 1');
      this.transport.send('setoption name Hash value 16');
      this.transport.send('setoption name MultiPV value 5');
      this.currentMultiPv = 5;
      this.transport.send('ucinewgame');
      await this.waitForReadyOk();
      this.ready = true;
    })();

    try {
      await this.warmingPromise;
    } catch (err) {
      this.warmingPromise = null;
      throw err;
    }
  }

  public stop(): void {
    if (this.activeJob) {
      this.transport.send('stop');
    }
  }

  public async analyze(fen: string, options: UciAnalyzeOptions): Promise<UciAnalysisResult> {
    if (!this.ready) {
      await this.warmup();
    }

    // Cancel any previous running search cleanly before starting a new one
    if (this.activeJob) {
      const prev = this.activeJob;
      this.activeJob = null;
      prev.cleanup();
      this.transport.send('stop');
      prev.reject(createAbortError('Search superseded'));
    }

    if (options.signal?.aborted) {
      throw createAbortError('Search aborted');
    }

    const multiPv = Math.max(1, Math.min(10, Math.round(options.multiPv)));
    if (multiPv !== this.currentMultiPv) {
      this.transport.send(`setoption name MultiPV value ${multiPv}`);
      this.currentMultiPv = multiPv;
    }

    return new Promise<UciAnalysisResult>((resolve, reject) => {
      const startedAt = Date.now();
      const lines = new Map<number, UciCandidateLine>();

      const safetyTimeout = setTimeout(() => {
        this.transport.send('stop');
      }, Math.max(options.movetimeMs + 1200, 2500));

      const onAbort = () => {
        if (!this.activeJob) return;
        this.activeJob = null;
        cleanup();
        this.transport.send('stop');
        reject(createAbortError('Search aborted'));
      };

      const cleanup = () => {
        clearTimeout(safetyTimeout);
        options.signal?.removeEventListener('abort', onAbort);
      };

      options.signal?.addEventListener('abort', onAbort, { once: true });

      this.activeJob = {
        lines,
        bestDepth: 0,
        startedAt,
        resolve,
        reject,
        cleanup,
      };

      this.transport.send(`position fen ${fen}`);
      let goCmd = `go movetime ${Math.max(20, Math.round(options.movetimeMs))}`;
      if (options.searchMoves && options.searchMoves.length > 0) {
        goCmd += ` searchmoves ${options.searchMoves.join(' ')}`;
      }
      this.transport.send(goCmd);
    });
  }

  private handleLine(line: string): void {
    if (!line) return;

    if (line === 'uciok') {
      const waiters = this.uciOkWaiters.splice(0);
      for (const fn of waiters) fn();
      return;
    }

    if (line === 'readyok') {
      const waiters = this.readyWaiters.splice(0);
      for (const fn of waiters) fn();
      return;
    }

    if (!this.activeJob) return;

    if (line.startsWith('info ')) {
      const parsed = parseUciInfoLine(line);
      if (parsed) {
        // Keep latest (deepest) line per MultiPV slot
        const existing = this.activeJob.lines.get(parsed.multipv);
        if (!existing || parsed.depth >= existing.depth) {
          this.activeJob.lines.set(parsed.multipv, parsed);
          if (parsed.depth > this.activeJob.bestDepth) {
            this.activeJob.bestDepth = parsed.depth;
          }
        }
      }
      return;
    }

    if (line.startsWith('bestmove ')) {
      const job = this.activeJob;
      this.activeJob = null;
      job.cleanup();

      const bestMove = parseBestMoveLine(line);
      const sorted = Array.from(job.lines.values()).sort((a, b) => {
        if (b.cp !== a.cp) return b.cp - a.cp;
        return a.multipv - b.multipv;
      });

      job.resolve({
        bestMove: bestMove ?? sorted[0]?.uci ?? null,
        lines: sorted,
        depth: job.bestDepth,
        elapsedMs: Date.now() - job.startedAt,
      });
    }
  }

  public dispose(): void {
    if (this.activeJob) {
      const job = this.activeJob;
      this.activeJob = null;
      job.cleanup();
      job.reject(createAbortError('Engine disposed'));
    }
    this.transport.send('quit');
    this.unsubscribe?.();
    this.transport.dispose?.();
    this.ready = false;
  }
}
