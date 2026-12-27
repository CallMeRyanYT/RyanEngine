import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  createDefaultEngineConfig,
  RyanEngineController,
  selectMove,
  STARTING_FEN,
  type IHumanPolicyModel,
  type IUciEngine,
} from '../../engine';
import {
  processRelayBoardUpdate,
  reconcileSyncedHistory,
  shouldAutoApplyMyMove,
} from '../syncStateMachine';

describe('Zero-Touch PC-to-Phone Live Sync State Machine', () => {
  it('replaces turn corrections from repeated selections without recording more moves', () => {
    const board = new Chess();
    board.move('e4');
    const confirmed = board.fen();
    let history = [STARTING_FEN, confirmed];
    for (const turn of ['w', 'b', 'w', 'b', 'w', 'b']) {
      const transition = processRelayBoardUpdate(
        { currentFen: history.at(-1)!, myColor: 'b', activeSuggestionUci: null },
        { type: 'board_state', fen: confirmed.replace(' b ', ` ${turn} `) },
      );
      expect(transition.appliedMoves).toHaveLength(0);
      history = reconcileSyncedHistory(history, transition.nextFen);
      expect(history).toHaveLength(2);
    }
    expect(history).toEqual([STARTING_FEN, confirmed]);

    // A disconnected jump cannot prove that intermediate positions repeated.
    board.move('e5');
    board.move('Nf3');
    board.move('Nc6');
    expect(reconcileSyncedHistory(history, board.fen())).toEqual([board.fen()]);
  });

  it('NEVER auto-applies suggestions during Live PC Sync', () => {
    expect(shouldAutoApplyMyMove(true, true)).toBe(false);
    expect(shouldAutoApplyMyMove(true, false)).toBe(false);
    expect(shouldAutoApplyMyMove(false, true)).toBe(true);
    expect(shouldAutoApplyMyMove(false, false)).toBe(false);
  });

  it('tracks manual user deviation on PC, cancels engine, and waits for opponent', () => {
    const c = new Chess();
    c.move('d4'); // User plays d4 on PC instead of suggested e4!

    const transition = processRelayBoardUpdate(
      {
        currentFen: STARTING_FEN,
        myColor: 'w',
        activeSuggestionUci: 'e2e4',
      },
      {
        type: 'board_state',
        fen: c.fen(),
        orientation: 'white',
      }
    );

    expect(transition.kind).toBe('move-applied');
    expect(transition.userDeviated).toBe(true);
    expect(transition.shouldCancelEngine).toBe(true);
    expect(transition.shouldSuggest).toBe(false); // Now Black's turn -> wait for opponent
    expect(transition.appliedMoves[0].uci).toBe('d2d4');
  });

  it('resumes suggesting automatically after opponent replies to deviated move', () => {
    const c = new Chess();
    c.move('d4');
    const afterUserD4 = c.fen();
    c.move('d5');
    const afterOppoD5 = c.fen();

    const transition = processRelayBoardUpdate(
      {
        currentFen: afterUserD4,
        myColor: 'w',
        activeSuggestionUci: null,
      },
      {
        type: 'board_state',
        fen: afterOppoD5,
        orientation: 'white',
      }
    );

    expect(transition.kind).toBe('move-applied');
    expect(transition.userDeviated).toBe(false);
    expect(transition.shouldSuggest).toBe(true); // White's turn again!
    expect(transition.appliedMoves[0].san).toBe('d5');
  });

  it('supports solo multi-move free-play and handles 2-ply rapid transitions', () => {
    const c = new Chess();
    c.move('e4');
    c.move('e5');

    const transition = processRelayBoardUpdate(
      {
        currentFen: STARTING_FEN,
        myColor: 'w',
        activeSuggestionUci: 'd2d4',
      },
      {
        type: 'board_state',
        fen: c.fen(),
        orientation: 'white',
      }
    );

    expect(transition.kind).toBe('move-applied');
    expect(transition.appliedMoves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(transition.shouldSuggest).toBe(true);
  });

  it('auto-resets game log & syncs color when PC starts a fresh game as Black', () => {
    const midGame = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
    const transition = processRelayBoardUpdate(
      {
        currentFen: midGame,
        myColor: 'w',
        activeSuggestionUci: 'f1b5',
      },
      {
        type: 'board_state',
        fen: STARTING_FEN,
        orientation: 'black',
      }
    );

    expect(transition.kind).toBe('new-game');
    expect(transition.shouldResetGame).toBe(true);
    expect(transition.nextMyColor).toBe('b');
    expect(transition.orientationChanged).toBe(true);
    expect(transition.shouldSuggest).toBe(false); // White moves first when we are Black
  });

  it('mirrors full White-side game symmetrically (White moves, Black replies, captures, White castling O-O, and ? turns)', () => {
    const pcBoard = new Chess();
    let appFen = STARTING_FEN;
    const myColor = 'w' as const;

    const moves = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'O-O', 'Nxe4'];
    for (let i = 0; i < moves.length; i++) {
      const moverBefore = pcBoard.turn();
      const mv = pcBoard.move(moves[i]);
      expect(mv).not.toBeNull();
      // Alternate explicit turn and `?` turn (as sent by Chess.com/Chessground DOM observers)
      const placement = pcBoard.fen().split(' ')[0];
      const simulatedRelayFen =
        i % 2 === 0 ? `${placement} ? KQkq - 0 1` : `${placement} ${pcBoard.turn()} KQkq - 0 1`;

      const tr = processRelayBoardUpdate(
        {
          currentFen: appFen,
          myColor,
          activeSuggestionUci: null,
        },
        {
          type: 'board_state',
          fen: simulatedRelayFen,
          orientation: 'white',
        }
      );

      expect(tr.kind, `Move ${moves[i]} (${moverBefore}) must apply cleanly`).toBe('move-applied');
      expect(tr.appliedMoves.map((m) => m.san)).toEqual([mv!.san]);
      expect(tr.nextFen.split(' ')[1]).toBe(pcBoard.turn());
      expect(tr.shouldSuggest).toBe(pcBoard.turn() === myColor);
      appFen = tr.nextFen;
    }
  });

  it('self-heals when phone joined mid-game with wrong inferred turn and White plays next', () => {
    // True PC position: White to move after 1. e4 e5 2. Nf3 Nc6
    const truePc = new Chess();
    truePc.move('e4');
    truePc.move('e5');
    truePc.move('Nf3');
    truePc.move('Nc6');
    const placementBefore = truePc.fen().split(' ')[0];

    // Suppose phone previously had stale wrong turn `b` on that exact placement
    const staleWrongTurnFen = `${placementBefore} b KQkq - 0 3`;

    // Case A: Relay sends same placement with newly resolved explicit `w` turn -> corrects immediately!
    const corrected = processRelayBoardUpdate(
      { currentFen: staleWrongTurnFen, myColor: 'w', activeSuggestionUci: null },
      { type: 'board_state', fen: `${placementBefore} w KQkq - 0 3`, orientation: 'white' }
    );
    expect(corrected.kind).toBe('fen-reset');
    expect(corrected.nextFen.split(' ')[1]).toBe('w');
    expect(corrected.shouldSuggest).toBe(true);

    // Case B: Even before turn correction, White plays Bc4 with `?` turn -> self-heals via turn recovery!
    truePc.move('Bc4');
    const afterBc4Placement = truePc.fen().split(' ')[0];
    const recovered = processRelayBoardUpdate(
      { currentFen: staleWrongTurnFen, myColor: 'w', activeSuggestionUci: null },
      { type: 'board_state', fen: `${afterBc4Placement} ? KQkq - 0 1`, orientation: 'white' }
    );
    expect(recovered.kind).toBe('move-applied');
    expect(recovered.appliedMoves[0].san).toBe('Bc4');
    expect(recovered.nextFen.split(' ')[1]).toBe('b');
    expect(recovered.shouldSuggest).toBe(false);
  });

  it('applies a 1-ply PC move immediately even when the browser DOM clock briefly lags with the previous turn', () => {
    const pcBoard = new Chess();
    pcBoard.move('e4');
    // Simulate Chess.com DOM moving the White pawn to e4 BEFORE flipping `.clock-player-turn` to Black
    const laggingClockFen = `${pcBoard.fen().split(' ')[0]} w KQkq - 0 1`;

    const tr = processRelayBoardUpdate(
      { currentFen: STARTING_FEN, myColor: 'b', activeSuggestionUci: null, syncedPlyCount: 0 },
      { type: 'board_state', fen: laggingClockFen, orientation: 'black' }
    );

    expect(tr.kind).toBe('move-applied');
    expect(tr.appliedMoves.map((m) => m.san)).toEqual(['e4']);
    // Turn must advance to Black immediately instead of resetting with stale `w`!
    expect(tr.nextFen.split(' ')[1]).toBe('b');
    expect(tr.shouldSuggest).toBe(true);
    expect(tr.nextSyncedPlyCount).toBe(1);
  });

  it('tracks syncedPlyCount across a 25-ply Live Sync game where every incoming FEN ends in 0 1, and fires Safe Blunder (>= 1/2)', async () => {
    const pcBoard = new Chess();
    let appFen = STARTING_FEN;
    let syncedPlyCount = 0;

    // 25 plies of a real chess game (White to move on ply 24, Black to move after ply 25)
    const plies25 = [
      'e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd3', 'd6',
      'O-O', 'a6', 'Bb3', 'Ba7', 'Re1', 'O-O', 'h3', 'h6', 'Nbd2', 'Re8',
      'Nf1', 'Be6', 'Ng3', 'Qd7', 'Bc2',
    ];

    for (const san of plies25) {
      const mv = pcBoard.move(san);
      expect(mv).not.toBeNull();
      const placement = pcBoard.fen().split(' ')[0];
      // Simulate browser DOM scraper ALWAYS sending fullmoveNumber = 1 (`0 1`)
      const scraperFen = `${placement} ${pcBoard.turn()} KQkq - 0 1`;

      const tr = processRelayBoardUpdate(
        {
          currentFen: appFen,
          myColor: 'b',
          activeSuggestionUci: null,
          syncedPlyCount,
        },
        {
          type: 'board_state',
          fen: scraperFen,
          orientation: 'black',
        }
      );

      expect(tr.kind).toBe('move-applied');
      expect(tr.shouldResetGame).toBe(false);
      syncedPlyCount = tr.nextSyncedPlyCount;
      appFen = tr.nextFen;
    }

    // Even though every scraper FEN ended in `0 1`, syncedPlyCount accurately reached 25!
    expect(syncedPlyCount).toBe(25);

    // Feed a FEN whose fullmoveNumber is still `1` (simulating post-fen-reset DOM frame)
    // along with plyOverride = syncedPlyCount (25) into RyanEngineController with Safe Blunders ON (budget 2).
    const scrapedMidGameFen = `${pcBoard.fen().split(' ')[0]} b - - 0 1`;
    const legal = new Chess(scrapedMidGameFen).moves({ verbose: true });
    // Pick two legal moves: one best (+400 cp) and one safe cushion blunder (+170 cp, cpDrop = 230 cp)
    const bestLegal = legal.find((m) => m.piece === 'r' || m.piece === 'b' || m.piece === 'n') ?? legal[0];
    const blunderLegal =
      legal.find(
        (m) =>
          m.from + m.to !== bestLegal.from + bestLegal.to &&
          m.piece === 'p' &&
          !m.captured
      ) ?? legal[1];
    const bestUci = bestLegal.from + bestLegal.to + (bestLegal.promotion ?? '');
    const blunderUci = blunderLegal.from + blunderLegal.to + (blunderLegal.promotion ?? '');

    let sawSearchMovesProbe = false;
    const mockUci: IUciEngine = {
      isReady: () => true,
      warmup: async () => undefined,
      stop: () => undefined,
      analyze: async (_fen, opts) => {
        if (opts.searchMoves && opts.searchMoves.length > 0) {
          sawSearchMovesProbe = true;
          return {
            bestMove: blunderUci,
            depth: 10,
            elapsedMs: 40,
            lines: [
              { multipv: 1, uci: blunderUci, moverCp: 170, mate: null, depth: 10, pv: [blunderUci] },
            ],
          };
        }
        return {
          bestMove: bestUci,
          depth: 14,
          elapsedMs: 120,
          lines: [
            { multipv: 1, uci: bestUci, moverCp: 400, mate: null, depth: 14, pv: [bestUci] },
          ],
        };
      },
    };
    const mockPolicy: IHumanPolicyModel = {
      name: 'test-maia',
      isFallback: false,
      isReady: () => true,
      warmup: async () => undefined,
      predict: async () => ({
        moves: [
          { uci: bestUci, san: bestLegal.san, probability: 0.45 },
          { uci: blunderUci, san: blunderLegal.san, probability: 0.19 },
        ],
        winProbability: 0.85,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 10,
      }),
    };

    const controller = new RyanEngineController({ policyModel: mockPolicy, uciEngine: mockUci });
    const cfg = {
      ...createDefaultEngineConfig('1000-plus', 'natural'),
      safeBlundersEnabled: true,
      safeBlunderBudget: 2 as const,
    };

    // Defer commit during Live Sync: suggestion fires Safe Blunder, chip stays 0/2 until board reflects move!
    const sug = await controller.suggestMove(scrapedMidGameFen, cfg, {
      plyOverride: syncedPlyCount,
      deferStateCommit: true,
      rng: () => 0.1,
    });

    expect(sawSearchMovesProbe).toBe(true);
    expect(sug).not.toBeNull();
    expect(sug!.isSafeBlunder).toBe(true);
    expect(sug!.uci).toBe(blunderUci);
    expect(sug!.blunderGateStatus).toContain('Fired (Tier 1 Cushion');
    expect(controller.getGameImperfectionState().safeBlundersMade).toBe(0);

    // Once the synced PC board reflects the suggested blunder move, committing updates 0/2 -> 1/2 immediately!
    controller.commitPlayedSuggestion(sug!);
    expect(controller.getGameImperfectionState().safeBlundersMade).toBe(1);

    // Verify armedBlunder bypasses ply < 20 & cooldown < 8 and widens Tier 2 Maia floor to >= 0.08 (180-450 cp)
    const earlyArmedOut = selectMove({
      fen: 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 5',
      config: cfg,
      plyOverride: 8,
      gameState: {
        ...controller.getGameImperfectionState(),
        safeBlundersMade: 1,
        movesSinceLastBlunder: 1,
        armedBlunder: true,
      },
      policy: {
        moves: [
          { uci: 'c1g5', san: 'Bg5', probability: 0.45 },
          { uci: 'a2a3', san: 'a3', probability: 0.09 }, // >= 0.08 armed floor!
        ],
        winProbability: 0.6,
        modelName: 'test-maia',
        isFallback: false,
        inferenceMs: 10,
      },
      uci: {
        bestMove: 'c1g5',
        depth: 14,
        elapsedMs: 100,
        lines: [{ multipv: 1, uci: 'c1g5', moverCp: 160, mate: null, depth: 14, pv: ['c1g5'] }],
      },
      extraBlunderLines: [
        { multipv: 1, uci: 'a2a3', moverCp: -30, mate: null, depth: 10, pv: ['a2a3'] }, // cpDrop = 190 (180..450), moverCp = -30 >= -75!
      ],
      rng: () => 0.99,
    });
    expect(earlyArmedOut.isSafeBlunder).toBe(true);
    expect(earlyArmedOut.uci).toBe('a2a3');
    expect(earlyArmedOut.blunderGateStatus).toContain('Fired (Tier 2 Oversight, -190 cp, Maia 9%)');
  });
});
