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

    const forbiddenMoves = new Set(['d8d5', 'c5d4', 'c5f2', 'e5f3', 'f5g6', 'f5d3', 'd8d7', 'd8c8']);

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
            expect(['d8g5', 'd8f6']).toContain(out.uci);
            // Black moverCp must stay crushing (> +300 cp for Black)
            expect(out.moverCp).toBeGreaterThan(300);
            expect(out.bestMoverCp).toBe(515);
            // Strict cpDrop calculation: bestMoverCp - candidateMoverCp
            expect(out.cpl).toBe(out.bestMoverCp - out.moverCp);
            expect(out.cpl).toBeLessThanOrEqual(config.maxCpDrop);
            // Every reported top candidate must have real evaluated moverCp (never fake -0.1 / 0)
            for (const cand of out.topCandidates) {
              expect(cand.moverCp).toBeGreaterThan(300);
              expect(cand.cpDrop).toBe(out.bestMoverCp - cand.moverCp);
              expect(cand.cpDrop).toBeLessThanOrEqual(config.maxCpDrop);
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
        expect(sug!.cpl).toBeLessThanOrEqual(config.maxCpDrop);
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

  it('StockfishUciController race-condition guard: drains stale info & bestmove via isready/readyok before resolving new search', async () => {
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
          }, 3);
        } else if (cmd === 'isready') {
          // Stockfish always processes `stop` and emits its stale bestmove BEFORE `readyok`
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
});
