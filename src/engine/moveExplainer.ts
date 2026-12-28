import { Chess, type Move, type PieceSymbol, type Square } from 'chess.js';
import { cleanCastlingRights, sanitizeFenForMaia, uciToParts } from './fen';
import type { Color, MoveArrowSpec, MoveExplanation, PlySnapshot } from './types';

const PIECE_VALUE: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 100,
};

const PIECE_NAME: Record<PieceSymbol, string> = {
  p: 'pawn',
  n: 'knight',
  b: 'bishop',
  r: 'rook',
  q: 'queen',
  k: 'king',
};

const FILES = 'abcdefgh';
const ORTHO_DIRS: ReadonlyArray<[number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIAG_DIRS: ReadonlyArray<[number, number]> = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];
const ALL_RAY_DIRS: ReadonlyArray<[number, number]> = [...ORTHO_DIRS, ...DIAG_DIRS];
const KNIGHT_OFFSETS: ReadonlyArray<[number, number]> = [
  [1, 2],
  [2, 1],
  [2, -1],
  [1, -2],
  [-1, -2],
  [-2, -1],
  [-2, 1],
  [-1, 2],
];

interface BoardPiece {
  color: Color;
  type: PieceSymbol;
  square: Square;
  file: number;
  rank: number;
}

type Grid = Array<Array<BoardPiece | null>>;

function oppositeColor(c: Color): Color {
  return c === 'w' ? 'b' : 'w';
}

function squareToCoords(sq: string): { file: number; rank: number } {
  return {
    file: sq.charCodeAt(0) - 97,
    rank: Number(sq[1]) - 1,
  };
}

function buildGrid(chess: Chess): Grid {
  const grid: Grid = Array.from({ length: 8 }, () => new Array<BoardPiece | null>(8).fill(null));
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const cell = board[r][f];
      if (cell) {
        const rank = 7 - r;
        grid[rank][f] = {
          color: cell.color,
          type: cell.type,
          square: cell.square as Square,
          file: f,
          rank,
        };
      }
    }
  }
  return grid;
}

function pieceAt(grid: Grid, file: number, rank: number): BoardPiece | null {
  if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
  return grid[rank][file];
}

function allPieces(grid: Grid, color?: Color): BoardPiece[] {
  const out: BoardPiece[] = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = grid[r][f];
      if (p && (!color || p.color === color)) out.push(p);
    }
  }
  return out;
}

function sliderMatchesDir(type: PieceSymbol, df: number, dr: number): boolean {
  const isOrtho = df === 0 || dr === 0;
  if (type === 'q') return true;
  if (type === 'r') return isOrtho;
  if (type === 'b') return !isOrtho;
  return false;
}

/**
 * Return all pieces of `attackerColor` directly attacking `(targetFile, targetRank)`.
 */
function getAttackersOfSquare(
  grid: Grid,
  targetFile: number,
  targetRank: number,
  attackerColor: Color
): BoardPiece[] {
  const attackers: BoardPiece[] = [];

  // Pawns
  const pawnSourceRank = attackerColor === 'w' ? targetRank - 1 : targetRank + 1;
  for (const df of [-1, 1]) {
    const p = pieceAt(grid, targetFile + df, pawnSourceRank);
    if (p && p.color === attackerColor && p.type === 'p') attackers.push(p);
  }

  // Knights
  for (const [df, dr] of KNIGHT_OFFSETS) {
    const p = pieceAt(grid, targetFile + df, targetRank + dr);
    if (p && p.color === attackerColor && p.type === 'n') attackers.push(p);
  }

  // King
  for (let df = -1; df <= 1; df++) {
    for (let dr = -1; dr <= 1; dr++) {
      if (df === 0 && dr === 0) continue;
      const p = pieceAt(grid, targetFile + df, targetRank + dr);
      if (p && p.color === attackerColor && p.type === 'k') attackers.push(p);
    }
  }

  // Sliders (R, B, Q)
  for (const [df, dr] of ALL_RAY_DIRS) {
    let f = targetFile + df;
    let r = targetRank + dr;
    while (f >= 0 && f < 8 && r >= 0 && r < 8) {
      const p = grid[r][f];
      if (p) {
        if (p.color === attackerColor && sliderMatchesDir(p.type, df, dr)) {
          attackers.push(p);
        }
        break;
      }
      f += df;
      r += dr;
    }
  }

  return attackers;
}

/**
 * Return all enemy pieces directly attacked by `piece` from its current square.
 */
function getEnemyTargetsAttackedBy(grid: Grid, piece: BoardPiece): BoardPiece[] {
  const enemy = oppositeColor(piece.color);
  const targets: BoardPiece[] = [];

  if (piece.type === 'p') {
    const dir = piece.color === 'w' ? 1 : -1;
    for (const df of [-1, 1]) {
      const t = pieceAt(grid, piece.file + df, piece.rank + dir);
      if (t && t.color === enemy) targets.push(t);
    }
    return targets;
  }

  if (piece.type === 'n') {
    for (const [df, dr] of KNIGHT_OFFSETS) {
      const t = pieceAt(grid, piece.file + df, piece.rank + dr);
      if (t && t.color === enemy) targets.push(t);
    }
    return targets;
  }

  if (piece.type === 'k') {
    for (let df = -1; df <= 1; df++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (df === 0 && dr === 0) continue;
        const t = pieceAt(grid, piece.file + df, piece.rank + dr);
        if (t && t.color === enemy) targets.push(t);
      }
    }
    return targets;
  }

  const dirs =
    piece.type === 'r' ? ORTHO_DIRS : piece.type === 'b' ? DIAG_DIRS : ALL_RAY_DIRS;
  for (const [df, dr] of dirs) {
    let f = piece.file + df;
    let r = piece.rank + dr;
    while (f >= 0 && f < 8 && r >= 0 && r < 8) {
      const t = grid[r][f];
      if (t) {
        if (t.color === enemy) targets.push(t);
        break;
      }
      f += df;
      r += dr;
    }
  }
  return targets;
}

