import React, { useEffect, useState } from 'react';
import { Sparkles, Zap, ShieldCheck, BookOpen } from 'lucide-react';
import type { EngineMode, EngineSuggestion } from '../engine';

interface SuggestionPillProps {
  suggestion: EngineSuggestion | null;
  thinking: boolean;
  engineMode: EngineMode;
  isMyTurn: boolean;
  isLiveSynced: boolean;
  previewing: boolean;
  waitingForBoard: boolean;
  gameOverLabel: string | null;
  lowTimeMode: boolean;
  onApplySuggestion: () => void;
}

/**
 * Large Suggestion Pill wrapped with a subtle circular Human Pace Ring
 * that visualizes Stage 4's simulated 5+0 human think time without ever blocking input.
 */
export const SuggestionPill: React.FC<SuggestionPillProps> = ({
  suggestion,
  thinking,
  engineMode,
  isMyTurn,
  isLiveSynced,
  previewing,
  waitingForBoard,
  gameOverLabel,
  lowTimeMode,
  onApplySuggestion,
}) => {
  const [paceProgress, setPaceProgress] = useState(0);

  useEffect(() => {
    if (!suggestion) {
      setPaceProgress(0);
      return;
    }

    const duration = Math.max(280, suggestion.timing.targetMs);
    const start = performance.now();
    let rafId = 0;

    const tick = (now: number) => {
      const elapsed = now - start;
      const ratio = Math.min(1, elapsed / duration);
      setPaceProgress(ratio);
      if (ratio < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [suggestion]);

  // SVG circular Human Pace Ring around the left icon badge
  const ringRadius = 15;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const strokeDashoffset = ringCircumference * (1 - paceProgress);
  const paceReady = paceProgress >= 0.99;

  const canClickToApply = Boolean(suggestion && !isLiveSynced && !gameOverLabel);

  const renderBadgeIcon = () => {
    if (suggestion?.reason === 'book') {
      return <BookOpen size={15} className="pace-ring__icon" />;
    }
    if (
      suggestion?.reason === 'punisher-mate' ||
      suggestion?.reason === 'punisher-blunder' ||
      suggestion?.reason === 'blunder-guard-fallback'
    ) {
      return <ShieldCheck size={15} className="pace-ring__icon" />;
    }
    if (lowTimeMode) {
      return <Zap size={15} className="pace-ring__icon is-amber" />;
    }
    return <Sparkles size={15} className="pace-ring__icon" />;
  };

  let primaryText = 'Waiting for move';
  let subText = isLiveSynced ? 'PC Live Sync active' : 'Tap board to play';

  if (waitingForBoard) {
    primaryText = 'Waiting for PC board';
    subText = 'See ? → Connect extension';
  } else if (previewing && suggestion) {
    primaryText = `Preview · ${suggestion.san}`;
    subText = `App only · ${suggestion.from} → ${suggestion.to}`;
  } else if (gameOverLabel) {
    primaryText = gameOverLabel;
    subText = isLiveSynced ? 'Waiting for the next board' : 'Start New Game below';
  } else if (thinking) {
    const modeLabel =
      engineMode === 'max-stockfish'
        ? 'Max Stockfish'
        : engineMode === 'pure-maia'
        ? 'Pure Maia-2'
        : 'Maia-2 + Stockfish';
    primaryText = lowTimeMode ? 'Scramble scan...' : 'Thinking...';
    subText = lowTimeMode ? `${modeLabel} · <120ms` : modeLabel;
  } else if (suggestion) {
    const humanPct = Math.round(suggestion.maiaProb * 100);
    primaryText =
      suggestion.reason === 'sf-human-fallback'
        ? `Play ${suggestion.san} · SF-Human`
        : suggestion.reason === 'max-stockfish'
        ? `Play ${suggestion.san} · Max SF`
        : `Play ${suggestion.san} · Human ${humanPct}%`;
    const paceSec = (suggestion.timing.targetMs / 1000).toFixed(1);
    const tag =
      suggestion.reason === 'book'
        ? 'Book'
        : suggestion.reason === 'punisher-mate'
        ? 'Mate Punish'
        : suggestion.reason === 'punisher-blunder'
        ? 'Punish Blunder'
        : suggestion.reason === 'blunder-guard-fallback'
        ? 'Blunder Guard'
        : suggestion.reason === 'sf-human-fallback'
        ? 'SF-Human Fallback'
        : suggestion.reason === 'low-time-practical'
        ? 'Blitz Practical'
        : suggestion.reason === 'pure-maia'
        ? 'Pure Maia'
        : suggestion.reason === 'max-stockfish'
        ? 'Max SF'
        : 'Balanced';

    subText = `${tag} · ${paceSec}s pace${
      suggestion.expectedReply ? ` · Expect ${suggestion.expectedReply.san}` : ''
    }`;
  } else if (!isMyTurn) {
    primaryText = isLiveSynced ? 'Opponent to move' : 'Tap opponent move';
    subText = isLiveSynced ? 'Mirroring PC board live' : 'Your move auto-suggests next';
  }

  return (
    <button
      type="button"
      className={`suggestion-pill ${suggestion ? 'has-suggestion' : ''} ${
        paceReady && suggestion ? 'is-pace-ready' : ''
      } ${lowTimeMode ? 'is-low-time' : ''}`}
      onClick={() => {
        if (canClickToApply) onApplySuggestion();
      }}
      disabled={!canClickToApply}
      title={
        isLiveSynced
          ? 'Live PC Sync: make the move on your PC — board mirrors automatically'
          : canClickToApply
          ? 'Tap to play suggested move on board'
          : undefined
      }
    >
      {/* Subtle circular Human Pace Ring */}
      <span className="pace-ring" aria-hidden="true">
        <svg viewBox="0 0 38 38" className="pace-ring__svg">
          <circle
            cx="19"
            cy="19"
            r={ringRadius}
            className="pace-ring__track"
          />
          <circle
            cx="19"
            cy="19"
            r={ringRadius}
            className={`pace-ring__progress ${paceReady ? 'is-done' : ''}`}
            strokeDasharray={ringCircumference}
            strokeDashoffset={suggestion ? strokeDashoffset : ringCircumference}
          />
        </svg>
        {renderBadgeIcon()}
      </span>

      <span className="suggestion-pill__text">
        <span className="suggestion-pill__main">{primaryText}</span>
        <span className="suggestion-pill__sub">{subText}</span>
      </span>
    </button>
  );
};
