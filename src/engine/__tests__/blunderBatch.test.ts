import { describe, expect, it } from 'vitest';
import { createDefaultEngineConfig, RyanEngineController, selectMove, STARTING_FEN } from '..';

const config = {
  ...createDefaultEngineConfig('1000-plus', 'natural'),
  safeBlundersEnabled: true,
  safeBlunderBudget: 2 as const,
};
const preview = { deferStateCommit: true, rng: () => 0.99 };

function createController() {
  return new RyanEngineController({
    policyModel: {
      name: 'test', isFallback: false, isReady: () => true, warmup: async () => {},
      predict: async () => ({
        moves: [
          { uci: 'e2e4', san: 'e4', probability: 0.5 },
          { uci: 'd2d4', san: 'd4', probability: 0.03 },
        ],
        winProbability: 0.8, modelName: 'test', isFallback: false, inferenceMs: 1,
      }),
    },
    uciEngine: {
      isReady: () => true, warmup: async () => {}, stop: () => {},
      analyze: async (_, options) => {
        const probe = options.searchMoves?.includes('d2d4');
        const uci = probe ? 'd2d4' : 'e2e4';
        return {
          bestMove: uci, depth: 12, elapsedMs: 5,
          lines: [{ multipv: 1, uci, moverCp: probe ? 170 : 400, mate: null, depth: 12, pv: [uci] }],
        };
      },
    },
  });
}

describe('Manual safe blunder batches', () => {
  it('holds the cap even with a stale arm flag and an otherwise eligible candidate', () => {
    const input = {
      fen: STARTING_FEN,
      config,
      policy: {
        moves: [
          { uci: 'e2e4', san: 'e4', probability: 0.5 },
          { uci: 'd2d4', san: 'd4', probability: 0.2 },
        ],
        winProbability: 0.8, modelName: 'test', isFallback: false, inferenceMs: 1,
      },
      uci: {
        bestMove: 'e2e4', depth: 12, elapsedMs: 5,
        lines: [
          { multipv: 1, uci: 'e2e4', moverCp: 400, mate: null, depth: 12, pv: ['e2e4'] },
          { multipv: 2, uci: 'd2d4', moverCp: 170, mate: null, depth: 12, pv: ['d2d4'] },
        ],
      },
      gameState: { ...createController().getGameImperfectionState(), armedBlunder: true },
    };
    expect(selectMove(input).isSafeBlunder).toBe(true);
    input.gameState.safeBlundersMade = 2;
    expect(selectMove(input).isSafeBlunder).toBe(false);
  });

  it('bypasses the book on arm, waits through pauses and counts only played suggestions', async () => {
    const engine = createController();
    expect(engine.toggleBlunderBatch(2)).toBe('armed');
    for (const pause of [{ lowTimeMode: true }, { matchOutcome: 'close-loss' as const }]) {
      const result = await engine.suggestMove(STARTING_FEN, { ...config, ...pause }, preview);
      expect(result?.isSafeBlunder).toBe(false);
      engine.commitPlayedSuggestion(result!, 2);
    }
    engine.recordExternalMove();
    const first = await engine.suggestMove(STARTING_FEN, config, preview);
    const repeated = await engine.suggestMove(STARTING_FEN, config, preview);
    expect(first?.isSafeBlunder).toBe(true);
    expect(repeated?.uci).toBe('d2d4');
    expect(engine.getGameImperfectionState()).toMatchObject({ safeBlundersMade: 0, armedBlunder: true });
    engine.commitPlayedSuggestion(repeated!, 2);
    expect(engine.getGameImperfectionState()).toMatchObject({ safeBlundersMade: 1, armedBlunder: true });
    expect(engine.toggleBlunderBatch(2)).toBe('disarmed');
    expect((await engine.suggestMove(STARTING_FEN, config, preview))?.reason).toBe('book');
    expect(engine.toggleBlunderBatch(2)).toBe('armed');
    expect(engine.getGameImperfectionState().safeBlundersMade).toBe(1);
  });

  it.each([1, 2] as const)('requires two taps to refill a completed batch of %i', async budget => {
    const engine = createController();
    const cfg = { ...config, safeBlunderBudget: budget };
    engine.toggleBlunderBatch(budget);
    for (let batch = 0; batch < 2; batch++) {
      for (let i = 0; i < budget; i++) {
        const suggestion = await engine.suggestMove(STARTING_FEN, cfg, preview);
        expect(suggestion?.isSafeBlunder).toBe(true);
        engine.commitPlayedSuggestion(suggestion!, budget);
        expect(engine.getGameImperfectionState()).toMatchObject({
          safeBlundersMade: i + 1, armedBlunder: i + 1 < budget,
        });
      }
      expect(engine.toggleBlunderBatch(budget)).toBe('confirm');
      expect(engine.getGameImperfectionState().safeBlundersMade).toBe(budget);
      expect(engine.toggleBlunderBatch(budget)).toBe('armed');
      expect(engine.getGameImperfectionState()).toMatchObject({
        safeBlundersMade: 0, armedBlunder: true, engineMovesPlayed: (batch + 1) * budget,
      });
    }
    engine.resetGame([], { safeBlundersMade: budget - 1, armedBlunder: true });
    expect(engine.getGameImperfectionState()).toMatchObject({ safeBlundersMade: budget - 1, armedBlunder: true });
    engine.resetGame();
    expect(engine.getGameImperfectionState()).toMatchObject({ safeBlundersMade: 0, armedBlunder: false });
  });
});
