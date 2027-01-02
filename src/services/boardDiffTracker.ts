import { Chess, type Move } from 'chess.js';
import {
  sanitizeFenForMaia,
  STARTING_FEN,
  validateFenStrict,
  type Color,
} from '../engine';

export interface SquareObservation {
  /** Algebraic square name ('a1'..'h8') */
  sq: string;
  /** Normalized visual change score vs previous committed frame (0..1) */
  d: number;
  /** Whether the square currently appears occupied by a piece */
  occ: boolean;
  /** Estimated piece color when occupied */
  col?: Color;
  /** Optional auto-calibrated template symbol ('P','N','B','R','Q','K','p','n','b','r','q','k') */
  tpl?: string;
  /** Template correlation confidence (0..1) */
  conf?: number;
}

export interface PhoneAppFrameEvent {
  type: 'phone_app_frame';
  event: 'startpos' | 'diff' | 'rescan';
  orientation: 'white' | 'black';
  hasTemplates?: boolean;
  squares?: SquareObservation[];
}

export interface BoardDiffMatchResult {
  nextFen: string;
  appliedMoves: Array<{ uci: string; san: string; from: string; to: string; promotion?: string }>;
  score: number;
  kind: 'startpos' | '1-ply' | '2-ply' | 'rescan';
}

export interface PhoneAppBoardEmission {
  fen: string;
  orientation: 'white' | 'black';
  turn: Color;
  source: 'phone-app';
  kind: BoardDiffMatchResult['kind'];
  appliedMoves: BoardDiffMatchResult['appliedMoves'];
}

const CHANGE_SIGNIFICANT_THRESHOLD = 0.14;
const MIN_1PLY_SCORE = 0.45;
const MIN_2PLY_SCORE = 0.75;

/**
 * Exact set of squares whose visual appearance changes when `move` is executed on a board:
 * - Normal / capture: 2 squares (`from`, `to`)
 * - En passant: 3 squares (`from`, `to`, captured pawn square)
 * - Castling (O-O / O-O-O): 4 squares (king `from`/`to` + rook `from`/`to`)
 */
export function getExpectedChangedSquares(move: Move): {
  vacated: string[];
  occupied: Array<{ sq: string; color: Color; piece: string }>;
  all: string[];
} {
  const rank = move.color === 'w' ? '1' : '8';
  const movedPiece = (move.promotion ?? move.piece).toLowerCase();
  const pieceSymbol = move.color === 'w' ? movedPiece.toUpperCase() : movedPiece;

  // Kingside castling (4 changed squares)
  if (move.flags.includes('k')) {
    const kFrom = `e${rank}`;
    const kTo = `g${rank}`;
    const rFrom = `h${rank}`;
    const rTo = `f${rank}`;
    const kingSym = move.color === 'w' ? 'K' : 'k';
    const rookSym = move.color === 'w' ? 'R' : 'r';
    return {
      vacated: [kFrom, rFrom],
      occupied: [
        { sq: kTo, color: move.color, piece: kingSym },
        { sq: rTo, color: move.color, piece: rookSym },
      ],
      all: [kFrom, kTo, rFrom, rTo],
    };
  }

  // Queenside castling (4 changed squares)
  if (move.flags.includes('q')) {
    const kFrom = `e${rank}`;
    const kTo = `c${rank}`;
    const rFrom = `a${rank}`;
    const rTo = `d${rank}`;
    const kingSym = move.color === 'w' ? 'K' : 'k';
    const rookSym = move.color === 'w' ? 'R' : 'r';
    return {
      vacated: [kFrom, rFrom],
      occupied: [
        { sq: kTo, color: move.color, piece: kingSym },
        { sq: rTo, color: move.color, piece: rookSym },
      ],
      all: [kFrom, kTo, rFrom, rTo],
    };
  }

  // En passant capture (3 changed squares)
  if (move.flags.includes('e')) {
    const capturedSq = `${move.to[0]}${move.from[1]}`;
    return {
      vacated: [move.from, capturedSq],
      occupied: [{ sq: move.to, color: move.color, piece: pieceSymbol }],
      all: [move.from, move.to, capturedSq],
    };
  }

  // Normal move or regular capture (2 changed squares)
  return {
    vacated: [move.from],
    occupied: [{ sq: move.to, color: move.color, piece: pieceSymbol }],
    all: [move.from, move.to],
  };
}

