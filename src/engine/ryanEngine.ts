import { Chess } from 'chess.js';
import { getPlyFromFen, getTurnFromFen, sanitizeFenForMaia, uciToParts } from './fen';
import { lookupOpeningBook } from './openingBook';
import { selectMove } from './selector';
import { isAbortError } from './stockfishParser';
import { CognitiveTimer, computePolicyEntropy } from './timing';
import type {
  EngineConfig,
  EngineSuggestion,
  HumanPolicyResult,
  IHumanPolicyModel,
  IUciEngine,
  UciAnalysisResult,
} from './types';

export interface SuggestOptions {
  /** Square of opponent's previous move target (for fast recapture detection in timing) */
  lastMoveToSquare?: string | null;
  /** Optional clock remaining seconds (for Node.js official bot integration) */
  remainingSeconds?: number;
  /** Optional deterministic RNG for unit testing */
  rng?: () => number;
  /** External AbortSignal for instant deviation cancellation */
  signal?: AbortSignal;
}

/**
 * Top-level 4-Stage Human-Like Chess Engine Controller.
 *
 * Strictly decoupled: ZERO React, DOM, or Tauri imports.
 * Drop `src/engine/` straight into a Node.js Lichess/Chess.com official bot by
 * passing `Maia2OnnxPolicyModel` (`onnxruntime-node`) + `StockfishUciController` (Node transport).
 */
export class RyanEngineController {
  private policyModel: IHumanPolicyModel;
  private uciEngine: IUciEngine;
  public readonly timer: CognitiveTimer;
  private activeAbort: AbortController | null = null;

  constructor(options: {
    policyModel: IHumanPolicyModel;
    uciEngine: IUciEngine;
    timer?: CognitiveTimer;
  }) {
    this.policyModel = options.policyModel;
    this.uciEngine = options.uciEngine;
    this.timer = options.timer ?? new CognitiveTimer();
  }

  public setPolicyModel(model: IHumanPolicyModel): void {
    this.policyModel = model;
  }

  public setUciEngine(engine: IUciEngine): void {
    this.uciEngine = engine;
  }

  public getPolicyModel(): IHumanPolicyModel {
    return this.policyModel;
  }

  public getUciEngine(): IUciEngine {
    return this.uciEngine;
  }

  /**
   * Pre-warm both local engines so move suggestions never wait on cold boot.
   */
  public async warmup(): Promise<void> {
    await Promise.all([this.policyModel.warmup(), this.uciEngine.warmup()]);
  }

  /**
   * Immediately cancel any in-flight Stockfish search and Maia-2 suggestion job
   * (used on PC deviation recovery, undo, or new game).
   */
  public cancelActiveSearch(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.uciEngine.stop();
  }

  public resetGame(): void {
    this.cancelActiveSearch();
    this.timer.reset();
  }