function getSliderXrayPairs(
  grid: Grid,
  slider: BoardPiece
): Array<{ front: BoardPiece; back: BoardPiece }> {
  if (slider.type !== 'b' && slider.type !== 'r' && slider.type !== 'q') return [];
  const enemy = oppositeColor(slider.color);
  const dirs =
    slider.type === 'r' ? ORTHO_DIRS : slider.type === 'b' ? DIAG_DIRS : ALL_RAY_DIRS;
  const pairs: Array<{ front: BoardPiece; back: BoardPiece }> = [];

  for (const [df, dr] of dirs) {
    let f = slider.file + df;
    let r = slider.rank + dr;
    let firstEnemy: BoardPiece | null = null;
    while (f >= 0 && f < 8 && r >= 0 && r < 8) {
      const p = grid[r][f];
      if (p) {
        if (!firstEnemy) {
          if (p.color === enemy) {
            firstEnemy = p;
          } else {
            break;
          }
        } else {
          if (p.color === enemy) {
            pairs.push({ front: firstEnemy, back: p });
          }
          break;
        }
      }
      f += df;
      r += dr;
    }
  }
  return pairs;
}

function materialBalanceFor(grid: Grid, side: Color): number {
  let score = 0;
  for (const p of allPieces(grid)) {
    if (p.type === 'k') continue;
    score += p.color === side ? PIECE_VALUE[p.type] : -PIECE_VALUE[p.type];
  }
  return score;
}

function totalNonPawnMaterial(grid: Grid): number {
  let sum = 0;
  for (const p of allPieces(grid)) {
    if (p.type !== 'p' && p.type !== 'k') sum += PIECE_VALUE[p.type];
  }
  return sum;
}

function isPassedPawn(grid: Grid, pawn: BoardPiece): boolean {
  const enemy = oppositeColor(pawn.color);
  const step = pawn.color === 'w' ? 1 : -1;
  for (let r = pawn.rank + step; r >= 0 && r < 8; r += step) {
    for (let df = -1; df <= 1; df++) {
      const p = pieceAt(grid, pawn.file + df, r);
      if (p && p.color === enemy && p.type === 'p') return false;
    }
  }
  return true;
}

function formatPieceSquare(p: { type: PieceSymbol; square: string }): string {
  return `the ${PIECE_NAME[p.type]} on ${p.square}`;
}

function formatSanForSide(san: string, side: Color): string {
  return side === 'b' ? `...${san}` : san;
}

