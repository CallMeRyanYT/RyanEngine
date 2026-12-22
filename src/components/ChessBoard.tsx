import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { reducedMotion, spring, useBoardPointer } from './useBoardPointer';
import { Chess, type Square } from 'chess.js';
import { sanitizeFenForMaia, type Color, type EngineSuggestion } from '../engine';
import { ChessPieceSvg, type PieceCode } from './ChessPieces';

export type BoardTheme = 'chesscom-green' | 'slate-dark' | 'tournament-wood';

export interface BoardMoveInput {
  from: Square;
  to: Square;
  promotion?: 'q' | 'r' | 'b' | 'n';
}

interface ChessBoardProps {
  fen: string;
  orientation: Color;
  boardTheme: BoardTheme;
  suggestion: EngineSuggestion | null;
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

function renderArrowGeometry(
  from: string,
  to: string,
  orientation: Color,
  shortenTip = 3.2
): { x1: number; y1: number; x2: number; y2: number; headPoints: string } {
  const start = squareToPercentCenter(from, orientation);
  const end = squareToPercentCenter(to, orientation);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;

  const x1 = start.x + ux * 1.4;
  const y1 = start.y + uy * 1.4;
  const tipX = end.x - ux * 1.2;
  const tipY = end.y - uy * 1.2;
  const x2 = end.x - ux * shortenTip;
  const y2 = end.y - uy * shortenTip;

  const headLen = 3.8;
  const headWidth = 2.7;
  const baseX = tipX - ux * headLen;
  const baseY = tipY - uy * headLen;
  const px = -uy;
  const py = ux;

  const p1 = `${tipX},${tipY}`;
  const p2 = `${baseX + px * headWidth},${baseY + py * headWidth}`;
  const p3 = `${baseX - px * headWidth},${baseY - py * headWidth}`;

  return { x1, y1, x2, y2, headPoints: `${p1} ${p2} ${p3}` };
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
  fen,
  orientation,
  boardTheme,
  suggestion,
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

  // Ghost piece on suggestion destination square
  const ghostPiece = useMemo<{ square: Square; code: PieceCode } | null>(() => {
    if (!suggestion || editMode) return null;
    const fromPiece = pieces.get(suggestion.from as Square);
    if (!fromPiece) return null;
    const finalCode = suggestion.promotion
      ? (`${fromPiece[0]}${suggestion.promotion.toUpperCase()}` as PieceCode)
      : fromPiece;
    return {
      square: suggestion.to as Square,
      code: finalCode,
    };
  }, [suggestion, pieces, editMode]);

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

    // 1. If a piece is already selected and tapped square is a legal target -> move
    if (selectedSquare && legalTargetsFromSelected.has(sq)) {
      commitOrPromptPromotion(selectedSquare, sq);
      return;
    }

    // 2. Tap on our own piece (current side-to-move) -> select/toggle
    if (pieceAtSq && pieceAtSq[0] === turn) {
      setSelectedSquare(selectedSquare === sq ? null : sq);
      return;
    }

    // 3. Smart One-Tap Move: tapping an empty square or enemy piece immediately moves
    //    if EXACTLY ONE legal piece (unique origin square) can reach `sq`!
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
    // Arbitrary position imports aren't moves. Two destinations allow
    // castling and undoing a capture (including en passant).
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
    suggestion && !editMode && !pendingPromotion
      ? renderArrowGeometry(suggestion.from, suggestion.to, orientation, 3.2)
      : null;

  const expectedReplyArrow =
    suggestion?.expectedReply && !editMode
      ? renderArrowGeometry(
          suggestion.expectedReply.from,
          suggestion.expectedReply.to,
          orientation,
          3.1
        )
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
            // Strict FIDE / Chess.com square color parity:
            // a=0..h=7, rank1=0..rank8=7 -> LIGHT when (fileIndex + rankIndex) % 2 === 1
            // Ensures a8 & h1 are always LIGHT and h8 & a1 are always DARK in BOTH orientations.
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
                {/* Rank & File coordinates on outer edges */}
                {fIdx === 0 && (
                  <span className="board-sq__coord board-sq__coord--rank">{rank}</span>
                )}
                {rIdx === 7 && (
                  <span className="board-sq__coord board-sq__coord--file">{file}</span>
                )}

                {/* Legal target indicator */}
                {isLegalTarget && !capture && <span className="board-sq__dot" />}
                {capture && <span className="board-sq__ring" />}

                {/* Subtle translucent ghost piece for suggested move */}
                {isGhostTarget && !pendingPromotion && ghostPiece && (
                  <ChessPieceSvg
                    code={ghostPiece.code}
                    className="board-sq__ghost-piece"
                    opacity={0.42}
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

      {/* SVG Arrow Layer: High-contrast vivid orange primary arrow + subtle charcoal/white dashed reply arrow */}
      {primaryArrow && <svg
        className="chess-board__arrows"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {expectedReplyArrow && (
          <g className="arrow-expected-reply">
            {/* Subtle white halo behind dashed charcoal arrow for crisp readability on both dark green and cream */}
            <line
              x1={expectedReplyArrow.x1}
              y1={expectedReplyArrow.y1}
              x2={expectedReplyArrow.x2}
              y2={expectedReplyArrow.y2}
              stroke="rgba(255, 255, 255, 0.48)"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeDasharray="2.5 2.1"
            />
            <line
              x1={expectedReplyArrow.x1}
              y1={expectedReplyArrow.y1}
              x2={expectedReplyArrow.x2}
              y2={expectedReplyArrow.y2}
              stroke="rgba(15, 23, 42, 0.72)"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeDasharray="2.5 2.1"
            />
            <polygon
              points={expectedReplyArrow.headPoints}
              fill="rgba(15, 23, 42, 0.76)"
              stroke="rgba(255, 255, 255, 0.55)"
              strokeWidth="0.4"
            />
          </g>
        )}

        {primaryArrow && (
          <g className="arrow-suggestion">
            <line
              x1={primaryArrow.x1}
              y1={primaryArrow.y1}
              x2={primaryArrow.x2}
              y2={primaryArrow.y2}
              stroke="rgba(255, 170, 0, 0.88)"
              strokeWidth="2.55"
              strokeLinecap="round"
            />
            <polygon
              points={primaryArrow.headPoints}
              fill="rgba(255, 170, 0, 0.88)"
            />
          </g>
        )}
      </svg>}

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
