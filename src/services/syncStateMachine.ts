import { Chess } from 'chess.js';
import {
  diffFenMove,
  getTurnFromFen,
  isStartingPlacement,
  placementOnlyFromFen,
  sanitizeFenForMaia,
  STARTING_FEN,
  type Color,
  type EngineSuggestion,
} from '../engine';

export interface RelayBoardMessage {
  type: 'board_state';
  fen: string;
  orientation?: 'white' | 'black';
  timestamp?: number;
  source?: string;
}

export interface SyncStateInput {
  currentFen: string;
  myColor: Color;
  activeSuggestionUci: string | null;
}

export interface SyncTransition {
  kind: 'noop' | 'new-game' | 'move-applied' | 'fen-reset';
  nextFen: string;
  nextMyColor: Color;
  orientationChanged: boolean;
  appliedMoves: Array<{ uci: string; san: string; from: string; to: string; promotion?: string }>;
  /** True when the user played a different move on PC than what RyanEngine suggested */
  userDeviated: boolean;
  /** True whenever any pending Stockfish / Maia-2 job must be immediately cancelled */
  shouldCancelEngine: boolean;
  /** True when the committed PC board is now awaiting `nextMyColor`'s move */
  shouldSuggest: boolean;
  /** True when telemetry and move history should reset (fresh starting FEN) */
  shouldResetGame: boolean;
}

/**
 * Standalone Opponent-Only Tap Mode (`Auto-Apply My Move`) is STRICTLY disabled
 * during Live PC Sync so the PC chessboard remains the Single Source of Truth.
 */
export function shouldAutoApplyMyMove(
  isLiveSynced: boolean,
  autoApplySetting: boolean
): boolean {
  if (isLiveSynced) return false;
  return autoApplySetting;
}

// Project one legal move for display only. Every relay diff still starts at
// the last confirmed FEN, including when two moves arrive together.
export function previewReply(
  fen: string,
  myColor: Color,
  suggestion: Pick<EngineSuggestion, 'fen' | 'from' | 'to' | 'promotion'> | null
): string | null {
  if (!suggestion || suggestion.fen !== fen || getTurnFromFen(fen) !== myColor) return null;
  try {
    const board = new Chess(fen);
    if (board.isGameOver()) return null;
    board.move({ from: suggestion.from, to: suggestion.to, promotion: suggestion.promotion });
    return board.fen();
  } catch {
    return null;
  }
}

