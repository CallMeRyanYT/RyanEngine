import { activeOutcome } from './outcomes';
import { Chess } from 'chess.js';
import { getPlyFromFen, getTurnFromFen, sanitizeFenForMaia, uciToParts } from './fen';
import { lookupOpeningBook } from './openingBook';
import { allowsCleanQueenHangIn1Ply, selectMove } from './selector';
import { isAbortError } from './stockfishParser';
import { CognitiveTimer, computePolicyEntropy, computeTacticalTension } from './timing';
import type {
  EngineConfig,
  EngineSuggestion,
  GameImperfectionState,
  TelemetryEntry,
  HumanPolicyResult,
  IHumanPolicyModel,
  IUciEngine,
  SelectionReason,
  SafeBlunderBudget,
  UciAnalysisResult,
  UciCandidateLine,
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
  /** Real per-game ply count tracked by Live Sync (overrides FEN fullmove=1 from DOM scrapers) */
  plyOverride?: number;
  /**
   * When true (interactive boards), do NOT increment `safeBlundersMade` / clear `armedBlunder`
   * until the board confirms the suggested move was actually played via `commitPlayedSuggestion`.
   */
  deferStateCommit?: boolean;
  positionHistory?: readonly string[];
}

/**
 * Top-level 4-Stage Human-Like Chess Engine Controller.
 *
 * Strictly decoupled: ZERO React, DOM, or Tauri imports.
 * Drop `src/engine/` straight into a Node.js Lichess/Chess.com official bot by
 * passing `Maia2OnnxPolicyModel` (`onnxruntime-node`) + `StockfishUciController` (Node transport).
 */
function createInitialGameState(): GameImperfectionState {
  return {
    minorMistakesMade: 0,
    movesSinceLastMistake: 5,
    consecutiveTop1Streak: 0,
    consecutiveTop3Streak: 0,
    consecutiveZeroCpl: 0,
    scoredPlies: 0,
    top1Hits: 0,
    top3Hits: 0,
    cumulativeCpl: 0,
    governorActive: false,
    safeBlundersMade: 0,
    movesSinceLastBlunder: 8,
    armedBlunder: false,
    closeLossSlipsMade: 0,
    movesSinceCloseLossSlip: 4,
    engineMovesPlayed: 0,
    totalCpl: 0,
    avgCPL: 0,
    criticalPositionsSeen: 0,
    criticalTopHits: 0,
    sfTop1Matches: 0,
    sfTop3Matches: 0,
  };
}

export class RyanEngineController {
  private policyModel: IHumanPolicyModel;
  private uciEngine: IUciEngine;
  public readonly timer: CognitiveTimer;
  private activeAbort: AbortController | null = null;
  private rearmPending = false;
  private gameState: GameImperfectionState = createInitialGameState();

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

  public resetGame(history: readonly TelemetryEntry[] = [], beforeUndo?: TelemetryEntry['blunderStateBefore']): void {
    this.rearmPending = false;
    this.cancelActiveSearch();
    this.timer.reset();
    this.gameState = createInitialGameState();
    for (const entry of history) {
      if (entry.source !== "engine" || !entry.reason || entry.reason === "book") continue;
      this.recordSelectionIntoGameState(
        entry.cpl ?? 0, Boolean(entry.isCriticalPosition), Boolean(entry.matchedSfTop1),
        Boolean(entry.matchedSfTop3), Boolean(entry.isSafeBlunder), entry.reason,
        false, 1, Boolean(entry.isObviousRecapture)
      );
    }
    // A fresh batch can start mid-game, so lifetime telemetry totals alone cannot restore it.
    if (beforeUndo) Object.assign(this.gameState, beforeUndo);
  }

  public getGameImperfectionState(): GameImperfectionState {
    return { ...this.gameState };
  }

  public setArmedBlunder(armed: boolean): void {
    this.rearmPending = false;
    this.gameState.armedBlunder = armed;
  }

  /** The first press at the limit asks for confirmation. Only a second press refills. */
  public toggleBlunderBatch(budget: SafeBlunderBudget): 'confirm' | 'armed' | 'disarmed' {
    if (this.gameState.safeBlundersMade >= budget) {
      if (!this.rearmPending) {
        this.rearmPending = true;
        return 'confirm';
      }
      this.gameState.safeBlundersMade = 0;
      this.setArmedBlunder(true);
    } else {
      this.setArmedBlunder(!this.gameState.armedBlunder);
    }
    return this.gameState.armedBlunder ? 'armed' : 'disarmed';
  }

  public isArmedBlunder(): boolean {
    return this.gameState.armedBlunder;
  }

