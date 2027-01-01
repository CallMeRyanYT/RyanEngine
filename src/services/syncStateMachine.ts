import { Chess } from 'chess.js';
import {
  cleanCastlingRights,
  diffFenMoveWithTurnRecovery,
  getPlyFromFen,
  getTurnFromFen,
  isStartingPlacement,
  placementOnlyFromFen,
  sanitizeFenForMaia,
  STARTING_FEN,
  type Color,
  type EngineSuggestion,
} from '../engine';

export interface GameSnapshot {
  bridgeFen: string;
  fen: string;
  orientation?: 'white' | 'black';
  initialFen: string;
  moves: string[];
  turn: Color;
  mode: string;
  settings?: string;
  matchOutcome: string;
  evalWhiteCp: number | null;
  evalWhiteMate: number | null;
  suggestion: EngineSuggestion | null;
}

// Only install a history that can be legally replayed to the reported position.
// This also restores repetition detection when the phone missed several plies.
export function replaySnapshot(snapshot: GameSnapshot) {
  try {
    const board = new Chess(snapshot.initialFen);
    const history = [board.fen()];
    const moves = snapshot.moves.map(uci => {
      const move = board.move(uci);
      history.push(board.fen());
      return move;
    });
    if (board.fen() !== snapshot.fen || board.turn() !== snapshot.turn) return null;
    return { history, moves };
  } catch {
    return null;
  }
}

export interface RelayBoardMessage {
  snapshot?: GameSnapshot;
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
  /** Per-game ply counter maintained across Live Sync frames (immune to DOM fullmove=1) */
  syncedPlyCount?: number;
}

