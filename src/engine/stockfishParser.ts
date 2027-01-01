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

export const MATE_SCORE_BASE = 100000;

/**
 * Convert a UCI mate-in-N value (ALREADY from side-to-move's perspective)
 * into a strictly ordered moverCp scalar:
 * - mate +N (mover mates in N): +100000 - N  (e.g. M1 = +99999 > M2 = +99998)
 * - mate -N (mover mated in |N|): -100000 + |N|  (e.g. -M3 = -99997 > -M1 = -99999)
 * - mate 0: -100000
 */
export function mateToMoverCentipawns(mate: number): number {
  if (mate > 0) {
    return MATE_SCORE_BASE - mate;
  }
  if (mate < 0) {
    return -MATE_SCORE_BASE + Math.abs(mate);
  }
  return -MATE_SCORE_BASE;
}

/**
 * Parse a UCI `info ...` line containing a score and pv.
 * UCI scores are ALWAYS from the side-to-move's perspective (`moverCp`).
 * NEVER flips sign for Black here — sign flipping happens ONLY for UI `whiteCp`.
 */
export function parseUciInfoLine(line: string): UciCandidateLine | null {
  if (!line.startsWith('info ')) return null;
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

  const bound: UciCandidateLine['bound'] = /\blowerbound\b/.test(header)
    ? 'lowerbound'
    : /\bupperbound\b/.test(header)
    ? 'upperbound'
    : 'exact';

  const depth = depthMatch ? Number.parseInt(depthMatch[1], 10) : 1;
  const multipv = multipvMatch ? Number.parseInt(multipvMatch[1], 10) : 1;

  let moverCp = 0;
  let mate: number | null = null;
  if (mateMatch) {
    mate = Number.parseInt(mateMatch[1], 10);
    moverCp = mateToMoverCentipawns(mate);
  } else if (cpMatch) {
    moverCp = Number.parseInt(cpMatch[1], 10);
  }

  return {
    multipv,
    uci,
    moverCp,
    mate,
    depth,
    pv,
    bound,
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

interface ActiveSearchJob {
  searchId: number;
  requestedMultiPv: number;
  /** Keyed by depth -> UCI move so stale shallow-depth lines that fell out of MultiPV are pruned */
  byDepth: Map<number, Map<string, UciCandidateLine>>;
  /** Fallback union keyed by UCI move */
  byUci: Map<string, UciCandidateLine>;
  bestDepth: number;
  startedAt: number;
  resolve: (result: UciAnalysisResult) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

type Waiter = (error?: Error) => void;

// UCI may acknowledge isready during a search. Only bestmove ends a go.
export class StockfishUciController implements IUciEngine {
  private readonly transport: IUciTransport;
  private ready = false;
  private warmingPromise: Promise<void> | null = null;
  private currentMultiPv = 1;
  private unsubscribe: (() => void) | null = null;

  private latestSearchId = 0;
  private acceptingInfo = false;
  private engineSearching = false;
  private activeJob: ActiveSearchJob | null = null;

  private readyWaiters: Waiter[] = [];
  private uciOkWaiters: Waiter[] = [];
  private stoppedWaiters: Waiter[] = [];
  private disposed = false;
  private stopping = false;

  constructor(transport: IUciTransport) {
    this.transport = transport;
    this.unsubscribe = this.transport.onLine((raw) => this.handleLine(raw.trim()));
  }

  public isReady(): boolean {
    return this.ready;
  }

  private wait(queue: Waiter[], event: string, timeoutMs = 10000, command?: string): Promise<void> {
    if (this.disposed) return Promise.reject(createAbortError('Engine disposed'));
    return new Promise((resolve, reject) => {
      const done: Waiter = error => {
        clearTimeout(timer);
        const index = queue.indexOf(done);
        if (index !== -1) queue.splice(index, 1);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => done(new Error('Stockfish timed out waiting for ' + event)), timeoutMs);
      queue.push(done);
      if (command) {
        try { this.transport.send(command); }
        catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
      }
    });
  }

  private requestStop() {
    if (!this.engineSearching || this.stopping) return;
    this.stopping = true;
    this.transport.send('stop');
  }

  private waitForReadyOk() {
    return this.wait(this.readyWaiters, 'readyok', 10000, 'isready');
  }

  public async warmup(): Promise<void> {
    if (this.ready) return;
    if (this.warmingPromise) return this.warmingPromise;

    this.warmingPromise = (async () => {
      await this.wait(this.uciOkWaiters, 'uciok', 15000, 'uci');
      if (this.disposed) throw createAbortError('Engine disposed');
      this.transport.send('setoption name Threads value 1');
      this.transport.send('setoption name Hash value 16');
      this.transport.send('setoption name MultiPV value 6');
      this.currentMultiPv = 6;
      this.transport.send('ucinewgame');
      await this.waitForReadyOk();
      if (this.disposed) throw createAbortError('Engine disposed');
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
    this.latestSearchId += 1;
    this.acceptingInfo = false;
    if (this.activeJob) {
      const prev = this.activeJob;
      this.activeJob = null;
      prev.cleanup();
      prev.reject(createAbortError('Search stopped'));
    }
    this.requestStop();
  }

  public async analyze(fen: string, options: UciAnalyzeOptions): Promise<UciAnalysisResult> {
    if (options.signal?.aborted || this.disposed) throw createAbortError('Search aborted');
    const searchId = ++this.latestSearchId;
    if (!this.ready) await this.warmup();
    if (searchId !== this.latestSearchId || options.signal?.aborted) {
      throw createAbortError('Search cancelled during warmup');
    }
    this.acceptingInfo = false;
    if (this.activeJob) {
      const prev = this.activeJob;
      this.activeJob = null;
      prev.cleanup();
      prev.reject(createAbortError('Search superseded'));
    }

    this.requestStop();
    try {
      await Promise.all([
        this.engineSearching ? this.wait(this.stoppedWaiters, 'bestmove', 1500) : undefined,
        this.waitForReadyOk(),
      ]);
    } catch (err) {
      // Never leave Stockfish permanently wedged with `engineSearching = true` if a stale
      // bestmove never arrived; reset search flags so the next position recovers cleanly.
      this.engineSearching = false;
      this.stopping = false;
      throw err;
    }

    // Check if superseded or aborted while waiting for readyok
    if (searchId !== this.latestSearchId || options.signal?.aborted) {
      throw createAbortError('Search superseded during sync barrier');
    }

    const multiPv = Math.max(1, Math.min(options.searchMoves?.length || 10, Math.round(options.multiPv)));
    if (multiPv !== this.currentMultiPv) {
      this.transport.send(`setoption name MultiPV value ${multiPv}`);
      this.currentMultiPv = multiPv;
      await this.waitForReadyOk();
      if (searchId !== this.latestSearchId || options.signal?.aborted) {
        throw createAbortError('Search superseded during MultiPV setup');
      }
    }

    return new Promise<UciAnalysisResult>((resolve, reject) => {
      const startedAt = Date.now();
      const byDepth = new Map<number, Map<string, UciCandidateLine>>();
      const byUci = new Map<string, UciCandidateLine>();

      const safetyTimeout = setTimeout(() => {
        if (this.activeJob?.searchId === searchId) {
          this.activeJob = null;
          this.acceptingInfo = false;
          cleanup();
          reject(new Error('Stockfish search timed out'));
          this.requestStop();
        }
      }, Math.max(options.movetimeMs + 1200, 2500));

      const onAbort = () => {
        if (this.activeJob?.searchId !== searchId) return;
        this.activeJob = null;
        this.acceptingInfo = false;
        cleanup();
        this.requestStop();
        reject(createAbortError('Search aborted'));
      };

      const cleanup = () => {
        clearTimeout(safetyTimeout);
        options.signal?.removeEventListener('abort', onAbort);
      };

      options.signal?.addEventListener('abort', onAbort, { once: true });

      this.activeJob = {
        searchId,
        requestedMultiPv: multiPv,
        byDepth,
        byUci,
        bestDepth: 0,
        startedAt,
        resolve,
        reject,
        cleanup,
      };
      this.acceptingInfo = true;
      this.engineSearching = true;

      this.transport.send(`position fen ${fen}`);
      const parts = ['go'];
      if (typeof options.depth === 'number' && options.depth > 0) {
        parts.push('depth', String(Math.round(options.depth)));
      }
      if (options.movetimeMs > 0) {
        parts.push('movetime', String(Math.max(20, Math.round(options.movetimeMs))));
      }
      if (options.searchMoves && options.searchMoves.length > 0) {
        parts.push('searchmoves', ...options.searchMoves);
      }
      this.transport.send(parts.join(' '));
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
      // UCI guarantees 1:1 FIFO matching between `isready` and `readyok`.
      // Resolve ONLY the oldest waiter so concurrent barriers never release early!
      const nextWaiter = this.readyWaiters.shift();
      nextWaiter?.();
      return;
    }

    if (line.startsWith('bestmove ')) {
      this.engineSearching = false;
      this.stopping = false;
      for (const done of this.stoppedWaiters.splice(0)) done();
      if (!this.acceptingInfo || !this.activeJob) {
        // Stale bestmove from an earlier cancelled search — discard cleanly!
        return;
      }

      const job = this.activeJob;
      if (job.searchId !== this.latestSearchId) {
        return;
      }

      this.activeJob = null;
      this.acceptingInfo = false;
      job.cleanup();

      const bestMove = parseBestMoveLine(line);

      // Select lines from the deepest completed MultiPV depth and overlay any exact
      // deeper lines, strictly discarding stale shallow-depth moves that were later
      // refuted and dropped out of Stockfish's MultiPV (e.g., depth-1 hallucinations).
      const depthsDesc = Array.from(job.byDepth.keys()).sort((a, b) => b - a);
      let maxExactCount = 0;
      for (const d of depthsDesc) {
        let exactCount = 0;
        for (const cand of job.byDepth.get(d)!.values()) {
          if (cand.bound === 'exact') exactCount += 1;
        }
        if (exactCount > maxExactCount) maxExactCount = exactCount;
      }

      let finalCandidates: UciCandidateLine[];
      if (depthsDesc.length > 0 && maxExactCount > 0) {
        const targetCount = Math.min(job.requestedMultiPv, maxExactCount);
        let completedDepth = depthsDesc[depthsDesc.length - 1];
        for (const d of depthsDesc) {
          let exactCount = 0;
          for (const cand of job.byDepth.get(d)!.values()) {
            if (cand.bound === 'exact') exactCount += 1;
          }
          if (exactCount >= targetCount) {
            completedDepth = d;
            break;
          }
        }

        const merged = new Map<string, UciCandidateLine>();
        // Start with exact lines from the deepest completed MultiPV sweep
        const completedMap = job.byDepth.get(completedDepth)!;
        for (const cand of completedMap.values()) {
          if (cand.bound === 'exact') {
            merged.set(cand.uci, cand);
          }
        }
        // Overlay fresher exact lines from any partial deeper sweeps (depth > completedDepth)
        const deeperAsc = depthsDesc.filter((d) => d > completedDepth).sort((a, b) => a - b);
        for (const d of deeperAsc) {
          for (const cand of job.byDepth.get(d)!.values()) {
            if (cand.bound === 'exact') {
              merged.set(cand.uci, cand);
            }
          }
        }
        // Ensure UCI's final `bestmove` is always retained if it was emitted at >= completedDepth
        if (bestMove && !merged.has(bestMove)) {
          const bmLine = job.byUci.get(bestMove);
          if (bmLine && bmLine.depth >= completedDepth) {
            merged.set(bestMove, bmLine);
          }
        }
        finalCandidates = Array.from(merged.values());
      } else {
        finalCandidates = Array.from(job.byUci.values());
      }

      const sorted = finalCandidates.sort((a, b) => {
        if (b.moverCp !== a.moverCp) return b.moverCp - a.moverCp;
        if (b.depth !== a.depth) return b.depth - a.depth;
        return a.multipv - b.multipv;
      });

      job.resolve({
        bestMove: bestMove ?? sorted[0]?.uci ?? null,
        lines: sorted,
        depth: job.bestDepth,
        elapsedMs: Date.now() - job.startedAt,
        searchId: job.searchId,
      });
      return;
    }

    if (!this.acceptingInfo || !this.activeJob || this.activeJob.searchId !== this.latestSearchId) {
      // Stale info line from an earlier position — discard cleanly!
      return;
    }

    if (line.startsWith('info ')) {
      const parsed = parseUciInfoLine(line);
      if (!parsed) return;

      const existing = this.activeJob.byUci.get(parsed.uci);
      const isExact = parsed.bound === 'exact';
      const existingIsExact = existing?.bound === 'exact';

      // Track per-depth MultiPV snapshot (preferring exact scores over aspiration bounds)
      let depthMap = this.activeJob.byDepth.get(parsed.depth);
      if (!depthMap) {
        depthMap = new Map<string, UciCandidateLine>();
        this.activeJob.byDepth.set(parsed.depth, depthMap);
      }
      const prevAtDepth = depthMap.get(parsed.uci);
      if (!prevAtDepth || isExact || prevAtDepth.bound !== 'exact') {
        depthMap.set(parsed.uci, parsed);
      }

      // Prefer exact scores over aspiration-window bounds, and deeper searches over shallower ones
      const shouldReplace =
        !existing ||
        (isExact && (!existingIsExact || parsed.depth >= existing.depth)) ||
        (!isExact && !existingIsExact && parsed.depth >= existing.depth);

      if (shouldReplace) {
        this.activeJob.byUci.set(parsed.uci, parsed);
        if (parsed.depth > this.activeJob.bestDepth) {
          this.activeJob.bestDepth = parsed.depth;
        }
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = createAbortError('Engine disposed');
    for (const queue of [this.readyWaiters, this.uciOkWaiters, this.stoppedWaiters]) {
      for (const done of queue.splice(0)) done(error);
    }
    this.latestSearchId += 1;
    this.acceptingInfo = false;
    this.engineSearching = false;
    if (this.activeJob) {
      const job = this.activeJob;
      this.activeJob = null;
      job.cleanup();
      job.reject(createAbortError('Engine disposed'));
    }
    try { this.transport.send('quit'); } catch { /* Already failed during boot. */ }
    this.unsubscribe?.();
    this.transport.dispose?.();
    this.ready = false;
  }
}
