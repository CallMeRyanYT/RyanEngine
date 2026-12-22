import React from 'react';
import type { Color } from '../engine';

interface EvalBarProps {
  /** White-perspective centipawns */
  evalWhiteCp: number;
  /** White-perspective forced mate in N (positive = White mates, negative = Black mates) */
  evalWhiteMate: number | null;
  orientation: Color;
  result?: Color | 'draw';
}

function computeWhiteFillPercent(cp: number, mate: number | null): number {
  if (mate !== null) {
    return mate > 0 ? 98 : 2;
  }
  // Smooth logistic mapping (+/- 500cp maps cleanly without pinning prematurely)
  const logistic = 1 / (1 + Math.exp(-0.004 * cp));
  return Math.max(4, Math.min(96, logistic * 100));
}

function formatEvalLabel(cp: number, mate: number | null): string {
  if (mate !== null) {
    return `M${Math.abs(mate)}`;
  }
  const pawns = Math.abs(cp) / 100;
  const value = pawns >= 10 ? pawns.toFixed(0) : pawns.toFixed(1);
  return Number(value) === 0 ? '0.0' : (cp > 0 ? '+' : '−') + value;
}

export const EvalBar: React.FC<EvalBarProps> = ({
  evalWhiteCp,
  evalWhiteMate,
  orientation,
  result,
}) => {
  const whitePct = result === 'w' ? 100 : result === 'b' ? 0 : result === 'draw' ? 50
    : computeWhiteFillPercent(evalWhiteCp, evalWhiteMate);
  const label = result === 'draw' ? '½' : result ? '#' : formatEvalLabel(evalWhiteCp, evalWhiteMate);
  const whiteAdvantage = whitePct >= 50;

  // When White is at bottom, White bar grows from bottom; when Black is at bottom, from top
  const isWhiteBottom = orientation === 'w';
  const labelAtBottom = isWhiteBottom ? whiteAdvantage : !whiteAdvantage;

  return (
    <div
      className="eval-bar"
      role="meter"
      aria-label="Position evaluation"
      aria-valuenow={Math.round(whitePct)}
      aria-valuemin={0}
      aria-valuemax={100}
      title={
        result === 'draw' ? 'Draw' : result ? (result === 'w' ? 'White wins' : 'Black wins')
        : evalWhiteMate !== null
          ? `Mate in ${Math.abs(evalWhiteMate)} for ${evalWhiteMate > 0 ? 'White' : 'Black'}`
          : `Eval: ${evalWhiteCp >= 0 ? '+' : ''}${(evalWhiteCp / 100).toFixed(2)}`
      }
    >
      <div
        className="eval-bar__white-fill"
        style={{
          transform: 'scaleY(' + whitePct / 100 + ')',
          transformOrigin: isWhiteBottom ? 'bottom' : 'top',
        }}
      />
      <span key={label}
        className={`eval-bar__label ${labelAtBottom ? 'is-bottom' : 'is-top'} ${
          whiteAdvantage ? 'is-on-light' : 'is-on-dark'
        }`}
      >
        {label}
      </span>
    </div>
  );
};
