import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  explainMove,
  selectKeyMoveIndices,
  STARTING_FEN,
  type PlySnapshot,
} from '..';

const FORBIDDEN_ENGINE_JARGON = /\b(centipawns?|cp|maia|stockfish|multipv|elo)\b/i;

function makeSnapshot(
  fenBefore: string,
  uci: string,
  overrides: Partial<PlySnapshot> = {}
): PlySnapshot {
  const c = new Chess(fenBefore);
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length === 5 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined;
  const mv = c.move({ from, to, promotion });
  if (!mv) throw new Error(`Illegal test move ${uci} in ${fenBefore}`);

  return {
    ply: overrides.ply ?? 15,
    moveNumber: overrides.moveNumber ?? 8,
    side: mv.color,
    san: mv.san,
    uci,
    fenBefore,
    fenAfter: c.fen(),
    evalBeforeCp: overrides.evalBeforeCp ?? 0,
    evalAfterCp: overrides.evalAfterCp ?? 0,
    mateBefore: overrides.mateBefore ?? null,
    mateAfter: overrides.mateAfter ?? null,
    pvUci: overrides.pvUci ?? [],
    opponentThreatPv: overrides.opponentThreatPv ?? [],
    maiaProb: overrides.maiaProb ?? null,
    isCritical: overrides.isCritical ?? false,
  };
}

function assertNaturalHumanTone(exp: ReturnType<typeof explainMove>): void {
  expect(exp.idea).not.toMatch(FORBIDDEN_ENGINE_JARGON);
  expect(exp.followUp).not.toMatch(FORBIDDEN_ENGINE_JARGON);
  if (exp.stopped) {
    expect(exp.stopped).not.toMatch(FORBIDDEN_ENGINE_JARGON);
  }
}

