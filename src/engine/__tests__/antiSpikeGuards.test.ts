import { describe, expect, it } from 'vitest';
import {
  createDefaultEngineConfig,
  RyanEngineController,
  selectMove,
  StockfishUciController,
  type GameImperfectionState,
  type IUciTransport,
  type UciCandidateLine,
} from '../index';

const MIDDLEGAME_FEN = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 10';
const MATE1_ESCAPE_FEN = '6k1/5ppp/8/8/8/7q/5PPP/5RK1 w - - 0 30';

function makeLine(
  multipv: number,
  uci: string,
  moverCp: number,
  mate: number | null = null
): UciCandidateLine {
  return {
    multipv,
    uci,
    moverCp,
    mate,
    depth: 14,
    pv: [uci],
  };
}

function makeBaseState(overrides: Partial<GameImperfectionState> = {}): GameImperfectionState {
  return {
    minorMistakesMade: 0,
    movesSinceLastMistake: 2,
    consecutiveTop1Streak: 0,
    consecutiveTop3Streak: 0,
    consecutiveZeroCpl: 0,
    scoredPlies: 6,
    top1Hits: 2,
    top3Hits: 3,
    cumulativeCpl: 260,
    governorActive: false,
    safeBlundersMade: 0,
    movesSinceLastBlunder: 8,
    armedBlunder: false,
    engineMovesPlayed: 6,
    totalCpl: 260,
    avgCPL: 43.3,
    criticalPositionsSeen: 0,
    criticalTopHits: 0,
    sfTop1Matches: 2,
    sfTop3Matches: 3,
    ...overrides,
  };
}