function scoreMoveAgainstObservations(
  move: Move,
  obsBySq: Map<string, SquareObservation>,
  significantSquares: SquareObservation[]
): number {
  const expected = getExpectedChangedSquares(move);
  const expectedSet = new Set(expected.all);

  let changeOnExpected = 0;
  let allExpectedChanged = true;
  for (const sq of expected.all) {
    const obs = obsBySq.get(sq);
    const d = obs?.d ?? 0;
    changeOnExpected += d;
    if (d < 0.08) allExpectedChanged = false;
  }
  const meanExpectedChange = changeOnExpected / expected.all.length;

  // Occupancy & color verification on vacated and destination squares
  let stateScore = 0;
  for (const sq of expected.vacated) {
    const obs = obsBySq.get(sq);
    if (!obs) continue;
    if (!obs.occ) {
      stateScore += 0.36;
    } else {
      stateScore -= 0.45;
    }
  }
  for (const dst of expected.occupied) {
    const obs = obsBySq.get(dst.sq);
    if (!obs) continue;
    if (obs.occ) {
      stateScore += 0.34;
      if (obs.col === dst.color) {
        stateScore += 0.22;
      } else if (obs.col && obs.col !== dst.color) {
        stateScore -= 0.30;
      }
      if (obs.tpl && (obs.conf ?? 0) >= 0.55) {
        if (obs.tpl === dst.piece) {
          stateScore += 0.16;
        } else if (obs.tpl.toLowerCase() === dst.piece.toLowerCase()) {
          stateScore += 0.05;
        }
      }
    } else {
      stateScore -= 0.50;
    }
  }

  // Penalize high-change squares NOT explained by this move
  let unexplainedChange = 0;
  for (const obs of significantSquares) {
    if (!expectedSet.has(obs.sq)) {
      unexplainedChange += obs.d;
    }
  }

  // Prefer queen promotion by default unless template strongly disagrees
  let promoTiebreak = 0;
  if (move.promotion) {
    promoTiebreak = move.promotion === 'q' ? 0.04 : 0;
  }

  // Slight structural bonus when a 3-sq (en passant) or 4-sq (castling) move cleanly
  // explains ALL its expected squares (preventing a 2-sq subset move from tying)
  const multiSquareBonus =
    allExpectedChanged && expected.all.length > 2 ? 0.14 * (expected.all.length - 2) : 0;

  return (
    meanExpectedChange * 1.15 +
    stateScore / expected.all.length +
    multiSquareBonus +
    promoTiebreak -
    unexplainedChange * 0.65
  );
}

function scoreTwoPlySequence(
  m1: Move,
  m2: Move,
  afterChess: Chess,
  obsBySq: Map<string, SquareObservation>,
  significantSquares: SquareObservation[]
): number {
  const e1 = getExpectedChangedSquares(m1);
  const e2 = getExpectedChangedSquares(m2);
  const unionSet = new Set([...e1.all, ...e2.all]);

  let expectedChangeSum = 0;
  for (const sq of unionSet) {
    expectedChangeSum += obsBySq.get(sq)?.d ?? 0;
  }
  const meanExpected = expectedChangeSum / unionSet.size;

  let stateMatch = 0;
  for (const sq of unionSet) {
    const obs = obsBySq.get(sq);
    if (!obs) continue;
    const piece = afterChess.get(sq as Parameters<Chess['get']>[0]);
    if (!piece) {
      stateMatch += obs.occ ? -0.42 : 0.35;
    } else {
      if (obs.occ) {
        stateMatch += 0.32;
        if (obs.col === piece.color) stateMatch += 0.20;
        else if (obs.col) stateMatch -= 0.25;
      } else {
        stateMatch -= 0.48;
      }
    }
  }

  let unexplained = 0;
  for (const obs of significantSquares) {
    if (!unionSet.has(obs.sq)) unexplained += obs.d;
  }

  return meanExpected * 1.1 + stateMatch / unionSet.size - unexplained * 0.65;
}

/**
 * Match per-square visual diff observations against legal moves from `currentFen`
 * using `chess.js`. Supports normal moves, captures, en passant (3 squares),
 * castling (4 squares), promotion, and rapid 2-ply catch-up.
 */