describe('Offline Post-Game Move & Follow-Up Explainer', () => {
  it('detects a knight fork attacking King and Rook and generates clean arrows', () => {
    // White knight on b5 jumps to c7, forking Black's King on e8 and Rook on a8
    const fen = 'r3k2r/ppp2ppp/8/1N6/8/8/PPP2PPP/R3K2R w KQkq - 0 12';
    const snap = makeSnapshot(fen, 'b5c7', {
      ply: 23,
      moveNumber: 12,
      evalBeforeCp: 120,
      evalAfterCp: 540,
      pvUci: ['e8d8', 'c7a8'],
    });

    const exp = explainMove(snap);
    expect(exp.motifs).toContain('Fork');
    expect(exp.idea.toLowerCase()).toContain('fork');
    expect(exp.idea.toLowerCase()).toContain('king');
    expect(exp.idea.toLowerCase()).toContain('rook');
    expect(exp.playedArrow).toMatchObject({ from: 'b5', to: 'c7', san: 'Nxc7+' });
    expect(exp.followUpArrows).toHaveLength(2);
    expect(exp.followUpArrows[0]).toMatchObject({ from: 'e8', to: 'd8', san: 'Kd8' });
    expect(exp.followUpArrows[1]).toMatchObject({ from: 'c7', to: 'a8', san: 'Nxa8' });
    expect(exp.followUp).toContain('...Kd8');
    expect(exp.followUp).toContain('Nxa8');
    assertNaturalHumanTone(exp);
  });

  it('detects a bishop pin against the enemy King and a rook skewer', () => {
    // True absolute pin: d7 is empty (Black played ...d6), so Bb5 pins Nc6 directly to Ke8
    const fen = 'r1bqkbnr/ppp2ppp/2np4/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 4';
    const snap = makeSnapshot(fen, 'f1b5', {
      ply: 7,
      moveNumber: 4,
      pvUci: ['a7a6', 'b5a4', 'g8f6', 'e1g1'],
    });

    const exp = explainMove(snap);
    expect(exp.motifs).toContain('Pin');
    expect(exp.idea.toLowerCase()).toContain('pins');
    expect(exp.idea).toContain('c6');
    expect(exp.idea).toContain('e8');
    expect(exp.followUpSteps).toHaveLength(4);
    expect(exp.followUp).toContain('...a6');
    expect(exp.followUp).toContain('Ba4');
    assertNaturalHumanTone(exp);

    // Skewer: White rook moves to e1, skewering Black's King on e5 to the Rook on e8
    const skewerFen = '4r3/8/8/4k3/8/8/8/R5K1 w - - 0 40';
    const skewerExp = explainMove(
      makeSnapshot(skewerFen, 'a1e1', {
        ply: 79,
        moveNumber: 40,
        pvUci: ['e5d4', 'e1e8'],
      })
    );
    expect(skewerExp.motifs).toContain('Skewer');
    expect(skewerExp.idea.toLowerCase()).toContain('skewers');
    assertNaturalHumanTone(skewerExp);
  });

  it('detects a discovered check when moving a blocking piece off a rook file', () => {
    // White bishop on e4 moves to b7, uncovering White's rook on e1 giving check to Black's king on e8
    const fen = '4k3/ppp2ppp/8/8/4B3/8/PPP2PPP/4R1K1 w - - 0 20';
    const exp = explainMove(
      makeSnapshot(fen, 'e4b7', {
        ply: 39,
        moveNumber: 20,
        pvUci: ['e8d7', 'b7a8'],
      })
    );
    expect(exp.motifs).toContain('Discovered Check');
    expect(exp.idea.toLowerCase()).toContain('discovered check');
    assertNaturalHumanTone(exp);
  });

  it('detects capturing an undefended / hanging piece', () => {
    // Black knight on e5 is completely undefended; White takes it cleanly with Nxe5
    const fen = 'r2qkb1r/ppp2ppp/2p5/4n3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 7';
    const snap = makeSnapshot(fen, 'f3e5', {
      ply: 13,
      moveNumber: 7,
      evalBeforeCp: 320,
      evalAfterCp: 320,
      pvUci: ['d8d4', 'e5f3'],
    });

    const exp = explainMove(snap);
    expect(exp.motifs).toContain('Free Piece');
    expect(exp.idea.toLowerCase()).toContain('undefended knight');
    expect(exp.idea).toContain('e5');
    assertNaturalHumanTone(exp);
  });

  it('explains threat prevention using opponentThreatPv and emits threatArrow', () => {
    // Black threatens ...Nd4 forking White's Queen on c2 and King/Knight, OR mate on f2.
    // Here Black threatens ...Qxf2# (Scholar's mate!) and White plays g3 to block the queen's diagonal.
    const fen = 'r1bqk1nr/pppp1ppp/2n5/2b1p2q/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
    const snap = makeSnapshot(fen, 'e1g1', {
      ply: 7,
      moveNumber: 4,
      opponentThreatPv: ['h5f2'],
      pvUci: ['g8f6', 'd2d3'],
    });

    // Black has Bc5 + Qh4 threatening ...Qxf2# (checkmate); White plays Qf3 defending f2!
    const mateThreatFen = 'r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P2q/8/PPPP1PPP/RNBQK1NR w KQkq - 4 4';
    const defendSnap = makeSnapshot(mateThreatFen, 'd1f3', {
      ply: 7,
      moveNumber: 4,
      opponentThreatPv: ['h4f2'],
      pvUci: ['g8f6', 'g1e2'],
    });

    const expDefend = explainMove(defendSnap);
    expect(expDefend.stopped).not.toBeNull();
    expect(expDefend.stopped!.toLowerCase()).toContain('mate');
    expect(expDefend.threatArrow).toMatchObject({ from: 'h4', to: 'f2' });
    assertNaturalHumanTone(expDefend);

    // Also test stopping a knight fork threat (...Nd4 forking Queen on c2 and Knight on f3)
    const realForkThreatFen = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPQP1PPP/RNB1K2R w KQkq - 1 6';
    const stopForkSnap = makeSnapshot(realForkThreatFen, 'c2d1', {
      ply: 11,
      moveNumber: 6,
      opponentThreatPv: ['c6d4'],
      pvUci: ['d7d6', 'd2d3'],
    });
    const expStopFork = explainMove(stopForkSnap);
    expect(expStopFork.stopped).not.toBeNull();
    expect(expStopFork.stopped!.toLowerCase()).toContain('fork');
    expect(expStopFork.stopped).toContain('...Nd4');
    expect(expStopFork.threatArrow).toMatchObject({ from: 'c6', to: 'd4' });
    assertNaturalHumanTone(expStopFork);

    // Ensure castling snapshot also passes tone checks
    const expCastle = explainMove(snap);
    expect(expCastle.motifs).toContain('King Safety');
    assertNaturalHumanTone(expCastle);
  });

  it('explains castling and opening minor-piece development naturally', () => {
    const castleFen = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
    const castleExp = explainMove(makeSnapshot(castleFen, 'e1g1', { ply: 7, moveNumber: 4 }));
    expect(castleExp.motifs).toContain('King Safety');
    expect(castleExp.idea.toLowerCase()).toContain('castles kingside');
    assertNaturalHumanTone(castleExp);

    const devFen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const devExp = explainMove(
      makeSnapshot(devFen, 'g1f3', {
        ply: 3,
        moveNumber: 2,
        pvUci: ['b8c6', 'f1b5'],
      })
    );
    expect(devExp.motifs).toContain('Development');
    expect(devExp.idea.toLowerCase()).toContain('develops the knight');
    expect(devExp.followUp).toContain('...Nc6');
    expect(devExp.followUp).toContain('Bb5');
    assertNaturalHumanTone(devExp);
  });

  it('normalizes follow-up PV arrows even if pvUci starts with the played move and ranks top Key Moves', () => {
    const snap = makeSnapshot(STARTING_FEN, 'e2e4', {
      ply: 1,
      moveNumber: 1,
      // Caller passed full PV starting with played move `e2e4`
      pvUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'],
    });
    const exp = explainMove(snap);
    expect(exp.motifs).toContain('Center Control');
    expect(exp.followUpArrows).toHaveLength(3);
    expect(exp.followUpArrows[0]).toMatchObject({ from: 'e7', to: 'e5', san: 'e5' });
    expect(exp.followUpArrows[1]).toMatchObject({ from: 'g1', to: 'f3', san: 'Nf3' });
    expect(exp.followUpSteps[0].fenAfter).toContain('4p3/4P3');
    assertNaturalHumanTone(exp);

    // Key Move selection picks top critical moves cleanly in chronological order
    const plies: PlySnapshot[] = [
      snap,
      makeSnapshot(
        'r3k2r/ppp2ppp/8/1N6/8/8/PPP2PPP/R3K2R w KQkq - 0 12',
        'b5c7',
        { ply: 23, moveNumber: 12, evalBeforeCp: 100, evalAfterCp: 520, isCritical: true }
      ),
      makeSnapshot(
        'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
        'f1b5',
        { ply: 5, moveNumber: 3, evalBeforeCp: 20, evalAfterCp: 45 }
      ),
      makeSnapshot(
        'r2qkb1r/ppp2ppp/2p5/4n3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 7',
        'f3e5',
        { ply: 13, moveNumber: 7, evalBeforeCp: 50, evalAfterCp: 360 }
      ),
    ];
    const keys = selectKeyMoveIndices(plies, 3);
    expect(keys).toHaveLength(3);
    expect(keys).toContain(1); // Fork + 420cp swing must be a Key Move
    expect(keys).toContain(3); // Hanging piece + 310cp swing must be a Key Move
    expect(keys).toEqual([...keys].sort((a, b) => a - b));
  });
});