  /**
   * Commit a previously suggested engine move into per-game imperfection / Safe Blunder state
   * (called by Live Sync as soon as the synced PC/Phone board reflects that the move was played).
   */
  public commitPlayedSuggestion(
    sug: Pick<
      EngineSuggestion,
      | 'cpl'
      | 'isCriticalPosition'
      | 'matchedSfTop1'
      | 'matchedSfTop3'
      | 'isSafeBlunder'
      | 'isObviousRecapture'
      | 'reason'
      | 'evalMoverCp'
      | 'postMoveWhiteCp'
      | 'fen'
    > & { critGapCp?: number },
    budget: SafeBlunderBudget = 1
  ): void {
    if (sug.reason === 'book') return;
    const turn = getTurnFromFen(sug.fen);
    const chosenMoverCp = (sug.postMoveWhiteCp ?? 0) * (turn === 'w' ? 1 : -1);
    const isCloseLossSlip =
      sug.reason === 'close-loss-drift' && sug.cpl >= 80 && chosenMoverCp <= -120;
    this.recordSelectionIntoGameState(
      sug.cpl,
      sug.isCriticalPosition,
      sug.matchedSfTop1,
      sug.matchedSfTop3,
      sug.isSafeBlunder,
      sug.reason,
      isCloseLossSlip,
      budget,
      Boolean(sug.isObviousRecapture),
      Math.abs(sug.evalMoverCp) <= 20 && (sug.critGapCp ?? 0) <= 8
    );
  }

  /**
   * Advance move cooldown counters when the user plays their own move in Live Sync
   * (never resets or consumes Safe Blunder budget or armed state).
   */
  public recordExternalMove(): void {
    this.gameState.movesSinceLastBlunder += 1;
    this.gameState.movesSinceLastMistake += 1;
    this.gameState.movesSinceCloseLossSlip = (this.gameState.movesSinceCloseLossSlip ?? 4) + 1;
    this.gameState.consecutiveTop1Streak = 0;
    this.gameState.consecutiveTop3Streak = 0;
    this.gameState.consecutiveZeroCpl = 0;
  }

  private recordSelectionIntoGameState(
    cpl: number,
    isCriticalPosition: boolean,
    matchedSfTop1: boolean,
    matchedSfTop3: boolean,
    isSafeBlunder: boolean,
    reason: SelectionReason,
    isCloseLossSlip = false,
    budget: SafeBlunderBudget = 1,
    isObviousRecapture = false,
    isFlatZeroDraw = false
  ): void {
    this.gameState.engineMovesPlayed += 1;
    this.gameState.totalCpl += cpl;
    this.gameState.avgCPL = this.gameState.totalCpl / this.gameState.engineMovesPlayed;

    if (isCloseLossSlip) {
      this.gameState.closeLossSlipsMade = (this.gameState.closeLossSlipsMade ?? 0) + 1;
      this.gameState.movesSinceCloseLossSlip = 0;
    } else {
      this.gameState.movesSinceCloseLossSlip = (this.gameState.movesSinceCloseLossSlip ?? 4) + 1;
    }

    if (isSafeBlunder) {
      this.gameState.safeBlundersMade += 1;
      this.gameState.movesSinceLastBlunder = 0;
      if (this.gameState.safeBlundersMade >= budget) this.setArmedBlunder(false);
      this.gameState.minorMistakesMade += 1;
      this.gameState.movesSinceLastMistake = 0;
    } else {
      this.gameState.movesSinceLastBlunder += 1;
      if (cpl >= 100) {
        this.gameState.minorMistakesMade += 1;
        this.gameState.movesSinceLastMistake = 0;
      } else {
        this.gameState.movesSinceLastMistake += 1;
      }
    }

    if (isCriticalPosition) {
      this.gameState.criticalPositionsSeen += 1;
      if (matchedSfTop1) {
        this.gameState.criticalTopHits += 1;
      }
    }

    const isExcludedFromSmoothness =
      reason === 'book' ||
      reason === 'forced' ||
      reason === 'punisher-mate' ||
      isObviousRecapture;
    const isForcedChoice =
      isExcludedFromSmoothness ||
      reason === 'punisher-blunder' ||
      reason === 'blunder-guard-fallback';

    if (!isExcludedFromSmoothness) {
      const nextScored = (this.gameState.scoredPlies ?? 0) + 1;
      const nextTop1Hits = (this.gameState.top1Hits ?? 0) + (matchedSfTop1 ? 1 : 0);
      const nextTop3Hits = (this.gameState.top3Hits ?? 0) + (matchedSfTop3 ? 1 : 0);
      const nextCumCpl = (this.gameState.cumulativeCpl ?? 0) + cpl;
      this.gameState.scoredPlies = nextScored;
      this.gameState.top1Hits = nextTop1Hits;
      this.gameState.top3Hits = nextTop3Hits;
      this.gameState.cumulativeCpl = nextCumCpl;

      if (nextScored >= 3) {
        const rate1 = nextTop1Hits / nextScored;
        const rate3 = nextTop3Hits / nextScored;
        const avg = nextCumCpl / nextScored;
        if (rate1 > 0.42 || rate3 > 0.65 || avg < 35) {
          this.gameState.governorActive = true;
        } else if (
          this.gameState.governorActive &&
          rate1 <= 0.40 &&
          rate3 <= 0.62 &&
          avg >= 40
        ) {
          this.gameState.governorActive = false;
        }
      }

      if (cpl <= 10) {
        if (!isForcedChoice && !isFlatZeroDraw) {
          this.gameState.consecutiveZeroCpl = (this.gameState.consecutiveZeroCpl ?? 0) + 1;
        }
      } else {
        this.gameState.consecutiveZeroCpl = 0;
      }
    }

    if (matchedSfTop1) {
      this.gameState.sfTop1Matches += 1;
      if (!isForcedChoice) {
        this.gameState.consecutiveTop1Streak += 1;
      }
    } else {
      this.gameState.consecutiveTop1Streak = 0;
    }

    if (matchedSfTop3) {
      this.gameState.sfTop3Matches += 1;
      if (!isForcedChoice) {
        this.gameState.consecutiveTop3Streak =
          (this.gameState.consecutiveTop3Streak ?? 0) + 1;
      }
    } else {
      this.gameState.consecutiveTop3Streak = 0;
    }
  }

