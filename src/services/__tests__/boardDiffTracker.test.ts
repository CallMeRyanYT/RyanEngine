import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  BoardDiffTracker,
  matchLegalMoveFromDiff,
  type SquareObservation,
} from '../boardDiffTracker';
import { STARTING_FEN } from '../../engine';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

/**
 * Helper: synthesize realistic 64-square visual observations for transitioning from
 * `beforeFen` to `afterFen`, including small background noise on untouched squares.
 */
function simulateBoardFrame(
  beforeFen: string,
  afterFen: string,
  withTemplates = false
): SquareObservation[] {
  const before = new Chess(beforeFen);
  const after = new Chess(afterFen);
  const out: SquareObservation[] = [];

  for (let rank = 1; rank <= 8; rank += 1) {
    for (const file of FILES) {
      const sq = `${file}${rank}` as Parameters<Chess['get']>[0];
      const pBefore = before.get(sq);
      const pAfter = after.get(sq);
      const changed =
        Boolean(pBefore) !== Boolean(pAfter) ||
        pBefore?.color !== pAfter?.color ||
        pBefore?.type !== pAfter?.type;

      const sym = pAfter
        ? pAfter.color === 'w'
          ? pAfter.type.toUpperCase()
          : pAfter.type.toLowerCase()
        : undefined;

      out.push({
        sq,
        d: changed ? 0.62 : 0.02,
        occ: Boolean(pAfter),
        col: pAfter ? pAfter.color : undefined,
        tpl: withTemplates ? sym : undefined,
        conf: withTemplates && sym ? 0.88 : undefined,
      });
    }
  }
  return out;
}

describe('BoardDiffTracker & matchLegalMoveFromDiff (Phone App Sync)', () => {
  it('matches normal 2-square opening moves and preserves exact chess.js turn & ep', () => {
    const c = new Chess(STARTING_FEN);
    c.move('e4');
    const afterE4 = c.fen();

    const obs = simulateBoardFrame(STARTING_FEN, afterE4);
    const match = matchLegalMoveFromDiff(STARTING_FEN, obs);
    expect(match).not.toBeNull();
    expect(match!.kind).toBe('1-ply');
    expect(match!.appliedMoves).toHaveLength(1);
    expect(match!.appliedMoves[0].uci).toBe('e2e4');
    expect(match!.appliedMoves[0].san).toBe('e4');
    expect(match!.nextFen).toBe(afterE4);
  });

  it('matches captures (2 changed squares with destination color change)', () => {
    const beforeFen = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2';
    const c = new Chess(beforeFen);
    c.move('exd5');
    const afterFen = c.fen();

    const obs = simulateBoardFrame(beforeFen, afterFen);
    const match = matchLegalMoveFromDiff(beforeFen, obs);
    expect(match).not.toBeNull();
    expect(match!.appliedMoves[0].uci).toBe('e4d5');
    expect(match!.appliedMoves[0].san).toBe('exd5');
    expect(match!.nextFen).toBe(afterFen);
  });

  it('matches en passant capture (3 changed squares)', () => {
    const beforeFen = 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3';
    const c = new Chess(beforeFen);
    c.move('exd6');
    const afterFen = c.fen();

    const obs = simulateBoardFrame(beforeFen, afterFen);
    const match = matchLegalMoveFromDiff(beforeFen, obs);
    expect(match).not.toBeNull();
    expect(match!.appliedMoves[0].uci).toBe('e5d6');
    expect(match!.appliedMoves[0].san).toBe('exd6');
    expect(match!.nextFen).toBe(afterFen);
  });

  it('matches White kingside castling O-O (4 changed squares)', () => {
    const beforeFen = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
    const c = new Chess(beforeFen);
    c.move('O-O');
    const afterFen = c.fen();

    const obs = simulateBoardFrame(beforeFen, afterFen);
    const match = matchLegalMoveFromDiff(beforeFen, obs);
    expect(match).not.toBeNull();
    expect(match!.appliedMoves[0].san).toBe('O-O');
    expect(match!.appliedMoves[0].uci).toBe('e1g1');
    expect(match!.nextFen).toBe(afterFen);
  });

  it('matches Black queenside castling O-O-O (4 changed squares)', () => {
    const beforeFen = 'r3kbnr/pppqpppp/2np4/8/3PP3/2N2N2/PPP2PPP/R1BQKB1R b KQkq - 2 5';
    const c = new Chess(beforeFen);
    c.move('O-O-O');
    const afterFen = c.fen();

    const obs = simulateBoardFrame(beforeFen, afterFen);
    const match = matchLegalMoveFromDiff(beforeFen, obs);
    expect(match).not.toBeNull();
    expect(match!.appliedMoves[0].san).toBe('O-O-O');
    expect(match!.appliedMoves[0].uci).toBe('e8c8');
    expect(match!.nextFen).toBe(afterFen);
  });

  it('catches up cleanly when 2 plies happen between throttled capture frames', () => {
    const c = new Chess(STARTING_FEN);
    c.move('e4');
    c.move('c5');
    const after2 = c.fen();

    const obs = simulateBoardFrame(STARTING_FEN, after2);
    const match = matchLegalMoveFromDiff(STARTING_FEN, obs);
    expect(match).not.toBeNull();
    expect(match!.kind).toBe('2-ply');
    expect(match!.appliedMoves.map((m) => m.uci)).toEqual(['e2e4', 'c7c5']);
    expect(match!.nextFen).toBe(after2);
  });

  it('supports stateful BoardDiffTracker startpos -> moves -> mid-game template rescan', () => {
    const tracker = new BoardDiffTracker();
    const startEmit = tracker.processFrame({
      type: 'phone_app_frame',
      event: 'startpos',
      orientation: 'white',
    });
    expect(startEmit).not.toBeNull();
    expect(startEmit!.fen).toBe(STARTING_FEN);
    expect(startEmit!.source).toBe('phone-app');

    // Play 1. d4
    const c = new Chess(STARTING_FEN);
    c.move('d4');
    const d4Fen = c.fen();
    const d4Emit = tracker.processFrame({
      type: 'phone_app_frame',
      event: 'diff',
      orientation: 'white',
      squares: simulateBoardFrame(STARTING_FEN, d4Fen),
    });
    expect(d4Emit?.fen).toBe(d4Fen);
    expect(d4Emit?.turn).toBe('b');

    // Mid-game / puzzle jump via calibrated full-board template rescan
    const puzzleFen = 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 1';
    const rescanObs = simulateBoardFrame(d4Fen, puzzleFen, true);
    const rescanEmit = tracker.processFrame({
      type: 'phone_app_frame',
      event: 'rescan',
      orientation: 'white',
      hasTemplates: true,
      squares: rescanObs,
    });
    expect(rescanEmit).not.toBeNull();
    expect(rescanEmit!.kind).toBe('rescan');
    expect(rescanEmit!.fen.split(' ')[0]).toBe(puzzleFen.split(' ')[0]);
  });
});
