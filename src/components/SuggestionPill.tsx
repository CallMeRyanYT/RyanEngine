import React from 'react';
import {
  BookOpen, BrainCircuit, CirclePlay, Crown, Eye, Handshake, Hourglass,
  Radio, ShieldAlert, ShieldCheck, Sparkles, Swords, Timer, Zap,
} from 'lucide-react';
import type { Color, EngineMode, EngineSuggestion, SelectionReason } from '../engine';
import { getSyncStatusView, type PhoneAppSyncState, type SyncHubMode } from '../services/syncStatus';
import type { RelayConnectionState } from '../services/relayClient';

interface SuggestionPillProps {
  suggestion: EngineSuggestion | null;
  thinking: boolean;
  engineMode: EngineMode;
  isMyTurn: boolean;
  isLiveSynced: boolean;
  syncMode?: SyncHubMode;
  relayStatus?: RelayConnectionState;
  phoneRelayRunning?: boolean;
  phoneAppState?: PhoneAppSyncState;
  receivedBoard?: boolean;
  previewing: boolean;
  waitingForBoard: boolean;
  waitingForNewGame: boolean;
  gameOverLabel: string | null;
  winner?: Color;
  inCheck: boolean;
  lowTimeMode: boolean;
  outcomeHint?: string;
  blunderHint?: string;
  onApplySuggestion: () => void;
}

const labels: Record<SelectionReason, string> = {
  'full-loss': 'Full Loss',
  book: 'Opening book',
  'punisher-mate': 'Forced mate',
  'punisher-blunder': 'Tactical opportunity',
  'cruise-control': 'Practical cruise',
  'critical-imperfection': 'Human choice',
  'budgeted-mistake': 'Human inaccuracy',
  'safe-blunder-cushion': 'Safe blunder',
  'safe-blunder-oversight': 'Safe oversight',
  'close-loss-drift': 'Drift slip',
  'close-loss-resistance': 'Fighting down',
  'blunder-guard-fallback': 'Blunder guard',
  'sf-human-fallback': 'SF-Human',
  'low-time-practical': 'Blitz',
  'pure-maia': 'Pure Maia',
  'max-stockfish': 'Max Stockfish',
  'human-weighted': 'Balanced',
  forced: 'Only move',
};

export const SuggestionPill: React.FC<SuggestionPillProps> = ({
  suggestion,
  thinking,
  engineMode,
  isMyTurn,
  isLiveSynced,
  syncMode = 'standalone',
  relayStatus = 'disconnected',
  phoneRelayRunning = false,
  phoneAppState = 'idle',
  receivedBoard = false,
  previewing,
  waitingForBoard,
  waitingForNewGame,
  gameOverLabel,
  winner,
  inCheck,
  lowTimeMode,
  outcomeHint,
  blunderHint,
  onApplySuggestion,
}) => {
  const syncView = getSyncStatusView({
    syncMode,
    relayStatus,
    receivedBoard,
    phoneRelayRunning,
    phoneAppState,
    waitingForNewGame,
  });

  const canPlay = Boolean(suggestion && !isLiveSynced && !gameOverLabel && !thinking);
  let state = 'idle';
  let Icon = Timer;
  let title = 'Your move';
  let detail = isLiveSynced ? syncView.liveFollowDetail : 'Select a piece to move';
  let score = '';
  let pace = 0;

  if (waitingForBoard) {
    state = 'sync';
    Icon = Radio;
    title = syncView.waitingTitle;
    detail = syncView.waitingDetail;
  } else if (gameOverLabel) {
    state = winner ? 'mate' : 'draw';
    Icon = winner ? Crown : Handshake;
    title = gameOverLabel;
    detail = isLiveSynced ? syncView.gameOverDetail : 'Start another game below';
    score = winner === 'w' ? '1–0' : winner === 'b' ? '0–1' : '½–½';
  } else if (thinking) {
    state = 'thinking';
    Icon = BrainCircuit;
    title = lowTimeMode ? 'Quick scan…' : 'Thinking…';
    detail = engineMode === 'max-stockfish' ? 'Max Stockfish'
      : engineMode === 'pure-maia' ? 'Pure Maia-2' : 'Maia-2 + Stockfish';
  } else if (previewing && suggestion) {
    state = 'preview';
    Icon = Eye;
    title = `Preview · ${suggestion.san}`;
    detail = `App only · ${suggestion.from} → ${suggestion.to}`;
  } else if (suggestion) {
    const { reason, maiaProb, san, timing, expectedReply } = suggestion;
    state = inCheck ? 'check' : lowTimeMode ? 'blitz' : 'suggestion';
    Icon = inCheck ? ShieldAlert : lowTimeMode ? Zap : reason === 'book' ? BookOpen
      : reason === 'punisher-mate' || reason === 'punisher-blunder' ? Swords
      : reason === 'blunder-guard-fallback' ? ShieldCheck : Sparkles;
    const probability = reason === 'max-stockfish' || suggestion.maiaIsFallback ? ''
      : ` · ${Math.round(maiaProb * 100)}%`;
    title = `Play ${san}${probability}`;
    pace = Math.max(280, timing.targetMs);
    const reply = expectedReply ? ` · Expect ${expectedReply.san}` : '';
    detail = `${labels[reason]} · ${(pace / 1000).toFixed(1)}s${reply}`;
  } else if (!isMyTurn) {
    state = 'opponent';
    Icon = Hourglass;
    title = isLiveSynced ? 'Opponent to move' : 'Tap opponent move';
    detail = isLiveSynced ? syncView.liveFollowDetail : 'Your suggestion follows their move';
  }

  if (blunderHint && !waitingForBoard && !gameOverLabel) detail = blunderHint;

  if (outcomeHint && !waitingForBoard) detail = `Full Loss · ${outcomeHint}`;

  return (
    <button type="button" className="suggestion-pill" data-state={state}
      onClick={canPlay ? onApplySuggestion : undefined} disabled={!canPlay}
      title={canPlay ? 'Play this move on the app board' : undefined}>
      <span className="pace-ring" aria-hidden="true">
        <Icon key={state} size={22} strokeWidth={1.9} />
        {pace > 0 && <svg key={suggestion?.fen + ':' + suggestion?.uci} viewBox="0 0 44 44" className="pace-ring__svg">
          <circle cx="22" cy="22" r="20.5" pathLength="1" style={{ animationDuration: pace + 'ms' }} />
        </svg>}
      </span>
      <span className="suggestion-pill__text" aria-live="polite" aria-atomic="true">
        <span className="suggestion-pill__main">{title}</span>
        <span className="suggestion-pill__sub">{detail}</span>
      </span>
      {score && <span className="game-score">{score}</span>}
      {canPlay && <CirclePlay className="apply-move" size={22} aria-hidden="true" />}
    </button>
  );
};