function joinNaturalList(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/**
 * Create a valid null-move FEN where the opponent gets an immediate turn on `fenBefore`
 * (returns null if the mover's king is already in check or the flipped position is illegal).
 */
export function buildNullMoveFen(fenBefore: string): string | null {
  try {
    const clean = sanitizeFenForMaia(fenBefore);
    const c = new Chess(clean);
    if (c.inCheck()) return null;
    const parts = clean.split(/\s+/);
    const flippedTurn: Color = parts[1] === 'w' ? 'b' : 'w';
    const flipped = cleanCastlingRights(
      `${parts[0]} ${flippedTurn} ${parts[2]} - ${parts[4]} ${parts[5]}`
    );
    const test = new Chess(flipped);
    // Reject if the side that just gave up its turn would leave the opponent in check
    const grid = buildGrid(test);
    const moverKing = allPieces(grid, parts[1] as Color).find((p) => p.type === 'k');
    if (!moverKing) return null;
    // Also ensure `test` is actually playable
    if (test.moves().length === 0) return null;
    return test.fen();
  } catch {
    return null;
  }
}

interface ForkResult {
  targets: BoardPiece[];
}

function detectFork(gridAfter: Grid, movedPiece: BoardPiece): ForkResult | null {
  if (movedPiece.type === 'k') return null;
  const enemy = oppositeColor(movedPiece.color);
  const rawTargets = getEnemyTargetsAttackedBy(gridAfter, movedPiece);

  // Filter to meaningful fork targets (King, higher-value piece, major/minor piece, or undefended piece)
  const meaningful = rawTargets.filter((t) => {
    if (t.type === 'k') return true;
    const defenders = getAttackersOfSquare(gridAfter, t.file, t.rank, enemy);
    if (PIECE_VALUE[t.type] > PIECE_VALUE[movedPiece.type]) return true;
    if (PIECE_VALUE[t.type] >= 3 && (defenders.length === 0 || movedPiece.type === 'n' || movedPiece.type === 'q' || movedPiece.type === 'b' || movedPiece.type === 'r')) {
      return true;
    }
    return false;
  });

  if (meaningful.length < 2) return null;

  // Ensure at least one target is King, higher-value than attacker, or undefended
  const hasRealThreat = meaningful.some((t) => {
    if (t.type === 'k') return true;
    if (PIECE_VALUE[t.type] > PIECE_VALUE[movedPiece.type]) return true;
    const defenders = getAttackersOfSquare(gridAfter, t.file, t.rank, enemy);
    return defenders.length === 0;
  });

  if (!hasRealThreat) return null;

  // Sort highest value targets first
  meaningful.sort((a, b) => PIECE_VALUE[b.type] - PIECE_VALUE[a.type]);
  return { targets: meaningful.slice(0, 2) };
}

function detectPinOrSkewer(
  gridAfter: Grid,
  movedPiece: BoardPiece
): { kind: 'pin' | 'skewer'; front: BoardPiece; back: BoardPiece } | null {
  const pairs = getSliderXrayPairs(gridAfter, movedPiece);
  // Check absolute / high-value pins first
  for (const { front, back } of pairs) {
    if (front.type !== 'k' && PIECE_VALUE[back.type] > PIECE_VALUE[front.type]) {
      if (back.type === 'k' || (PIECE_VALUE[back.type] >= 5 && PIECE_VALUE[front.type] >= 3)) {
        return { kind: 'pin', front, back };
      }
    }
  }
  // Then check skewers (high value in front, valuable piece behind)
  for (const { front, back } of pairs) {
    if (
      PIECE_VALUE[front.type] > PIECE_VALUE[back.type] &&
      (PIECE_VALUE[front.type] >= 5 || front.type === 'k') &&
      PIECE_VALUE[back.type] >= 3
    ) {
      return { kind: 'skewer', front, back };
    }
  }
  return null;
}

function detectDiscoveredAttack(
  gridBefore: Grid,
  gridAfter: Grid,
  mover: Color,
  fromSq: Square,
  toSq: Square
): { slider: BoardPiece; target: BoardPiece; isCheck: boolean } | null {
  const enemy = oppositeColor(mover);
  const slidersAfter = allPieces(gridAfter, mover).filter(
    (p) => (p.type === 'b' || p.type === 'r' || p.type === 'q') && p.square !== toSq
  );

  let best: { slider: BoardPiece; target: BoardPiece; isCheck: boolean } | null = null;
  for (const slider of slidersAfter) {
    // Only consider sliders that were already on the same square before the move
    const sameBefore = pieceAt(gridBefore, slider.file, slider.rank);
    if (!sameBefore || sameBefore.color !== mover || sameBefore.type !== slider.type) continue;

    const beforeTargets = new Set(getEnemyTargetsAttackedBy(gridBefore, sameBefore).map((t) => t.square));
    const afterTargets = getEnemyTargetsAttackedBy(gridAfter, slider);

    for (const target of afterTargets) {
      if (beforeTargets.has(target.square)) continue;
      // Confirm `fromSq` lies geometrically between slider and target
      const { file: ff, rank: fr } = squareToCoords(fromSq);
      const df1 = Math.sign(ff - slider.file);
      const dr1 = Math.sign(fr - slider.rank);
      const df2 = Math.sign(target.file - slider.file);
      const dr2 = Math.sign(target.rank - slider.rank);
      if (df1 !== df2 || dr1 !== dr2) continue;

      const isCheck = target.type === 'k';
      const defenders = getAttackersOfSquare(gridAfter, target.file, target.rank, enemy);
      const valuable = isCheck || PIECE_VALUE[target.type] >= 5 || (PIECE_VALUE[target.type] >= 3 && defenders.length === 0);
      if (!valuable) continue;

      if (!best || PIECE_VALUE[target.type] > PIECE_VALUE[best.target.type]) {
        best = { slider, target, isCheck };
      }
    }
  }
  return best;
}

function detectTrappedEnemyPiece(
  beforeChess: Chess,
  afterChess: Chess,
  gridBefore: Grid,
  gridAfter: Grid,
  mover: Color
): BoardPiece | null {
  const enemy = oppositeColor(mover);
  const legalEnemyMoves = afterChess.moves({ verbose: true });
  const movesByFrom = new Map<Square, Move[]>();
  for (const m of legalEnemyMoves) {
    const arr = movesByFrom.get(m.from as Square) ?? [];
    arr.push(m);
    movesByFrom.set(m.from as Square, arr);
  }

  // Only inspect minor/major enemy pieces that are on the same square before & after
  for (const ep of allPieces(gridAfter, enemy)) {
    if (ep.type === 'p' || ep.type === 'k') continue;
    const prev = pieceAt(gridBefore, ep.file, ep.rank);
    if (!prev || prev.type !== ep.type || prev.color !== enemy) continue;

    const epMoves = movesByFrom.get(ep.square) ?? [];
    const safeMoves = epMoves.filter((m) => {
      const { file, rank } = squareToCoords(m.to);
      const attackers = getAttackersOfSquare(gridAfter, file, rank, mover);
      if (attackers.length === 0) return true;
      const minAttacker = Math.min(...attackers.map((a) => PIECE_VALUE[a.type]));
      const capturedVal = m.captured ? PIECE_VALUE[m.captured] : 0;
      return minAttacker >= PIECE_VALUE[ep.type] && capturedVal >= PIECE_VALUE[ep.type];
    });

    if (safeMoves.length > 0) continue;

    // Must be either currently attacked OR had at least 1 safe square before (meaning this move trapped it!)
    const isAttackedNow = getAttackersOfSquare(gridAfter, ep.file, ep.rank, mover).length > 0;
    const nullBefore = buildNullMoveFen(beforeChess.fen());
    if (!nullBefore) continue;
    try {
      const prevEnemyChess = new Chess(nullBefore);
      const prevMoves = prevEnemyChess
        .moves({ verbose: true })
        .filter((m) => m.from === ep.square);
      const hadSafeBefore = prevMoves.some((m) => {
        const { file, rank } = squareToCoords(m.to);
        const att = getAttackersOfSquare(gridBefore, file, rank, mover);
        return att.length === 0;
      });
      if (hadSafeBefore && (isAttackedNow || epMoves.length <= 2)) {
        return ep;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function isPieceInDanger(grid: Grid, piece: BoardPiece): boolean {
  const enemy = oppositeColor(piece.color);
  const attackers = getAttackersOfSquare(grid, piece.file, piece.rank, enemy);
  if (attackers.length === 0) return false;
  const minAttackerVal = Math.min(...attackers.map((a) => PIECE_VALUE[a.type]));
  if (minAttackerVal < PIECE_VALUE[piece.type]) return true;
  const defenders = getAttackersOfSquare(grid, piece.file, piece.rank, piece.color);
  return defenders.length === 0;
}

/**
 * Normalize a PV sequence so it always starts cleanly from `fenAfter`.
 */
function normalizeContinuationPv(
  fenAfter: string,
  playedUci: string,
  rawPvUci: readonly string[]
): Array<MoveArrowSpec & { fenAfter: string }> {
  let pv = [...rawPvUci].filter((u) => typeof u === 'string' && u.length >= 4);
  if (pv.length === 0) return [];

  const tryWalk = (list: string[]): Array<MoveArrowSpec & { fenAfter: string }> => {
    const sim = new Chess(sanitizeFenForMaia(fenAfter));
    const steps: Array<MoveArrowSpec & { fenAfter: string }> = [];
    for (const uci of list.slice(0, 4)) {
      if (sim.isGameOver()) break;
      const side = sim.turn();
      const parts = uciToParts(uci);
      try {
        const applied = sim.move({
          from: parts.from,
          to: parts.to,
          promotion: parts.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
        });
        if (!applied) break;
        steps.push({
          from: applied.from,
          to: applied.to,
          san: applied.san,
          uci: applied.from + applied.to + (applied.promotion ?? ''),
          side,
          fenAfter: sim.fen(),
        });
      } catch {
        break;
      }
    }
    return steps;
  };

  // If pv[0] equals playedUci and fails on fenAfter, strip it (caller passed PV starting at fenBefore)
  let steps = tryWalk(pv);
  if (steps.length === 0 && pv[0] === playedUci && pv.length > 1) {
    pv = pv.slice(1);
    steps = tryWalk(pv);
  }
  return steps;
}

/**
 * Detect whether the played move neutralizes a concrete opponent threat on `fenBefore`.
 */
function analyzeStoppedThreat(
  beforeChess: Chess,
  afterChess: Chess,
  gridBefore: Grid,
  gridAfter: Grid,
  playedMove: Move,
  opponentThreatPv: readonly string[]
): { stopped: string | null; threatArrow: MoveArrowSpec | null } {
  const mover = playedMove.color;
  const enemy = oppositeColor(mover);

  // Case 1: We were in check on fenBefore
  if (beforeChess.inCheck()) {
    const myKing = allPieces(gridBefore, mover).find((p) => p.type === 'k');
    const checkers = myKing
      ? getAttackersOfSquare(gridBefore, myKing.file, myKing.rank, enemy)
      : [];
    const checker = checkers[0] ?? null;

    if (checker && playedMove.to === checker.square) {
      return {
        stopped: `Answers the check by capturing ${formatPieceSquare(checker)}.`,
        threatArrow: myKing
          ? {
              from: checker.square,
              to: myKing.square,
              san: `${PIECE_NAME[checker.type]} check`,
              uci: `${checker.square}${myKing.square}`,
              side: enemy,
            }
          : null,
      };
    }
    if (playedMove.piece === 'k') {
      return {
        stopped: `Steps the king out of check to a safer square on ${playedMove.to}.`,
        threatArrow:
          checker && myKing
            ? {
                from: checker.square,
                to: myKing.square,
                san: `${PIECE_NAME[checker.type]} check`,
                uci: `${checker.square}${myKing.square}`,
                side: enemy,
              }
            : null,
      };
    }
    return {
      stopped: checker
        ? `Blocks the check from ${formatPieceSquare(checker)}.`
        : `Blocks the check and keeps the king safe.`,
      threatArrow:
        checker && myKing
          ? {
              from: checker.square,
              to: myKing.square,
              san: `${PIECE_NAME[checker.type]} check`,
              uci: `${checker.square}${myKing.square}`,
              side: enemy,
            }
          : null,
    };
  }

  // Case 2: Concrete opponent threat PV on the null-move position of `fenBefore`
  const firstThreatUci = opponentThreatPv[0];
  if (firstThreatUci && firstThreatUci.length >= 4) {
    const nullFen = buildNullMoveFen(beforeChess.fen());
    if (nullFen) {
      try {
        const threatSim = new Chess(nullFen);
        const tParts = uciToParts(firstThreatUci);
        const threatMove = threatSim.move({
          from: tParts.from,
          to: tParts.to,
          promotion: tParts.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
        });

        if (threatMove) {
          const gridAfterThreat = buildGrid(threatSim);
          const threatPieceAfter = pieceAt(
            gridAfterThreat,
            squareToCoords(threatMove.to).file,
            squareToCoords(threatMove.to).rank
          );
          const threatSanStr = formatSanForSide(threatMove.san, enemy);
          const threatArrow: MoveArrowSpec = {
            from: threatMove.from,
            to: threatMove.to,
            san: threatMove.san,
            uci: threatMove.from + threatMove.to + (threatMove.promotion ?? ''),
            side: enemy,
          };

          // Check whether our played move actually disrupts or neutralizes the threat!
          const legalAfterUs = afterChess.moves({ verbose: true });
          const stillPlayable = legalAfterUs.find(
            (m) => m.from === threatMove.from && m.to === threatMove.to
          );

          const threatIsMate = threatSim.isCheckmate();
          const threatFork = threatPieceAfter ? detectFork(gridAfterThreat, threatPieceAfter) : null;
          const threatPinSkewer = threatPieceAfter
            ? detectPinOrSkewer(gridAfterThreat, threatPieceAfter)
            : null;
          const threatToCoords = squareToCoords(threatMove.to);
          const targetDefendersBefore = getAttackersOfSquare(
            gridBefore,
            threatToCoords.file,
            threatToCoords.rank,
            mover
          );
          const targetDefendersAfter = getAttackersOfSquare(
            gridAfter,
            threatToCoords.file,
            threatToCoords.rank,
            mover
          );

          // Simulate whether the exact same threat still works on `afterChess`
          let stillMate = false;
          let stillFork = false;
          let stillPinSkewer = false;
          if (stillPlayable && !afterChess.inCheck()) {
            try {
              const testAfter = new Chess(afterChess.fen());
              testAfter.move(stillPlayable);
              stillMate = testAfter.isCheckmate();
              const g = buildGrid(testAfter);
              const tp = pieceAt(g, threatToCoords.file, threatToCoords.rank);
              if (tp) {
                stillFork = Boolean(detectFork(g, tp));
                stillPinSkewer = Boolean(detectPinOrSkewer(g, tp));
              }
            } catch {
              // ignore simulation errors
            }
          }

          const directlyBlockedOrCaptured =
            !stillPlayable ||
            playedMove.from === threatMove.to ||
            playedMove.to === threatMove.from ||
            afterChess.inCheck();

          const threatNeutralized = threatIsMate
            ? !stillMate
            : threatMove.promotion
            ? directlyBlockedOrCaptured || targetDefendersAfter.length > targetDefendersBefore.length
            : threatFork
            ? !stillFork ||
              directlyBlockedOrCaptured ||
              targetDefendersAfter.length > targetDefendersBefore.length
            : threatPinSkewer
            ? !stillPinSkewer || directlyBlockedOrCaptured
            : threatMove.captured
            ? directlyBlockedOrCaptured || targetDefendersAfter.length > targetDefendersBefore.length
            : false;

          if (threatNeutralized) {
            if (threatIsMate) {
              return {
                stopped: `Stops their checkmate threat of ${threatSanStr}.`,
                threatArrow,
              };
            }
            if (threatMove.promotion) {
              return {
                stopped: `Stops them from promoting their pawn with ${threatSanStr}.`,
                threatArrow,
              };
            }
            if (threatFork) {
              const targetNames = threatFork.targets.map((t) =>
                t.type === 'k' ? 'the king' : `${PIECE_NAME[t.type]} on ${t.square}`
              );
              return {
                stopped: `Stops their threat of ${threatSanStr} forking ${joinNaturalList(targetNames)}.`,
                threatArrow,
              };
            }
            if (threatPinSkewer) {
              const verb = threatPinSkewer.kind === 'pin' ? 'pinning' : 'skewering';
              return {
                stopped: `Prevents ${threatSanStr} from ${verb} your ${PIECE_NAME[threatPinSkewer.front.type]} on ${threatPinSkewer.front.square} to ${formatPieceSquare(threatPinSkewer.back)}.`,
                threatArrow,
              };
            }
            if (threatMove.captured) {
              const capVal = PIECE_VALUE[threatMove.captured];
              const attVal = PIECE_VALUE[threatMove.piece];
              const wasHanging = targetDefendersBefore.length === 0 || attVal < capVal;
              if (wasHanging || capVal >= 3) {
                const capName = PIECE_NAME[threatMove.captured];
                const prefix =
                  playedMove.from === threatMove.to
                    ? `Rescues your ${capName} on ${threatMove.to} before ${threatSanStr} could grab it.`
                    : `Stops their threat of ${threatSanStr} taking your ${capName} on ${threatMove.to}.`;
                return { stopped: prefix, threatArrow };
              }
            }
          }
        }
      } catch {
        // Invalid threat PV; fall through to static check
      }
    }
  }

  // Case 3: Static fallback — did the moved piece escape an immediate capture threat on fenBefore?
  const movedBefore = pieceAt(
    gridBefore,
    squareToCoords(playedMove.from).file,
    squareToCoords(playedMove.from).rank
  );
  const movedAfter = pieceAt(
    gridAfter,
    squareToCoords(playedMove.to).file,
    squareToCoords(playedMove.to).rank
  );
  if (
    movedBefore &&
    movedAfter &&
    movedBefore.type !== 'p' &&
    movedBefore.type !== 'k' &&
    isPieceInDanger(gridBefore, movedBefore) &&
    !isPieceInDanger(gridAfter, movedAfter)
  ) {
    const attackers = getAttackersOfSquare(gridBefore, movedBefore.file, movedBefore.rank, enemy);
    const primaryAttacker = attackers[0];
    if (primaryAttacker) {
      return {
        stopped: `Saves your ${PIECE_NAME[movedBefore.type]} on ${playedMove.from} from being taken by ${formatPieceSquare(primaryAttacker)}.`,
        threatArrow: {
          from: primaryAttacker.square,
          to: playedMove.from,
          san: `${PIECE_NAME[primaryAttacker.type]} threat`,
          uci: `${primaryAttacker.square}${playedMove.from}`,
          side: enemy,
        },
      };
    }
  }

  return { stopped: null, threatArrow: null };
}

function buildFollowUpSentence(
  afterChess: Chess,
  steps: ReadonlyArray<MoveArrowSpec & { fenAfter: string }>,
  mover: Color
): string {
  if (afterChess.isCheckmate()) {
    return 'Game over — checkmate is already on the board.';
  }
  if (afterChess.isStalemate()) {
    return 'That ends the game in stalemate.';
  }
  if (afterChess.isDraw()) {
    return 'That wraps up the game in a draw.';
  }
  if (steps.length === 0) {
    return 'Keeps the position solid and flexible for the next phase of the game.';
  }

  const s0 = steps[0]; // Opponent's expected reply
  const s1 = steps[1]; // Our follow-up
  const s2 = steps[2]; // Opponent's second reply
  const s3 = steps[3]; // Our next continuation

  const s0Str = formatSanForSide(s0.san, s0.side);

  if (!s1) {
    return `Expect them to answer with ${s0Str}.`;
  }

  const s1Str = formatSanForSide(s1.san, s1.side);
  const s1LeadsToMate = s1.san.includes('#');

  if (s1LeadsToMate) {
    return `If they reply ${s0Str}, you immediately finish the game with ${s1Str}.`;
  }

  if (s2 && s3) {
    const s2Str = formatSanForSide(s2.san, s2.side);
    const s3Str = formatSanForSide(s3.san, s3.side);
    return `If they reply ${s0Str}, follow up with ${s1Str} — and after ${s2Str}, keep pressing with ${s3Str}.`;
  }

  if (s2) {
    const s2Str = formatSanForSide(s2.san, s2.side);
    return `If they reply ${s0Str}, follow up with ${s1Str}, ready to meet ${s2Str}.`;
  }

  // Exactly 2 steps: reply + our follow-up
  const suffix =
    s1.side === mover && s1.san.includes('+')
      ? ' with check to keep the initiative.'
      : '.';
  return `If they reply ${s0Str}, follow up with ${s1Str}${suffix}`;
}

/**
 * Deterministic, zero-API Post-Game Move & Follow-Up Explainer.
 * Produces a 3-part natural spoken explanation (`idea`, `stopped`, `followUp`)
 * plus structured board overlay arrows without mentioning centipawns, Maia %, or Stockfish.
 */
export function explainMove(snapshot: PlySnapshot): MoveExplanation {
  const cleanBefore = sanitizeFenForMaia(snapshot.fenBefore);
  const beforeChess = new Chess(cleanBefore);
  const parts = uciToParts(snapshot.uci);
  const move = beforeChess.move({
    from: parts.from,
    to: parts.to,
    promotion: parts.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
  });

  if (!move) {
    const fallbackArrow: MoveArrowSpec = {
      from: parts.from,
      to: parts.to,
      san: snapshot.san,
      uci: snapshot.uci,
      side: snapshot.side,
    };
    return {
      ply: snapshot.ply,
      san: snapshot.san,
      uci: snapshot.uci,
      side: snapshot.side,
      motifs: [],
      idea: `Plays ${snapshot.san} to improve the position.`,
      stopped: null,
      followUp: 'Keeps the position steady for the next moves.',
      playedArrow: fallbackArrow,
      threatArrow: null,
      followUpArrows: [],
      followUpSteps: [],
    };
  }

  const beforeFresh = new Chess(cleanBefore);
  const afterChess = new Chess(beforeChess.fen());
  const gridBefore = buildGrid(beforeFresh);
  const gridAfter = buildGrid(afterChess);

  const mover = move.color;
  const enemy = oppositeColor(mover);
  const toCoords = squareToCoords(move.to);
  const fromCoords = squareToCoords(move.from);
  const movedPieceAfter = pieceAt(gridAfter, toCoords.file, toCoords.rank)!;

  const playedArrow: MoveArrowSpec = {
    from: move.from,
    to: move.to,
    san: move.san,
    uci: move.from + move.to + (move.promotion ?? ''),
    side: mover,
  };

  // Normalize continuation PV & build step-by-step follow-up data
  const followUpSteps = normalizeContinuationPv(
    afterChess.fen(),
    playedArrow.uci,
    snapshot.pvUci ?? []
  );
  const followUpArrows: MoveArrowSpec[] = followUpSteps.slice(0, 3).map((s) => ({
    from: s.from,
    to: s.to,
    san: s.san,
    uci: s.uci,
    side: s.side,
  }));

  // Part 2: Stopped threat analysis
  const { stopped, threatArrow } = analyzeStoppedThreat(
    beforeFresh,
    afterChess,
    gridBefore,
    gridAfter,
    move,
    snapshot.opponentThreatPv ?? []
  );

  // Part 1: Tactical & positional motif detection
  const motifs: string[] = [];
  const clauses: string[] = [];

  const isCheckmate = afterChess.isCheckmate();
  const isCheck = !isCheckmate && afterChess.inCheck();
  const isCastleK = move.flags.includes('k');
  const isCastleQ = move.flags.includes('q');
  const isPromotion = Boolean(move.promotion);

  const fork = detectFork(gridAfter, movedPieceAfter);
  const pinOrSkewer = detectPinOrSkewer(gridAfter, movedPieceAfter);
  const discovered = detectDiscoveredAttack(
    gridBefore,
    gridAfter,
    mover,
    move.from as Square,
    move.to as Square
  );
  const trapped = !isCheckmate ? detectTrappedEnemyPiece(beforeFresh, afterChess, gridBefore, gridAfter, mover) : null;

  // Capture / sacrifice / hanging-piece classification
  const defendersOfToBefore = getAttackersOfSquare(gridBefore, toCoords.file, toCoords.rank, enemy);
  const defendersOfToAfter = getAttackersOfSquare(gridAfter, toCoords.file, toCoords.rank, mover);
  const attackersOfToAfter = getAttackersOfSquare(gridAfter, toCoords.file, toCoords.rank, enemy);
  const capturedVal = move.captured ? PIECE_VALUE[move.captured] : 0;
  const moverVal = PIECE_VALUE[move.piece];
  const materialBefore = materialBalanceFor(gridBefore, mover);

  const moverSign = mover === 'w' ? 1 : -1;
  const evalAfterForMover =
    snapshot.evalAfterCp !== null ? snapshot.evalAfterCp * moverSign : null;
  const mateAfterForMover =
    snapshot.mateAfter !== null && snapshot.mateAfter !== undefined
      ? snapshot.mateAfter * moverSign
      : null;

  // Sacrifice: giving up material into enemy defenders while position stays strong or mates in PV
  const givesUpMaterialNow =
    attackersOfToAfter.length > 0 &&
    ((move.captured &&
      moverVal >= capturedVal + 2 &&
      defendersOfToBefore.length > 0) ||
      (!move.captured &&
        moverVal >= 3 &&
        Math.min(...attackersOfToAfter.map((a) => PIECE_VALUE[a.type])) <= moverVal &&
        defendersOfToAfter.length === 0));

  const pvShowsRecoveryOrMate =
    (mateAfterForMover !== null && mateAfterForMover > 0) ||
    (evalAfterForMover !== null && evalAfterForMover >= 140) ||
    followUpSteps.some((s) => s.side === mover && s.san.includes('#'));

  const isSacrifice = !isCheckmate && givesUpMaterialNow && pvShowsRecoveryOrMate;

  if (isCheckmate) {
    motifs.push('Checkmate');
    clauses.push(`Delivers checkmate with ${move.san}!`);
  } else if (isPromotion) {
    motifs.push('Promotion');
    const promoName = PIECE_NAME[move.promotion as PieceSymbol] ?? 'queen';
    clauses.push(
      `Promotes the pawn on ${move.to} to a ${promoName}${isCheck ? ' with check' : ''}.`
    );
  } else if (isSacrifice) {
    motifs.push('Sacrifice');
    if (isCheck) motifs.push('Check');
    const sacrificeAction = move.captured
      ? `Sacrifices the ${PIECE_NAME[move.piece]} on ${move.to}`
      : `Offers up the ${PIECE_NAME[move.piece]} on ${move.to}`;
    const goal =
      mateAfterForMover !== null && mateAfterForMover > 0
        ? 'to force a mating attack'
        : isCheck
        ? 'with check to rip open their king'
        : 'to open decisive lines and come out ahead';
    clauses.push(`${sacrificeAction} ${goal}.`);
  } else {
    // Check tactical motifs in priority order
    if (discovered) {
      motifs.push(discovered.isCheck ? 'Discovered Check' : 'Discovered Attack');
      if (discovered.isCheck) {
        clauses.push(
          `Moves the ${PIECE_NAME[move.piece]} to ${move.to} to unleash a discovered check from ${formatPieceSquare(discovered.slider)}.`
        );
      } else {
        clauses.push(
          `Clears the line so ${formatPieceSquare(discovered.slider)} springs a discovered attack on ${formatPieceSquare(discovered.target)}.`
        );
      }
    }

    if (fork && clauses.length === 0) {
      motifs.push('Fork');
      if (isCheck) motifs.push('Check');
      const targetStr = joinNaturalList(
        fork.targets.map((t) =>
          t.type === 'k' ? 'the king' : `${PIECE_NAME[t.type]} on ${t.square}`
        )
      );
      clauses.push(
        `Forks ${targetStr} with the ${PIECE_NAME[movedPieceAfter.type]} on ${move.to}.`
      );
    }

    if (pinOrSkewer && clauses.length === 0) {
      motifs.push(pinOrSkewer.kind === 'pin' ? 'Pin' : 'Skewer');
      if (isCheck) motifs.push('Check');
      if (pinOrSkewer.kind === 'pin') {
        clauses.push(
          `Pins ${formatPieceSquare(pinOrSkewer.front)} against ${formatPieceSquare(pinOrSkewer.back)}.`
        );
      } else {
        clauses.push(
          `Skewers ${formatPieceSquare(pinOrSkewer.front)} to attack ${formatPieceSquare(pinOrSkewer.back)} right behind it.`
        );
      }
    }

    if (trapped && clauses.length === 0) {
      motifs.push('Trapped Piece');
      clauses.push(
        `Traps ${formatPieceSquare(trapped)} by cutting off its safe escape squares.`
      );
    }

    if (move.captured && clauses.length === 0) {
      const capName = PIECE_NAME[move.captured];
      if (defendersOfToBefore.length === 0) {
        motifs.push('Free Piece');
        clauses.push(`Snags the undefended ${capName} on ${move.to}.`);
      } else if (moverVal < capturedVal) {
        if (move.captured === 'r' && (move.piece === 'n' || move.piece === 'b')) {
          motifs.push('Wins Exchange');
          clauses.push(`Wins the exchange by trading a ${PIECE_NAME[move.piece]} for the rook on ${move.to}.`);
        } else {
          motifs.push('Wins Material');
          clauses.push(`Wins material by taking the ${capName} on ${move.to} with a ${PIECE_NAME[move.piece]}.`);
        }
      } else if (moverVal === capturedVal && materialBefore >= 2) {
        motifs.push('Simplifies Ahead');
        clauses.push(`Trades ${capName}s on ${move.to} to simplify while already ahead.`);
      } else {
        motifs.push('Capture');
        clauses.push(`Captures the ${capName} on ${move.to}${isCheck ? ' with check' : ''}.`);
      }
    }

    // Positional / structural motifs when no tactical clause triggered yet
    if (clauses.length === 0) {
      if (isCastleK || isCastleQ) {
        motifs.push('King Safety');
        clauses.push(
          `Castles ${isCastleK ? 'kingside' : 'queenside'} to tuck the king away safely and bring the rook into the game.`
        );
      } else if (
        move.piece !== 'p' &&
        move.piece !== 'k' &&
        isPieceInDanger(
          gridBefore,
          pieceAt(gridBefore, fromCoords.file, fromCoords.rank)!
        ) &&
        !isPieceInDanger(gridAfter, movedPieceAfter)
      ) {
        motifs.push('Safety');
        clauses.push(
          `Pulls the ${PIECE_NAME[move.piece]} back from ${move.from} to a safe square on ${move.to}.`
        );
      } else if (isCheck) {
        motifs.push('Check');
        clauses.push(
          `Gives check on ${move.to} to disrupt their coordination and keep the initiative.`
        );
      } else if (
        (move.piece === 'n' || move.piece === 'b') &&
        ((mover === 'w' && fromCoords.rank === 0) || (mover === 'b' && fromCoords.rank === 7)) &&
        snapshot.ply <= 24
      ) {
        motifs.push('Development');
        clauses.push(
          `Develops the ${PIECE_NAME[move.piece]} to ${move.to}, fighting for active squares and getting pieces into play.`
        );
      } else if (move.piece === 'r') {
        const pawnsOnFile = allPieces(gridAfter).filter(
          (p) => p.type === 'p' && p.file === toCoords.file
        );
        const friendlyPawnsOnFile = pawnsOnFile.filter((p) => p.color === mover);
        if (pawnsOnFile.length === 0) {
          motifs.push('Open File');
          clauses.push(
            `Slides the rook onto the open ${FILES[toCoords.file]}-file to control it.`
          );
        } else if (friendlyPawnsOnFile.length === 0) {
          motifs.push('Half-Open File');
          clauses.push(
            `Lines the rook up on the half-open ${FILES[toCoords.file]}-file to pressure their targets.`
          );
        } else {
          motifs.push('Rook Activity');
          clauses.push(`Brings the rook to ${move.to} to support the position.`);
        }
      } else if (move.piece === 'p') {
        const isCenterSquare = ['d4', 'e4', 'd5', 'e5', 'c4', 'c5'].includes(move.to);
        if (isPassedPawn(gridAfter, movedPieceAfter) && snapshot.ply >= 16) {
          motifs.push('Passed Pawn');
          clauses.push(
            `Pushes the passed pawn to ${move.to}, forcing their pieces to stay tied down.`
          );
        } else if (isCenterSquare) {
          motifs.push('Center Control');
          clauses.push(
            `Pushes ${move.san} to claim central space and open lines for the pieces.`
          );
        } else {
          motifs.push('Pawn Structure');
          clauses.push(
            `Advances the ${FILES[toCoords.file]}-pawn to ${move.to} to gain space and support nearby squares.`
          );
        }
      } else if (move.piece === 'k') {
        const noQueens = !allPieces(gridAfter).some((p) => p.type === 'q');
        if (noQueens || totalNonPawnMaterial(gridAfter) <= 24) {
          motifs.push('Endgame King');
          clauses.push(
            `Activates the king to ${move.to} to help out in the endgame.`
          );
        } else {
          motifs.push('King Safety');
          clauses.push(`Tucks the king over to ${move.to} for a safer spot.`);
        }
      } else {
        motifs.push('Piece Activity');
        clauses.push(
          `Repositions the ${PIECE_NAME[move.piece]} to ${move.to} to stay active and eye key squares.`
        );
      }
    }
  }

  // Append secondary tactical note when a capture ALSO forks or gives check
  if (fork && !motifs.includes('Fork') && !isCheckmate) {
    motifs.push('Fork');
    const targetStr = joinNaturalList(
      fork.targets.map((t) =>
        t.type === 'k' ? 'the king' : `${PIECE_NAME[t.type]} on ${t.square}`
      )
    );
    clauses.push(`It also forks ${targetStr}.`);
  } else if (pinOrSkewer && !motifs.includes('Pin') && !motifs.includes('Skewer') && !isCheckmate) {
    motifs.push(pinOrSkewer.kind === 'pin' ? 'Pin' : 'Skewer');
  }

  const followUp = buildFollowUpSentence(afterChess, followUpSteps, mover);

  return {
    ply: snapshot.ply,
    san: move.san,
    uci: playedArrow.uci,
    side: mover,
    motifs,
    idea: clauses.join(' '),
    stopped,
    followUp,
    playedArrow,
    threatArrow,
    followUpArrows,
    followUpSteps,
  };
}

/**
 * Compute criticality score for a ply so Post-Game Review highlights the top 3-5 Key Moves.
 */
export function scorePlyCriticality(snapshot: PlySnapshot, explanation?: MoveExplanation): {
  isCritical: boolean;
  score: number;
} {
  let score = 0;

  if (snapshot.evalBeforeCp !== null && snapshot.evalAfterCp !== null) {
    const swing = Math.abs(snapshot.evalAfterCp - snapshot.evalBeforeCp);
    if (swing >= 120) {
      score += 40 + Math.min(80, Math.round(swing / 6));
    }
  }

  if (
    (snapshot.mateAfter !== null && snapshot.mateAfter !== undefined) ||
    (snapshot.mateBefore !== null && snapshot.mateBefore !== undefined)
  ) {
    score += 75;
  }

  if (
    typeof snapshot.maiaProb === 'number' &&
    snapshot.maiaProb > 0 &&
    snapshot.maiaProb <= 0.14
  ) {
    score += 35;
  }

  const exp = explanation ?? explainMove(snapshot);
  const sharpMotifs = new Set([
    'Checkmate',
    'Sacrifice',
    'Fork',
    'Pin',
    'Skewer',
    'Discovered Check',
    'Discovered Attack',
    'Trapped Piece',
    'Free Piece',
    'Wins Exchange',
    'Promotion',
  ]);
  for (const m of exp.motifs) {
    if (sharpMotifs.has(m)) score += 35;
  }
  if (exp.stopped) score += 20;

  return {
    isCritical: snapshot.isCritical || score >= 40,
    score,
  };
}

/**
 * Select the top 3-5 highest-impact "Key Move" ply indices from a game.
 */
export function selectKeyMoveIndices(
  plies: ReadonlyArray<PlySnapshot>,
  maxKeys = 5
): number[] {
  if (plies.length === 0) return [];
  const scored = plies.map((p, index) => ({
    index,
    ...scorePlyCriticality(p),
  }));

  const qualifying = scored
    .filter((s) => s.isCritical || s.score >= 30)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const count = Math.min(maxKeys, Math.max(Math.min(3, plies.length), qualifying.length));
  const top = (qualifying.length >= 3 ? qualifying : [...scored].sort((a, b) => b.score - a.score))
    .slice(0, count)
    .map((s) => s.index)
    .sort((a, b) => a - b);

  return top;
}
