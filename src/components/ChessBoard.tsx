import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { reducedMotion, spring, useBoardPointer } from './useBoardPointer';
import { Chess, type Square } from 'chess.js';
import { sanitizeFenForMaia, type Color, type EngineSuggestion, type MoveArrowSpec } from '../engine';
import { ChessPieceSvg, type PieceCode } from './ChessPieces';

export type BoardTheme = 'chesscom-green' | 'slate-dark' | 'tournament-wood';

export interface BoardMoveInput {
  from: Square;
  to: Square;
  promotion?: 'q' | 'r' | 'b' | 'n';
}

export interface SecondaryMoveArrow {
  from: string;
  to: string;
  san?: string;
}

export interface ReviewBoardArrows {
  played: MoveArrowSpec | null;
  followUp: MoveArrowSpec | null;
  threat: MoveArrowSpec | null;
}

interface ChessBoardProps {
  fen: string;
  orientation: Color;
  boardTheme: BoardTheme;
  suggestion: EngineSuggestion | null;
  opponentThreat?: SecondaryMoveArrow | null;
  /** Optional Post-Game Review overlay arrows (solid emerald played, dashed cyan follow-up, dashed red threat) */
  reviewArrows?: ReviewBoardArrows | null;
  showOpponentArrow?: boolean;
  showGhostPiece?: boolean;
  lastMove: { from: string; to: string } | null;
  smartOneTap: boolean;
  fast: boolean;
  autoQueen: boolean;
  disabled?: boolean;
  /** Board Editor mode props */
  editMode: boolean;
  editBrush: PieceCode | 'clear';
  onEditSquare: (square: Square) => void;
  onUserMove: (move: BoardMoveInput) => void;
}

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const RANKS = ['8', '7', '6', '5', '4', '3', '2', '1'] as const;

function squareToPercentCenter(
  square: string,
  orientation: Color
): { x: number; y: number } {
  const fileIdx = square.charCodeAt(0) - 97; // 0..7
  const rankNum = Number(square[1]); // 1..8
  const col = orientation === 'w' ? fileIdx : 7 - fileIdx;
  const row = orientation === 'w' ? 8 - rankNum : rankNum - 1;
  return {
    x: col * 12.5 + 6.25,
    y: row * 12.5 + 6.25,
  };
}

interface SleekArrowGeometry {
  isKnight: boolean;
  /** Start point of the shaft (offset ~18% from origin square center) */
  startX: number;
  startY: number;
  /** Tip point of the arrowhead */
  tipX: number;
  tipY: number;
  /** Clean SVG path for the shaft, terminating cleanly BEFORE/AT the arrowhead base */
  shaftPath: string;
  /** For straight primary arrows, a sleek tapered polygon widening toward the arrowhead base */
  taperedShaftPolygon: string | null;
  /** Pointed geometric arrowhead polygon */
  headPoints: string;
}

/**
 * Compute crisp, modern vector arrow geometry in 0..100 SVG viewBox coordinates:
 * - Supports smooth rounded 90-degree L-shaped Knight arrows (`|df|=1,|dr|=2` or `|df|=2,|dr|=1`).
 * - Offsets shaft origin ~18% of square width (`2.25` units) away from piece center.
 * - Ends the shaft cleanly at `base - shaftGap` so shafts/dashes NEVER bleed underneath the arrowhead!
 */