// Share a repeatable draw for weighted choices on paired devices. Engines
// can still differ if configured differently or given different search times.
export function positionRandom(fen: string): () => number {
  let seed = 2166136261;
  for (const char of fen) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/**
 * Pure state machine governing Zero-Touch PC-to-Phone LAN Auto-Sync and Deviation Recovery.
 *
 * Guarantees:
 * 1. PC FEN is ALWAYS the single source of truth; recommendations never mutate committed state.
 * 2. Smoothly diffs 1-ply or 2-ply legal transitions via chess.js so any PC move (suggested or
 *    completely different!) animates cleanly.
 * 3. On user deviation, flags `shouldCancelEngine: true` and `userDeviated: true` so Stockfish
 *    receives `stop` immediately, stale arrows clear, and RyanEngine waits for opponent's reply.
 * 4. Free-play support: if the user plays multiple moves solo without looking at the phone,
 *    every move mirrors silently and suggestions resume automatically on the user's turn.
 * 5. Auto new-game & orientation sync when starting FEN or flipped orientation arrives.
 */
export function processRelayBoardUpdate(
  state: SyncStateInput,
  msg: RelayBoardMessage
): SyncTransition {
  const nextMyColor: Color =
    msg.orientation === 'black'
      ? 'b'
      : msg.orientation === 'white'
      ? 'w'
      : state.myColor;
  const orientationChanged = nextMyColor !== state.myColor;

  // Check if incoming message is a fresh starting position
  const incomingIsStart = isStartingPlacement(msg.fen);
  const currentIsStart = isStartingPlacement(state.currentFen);

  if (incomingIsStart && !currentIsStart) {
    return {
      kind: 'new-game',
      nextFen: STARTING_FEN,
      nextMyColor,
      orientationChanged,
      appliedMoves: [],
      userDeviated: false,
      shouldCancelEngine: true,
      shouldSuggest: nextMyColor === 'w',
      shouldResetGame: true,
    };
  }

  // Exact same board placement?
  if (placementOnlyFromFen(state.currentFen) === placementOnlyFromFen(msg.fen)) {
    const turn = getTurnFromFen(state.currentFen);
    let gameOver = false;
    try {
      gameOver = new Chess(sanitizeFenForMaia(state.currentFen)).isGameOver();
    } catch {
      gameOver = false;
    }

    if (orientationChanged) {
      return {
        kind: 'noop',
        nextFen: state.currentFen,
        nextMyColor,
        orientationChanged: true,
        appliedMoves: [],
        userDeviated: false,
        shouldCancelEngine: true,
        shouldSuggest: !gameOver && turn === nextMyColor,
        shouldResetGame: false,
      };
    }

    return {
      kind: 'noop',
      nextFen: state.currentFen,
      nextMyColor,
      orientationChanged: false,
      appliedMoves: [],
      userDeviated: false,
      shouldCancelEngine: false,
      shouldSuggest: false,
      shouldResetGame: false,
    };
  }

  // Try chess.js move diffing (1-ply or 2-ply legal sequence from committed FEN)
  const diff = diffFenMove(state.currentFen, msg.fen);
  if (diff.matched && diff.moves.length > 0) {
    const chess = new Chess(sanitizeFenForMaia(state.currentFen));
    const prevTurn = chess.turn();
    for (const mv of diff.moves) {
      chess.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    }
    const nextFen = chess.fen();
    const firstMove = diff.moves[0];
    const userDeviated = Boolean(
      prevTurn === nextMyColor &&
        state.activeSuggestionUci &&
        firstMove.uci !== state.activeSuggestionUci
    );

    const nextTurn = chess.turn();
    const gameOver = chess.isGameOver();

    return {
      kind: 'move-applied',
      nextFen,
      nextMyColor,
      orientationChanged,
      appliedMoves: diff.moves,
      userDeviated,
      shouldCancelEngine: true,
      shouldSuggest: !gameOver && nextTurn === nextMyColor,
      shouldResetGame: false,
    };
  }

  // Fallback: arbitrary FEN jump (e.g., joined mid-game, board reset, takeback on PC)
  let adoptedFen: string;
  try {
    adoptedFen = sanitizeFenForMaia(msg.fen);
  } catch {
    // If relay sent placement-only FEN without turn/castling, build a valid 6-field FEN
    const placement = placementOnlyFromFen(msg.fen);
    const turnToken = msg.fen.trim().split(/\s+/)[1];
    const inferredTurn: Color =
      turnToken === 'b' || turnToken === 'w'
        ? turnToken
        : getTurnFromFen(state.currentFen) === 'w'
        ? 'b'
        : 'w';
    try {
      adoptedFen = sanitizeFenForMaia(`${placement} ${inferredTurn} - - 0 1`);
    } catch {
      return {
        kind: 'noop',
        nextFen: state.currentFen,
        nextMyColor,
        orientationChanged,
        appliedMoves: [],
        userDeviated: false,
        shouldCancelEngine: false,
        shouldSuggest: false,
        shouldResetGame: false,
      };
    }
  }

  const adoptedChess = new Chess(adoptedFen);
  const shouldSuggest = !adoptedChess.isGameOver() && adoptedChess.turn() === nextMyColor;

  return {
    kind: 'fen-reset',
    nextFen: adoptedFen,
    nextMyColor,
    orientationChanged,
    appliedMoves: [],
    userDeviated: false,
    shouldCancelEngine: true,
    shouldSuggest,
    shouldResetGame: incomingIsStart,
  };
}
