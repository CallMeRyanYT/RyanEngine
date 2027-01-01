import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import {
  CognitiveTimer,
  computePhaseMultiplier,
  computeTacticalTension,
  createDefaultEngineConfig,
  diffFenMove,
  ELO_PRESETS,
  lookupOpeningBook,
  mateToMoverCentipawns,
  mirrorUciMove,
  normalizeBracketId,
  parseUciInfoLine,
  RyanEngineController,
  sanitizeFenForMaia,
  selectMove,
  STARTING_FEN,
  UnavailablePolicyModel,
  type IHumanPolicyModel,
  type IUciEngine,
} from '../index';
import openingBookRaw from '../openingBook.json';

describe('RyanEngine Strict Decoupling (Node.js Bot Readiness)', () => {
  it('src/engine/ has ZERO React, DOM, or Tauri imports', () => {
    const engineDir = path.resolve(__dirname, '..');
    const files = fs
      .readdirSync(engineDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));

    const forbidden = [
      /from\s+['"]react['"]/,
      /from\s+['"]react-dom['"]/,
      /from\s+['"]@tauri-apps\//,
      /\bwindow\./,
      /\bdocument\./,
      /\bnew\s+Worker\b/,
    ];

    for (const file of files) {
      const content = fs.readFileSync(path.join(engineDir, file), 'utf8');
      for (const pattern of forbidden) {
        expect(content, `${file} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});

describe('FEN Sanitation, Mirroring & Move Diffing', () => {
  it('strips invalid castling flags and pseudo en-passant targets', () => {
    const dirty = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBN1 b KQkq e3 0 1';
    const clean = sanitizeFenForMaia(dirty);
    expect(clean.split(' ')[2]).toBe('Qkq');
    expect(clean.split(' ')[3]).toBe('-');
  });

  it('keeps genuine legal en-passant target square', () => {
    const validEp = 'rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3';
    const clean = sanitizeFenForMaia(validEp);
    expect(clean.split(' ')[3]).toBe('e3');
  });

  it('mirrors UCI moves vertically for Black-to-move parity', () => {
    expect(mirrorUciMove('e2e4')).toBe('e7e5');
    expect(mirrorUciMove('e7e8q')).toBe('e2e1q');
  });

  it('diffs 1-ply and 2-ply legal transitions via chess.js', () => {
    const c = new Chess();
    c.move('e4');
    const fenAfterE4 = c.fen();
    const diff1 = diffFenMove(STARTING_FEN, fenAfterE4);
    expect(diff1.matched).toBe(true);
    expect(diff1.moves.map((m) => m.uci)).toEqual(['e2e4']);

    c.move('c5');
    const diff2 = diffFenMove(STARTING_FEN, c.fen());
    expect(diff2.matched).toBe(true);
    expect(diff2.moves.map((m) => m.uci)).toEqual(['e2e4', 'c7c5']);
  });
});

describe('Stage 1 — Human Opening Book (Plies 1–10)', () => {
  it('returns instant book moves for both Solid and Aggressive personas', () => {
    const solid = lookupOpeningBook(STARTING_FEN, 'solid', '1000-plus', () => 0.1);
    const aggr = lookupOpeningBook(STARTING_FEN, 'aggressive', '1000-plus', () => 0.1);
    expect(solid).not.toBeNull();
    expect(aggr).not.toBeNull();
    expect(['e2e4', 'd2d4', 'c2c4', 'g1f3']).toContain(solid!.uci);
    expect(solid!.expectedReply).not.toBeNull();
  });

  it('exits book immediately on bizarre off-book beginner moves (e.g. 1. e4 h5)', () => {
    const c = new Chess();
    c.move('e4');
    c.move('h5');
    const hit = lookupOpeningBook(c.fen(), 'solid', 'under-1000');
    expect(hit).toBeNull();
  });

  it('verifies every entry in openingBook.json is legal in chess.js', () => {
    const positions = openingBookRaw.positions as Record<
      string,
      { solid: Array<{ uci: string }>; aggressive: Array<{ uci: string }> }
    >;
    const keys = Object.keys(positions);
    expect(keys.length).toBeGreaterThan(100);

    for (const key of keys) {
      const chess = new Chess(`${key} 0 1`);
      const legalUcis = new Set(
        chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''))
      );
      for (const entry of [...positions[key].solid, ...positions[key].aggressive]) {
        expect(legalUcis.has(entry.uci), `Illegal book move ${entry.uci} at ${key}`).toBe(true);
      }
    }
  });
});

describe('Stage 3 — Stockfish-First Safe Pool, Punisher & Low-Time Scramble', () => {
  it('immediately punishes a cleanly hanging queen (>250cp advantage)', () => {
    const fen = 'rnb1kbnr/ppp2ppp/4p3/3q4/3P4/2N5/PPP2PPP/R1BQKBNR w KQkq - 0 5';
    const config = createDefaultEngineConfig('under-1000');

    const selected = selectMove({
      fen,
      config,
      policy: {
        moves: [
          { uci: 'g1f3', san: 'Nf3', probability: 0.35 },
          { uci: 'c3d5', san: 'Nxd5', probability: 0.25 },
          { uci: 'c1f4', san: 'Bf4', probability: 0.15 },
        ],
        winProbability: 0.85,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 25,
      },
      uci: {
        bestMove: 'c3d5',
        depth: 14,
        elapsedMs: 180,
        lines: [
          { multipv: 1, uci: 'c3d5', moverCp: 890, mate: null, depth: 14, pv: ['c3d5'] },
          { multipv: 2, uci: 'g1f3', moverCp: 110, mate: null, depth: 14, pv: ['g1f3'] },
          { multipv: 3, uci: 'c1f4', moverCp: 90, mate: null, depth: 14, pv: ['c1f4'] },
        ],
      },
      rng: () => 0.01,
    });

    expect(selected.uci).toBe('c3d5');
    expect(selected.reason).toBe('punisher-blunder');
    expect(selected.cpl).toBe(0);
  });

  it('immediately selects forced checkmate <= 3 moves', () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
    const config = createDefaultEngineConfig('1000-plus');

    const selected = selectMove({
      fen,
      config,
      policy: {
        moves: [
          { uci: 'd7d5', san: 'd5', probability: 0.4 },
          { uci: 'd8h4', san: 'Qh4#', probability: 0.32 },
        ],
        winProbability: 0.99,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 20,
      },
      uci: {
        bestMove: 'd8h4',
        depth: 12,
        elapsedMs: 100,
        lines: [
          {
            multipv: 1,
            uci: 'd8h4',
            moverCp: mateToMoverCentipawns(1),
            mate: 1,
            depth: 12,
            pv: ['d8h4'],
          },
          { multipv: 2, uci: 'd7d5', moverCp: 180, mate: null, depth: 12, pv: ['d7d5'] },
        ],
      },
    });

    expect(selected.uci).toBe('d8h4');
    expect(selected.reason).toBe('punisher-mate');
  });

  it('blocks mate-in-2 blunders in Low-Time Scramble Mode while keeping human pool', () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 1 2';
    const config = { ...createDefaultEngineConfig('1000-plus'), lowTimeMode: true };

    const selected = selectMove({
      fen,
      config,
      policy: {
        moves: [
          { uci: 'f3g1', san: 'Ng1', probability: 0.6 },
          { uci: 'f1c4', san: 'Bc4', probability: 0.22 },
          { uci: 'd2d3', san: 'd3', probability: 0.18 },
        ],
        winProbability: 0.5,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 15,
      },
      uci: {
        bestMove: 'f1c4',
        depth: 10,
        elapsedMs: 55,
        lines: [
          { multipv: 1, uci: 'f1c4', moverCp: 35, mate: null, depth: 10, pv: ['f1c4'] },
          { multipv: 2, uci: 'd2d3', moverCp: 20, mate: null, depth: 10, pv: ['d2d3'] },
          {
            multipv: 3,
            uci: 'f3g1',
            moverCp: mateToMoverCentipawns(-2),
            mate: -2,
            depth: 10,
            pv: ['f3g1'],
          },
        ],
      },
      rng: () => 0.1,
    });

    expect(['f1c4', 'd2d3']).toContain(selected.uci);
    expect(selected.uci).not.toBe('f3g1');
    expect(selected.reason).toBe('low-time-practical');
  });

  it('has exact preset Elo parameters specified for the 2-mode toggle and normalizes legacy values', () => {
    expect(ELO_PRESETS['under-1000']).toMatchObject({
      selfElo: 1450,
      oppoElo: 850,
      minP: 0.06,
      maxCpDrop: 115,
      temperature: 0.95,
      streakCap: 2,
      criticalMissChance: 0.44,
      minorMistakeChance: 0.16,
      maxMinorMistakeCp: 175,
      cruiseDropMax: 240,
      cruiseMinBestCp: 220,
      cruiseFloorCp: 120,
    });
    expect(ELO_PRESETS['1000-plus']).toMatchObject({
      selfElo: 1950,
      oppoElo: 1700,
      minP: 0.07,
      maxCpDrop: 65,
      temperature: 0.78,
      streakCap: 3,
      criticalMissChance: 0.34,
      minorMistakeChance: 0.1,
      maxMinorMistakeCp: 145,
      cruiseDropMax: 190,
      cruiseMinBestCp: 250,
      cruiseFloorCp: 150,
    });
    expect(normalizeBracketId('under-1000')).toBe('under-1000');
    expect(normalizeBracketId('1000-1400')).toBe('1000-plus');
    expect(normalizeBracketId('1700-2000+')).toBe('1000-plus');
    expect(normalizeBracketId(null)).toBe('1000-plus');
  });
});

describe('Stage 4 — Cognitive Pacing Model & UCI Parser', () => {
  it('follows inverted U-curve game phase scaling', () => {
    const opening = computePhaseMultiplier(4);
    const middlegame = computePhaseMultiplier(28);
    const endgame = computePhaseMultiplier(70);
    expect(middlegame).toBeGreaterThan(opening);
    expect(middlegame).toBeGreaterThan(endgame);
  });

  it('speeds up sharply on forced moves and compresses in Low-Time mode', () => {
    // cos(2*pi*0.25) = 0 -> exact z = 0 median draw for deterministic band verification
    const timer = new CognitiveTimer({ rng: () => 0.25 });
    const forced = timer.estimate({
      ply: 30,
      legalMoveCount: 1,
      maiaEntropyBits: 0,
      topMaiaProb: 1,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
    });
    const normal = timer.estimate({
      ply: 30,
      legalMoveCount: 34,
      maiaEntropyBits: 2.6,
      topMaiaProb: 0.25,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
    });
    const scramble = timer.estimate({
      ply: 30,
      legalMoveCount: 34,
      maiaEntropyBits: 2.6,
      topMaiaProb: 0.25,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: true,
    });

    expect(forced.reason).toBe('forced');
    expect(forced.targetMs).toBeLessThan(normal.targetMs);
    expect(scramble.targetMs).toBeLessThan(normal.targetMs);
  });

  it('couples Pace Ring timing to Stockfish Crit gap and tactical tension with clock compression', () => {
    const quietChess = new Chess(STARTING_FEN);
    const sharpChess = new Chess('r1bqk2r/pppp1ppp/2n5/2b1p3/2B1n3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5');
    const quietTension = computeTacticalTension(quietChess, quietChess.moves({ verbose: true }));
    const sharpTension = computeTacticalTension(sharpChess, sharpChess.moves({ verbose: true }));
    expect(quietTension).toBeLessThan(0.2);
    expect(sharpTension).toBeGreaterThanOrEqual(0.45);

    // cos(2*pi*0.25) = 0 -> exact z = 0 median draw for deterministic 3-tier band verification
    const timer = new CognitiveTimer({ rng: () => 0.25 });
    const dominantObvious = timer.estimate({
      ply: 26,
      legalMoveCount: 32,
      maiaEntropyBits: 1.0,
      topMaiaProb: 0.68,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
      critGapCp: 12,
      maiaTop3SpreadCp: 40,
      tacticalTension: 0.15,
      remainingSeconds: 240,
    });
    const standard = timer.estimate({
      ply: 26,
      legalMoveCount: 32,
      maiaEntropyBits: 1.9,
      topMaiaProb: 0.32,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
      critGapCp: 18,
      maiaTop3SpreadCp: 55,
      tacticalTension: 0.20,
      remainingSeconds: 240,
    });
    const recapture = timer.estimate({
      ply: 26,
      legalMoveCount: 32,
      maiaEntropyBits: 1.1,
      topMaiaProb: 0.68,
      isBookMove: false,
      isRecapture: true,
      isForcedMateIn1: false,
      lowTimeMode: false,
      critGapCp: 280,
      tacticalTension: 0.55,
      remainingSeconds: 240,
    });
    const complexSpread = timer.estimate({
      ply: 26,
      legalMoveCount: 32,
      maiaEntropyBits: 2.3,
      topMaiaProb: 0.28,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
      critGapCp: 85,
      maiaTop3SpreadCp: 190,
      closeCandidateCount: 3,
      tacticalTension: 0.65,
      remainingSeconds: 240,
    });
    const complexLowClock = timer.estimate({
      ply: 26,
      legalMoveCount: 32,
      maiaEntropyBits: 2.3,
      topMaiaProb: 0.28,
      isBookMove: false,
      isRecapture: false,
      isForcedMateIn1: false,
      lowTimeMode: false,
      critGapCp: 85,
      maiaTop3SpreadCp: 190,
      closeCandidateCount: 3,
      tacticalTension: 0.65,
      remainingSeconds: 25,
    });

    // Obvious moves (dominant Maia >= 60% / recapture): fast 1.2–3.0s
    expect(dominantObvious.targetMs).toBeGreaterThanOrEqual(1200);
    expect(dominantObvious.targetMs).toBeLessThanOrEqual(3000);
    expect(recapture.reason).toBe('recapture');
    expect(recapture.targetMs).toBeGreaterThanOrEqual(1200);
    expect(recapture.targetMs).toBeLessThanOrEqual(3000);
    // Standard developing / quiet moves: 4.0–9.0s
    expect(standard.targetMs).toBeGreaterThanOrEqual(4000);
    expect(standard.targetMs).toBeLessThanOrEqual(9000);
    // Complex tactical / branching positions: deliberate 13.0–24.0s spikes, scaled down under low clock
    expect(complexSpread.reason).toBe('critical');
    expect(complexSpread.targetMs).toBeGreaterThanOrEqual(13000);
    expect(complexSpread.targetMs).toBeLessThanOrEqual(24000);
    expect(complexLowClock.targetMs).toBeLessThan(complexSpread.targetMs * 0.55);
  });

  it('parses UCI MultiPV moverCp and exact mate normalization (+100000 - N / -100000 + |N|)', () => {
    const cpLine = parseUciInfoLine(
      'info depth 14 seldepth 19 multipv 2 score cp -45 nodes 80000 pv e7e5 g1f3'
    );
    expect(cpLine).toMatchObject({ multipv: 2, uci: 'e7e5', moverCp: -45, mate: null, depth: 14 });

    const mateWin = parseUciInfoLine(
      'info depth 18 multipv 1 score mate 2 nodes 12000 pv d8h4 g2g3 h4g3'
    );
    expect(mateWin?.mate).toBe(2);
    expect(mateWin?.moverCp).toBe(99998);

    const mateLose1 = parseUciInfoLine('info depth 12 multipv 3 score mate -1 pv a2a3');
    const mateLose3 = parseUciInfoLine('info depth 12 multipv 2 score mate -3 pv h2h3');
    expect(mateLose1?.moverCp).toBe(-99999);
    expect(mateLose3?.moverCp).toBe(-99997);
    expect(mateLose3!.moverCp).toBeGreaterThan(mateLose1!.moverCp);
  });
});

describe('RyanEngineController 4-Stage Orchestration & Cancellation', () => {
  it('uses movetime 220 / MultiPV 8 normally and 60 / MultiPV 4 in Low-Time mode', async () => {
    const policyModel: IHumanPolicyModel = new UnavailablePolicyModel();
    const analyzeSpy = vi.fn(async () => ({
      bestMove: 'd2d4',
      depth: 12,
      elapsedMs: 50,
      lines: [
        { multipv: 1, uci: 'd2d4', moverCp: 90, mate: null, depth: 12, pv: ['d2d4'] },
        { multipv: 2, uci: 'g1f3', moverCp: 70, mate: null, depth: 12, pv: ['g1f3'] },
      ],
    }));
    const stopSpy = vi.fn();

    const mockUci: IUciEngine = {
      isReady: () => true,
      warmup: async () => undefined,
      analyze: analyzeSpy,
      stop: stopSpy,
    };

    const controller = new RyanEngineController({ policyModel, uciEngine: mockUci });
    const offBookFen = 'rnbqkbnr/ppppppp1/8/7p/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

    const normalConfig = createDefaultEngineConfig('1000-plus');
    const sug1 = await controller.suggestMove(offBookFen, normalConfig, { rng: () => 0.2 });
    expect(sug1).not.toBeNull();
    expect(sug1?.reason).toBe('sf-human-fallback');
    expect(analyzeSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ movetimeMs: 220, multiPv: 8 })
    );

    const lowConfig = { ...normalConfig, lowTimeMode: true };
    const sug2 = await controller.suggestMove(offBookFen, lowConfig, { rng: () => 0.2 });
    expect(sug2).not.toBeNull();
    expect(analyzeSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ movetimeMs: 60, multiPv: 4 })
    );

    controller.cancelActiveSearch();
    expect(stopSpy).toHaveBeenCalled();
  });

  it('keeps Max Stockfish untouched (MultiPV 1, movetime 600ms, skips Maia-2 completely)', async () => {
    const predictSpy = vi.fn(async () => ({
      moves: [{ uci: 'd2d4', san: 'd4', probability: 1 }],
      winProbability: 0.5,
      modelName: 'spy-maia',
      isFallback: false,
      inferenceMs: 50,
    }));
    const policyModel: IHumanPolicyModel = {
      name: 'spy-maia',
      isFallback: false,
      isReady: () => true,
      warmup: async () => undefined,
      predict: predictSpy,
    };
    const analyzeSpy = vi.fn(async () => ({
      bestMove: 'd2d4',
      depth: 14,
      elapsedMs: 80,
      lines: [
        { multipv: 1, uci: 'd2d4', moverCp: 120, mate: null, depth: 14, pv: ['d2d4', 'd7d5'] },
      ],
    }));
    const mockUci: IUciEngine = {
      isReady: () => true,
      warmup: async () => undefined,
      stop: () => undefined,
      analyze: analyzeSpy,
    };

    const controller = new RyanEngineController({ policyModel, uciEngine: mockUci });
    const maxSfConfig = { ...createDefaultEngineConfig('1000-plus'), mode: 'max-stockfish' as const };
    const sug = await controller.suggestMove(STARTING_FEN, maxSfConfig);

    expect(sug).not.toBeNull();
    expect(sug!.uci).toBe('d2d4');
    expect(sug!.reason).toBe('max-stockfish');
    expect(sug!.expectedReply?.uci).toBe('d7d5');
    expect(predictSpy).toHaveBeenCalledTimes(0);
    expect(analyzeSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ movetimeMs: 600, multiPv: 1 })
    );
  });
});