function buildSleekArrowGeometry(
  from: string,
  to: string,
  orientation: Color,
  options: {
    headLen?: number;
    headHalfW?: number;
    tailHalfW?: number;
    neckHalfW?: number;
    shaftGapBeforeBase?: number;
  } = {}
): SleekArrowGeometry {
  const start = squareToPercentCenter(from, orientation);
  const end = squareToPercentCenter(to, orientation);

  const df = Math.abs(from.charCodeAt(0) - to.charCodeAt(0));
  const dr = Math.abs(Number(from[1]) - Number(to[1]));
  const isKnight = (df === 1 && dr === 2) || (df === 2 && dr === 1);

  const originOffset = 2.25; // ~18% of 12.5 square width
  const tipInset = 1.15;
  const headLen = options.headLen ?? 4.25;
  const headHalfW = options.headHalfW ?? 2.85;
  const tailHalfW = options.tailHalfW ?? 0.78;
  const neckHalfW = options.neckHalfW ?? 1.15;
  const shaftGap = options.shaftGapBeforeBase ?? 0;

  if (isKnight) {
    // Route along the 2-square leg first, then turn 90 degrees smoothly into the 1-square leg
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const horizontalFirst = Math.abs(dx) > Math.abs(dy);
    const cornerX = horizontalFirst ? end.x : start.x;
    const cornerY = horizontalFirst ? start.y : end.y;

    // Leg 1 direction (start -> corner)
    const l1x = cornerX - start.x;
    const l1y = cornerY - start.y;
    const l1Len = Math.hypot(l1x, l1y) || 1;
    const u1x = l1x / l1Len;
    const u1y = l1y / l1Len;

    // Leg 2 direction (corner -> end)
    const l2x = end.x - cornerX;
    const l2y = end.y - cornerY;
    const l2Len = Math.hypot(l2x, l2y) || 1;
    const u2x = l2x / l2Len;
    const u2y = l2y / l2Len;

    const startX = start.x + u1x * originOffset;
    const startY = start.y + u1y * originOffset;
    const tipX = end.x - u2x * tipInset;
    const tipY = end.y - u2y * tipInset;
    const baseX = tipX - u2x * headLen;
    const baseY = tipY - u2y * headLen;
    const shaftEndX = baseX - u2x * shaftGap;
    const shaftEndY = baseY - u2y * shaftGap;

    const cornerRadius = Math.min(3.3, l1Len * 0.28, l2Len * 0.34);
    const preCornerX = cornerX - u1x * cornerRadius;
    const preCornerY = cornerY - u1y * cornerRadius;
    const postCornerX = cornerX + u2x * cornerRadius;
    const postCornerY = cornerY + u2y * cornerRadius;

    const px = -u2y;
    const py = u2x;
    const headPoints = [
      `${tipX.toFixed(2)},${tipY.toFixed(2)}`,
      `${(baseX + px * headHalfW).toFixed(2)},${(baseY + py * headHalfW).toFixed(2)}`,
      `${(baseX - px * headHalfW).toFixed(2)},${(baseY - py * headHalfW).toFixed(2)}`,
    ].join(' ');

    const shaftPath = `M ${startX.toFixed(2)} ${startY.toFixed(2)} L ${preCornerX.toFixed(
      2
    )} ${preCornerY.toFixed(2)} Q ${cornerX.toFixed(2)} ${cornerY.toFixed(2)} ${postCornerX.toFixed(
      2
    )} ${postCornerY.toFixed(2)} L ${shaftEndX.toFixed(2)} ${shaftEndY.toFixed(2)}`;

    return {
      isKnight: true,
      startX,
      startY,
      tipX,
      tipY,
      shaftPath,
      taperedShaftPolygon: null,
      headPoints,
    };
  }

  // Straight move (rank, file, or diagonal)
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;

  const startX = start.x + ux * originOffset;
  const startY = start.y + uy * originOffset;
  const tipX = end.x - ux * tipInset;
  const tipY = end.y - uy * tipInset;
  const baseX = tipX - ux * headLen;
  const baseY = tipY - uy * headLen;
  const shaftEndX = baseX - ux * shaftGap;
  const shaftEndY = baseY - uy * shaftGap;

  const headPoints = [
    `${tipX.toFixed(2)},${tipY.toFixed(2)}`,
    `${(baseX + px * headHalfW).toFixed(2)},${(baseY + py * headHalfW).toFixed(2)}`,
    `${(baseX - px * headHalfW).toFixed(2)},${(baseY - py * headHalfW).toFixed(2)}`,
  ].join(' ');

  // Sleek tapered vector shaft (narrow tail -> wider neck flush at arrowhead base)
  const taperedShaftPolygon = [
    `${(startX + px * tailHalfW).toFixed(2)},${(startY + py * tailHalfW).toFixed(2)}`,
    `${(baseX + px * neckHalfW).toFixed(2)},${(baseY + py * neckHalfW).toFixed(2)}`,
    `${(baseX - px * neckHalfW).toFixed(2)},${(baseY - py * neckHalfW).toFixed(2)}`,
    `${(startX - px * tailHalfW).toFixed(2)},${(startY - py * tailHalfW).toFixed(2)}`,
  ].join(' ');

  const shaftPath = `M ${startX.toFixed(2)} ${startY.toFixed(2)} L ${shaftEndX.toFixed(
    2
  )} ${shaftEndY.toFixed(2)}`;

  return {
    isKnight: false,
    startX,
    startY,
    tipX,
    tipY,
    shaftPath,
    taperedShaftPolygon,
    headPoints,
  };
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
  fen,
  orientation,
  boardTheme,
  suggestion,
  opponentThreat = null,
  reviewArrows = null,
  showOpponentArrow = true,
  showGhostPiece = false,
  lastMove,
  smartOneTap,
  autoQueen,
  fast,
  disabled = false,
  editMode,
  editBrush,
  onEditSquare,
  onUserMove,
}) => {
  const boardRef = useRef<HTMLDivElement | null>(null);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<{
    from: Square;
    to: Square;
    color: Color;
  } | null>(null);
  const dropped = useRef<Square | null>(null);
  const previous = useRef<Map<Square, PieceCode> | null>(null);

  const { chess, pieces, legalMoves, checkedKingSquare } = useMemo(() => {
    let instance: Chess;
    try {
      instance = new Chess(sanitizeFenForMaia(fen));
    } catch {
      instance = new Chess();
    }

    const map = new Map<Square, PieceCode>();
    const board = instance.board();
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const cell = board[r][f];
        if (cell) {
          const code = `${cell.color}${cell.type.toUpperCase()}` as PieceCode;
          map.set(cell.square as Square, code);
        }
      }
    }

    const moves = instance.moves({ verbose: true });
    let checkSq: Square | null = null;
    if (instance.inCheck()) {
      const turnColor = instance.turn();
      for (const [sq, code] of map.entries()) {
        if (code === `${turnColor}K`) {
          checkSq = sq;
          break;
        }
      }
    }

    return { chess: instance, pieces: map, legalMoves: moves, checkedKingSquare: checkSq };
  }, [fen]);

  const legalTargetsFromSelected = useMemo(() => {
    if (!selectedSquare) return new Set<Square>();
    const set = new Set<Square>();
    for (const m of legalMoves) {
      if (m.from === selectedSquare) {
        set.add(m.to as Square);
      }
    }
    return set;
  }, [legalMoves, selectedSquare]);

  // Optional soft 35% ghost silhouette on primary destination square (OFF by default -> uses subtle target ring)
  const ghostPiece = useMemo<{ square: Square; code: PieceCode } | null>(() => {
    if (!suggestion || editMode || !showGhostPiece) return null;
    const fromPiece = pieces.get(suggestion.from as Square);
    if (!fromPiece) return null;
    const finalCode = suggestion.promotion
      ? (`${fromPiece[0]}${suggestion.promotion.toUpperCase()}` as PieceCode)
      : fromPiece;
    return {
      square: suggestion.to as Square,
      code: finalCode,
    };
  }, [suggestion, pieces, editMode, showGhostPiece]);

  const commitOrPromptPromotion = (from: Square, to: Square) => {
    const matching = legalMoves.filter((m) => m.from === from && m.to === to);
    if (matching.length === 0) return false;

    const isPromo = matching.some((m) => Boolean(m.promotion));
    if (isPromo) {
      if (autoQueen) {
        onUserMove({ from, to, promotion: 'q' });
      } else {
        setPendingPromotion({ from, to, color: chess.turn() });
      }
    } else {
      onUserMove({ from, to });
    }
    setSelectedSquare(null);
    return true;
  };

  const handleSquareTap = (sq: Square) => {
    if (editMode) {
      onEditSquare(sq);
      return;
    }
    if (disabled) return;

    setPendingPromotion(null);
    const pieceAtSq = pieces.get(sq);
    const turn = chess.turn();

    if (selectedSquare && legalTargetsFromSelected.has(sq)) {
      commitOrPromptPromotion(selectedSquare, sq);
      return;
    }

    if (pieceAtSq && pieceAtSq[0] === turn) {
      setSelectedSquare(selectedSquare === sq ? null : sq);
      return;
    }

    if (!selectedSquare && smartOneTap) {
      const reaching = legalMoves.filter((m) => m.to === sq);
      const uniqueOrigins = new Set(reaching.map((m) => m.from));
      if (uniqueOrigins.size === 1) {
        const origin = reaching[0].from as Square;
        commitOrPromptPromotion(origin, sq);
        return;
      }
    }

    setSelectedSquare(null);
  };

  const pointer = useBoardPointer({
    board: boardRef, position: fen + ':' + editMode, orientation, fast,
    blocked: (Boolean(disabled) && !editMode) || Boolean(pendingPromotion),
    select: setSelectedSquare,
    tap: handleSquareTap,
    canDrag: sq => !editMode && pieces.get(sq)?.[0] === chess.turn(),
    drop(from, to) {
      const valid = commitOrPromptPromotion(from, to);
      if (valid) dropped.current = to;
      return valid;
    },
  });

  useLayoutEffect(() => {
    setPendingPromotion(null);
    dropped.current = null;
  }, [orientation, disabled, editMode]);

  useLayoutEffect(() => {
    setPendingPromotion(null);
    const before = previous.current;
    previous.current = pieces;
    const skip = dropped.current;
    dropped.current = null;
    const board = boardRef.current;
    if (!before || !board || editMode || reducedMotion()) return;
    const removed = [...before].filter(([sq, code]) => pieces.get(sq) !== code);
    const added = [...pieces].filter(([sq, code]) => before.get(sq) !== code);
    if (removed.length > 2 || added.length > 2) return;
    const animations: Animation[] = [];
    for (const [to, code] of added) {
      const origin = removed.find(([sq, old]) => sq !== to && old === code)
        ?? removed.find(([sq, old]) => old[0] === code[0] && (
          (old[1] === 'P' && /[18]/.test(to)) || (code[1] === 'P' && /[18]/.test(sq))
        ));
      if (!origin) continue;
      const target = board.querySelector<HTMLElement>('[data-square="' + to + '"]')!;
      if (to !== skip) {
        const start = squareToPercentCenter(origin[0], orientation);
        const end = squareToPercentCenter(to, orientation);
        const scale = board.clientWidth / 100;
        const svg = target.querySelector('.board-sq__piece')!;
        animations.push(svg.animate([
          { transform: 'translate3d(' + (start.x - end.x) * scale + 'px,' + (start.y - end.y) * scale + 'px,0)', zIndex: 5 },
          { transform: 'translate3d(0,0,0)', zIndex: 5 },
        ], { duration: fast ? 65 : 190, easing: spring }));
      }
      if (removed.length > added.length) {
        animations.push(target.querySelector('.capture-burst')!.animate([
          { opacity: 1, transform: 'scale(.38)' }, { opacity: 0, transform: 'scale(1.25)' },
        ], { delay: to === skip || fast ? 0 : 100, duration: fast ? 90 : 240, easing: 'ease-out' }));
      }
    }
    return () => animations.forEach(animation => animation.cancel());
  }, [pieces, orientation, editMode, fast]);

  const promoAnchor = pendingPromotion && squareToPercentCenter(pendingPromotion.to, orientation);
  const orderedRanks = orientation === 'w' ? RANKS : [...RANKS].reverse();
  const orderedFiles = orientation === 'w' ? FILES : [...FILES].reverse();

  const primaryArrow =
    !reviewArrows && suggestion && !editMode && !pendingPromotion
      ? buildSleekArrowGeometry(suggestion.from, suggestion.to, orientation, {
          headLen: 4.3,
          headHalfW: 2.9,
          tailHalfW: 0.78,
          neckHalfW: 1.15,
          shaftGapBeforeBase: 0,
        })
      : null;

  const secondarySource: SecondaryMoveArrow | null =
    !reviewArrows && showOpponentArrow && !editMode && !pendingPromotion
      ? suggestion?.expectedReply ?? opponentThreat
      : null;

  const secondaryArrow = secondarySource
    ? buildSleekArrowGeometry(secondarySource.from, secondarySource.to, orientation, {
        headLen: 3.7,
        headHalfW: 2.45,
        // Terminate dashed path cleanly BEFORE the arrowhead base (zero overlap!)
        shaftGapBeforeBase: 0.55,
      })
    : null;

  const reviewPlayedArrow = reviewArrows?.played
    ? buildSleekArrowGeometry(reviewArrows.played.from, reviewArrows.played.to, orientation, {
        headLen: 4.3,
        headHalfW: 2.9,
        tailHalfW: 0.78,
        neckHalfW: 1.15,
        shaftGapBeforeBase: 0,
      })
    : null;

  const reviewFollowUpArrow = reviewArrows?.followUp
    ? buildSleekArrowGeometry(reviewArrows.followUp.from, reviewArrows.followUp.to, orientation, {
        headLen: 3.8,
        headHalfW: 2.5,
        shaftGapBeforeBase: 0.55,
      })
    : null;

  const reviewThreatArrow = reviewArrows?.threat
    ? buildSleekArrowGeometry(reviewArrows.threat.from, reviewArrows.threat.to, orientation, {
        headLen: 3.6,
        headHalfW: 2.35,
        shaftGapBeforeBase: 0.55,
      })
    : null;

  const hasAnyArrow = Boolean(
    primaryArrow ||
      secondaryArrow ||
      reviewPlayedArrow ||
      reviewFollowUpArrow ||
      reviewThreatArrow
  );

  const suggestionTargetSquare =
    !reviewArrows && suggestion && !editMode && !pendingPromotion && !showGhostPiece
      ? (suggestion.to as Square)
      : null;

  return (
    <div
      ref={boardRef}
      className={`chess-board ${editMode ? 'is-edit-mode' : ''}`}
      {...pointer.handlers}
      onContextMenu={e => e.preventDefault()}
      data-board-theme={boardTheme}
      data-edit-brush={editMode ? editBrush : undefined}
    >
      <div className="chess-board__grid">
        {orderedRanks.map((rank, rIdx) =>
          orderedFiles.map((file, fIdx) => {
            const sq = `${file}${rank}` as Square;
            const fileIndex = FILES.indexOf(file);
            const rankIndex = Number(rank) - 1;
            const isLight = (fileIndex + rankIndex) % 2 === 1;
            const piece = pieces.get(sq);
            const isSelected = selectedSquare === sq;
            const isLegalTarget = legalTargetsFromSelected.has(sq);
            const capture = isLegalTarget && (piece || legalMoves.some(m =>
              m.from === selectedSquare && m.to === sq && m.isEnPassant()));
            const isLastMove = lastMove?.from === sq || lastMove?.to === sq;
            const isCheck = checkedKingSquare === sq;
            const isGhostTarget = ghostPiece?.square === sq;
            const isSuggestionRing = suggestionTargetSquare === sq;

            return (
              <div
                key={sq}
                className={[
                  'board-sq',
                  isLight ? 'is-light' : 'is-dark',
                  isLastMove ? 'is-last-move' : '',
                  isSelected ? 'is-selected' : '',
                  isCheck ? 'is-check' : '',
                  isLegalTarget ? 'is-legal' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onPointerDown={(e) => pointer.down(e, sq)}
                data-square={sq}
              >
                {fIdx === 0 && (
                  <span className="board-sq__coord board-sq__coord--rank">{rank}</span>
                )}
                {rIdx === 7 && (
                  <span className="board-sq__coord board-sq__coord--file">{file}</span>
                )}

                {isLegalTarget && !capture && <span className="board-sq__dot" />}
                {capture && <span className="board-sq__ring" />}

                {/* Subtle modern destination ring (default) or optional soft 35% ghost silhouette */}
                {isSuggestionRing && <span className="board-sq__target-ring" aria-hidden="true" />}
                {isGhostTarget && !pendingPromotion && ghostPiece && (
                  <ChessPieceSvg
                    code={ghostPiece.code}
                    className="board-sq__ghost-piece"
                    opacity={0.35}
                  />
                )}

                <span className="capture-burst" />
                {piece && (
                  <ChessPieceSvg code={piece} className="board-sq__piece" />
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Revamped Sleek Dual-Side & Post-Game Review SVG Move Arrow Layer */}
      {hasAnyArrow && (
        <svg
          className="chess-board__arrows"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            {primaryArrow && (
              <linearGradient
                id="ryan-primary-arrow-grad"
                gradientUnits="userSpaceOnUse"
                x1={primaryArrow.startX}
                y1={primaryArrow.startY}
                x2={primaryArrow.tipX}
                y2={primaryArrow.tipY}
              >
                <stop offset="0%" stopColor="#FBBF24" />
                <stop offset="100%" stopColor="#F59E0B" />
              </linearGradient>
            )}
            {reviewPlayedArrow && (
              <linearGradient
                id="ryan-review-played-grad"
                gradientUnits="userSpaceOnUse"
                x1={reviewPlayedArrow.startX}
                y1={reviewPlayedArrow.startY}
                x2={reviewPlayedArrow.tipX}
                y2={reviewPlayedArrow.tipY}
              >
                <stop offset="0%" stopColor="#34D399" />
                <stop offset="100%" stopColor="#10B981" />
              </linearGradient>
            )}
            <filter id="ryan-arrow-shadow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow
                dx="0"
                dy="0.45"
                stdDeviation="0.55"
                floodColor="#020617"
                floodOpacity="0.42"
              />
            </filter>
          </defs>

          {/* Review Stopped Threat Arrow (Subtle Dashed Red) */}
          {reviewThreatArrow && (
            <g className="arrow-review-threat" opacity="0.82" filter="url(#ryan-arrow-shadow)">
              <path
                d={reviewThreatArrow.shaftPath}
                fill="none"
                stroke="#FEF2F2"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.0 1.8"
                opacity="0.72"
              />
              <path
                d={reviewThreatArrow.shaftPath}
                fill="none"
                stroke="#EF4444"
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.0 1.8"
              />
              <polygon
                points={reviewThreatArrow.headPoints}
                fill="#EF4444"
                stroke="#FEF2F2"
                strokeWidth="0.38"
                strokeLinejoin="round"
              />
            </g>
          )}

          {/* Review Follow-Up Arrow (Dashed Cyan) */}
          {reviewFollowUpArrow && (
            <g className="arrow-review-followup" opacity="0.86" filter="url(#ryan-arrow-shadow)">
              <path
                d={reviewFollowUpArrow.shaftPath}
                fill="none"
                stroke="#F8FAFC"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.2 1.85"
                opacity="0.78"
              />
              <path
                d={reviewFollowUpArrow.shaftPath}
                fill="none"
                stroke="#38BDF8"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.2 1.85"
              />
              <polygon
                points={reviewFollowUpArrow.headPoints}
                fill="#38BDF8"
                stroke="#F8FAFC"
                strokeWidth="0.42"
                strokeLinejoin="round"
              />
            </g>
          )}

          {/* Review Played Move Arrow (Solid Emerald) */}
          {reviewPlayedArrow && (
            <g className="arrow-review-played" opacity="0.90" filter="url(#ryan-arrow-shadow)">
              {reviewPlayedArrow.taperedShaftPolygon ? (
                <>
                  <circle
                    cx={reviewPlayedArrow.startX}
                    cy={reviewPlayedArrow.startY}
                    r="0.78"
                    fill="#34D399"
                  />
                  <polygon
                    points={reviewPlayedArrow.taperedShaftPolygon}
                    fill="url(#ryan-review-played-grad)"
                  />
                </>
              ) : (
                <path
                  d={reviewPlayedArrow.shaftPath}
                  fill="none"
                  stroke="url(#ryan-review-played-grad)"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              <polygon
                points={reviewPlayedArrow.headPoints}
                fill="url(#ryan-review-played-grad)"
                strokeLinejoin="round"
              />
            </g>
          )}

          {/* Secondary Arrow: Opponent's Best Reply / Threat (Cool Slate-Cyan Dashed, Zero Overlap!) */}
          {secondaryArrow && (
            <g className="arrow-expected-reply" opacity="0.76" filter="url(#ryan-arrow-shadow)">
              <path
                d={secondaryArrow.shaftPath}
                fill="none"
                stroke="#F8FAFC"
                strokeWidth="2.15"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.2 1.85"
                opacity="0.78"
              />
              <path
                d={secondaryArrow.shaftPath}
                fill="none"
                stroke="#38BDF8"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray="2.2 1.85"
              />
              <polygon
                points={secondaryArrow.headPoints}
                fill="#38BDF8"
                stroke="#F8FAFC"
                strokeWidth="0.42"
                strokeLinejoin="round"
              />
            </g>
          )}

          {/* Primary Arrow: Your Recommended Move (Tapered Amber-Gold Gradient + Soft Shadow) */}
          {primaryArrow && (
            <g className="arrow-suggestion" opacity="0.88" filter="url(#ryan-arrow-shadow)">
              {primaryArrow.taperedShaftPolygon ? (
                <>
                  <circle
                    cx={primaryArrow.startX}
                    cy={primaryArrow.startY}
                    r="0.78"
                    fill="#FBBF24"
                  />
                  <polygon
                    points={primaryArrow.taperedShaftPolygon}
                    fill="url(#ryan-primary-arrow-grad)"
                  />
                </>
              ) : (
                <path
                  d={primaryArrow.shaftPath}
                  fill="none"
                  stroke="url(#ryan-primary-arrow-grad)"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              <polygon
                points={primaryArrow.headPoints}
                fill="url(#ryan-primary-arrow-grad)"
                strokeLinejoin="round"
              />
            </g>
          )}
        </svg>
      )}

      {createPortal(<div aria-hidden="true" className="chess-board__drag-ghost" ref={pointer.overlay} />, document.body)}

      {pendingPromotion && promoAnchor && (
        <div className="promotion-overlay" onClick={() => {
          dropped.current = null;
          setPendingPromotion(null);
        }}>
          <div className="promotion-picker" role="group" aria-label="Promote pawn"
            style={{ left: (promoAnchor.x - 6.25) + '%',
              ...(promoAnchor.y < 50 ? { top: 0 } : { bottom: 0, flexDirection: 'column-reverse' }) }}
            onClick={e => e.stopPropagation()}>
              {(['q', 'r', 'b', 'n'] as const).map((promo) => (
                <button
                  key={promo}
                  aria-label={'Promote to ' + ({ q: 'queen', r: 'rook', b: 'bishop', n: 'knight' })[promo]}
                  type="button"
                  className="promotion-picker__btn"
                  onClick={() => {
                    onUserMove({
                      from: pendingPromotion.from,
                      to: pendingPromotion.to,
                      promotion: promo,
                    });
                    setPendingPromotion(null);
                  }}
                >
                  <ChessPieceSvg
                    code={`${pendingPromotion.color}${promo.toUpperCase()}` as PieceCode}
                    className="promotion-picker__piece"
                  />
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  );
};
