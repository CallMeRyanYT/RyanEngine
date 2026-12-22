import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import * as ort from 'onnxruntime-web';
import {
  BRACKET_ORDER,
  createDefaultEngineConfig,
  Maia2OnnxPolicyModel,
  RyanEngineController,
  selectMove,
  StockfishUciController,
  UnavailablePolicyModel,
  verifyBlackMirroringInvariants,
  type IUciTransport,
} from '../index';

/**
 * Exact Move 13 FEN from the real test game where Black was up two full pieces
 * and the buggy old selector suggested `13... Qxd5??` (d8d5) with fake -0.1 eval.
 */
const MOVE_13_BLACK_FEN = 'r2q1r2/ppp2p1k/7p/2bPnb1Q/8/1BN5/PP3PPP/R4RK1 b - - 1 13';

/**
 * White-to-move hanging-queen trap:
 * Black's knight on c6 defends d4; `Qxd4??` (d1d4) hangs the White Queen,
 * while White is already winning with solid developing/retreating moves (`Bb5`, `Nf3`).
 */
const WHITE_HANGING_QUEEN_TRAP_FEN =
  'r2qk2r/ppp2ppp/2n2n2/2b1p3/3p4/2N2N2/PPP1BPPP/R1BQ1RK1 w kq - 0 8';

/**
 * Black-to-move hanging-rook trap (reproducing the `27... Rxc4??` failure class):
 * White's pawn on b3 defends c4; `Rxc4??` (c8c4) hangs the Black Rook for a minor piece/pawn,
 * while Black has cleanly winning quiet/safe rook moves (`Kg7`, `Rf8`, `Re8`).
 */
const BLACK_HANGING_ROOK_TRAP_FEN =
  '2r2rk1/pp3ppp/4p3/8/2B5/1P4P1/P4P1P/3R1RK1 b - - 0 27';

function createNodeStockfishTransport(): IUciTransport {
  const sfDir = path.resolve(__dirname, '../../../node_modules/stockfish/bin');
  const sfScript = path.join(sfDir, 'stockfish-19-lite-single.js');
  const proc = spawn(process.execPath, [sfScript], {
    cwd: sfDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const listeners = new Set<(line: string) => void>();
  let buffer = '';

  proc.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const fn of listeners) fn(trimmed);
    }
  });

  return {
    send(command: string) {
      if (!proc.killed && proc.stdin.writable) {
        proc.stdin.write(`${command}\n`);
      }
    },
    onLine(listener: (line: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
      if (!proc.killed) {
        proc.kill();
      }
    },
  };
}

