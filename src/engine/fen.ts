import { Chess, type Square } from 'chess.js';
import type { Color, MoveDiffResult } from './types';

export const STARTING_FEN =
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/**
 * Strip castling rights whose king or rook are not on their original home squares,
 * matching python-chess `Board.clean_castling_rights()`.
 */
export function cleanCastlingRights(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 2) return fen.trim();

  const placement = parts[0];
  const turn = parts[1];
  const castling = parts[2] ?? '-';
  const ep = parts[3] ?? '-';
  const halfmove = parts[4] ?? '0';
  const fullmove = parts[5] ?? '1';

  if (castling === '-' || !/^[KQkq]+$/.test(castling)) {
    return `${placement} ${turn} ${castling} ${ep} ${halfmove} ${fullmove}`;
  }

  const rows = placement.split('/');
  if (rows.length !== 8) {
    return `${placement} ${turn} ${castling} ${ep} ${halfmove} ${fullmove}`;
  }

  const pieceAt = (rankIndexFromBottom: number, fileIndex: number): string | null => {
    const row = rows[7 - rankIndexFromBottom];
    if (!row) return null;
    let f = 0;
    for (const ch of row) {
      if (ch >= '1' && ch <= '8') {
        f += Number(ch);
      } else {
        if (f === fileIndex) return ch;
        f += 1;
      }
      if (f > fileIndex) return null;
    }
    return null;
  };

  const kept = [...castling].filter((flag) => {
    const isWhite = flag === flag.toUpperCase();
    const rank = isWhite ? 0 : 7;
    const rookFile = flag.toLowerCase() === 'k' ? 7 : 0;
    return (
      pieceAt(rank, 4) === (isWhite ? 'K' : 'k') &&
      pieceAt(rank, rookFile) === (isWhite ? 'R' : 'r')
    );
  });

  const cleanedCastling = kept.length > 0 ? kept.join('') : '-';
  return `${placement} ${turn} ${cleanedCastling} ${ep} ${halfmove} ${fullmove}`;
}

/**
 * Normalize and sanitize a FEN via chess.js for Maia-2 inference and Stockfish:
 * - Cleans stale castling flags
 * - Removes pseudo en-passant squares when no legal en-passant capture exists
 * - Ensures canonical 6-field FEN output
 */
export function sanitizeFenForMaia(rawFen: string): string {
  const withCleanCastling = cleanCastlingRights(rawFen);
  const parts = withCleanCastling.split(/\s+/);
  const padded = [
    parts[0] ?? '',
    parts[1] ?? 'w',
    parts[2] ?? '-',
    parts[3] ?? '-',
    parts[4] ?? '0',
    parts[5] ?? '1',
  ].join(' ');

  let chess: Chess;
  try {
    chess = new Chess(padded);
  } catch {
    // Retry without en-passant square if external source supplied an invalid ep target
    const withoutEp = [
      parts[0] ?? '',
      parts[1] ?? 'w',
      parts[2] ?? '-',
      '-',
      parts[4] ?? '0',
      parts[5] ?? '1',
    ].join(' ');
    chess = new Chess(withoutEp);
  }

  const canonical = chess.fen();
  const cParts = canonical.split(/\s+/);
  if (cParts[3] !== '-') {
    const hasLegalEp = chess.moves({ verbose: true }).some((m) => m.flags.includes('e'));
    if (!hasLegalEp) {
      cParts[3] = '-';
      return cParts.join(' ');
    }
  }
  return canonical;
}

/**
 * Vertically mirror a UCI move (a2a4 <-> a7a5), keeping any promotion letter.
 */
export function mirrorUciMove(uci: string): string {
  if (uci.length < 4) return uci;
  const flipSq = (sq: string) => sq[0] + String(9 - Number(sq[1]));
  return flipSq(uci.slice(0, 2)) + flipSq(uci.slice(2, 4)) + uci.slice(4);
}

/**
 * Extract 4-field position key (placement + side to move + castling + ep)
 * for opening book lookups and board equivalence checks.
 */
export function positionKeyFromFen(fen: string): string {
  const parts = sanitizeFenForMaia(fen).split(/\s+/);
  return `${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]}`;
}

/**
 * Extract only board placement + side-to-move (useful for fuzzy PC relay diffing
 * where external DOM scrapers cannot always infer castling/ep flags directly).
 */
export function placementAndTurnFromFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  return `${parts[0] ?? ''} ${parts[1] ?? 'w'}`;
}

export function placementOnlyFromFen(fen: string): string {
  return fen.trim().split(/\s+/)[0] ?? '';
}

export function getTurnFromFen(fen: string): Color {
  const parts = fen.trim().split(/\s+/);
  return parts[1] === 'b' ? 'b' : 'w';
}

export function getPlyFromFen(fen: string): number {
  const parts = fen.trim().split(/\s+/);
  const fullmove = Math.max(1, Number.parseInt(parts[5] ?? '1', 10) || 1);
  const turn = parts[1] === 'b' ? 1 : 0;
  return (fullmove - 1) * 2 + turn;
}

export function isStartingPlacement(fen: string): boolean {
  return placementOnlyFromFen(fen) === placementOnlyFromFen(STARTING_FEN);
}

export function validateFenStrict(fen: string): { ok: true; fen: string } | { ok: false; error: string } {
  try {
    const cleaned = sanitizeFenForMaia(fen);
    new Chess(cleaned);
    return { ok: true, fen: cleaned };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid FEN string',
    };
  }
}

export function uciToParts(uci: string): { from: Square; to: Square; promotion?: string } {
  const from = uci.slice(0, 2) as Square;
  const to = uci.slice(2, 4) as Square;
  const promotion = uci.length > 4 ? uci[4].toLowerCase() : undefined;
  return { from, to, promotion };
}

