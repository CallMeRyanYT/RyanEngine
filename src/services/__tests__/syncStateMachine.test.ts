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
});