export interface SyncTransition {
  kind: 'noop' | 'new-game' | 'move-applied' | 'fen-reset';
  nextFen: string;
  nextMyColor: Color;
  orientationChanged: boolean;
  appliedMoves: Array<{ uci: string; san: string; from: string; to: string; promotion?: string }>;
  /** Sanitized FEN immediately prior to applying `appliedMoves` (populated on `move-applied`) */
  baseFenBeforeMove?: string;
  /** Updated per-game ply count (increments on every distinct board transition; resets only on new game) */
  nextSyncedPlyCount: number;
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

// Only legal moves extend the repetition history. Selection highlights can change
// the reported turn without moving a piece. A jump has no verified move chain.
export function reconcileSyncedHistory(history: readonly string[], nextFen: string): string[] {
  const last = history.at(-1);
  if (!last || placementOnlyFromFen(last) !== placementOnlyFromFen(nextFen)) return [nextFen];
  return [...history.slice(0, -1), nextFen];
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

function explicitTurnFromFen(fen: string): Color | null {
  const token = fen.trim().split(/\s+/)[1];
  if (token === 'w' || token === 'b') return token;
  return null;
}

/**
 * Pure state machine governing Zero-Touch PC-to-Phone LAN Auto-Sync and Deviation Recovery.
 *
 * Guarantees symmetric White & Black move mirroring:
 * 1. PC FEN is ALWAYS the single source of truth; recommendations never mutate committed state.
 * 2. Never blocks incoming updates based on `myColor` or `turn`.
 * 3. Smoothly diffs 1-ply or 2-ply legal transitions (including castling, en passant, captures,
 *    and promotions) AND self-heals turn phase if an earlier mid-game frame had unknown `?` turn.
 * 4. If the same board placement arrives with a newly resolved explicit `w`/`b` turn, corrects
 *    the committed turn immediately instead of ignoring it as a `noop`.
 * 5. Auto new-game & orientation sync whenever starting FEN or flipped orientation arrives.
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

  const incomingIsStart = isStartingPlacement(msg.fen);
  const currentIsStart = isStartingPlacement(state.currentFen);
  const currentTurn = getTurnFromFen(state.currentFen);
  const incomingExplicitTurn = explicitTurnFromFen(msg.fen);
  const currentPly = Math.max(0, state.syncedPlyCount ?? getPlyFromFen(state.currentFen));

  // Fresh starting position (or starting position with stale non-white turn) -> clean new game
  if (incomingIsStart && (!currentIsStart || currentTurn !== 'w')) {
    return {
      kind: 'new-game',
      nextFen: STARTING_FEN,
      nextMyColor,
      orientationChanged,
      appliedMoves: [],
      nextSyncedPlyCount: 0,
      userDeviated: false,
      shouldCancelEngine: true,
      shouldSuggest: nextMyColor === 'w',
      shouldResetGame: true,
    };
  }

  // Exact same board placement?
  if (placementOnlyFromFen(state.currentFen) === placementOnlyFromFen(msg.fen)) {
    // If the relay now provides an explicit turn (`w` or `b`) that corrects our inferred turn,
    // adopt it immediately instead of dropping the update as a noop!
    if (!incomingIsStart && incomingExplicitTurn && incomingExplicitTurn !== currentTurn) {
      const parts = sanitizeFenForMaia(state.currentFen).split(/\s+/);
      const castling = parts[2] === '-' ? 'KQkq' : parts[2];
      const correctedFen = sanitizeFenForMaia(
        cleanCastlingRights(
          `${parts[0]} ${incomingExplicitTurn} ${castling} - ${parts[4] ?? '0'} ${parts[5] ?? '1'}`
        )
      );
      let gameOver = false;
      try {
        gameOver = new Chess(correctedFen).isGameOver();
      } catch {
        gameOver = false;
      }
      return {
        kind: 'fen-reset',
        nextFen: correctedFen,
        nextMyColor,
        orientationChanged,
        appliedMoves: [],
        nextSyncedPlyCount: currentPly,
        userDeviated: false,
        shouldCancelEngine: true,
        shouldSuggest: !gameOver && incomingExplicitTurn === nextMyColor,
        shouldResetGame: false,
      };
    }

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
        nextSyncedPlyCount: currentPly,
        userDeviated: false,
        shouldCancelEngine: true,
        shouldSuggest: !gameOver && currentTurn === nextMyColor,
        shouldResetGame: false,
      };
    }

    return {
      kind: 'noop',
      nextFen: state.currentFen,
      nextMyColor,
      orientationChanged: false,
      appliedMoves: [],
      nextSyncedPlyCount: currentPly,
      userDeviated: false,
      shouldCancelEngine: false,
      shouldSuggest: false,
      shouldResetGame: false,
    };
  }

  // Symmetric chess.js move diffing (1-ply / 2-ply + automatic turn-phase recovery)
  const diff = diffFenMoveWithTurnRecovery(state.currentFen, msg.fen);
  if (diff.matched && diff.moves.length > 0) {
    let baseFen = sanitizeFenForMaia(state.currentFen);
    if (diff.recoveredTurn) {
      const parts = baseFen.split(/\s+/);
      const castling = parts[2] === '-' ? 'KQkq' : parts[2];
      baseFen = sanitizeFenForMaia(
        cleanCastlingRights(
          `${parts[0]} ${diff.recoveredTurn} ${castling} - ${parts[4] ?? '0'} ${parts[5] ?? '1'}`
        )
      );
    }

    const chess = new Chess(baseFen);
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
      baseFenBeforeMove: baseFen,
      nextSyncedPlyCount: currentPly + diff.moves.length,
      userDeviated,
      shouldCancelEngine: true,
      shouldSuggest: !gameOver && nextTurn === nextMyColor,
      shouldResetGame: false,
    };
  }

  // Fallback: arbitrary FEN jump (e.g., joined mid-game, takeback, or board jump on PC)
  let adoptedFen: string;
  const rawParts = msg.fen.trim().split(/\s+/);
  const placement = placementOnlyFromFen(msg.fen);
  const rawCastling = rawParts[2] && rawParts[2] !== '-' ? rawParts[2] : 'KQkq';
  const rawEp = rawParts[3] ?? '-';
  const rawHalf = rawParts[4] ?? '0';
  const rawFull = rawParts[5] ?? '1';

  const inferredTurn: Color = incomingIsStart
    ? 'w'
    : incomingExplicitTurn
    ? incomingExplicitTurn
    : currentIsStart
    ? nextMyColor
    : currentTurn === 'w'
    ? 'b'
    : 'w';

  try {
    adoptedFen = sanitizeFenForMaia(
      cleanCastlingRights(`${placement} ${inferredTurn} ${rawCastling} ${rawEp} ${rawHalf} ${rawFull}`)
    );
  } catch {
    try {
      adoptedFen = sanitizeFenForMaia(
        cleanCastlingRights(`${placement} ${inferredTurn} KQkq - 0 1`)
      );
    } catch {
      return {
        kind: 'noop',
        nextFen: state.currentFen,
        nextMyColor,
        orientationChanged,
        appliedMoves: [],
        nextSyncedPlyCount: currentPly,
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
    nextSyncedPlyCount: incomingIsStart
      ? 0
      : Math.max(currentPly + 1, getPlyFromFen(adoptedFen)),
    userDeviated: false,
    shouldCancelEngine: true,
    shouldSuggest,
    shouldResetGame: incomingIsStart,
  };
}