describe('Blunder Guard Regression Suite', () => {
  it('Move 13 Black FEN: NEVER plays Qxd5?? / Bd4?? / Bxf2+?? / Bg6?? across ALL presets (even under poisoned policy or missing Maia)', () => {
    // Stockfish's true moverCp evaluations for Black on MOVE_13_BLACK_FEN:
    // Qg5 (+515) & Qf6 (+511) are crushing; Qc8 (+339), Qd7 (+264), Bd3 (+42), Bg6 (-26) drop heavily.
    const sfAnalysis = {
      bestMove: 'd8g5',
      depth: 14,
      elapsedMs: 220,
      lines: [
        { multipv: 1, uci: 'd8g5', moverCp: 515, mate: null, depth: 14, pv: ['d8g5', 'h5g5'] },
        { multipv: 2, uci: 'd8f6', moverCp: 511, mate: null, depth: 13, pv: ['d8f6', 'a1e1'] },
        { multipv: 3, uci: 'd8c8', moverCp: 339, mate: null, depth: 13, pv: ['d8c8', 'h2h3'] },
        { multipv: 4, uci: 'd8d7', moverCp: 264, mate: null, depth: 13, pv: ['d8d7', 'b3a4'] },
        { multipv: 5, uci: 'f5d3', moverCp: 42, mate: null, depth: 13, pv: ['f5d3', 'h5e5'] },
        { multipv: 6, uci: 'f5g6', moverCp: -26, mate: null, depth: 13, pv: ['f5g6', 'h5e5'] },
      ],
    };

    // Worst-case adversarial policy: puts 95% mass on unscored blunders (Qxd5??, Bxf2+??, Nf3+??, Bd4??, Bg6??)
    const poisonedPolicy = {
      moves: [
        { uci: 'd8d5', san: 'Qxd5', probability: 0.45 },
        { uci: 'c5f2', san: 'Bxf2+', probability: 0.25 },
        { uci: 'e5f3', san: 'Nf3+', probability: 0.15 },
        { uci: 'c5d4', san: 'Bd4', probability: 0.08 },
        { uci: 'f5g6', san: 'Bg6', probability: 0.05 },
        { uci: 'd8f6', san: 'Qf6', probability: 0.015 },
        { uci: 'd8g5', san: 'Qg5', probability: 0.005 },
      ],
      winProbability: 0.8,
      modelName: 'adversarial-test',
      isFallback: false,
      inferenceMs: 10,
    };

    const missingMaiaPolicy = {
      moves: [],
      winProbability: 0.5,
      modelName: 'Maia Missing · SF-Human',
      isFallback: true,
      inferenceMs: 0,
    };

    const forbiddenMoves = new Set(['d8d5', 'c5d4', 'c5f2', 'e5f3', 'f5g6', 'f5d3', 'd8d7']);

    for (const bracket of BRACKET_ORDER) {
      for (const lowTimeMode of [false, true]) {
        const config = { ...createDefaultEngineConfig(bracket), lowTimeMode };

        for (const policy of [poisonedPolicy, missingMaiaPolicy]) {
          for (const roll of [0.01, 0.25, 0.5, 0.75, 0.99]) {
            const out = selectMove({
              fen: MOVE_13_BLACK_FEN,
              config,
              policy,
              uci: sfAnalysis,
              rng: () => roll,
            });

            expect(forbiddenMoves.has(out.uci), `${bracket} low=${lowTimeMode} picked ${out.san}`).toBe(
              false
            );
            // Only safe winning moves (+515 Qg5, +511 Qf6, or under SF-Human cruise-control +339 Qc8)
            expect(['d8g5', 'd8f6', 'd8c8']).toContain(out.uci);
            // Black moverCp must stay crushing (> +300 cp for Black)
            expect(out.moverCp).toBeGreaterThan(300);
            expect(out.bestMoverCp).toBe(515);
            // Strict cpDrop calculation: bestMoverCp - candidateMoverCp
            expect(out.cpl).toBe(out.bestMoverCp - out.moverCp);
            expect(out.cpl).toBeLessThanOrEqual(Math.max(config.maxCpDrop, config.cruiseDropMax));
            // Every reported top candidate must have real evaluated moverCp (never fake -0.1 / 0)
            for (const cand of out.topCandidates) {
              expect(cand.moverCp).toBeGreaterThan(150);
              expect(cand.cpDrop).toBe(out.bestMoverCp - cand.moverCp);
            }
          }
        }
      }
    }
  });

  it.each(['maia2_int8_fp16.onnx', 'maia2-rapid.fp16.onnx'])(
    'Move 13 Black FEN (Stockfish 19 + %s): avoids Qxd5 and keeps moverCp > +300 across all presets', async (filename) => {
    const modelPath = path.resolve(__dirname, '../../../public/models', filename);
    const hasModel = fs.existsSync(modelPath);

    let policyModel;
    if (hasModel) {
      ort.env.wasm.numThreads = 1;
      const bytes = fs.readFileSync(modelPath);
      const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
      policyModel = new Maia2OnnxPolicyModel({
        session,
        Tensor: ort.Tensor as unknown as ConstructorParameters<typeof Maia2OnnxPolicyModel>[0]['Tensor'],
      });
      await policyModel.warmup();
    } else {
      policyModel = new UnavailablePolicyModel();
    }

    const transport = createNodeStockfishTransport();
    const sfController = new StockfishUciController(transport);
    const engine = new RyanEngineController({
      policyModel,
      uciEngine: sfController,
    });

    try {
      await sfController.warmup();

      // Verify Black-to-move mirroring invariant explicitly
      const mirror = verifyBlackMirroringInvariants(MOVE_13_BLACK_FEN);
      expect(mirror.mirrored).toBe(true);
      expect(mirror.allMovesRoundTrip).toBe(true);

      for (const bracket of BRACKET_ORDER) {
        const config = createDefaultEngineConfig(bracket);
        const sug = await engine.suggestMove(MOVE_13_BLACK_FEN, config, { rng: () => 0.35 });

        expect(sug).not.toBeNull();
        expect(sug!.uci).not.toBe('d8d5'); // NEVER Qxd5??
        expect(sug!.uci).not.toBe('c5d4'); // NEVER Bd4??
        expect(sug!.uci).not.toBe('f5g6'); // NEVER Bg6?? (hangs Ne5)
        expect(sug!.evalMoverCp).toBeGreaterThan(300); // Black is crushing (+3.00+ for Black)
        expect(sug!.evalWhiteCp).toBeLessThan(-300); // UI Eval Bar shows -3.00+ (Black winning)
        expect(sug!.evalWhiteCp).toBe(-sug!.evalMoverCp); // Exact sign-flip ONLY for UI whiteCp!
        expect(sug!.cpl).toBeLessThanOrEqual(Math.max(config.maxCpDrop, config.cruiseDropMax));
      }
    } finally {
      sfController.dispose();
    }
  }, 30000);

  it('White-to-move hanging-queen trap: NEVER hangs Queen and keeps moverCp === whiteCp positive', async () => {
    const mockUci = {
      isReady: () => true,
      warmup: async () => undefined,
      stop: () => undefined,
      analyze: async () => ({
        bestMove: 'c3a4',
        depth: 14,
        elapsedMs: 120,
        lines: [
          { multipv: 1, uci: 'c3a4', moverCp: 460, mate: null, depth: 14, pv: ['c3a4'] },
          { multipv: 2, uci: 'c3b5', moverCp: 435, mate: null, depth: 14, pv: ['c3b5'] },
          { multipv: 3, uci: 'f3d4', moverCp: 120, mate: null, depth: 14, pv: ['f3d4'] },
          { multipv: 4, uci: 'd1d4', moverCp: -540, mate: null, depth: 14, pv: ['d1d4'] }, // Qxd4?? hangs Q
        ],
      }),
    };

    // Policy strongly tempts Qxd4?? (d1d4)
    const temptingPolicy = {
      name: 'tempt-queen-blunder',
      isFallback: false,
      isReady: () => true,
      warmup: async () => undefined,
      predict: async () => ({
        moves: [
          { uci: 'd1d4', san: 'Qxd4', probability: 0.72 },
          { uci: 'c3b5', san: 'Nb5', probability: 0.16 },
          { uci: 'c3a4', san: 'Na4', probability: 0.12 },
        ],
        winProbability: 0.75,
        modelName: 'tempt-queen-blunder',
        isFallback: false,
        inferenceMs: 5,
      }),
    };

    const controller = new RyanEngineController({
      policyModel: temptingPolicy,
      uciEngine: mockUci,
    });

    for (const bracket of BRACKET_ORDER) {
      const config = createDefaultEngineConfig(bracket);
      const sug = await controller.suggestMove(WHITE_HANGING_QUEEN_TRAP_FEN, config, {
        rng: () => 0.2,
      });

      expect(sug).not.toBeNull();
      expect(sug!.uci).not.toBe('d1d4'); // NEVER hangs White Queen
      expect(['c3a4', 'c3b5']).toContain(sug!.uci);
      expect(sug!.evalMoverCp).toBe(460);
      expect(sug!.evalWhiteCp).toBe(460); // White to move -> whiteCp === moverCp
      expect(sug!.cpl).toBeLessThanOrEqual(config.maxCpDrop);
    }
  });

  it('Black-to-move hanging-rook trap (Rxc4??): NEVER hangs Rook and computes positive cpDrop for Black', async () => {
    const mockUci = {
      isReady: () => true,
      warmup: async () => undefined,
      stop: () => undefined,
      analyze: async () => ({
        bestMove: 'f8d8',
        depth: 15,
        elapsedMs: 140,
        lines: [
          { multipv: 1, uci: 'f8d8', moverCp: 490, mate: null, depth: 15, pv: ['f8d8'] },
          { multipv: 2, uci: 'c8d8', moverCp: 470, mate: null, depth: 15, pv: ['c8d8'] },
          { multipv: 3, uci: 'a7a6', moverCp: 465, mate: null, depth: 15, pv: ['a7a6'] },
          { multipv: 4, uci: 'c8c4', moverCp: -210, mate: null, depth: 15, pv: ['c8c4'] }, // Rxc4?? hangs rook
        ],
      }),
    };

    const temptingPolicy = {
      name: 'tempt-rook-blunder',
      isFallback: false,
      isReady: () => true,
      warmup: async () => undefined,
      predict: async () => ({
        moves: [
          { uci: 'c8c4', san: 'Rxc4', probability: 0.85 },
          { uci: 'c8d8', san: 'Rcd8', probability: 0.09 },
          { uci: 'f8d8', san: 'Rfd8', probability: 0.06 },
        ],
        winProbability: 0.8,
        modelName: 'tempt-rook-blunder',
        isFallback: false,
        inferenceMs: 5,
      }),
    };

    const controller = new RyanEngineController({
      policyModel: temptingPolicy,
      uciEngine: mockUci,
    });

    for (const bracket of BRACKET_ORDER) {
      const config = createDefaultEngineConfig(bracket);
      const sug = await controller.suggestMove(BLACK_HANGING_ROOK_TRAP_FEN, config, {
        rng: () => 0.15,
      });

      expect(sug).not.toBeNull();
      expect(sug!.uci).not.toBe('c8c4'); // NEVER plays Rxc4??
      expect(['f8d8', 'c8d8', 'a7a6']).toContain(sug!.uci);
      expect(sug!.evalMoverCp).toBe(490);
      expect(sug!.evalWhiteCp).toBe(-490); // Black winning -> negative UI whiteCp
      expect(sug!.cpl).toBeLessThanOrEqual(config.maxCpDrop);
    }
  });

  it.each([3, 24])('drains stale bestmove arriving after %i ms, on either side of readyok', async (delay) => {
    const listeners = new Set<(line: string) => void>();
    const emit = (line: string) => {
      for (const fn of listeners) fn(line);
    };

    let goCount = 0;
    let stopCount = 0;
    const mockTransport: IUciTransport = {
      send(cmd: string) {
        if (cmd === 'uci') {
          setTimeout(() => emit('uciok'), 1);
        } else if (cmd === 'stop') {
          stopCount += 1;
          // Simulate late stale info + stale bestmove from search #1 arriving AFTER stop!
          setTimeout(() => {
            emit('info depth 10 multipv 1 score cp -999 pv a7a6');
            emit('bestmove a7a6');
          }, delay);
        } else if (cmd === 'isready') {
          setTimeout(() => emit('readyok'), 10);
        } else if (cmd.startsWith('go ')) {
          goCount += 1;
          if (goCount === 1) {
            // Search #1 begins searching and emits a bad interim line
            setTimeout(() => {
              emit('info depth 5 multipv 1 score cp -500 pv h7h6');
            }, 2);
          } else if (goCount === 2) {
            // Search #2 emits clean Black-winning lines
            setTimeout(() => {
              emit('info depth 12 multipv 1 score cp 515 pv d8g5 h5g5');
              emit('info depth 12 multipv 2 score cp 511 pv d8f6 a1e1');
              emit('bestmove d8g5');
            }, 15);
          }
        }
      },
      onLine(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const controller = new StockfishUciController(mockTransport);
    await controller.warmup();

    // Start search #1, allow it to enter `go`, then supersede it mid-search with search #2
    const p1 = controller.analyze(MOVE_13_BLACK_FEN, { movetimeMs: 220, multiPv: 6 });
    const p1Rejection = expect(p1).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 14));

    const p2 = controller.analyze(MOVE_13_BLACK_FEN, { movetimeMs: 220, multiPv: 6 });
    await p1Rejection;
    const res2 = await p2;

    expect(stopCount).toBeGreaterThanOrEqual(1);
    // Search #2 MUST have discarded all stale lines (a7a6 / h7h6) and kept ONLY its own search results!
    expect(res2.bestMove).toBe('d8g5');
    expect(res2.lines.map((l) => l.uci)).toEqual(['d8g5', 'd8f6']);
    expect(res2.lines[0].moverCp).toBe(515);
  });

  it('Controlled Imperfection: Advantage Relaxation ("Cruise Control") allows safe 100–160cp practical moves when >= +220 while keeping >= +120', () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const config = createDefaultEngineConfig('under-1000', 'natural');
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 380, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'h2h3', moverCp: 240, mate: null, depth: 14, pv: ['h2h3'] }, // cpDrop=140, stays +240 winning!
        { multipv: 3, uci: 'a2a3', moverCp: 90, mate: null, depth: 14, pv: ['a2a3'] }, // drops < +120 -> REJECTED!
      ],
    };
    const policy = {
      moves: [
        { uci: 'h2h3', san: 'h3', probability: 0.65 },
        { uci: 'a2a3', san: 'a3', probability: 0.25 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.10 },
      ],
      winProbability: 0.85,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    const chosen = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      rng: () => 0.5,
    });
    expect(chosen.uci).toBe('h2h3');
    expect(chosen.reason).toBe('cruise-control');
    expect(chosen.moverCp).toBeGreaterThanOrEqual(120);
    expect(chosen.cpl).toBe(140);
    expect(chosen.topCandidates[0].uci).toBe('h2h3');

    // With imperfection OFF, h2h3 (140 cpDrop > 115 maxCpDrop) must be rejected in favor of c1g5
    const strictConfig = createDefaultEngineConfig('under-1000', 'off');
    const strictChosen = selectMove({
      fen,
      config: strictConfig,
      policy,
      uci: sfAnalysis,
      rng: () => 0.1,
    });
    expect(strictChosen.uci).toBe('c1g5');
  });

  it('Controlled Imperfection: Critical-Position Imperfection breaks 100% SF#1 streak while respecting Safety Floor', () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // criticalMissChance = 0.34
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 110, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'c1e3', moverCp: 20, mate: null, depth: 14, pv: ['c1e3'] }, // gap=90 (critical!), moverCp=20 -> WAIT: best>=100 requires >=80!
        { multipv: 3, uci: 'h2h3', moverCp: 10, mate: null, depth: 14, pv: ['h2h3'] },
      ],
    };
    const equalSfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 60, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'c1e3', moverCp: -40, mate: null, depth: 14, pv: ['c1e3'] }, // gap=100, moverCp=-40 >= -120 Safety Floor!
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1e3', san: 'Be3', probability: 0.35 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.30 },
        { uci: 'h2h3', san: 'h3', probability: 0.20 },
      ],
      winProbability: 0.55,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    // Ahead (+110 -> +20 violates >= +80 ahead safety floor -> must NOT miss!)
    const safeAhead = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      rng: () => 0.05,
    });
    expect(safeAhead.isCriticalPosition).toBe(true);
    expect(safeAhead.uci).toBe('c1g5');
    expect(safeAhead.matchedSfTop1).toBe(true);

    // Equal (+60 -> -40 passes >= -120 safety floor, roll 0.05 < 0.28 -> intentional critical miss!)
    const missed = selectMove({
      fen,
      config,
      policy,
      uci: equalSfAnalysis,
      rng: () => 0.05,
    });
    expect(missed.isCriticalPosition).toBe(true);
    expect(missed.uci).toBe('c1e3');
    expect(missed.reason).toBe('critical-imperfection');
    expect(missed.matchedSfTop1).toBe(false);

    // Same equal position with roll 0.90 > 0.28 -> plays SF #1!
    const nailed = selectMove({
      fen,
      config,
      policy,
      uci: equalSfAnalysis,
      rng: () => 0.9,
    });
    expect(nailed.isCriticalPosition).toBe(true);
    expect(nailed.uci).toBe('c1g5');
    expect(nailed.matchedSfTop1).toBe(true);
  });

  it('Controlled Imperfection: Budgeted Minor Mistake respects move>=8, cooldown>=5, and <=175cp ceiling', () => {
    // Move 12 (ply >= 16)
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 12';
    const config = createDefaultEngineConfig('under-1000', 'natural'); // minorMistakeChance = 0.14
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 40, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'h2h3', moverCp: 20, mate: null, depth: 14, pv: ['h2h3'] },
        { multipv: 3, uci: 'a2a3', moverCp: -85, mate: null, depth: 14, pv: ['a2a3'] }, // cpDrop=125, moverCp=-85 >= -140!
        { multipv: 4, uci: 'g2g4', moverCp: -210, mate: null, depth: 14, pv: ['g2g4'] }, // cpDrop=250 -> HARD REJECTED!
      ],
    };
    const policy = {
      moves: [
        { uci: 'a2a3', san: 'a3', probability: 0.25 },
        { uci: 'g2g4', san: 'g4', probability: 0.30 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.25 },
        { uci: 'h2h3', san: 'h3', probability: 0.20 },
      ],
      winProbability: 0.52,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    // Cooldown satisfied (movesSinceLastMistake = 6), roll 0.05 < 0.14 -> picks safe 125cp inaccuracy (NEVER g2g4!)
    const injected = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: {
        minorMistakesMade: 0,
        movesSinceLastMistake: 6,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 0,
        movesSinceLastBlunder: 8,
        armedBlunder: false,
        engineMovesPlayed: 10,
        totalCpl: 100,
        avgCPL: 10,
        criticalPositionsSeen: 2,
        criticalTopHits: 1,
        sfTop1Matches: 6,
        sfTop3Matches: 8,
      },
      rng: () => 0.05,
    });
    expect(injected.uci).toBe('a2a3');
    expect(injected.reason).toBe('budgeted-mistake');
    expect(injected.cpl).toBe(125);

    // During cooldown (movesSinceLastMistake = 2 < 5) -> MUST NOT chain back-to-back mistakes!
    const duringCooldown = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: {
        minorMistakesMade: 1,
        movesSinceLastMistake: 2,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 0,
        movesSinceLastBlunder: 8,
        armedBlunder: false,
        engineMovesPlayed: 12,
        totalCpl: 225,
        avgCPL: 18.75,
        criticalPositionsSeen: 2,
        criticalTopHits: 1,
        sfTop1Matches: 7,
        sfTop3Matches: 9,
      },
      rng: () => 0.01,
    });
    expect(['c1g5', 'h2h3']).toContain(duringCooldown.uci);
    expect(duringCooldown.cpl).toBeLessThan(100);
  });

  it('Low-Suspicion Streak Breaker: applies 0.25x weight penalty to SF #1 after streakCap consecutive #1 moves', () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const config = createDefaultEngineConfig('under-1000', 'natural'); // streakCap = 2
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 35, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'c1e3', moverCp: 30, mate: null, depth: 14, pv: ['c1e3'] },
        { multipv: 3, uci: 'h2h3', moverCp: 25, mate: null, depth: 14, pv: ['h2h3'] },
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.6 },
        { uci: 'c1e3', san: 'Be3', probability: 0.25 },
        { uci: 'h2h3', san: 'h3', probability: 0.15 },
      ],
      winProbability: 0.52,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    const noStreak = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: {
        minorMistakesMade: 0,
        movesSinceLastMistake: 1,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 0,
        movesSinceLastBlunder: 8,
        armedBlunder: false,
        engineMovesPlayed: 5,
        totalCpl: 50,
        avgCPL: 10,
        criticalPositionsSeen: 0,
        criticalTopHits: 0,
        sfTop1Matches: 2,
        sfTop3Matches: 4,
      },
      rng: () => 0.1,
    });
    const atCap = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: {
        minorMistakesMade: 0,
        movesSinceLastMistake: 1,
        consecutiveTop1Streak: 2, // === streakCap -> 0.25x penalty on c1g5!
        safeBlundersMade: 0,
        movesSinceLastBlunder: 8,
        armedBlunder: false,
        engineMovesPlayed: 5,
        totalCpl: 50,
        avgCPL: 10,
        criticalPositionsSeen: 0,
        criticalTopHits: 0,
        sfTop1Matches: 4,
        sfTop3Matches: 5,
      },
      rng: () => 0.1,
    });

    const wNoStreak = noStreak.topCandidates.find((c) => c.uci === 'c1g5')?.weight ?? 0;
    const wAtCap = atCap.topCandidates.find((c) => c.uci === 'c1g5')?.weight ?? 0;
    expect(wNoStreak).toBeGreaterThan(0);
    expect(wAtCap).toBeLessThan(wNoStreak * 0.5);
  });

  it('Safe Blunder Switch: Tier 1 Cushion Blunder fires cleanly from searchmoves, vetoes Q/R hangs & mates, and leaves Max Stockfish untouched', () => {
    // Move 13 (ply >= 24)
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 13';
    const baseCfg = {
      ...createDefaultEngineConfig('1000-plus', 'natural'),
      safeBlundersEnabled: true,
      safeBlunderBudget: 1 as const,
    };

    const sfMain = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 460, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'h2h3', moverCp: 420, mate: null, depth: 14, pv: ['h2h3'] },
      ],
    };

    // Discovered via searchmoves: a2a3 drops 260cp (+460 -> +200, >= +140 winning!),
    // while c4f7 drops to -50 (rejected) and d1h5 hangs Q / mate (rejected).
    const extraLines = [
      { multipv: 1, uci: 'a2a3', moverCp: 200, mate: null, depth: 10, pv: ['a2a3'] },
      { multipv: 2, uci: 'c4f7', moverCp: 80, mate: null, depth: 10, pv: ['c4f7'] }, // < +140 floor -> vetoed!
      { multipv: 3, uci: 'd1e2', moverCp: -99998, mate: -2, depth: 10, pv: ['d1e2'] }, // mate against -> vetoed!
    ];

    const policy = {
      moves: [
        { uci: 'a2a3', san: 'a3', probability: 0.16 },
        { uci: 'c4f7', san: 'Bxf7+', probability: 0.22 },
        { uci: 'd1e2', san: 'Qe2', probability: 0.18 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.28 },
      ],
      winProbability: 0.88,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    // Tier 1 fires when rng < 0.45 -> chooses a2a3 (cpDrop=260, still +200 winning!)
    const fired = selectMove({
      fen,
      config: baseCfg,
      policy,
      uci: sfMain,
      extraBlunderLines: extraLines,
      gameState: {
        minorMistakesMade: 0,
        movesSinceLastMistake: 6,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 0,
        movesSinceLastBlunder: 8,
        armedBlunder: false,
        engineMovesPlayed: 12,
        totalCpl: 120,
        avgCPL: 10,
        criticalPositionsSeen: 2,
        criticalTopHits: 1,
        sfTop1Matches: 5,
        sfTop3Matches: 8,
      },
      rng: () => 0.1,
    });
    expect(fired.uci).toBe('a2a3');
    expect(fired.reason).toBe('safe-blunder-cushion');
    expect(fired.isSafeBlunder).toBe(true);
    expect(fired.cpl).toBe(260);
    expect(fired.moverCp).toBe(200);

    // Budget exhausted (safeBlundersMade = 1 === budget 1) -> MUST NOT fire again!
    const exhausted = selectMove({
      fen,
      config: baseCfg,
      policy,
      uci: sfMain,
      extraBlunderLines: extraLines,
      gameState: {
        minorMistakesMade: 1,
        movesSinceLastMistake: 8,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 1,
        movesSinceLastBlunder: 9,
        armedBlunder: false,
        engineMovesPlayed: 21,
        totalCpl: 380,
        avgCPL: 18,
        criticalPositionsSeen: 2,
        criticalTopHits: 1,
        sfTop1Matches: 9,
        sfTop3Matches: 14,
      },
      rng: () => 0.05,
    });
    expect(exhausted.isSafeBlunder).toBe(false);
    expect(['c1g5', 'h2h3']).toContain(exhausted.uci);

    // Max Stockfish mode MUST stay 100% immune even if safeBlundersEnabled & armedBlunder are true!
    const maxSf = selectMove({
      fen,
      config: { ...baseCfg, mode: 'max-stockfish' },
      policy,
      uci: sfMain,
      extraBlunderLines: extraLines,
      gameState: {
        minorMistakesMade: 0,
        movesSinceLastMistake: 8,
        consecutiveTop1Streak: 0,
        safeBlundersMade: 0,
        movesSinceLastBlunder: 10,
        armedBlunder: true,
        engineMovesPlayed: 12,
        totalCpl: 0,
        avgCPL: 0,
        criticalPositionsSeen: 0,
        criticalTopHits: 0,
        sfTop1Matches: 12,
        sfTop3Matches: 12,
      },
      rng: () => 0.01,
    });
    expect(maxSf.uci).toBe('c1g5');
    expect(maxSf.isSafeBlunder).toBe(false);
    expect(maxSf.reason).toBe('max-stockfish');
  });

  it('Safe Blunder Switch: Tier 2 Recoverable Oversight respects post-move floor (-75 for 1000+, -140 for <1000) and never hangs Queen cleanly', () => {
    // Move 16 (ply >= 30 -> past move 14)
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 16';
    const sfMain = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [{ multipv: 1, uci: 'c1g5', moverCp: 120, mate: null, depth: 14, pv: ['c1g5'] }],
    };
    // a2a3 drops 240cp (+120 -> -120): valid in <1000 (floor -140), REJECTED in 1000+ (floor -75)!
    const extraLines = [
      { multipv: 1, uci: 'a2a3', moverCp: -120, mate: null, depth: 10, pv: ['a2a3'] },
    ];
    const policy = {
      moves: [
        { uci: 'a2a3', san: 'a3', probability: 0.22 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.45 },
      ],
      winProbability: 0.6,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    const gs = {
      minorMistakesMade: 0,
      movesSinceLastMistake: 6,
      consecutiveTop1Streak: 0,
      safeBlundersMade: 0,
      movesSinceLastBlunder: 10,
      armedBlunder: true,
      engineMovesPlayed: 15,
      totalCpl: 150,
      avgCPL: 10,
      criticalPositionsSeen: 1,
      criticalTopHits: 1,
      sfTop1Matches: 6,
      sfTop3Matches: 10,
    };

    const highElo = selectMove({
      fen,
      config: {
        ...createDefaultEngineConfig('1000-plus', 'natural'),
        safeBlundersEnabled: true,
        safeBlunderBudget: 1,
      },
      policy,
      uci: sfMain,
      extraBlunderLines: extraLines,
      gameState: gs,
      rng: () => 0.05,
    });
    expect(highElo.isSafeBlunder).toBe(false);
    expect(highElo.uci).toBe('c1g5');

    const lowElo = selectMove({
      fen,
      config: {
        ...createDefaultEngineConfig('under-1000', 'natural'),
        safeBlundersEnabled: true,
        safeBlunderBudget: 1,
      },
      policy,
      uci: sfMain,
      extraBlunderLines: extraLines,
      gameState: gs,
      rng: () => 0.05,
    });
    expect(lowElo.isSafeBlunder).toBe(true);
    expect(lowElo.reason).toBe('safe-blunder-oversight');
    expect(lowElo.uci).toBe('a2a3');
    expect(lowElo.cpl).toBe(240);

    // Move 13 Black FEN: even with Safe Blunders ON & ARMED, NEVER plays Qxd5?? (hangs Queen in 1 ply!)
    const move13Armed = selectMove({
      fen: MOVE_13_BLACK_FEN,
      config: {
        ...createDefaultEngineConfig('under-1000', 'natural'),
        safeBlundersEnabled: true,
        safeBlunderBudget: 2,
      },
      policy: {
        moves: [
          { uci: 'd8d5', san: 'Qxd5', probability: 0.45 },
          { uci: 'd8g5', san: 'Qg5', probability: 0.25 },
        ],
        winProbability: 0.85,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 10,
      },
      uci: {
        bestMove: 'd8g5',
        depth: 14,
        elapsedMs: 120,
        lines: [{ multipv: 1, uci: 'd8g5', moverCp: 515, mate: null, depth: 14, pv: ['d8g5'] }],
      },
      extraBlunderLines: [
        { multipv: 1, uci: 'd8d5', moverCp: 200, mate: null, depth: 10, pv: ['d8d5'] },
      ],
      gameState: gs,
      rng: () => 0.01,
    });
    expect(move13Armed.uci).not.toBe('d8d5');
  });

  it('Quiet Critical-Move Relaxation: applies 0.55x penalty to non-obvious quiet SF #1 (gap >= 45cp, Maia < 0.30)', () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const config = createDefaultEngineConfig('1000-plus', 'natural'); // maxCpDrop = 65
    // b2b4 is a subtle quiet pawn break (+88) with gap = 48cp (>= 45) over c1e3 (+40) and c1g5 (+36)
    const sfAnalysis = {
      bestMove: 'b2b4',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'b2b4', moverCp: 88, mate: null, depth: 14, pv: ['b2b4'] },
        { multipv: 2, uci: 'c1e3', moverCp: 40, mate: null, depth: 14, pv: ['c1e3'] },
        { multipv: 3, uci: 'c1g5', moverCp: 36, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 4, uci: 'h2h3', moverCp: 32, mate: null, depth: 14, pv: ['h2h3'] },
      ],
    };

    const nonObviousPolicy = {
      moves: [
        { uci: 'b2b4', san: 'b4', probability: 0.20 }, // < 0.30 -> relaxes!
        { uci: 'c1e3', san: 'Be3', probability: 0.25 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.25 },
        { uci: 'h2h3', san: 'h3', probability: 0.15 },
      ],
      winProbability: 0.56,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };
    const obviousPolicy = {
      ...nonObviousPolicy,
      moves: [
        { uci: 'b2b4', san: 'b4', probability: 0.34 }, // >= 0.30 -> does NOT relax!
        { uci: 'c1e3', san: 'Be3', probability: 0.25 },
        { uci: 'c1g5', san: 'Bg5', probability: 0.25 },
        { uci: 'h2h3', san: 'h3', probability: 0.15 },
      ],
    };

    const relaxed = selectMove({
      fen,
      config,
      policy: nonObviousPolicy,
      uci: sfAnalysis,
      rng: () => 0.95,
    });
    const obvious = selectMove({
      fen,
      config,
      policy: obviousPolicy,
      uci: sfAnalysis,
      rng: () => 0.95,
    });

    const wRelaxed = relaxed.topCandidates.find((c) => c.uci === 'b2b4')?.weight ?? 0;
    const wObvious = obvious.topCandidates.find((c) => c.uci === 'b2b4')?.weight ?? 0;
    expect(wObvious).toBeGreaterThan(0);
    // Non-obvious quiet #1 gets relaxed significantly relative to obvious >= 0.30 quiet #1
    expect(wRelaxed).toBeLessThan(wObvious * 0.65);

    // Captures / checks (e.g. Bxf7+ = c4f7) MUST NOT trigger quiet-move relaxation
    const captureSf = {
      bestMove: 'c4f7',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c4f7', moverCp: 88, mate: null, depth: 14, pv: ['c4f7'] },
        { multipv: 2, uci: 'c1e3', moverCp: 40, mate: null, depth: 14, pv: ['c1e3'] },
      ],
    };
    const captureOut = selectMove({
      fen,
      config,
      policy: {
        ...nonObviousPolicy,
        moves: [
          { uci: 'c4f7', san: 'Bxf7+', probability: 0.20 },
          { uci: 'c1e3', san: 'Be3', probability: 0.25 },
        ],
      },
      uci: captureSf,
      rng: () => 0.95,
    });
    const wCapture = captureOut.topCandidates.find((c) => c.uci === 'c4f7')?.weight ?? 0;
    expect(wCapture).toBeGreaterThan(wRelaxed);
  });

  it('Soft Top-3 Streak Breaker: boosts safe Maia-plausible #4-#7 after 4 (<1000) / 5 (1000+) moves without throwing edge', () => {
    const fen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7';
    const config = createDefaultEngineConfig('under-1000', 'natural'); // top3StreakCap = 4
    const sfAnalysis = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 40, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'c1e3', moverCp: 35, mate: null, depth: 14, pv: ['c1e3'] },
        { multipv: 3, uci: 'h2h3', moverCp: 30, mate: null, depth: 14, pv: ['h2h3'] },
        { multipv: 4, uci: 'a2a3', moverCp: 20, mate: null, depth: 14, pv: ['a2a3'] }, // safe #4!
        { multipv: 5, uci: 'c4b3', moverCp: 15, mate: null, depth: 14, pv: ['c4b3'] }, // safe #5!
      ],
    };
    const policy = {
      moves: [
        { uci: 'c1g5', san: 'Bg5', probability: 0.35 },
        { uci: 'c1e3', san: 'Be3', probability: 0.30 },
        { uci: 'h2h3', san: 'h3', probability: 0.20 },
        { uci: 'a2a3', san: 'a3', probability: 0.08 },
        { uci: 'c4b3', san: 'Bb3', probability: 0.07 },
      ],
      winProbability: 0.54,
      modelName: 'test-maia',
      isFallback: false,
      inferenceMs: 10,
    };

    const baseGs = {
      minorMistakesMade: 0,
      movesSinceLastMistake: 1,
      consecutiveTop1Streak: 0,
      consecutiveTop3Streak: 0,
      safeBlundersMade: 0,
      movesSinceLastBlunder: 8,
      armedBlunder: false,
      engineMovesPlayed: 6,
      totalCpl: 40,
      avgCPL: 6.7,
      criticalPositionsSeen: 0,
      criticalTopHits: 0,
      sfTop1Matches: 2,
      sfTop3Matches: 5,
    };

    const beforeStreak = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: baseGs,
      rng: () => 0.5,
    });
    const atTop3Cap = selectMove({
      fen,
      config,
      policy,
      uci: sfAnalysis,
      gameState: { ...baseGs, consecutiveTop3Streak: 4 },
      rng: () => 0.5,
    });

    const deepWeightBefore = beforeStreak.topCandidates
      .filter((c) => c.uci === 'a2a3' || c.uci === 'c4b3')
      .reduce((acc, c) => acc + c.weight, 0);
    const deepWeightAtCap = atTop3Cap.topCandidates
      .filter((c) => c.uci === 'a2a3' || c.uci === 'c4b3')
      .reduce((acc, c) => acc + c.weight, 0);

    const oddsBefore = deepWeightBefore / Math.max(1e-6, 1 - deepWeightBefore);
    const oddsAtCap = deepWeightAtCap / Math.max(1e-6, 1 - deepWeightAtCap);
    expect(deepWeightAtCap).toBeGreaterThan(deepWeightBefore);
    expect(oddsAtCap).toBeGreaterThan(oddsBefore * 3.0);

    // Must NOT boost a #4 move that throws away a >= +150 winning edge below +100
    const losingDeepSf = {
      bestMove: 'c1g5',
      depth: 14,
      elapsedMs: 120,
      lines: [
        { multipv: 1, uci: 'c1g5', moverCp: 170, mate: null, depth: 14, pv: ['c1g5'] },
        { multipv: 2, uci: 'c1e3', moverCp: 165, mate: null, depth: 14, pv: ['c1e3'] },
        { multipv: 3, uci: 'h2h3', moverCp: 155, mate: null, depth: 14, pv: ['h2h3'] },
        { multipv: 4, uci: 'a2a3', moverCp: 75, mate: null, depth: 14, pv: ['a2a3'] }, // drops +170 -> +75 (< +100)
      ],
    };
    const noThrowBefore = selectMove({
      fen,
      config,
      policy,
      uci: losingDeepSf,
      gameState: baseGs,
      rng: () => 0.5,
    });
    const noThrowAtCap = selectMove({
      fen,
      config,
      policy,
      uci: losingDeepSf,
      gameState: { ...baseGs, consecutiveTop3Streak: 5 },
      rng: () => 0.5,
    });
    const wLoseBefore = noThrowBefore.topCandidates.find((c) => c.uci === 'a2a3')?.weight ?? 0;
    const wLoseAtCap = noThrowAtCap.topCandidates.find((c) => c.uci === 'a2a3')?.weight ?? 0;
    expect(wLoseAtCap).toBeCloseTo(wLoseBefore, 5);
  });
});