  /**
   * Run the full 4-Stage pipeline for `rawFen`:
   * - Stage 1: Human Opening Book (plies 1–10, 0ms instant hit; exits immediately on off-book moves)
   * - Stage 2: Stockfish-First Safe Pool (MultiPV 6 normal / MultiPV 5 scramble, strictly moverCp)
   *            in parallel with Maia-2 Elo-conditioned Policy (SelfElo, OppoElo)
   * - Stage 3: Hard Blunder Veto (cpDrop <= maxCpDrop) -> Maia Human Ranking inside safe pool
   *            (or Stockfish MultiPV Human-Gap Sampling if Maia ONNX is unavailable)
   * - Stage 4: Cognitive Pacing Model (log-normal + inverted U-curve + AR(1) + entropy)
   */
  public async suggestMove(
    rawFen: string,
    config: EngineConfig,
    options: SuggestOptions = {}
  ): Promise<EngineSuggestion | null> {
    if (options.signal?.aborted) return null;
    this.cancelActiveSearch();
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

    const jobAbort = new AbortController();
    this.activeAbort = jobAbort;

    const onExternalAbort = () => jobAbort.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const turn = getTurnFromFen(cleanedFen);
    const ply = Math.max(getPlyFromFen(cleanedFen), options.plyOverride ?? 0);
    const tacticalTension = computeTacticalTension(chess, legalMoves);
    // ONLY used to convert side-to-move `moverCp` to UI Eval Bar `whiteCp`!
    const signToWhite = turn === 'w' ? 1 : -1;

    try {
      // --- STAGE 1: Human Opening Book (Plies 1–10) ---
      // An explicit arm should evaluate this position even when a book move exists.
      const outcome = activeOutcome(config);
      const fullLoss = outcome === 'full-loss';
      const canBlunder = config.mode === 'human-weighted' && config.safeBlundersEnabled &&
        outcome === 'normal' && !config.lowTimeMode &&
        this.gameState.safeBlundersMade < config.safeBlunderBudget;
      const armed = canBlunder && this.gameState.armedBlunder;
      if (config.mode !== 'max-stockfish' && !armed && (!fullLoss || ply < 12)) {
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
            fullLoss,
            isRecapture: false,
            isForcedMateIn1: false,
            lowTimeMode: config.lowTimeMode,
            remainingSeconds: options.remainingSeconds,
            critGapCp: 0,
            tacticalTension,
          });

          const evalWhiteCp = 15;
          const evalMoverCp = evalWhiteCp * signToWhite;

          return {
            fen: cleanedFen,
            uci: bookHit.uci,
            san: bookHit.san,
            from,
            to,
            promotion,
            evalMoverCp,
            evalMoverMate: null,
            evalWhiteCp,
            evalWhiteMate: null,
            postMoveWhiteCp: evalWhiteCp,
            postMoveWhiteMate: null,
            cpl: 0,
            isSafeBlunder: false,
            blunderGateStatus: config.safeBlundersEnabled
              ? 'Skipped: opening book'
              : 'Off (enable in Settings)',
            closeLossPhase:
              outcome !== 'normal' ? 'opening' : 'off',
            smoothnessIntervention: null,
            isObviousRecapture: false,
            isCriticalPosition: false,
            matchedSfTop1: true,
            matchedSfTop3: true,
            critGapCp: 0,
            tacticalTension,
            maiaProb: bookHit.probability,
            maiaIsFallback: this.policyModel.isFallback,
            reason: 'book',
            topCandidates: bookHit.topCandidates,
            pvUci: bookHit.expectedReply ? [bookHit.expectedReply.uci] : [],
            expectedReply: bookHit.expectedReply,
            timing,
            computeMs: Math.max(1, Date.now() - startedAt),
          };
        }
      }

      // --- STAGE 2: Parallel Stockfish MultiPV (Mover-Perspective) + Maia-2 Policy ---
      // Normal 5+0 Blitz: Stockfish movetime 220ms (MultiPV 8) + Maia-2 (~40–80ms) -> ~300ms
      // Low-Time Scramble (<45s): Stockfish movetime 60ms (MultiPV 4) + Maia-2 -> <120ms
      // Max Stockfish (Debug): Untouched MultiPV 1, movetime 600ms, skips Maia-2 completely!
      const isMaxStockfish = config.mode === 'max-stockfish';
      const movetimeMs = isMaxStockfish ? 600 : config.lowTimeMode ? 60 : 220;
      const multiPv = Math.min(
        legalMoves.length,
        isMaxStockfish ? 1 : config.lowTimeMode ? 4 : 8
      );

      // Even if user chose pure-maia, if Maia ONNX is missing we MUST run Stockfish
      const needStockfish = config.mode !== 'pure-maia' || this.policyModel.isFallback;

      // Start the UCI request before ONNX enters synchronous WASM inference.
      const uciPromise: Promise<UciAnalysisResult | null> = needStockfish
        ? this.uciEngine.analyze(cleanedFen, {
            movetimeMs,
            multiPv,
            signal: jobAbort.signal,
          })
        : Promise.resolve(null);

      const policyPromise: Promise<HumanPolicyResult> = isMaxStockfish
        ? Promise.resolve({
            moves: [],
            winProbability: 0.5,
            modelName: 'Skipped (Max Stockfish)',
            isFallback: false,
            inferenceMs: 0,
          })
        : this.policyModel.predict(cleanedFen, config.selfElo, config.oppoElo);

      const [policy, uci] = await Promise.all([policyPromise, uciPromise]);

      if (jobAbort.signal.aborted) {
        return null;
      }

      // If policy unexpectedly fell back during predict while Pure Maia skipped Stockfish, run Stockfish now!
      let finalUci = uci;
      if (policy.isFallback && !finalUci) {
        finalUci = await this.uciEngine.analyze(cleanedFen, {
          movetimeMs,
          multiPv,
          signal: jobAbort.signal,
        });
        if (jobAbort.signal.aborted) {
          return null;
        }
      }

      // --- STAGE 2B: Candidate Discovery (`searchmoves` on Maia top-6) ---
      // Score missing Maia-2 top-6 human candidates via Stockfish `searchmoves` when:
      // 1. Safe Blunder or Close Loss Mode is active, OR
      // 2. Anti-Spike Streak Breaker, No-Unusual-#1, or Rolling Top-3 Governor needs wider human candidates
      //    (never runs in Low Time mode so scramble latency stays <= 120ms!).
      let extraBlunderLines: UciCandidateLine[] | undefined;
      const canProbeCloseLoss =
        config.mode === 'human-weighted' &&
        outcome === 'close-loss' &&
        !policy.isFallback &&
        finalUci &&
        finalUci.lines.length > 0 &&
        ply >= 13;
      const canProbeSafeBlunder =
        canBlunder && !policy.isFallback && finalUci && finalUci.lines.length > 0 &&
        (armed || (ply >= 20 && this.gameState.movesSinceLastBlunder >= 8));

      const topLineEarly = finalUci?.lines[0] ?? null;
      const topMoveObjEarly = topLineEarly
        ? legalMoves.find((m) => m.from + m.to + (m.promotion ?? '') === topLineEarly.uci)
        : null;
      const topMaiaProbEarly = topLineEarly
        ? policy.moves.find((m) => m.uci === topLineEarly.uci)?.probability ?? 0
        : 1;
      const scoredPliesNow = this.gameState.scoredPlies ?? 0;
      const rollingTop1Now = scoredPliesNow > 0 ? (this.gameState.top1Hits ?? 0) / scoredPliesNow : 0;
      const rollingTop3Now = scoredPliesNow > 0 ? (this.gameState.top3Hits ?? 0) / scoredPliesNow : 0;
      const rollingAcplNow = scoredPliesNow > 0 ? (this.gameState.cumulativeCpl ?? 0) / scoredPliesNow : 50;
      const governorProbeNeeded =
        scoredPliesNow >= 3 &&
        (rollingTop1Now > 0.42 ||
          rollingTop3Now > 0.65 ||
          rollingAcplNow < 35 ||
          (Boolean(this.gameState.governorActive) &&
            (rollingTop1Now > 0.40 || rollingTop3Now > 0.62 || rollingAcplNow < 40)));
      const streakProbeNeeded =
        this.gameState.consecutiveTop1Streak >= 2 || (this.gameState.consecutiveZeroCpl ?? 0) >= 4;
      const unusualTop1ProbeNeeded = Boolean(
        topMoveObjEarly &&
          !topMoveObjEarly.captured &&
          !topMoveObjEarly.promotion &&
          !topMoveObjEarly.san.includes('+') &&
          !topMoveObjEarly.san.includes('#') &&
          !chess.inCheck() &&
          topMaiaProbEarly < 0.12
      );
      // In Normal Mode (non-Low-Time), ALWAYS ensure Maia-2's top 6 human moves are scored by Stockfish
      // alongside MultiPV 8 so natural #4-#8 moves are always visible to the selector.
      const canProbeSmoothness = Boolean(
        config.mode === 'human-weighted' &&
          outcome === 'normal' &&
          config.imperfectionLevel !== 'off' &&
          !config.lowTimeMode &&
          !policy.isFallback &&
          finalUci &&
          finalUci.lines.length > 0
      );

      if ((canProbeCloseLoss || canProbeSafeBlunder || canProbeSmoothness) && finalUci) {
        const topLine = finalUci.lines[0];
        const meetsPositionFloor =
          canProbeCloseLoss || canProbeSmoothness
            ? true
            : config.bracket === 'under-1000'
            ? topLine.moverCp >= -20
            : topLine.moverCp >= 50;
        const isNotTrivialMate = canProbeCloseLoss
          ? true
          : !(topLine.mate !== null && topLine.mate > 0 && topLine.mate <= 3);
        const minMaiaProbe =
          (this.gameState.consecutiveZeroCpl ?? 0) >= 4
            ? 0.005
            : canProbeCloseLoss
            ? 0.015
            : armed
            ? 0.025
            : canProbeSafeBlunder || unusualTop1ProbeNeeded || streakProbeNeeded || governorProbeNeeded
            ? 0.03
            : 0.04;
        const maxProbeCount = canProbeCloseLoss
          ? 12
          : armed || unusualTop1ProbeNeeded || streakProbeNeeded
          ? 10
          : governorProbeNeeded
          ? 8
          : 6;
        if (meetsPositionFloor && isNotTrivialMate) {
          const alreadyScored = new Set(finalUci.lines.map((l) => l.uci));
          const maiaCandidatesToScan =
            canProbeCloseLoss || canProbeSafeBlunder || unusualTop1ProbeNeeded || streakProbeNeeded || governorProbeNeeded
              ? policy.moves
              : policy.moves.slice(0, 6);
          const missingMaiaTop6 = maiaCandidatesToScan
            .filter((m) => {
              const kingStep = canProbeCloseLoss && ply >= 22 && m.san.startsWith('K');
              return m.probability >= (kingStep ? 0.005 : minMaiaProbe) && !alreadyScored.has(m.uci);
            })
            .slice(0, maxProbeCount)
            .map((m) => m.uci);

          if (missingMaiaTop6.length > 0 && !jobAbort.signal.aborted) {
            try {
              const probeRes = await this.uciEngine.analyze(cleanedFen, {
                movetimeMs: canProbeSafeBlunder || canProbeCloseLoss ? 110 : 85,
                multiPv: missingMaiaTop6.length,
                searchMoves: missingMaiaTop6,
                signal: jobAbort.signal,
              });
              if (!jobAbort.signal.aborted && probeRes.lines.length > 0) {
                extraBlunderLines = probeRes.lines;
              }
            } catch (err) {
              if (isAbortError(err) || jobAbort.signal.aborted) {
                return null;
              }
            }
          }
        }
      }

      // The top MultiPV lines may all ignore an attacked queen, particularly
      // when Stockfish sees a forced loss. Score safe escapes before selecting.
      if (outcome === 'close-loss' && finalUci?.lines.length) {
        const legal = new Map(legalMoves.map(m => [m.from + m.to + (m.promotion ?? ''), m]));
        const scored = [...finalUci.lines, ...(extraBlunderLines ?? [])];
        const safe = (uci: string) => {
          const move = legal.get(uci);
          return move && !allowsCleanQueenHangIn1Ply(cleanedFen, move);
        };
        if (!scored.some(line => safe(line.uci))) {
          const searchMoves = [...legal.keys()].filter(safe);
          if (searchMoves.length) {
            const probe = await this.uciEngine.analyze(cleanedFen, {
              movetimeMs: 150, multiPv: Math.min(8, searchMoves.length), searchMoves, signal: jobAbort.signal,
            });
            if (jobAbort.signal.aborted) return null;
            extraBlunderLines = [...(extraBlunderLines ?? []), ...probe.lines];
          }
        }
      }

      if (fullLoss && finalUci?.lines.length && ply >= 12) {
        // Score Maia's likely moves separately. Probe the remaining legal set too:
        // MultiPV alone often omits every move satisfying the anti-comeback cap.
        const scored = new Set(finalUci.lines.map(l => l.uci));
        const legal = legalMoves.map(m => m.from + m.to + (m.promotion ?? ''));
        const likely = policy.moves.filter(m => m.probability >= 0.06 && legal.includes(m.uci))
          .sort((a, b) => b.probability - a.probability).slice(0, 8).map(m => m.uci);
        extraBlunderLines = [];
        for (const choices of [likely, legal]) {
          const searchMoves = choices.filter(m => !scored.has(m));
          if (!searchMoves.length) continue;
          const probe = await this.uciEngine.analyze(cleanedFen, {
            movetimeMs: Math.max(100, Math.min(320, searchMoves.length * 9)),
            multiPv: searchMoves.length, searchMoves, signal: jobAbort.signal,
          });
          if (jobAbort.signal.aborted) return null;
          for (const line of probe.lines) {
            if (!searchMoves.includes(line.uci)) continue;
            extraBlunderLines.push(line);
            scored.add(line.uci);
          }
        }
      }

      // --- STAGE 3: Stockfish-First Safe Pool + Controlled Human Imperfection + Safe Blunder Switch ---
      const selected = selectMove({
        fen: cleanedFen,
        config,
        policy,
        uci: finalUci,
        extraBlunderLines,
        lastMoveToSquare: options.lastMoveToSquare ?? null,
        gameState: this.gameState,
        positionHistory: options.positionHistory,
        plyOverride: ply,
        rng: options.rng,
      });

      const { from, to, promotion } = uciToParts(selected.uci);

      // Compute opponent's expected reply with 0ms extra latency whenever Stockfish PV[1]
      // is already available (avoiding a blocking second sequential ONNX inference after
      // every move!), falling back to Maia-2 only when Stockfish didn't run (e.g. Pure Maia).
      const extractSfPvReply = (): EngineSuggestion['expectedReply'] => {
        try {
          const chosenLine =
            finalUci?.lines.find((l) => l.uci === selected.uci) ?? finalUci?.lines[0];
          const pvPonder = chosenLine?.pv?.[1];
          if (pvPonder && pvPonder.length >= 4) {
            const afterChess = new Chess(cleanedFen);
            afterChess.move({ from, to, promotion });
            const pParts = uciToParts(pvPonder);
            const appliedReply = afterChess.move({
              from: pParts.from,
              to: pParts.to,
              promotion: pParts.promotion,
            });
            if (appliedReply) {
              return {
                uci: pvPonder,
                san: appliedReply.san,
                from: appliedReply.from,
                to: appliedReply.to,
                probability: 1,
              };
            }
          }
        } catch {
          return null;
        }
        return null;
      };

      let expectedReply: EngineSuggestion['expectedReply'] = extractSfPvReply();

      if (!expectedReply && !isMaxStockfish && !config.lowTimeMode && !policy.isFallback) {
        try {
          const afterChess = new Chess(cleanedFen);
          const applied = afterChess.move({ from, to, promotion });
          if (applied && !afterChess.isGameOver() && !jobAbort.signal.aborted) {
            const replyFen = afterChess.fen();
            const replyPred = await this.policyModel.predict(
              replyFen,
              config.oppoElo,
              config.selfElo
            );
            if (!jobAbort.signal.aborted && !replyPred.isFallback && replyPred.moves.length > 0) {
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
          expectedReply = null;
        }
      }

      if (jobAbort.signal.aborted) {
        return null;
      }

      const isCloseLossSlip =
        selected.reason === 'close-loss-drift' &&
        selected.cpl >= 80 &&
        selected.moverCp <= -120;

      if (!options.deferStateCommit) {
        this.recordSelectionIntoGameState(
          selected.cpl,
          selected.isCriticalPosition,
          selected.matchedSfTop1,
          selected.matchedSfTop3,
          selected.isSafeBlunder,
          selected.reason,
          isCloseLossSlip,
          config.safeBlunderBudget,
          selected.isObviousRecapture,
          Math.abs(selected.bestMoverCp) <= 20 && selected.critGapCp <= 8
        );
      }

      // --- STAGE 4: Cognitive Pacing Model ---
      const entropyBits = policy.isFallback
        ? computePolicyEntropy(
            selected.topCandidates.map((c) => ({ probability: c.weight }))
          )
        : computePolicyEntropy(policy.moves);
      const topMaiaProb = policy.isFallback
        ? selected.topCandidates[0]?.weight ?? 0.5
        : policy.moves[0]?.probability ?? selected.maiaProb;

      const chosenMoveObj = legalMoves.find(
        (m) => m.from + m.to + (m.promotion ?? '') === selected.uci
      );
      const isRecapture = Boolean(
        chosenMoveObj?.captured &&
          options.lastMoveToSquare &&
          chosenMoveObj.to === options.lastMoveToSquare
      );
      const isForcedMateIn1 = selected.mate === 1 || Boolean(selected.san.includes('#'));

      // Compute eval spread across Maia's top 3 human moves and count of close branching candidates
      // for complexity-coupled CognitiveTimer pacing (obvious 1.2–3s, standard 4–9s, complex 13–24s).
      const scoredCpByUci = new Map<string, number>();
      const clampCpForSpread = (line: UciCandidateLine): number => {
        if (line.mate !== null) return line.mate > 0 ? 1000 : -1000;
        return Math.max(-1000, Math.min(1000, line.moverCp));
      };
      for (const l of finalUci?.lines ?? []) {
        scoredCpByUci.set(l.uci, clampCpForSpread(l));
      }
      for (const l of extraBlunderLines ?? []) {
        if (!scoredCpByUci.has(l.uci)) {
          scoredCpByUci.set(l.uci, clampCpForSpread(l));
        }
      }
      let maiaTop3SpreadCp = 0;
      if (!policy.isFallback && policy.moves.length >= 2) {
        const top3MaiaScores = policy.moves
          .slice(0, 3)
          .map((m) => scoredCpByUci.get(m.uci))
          .filter((v): v is number => typeof v === 'number');
        if (top3MaiaScores.length >= 2) {
          maiaTop3SpreadCp = Math.round(
            Math.max(...top3MaiaScores) - Math.min(...top3MaiaScores)
          );
        }
      }
      const bestLineForClose = finalUci?.lines[0];
      let closeCandidateCount = 0;
      if (bestLineForClose && bestLineForClose.mate === null) {
        const policyProbByUci = new Map(policy.moves.map((m) => [m.uci, m.probability]));
        for (const l of finalUci?.lines ?? []) {
          if (l.mate !== null) continue;
          if (bestLineForClose.moverCp - l.moverCp <= 35) {
            if (policy.isFallback || (policyProbByUci.get(l.uci) ?? 0) >= 0.08) {
              closeCandidateCount += 1;
            }
          }
        }
      }

      const timing = this.timer.estimate({
        ply,
        legalMoveCount: legalMoves.length,
        maiaEntropyBits: entropyBits,
        topMaiaProb,
        isBookMove: false,
        fullLoss,
        isRecapture,
        isForcedMateIn1,
        lowTimeMode: config.lowTimeMode,
        remainingSeconds: options.remainingSeconds,
        critGapCp: isMaxStockfish ? undefined : selected.critGapCp,
        maiaTop3SpreadCp: isMaxStockfish ? undefined : maiaTop3SpreadCp,
        closeCandidateCount: isMaxStockfish ? undefined : closeCandidateCount,
        tacticalTension,
        isCloseLossSlip: selected.reason === 'close-loss-drift' && selected.cpl >= 80,
      });

      // Strict separation:
      // - evalMoverCp: ALWAYS positive for whoever is to move (used for engine logic & verification)
      // - evalWhiteCp: ONLY multiplied by -1 when turn === 'b' for the UI Eval Bar!
      const evalMoverCp = Math.round(selected.bestMoverCp);
      const evalMoverMate = selected.bestMate;
      const evalWhiteCp = Math.round(selected.bestMoverCp * signToWhite);
      const evalWhiteMate =
        selected.bestMate !== null ? selected.bestMate * signToWhite : null;
      const postMoveWhiteCp = Math.round(selected.moverCp * signToWhite);
      const postMoveWhiteMate =
        selected.mate !== null ? selected.mate * signToWhite : null;

      // Extract next 4-6 plies after the selected move from Stockfish PV for Post-Game Review
      const chosenLineForPv =
        finalUci?.lines.find((l) => l.uci === selected.uci) ??
        extraBlunderLines?.find((l) => l.uci === selected.uci) ??
        null;
      const pvAfterMove: string[] =
        chosenLineForPv && chosenLineForPv.pv.length > 1
          ? chosenLineForPv.pv.slice(1, 7)
          : expectedReply
          ? [expectedReply.uci]
          : [];

      return {
        fen: cleanedFen,
        uci: selected.uci,
        san: selected.san,
        from,
        to,
        promotion,
        evalMoverCp,
        evalMoverMate,
        evalWhiteCp,
        evalWhiteMate,
        postMoveWhiteCp,
        postMoveWhiteMate,
        cpl: Math.round(selected.cpl),
        isSafeBlunder: selected.isSafeBlunder,
        blunderGateStatus: selected.blunderGateStatus,
        closeLossPhase: selected.closeLossPhase,
        mateVision: selected.mateVision,
        smoothnessIntervention: selected.smoothnessIntervention,
        isObviousRecapture: selected.isObviousRecapture,
        isCriticalPosition: selected.isCriticalPosition,
        matchedSfTop1: selected.matchedSfTop1,
        matchedSfTop3: selected.matchedSfTop3,
        critGapCp: selected.critGapCp,
        tacticalTension,
        maiaProb: selected.maiaProb,
        maiaIsFallback: policy.isFallback,
        reason: selected.reason,
        topCandidates: selected.topCandidates,
        pvUci: pvAfterMove,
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

  /**
   * Read-only opponent threat / expected move estimator when it is currently the
   * opponent's turn. NEVER mutates `gameState` imperfection counters or Safe Blunder budget.
   */
  public async predictOpponentBestMove(
    rawFen: string,
    config: EngineConfig,
    options: Pick<SuggestOptions, 'signal'> = {}
  ): Promise<{
    fen: string;
    uci: string;
    san: string;
    from: string;
    to: string;
    probability: number;
    evalWhiteCp: number;
    evalWhiteMate: number | null;
    pvUci: string[];
  } | null> {
    const cleanedFen = sanitizeFenForMaia(rawFen);
    const chess = new Chess(cleanedFen);
    if (chess.isGameOver()) return null;
    const legalMoves = chess.moves({ verbose: true });
    if (legalMoves.length === 0) return null;

    this.cancelActiveSearch();
    const jobAbort = new AbortController();
    this.activeAbort = jobAbort;
    const onExternalAbort = () => jobAbort.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const turn = getTurnFromFen(cleanedFen);
    const signToWhite = turn === 'w' ? 1 : -1;

    try {
      const isMaxSf = config.mode === 'max-stockfish';
      const sfMovetime = config.lowTimeMode ? 55 : isMaxSf ? 200 : 110;

      const policyPromise: Promise<HumanPolicyResult | null> =
        isMaxSf || this.policyModel.isFallback
          ? Promise.resolve(null)
          : this.policyModel.predict(cleanedFen, config.oppoElo, config.selfElo).catch(() => null);

      const uciPromise = this.uciEngine
        .analyze(cleanedFen, {
          movetimeMs: sfMovetime,
          multiPv: 1,
          signal: jobAbort.signal,
        })
        .catch(() => null);

      const [policy, uci] = await Promise.all([policyPromise, uciPromise]);
      if (jobAbort.signal.aborted) return null;

      const sfTop = uci?.lines[0] ?? null;
      const evalWhiteCp = sfTop ? Math.round(sfTop.moverCp * signToWhite) : 0;
      const evalWhiteMate = sfTop && sfTop.mate !== null ? sfTop.mate * signToWhite : null;

      // In Max Stockfish or when Maia is unavailable, show Stockfish's #1 threat;
      // otherwise show Maia's top likely human move if legal (falling back to SF #1).
      const legalByUci = new Map(
        legalMoves.map((m) => [m.from + m.to + (m.promotion ?? ''), m])
      );

      if (!isMaxSf && policy && !policy.isFallback && policy.moves.length > 0) {
        const topHuman = policy.moves.find((m) => legalByUci.has(m.uci));
        if (topHuman) {
          const mv = legalByUci.get(topHuman.uci)!;
          return {
            fen: cleanedFen,
            uci: topHuman.uci,
            san: mv.san,
            from: mv.from,
            to: mv.to,
            probability: topHuman.probability,
            evalWhiteCp,
            evalWhiteMate,
            pvUci: sfTop && sfTop.uci === topHuman.uci ? sfTop.pv.slice(0, 6) : [topHuman.uci],
          };
        }
      }

      if (sfTop && legalByUci.has(sfTop.uci)) {
        const mv = legalByUci.get(sfTop.uci)!;
        return {
          fen: cleanedFen,
          uci: sfTop.uci,
          san: mv.san,
          from: mv.from,
          to: mv.to,
          probability: 1,
          evalWhiteCp,
          evalWhiteMate,
          pvUci: sfTop.pv.slice(0, 6),
        };
      }

      return null;
    } catch (err) {
      if (isAbortError(err) || jobAbort.signal.aborted) return null;
      return null;
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbort === jobAbort) {
        this.activeAbort = null;
      }
    }
  }

  /**
   * Read-only fast Stockfish evaluation helper for Post-Game Review background fill-in.
   * Runs at depth 12 (with tight movetime cap) without mutating any live game state.
   */
  public async analyzePositionForReview(
    rawFen: string,
    options: { depth?: number; movetimeMs?: number; signal?: AbortSignal } = {}
  ): Promise<{
    evalWhiteCp: number;
    evalWhiteMate: number | null;
    pvUci: string[];
  } | null> {
    if (options.signal?.aborted) return null;
    let cleanedFen: string;
    try {
      cleanedFen = sanitizeFenForMaia(rawFen);
      const c = new Chess(cleanedFen);
      if (c.isGameOver()) return null;
    } catch {
      return null;
    }

    const turn = getTurnFromFen(cleanedFen);
    const signToWhite = turn === 'w' ? 1 : -1;

    try {
      const res = await this.uciEngine.analyze(cleanedFen, {
        depth: options.depth ?? 12,
        movetimeMs: options.movetimeMs ?? 240,
        multiPv: 1,
        signal: options.signal,
      });
      if (options.signal?.aborted) return null;
      const top = res.lines[0];
      if (!top) return null;
      return {
        evalWhiteCp: Math.round(top.moverCp * signToWhite),
        evalWhiteMate: top.mate !== null ? top.mate * signToWhite : null,
        pvUci: top.pv.slice(0, 6),
      };
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) return null;
      return null;
    }
  }
}