describe('Anti-Spike & Anti-Unusual-#1 Guards', () => {
  it('breaks a 3rd consecutive #1 move (2-move cap) and 5th consecutive 0.0 cp move when a Maia >= 10% 30-115 cp alternative exists', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural');
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'c1g5', 60),
        makeLine(2, 'h2h3', 15), // cpDrop = 45 (inside 30-115 cp!)
        makeLine(3, 'c1e3', 5), // cpDrop = 55 (inside 30-115 cp!)
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.62 },
        { uci: 'h2h3', san: 'h3', probability: 0.22 }, // Maia >= 10%
        { uci: 'c1e3', san: 'Be3', probability: 0.14 }, // Maia >= 10%
      ],
      winProbability: 0.55,
      modelName: 'fixture',
      isFallback: false,
      inferenceMs: 5,
    };

    // 1. 2-move #1 streak cap (entering with consecutiveTop1Streak === 2) -> MUST break streak across all RNG rolls!
    for (const roll of [0.01, 0.25, 0.5, 0.75, 0.99]) {
      const out = selectMove({
        fen: MIDDLEGAME_FEN,
        config,
        policy,
        uci: sfAnalysis,
        plyOverride: 20,
        gameState: makeBaseState({ consecutiveTop1Streak: 2, consecutiveZeroCpl: 2 }),
        rng: () => roll,
      });
      expect(out.uci).not.toBe('c1g5');
      expect(['h2h3', 'c1e3']).toContain(out.uci);
      expect(out.cpl).toBeGreaterThanOrEqual(30);
      expect(out.cpl).toBeLessThanOrEqual(115);
      expect(out.smoothnessIntervention).toContain('Streak Breaker');
      const sf1Summary = out.topCandidates.find((c) => c.uci === 'c1g5');
      if (sf1Summary) {
        expect(sf1Summary.weight).toBeLessThan(0.20);
      }
    }

    // 2. 5th consecutive 0.0 cp (entering with consecutiveZeroCpl === 4, even if Top-1 streak is 0) -> MUST break streak!
    for (const roll of [0.01, 0.5, 0.99]) {
      const out = selectMove({
        fen: MIDDLEGAME_FEN,
        config,
        policy,
        uci: sfAnalysis,
        plyOverride: 20,
        gameState: makeBaseState({ consecutiveTop1Streak: 0, consecutiveZeroCpl: 4 }),
        rng: () => roll,
      });
      expect(out.uci).not.toBe('c1g5');
      expect(['h2h3', 'c1e3']).toContain(out.uci);
      expect(out.smoothnessIntervention).toContain('Streak Breaker');
    }

    // 3. Max Stockfish MUST remain completely untouched!
    const maxSf = selectMove({
      fen: MIDDLEGAME_FEN,
      config: { ...config, mode: 'max-stockfish' },
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: makeBaseState({ consecutiveTop1Streak: 5, consecutiveZeroCpl: 6 }),
      rng: () => 0.5,
    });
    expect(maxSf.uci).toBe('c1g5');
    expect(maxSf.smoothnessIntervention).toBeNull();
  });

  it('does NOT increment streak or rolling governor counters on obvious recaptures or opening book moves', async () => {
    const recaptureFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 0 4';
    // Suppose opponent just captured on d4 (pawn on d4) -> Nxd4 is an obvious recapture
    const recapPos = 'r1bqkb1r/ppp2ppp/2n2n2/4p3/3p4/2N2N2/PPP2PPP/R1BQKB1R w KQkq - 0 5';
    const engine = new RyanEngineController({
      policyModel: {
        name: 'fixture',
        isFallback: false,
        isReady: () => true,
        warmup: async () => undefined,
        predict: async () => ({
          moves: [
            { uci: 'f3d4', san: 'Nxd4', probability: 0.82 },
            { uci: 'c3e2', san: 'Ne2', probability: 0.12 },
          ],
          winProbability: 0.55,
          modelName: 'fixture',
          isFallback: false,
          inferenceMs: 2,
        }),
      },
      uciEngine: {
        isReady: () => true,
        warmup: async () => undefined,
        stop: () => undefined,
        analyze: async () => ({
          bestMove: 'f3d4',
          depth: 14,
          elapsedMs: 20,
          lines: [makeLine(1, 'f3d4', 55), makeLine(2, 'c3e2', -10)],
        }),
      },
    });

    const config = createDefaultEngineConfig('1000-plus', 'natural');
    const sug = await engine.suggestMove(recapPos, config, {
      lastMoveToSquare: 'd4',
      plyOverride: 18,
      rng: () => 0.1,
    });
    expect(sug?.uci).toBe('f3d4');
    expect(sug?.isObviousRecapture).toBe(true);
    const gs = engine.getGameImperfectionState();
    expect(gs.consecutiveTop1Streak).toBe(0);
    expect(gs.consecutiveZeroCpl).toBe(0);
    expect(gs.scoredPlies).toBe(0);

    // Unused variable guard
    expect(recaptureFen.length).toBeGreaterThan(10);
  });

  it('lets Maia-2 lead over Stockfish in non-losing positions (25% Maia at -65cp beats 12% Maia at 0cp) and enforces <12% quiet #1 floor', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // maxCpDrop = 65
    // 1. A 25% Maia move losing 65 cp (#4) MUST outweigh a 12% Maia #1 move losing 0 cp!
    const maiaLeadSf = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'c1g5', 45), // #1, 0 cp, Maia 12%
        makeLine(2, 'c1e3', 35), // #2, -10 cp, Maia 10%
        makeLine(3, 'a2a3', 20), // #3, -25 cp, Maia 8%
        makeLine(4, 'h2h3', -20), // #4, -65 cp, Maia 25%!
      ],
    };
    const maiaLeadPolicy = {
      moves: [
        { uci: 'h2h3', san: 'h3', probability: 0.25 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.12 },
        { uci: 'c1e3', san: 'Be3', probability: 0.10 },
        { uci: 'a2a3', san: 'a3', probability: 0.08 },
      ],
      winProbability: 0.52,
      modelName: 'fixture',
      isFallback: false,
      inferenceMs: 5,
    };
    const leadOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy: maiaLeadPolicy,
      uci: maiaLeadSf,
      plyOverride: 16,
      gameState: makeBaseState({ movesSinceLastMistake: 6 }),
      rng: () => 0.5,
    });
    const h3Weight = leadOut.topCandidates.find((c) => c.uci === 'h2h3')?.weight ?? 0;
    const bg5Weight = leadOut.topCandidates.find((c) => c.uci === 'c1g5')?.weight ?? 0;
    expect(h3Weight).toBeGreaterThan(bg5Weight);

    // 2. Quiet non-obvious SF #1 `a2a3` (+120, Maia 9% < 12%) MUST be suppressed in favor of natural human move!
    const sfAnalysis = {
      bestMove: 'a2a3',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'a2a3', 120), // quiet, Maia 9% < 12% -> MUST be suppressed!
        makeLine(2, 'c1e3', 10), // cpDrop = 110 (inside 140 acceptable band!)
        makeLine(3, 'h2h3', -15), // cpDrop = 135 (inside 140 band)
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1e3', san: 'Be3', probability: 0.46 },
        { uci: 'h2h3', san: 'h3', probability: 0.24 },
        { uci: 'a2a3', san: 'a3', probability: 0.09 }, // < 12% quiet #1!
      ],
      winProbability: 0.6,
      modelName: 'fixture',
      isFallback: false,
      inferenceMs: 5,
    };

    // Even when `blunder-guard-fallback` would previously force `a2a3` (since 110 > 65), No-Unusual-#1 MUST prefer natural human move!
    for (const roll of [0.01, 0.25, 0.5, 0.8, 0.99]) {
      const out = selectMove({
        fen: MIDDLEGAME_FEN,
        config,
        policy,
        uci: sfAnalysis,
        plyOverride: 20,
        gameState: makeBaseState(),
        rng: () => roll,
      });
      expect(out.uci).not.toBe('a2a3');
      expect(['c1e3', 'h2h3']).toContain(out.uci);
      expect(out.smoothnessIntervention).toContain('No-Unusual-#1');
    }

    // Also verify punisher-blunder (gap > 300) does NOT force a quiet < 5% Maia move when a safe human move exists inside 140 cp,
    // while a direct check (`c4f7` = Bxf7+) IS exempt from No-Unusual-#1 suppression!
    const checkSf = {
      bestMove: 'c4f7',
      depth: 14,
      elapsedMs: 120,
      lines: [makeLine(1, 'c4f7', 450), makeLine(2, 'c1e3', 80)],
    };
    const checkPolicy = {
      ...policy,
      moves: [
        { uci: 'c4f7', san: 'Bxf7+', probability: 0.05 }, // Direct check -> EXEMPT
        { uci: 'c1e3', san: 'Be3', probability: 0.55 },
      ],
    };
    const checkOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy: checkPolicy,
      uci: checkSf,
      plyOverride: 20,
      gameState: makeBaseState(),
      rng: () => 0.5,
    });
    expect(checkOut.uci).toBe('c4f7');

    // Mate-in-1 escape/block (`g2g3` stops Qxg2# while `f1e1` allows mate -1) is EXEMPT even if Maia < 5%
    const mate1Out = selectMove({
      fen: MATE1_ESCAPE_FEN,
      config,
      policy: {
        moves: [
          { uci: 'f1e1', san: 'Re1', probability: 0.72 },
          { uci: 'g2g3', san: 'g3', probability: 0.02 },
        ],
        winProbability: 0.1,
        modelName: 'fixture',
        isFallback: false,
        inferenceMs: 2,
      },
      uci: {
        bestMove: 'g2g3',
        depth: 14,
        elapsedMs: 50,
        lines: [makeLine(1, 'g2g3', -150), makeLine(2, 'f1e1', -99999, -1)],
      },
      plyOverride: 60,
      gameState: makeBaseState(),
      rng: () => 0.5,
    });
    expect(mate1Out.uci).toBe('g2g3');
  });

  it('triggers early-acting Top-1 / Top-3 Smoothness Governor at scoredPlies >= 3 when top1Rate > 42% or top3Rate > 65% to promote #4-#6 Maia candidates', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // maxCpDrop = 65
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'c1g5', 70),
        makeLine(2, 'c1e3', 60),
        makeLine(3, 'h2h3', 55),
        makeLine(4, 'a2a3', 15), // rank #4, cpDrop = 55 (in 35-125!), Maia 16%
        makeLine(5, 'c4b3', -5), // rank #5, cpDrop = 75 (in 35-125!), Maia 18%
        makeLine(6, 'd1e2', -15), // rank #6, cpDrop = 85 (in 35-125!), Maia 14%
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.24 },
        { uci: 'c1e3', san: 'Be3', probability: 0.18 },
        { uci: 'h2h3', san: 'h3', probability: 0.10 },
        { uci: 'c4b3', san: 'Bb3', probability: 0.18 },
        { uci: 'a2a3', san: 'a3', probability: 0.16 },
        { uci: 'd1e2', san: 'Qe2', probability: 0.14 },
      ],
      winProbability: 0.56,
      modelName: 'fixture',
      isFallback: false,
      inferenceMs: 5,
    };

    const calmState = makeBaseState({
      scoredPlies: 10,
      top1Hits: 3, // 30% <= 42%
      top3Hits: 5, // 50% <= 65%
      cumulativeCpl: 450, // 45 ACPL >= 35
      governorActive: false,
    });
    // Early activation at scoredPlies === 3 (works on short 15-move games!)
    const earlyHotTop1State = makeBaseState({
      scoredPlies: 3,
      top1Hits: 2, // 66.7% > 42% -> Early Governor MUST trigger at scoredPlies = 3!
      top3Hits: 2,
      cumulativeCpl: 130,
      governorActive: false,
    });

    const calmOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 10,
      gameState: calmState,
      rng: () => 0.5,
    });
    const govOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 10,
      gameState: earlyHotTop1State,
      rng: () => 0.5,
    });

    expect(calmOut.smoothnessIntervention).toBeNull();
    expect(govOut.smoothnessIntervention).toContain('Top-3 Governor');

    // Deep ranks (#4-#6) MUST be strongly promoted relative to #1-#3 under Governor
    const deepUcis = new Set(['a2a3', 'c4b3', 'd1e2']);
    const calmDeepMass = calmOut.topCandidates
      .filter((c) => deepUcis.has(c.uci))
      .reduce((acc, c) => acc + c.weight, 0);
    const govDeepMass = govOut.topCandidates
      .filter((c) => deepUcis.has(c.uci))
      .reduce((acc, c) => acc + c.weight, 0);
    expect(govDeepMass).toBeGreaterThan(calmDeepMass);
    expect(deepUcis.has(govOut.uci)).toBe(true);

    // Governor MUST NOT apply during Low Time mode!
    const lowTimeOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config: { ...config, lowTimeMode: true },
      policy,
      uci: sfAnalysis,
      plyOverride: 10,
      gameState: earlyHotTop1State,
      rng: () => 0.5,
    });
    expect(lowTimeOut.smoothnessIntervention).toBeNull();

    // Hysteresis: stays active when previously active at 41% Top-1 or 38 ACPL, turns off at <=40% Top-1, <=62% Top-3, >=40 ACPL
    const holdOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: makeBaseState({
        scoredPlies: 10,
        top1Hits: 4, // 40%
        top3Hits: 6, // 60%
        cumulativeCpl: 380, // 38 ACPL (< 40 hold threshold!)
        governorActive: true,
      }),
      rng: () => 0.5,
    });
    expect(holdOut.smoothnessIntervention).toContain('Top-3 Governor');

    const releasedOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: makeBaseState({
        scoredPlies: 10,
        top1Hits: 4, // 40% <= 40%
        top3Hits: 6, // 60% <= 62%
        cumulativeCpl: 420, // 42 ACPL >= 40
        governorActive: true,
      }),
      rng: () => 0.5,
    });
    expect(releasedOut.smoothnessIntervention).toBeNull();
  });

  it('prunes stale shallow-depth MultiPV hallucinations that drop out at deeper depths', async () => {
    const listeners = new Set<(line: string) => void>();
    const emit = (line: string) => {
      for (const fn of listeners) fn(line);
    };
    const transport: IUciTransport = {
      send(cmd) {
        if (cmd === 'uci') {
          queueMicrotask(() => emit('uciok'));
        } else if (cmd === 'isready') {
          queueMicrotask(() => emit('readyok'));
        } else if (cmd.startsWith('go ')) {
          queueMicrotask(() => {
            // Depth 1: h7h6 looks fine (-364) before SF sees Qf7#
            emit('info depth 1 multipv 1 score cp -364 pv h7h6');
            emit('info depth 1 multipv 2 score cp -782 pv c6e5');
            // Depth 10: h7h6 dropped out completely; c6e5 and d7d5 are the real MultiPV 2 lines
            emit('info depth 10 multipv 1 score cp -782 pv c6e5');
            emit('info depth 10 multipv 2 score mate -4 pv d7d5');
            emit('bestmove c6e5');
          });
        }
      },
      onLine(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const controller = new StockfishUciController(transport);
    await controller.warmup();
    const res = await controller.analyze(MIDDLEGAME_FEN, { movetimeMs: 220, multiPv: 2 });
    expect(res.lines.map((l) => l.uci)).toEqual(['c6e5', 'd7d5']);
    expect(res.lines[0].moverCp).toBe(-782);
  });
});
