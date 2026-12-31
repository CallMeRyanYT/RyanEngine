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
  it('breaks a 4th consecutive #1 move (and 5th consecutive 0.0 cp move) when a Maia >= 12% 30-90 cp alternative exists', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural');
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'c1g5', 60),
        makeLine(2, 'h2h3', 15), // cpDrop = 45 (inside 30-90 cp!)
        makeLine(3, 'c1e3', 5), // cpDrop = 55 (inside 30-90 cp!)
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.62 },
        { uci: 'h2h3', san: 'h3', probability: 0.22 }, // Maia >= 12%
        { uci: 'c1e3', san: 'Be3', probability: 0.14 }, // Maia >= 12%
      ],
      winProbability: 0.55,
      modelName: 'fixture',
      isFallback: false,
      inferenceMs: 5,
    };

    // 1. 4th consecutive #1 (entering with consecutiveTop1Streak === 3) -> MUST break streak across all RNG rolls!
    for (const roll of [0.01, 0.25, 0.5, 0.75, 0.99]) {
      const out = selectMove({
        fen: MIDDLEGAME_FEN,
        config,
        policy,
        uci: sfAnalysis,
        plyOverride: 20,
        gameState: makeBaseState({ consecutiveTop1Streak: 3, consecutiveZeroCpl: 2 }),
        rng: () => roll,
      });
      expect(out.uci).not.toBe('c1g5');
      expect(['h2h3', 'c1e3']).toContain(out.uci);
      expect(out.cpl).toBeGreaterThanOrEqual(30);
      expect(out.cpl).toBeLessThanOrEqual(90);
      expect(out.smoothnessIntervention).toContain('Streak Breaker');
      const sf1Summary = out.topCandidates.find((c) => c.uci === 'c1g5');
      if (sf1Summary) {
        expect(sf1Summary.weight).toBeLessThan(0.25);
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

  it('suppresses a < 5% Maia quiet Stockfish #1 move in favor of a natural human move even when natural move loses 80-135 cp', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // maxCpDrop = 65!
    // Quiet non-obvious SF #1 `a2a3` (+120, Maia 3%) while natural `c1e3` (+10, Maia 46%) loses 110 cp (> 65 maxCpDrop!)
    const sfAnalysis = {
      bestMove: 'a2a3',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'a2a3', 120), // quiet, Maia 3% -> MUST be suppressed!
        makeLine(2, 'c1e3', 10), // cpDrop = 110 (outside 65 maxCpDrop, inside 140 acceptable band!)
        makeLine(3, 'h2h3', -15), // cpDrop = 135 (inside 140 band)
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1e3', san: 'Be3', probability: 0.46 },
        { uci: 'h2h3', san: 'h3', probability: 0.24 },
        { uci: 'a2a3', san: 'a3', probability: 0.03 }, // < 5% quiet #1!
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

  it('triggers Rolling Top-3 & CPL Smoothness Governor when top3Rate > 66% past ply 14 to promote a #4-#6 Maia candidate', () => {
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // maxCpDrop = 65
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        makeLine(1, 'c1g5', 70),
        makeLine(2, 'c1e3', 60),
        makeLine(3, 'h2h3', 55),
        makeLine(4, 'a2a3', 15), // rank #4, cpDrop = 55 (in 35-115!), Maia 16%
        makeLine(5, 'c4b3', -5), // rank #5, cpDrop = 75 (outside 65 maxCpDrop, inside 35-115!), Maia 18%
        makeLine(6, 'd1e2', -15), // rank #6, cpDrop = 85 (inside 35-115!), Maia 14%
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
      top3Hits: 5, // 50% <= 66%
      cumulativeCpl: 450, // 45 ACPL >= 35
      governorActive: false,
    });
    const hotTop3State = makeBaseState({
      scoredPlies: 10,
      top3Hits: 8, // 80% > 66% -> Governor MUST trigger!
      cumulativeCpl: 420,
      governorActive: false,
    });

    const calmOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: calmState,
      rng: () => 0.5,
    });
    const govOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: hotTop3State,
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
      plyOverride: 20,
      gameState: hotTop3State,
      rng: () => 0.5,
    });
    expect(lowTimeOut.smoothnessIntervention).toBeNull();

    // Hysteresis: stays active at 64% Top-3 / 38 ACPL when previously active, turns off at 60% / 42 ACPL
    const holdOut = selectMove({
      fen: MIDDLEGAME_FEN,
      config,
      policy,
      uci: sfAnalysis,
      plyOverride: 20,
      gameState: makeBaseState({
        scoredPlies: 10,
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
