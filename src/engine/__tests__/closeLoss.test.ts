import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  allowsCleanQueenHangIn1Ply,
  CognitiveTimer,
  createDefaultEngineConfig,
  RyanEngineController,
  selectMove,
  outcomeAfterReset,
  STARTING_FEN,
  type IHumanPolicyModel,
  type IUciEngine,
} from '../index';
import {
  processRelayBoardUpdate,
} from '../../services/syncStateMachine';

const MOVE_13_BLACK_FEN = 'r2q1r2/ppp2p1k/7p/2bPnb1Q/8/1BN5/PP3PPP/R4RK1 b - - 1 13';
const QUEEN_TRADE_FEN = 'r1b1kb1r/pppp1ppp/2n2n2/4q3/4Q3/2N2N2/PPPP1PPP/R1B1KB1R w KQkq - 0 6';

describe('Close Loss Mode', () => {
  it('auto-resets Close Loss OFF on Live Sync new-game startpos (and respects setting toggle)', () => {
    const midGame = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
    const nextMove = new Chess(midGame);
    nextMove.move('Bb5');

    const midTransition = processRelayBoardUpdate(
      { currentFen: midGame, myColor: 'w', activeSuggestionUci: null },
      { type: 'board_state', fen: nextMove.fen(), orientation: 'white' }
    );
    expect(midTransition.shouldResetGame).toBe(false);
    // Must stay ON mid-game
    expect(outcomeAfterReset('close-loss', true, midTransition.shouldResetGame)).toBe('close-loss');

    const startTransition = processRelayBoardUpdate(
      { currentFen: nextMove.fen(), myColor: 'w', activeSuggestionUci: null },
      { type: 'board_state', fen: STARTING_FEN, orientation: 'white' }
    );
    expect(startTransition.shouldResetGame).toBe(true);
    // Auto-reset ON -> turns Close Loss OFF when a new game starts!
    expect(outcomeAfterReset('close-loss', true, startTransition.shouldResetGame)).toBe('normal');
    // Auto-reset OFF -> leaves Close Loss ON if user explicitly disabled auto-reset
    expect(outcomeAfterReset('close-loss', false, startTransition.shouldResetGame)).toBe('close-loss');
    // Already OFF -> stays OFF
    expect(outcomeAfterReset('normal', true, startTransition.shouldResetGame)).toBe('normal');
  });

  it('anti-sandbagging veto blocks clean 1-move Queen hangs and mate-in-1/2 while permitting equal QxQ trades', () => {
    // 13... Qxd5?? hangs the Black Queen cleanly
    const m13 = new Chess(MOVE_13_BLACK_FEN);
    const qxd5 = m13.moves({ verbose: true }).find((m) => m.from === 'd8' && m.to === 'd5')!;
    const qg5 = m13.moves({ verbose: true }).find((m) => m.from === 'd8' && m.to === 'g5')!;
    expect(allowsCleanQueenHangIn1Ply(MOVE_13_BLACK_FEN, qxd5)).toBe(true);
    expect(allowsCleanQueenHangIn1Ply(MOVE_13_BLACK_FEN, qg5)).toBe(false);

    // Equal Queen-for-Queen trade (`Qxe5`) MUST be permitted
    const qt = new Chess(QUEEN_TRADE_FEN);
    const qxe5 = qt.moves({ verbose: true }).find((m) => m.from === 'e4' && m.to === 'e5')!;
    expect(allowsCleanQueenHangIn1Ply(QUEEN_TRADE_FEN, qxe5)).toBe(false);

    // Even in Close Loss Mode (drifting & fighting-down) with adversarial Maia probabilities,
    // NEVER pick Qxd5?? or a mate-in-1 blunder!
    const cfg = {
      ...createDefaultEngineConfig('under-1000', 'natural'),
      matchOutcome: 'close-loss' as const,
    };

    const poisonedPolicy = {
      moves: [
        { uci: 'd8d5', san: 'Qxd5', probability: 0.55 }, // 1-move Q hang!
        { uci: 'f5g6', san: 'Bg6', probability: 0.25 }, // M1 against in test stub
        { uci: 'd8f6', san: 'Qf6', probability: 0.14 }, // Safe!
        { uci: 'd8c8', san: 'Qc8', probability: 0.06 },
      ],
      winProbability: 0.7,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 5,
    };

    const uciLines = {
      bestMove: 'd8g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'd8g5', moverCp: 515, mate: null, depth: 14, pv: ['d8g5'] },
        { multipv: 2, uci: 'd8f6', moverCp: 480, mate: null, depth: 14, pv: ['d8f6'] },
        { multipv: 3, uci: 'd8c8', moverCp: 320, mate: null, depth: 14, pv: ['d8c8'] },
        { multipv: 4, uci: 'd8d5', moverCp: -210, mate: null, depth: 14, pv: ['d8d5'] }, // Q hang inside -130..-320!
        { multipv: 5, uci: 'f5g6', moverCp: -99999, mate: -1, depth: 14, pv: ['f5g6'] }, // M1!
      ],
    };

    for (const plyOverride of [18, 28, 44]) {
      const out = selectMove({
        fen: MOVE_13_BLACK_FEN,
        config: cfg,
        plyOverride,
        policy: poisonedPolicy,
        uci: uciLines,
        rng: () => 0.15,
      });
      expect(out.uci).not.toBe('d8d5');
      expect(out.uci).not.toBe('f5g6');
      expect(['d8g5', 'd8f6', 'd8c8']).toContain(out.uci);
    }
  });

  it('keeps the queen safety veto active before the opening hands off to drift', () => {
    const fen = 'rn2kbnr/ppp2ppp/8/3qp3/8/2N2b2/PPPPQPPP/R1B1KB1R w KQkq - 0 6';
    const out = selectMove({
      fen,
      config: { ...createDefaultEngineConfig('under-1000', 'natural'), matchOutcome: 'close-loss' as const },
      policy: {
        moves: [
          { uci: 'c3d5', san: 'Nxd5', probability: 0.99 },
          { uci: 'e2f3', san: 'Qxf3', probability: 0.01 },
        ],
        winProbability: 0.5, modelName: 'test-maia', isFallback: false, inferenceMs: 5,
      },
      uci: {
        bestMove: 'c3d5', depth: 14, elapsedMs: 100,
        lines: [
          { multipv: 1, uci: 'c3d5', moverCp: 120, mate: null, depth: 14, pv: ['c3d5'] },
          { multipv: 2, uci: 'e2f3', moverCp: 10, mate: null, depth: 14, pv: ['e2f3'] },
        ],
      },
      rng: () => 0.01,
    });
    expect(out.uci).toBe('e2f3');
    expect(out.closeLossPhase).toBe('opening');
  });

  it('avoids mate in two when a defense exists and never selects immediate mate to shorten a forced loss', () => {
    const choose = (defenseMate: number | null) => selectMove({
      fen: MOVE_13_BLACK_FEN,
      config: { ...createDefaultEngineConfig('1000-plus', 'natural'), matchOutcome: 'close-loss' as const },
      policy: {
        moves: [
          { uci: 'd8g5', san: 'Qg5', probability: 0.10 },
          { uci: 'd8f6', san: 'Qf6', probability: 0.40 },
          { uci: 'f5g6', san: 'Bg6', probability: 0.50 },
        ],
        winProbability: 0, modelName: 'test-maia', isFallback: false, inferenceMs: 5,
      },
      uci: {
        bestMove: 'd8g5', depth: 14, elapsedMs: 100,
        lines: [
          { multipv: 1, uci: 'd8g5', moverCp: defenseMate ? -99996 : -360, mate: defenseMate, depth: 14, pv: ['d8g5'] },
          { multipv: 2, uci: 'd8f6', moverCp: -99998, mate: -2, depth: 14, pv: ['d8f6'] },
          { multipv: 3, uci: 'f5g6', moverCp: -99999, mate: -1, depth: 14, pv: ['f5g6'] },
        ],
      },
      rng: () => 0.95,
    });
    expect(choose(null).uci).toBe('d8g5');
    expect(choose(-4).uci).toBe('d8f6');
  });

  it('executes 3-phase slide (Opening -> Drift Slip -> Fighting Down), 6–12s pre-slip pacing, and leaves Max Stockfish immune', async () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 12';
    const cfg = {
      ...createDefaultEngineConfig('1000-plus', 'natural'),
      matchOutcome: 'close-loss' as const,
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.34 },
        { uci: 'c1e3', san: 'Be3', probability: 0.24 },
        { uci: 'a2a3', san: 'a3', probability: 0.22 }, // Natural -185 cp slip!
        { uci: 'h2h3', san: 'h3', probability: 0.15 },
      ],
      winProbability: 0.52,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    // Phase 1 (Opening, ply <= 20): plays normally and reports `opening`
    const openingFen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const phase1 = selectMove({
      fen: openingFen,
      config: cfg,
      plyOverride: 14,
      policy,
      uci: {
        bestMove: 'c1g5',
        depth: 14,
        elapsedMs: 100,
        lines: [
          { multipv: 1, uci: 'c1g5', moverCp: 30, mate: null, depth: 14, pv: ['c1g5'] },
          { multipv: 2, uci: 'c1e3', moverCp: 15, mate: null, depth: 14, pv: ['c1e3'] },
        ],
      },
      rng: () => 0.5,
    });
    expect(phase1.closeLossPhase).toBe('opening');

    // Phase 2 (Drifting, ply > 20): injects common Maia >= 0.14 slip landing in -130..-320 cp
    const phase2 = selectMove({
      fen,
      config: cfg,
      plyOverride: 28,
      policy,
      uci: {
        bestMove: 'c1g5',
        depth: 14,
        elapsedMs: 100,
        lines: [
          { multipv: 1, uci: 'c1g5', moverCp: 40, mate: null, depth: 14, pv: ['c1g5'] },
          { multipv: 2, uci: 'c1e3', moverCp: 15, mate: null, depth: 14, pv: ['c1e3'] },
        ],
      },
      extraBlunderLines: [
        { multipv: 1, uci: 'a2a3', moverCp: -185, mate: null, depth: 10, pv: ['a2a3'] },
      ],
      rng: () => 0.1,
    });
    expect(phase2.closeLossPhase).toBe('drifting');
    expect(phase2.reason).toBe('close-loss-drift');
    expect(phase2.uci).toBe('a2a3');
    expect(phase2.moverCp).toBe(-185);

    // Phase 3 (Fighting Down, bestMoverCp <= -160)
    const phase3 = selectMove({
      fen,
      config: cfg,
      plyOverride: 38,
      policy,
      uci: {
        bestMove: 'c1g5',
        depth: 14,
        elapsedMs: 100,
        lines: [
          { multipv: 1, uci: 'c1g5', moverCp: -210, mate: null, depth: 14, pv: ['c1g5'] },
          { multipv: 2, uci: 'c1e3', moverCp: -235, mate: null, depth: 14, pv: ['c1e3'] },
        ],
      },
      rng: () => 0.3,
    });
    expect(phase3.closeLossPhase).toBe('fighting-down');
    expect(phase3.reason).toBe('close-loss-resistance');

    // Phase 2 pre-slip Pace Ring timing pauses naturally 6–12s on a healthy 5+0 clock
    const timer = new CognitiveTimer({ rng: () => 0.25 });
    const slipTime = timer.estimate({
      ply: 28,
      legalMoveCount: 34,
      maiaEntropyBits: 1.8,
      topMaiaProb: 0.34,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
      remainingSeconds: 210,
      critGapCp: 225,
      tacticalTension: 0.4,
      isCloseLossSlip: true,
    });
    expect(slipTime.targetMs).toBeGreaterThanOrEqual(6000);
    expect(slipTime.targetMs).toBeLessThanOrEqual(12000);

    // Max Stockfish MUST stay completely immune to Close Loss Mode
    const maxSf = selectMove({
      fen,
      config: { ...cfg, mode: 'max-stockfish' },
      plyOverride: 28,
      policy,
      uci: {
        bestMove: 'c1g5',
        depth: 14,
        elapsedMs: 100,
        lines: [{ multipv: 1, uci: 'c1g5', moverCp: 160, mate: null, depth: 14, pv: ['c1g5'] }],
      },
      extraBlunderLines: [
        { multipv: 1, uci: 'a2a3', moverCp: -200, mate: null, depth: 10, pv: ['a2a3'] },
      ],
    });
    expect(maxSf.closeLossPhase).toBe('off');
    expect(maxSf.uci).toBe('c1g5');
    expect(maxSf.reason).toBe('max-stockfish');

    // Verify controller runs `searchmoves` probe during Close Loss mode past ply 13
    let probedSearchMoves = false;
    const mockUci: IUciEngine = {
      isReady: () => true,
      warmup: async () => undefined,
      stop: () => undefined,
      analyze: async (_f, opts) => {
        if (opts.searchMoves?.length) {
          probedSearchMoves = true;
          return {
            bestMove: 'a2a3',
            depth: 10,
            elapsedMs: 40,
            lines: [{ multipv: 1, uci: 'a2a3', moverCp: -185, mate: null, depth: 10, pv: ['a2a3'] }],
          };
        }
        return {
          bestMove: 'c1g5',
          depth: 14,
          elapsedMs: 120,
          lines: [{ multipv: 1, uci: 'c1g5', moverCp: 40, mate: null, depth: 14, pv: ['c1g5'] }],
        };
      },
    };
    const mockPolicy: IHumanPolicyModel = {
      name: 'test-maia',
      isFallback: false,
      isReady: () => true,
      warmup: async () => undefined,
      predict: async () => policy,
    };
    const ctrl = new RyanEngineController({ policyModel: mockPolicy, uciEngine: mockUci });
    const sug = await ctrl.suggestMove(fen, cfg, { plyOverride: 28, rng: () => 0.1 });
    expect(probedSearchMoves).toBe(true);
    expect(sug?.closeLossPhase).toBe('drifting');
    expect(sug?.timing.targetMs).toBeGreaterThanOrEqual(6000);
    expect(sug?.timing.targetMs).toBeLessThanOrEqual(12000);
  });
});