export function matchLegalMoveFromDiff(
  currentFen: string,
  squares: readonly SquareObservation[]
): BoardDiffMatchResult | null {
  if (!squares || squares.length === 0) return null;

  let chess: Chess;
  try {
    chess = new Chess(sanitizeFenForMaia(currentFen));
  } catch {
    return null;
  }
  if (chess.isGameOver()) return null;

  const obsBySq = new Map<string, SquareObservation>();
  for (const s of squares) {
    obsBySq.set(s.sq.toLowerCase(), s);
  }

  const significant = squares
    .filter((s) => s.d >= CHANGE_SIGNIFICANT_THRESHOLD)
    .sort((a, b) => b.d - a.d);

  if (significant.length === 0) return null;

  const legalMoves = chess.moves({ verbose: true });
  if (legalMoves.length === 0) return null;

  // 1. Evaluate all 1-ply legal moves
  let best1: { move: Move; score: number } | null = null;
  for (const mv of legalMoves) {
    const score = scoreMoveAgainstObservations(mv, obsBySq, significant);
    if (!best1 || score > best1.score) {
      best1 = { move: mv, score };
    }
  }

  // Count how many high-change squares remain unexplained by best 1-ply move
  const unexplainedHigh = best1
    ? significant.filter(
        (s) => s.d >= 0.20 && !getExpectedChangedSquares(best1!.move).all.includes(s.sq)
      ).length
    : significant.length;

  // 2. If 2+ high-change squares remain unexplained, check 2-ply legal catch-up
  let best2: { m1: Move; m2: Move; nextFen: string; score: number } | null = null;
  if (unexplainedHigh >= 2 && significant.length >= 3) {
    const hotSquares = new Set(significant.slice(0, 6).map((s) => s.sq));
    const cand1 = legalMoves.filter(
      (m) => hotSquares.has(m.from) || hotSquares.has(m.to)
    );
    for (const m1 of cand1) {
      const c1 = new Chess(chess.fen());
      try {
        c1.move({ from: m1.from, to: m1.to, promotion: m1.promotion });
      } catch {
        continue;
      }
      const replies = c1
        .moves({ verbose: true })
        .filter((m) => hotSquares.has(m.from) || hotSquares.has(m.to));
      for (const m2 of replies) {
        const c2 = new Chess(c1.fen());
        try {
          c2.move({ from: m2.from, to: m2.to, promotion: m2.promotion });
        } catch {
          continue;
        }
        const score = scoreTwoPlySequence(m1, m2, c2, obsBySq, significant);
        if (!best2 || score > best2.score) {
          best2 = { m1, m2, nextFen: c2.fen(), score };
        }
      }
    }
  }

  if (best2 && best2.score >= MIN_2PLY_SCORE && (!best1 || best2.score > best1.score + 0.12)) {
    const { m1, m2, nextFen, score } = best2;
    return {
      nextFen,
      appliedMoves: [
        {
          uci: `${m1.from}${m1.to}${m1.promotion ?? ''}`,
          san: m1.san,
          from: m1.from,
          to: m1.to,
          promotion: m1.promotion,
        },
        {
          uci: `${m2.from}${m2.to}${m2.promotion ?? ''}`,
          san: m2.san,
          from: m2.from,
          to: m2.to,
          promotion: m2.promotion,
        },
      ],
      score,
      kind: '2-ply',
    };
  }

  if (best1 && best1.score >= MIN_1PLY_SCORE) {
    const c = new Chess(chess.fen());
    const mv = best1.move;
    c.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    return {
      nextFen: c.fen(),
      appliedMoves: [
        {
          uci: `${mv.from}${mv.to}${mv.promotion ?? ''}`,
          san: mv.san,
          from: mv.from,
          to: mv.to,
          promotion: mv.promotion,
        },
      ],
      score: best1.score,
      kind: '1-ply',
    };
  }

  return null;
}

/**
 * Fallback full-board FEN reconstruction from calibrated piece templates
 * (for mid-game joins, Chess.com puzzles, or manual `Rescan Board`).
 */
