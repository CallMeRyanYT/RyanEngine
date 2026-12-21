import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { STARTING_FEN } from '../../engine';
import { previewReply, positionRandom, processRelayBoardUpdate } from '../syncStateMachine';

describe('Local reply previews', () => {
  const reply = { fen: STARTING_FEN, from: 'e2', to: 'e4' };

  it('rejects stale, wrong-side and illegal suggestions', () => {
    expect(previewReply(STARTING_FEN, 'w', null)).toBeNull();
    expect(previewReply(STARTING_FEN, 'b', reply)).toBeNull();
    expect(previewReply(STARTING_FEN, 'w', { ...reply, to: 'e5' })).toBeNull();
    expect(previewReply(STARTING_FEN, 'w', { ...reply, fen: '' })).toBeNull();
  });

  it('projects e4, then accepts the actual two-ply update from the original position', () => {
    const game = new Chess();
    game.move('e4');
    expect(previewReply(STARTING_FEN, 'w', reply)).toBe(game.fen());
    game.undo();
    game.move('d4');
    game.move('d5');
    const result = processRelayBoardUpdate(
      { currentFen: STARTING_FEN, myColor: 'w', activeSuggestionUci: 'e2e4' },
      { type: 'board_state', fen: game.fen().replace(' w ', ' ? ') }
    );
    expect(result.appliedMoves.map(m => m.san)).toEqual(['d4', 'd5']);
    expect(result.nextFen).toBe(game.fen());
    expect(result.shouldSuggest).toBe(true);
  });

  it('handles black castling, en passant and promotion', () => {
    for (const [fen, move] of [
      ['4k2r/8/8/8/8/8/8/4K3 b k - 0 1', 'e8g8'],
      ['7k/8/8/3pP3/8/8/8/4K3 w - d6 0 2', 'e5d6'],
      ['7k/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8n'],
    ]) {
      const board = new Chess(fen);
      const side = board.turn();
      const { from, to, promotion } = board.move(move);
      expect(previewReply(fen, side, { fen, from, to, promotion })).toBe(board.fen());
    }
  });

  it('uses the same weighted draws for each device on a shared position', () => {
    const pc = positionRandom(STARTING_FEN);
    const phone = positionRandom(STARTING_FEN);
    expect([pc(), pc()]).toEqual([phone(), phone()]);
  });
});
