import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { STARTING_FEN } from '../../engine';
import {
  processRelayBoardUpdate,
  shouldAutoApplyMyMove,
} from '../syncStateMachine';

describe('Zero-Touch PC-to-Phone Live Sync State Machine', () => {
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
});