export function reconstructFenFromTemplates(
  squares: readonly SquareObservation[],
  turn: Color = 'w'
): string | null {
  if (squares.length !== 64) return null;
  const grid: Array<Array<string | null>> = Array.from({ length: 8 }, () =>
    new Array<string | null>(8).fill(null)
  );
  let whiteKings = 0;
  let blackKings = 0;

  for (const s of squares) {
    if (!s.occ) continue;
    const sym = s.tpl;
    if (!sym || !/^[PNBRQKpnbrqk]$/.test(sym) || (s.conf ?? 0) < 0.45) {
      return null;
    }
    const fileIdx = s.sq.charCodeAt(0) - 'a'.charCodeAt(0);
    const rankNum = Number(s.sq[1]);
    const row = 8 - rankNum;
    if (fileIdx < 0 || fileIdx > 7 || row < 0 || row > 7) continue;
    grid[row][fileIdx] = sym;
    if (sym === 'K') whiteKings += 1;
    if (sym === 'k') blackKings += 1;
  }

  if (whiteKings !== 1 || blackKings !== 1) return null;

  const ranks: string[] = [];
  for (let r = 0; r < 8; r += 1) {
    let empty = 0;
    let str = '';
    for (let f = 0; f < 8; f += 1) {
      const ch = grid[r][f];
      if (!ch) {
        empty += 1;
      } else {
        if (empty > 0) {
          str += String(empty);
          empty = 0;
        }
        str += ch;
      }
    }
    if (empty > 0) str += String(empty);
    ranks.push(str);
  }

  const candidate = `${ranks.join('/')} ${turn} KQkq - 0 1`;
  const valid = validateFenStrict(candidate);
  return valid.ok ? valid.fen : null;
}

/**
 * Stateful Phone App Sync tracker pairing native `BoardVisionEngine` emissions
 * with `chess.js` legal-move matching.
 */
export class BoardDiffTracker {
  private currentFen: string = STARTING_FEN;
  private orientation: 'white' | 'black' = 'white';

  public reset(fen: string = STARTING_FEN, orientation?: 'white' | 'black'): void {
    this.currentFen = sanitizeFenForMaia(fen);
    if (orientation) this.orientation = orientation;
  }

  public getCurrentFen(): string {
    return this.currentFen;
  }

  public getOrientation(): 'white' | 'black' {
    return this.orientation;
  }

  public processFrame(
    frame: PhoneAppFrameEvent,
    externalCurrentFen?: string
  ): PhoneAppBoardEmission | null {
    if (externalCurrentFen) {
      try {
        this.currentFen = sanitizeFenForMaia(externalCurrentFen);
      } catch {
        // retain prior FEN
      }
    }
    this.orientation = frame.orientation === 'black' ? 'black' : 'white';

    if (frame.event === 'startpos') {
      this.currentFen = STARTING_FEN;
      return {
        fen: STARTING_FEN,
        orientation: this.orientation,
        turn: 'w',
        source: 'phone-app',
        kind: 'startpos',
        appliedMoves: [],
      };
    }

    const squares = frame.squares ?? [];
    if (squares.length === 0) return null;

    // 1. Prefer exact legal-move diff matching from current chess.js state
    const matched = matchLegalMoveFromDiff(this.currentFen, squares);
    if (matched) {
      this.currentFen = matched.nextFen;
      const turn: Color = matched.nextFen.split(/\s+/)[1] === 'b' ? 'b' : 'w';
      return {
        fen: matched.nextFen,
        orientation: this.orientation,
        turn,
        source: 'phone-app',
        kind: matched.kind,
        appliedMoves: matched.appliedMoves,
      };
    }

    // 2. Mid-game join / Chess.com Puzzles / explicit Rescan fallback via template reconstruction
    if (frame.event === 'rescan' && frame.hasTemplates) {
      const turnHint: Color = this.orientation === 'black' ? 'b' : 'w';
      const reconstructed = reconstructFenFromTemplates(squares, turnHint);
      if (reconstructed) {
        this.currentFen = reconstructed;
        const turn: Color = reconstructed.split(/\s+/)[1] === 'b' ? 'b' : 'w';
        return {
          fen: reconstructed,
          orientation: this.orientation,
          turn,
          source: 'phone-app',
          kind: 'rescan',
          appliedMoves: [],
        };
      }
    }

    return null;
  }
}