  /**
   * Run the full 4-Stage pipeline for `rawFen`:
   * - Stage 1: Human Opening Book (plies 1–10, 0ms instant hit; exits immediately on off-book moves)
   * - Stage 2: Maia-2 Elo-conditioned Policy (SelfElo, OppoElo)
   * - Stage 3: Stockfish Tactical Guardrail, Sub-1000 Punisher & Human-Weighted Best Selection
   * - Stage 4: Cognitive Pacing Model (log-normal + inverted U-curve + AR(1) + entropy)
   */
  public async suggestMove(
    rawFen: string,
    config: EngineConfig,
    options: SuggestOptions = {}
  ): Promise<EngineSuggestion | null> {
    const startedAt = Date.now();
    const cleanedFen = sanitizeFenForMaia(rawFen);
    const chess = new Chess(cleanedFen);

    if (chess.isGameOver()) {
      return null;
    }

    const legalMoves = chess.moves({ verbose: true });
    if (legalMoves.length === 0) {
      return null;
    }

    // Cancel any previous running request so stale results never overwrite live state
    this.cancelActiveSearch();
    const jobAbort = new AbortController();
    this.activeAbort = jobAbort;

    const onExternalAbort = () => jobAbort.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const turn = getTurnFromFen(cleanedFen);
    const ply = getPlyFromFen(cleanedFen);
    const signToWhite = turn === 'w' ? 1 : -1;

    try {
      // --- STAGE 1: Human Opening Book (Plies 1–10) ---
      // Skipped when user selects Max Stockfish (Debug)
      if (config.mode !== 'max-stockfish') {
        const bookHit = lookupOpeningBook(
          cleanedFen,
          config.persona,
          config.bracket,
          options.rng
        );
        if (bookHit) {
          const { from, to, promotion } = uciToParts(bookHit.uci);
          const timing = this.timer.estimate({
            ply,
            legalMoveCount: legalMoves.length,
            maiaEntropyBits: computePolicyEntropy(
              bookHit.topCandidates.map((c) => ({ probability: c.maiaProb }))
            ),
            topMaiaProb: bookHit.probability,
            isBookMove: true,
            isRecapture: false,
            isForcedMateIn1: false,
            lowTimeMode: config.lowTimeMode,
            remainingSeconds: options.remainingSeconds,
          });

          return {
            fen: cleanedFen,
            uci: bookHit.uci,
            san: bookHit.san,
            from,
            to,
            promotion,
            evalWhiteCp: 15,
            evalWhiteMate: null,
            cpl: 0,
            maiaProb: bookHit.probability,
            maiaIsFallback: this.policyModel.isFallback,
            reason: 'book',
            topCandidates: bookHit.topCandidates,
            expectedReply: bookHit.expectedReply,
            timing,
            computeMs: Math.max(1, Date.now() - startedAt),
          };
        }
      }

      // --- STAGE 2 & STAGE 3 PARALLEL BUDGET ---
      // Normal 5+0 Blitz: Maia-2 (~40–80ms) + Stockfish movetime 220ms (MultiPV 5) -> ~300ms
      // Low-Time Scramble (<45s): Maia-2 + Stockfish movetime 60ms (MultiPV 3) -> <120ms
      const movetimeMs = config.lowTimeMode ? 60 : 220;
      const multiPv = config.lowTimeMode ? 3 : 5;

      const needStockfish = config.mode !== 'pure-maia';

      const policyPromise: Promise<HumanPolicyResult> = this.policyModel.predict(
        cleanedFen,
        config.selfElo,
        config.oppoElo
      );

      const uciPromise: Promise<UciAnalysisResult | null> = needStockfish
        ? this.uciEngine.analyze(cleanedFen, {
            movetimeMs,
            multiPv,
            signal: jobAbort.signal,
          })
        : Promise.resolve(null);

      const [policy, uci] = await Promise.all([policyPromise, uciPromise]);

      if (jobAbort.signal.aborted) {
        return null;
      }

      // --- STAGE 3: Selection ---
      const selected = selectMove({
        fen: cleanedFen,
        config,
        policy,
        uci,
        rng: options.rng,
      });

      const { from, to, promotion } = uciToParts(selected.uci);

      // Compute opponent's single most likely human reply via Maia-2 (swapped Elos)
      let expectedReply: EngineSuggestion['expectedReply'] = null;
      try {
        const afterChess = new Chess(cleanedFen);
        const applied = afterChess.move({ from, to, promotion });
        if (applied && !afterChess.isGameOver() && !jobAbort.signal.aborted) {
          const replyFen = afterChess.fen();
          // Fast check if reply is already covered in the opening book, else query Maia-2
          const replyPred = await this.policyModel.predict(
            replyFen,
            config.oppoElo,
            config.selfElo
          );
          if (!jobAbort.signal.aborted && replyPred.moves.length > 0) {
            const topReply = replyPred.moves[0];
            expectedReply = {
              uci: topReply.uci,
              san: topReply.san,
              from: topReply.uci.slice(0, 2),
              to: topReply.uci.slice(2, 4),
              probability: topReply.probability,
            };
          }
        }
      } catch {
        // Expected reply ghost arrow is optional; ignore non-critical errors
        expectedReply = null;
      }

      if (jobAbort.signal.aborted) {
        return null;
      }

      // --- STAGE 4: Cognitive Pacing Model ---
      const entropyBits = computePolicyEntropy(policy.moves);
      const topMaiaProb = policy.moves[0]?.probability ?? selected.maiaProb;
      const chosenMoveObj = legalMoves.find(
        (m) => m.from + m.to + (m.promotion ?? '') === selected.uci
      );
      const isRecapture = Boolean(
        chosenMoveObj?.captured &&
          options.lastMoveToSquare &&
          chosenMoveObj.to === options.lastMoveToSquare
      );
      const isForcedMateIn1 = selected.mate === 1 || Boolean(selected.san.includes('#'));

      const timing = this.timer.estimate({
        ply,
        legalMoveCount: legalMoves.length,
        maiaEntropyBits: entropyBits,
        topMaiaProb,
        isBookMove: false,
        isRecapture,
        isForcedMateIn1,
        lowTimeMode: config.lowTimeMode,
        remainingSeconds: options.remainingSeconds,
      });

      const evalWhiteCp = Math.round(selected.bestCp * signToWhite);
      const evalWhiteMate =
        selected.bestMate !== null ? selected.bestMate * signToWhite : null;

      return {
        fen: cleanedFen,
        uci: selected.uci,
        san: selected.san,
        from,
        to,
        promotion,
        evalWhiteCp,
        evalWhiteMate,
        cpl: Math.round(selected.cpl),
        maiaProb: selected.maiaProb,
        maiaIsFallback: policy.isFallback,
        reason: selected.reason,
        topCandidates: selected.topCandidates,
        expectedReply,
        timing,
        computeMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (err) {
      if (isAbortError(err)) {
        return null;
      }
      if (jobAbort.signal.aborted) {
        return null;
      }
      throw err;
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbort === jobAbort) {
        this.activeAbort = null;
      }
    }
  }
}