/**
 * Compare a previous committed FEN with an incoming FEN (e.g. from PC relay)
 * and find the exact 1-ply (or 2-ply if two fast moves elapsed between polls)
 * legal move sequence that produces the target board placement.
 *
 * Resilient to lagging browser DOM clocks: a legal 1-ply chess move always changes
 * the placement of the side to move and can never equal a 2-ply placement, so if
 * a 1-ply legal move uniquely produces `targetPlacement` even while the browser's
 * DOM clock briefly reports the previous turn, we match it immediately in O(30).
 */
export function diffFenMove(prevFen: string, nextFen: string): MoveDiffResult {
  const targetPlacement = placementOnlyFromFen(nextFen);
  const targetTurn = nextFen.trim().split(/\s+/)[1]; // may be omitted or inferred by relay

  if (placementOnlyFromFen(prevFen) === targetPlacement) {
    return { matched: true, moves: [] };
  }

  let base: Chess;
  try {
    base = new Chess(sanitizeFenForMaia(prevFen));
  } catch {
    return { matched: false, moves: [] };
  }

  const legal1 = base.moves({ verbose: true });
  let laggingClockFallback1Ply: MoveDiffResult | null = null;
  // 1-ply search
  for (const m of legal1) {
    base.move(m);
    const matchesPlacement = placementOnlyFromFen(base.fen()) === targetPlacement;
    if (matchesPlacement) {
      const matchesTurn = !targetTurn || targetTurn === '?' || base.turn() === targetTurn;
      const moveRecord = {
        uci: m.from + m.to + (m.promotion ?? ''),
        san: m.san,
        from: m.from,
        to: m.to,
        promotion: m.promotion,
      };
      if (matchesTurn) {
        return { matched: true, moves: [moveRecord] };
      }
      if (!laggingClockFallback1Ply) {
        laggingClockFallback1Ply = { matched: true, moves: [moveRecord] };
      }
    }
    base.undo();
  }

  if (laggingClockFallback1Ply) {
    return laggingClockFallback1Ply;
  }

  // 2-ply search (handles premoves or rapid blitz move + reply within a single observer tick)
  let laggingClockFallback2Ply: MoveDiffResult | null = null;
  for (const m1 of legal1) {
    base.move(m1);
    const legal2 = base.moves({ verbose: true });
    for (const m2 of legal2) {
      base.move(m2);
      const matchesPlacement = placementOnlyFromFen(base.fen()) === targetPlacement;
      if (matchesPlacement) {
        const matchesTurn = !targetTurn || targetTurn === '?' || base.turn() === targetTurn;
        const pair = [
          {
            uci: m1.from + m1.to + (m1.promotion ?? ''),
            san: m1.san,
            from: m1.from,
            to: m1.to,
            promotion: m1.promotion,
          },
          {
            uci: m2.from + m2.to + (m2.promotion ?? ''),
            san: m2.san,
            from: m2.from,
            to: m2.to,
            promotion: m2.promotion,
          },
        ];
        if (matchesTurn) {
          return { matched: true, moves: pair };
        }
        if (!laggingClockFallback2Ply) {
          laggingClockFallback2Ply = { matched: true, moves: pair };
        }
      }
      base.undo();
    }
    base.undo();
  }

  return laggingClockFallback2Ply ?? { matched: false, moves: [] };
}

/**
 * Symmetric turn-resilient move diffing for Live Sync:
 * 1. Tries standard 1-ply and 2-ply legal diffing from `prevFen` (including lagging DOM turn recovery).
 * 2. If `prevFen` had an inferred/stale side-to-move (e.g., joined mid-game when the
 *    observer couldn't determine turn), also tests a 1-ply legal move from the opposite
 *    turn (with cleaned `KQkq` castling) so White and Black moves self-heal cleanly.
 */
export function diffFenMoveWithTurnRecovery(
  prevFen: string,
  nextFen: string
): MoveDiffResult & { recoveredTurn?: Color } {
  const direct = diffFenMove(prevFen, nextFen);
  if (direct.matched) {
    return direct;
  }

  const parts = sanitizeFenForMaia(prevFen).split(/\s+/);
  const flippedTurn: Color = parts[1] === 'w' ? 'b' : 'w';
  const castling = parts[2] === '-' ? 'KQkq' : parts[2];
  const flippedFen = cleanCastlingRights(
    `${parts[0]} ${flippedTurn} ${castling} - ${parts[4] ?? '0'} ${parts[5] ?? '1'}`
  );

  let base: Chess;
  try {
    base = new Chess(sanitizeFenForMaia(flippedFen));
  } catch {
    return { matched: false, moves: [] };
  }

  const targetPlacement = placementOnlyFromFen(nextFen);
  const targetTurn = nextFen.trim().split(/\s+/)[1];
  let fallback: (MoveDiffResult & { recoveredTurn?: Color }) | null = null;
  for (const m of base.moves({ verbose: true })) {
    base.move(m);
    const matchesPlacement = placementOnlyFromFen(base.fen()) === targetPlacement;
    if (matchesPlacement) {
      const matchesTurn = !targetTurn || targetTurn === '?' || base.turn() === targetTurn;
      const result = {
        matched: true,
        recoveredTurn: flippedTurn,
        moves: [
          {
            uci: m.from + m.to + (m.promotion ?? ''),
            san: m.san,
            from: m.from,
            to: m.to,
            promotion: m.promotion,
          },
        ],
      };
      if (matchesTurn) {
        return result;
      }
      if (!fallback) fallback = result;
    }
    base.undo();
  }

  return fallback ?? { matched: false, moves: [] };
}
