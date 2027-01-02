import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type PieceSymbol, type Square } from 'chess.js';
import {
  AlertTriangle,
  Download,
  HelpCircle,
  FlipVertical2,
  Maximize2,
  PictureInPicture2,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  TrendingDown,
  Undo2,
  Zap,
  CheckCircle2,
} from 'lucide-react';
import {
  applyPresetToConfig,
  createDefaultEngineConfig,
  ELO_PRESETS,
  getPlyFromFen,
  getTurnFromFen,
  normalizeBracketId,
  placementOnlyFromFen,
  RyanEngineController,
  sanitizeFenForMaia,
  STARTING_FEN,
  type Color,
  activeOutcome, fullLossPhase, mateHorizon, nextOutcome, outcomeAfterReset, phaseLabels,
  readMatchPreferences, type MatchPhase, type MatchOutcome,
  type CompletedGameRecord,
  type EloBracketId,
  type EngineConfig,
  type EngineSuggestion,
  type PlySnapshot,
  type TelemetryEntry,
} from './engine';
import {
  createBrowserStockfishController,
  WorkerMaiaPolicyModel,
  type WorkerHealthStatus,
} from './services/workerBridge';
import { SearchWatchdog } from './services/searchWatchdog';
import { RelayClient, type RelayConnectionState } from './services/relayClient';
import { installedVersion } from './services/updates';
import {
  buildGameRecordId,
  createPlySnapshot,
  loadCompletedGames,
  saveCompletedGame,
} from './services/gameReviewStorage';
import { UpdateBanner, useUpdateStatus } from './components/UpdatesPanel';
import { invoke } from '@tauri-apps/api/core';
import {
  cancelAccessibilityMove,
  checkOverlayPermission,
  enterFloatingMode,
  executeAccessibilityMove,
  exitFloatingMode,
  flipPhoneAppOrientation,
  isAndroidApp,
  isTauriApp,
  requestOverlayPermission,
  rescanPhoneAppBoard,
  setMinimizeToTray,
  setTrayRelayStatus,
  startPhoneAppSync,
  startPhoneRelay,
  stopPhoneAppSync,
  stopPhoneRelay,
  subscribeNativeOverlayEvents,
  updateFloatingState,
  type FloatingOverlayPayload,
  type MobileAutoMoveMethod,
  type PhoneAppSyncState,
  type SyncHubMode,
} from './services/nativeBridge';
import { BoardDiffTracker } from './services/boardDiffTracker';
import { getSyncStatusView } from './services/syncStatus';
import {
  previewReply,
  positionRandom,
  processRelayBoardUpdate,
  reconcileSyncedHistory,
  replaySnapshot,
  shouldAutoApplyMyMove,
  type RelayBoardMessage,
} from './services/syncStateMachine';
import { EvalBar } from './components/EvalBar';
import { MoveHistory, PlayerRow } from './components/GameDetails';
import { ChessBoard, type BoardMoveInput, type BoardTheme, type SecondaryMoveArrow } from './components/ChessBoard';
import { SuggestionPill } from './components/SuggestionPill';
import { SettingsDrawer, type SyncDebugInfo } from './components/SettingsDrawer';
import { GameReviewDrawer } from './components/GameReviewDrawer';
import { TutorialModal } from './components/TutorialModal';
import { QrScannerModal } from './components/QrScannerModal';
import type { PieceCode } from './components/ChessPieces';

const TUTORIAL_SEEN_KEY = 'ryanengine_tutorial_seen_v1';
const RELAY_URL_STORAGE_KEY = 'ryanengine_relay_url_v1';
const HOST_KEY = 'ryanengine_active_host_v1';
const RESUME_KEY = 'ryanengine_resume_pc_v1';
function remember(key: string, value: string | null) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* Session-only when storage is unavailable. */ }
}

const BOARD_THEME_STORAGE_KEY = 'ryanengine_board_theme_v1';
const ELO_MODE_STORAGE_KEY = 'ryanengine_elo_mode_v1';
const MATCH_STORAGE_KEY = 'ryanengine_match_preferences_v1';
const SAFE_BLUNDERS_STORAGE_KEY = 'ryanengine_safe_blunders_v1';
const AUTO_RESET_CLOSE_LOSS_STORAGE_KEY = 'ryanengine_close_loss_autoreset_v1';
const SHOW_OPP_ARROW_STORAGE_KEY = 'ryanengine_show_opp_arrow_v1';
const SHOW_GHOST_PIECE_STORAGE_KEY = 'ryanengine_show_ghost_piece_v1';
const MINIMIZE_TO_TRAY_STORAGE_KEY = 'ryanengine_minimize_to_tray_v1';
const KINGS_ONLY_FEN = '4k3/8/8/8/8/8/8/4K3 w - - 0 1';

function createEntryId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const App: React.FC = () => {
  // Core board & game state
  const [fen, setFen] = useState<string>(STARTING_FEN);
  const [fenHistory, setFenHistory] = useState<string[]>([STARTING_FEN]);
  const [lastMove, setLastMove] = useState<{ from: string; to: string } | null>(null);
  const [myColor, setMyColor] = useState<Color>('w');
  const [boardOrientation, setBoardOrientation] = useState<Color>('w');

  // Engine configuration & suggestion state (persisted 2-mode toggle + Safe Blunder switch)
  const [config, setConfig] = useState<EngineConfig>(() => {
    try {
      const saved = localStorage.getItem(ELO_MODE_STORAGE_KEY);
      const base = createDefaultEngineConfig(normalizeBracketId(saved));
      const rawBlunder = localStorage.getItem(SAFE_BLUNDERS_STORAGE_KEY);
      if (rawBlunder) {
        const parsed = JSON.parse(rawBlunder) as { enabled?: boolean; budget?: number };
        base.safeBlundersEnabled = Boolean(parsed.enabled);
        base.safeBlunderBudget = parsed.budget === 2 ? 2 : 1;
      }
      return { ...base, ...readMatchPreferences(localStorage.getItem(MATCH_STORAGE_KEY)) };
    } catch {
      return createDefaultEngineConfig('1000-plus');
    }
  });
  useEffect(() => {
    const { matchOutcome, humanMateVision, mateHorizon } = config;
    try {
      localStorage.setItem(MATCH_STORAGE_KEY, JSON.stringify({matchOutcome, humanMateVision, mateHorizon}));
    } catch { /* Session-only preferences when storage is unavailable. */ }
  }, [config.matchOutcome, config.humanMateVision, config.mateHorizon]);
  const [safeBlundersMade, setSafeBlundersMade] = useState(0);
  const [armRevision, setArmRevision] = useState(0);
  const [confirmRearm, setConfirmRearm] = useState(false);
  const [armedBlunder, setArmedBlunder] = useState(false);
  const [autoResetCloseLoss, setAutoResetCloseLoss] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(AUTO_RESET_CLOSE_LOSS_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [lastVision, setLastVision] = useState<string>();
  const [smoothnessSnapshot, setSmoothnessSnapshot] = useState<{
    top1Streak: number;
    scoredPlies: number;
    top1Hits: number;
    top3Hits: number;
    cumulativeCpl: number;
    lastIntervention: string | null;
  }>({
    top1Streak: 0,
    scoredPlies: 0,
    top1Hits: 0,
    top3Hits: 0,
    cumulativeCpl: 0,
    lastIntervention: null,
  });
  const [suggestion, setSuggestion] = useState<EngineSuggestion | null>(null);
  const [opponentThreat, setOpponentThreat] = useState<SecondaryMoveArrow | null>(null);
  const [thinking, setThinking] = useState(false);
  const [evalWhiteCp, setEvalWhiteCp] = useState<number>(15);
  const [evalWhiteMate, setEvalWhiteMate] = useState<number | null>(null);
  // Clearing the log must not erase Undo's snapshots of the active batch.
  const [logStart, setLogStart] = useState(0);
  const [telemetry, setTelemetry] = useState<TelemetryEntry[]>([]);
  const [plySnapshots, setPlySnapshots] = useState<PlySnapshot[]>([]);
  const [savedGames, setSavedGames] = useState<CompletedGameRecord[]>(() => loadCompletedGames());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewInitialPly, setReviewInitialPly] = useState<number | null>(null);
  const gameStartedAtRef = useRef<number>(Date.now());
  const plySnapshotsRef = useRef<PlySnapshot[]>(plySnapshots);
  plySnapshotsRef.current = plySnapshots;

  // Input / Blitz UX preferences
  const [smartOneTap, setSmartOneTap] = useState<boolean>(true);
  const [autoQueen, setAutoQueen] = useState<boolean>(true);
  const [autoApplyMyMove, setAutoApplyMyMove] = useState<boolean>(false);
  const [showOpponentArrow, setShowOpponentArrow] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SHOW_OPP_ARROW_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [showGhostPiece, setShowGhostPiece] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SHOW_GHOST_PIECE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [minimizeToTray, setMinimizeToTrayState] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(MINIMIZE_TO_TRAY_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [lastSyncDebug, setLastSyncDebug] = useState<SyncDebugInfo | null>(null);
  const [fastAnimations, setFastAnimations] = useState(() => {
    try { return localStorage.getItem('ryanengine_fast') === 'true'; } catch { return false; }
  });
  const fast = config.lowTimeMode || fastAnimations;
  const [boardTheme, setBoardTheme] = useState<BoardTheme>(() => {
    try {
      const saved = localStorage.getItem(BOARD_THEME_STORAGE_KEY);
      return saved === 'slate-dark' || saved === 'tournament-wood' ? saved : 'chesscom-green';
    } catch {
      return 'chesscom-green';
    }
  });

  // Modals, Drawer & Board Editor state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TUTORIAL_SEEN_KEY) !== '1';
    } catch {
      return true;
    }
  });
  const [editMode, setEditMode] = useState(false);
  const [editBrush, setEditBrush] = useState<PieceCode | 'clear'>('wQ');

  // Unified Connection & Sync Hub state (Standalone / PC Sync / Phone Web / Phone App)
  const [syncMode, setSyncMode] = useState<SyncHubMode>('standalone');
  const [phoneRelayRunning, setPhoneRelayRunning] = useState(false);
  const [phoneAppState, setPhoneAppState] = useState<PhoneAppSyncState>('idle');
  const [phoneAppDetail, setPhoneAppDetail] = useState<string | undefined>(undefined);
  const [mobileAutoMoveEnabled, setMobileAutoMoveEnabled] = useState(false);
  const [mobileAutoMoveMethod, setMobileAutoMoveMethod] =
    useState<MobileAutoMoveMethod>('browser-bridge');
  const [calibrationTick, setCalibrationTick] = useState(0);

  // Floating Window Mode state (Android native overlay / Windows Always-on-Top mini-widget)
  const [floatingActive, setFloatingActive] = useState(false);
  const [overlayPrompt, setOverlayPrompt] = useState<string | null>(null);

  // Zero-Touch LAN PC Sync state
  const [relayUrl, setRelayUrl] = useState<string>(() => {
    try {
      return localStorage.getItem(RELAY_URL_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [relayStatus, setRelayStatus] = useState<RelayConnectionState>('disconnected');
  const [relayDetail, setRelayDetail] = useState<string | undefined>(undefined);
  const [host, setHost] = useState<{ url: string | null } | null>(null);
  const [bridgeBoard, setBridgeBoard] = useState<RelayBoardMessage | null>(null);
  const [fresh, setFresh] = useState(false);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [receivedBoard, setReceivedBoard] = useState(false);
  const [gameId, setGameId] = useState(0);
  const ignoredPlacement = useRef<string | null>(null);
  const [autoPreview, setAutoPreview] = useState(() => {
    try { return localStorage.getItem('ryan.preview') === '1'; } catch { return false; }
  });
  const [shownReply, setShownReply] = useState<EngineSuggestion | null>(null);
  const [deviationBanner, setDeviationBanner] = useState<string | null>(null);

  // Offline Worker health state
  const [maiaVariant, setMaiaVariant] = useState<'normal' | 'rapid'>(() => {
    try {
      return localStorage.getItem('ryan.maia') === 'rapid' ? 'rapid' : 'normal';
    } catch {
      return 'normal';
    }
  });
  const [customMaia, setCustomMaia] = useState(false);
  const [reloadId, setReloadId] = useState(0);
  const [workerHealth, setWorkerHealth] = useState<WorkerHealthStatus>({
    maiaReady: false,
    maiaModelName: 'Loading Maia-2...',
    maiaIsFallback: false,
    maiaDiagnostics: {
      status: 'loading',
      modelName: 'Loading Maia-2...',
      loadedFrom: null,
      modelBytes: null,
      wasmBytes: null,
      loadMs: null,
      errorDetail: null,
    },
    stockfishReady: false,
  });

  // Refs for fresh closure access inside async callbacks & WebSocket listeners
  const engineRef = useRef<RyanEngineController | null>(null);
  const maiaWorkerRef = useRef<WorkerMaiaPolicyModel | null>(null);
  const relayRef = useRef<RelayClient | null>(null);
  const historyRef = useRef(fenHistory);
  historyRef.current = fenHistory;
  const fenRef = useRef(fen);
  const myColorRef = useRef(myColor);
  const configRef = useRef(config);
  const suggestionRef = useRef<EngineSuggestion | null>(suggestion);
  const lastMoveRef = useRef(lastMove);
  const evaluationRef = useRef({ evalWhiteCp, evalWhiteMate });
  const relayStatusRef = useRef(relayStatus);
  const editModeRef = useRef(editMode);
  const autoApplyRef = useRef(autoApplyMyMove);
  const smartTapRef = useRef(smartOneTap);
  const syncModeRef = useRef(syncMode);
  const phoneAppStateRef = useRef<PhoneAppSyncState>(phoneAppState);
  const syncActiveRef = useRef(false);
  const boardDiffTrackerRef = useRef(new BoardDiffTracker());
  const mobileAutoMoveRef = useRef({ enabled: mobileAutoMoveEnabled, method: mobileAutoMoveMethod });
  const lastDispatchedAutoMoveKeyRef = useRef<string>('');
  const searchSeqRef = useRef(0);
  const customFileRef = useRef<File | null>(null);
  const watchdog = useMemo(() => new SearchWatchdog(
    () => {
      searchSeqRef.current++;
      engineRef.current?.cancelActiveSearch();
    },
    // The worker effect disposes both workers, keeps game state, and the
    // analysis effect below re-reads the latest FEN, color and settings.
    () => setReloadId(id => id + 1)
  ), []);
  const autoApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncedPlyCountRef = useRef(0);
  const autoResetCloseLossRef = useRef(autoResetCloseLoss);
  autoResetCloseLossRef.current = autoResetCloseLoss;
  const [latestBlunderGate, setLatestBlunderGate] = useState<string | null>(null);
  const update = useUpdateStatus();

  fenRef.current = fen;
  myColorRef.current = myColor;
  configRef.current = config;
  suggestionRef.current = suggestion;
  lastMoveRef.current = lastMove;
  evaluationRef.current = { evalWhiteCp, evalWhiteMate };
  relayStatusRef.current = relayStatus;
  editModeRef.current = editMode;
  autoApplyRef.current = autoApplyMyMove;
  smartTapRef.current = smartOneTap;
  syncModeRef.current = syncMode;
  phoneAppStateRef.current = phoneAppState;
  mobileAutoMoveRef.current = { enabled: mobileAutoMoveEnabled, method: mobileAutoMoveMethod };

  // A desktop suggestion is only reusable for the same analysis settings.
  // Changing phone preferences must still trigger a local calculation.
  const searchSettings = JSON.stringify([config, maiaVariant, armedBlunder, safeBlundersMade]);
  const remote = bridgeBoard?.snapshot;
  const remoteSuggestion = receivedBoard && relayStatus === 'connected' && !host && !customMaia &&
    remote?.settings === searchSettings && remote.suggestion?.fen === fen &&
    remote.suggestion.timing && Array.isArray(remote.suggestion.topCandidates) &&
    typeof remote.suggestion.uci === 'string' ? remote.suggestion : null;
  const syncActive =
    syncMode === 'phone-app'
      ? phoneAppState !== 'idle'
      : syncMode === 'phone-web'
      ? phoneRelayRunning || relayStatus !== 'disconnected'
      : syncMode === 'pc'
      ? relayStatus !== 'disconnected' || Boolean(host)
      : false;
  syncActiveRef.current = syncActive;
  const isLiveSynced =
    syncMode === 'phone-app'
      ? phoneAppState === 'live' && receivedBoard
      : syncMode === 'phone-web'
      ? relayStatus === 'connected' && receivedBoard
      : syncMode === 'pc'
      ? relayStatus === 'connected' && receivedBoard
      : false;
  const waitingForBoard = syncMode !== 'standalone' && !isLiveSynced;
  const syncStatusView = getSyncStatusView({
    syncMode,
    relayStatus,
    receivedBoard,
    phoneRelayRunning,
    phoneAppState,
    waitingForNewGame: ignoredPlacement.current !== null,
    hostActive: Boolean(host),
  });
  const recoveryVisible = syncMode === 'pc' && !host && !!relayUrl;
  const connectionLabel = offline || relayStatus === 'disconnected' ? 'Offline'
    : relayStatus === 'connected' && fresh ? 'Live' : 'Reconnecting';
  const autoMoveArmed = (syncMode === 'phone-web' || syncMode === 'phone-app') && mobileAutoMoveEnabled;
  const desktopFloatMode = floatingActive && !isAndroidApp();
  const currentTurn = getTurnFromFen(fen);
  const isMyTurn = currentTurn === myColor;
  const preview = useMemo(() => (
    isLiveSynced && autoPreview && !thinking && shownReply === suggestion
      ? previewReply(fen, myColor, suggestion) : null
  ), [isLiveSynced, autoPreview, thinking, shownReply, suggestion, fen, myColor]);

  useEffect(() => {
    if (!autoPreview || !isLiveSynced || !suggestion || thinking) {
      setShownReply(null);
      return;
    }
    // Leave the opponent's move visible briefly before showing our reply.
    const timer = setTimeout(() => setShownReply(suggestion), 300);
    return () => clearTimeout(timer);
  }, [autoPreview, isLiveSynced, suggestion, thinking]);

  const { gameOverLabel, winner, inCheck } = useMemo(() => {
    const board = new Chess(sanitizeFenForMaia(fen));
    const winner: Color | undefined = board.isCheckmate()
      ? board.turn() === 'w' ? 'b' : 'w' : undefined;
    // FEN alone has no repetition counter. Compare piece placement, turn,
    // castling and legal en-passant rights across committed positions.
    const signature = (position: string) => position.split(' ', 4).join(' ');
    const current = signature(fen);
    const repeated = fenHistory.filter(position => signature(position) === current).length >= 3;
    const gameOverLabel = winner ? `Checkmate · ${winner === 'w' ? 'White' : 'Black'} wins`
      : board.isStalemate() ? 'Draw · Stalemate'
      : board.isInsufficientMaterial() ? 'Draw · Insufficient material'
      : repeated ? 'Draw · Threefold repetition'
      : board.isDraw() ? 'Draw' : null;
    return { gameOverLabel, winner, inCheck: board.inCheck() };
  }, [fen, fenHistory]);

  // Clear pending Standalone auto-apply timeout helper
  const clearAutoApplyTimer = useCallback(() => {
    if (autoApplyTimerRef.current !== null) {
      clearTimeout(autoApplyTimerRef.current);
      autoApplyTimerRef.current = null;
    }
  }, []);

  // Only the committed board consumes a slot. Searches, previews and ignored moves do not.
  const recordPlayedMove = useCallback((played: EngineSuggestion | null, myMove: boolean) => {
    const controller = engineRef.current;
    if (!controller) return;
    const { safeBlundersMade, armedBlunder } = controller.getGameImperfectionState();
    if (played) {
      controller.commitPlayedSuggestion(played, configRef.current.safeBlunderBudget);
      const after = controller.getGameImperfectionState();
      setSafeBlundersMade(after.safeBlundersMade);
      setArmedBlunder(after.armedBlunder);
      setSmoothnessSnapshot({
        top1Streak: after.consecutiveTop1Streak,
        scoredPlies: after.scoredPlies ?? 0,
        top1Hits: after.top1Hits ?? 0,
        top3Hits: after.top3Hits ?? 0,
        cumulativeCpl: after.cumulativeCpl ?? 0,
        lastIntervention: played.smoothnessIntervention ?? null,
      });
    } else if (myMove) {
      controller.recordExternalMove();
      const after = controller.getGameImperfectionState();
      setSmoothnessSnapshot((prev) => ({
        ...prev,
        top1Streak: after.consecutiveTop1Streak,
      }));
    }
    return { safeBlundersMade, armedBlunder };
  }, []);

  // Commit a move locally (used by user taps/drags, suggestion pill click, or Standalone Auto-Apply)
  const commitLocalMove = useCallback(
    (
      moveInput: BoardMoveInput,
      source: TelemetryEntry['source'],
      matchedSuggestion?: EngineSuggestion | null
    ) => {
      if (relayStatusRef.current !== 'disconnected') return false;
      let chess: Chess;
      try {
        chess = new Chess(sanitizeFenForMaia(fenRef.current));
      } catch {
        return false;
      }

      const fenBefore = chess.fen();
      const plyBefore = getPlyFromFen(fenBefore);
      const side = chess.turn();
      const moveNumber = Math.floor(plyBefore / 2) + 1;

      let applied;
      try {
        applied = chess.move(moveInput);
      } catch {
        // A duplicate or delayed native event can target a previous position.
        return false;
      }
      clearAutoApplyTimer();
      searchSeqRef.current++;
      fenRef.current = chess.fen();
      lastMoveRef.current = { from: applied.from, to: applied.to };

      const uci = applied.from + applied.to + (applied.promotion ?? '');
      const fenAfter = fenRef.current;
      const candidate = matchedSuggestion ?? suggestionRef.current;
      const activeSug = candidate?.fen === fenBefore && candidate.uci === uci ? candidate : null;
      const blunderStateBefore = recordPlayedMove(activeSug, side === myColorRef.current);

      suggestionRef.current = null;
      engineRef.current?.cancelActiveSearch();
      setSuggestion(null);
      setThinking(false);
      if (activeSug) {
        setEvalWhiteCp(activeSug.postMoveWhiteCp);
        setEvalWhiteMate(activeSug.postMoveWhiteMate);
      } else {
        setEvalWhiteMate(null);
      }
      setFen(fenAfter);
      setFenHistory((prev) => [...prev, fenAfter]);
      setLastMove({ from: applied.from, to: applied.to });

      const entry: TelemetryEntry = {
        blunderStateBefore,
        id: createEntryId(),
        moveNumber,
        ply: plyBefore + 1,
        side,
        fenBefore,
        fenAfter,
        uci,
        san: applied.san,
        source: activeSug ? 'engine' : source,
        maiaProb: activeSug ? activeSug.maiaProb : null,
        evalWhiteCp: activeSug ? activeSug.evalWhiteCp : evaluationRef.current.evalWhiteCp,
        evalWhiteMate: activeSug ? activeSug.evalWhiteMate : evaluationRef.current.evalWhiteMate,
        postMoveWhiteCp: activeSug ? activeSug.postMoveWhiteCp : null,
        postMoveWhiteMate: activeSug ? activeSug.postMoveWhiteMate : null,
        cpl: activeSug ? activeSug.cpl : null,
        isSafeBlunder: activeSug ? activeSug.isSafeBlunder : false,
        blunderGateStatus: activeSug ? activeSug.blunderGateStatus : undefined,
        mateVision: activeSug?.mateVision,
        smoothnessIntervention: activeSug?.smoothnessIntervention ?? null,
        isObviousRecapture: activeSug?.isObviousRecapture ?? false,
        closeLossPhase: activeSug ? activeSug.closeLossPhase : 'off',
        isCriticalPosition: activeSug ? activeSug.isCriticalPosition : false,
        matchedSfTop1: activeSug ? activeSug.matchedSfTop1 : undefined,
        matchedSfTop3: activeSug ? activeSug.matchedSfTop3 : undefined,
        topCandidates: activeSug ? activeSug.topCandidates : [],
        simulatedThinkMs: activeSug ? activeSug.timing.targetMs : null,
        reason: activeSug ? activeSug.reason : null,
        timestamp: Date.now(),
      };
      setTelemetry((prev) => [...prev, entry]);
      const snapshot = createPlySnapshot({
        ply: plyBefore + 1,
        moveNumber,
        side,
        san: applied.san,
        uci,
        fenBefore,
        fenAfter,
        evalBeforeCp: activeSug ? activeSug.evalWhiteCp : evaluationRef.current.evalWhiteCp,
        evalAfterCp: activeSug ? activeSug.postMoveWhiteCp : null,
        mateBefore: activeSug ? activeSug.evalWhiteMate : evaluationRef.current.evalWhiteMate,
        mateAfter: activeSug ? activeSug.postMoveWhiteMate : null,
        pvUci: activeSug?.pvUci ?? (activeSug?.expectedReply ? [activeSug.expectedReply.uci] : []),
        opponentThreatPv: [],
        maiaProb: activeSug ? activeSug.maiaProb : null,
        isCritical: Boolean(activeSug?.isCriticalPosition),
      });
      setPlySnapshots((prev) => [...prev, snapshot]);
      return true;
    },
    [clearAutoApplyTimer, recordPlayedMove]
  );

  // Trigger 4-Stage RyanEngine move suggestion for the current committed board FEN
  const runEngineSuggestion = useCallback(
    async (targetFen: string, targetConfig: EngineConfig, targetColor: Color) => {
      const controller = engineRef.current;
      if (!controller || editModeRef.current) return;

      const turn = getTurnFromFen(targetFen);
      if (turn !== targetColor) {
        setSuggestion(null);
        setThinking(false);
        return;
      }

      try {
        const c = new Chess(sanitizeFenForMaia(targetFen));
        if (c.isGameOver()) {
          setSuggestion(null);
          setThinking(false);
          return;
        }
      } catch {
        return;
      }

      const seq = ++searchSeqRef.current;
      clearAutoApplyTimer();
      setSuggestion(null);
      setThinking(true);

      try {
        const isLiveSyncActive = syncActiveRef.current;
        const result = await watchdog.run(() => controller.suggestMove(targetFen, targetConfig, {
          lastMoveToSquare: lastMoveRef.current?.to ?? null,
          plyOverride: isLiveSyncActive ? syncedPlyCountRef.current : undefined,
          deferStateCommit: true,
          positionHistory: historyRef.current,
          rng: isLiveSyncActive ? positionRandom(targetFen) : undefined,
        }));

        // Drop stale result if board changed or another search superseded it
        if (seq !== searchSeqRef.current || fenRef.current !== targetFen) {
          return;
        }

        setThinking(false);
        if (!result) {
          setSuggestion(null);
          return;
        }

        suggestionRef.current = result;
        setSuggestion(result);
        setEvalWhiteCp(result.evalWhiteCp);
        setEvalWhiteMate(result.evalWhiteMate);
        setLatestBlunderGate(result.blunderGateStatus ?? null);
        setLastVision(result.mateVision);
        const gs = controller.getGameImperfectionState();
        setSafeBlundersMade(gs.safeBlundersMade);
        setArmedBlunder(gs.armedBlunder);
        setSmoothnessSnapshot({
          top1Streak: gs.consecutiveTop1Streak,
          scoredPlies: gs.scoredPlies ?? 0,
          top1Hits: gs.top1Hits ?? 0,
          top3Hits: gs.top3Hits ?? 0,
          cumulativeCpl: gs.cumulativeCpl ?? 0,
          lastIntervention: result.smoothnessIntervention ?? null,
        });

        // Standalone Opponent-Only Tap Mode fallback (NEVER runs during Live Sync!)
        if (
          shouldAutoApplyMyMove(
            syncActiveRef.current,
            autoApplyRef.current
          )
        ) {
          clearAutoApplyTimer();
          autoApplyTimerRef.current = setTimeout(() => {
            if (
              seq === searchSeqRef.current &&
              fenRef.current === result.fen &&
              !editModeRef.current &&
              shouldAutoApplyMyMove(
                syncActiveRef.current,
                autoApplyRef.current
              )
            ) {
              commitLocalMove(
                {
                  from: result.from as Square,
                  to: result.to as Square,
                  promotion: result.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
                },
                'engine',
                result
              );
            }
          }, 340);
        }
      } catch {
        if (seq === searchSeqRef.current) {
          setThinking(false);
        }
      }
    },
    [clearAutoApplyTimer, commitLocalMove, watchdog]
  );

  // 1. Pre-warm both local Web Workers (Maia-2 ONNX + Stockfish lite-single) at startup
  useEffect(() => {
    let active = true;
    const maiaWorker = new WorkerMaiaPolicyModel({
      variant: maiaVariant,
      onStatusChange: () => {
        if (!active) return;
        setWorkerHealth((prev) => ({
          ...prev,
          maiaReady: maiaWorker.isReady(),
          maiaModelName: maiaWorker.name,
          maiaIsFallback: maiaWorker.isFallback,
          maiaWarning: maiaWorker.warning,
          maiaDiagnostics: maiaWorker.diagnostics,
        }));
      },
    });
    maiaWorkerRef.current = maiaWorker;

    const stockfishController = createBrowserStockfishController();
    // Swapping Normal/Rapid workers must not start a new game or lose an armed batch.
    const controller = engineRef.current ?? new RyanEngineController({
      policyModel: maiaWorker,
      uciEngine: stockfishController,
    });
    controller.setPolicyModel(maiaWorker);
    controller.setUciEngine(stockfishController);
    engineRef.current = controller;

    // Warm both workers in parallel right on launch
    const customFile = customFileRef.current;
    void (customFile ? maiaWorker.loadLocalModelFile(customFile) : maiaWorker.warmup())
      .then(() => {
        if (!active) return;
        setWorkerHealth((prev) => ({
          ...prev,
          maiaReady: true,
          maiaModelName: maiaWorker.name,
          maiaIsFallback: maiaWorker.isFallback,
          maiaWarning: maiaWorker.warning,
          maiaDiagnostics: maiaWorker.diagnostics,
        }));
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!active) return;
        setWorkerHealth((prev) => ({
          ...prev,
          maiaReady: true,
          maiaIsFallback: true,
          maiaModelName: 'Maia Missing · SF-Human',
          maiaWarning: `Maia-2 ONNX missing — running Stockfish-only fallback (${msg})`,
          maiaDiagnostics: {
            ...prev.maiaDiagnostics,
            status: 'fallback',
            modelName: 'Maia Missing · SF-Human',
            errorDetail: msg,
          },
        }));
      });

    void stockfishController
      .warmup()
      .then(() => {
        if (!active) return;
        setWorkerHealth((prev) => ({
          ...prev,
          stockfishReady: true,
          stockfishError: undefined,
        }));
      })
      .catch((err) => {
        if (!active) return;
        setWorkerHealth((prev) => ({
          ...prev,
          stockfishReady: false,
          stockfishError: err instanceof Error ? err.message : String(err),
        }));
      });

    return () => {
      active = false;
      clearAutoApplyTimer();
      controller.cancelActiveSearch();
      watchdog.cancel();
      maiaWorker.dispose();
      stockfishController.dispose();
      maiaWorkerRef.current = null;
      searchSeqRef.current++;
    };
  }, [clearAutoApplyTimer, maiaVariant, reloadId, watchdog]);

  // 2. Wire Live Sync Board Pipeline (PC Sync, Phone Web Sync, and Phone App Sync)
  const handleRelayBoardMessage = useCallback(
    (msg: RelayBoardMessage) => {
      const fromPhoneApp =
        msg.source === 'phone-app' &&
        syncModeRef.current === 'phone-app' &&
        phoneAppStateRef.current !== 'idle';
      if (!fromPhoneApp && relayStatusRef.current !== 'connected') return;
      // Skip partial DOM frames during captures and promotion.
      try { sanitizeFenForMaia(msg.fen.replace(' ? ', ' w ')); } catch { return; }
      // A reconnect may replay the finished game before the next board arrives.
      if (ignoredPlacement.current === placementOnlyFromFen(msg.fen)) return;
      ignoredPlacement.current = null;
      if (fromPhoneApp) {
        phoneAppStateRef.current = 'live';
        setPhoneAppState('live');
      }
      setReceivedBoard(true);
      setBridgeBoard(msg);
      const transition = processRelayBoardUpdate(
        {
          currentFen: fenRef.current,
          myColor: myColorRef.current,
          activeSuggestionUci: suggestionRef.current?.uci ?? null,
          syncedPlyCount: syncedPlyCountRef.current,
        },
        msg
      );
      syncedPlyCountRef.current = transition.nextSyncedPlyCount;
      setLastSyncDebug({
        rawFen: msg.fen,
        committedFen: transition.nextFen,
        turn: getTurnFromFen(transition.nextFen),
        orientation: msg.orientation ?? (transition.nextMyColor === 'b' ? 'black' : 'white'),
        source: msg.source ?? 'relay',
        kind: transition.kind,
        timestamp: Date.now(),
      });

      const snapshot = msg.snapshot;
      if (snapshot) {
        if (typeof snapshot.evalWhiteCp === 'number') {
          setEvalWhiteCp(snapshot.evalWhiteCp);
          setEvalWhiteMate(snapshot.evalWhiteMate ?? null);
        }
        // Restore moves missed during sleep, without counting a replay as a
        // fresh move, consuming an armed blunder, or resetting the game.
        if (snapshot.moves.length && (transition.kind === 'fen-reset' ||
            (transition.kind === 'noop' && (historyRef.current.length !== snapshot.moves.length + 1 ||
              fenRef.current !== snapshot.fen)))) {
          const replay = replaySnapshot(snapshot);
          if (replay) {
            searchSeqRef.current++;
            engineRef.current?.cancelActiveSearch();
            clearAutoApplyTimer();
            fenRef.current = snapshot.fen;
            setFen(snapshot.fen);
            historyRef.current = replay.history;
            setFenHistory(replay.history);
            const last = replay.moves.at(-1)!;
            lastMoveRef.current = { from: last.from, to: last.to };
            setLastMove(lastMoveRef.current);
            syncedPlyCountRef.current = Math.max(snapshot.moves.length, getPlyFromFen(snapshot.fen));
            setTelemetry(previous => replay.moves.map((move, i) => {
              const ply = getPlyFromFen(move.before) + 1;
              const prior = previous[i];
              if (prior?.fenBefore === move.before && prior.uci === move.lan) return prior;
              return {
                id: createEntryId(), ply, moveNumber: Math.ceil(ply / 2), side: move.color,
                fenBefore: move.before, fenAfter: move.after, uci: move.lan, san: move.san,
                source: 'pc-sync', maiaProb: null, evalWhiteCp: null, evalWhiteMate: null,
                cpl: null, topCandidates: [], simulatedThinkMs: null, reason: null, timestamp: Date.now(),
              };
            }));
            setPlySnapshots(previous => replay.moves.map((move, i) => {
              const prior = previous[i];
              if (prior?.fenBefore === move.before && prior.uci === move.lan) return prior;
              const ply = getPlyFromFen(move.before) + 1;
              return createPlySnapshot({
                ply, moveNumber: Math.ceil(ply / 2), side: move.color, san: move.san,
                uci: move.lan, fenBefore: move.before, fenAfter: move.after,
                evalBeforeCp: null, evalAfterCp: null, pvUci: [], opponentThreatPv: [],
              });
            }));
            setLogStart(0);
            if (transition.orientationChanged) {
              myColorRef.current = transition.nextMyColor;
              setMyColor(transition.nextMyColor);
              setBoardOrientation(transition.nextMyColor);
            }
            setArmRevision(n => n + 1);
            return;
          }
        }
      }

      if (transition.kind === 'noop' && !transition.orientationChanged) {
        return;
      }

      clearAutoApplyTimer();

      const previousFen = fenRef.current;
      const prevSug = suggestionRef.current;
      // A second frame can arrive before React renders the previous one.
      fenRef.current = transition.nextFen;
      myColorRef.current = transition.nextMyColor;
      if (transition.shouldCancelEngine) {
        suggestionRef.current = null;
        searchSeqRef.current += 1;
        watchdog.cancel();
        engineRef.current?.cancelActiveSearch();
        // Cancel any pending Phone Sync auto-move immediately on board change/deviation
        relayRef.current?.sendCancelMove();
        void cancelAccessibilityMove();
        setSuggestion(null);
        setThinking(false);
      }

      if (transition.orientationChanged) {
        setMyColor(transition.nextMyColor);
        setBoardOrientation(transition.nextMyColor);
      }

      if (transition.shouldResetGame) {
        if (plySnapshotsRef.current.length >= 4) {
          const archived = saveCompletedGame({
            id: buildGameRecordId(gameStartedAtRef.current, myColorRef.current),
            myColor: myColorRef.current,
            resultLabel: 'Completed Game',
            startedAt: gameStartedAtRef.current,
            completedAt: Date.now(),
            plies: plySnapshotsRef.current,
          });
          setSavedGames(archived);
        }
        gameStartedAtRef.current = Date.now();
        lastMoveRef.current = null;
        syncedPlyCountRef.current = 0;
        engineRef.current?.resetGame();
        setConfirmRearm(false);
        setSafeBlundersMade(0);
        setArmedBlunder(false);
        setLatestBlunderGate(null);
        setLastVision(undefined);
        setConfig(prev => ({ ...prev,
          matchOutcome: outcomeAfterReset(prev.matchOutcome, autoResetCloseLossRef.current, transition.shouldResetGame),
        }));
        setFen(transition.nextFen);
        setFenHistory([transition.nextFen]);
        setLastMove(null);
        setTelemetry([]);
        setPlySnapshots([]);
        setLogStart(0);
        setEvalWhiteCp(15);
        setEvalWhiteMate(null);
        setDeviationBanner(null);
        return;
      }

      if (transition.kind === 'move-applied' && transition.appliedMoves.length > 0) {
        // Record each smoothly diffed move from PC into telemetry (uses recovered baseFen if turn self-healed)
        const stepChess = new Chess(sanitizeFenForMaia(transition.baseFenBeforeMove ?? previousFen));
        const newEntries: TelemetryEntry[] = [];
        const newSnapshots: PlySnapshot[] = [];
        const newFens: string[] = [];
        const basePlyBeforeMoves = Math.max(
          0,
          transition.nextSyncedPlyCount - transition.appliedMoves.length
        );

        for (let idx = 0; idx < transition.appliedMoves.length; idx += 1) {
          const mv = transition.appliedMoves[idx];
          const fenBefore = stepChess.fen();
          const plyBefore = Math.max(getPlyFromFen(fenBefore), basePlyBeforeMoves + idx);
          const side = stepChess.turn();
          stepChess.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
          const fenAfter = stepChess.fen();
          newFens.push(fenAfter);

          const followedSug =
            prevSug &&
            placementOnlyFromFen(prevSug.fen) === placementOnlyFromFen(fenBefore) &&
            prevSug.uci === mv.uci
              ? prevSug
              : null;

          newEntries.push({
            blunderStateBefore: recordPlayedMove(followedSug, side === transition.nextMyColor),
            id: createEntryId(),
            moveNumber: Math.floor(plyBefore / 2) + 1,
            ply: plyBefore + 1,
            side,
            fenBefore,
            fenAfter,
            uci: mv.uci,
            san: mv.san,
            source: followedSug ? 'engine' : 'pc-sync',
            maiaProb: followedSug ? followedSug.maiaProb : null,
            evalWhiteCp: followedSug ? followedSug.evalWhiteCp : null,
            evalWhiteMate: followedSug ? followedSug.evalWhiteMate : null,
            postMoveWhiteCp: followedSug ? followedSug.postMoveWhiteCp : null,
            postMoveWhiteMate: followedSug ? followedSug.postMoveWhiteMate : null,
            cpl: followedSug ? followedSug.cpl : null,
            isSafeBlunder: followedSug ? followedSug.isSafeBlunder : false,
            blunderGateStatus: followedSug ? followedSug.blunderGateStatus : undefined,
            mateVision: followedSug?.mateVision,
            smoothnessIntervention: followedSug?.smoothnessIntervention ?? null,
            isObviousRecapture: followedSug?.isObviousRecapture ?? false,
            closeLossPhase: followedSug ? followedSug.closeLossPhase : 'off',
            isCriticalPosition: followedSug ? followedSug.isCriticalPosition : false,
            matchedSfTop1: followedSug ? followedSug.matchedSfTop1 : undefined,
            matchedSfTop3: followedSug ? followedSug.matchedSfTop3 : undefined,
            topCandidates: followedSug ? followedSug.topCandidates : [],
            simulatedThinkMs: followedSug ? followedSug.timing.targetMs : null,
            reason: followedSug ? followedSug.reason : null,
            timestamp: Date.now(),
          });

          newSnapshots.push(
            createPlySnapshot({
              ply: plyBefore + 1,
              moveNumber: Math.floor(plyBefore / 2) + 1,
              side,
              san: mv.san,
              uci: mv.uci,
              fenBefore,
              fenAfter,
              evalBeforeCp: followedSug ? followedSug.evalWhiteCp : null,
              evalAfterCp: followedSug ? followedSug.postMoveWhiteCp : null,
              mateBefore: followedSug ? followedSug.evalWhiteMate : null,
              mateAfter: followedSug ? followedSug.postMoveWhiteMate : null,
              pvUci:
                followedSug?.pvUci ??
                (followedSug?.expectedReply ? [followedSug.expectedReply.uci] : []),
              opponentThreatPv: [],
              maiaProb: followedSug ? followedSug.maiaProb : null,
              isCritical: Boolean(followedSug?.isCriticalPosition),
            })
          );
        }

        const finalMove = transition.appliedMoves[transition.appliedMoves.length - 1];
        setFen(transition.nextFen);
        setFenHistory((prev) => [...prev, ...newFens]);
        lastMoveRef.current = { from: finalMove.from, to: finalMove.to };
        setLastMove(lastMoveRef.current);
        setTelemetry((prev) => [...prev, ...newEntries]);
        setPlySnapshots((prev) => [...prev, ...newSnapshots]);

        if (transition.userDeviated) {
          setDeviationBanner(
            `Synced your move · ${transition.appliedMoves[0].san}`
          );
          setTimeout(() => setDeviationBanner(null), 2600);
        } else {
          setDeviationBanner(null);
        }
        return;
      }

      if (transition.kind === 'fen-reset') {
        // Non-new-game FEN recovery / turn correction: NEVER wipe Safe Blunder counters,
        // armed state, syncedPlyCount, or telemetry! Only adopt the synced board position.
        setFen(transition.nextFen);
        setFenHistory(prev => reconcileSyncedHistory(prev, transition.nextFen));
        if (placementOnlyFromFen(previousFen) !== placementOnlyFromFen(transition.nextFen)) {
          lastMoveRef.current = null;
          setLastMove(null);
        }
        setDeviationBanner(null);
      }
    },
    [clearAutoApplyTimer, recordPlayedMove, watchdog]
  );

  useEffect(() => {
    let freshTimer: ReturnType<typeof setTimeout>;
    const connectivity = () => setOffline(!navigator.onLine);
    window.addEventListener('online', connectivity);
    window.addEventListener('offline', connectivity);
    const client = new RelayClient({
      onActivity: () => {
        setFresh(true);
        clearTimeout(freshTimer);
        freshTimer = setTimeout(() => setFresh(false), 2000);
      },
      onAddressChange: url => {
        setRelayUrl(url);
        remember(RELAY_URL_STORAGE_KEY, url);
      },
      onRecover: () => watchdog.recover(),
      onStatusChange: (status, detail) => {
        relayStatusRef.current = status;
        if (status !== 'disconnected') {
          clearAutoApplyTimer();
          setEditMode(false);
        }
        if (status !== 'connected') {
          setReceivedBoard(false);
          setBridgeBoard(null);
          setFresh(false);
        }
        if (status === 'disconnected') ignoredPlacement.current = null;
        setRelayStatus(status);
        setRelayDetail(status === 'connected' ? undefined : detail);
      },
      onBoardUpdate: handleRelayBoardMessage,
    });
    relayRef.current = client;
    // Resume only an explicitly paired session. Stop/Disconnect revokes resume.
    try {
      const savedHost = localStorage.getItem(HOST_KEY);
      const savedPhone = localStorage.getItem(RELAY_URL_STORAGE_KEY);
      if (savedHost && isTauriApp() && !isAndroidApp()) {
        const url = new URL(savedHost);
        void invoke<string>('start_host', { address: url.hostname, resumeToken: url.pathname.slice(1) })
          .then(restored => {
            if (relayRef.current !== client) return;
            setHost({ url: restored });
            remember(HOST_KEY, restored);
            setSyncMode('pc');
            client.connect('ws://127.0.0.1:8765');
          }).catch(() => setRelayDetail('Could not restore PC sync'));
      } else if (savedPhone && isAndroidApp() && localStorage.getItem(RESUME_KEY)) {
        setSyncMode('pc');
        client.connect(savedPhone);
      }
    } catch { /* Storage unavailable */ }
    return () => {
      window.removeEventListener('online', connectivity);
      window.removeEventListener('offline', connectivity);
      clearTimeout(freshTimer);
      client.dispose();
      relayRef.current = null;
    };
  }, [handleRelayBoardMessage, clearAutoApplyTimer, watchdog]);

  useEffect(() => {
    if (!host || !isLiveSynced || !bridgeBoard || !lastSyncDebug ||
      lastSyncDebug.committedFen !== fen || bridgeBoard.fen !== lastSyncDebug.rawFen) return;
    const current = suggestion?.fen === fen ? suggestion : null;
    relayRef.current?.publish({
      bridgeFen: bridgeBoard.fen, orientation: bridgeBoard.orientation,
      fen, initialFen: fenHistory[0], turn: getTurnFromFen(fen),
      moves: fenHistory.length > 1 ? telemetry.slice(1 - fenHistory.length).map(m => m.uci) : [],
      mode: config.mode, matchOutcome: config.matchOutcome,
      settings: customMaia ? undefined : searchSettings,
      evalWhiteCp: current || opponentThreat ? evalWhiteCp : null,
      evalWhiteMate: current || opponentThreat ? evalWhiteMate : null,
      suggestion: current,
    });
  }, [host, isLiveSynced, bridgeBoard, lastSyncDebug, fen, fenHistory, telemetry,
    config.mode, config.matchOutcome, customMaia, searchSettings, evalWhiteCp, evalWhiteMate, opponentThreat, suggestion]);

  // Auto-save completed game record whenever a game reaches checkmate or draw
  useEffect(() => {
    if (!gameOverLabel || plySnapshots.length === 0) return;
    const updated = saveCompletedGame({
      id: buildGameRecordId(gameStartedAtRef.current, myColor),
      myColor,
      resultLabel: gameOverLabel,
      startedAt: gameStartedAtRef.current,
      completedAt: Date.now(),
      plies: plySnapshots,
    });
    setSavedGames(updated);
  }, [gameOverLabel, myColor, plySnapshots]);

  // 3. Recompute suggestion (on my turn) OR opponent threat arrow (on opponent's turn)
  useEffect(() => {
    clearAutoApplyTimer();
    watchdog.cancel();
    if (editMode || reviewOpen || waitingForBoard || gameOverLabel) {
      searchSeqRef.current++;
      if (!reviewOpen) {
        engineRef.current?.cancelActiveSearch();
      }
      setSuggestion(null);
      setOpponentThreat(null);
      setThinking(false);
      return;
    }

    if (getTurnFromFen(fen) !== myColor) {
      setSuggestion(null);
      setThinking(false);
      if (!showOpponentArrow) {
        searchSeqRef.current++;
        engineRef.current?.cancelActiveSearch();
        setOpponentThreat(null);
        return;
      }
      const controller = engineRef.current;
      if (!controller) return;
      const seq = ++searchSeqRef.current;
      setOpponentThreat(null);
      // Brief 120ms settle window avoids clogging single-threaded Maia/Stockfish workers
      // with throwaway opponent-turn searches when blitz moves / premoves arrive rapidly.
      const threatTimer = setTimeout(() => {
        if (seq !== searchSeqRef.current || fenRef.current !== fen) return;
        void watchdog.run(() => controller.predictOpponentBestMove(fen, config))
          .then((threat) => {
            if (seq !== searchSeqRef.current || fenRef.current !== fen) return;
            if (threat) {
              setOpponentThreat({ from: threat.from, to: threat.to, san: threat.san });
              setEvalWhiteCp(threat.evalWhiteCp);
              setEvalWhiteMate(threat.evalWhiteMate);
            } else {
              setOpponentThreat(null);
            }
          })
          .catch(() => {
            if (seq === searchSeqRef.current) setOpponentThreat(null);
          });
      }, 120);
      return () => clearTimeout(threatTimer);
    }

    setOpponentThreat(null);
    if (remoteSuggestion) {
      setSuggestion(remoteSuggestion);
      setThinking(false);
      return;
    }
    // Run Stage 1 book immediately (0ms), or full Maia-2 + Stockfish once warm
    void runEngineSuggestion(fen, config, myColor);
  }, [
    fen,
    config,
    myColor,
    editMode,
    reviewOpen,
    waitingForBoard,
    gameOverLabel,
    showOpponentArrow,
    armRevision,
    remoteSuggestion,
    reloadId,
    watchdog,
    clearAutoApplyTimer,
    syncActive,
    gameId,
    workerHealth.maiaReady,
    workerHealth.stockfishReady,
    runEngineSuggestion,
  ]);

  // Sync Windows System Tray minimize behavior & live relay status label
  useEffect(() => {
    void setMinimizeToTray(minimizeToTray);
  }, [minimizeToTray]);

  useEffect(() => {
    void setTrayRelayStatus(syncStatusView.trayStatus);
  }, [syncStatusView.trayStatus]);

  // 4. Phone Sync Optional Mobile Auto-Move Dispatch (Phone Mode ONLY — OFF by default)
  useEffect(() => {
    if (
      (syncMode !== 'phone-web' && syncMode !== 'phone-app') ||
      !mobileAutoMoveEnabled ||
      !isLiveSynced ||
      !suggestion ||
      thinking ||
      editMode ||
      !isMyTurn
    ) {
      return;
    }

    const moveKey = `${suggestion.fen}|${suggestion.uci}`;
    if (lastDispatchedAutoMoveKeyRef.current === moveKey) return;
    lastDispatchedAutoMoveKeyRef.current = moveKey;

    const delayMs = suggestion.timing.targetMs;
    if (mobileAutoMoveMethod === 'browser-bridge') {
      relayRef.current?.sendAutoMove(suggestion.uci, delayMs, suggestion.fen);
    } else if (mobileAutoMoveMethod === 'accessibility-tapper') {
      void executeAccessibilityMove(suggestion.from, suggestion.to, boardOrientation, delayMs).catch(() => {
        setMobileAutoMoveEnabled(false);
        setOverlayPrompt('Android input is unavailable. Automatic moves paused.');
      });
    }
  }, [
    syncMode,
    mobileAutoMoveEnabled,
    mobileAutoMoveMethod,
    isLiveSynced,
    suggestion,
    thinking,
    editMode,
    isMyTurn,
    boardOrientation,
  ]);

  const blunderLimit = config.safeBlunderBudget;
  const batchDone = safeBlundersMade >= blunderLimit;
  const blunderCount = `${safeBlundersMade}/${blunderLimit}`;
  const outcome = activeOutcome(config);
  const lossActive = outcome !== 'normal';
  const fullLoss = outcome === 'full-loss';
  const effectivePly = Math.max(getPlyFromFen(fen), syncedPlyCountRef.current);
  const ourCp = (evalWhiteCp ?? 0) * (myColor === 'w' ? 1 : -1);
  const displayPhase: MatchPhase = !lossActive ? 'off' : fullLoss
    ? fullLossPhase(effectivePly, ourCp)
    : suggestion?.closeLossPhase && ['opening', 'drifting', 'fighting-down'].includes(suggestion.closeLossPhase)
      ? suggestion.closeLossPhase : effectivePly <= 20 ? 'opening'
      : ourCp <= -120 || ourCp >= 60 ? 'fighting-down' : 'drifting';
  const phaseLabel = phaseLabels[displayPhase];
  const resignCue = fullLoss && effectivePly >= 40 && ourCp < -600 && !gameOverLabel;
  const outcomeLabel = fullLoss ? 'Full Loss' : lossActive ? 'Close Loss' : 'Normal';
  const horizon = mateHorizon(config, effectivePly);
  const visionLabel = fullLoss || config.mode !== 'human-weighted' ? 'Inactive'
    : !config.humanMateVision ? 'Off · Full engine defense'
    : lastVision?.startsWith(`Vision: ${horizon}m`) ? lastVision : `Vision: ${horizon}m`;
  const smoothnessLabel =
    config.mode !== 'human-weighted'
      ? 'Inactive'
      : `Top-1 ${
          smoothnessSnapshot.scoredPlies > 0
            ? `${Math.round((smoothnessSnapshot.top1Hits / smoothnessSnapshot.scoredPlies) * 100)}%`
            : '—'
        } · Top-3 ${
          smoothnessSnapshot.scoredPlies > 0
            ? `${Math.round((smoothnessSnapshot.top3Hits / smoothnessSnapshot.scoredPlies) * 100)}%`
            : '—'
        } · Rolling ACPL ${
          smoothnessSnapshot.scoredPlies > 0
            ? (smoothnessSnapshot.cumulativeCpl / smoothnessSnapshot.scoredPlies).toFixed(0)
            : '—'
        } · Streak ${smoothnessSnapshot.top1Streak} · ${smoothnessSnapshot.lastIntervention ?? 'None'}`;
  const pauseReason = fullLoss ? 'Full Loss' : lossActive ? 'Close Loss' : config.lowTimeMode ? 'Low Time' : '';
  const blunderLabel = confirmRearm ? 'Again?' : batchDone ? 'Done'
    : armedBlunder && pauseReason ? 'Paused' : suggestion?.isSafeBlunder ? 'Ready'
    : armedBlunder ? 'Armed' : 'Blunders';
  const blunderHint = confirmRearm ? `Tap again to arm ${blunderLimit} more`
    : batchDone ? 'Batch complete · Tap twice to rearm'
    : armedBlunder && pauseReason ? `Armed · Turn off ${pauseReason} to resume`
    : suggestion?.isSafeBlunder ? `Play ${suggestion.san} to count ${safeBlundersMade + 1}/${blunderLimit}`
    : !armedBlunder ? 'Tap to arm the remaining safe blunders'
    : !isMyTurn ? 'Armed · Waiting for your turn'
    : thinking ? 'Armed · Checking safe moves'
    : 'Armed · Waiting for a safe opportunity';

  // Build live Floating Overlay payload synced to Android native FloatingWindowService
  const floatingPayload = useMemo<FloatingOverlayPayload>(() => {
    const statusText = gameOverLabel
      ? gameOverLabel
      : waitingForBoard
      ? syncStatusView.floatingWaitingStatus
      : isMyTurn
      ? 'Ready'
      : 'Opponent turn';
    return {
      fen: preview ?? fen,
      orientation: boardOrientation,
      boardTheme, fast, gameOver: Boolean(gameOverLabel),
      myColor,
      evalWhiteCp,
      evalWhiteMate,
      bestMoveSan: suggestion?.san ?? '',
      bestMoveFrom: preview ? null : suggestion?.from ?? null,
      bestMoveTo: preview ? null : suggestion?.to ?? null,
      replyFrom:
        preview || !showOpponentArrow
          ? null
          : suggestion?.expectedReply?.from ?? opponentThreat?.from ?? null,
      replyTo:
        preview || !showOpponentArrow
          ? null
          : suggestion?.expectedReply?.to ?? opponentThreat?.to ?? null,
      lastMoveFrom: (preview ? suggestion?.from : lastMove?.from) ?? null,
      lastMoveTo: (preview ? suggestion?.to : lastMove?.to) ?? null,
      maiaPct: suggestion && !suggestion.maiaIsFallback ? Math.round(suggestion.maiaProb * 100) : null,
      paceMs: suggestion?.timing.targetMs ?? 0,
      thinking,
      lowTimeMode: config.lowTimeMode,
      bracket: config.bracket,
      syncActive,
      autoMoveArmed,
      safeBlundersEnabled: config.safeBlundersEnabled && config.mode === 'human-weighted',
      safeBlundersMade,
      safeBlunderBudget: config.safeBlunderBudget,
      armedBlunder,
      blunderLabel,
      blunderHint,
      matchOutcome: outcome,
      outcomeEnabled: config.mode === 'human-weighted',
      closeLossPhase: displayPhase,
      resignCue,
      statusText,
    };
  }, [
    preview,
    fen,
    boardOrientation,
    boardTheme, fast,
    myColor,
    evalWhiteCp,
    evalWhiteMate,
    suggestion,
    opponentThreat,
    showOpponentArrow,
    lastMove,
    thinking,
    config.lowTimeMode,
    config.bracket,
    config.mode,
    config.safeBlundersEnabled,
    config.safeBlunderBudget,
    outcome,
    syncActive,
    autoMoveArmed,
    safeBlundersMade,
    armedBlunder,
    blunderLabel,
    blunderHint,
    displayPhase, resignCue,
    gameOverLabel,
    waitingForBoard,
    syncStatusView.floatingWaitingStatus,
    isMyTurn,
  ]);

  // Push live state updates to Android native FloatingWindowService without restarting workers
  useEffect(() => {
    if (!floatingActive || !isAndroidApp()) return;
    void updateFloatingState(floatingPayload).catch(() => undefined);
  }, [floatingActive, floatingPayload]);

  const handleToggleArmBlunder = useCallback(() => {
    const controller = engineRef.current;
    const cfg = configRef.current;
    if (!controller || !cfg.safeBlundersEnabled || cfg.mode !== 'human-weighted') return;
    const action = controller.toggleBlunderBatch(cfg.safeBlunderBudget);
    setConfirmRearm(action === 'confirm');
    if (action === 'confirm') return;

    // Invalidate the old position's queued move before the shared search effect reruns.
    clearAutoApplyTimer();
    searchSeqRef.current++;
    controller.cancelActiveSearch();
    suggestionRef.current = null;
    setSuggestion(null);
    setLatestBlunderGate(null);
    if (mobileAutoMoveRef.current.enabled) {
      relayRef.current?.sendCancelMove();
      void cancelAccessibilityMove();
      lastDispatchedAutoMoveKeyRef.current = '';
    }
    setSafeBlundersMade(controller.getGameImperfectionState().safeBlundersMade);
    setArmedBlunder(action === 'armed');
    setArmRevision(revision => revision + 1);
  }, [clearAutoApplyTimer]);

  const changeOutcome = useCallback((requested?: MatchOutcome) => {
    if (configRef.current.mode !== 'human-weighted') return;
    clearAutoApplyTimer();
    searchSeqRef.current++;
    engineRef.current?.cancelActiveSearch();
    suggestionRef.current = null;
    setSuggestion(null);
    setLastVision(undefined);
    if (mobileAutoMoveRef.current.enabled) {
      relayRef.current?.sendCancelMove();
      void cancelAccessibilityMove();
      lastDispatchedAutoMoveKeyRef.current = '';
    }
    setConfig(prev => ({ ...prev, matchOutcome: requested ?? nextOutcome(prev.matchOutcome) }));
  }, [clearAutoApplyTimer]);

  // Listen for interactive events coming back from Android native FloatingWindowService
  useEffect(() => {
    return subscribeNativeOverlayEvents((ev) => {
      if (ev.type === 'toggle_low_time') {
        setConfig((prev) => ({ ...prev, lowTimeMode: !prev.lowTimeMode }));
      } else if (ev.type === 'toggle_bracket') {
        setConfig((prev) => {
          const next: EloBracketId = prev.bracket === 'under-1000' ? '1000-plus' : 'under-1000';
          try {
            localStorage.setItem(ELO_MODE_STORAGE_KEY, next);
          } catch {
            // ignore
          }
          return applyPresetToConfig(prev, next);
        });
      } else if (ev.type === 'toggle_arm_blunder') {
        handleToggleArmBlunder();
      } else if (ev.type === 'toggle_close_loss') {
        changeOutcome();
      } else if (ev.type === 'toggle_auto_move_kill') {
        setMobileAutoMoveEnabled(false);
        relayRef.current?.sendCancelMove();
        void cancelAccessibilityMove();
      } else if (ev.type === 'expand_app' || ev.type === 'close_float') {
        setFloatingActive(false);
      } else if (ev.type === 'calibration_saved') {
        setCalibrationTick((t) => t + 1);
        setDeviationBanner('Board box saved for Phone App Sync & Accessibility');
        setTimeout(() => setDeviationBanner(null), 2600);
      } else if (ev.type === 'phone_app_status') {
        phoneAppStateRef.current = ev.status;
        setPhoneAppState(ev.status);
        setPhoneAppDetail(ev.detail);
        if (ev.status === 'idle') {
          setReceivedBoard(false);
          setBridgeBoard(null);
        }
      } else if (ev.type === 'phone_app_orientation') {
        const nextCol: Color = ev.orientation === 'black' ? 'b' : 'w';
        myColorRef.current = nextCol;
        setMyColor(nextCol);
        setBoardOrientation(nextCol);
      } else if (ev.type === 'phone_app_frame') {
        if (syncModeRef.current !== 'phone-app') return;
        const emission = boardDiffTrackerRef.current.processFrame(ev, fenRef.current);
        if (emission) {
          handleRelayBoardMessage({
            type: 'board_state',
            fen: emission.fen,
            orientation: emission.orientation,
            source: 'phone-app',
            timestamp: Date.now(),
          });
        }
      } else if (ev.type === 'tap_move') {
        if (syncActiveRef.current) return;
        const turn = getTurnFromFen(fenRef.current);
        const src: TelemetryEntry['source'] = turn === myColorRef.current ? 'user' : 'opponent';
        try {
          const c = new Chess(sanitizeFenForMaia(fenRef.current));
          if (!ev.from) {
            if (!smartTapRef.current) return;
            // Smart One-Tap Move from floating mini-board
            const matching = c.moves({ verbose: true }).filter((m) => m.to === ev.to);
            const uniqueFroms = new Set(matching.map((m) => m.from));
            if (uniqueFroms.size === 1) {
              const first = matching[0];
              commitLocalMove(
                {
                  from: first.from as Square,
                  to: first.to as Square,
                  promotion: first.promotion ? 'q' : undefined,
                },
                src
              );
            }
          } else {
            const matching = c
              .moves({ verbose: true })
              .filter((m) => m.from === ev.from && m.to === ev.to);
            if (matching.length > 0) {
              const first = matching[0];
              commitLocalMove(
                {
                  from: first.from as Square,
                  to: first.to as Square,
                  promotion: first.promotion ? 'q' : undefined,
                },
                src
              );
            }
          }
        } catch {
          // ignore illegal tap
        }
      }
    });
  }, [commitLocalMove, handleToggleArmBlunder, changeOutcome, handleRelayBoardMessage]);

  // --- UI Action Handlers ---
  const handleToggleMyColor = () => {
    const next: Color = myColor === 'w' ? 'b' : 'w';
    setMyColor(next);
    setBoardOrientation(next);
  };

  const handleToggleLowTime = () => {
    const nextLow = !config.lowTimeMode;
    setConfig((prev) => ({ ...prev, lowTimeMode: nextLow }));
    if (nextLow) {
      // Smart One-Tap Move & Auto-Queen ON by default in Low-Time Scramble mode
      setSmartOneTap(true);
      setAutoQueen(true);
    }
  };

  const handleToggleEloMode = () => {
    const nextBracket: EloBracketId =
      config.bracket === 'under-1000' ? '1000-plus' : 'under-1000';
    try {
      localStorage.setItem(ELO_MODE_STORAGE_KEY, nextBracket);
    } catch {
      // ignore
    }
    setConfig((prev) => applyPresetToConfig(prev, nextBracket));
  };

  const handleKillAutoMove = () => {
    setMobileAutoMoveEnabled(false);
    relayRef.current?.sendCancelMove();
    void cancelAccessibilityMove();
  };

  const [floatBusy, setFloatBusy] = useState(false);
  const handleToggleFloat = async () => {
    if (floatBusy) return;
    setFloatBusy(true);
    try {
      await changeFloatingMode();
    } catch (error) {
      setOverlayPrompt('Floating window unavailable. ' + String(error));
    } finally {
      setFloatBusy(false);
    }
  };

  const changeFloatingMode = async () => {
    if (floatingActive) {
      await exitFloatingMode();
      setFloatingActive(false);
      setOverlayPrompt(null);
      return;
    }

    if (isAndroidApp()) {
      const allowed = await checkOverlayPermission().catch(() => false);
      if (!allowed) {
        setOverlayPrompt(
          'Allow "Display over other apps" for RyanEngine in Android settings, then tap Float again.'
        );
        await requestOverlayPermission().catch(() => undefined);
        return;
      }
    }

    setOverlayPrompt(null);
    const started = await enterFloatingMode(floatingPayload);
    if (!started) throw new Error("Could not open the overlay.");
    setFloatingActive(true);
  };

  const resetPosition = (history: string[], entries: TelemetryEntry[], undone?: TelemetryEntry) => {
    clearAutoApplyTimer();
    searchSeqRef.current++;
    const before = undone?.blunderStateBefore;
    engineRef.current?.resetGame(entries, before && {
      safeBlundersMade: Math.min(before.safeBlundersMade, config.safeBlunderBudget),
      armedBlunder: config.safeBlundersEnabled && before.armedBlunder &&
        before.safeBlundersMade < config.safeBlunderBudget,
    });
    setConfirmRearm(false);
    setLatestBlunderGate(null);
    const resetGs = engineRef.current?.getGameImperfectionState();
    setSafeBlundersMade(resetGs?.safeBlundersMade ?? 0);
    setArmedBlunder(engineRef.current?.isArmedBlunder() ?? false);
    setSmoothnessSnapshot({
      top1Streak: resetGs?.consecutiveTop1Streak ?? 0,
      scoredPlies: resetGs?.scoredPlies ?? 0,
      top1Hits: resetGs?.top1Hits ?? 0,
      top3Hits: resetGs?.top3Hits ?? 0,
      cumulativeCpl: resetGs?.cumulativeCpl ?? 0,
      lastIntervention: null,
    });
    const previous = entries.at(-1);
    const restored = history[history.length - 1];
    const move = previous && previous.fenAfter === restored
      ? { from: previous.uci.slice(0, 2), to: previous.uci.slice(2, 4) } : null;
    fenRef.current = restored;
    lastMoveRef.current = move;
    suggestionRef.current = null;
    setThinking(false);
    if (restored === fen) setGameId(id => id + 1);
    setFenHistory(history);
    setFen(restored);
    setLastMove(move);
    setSuggestion(null);
    setEvalWhiteCp(previous?.postMoveWhiteCp ?? previous?.evalWhiteCp ?? 0);
    setEvalWhiteMate(previous?.postMoveWhiteMate ?? null);
    setTelemetry(entries);
    setPlySnapshots((prev) => prev.slice(0, entries.length));
    setLogStart(start => Math.min(start, entries.length));
  };

  const handleUndo = () => {
    if (syncActive || fenHistory.length <= 1) return;
    resetPosition(fenHistory.slice(0, -1), telemetry.slice(0, -1), telemetry.at(-1));
  };

  const handleNewGame = () => {
    if (plySnapshotsRef.current.length >= 4) {
      const archived = saveCompletedGame({
        id: buildGameRecordId(gameStartedAtRef.current, myColorRef.current),
        myColor: myColorRef.current,
        resultLabel: gameOverLabel ?? 'Completed Game',
        startedAt: gameStartedAtRef.current,
        completedAt: Date.now(),
        plies: plySnapshotsRef.current,
      });
      setSavedGames(archived);
    }
    gameStartedAtRef.current = Date.now();
    clearAutoApplyTimer();
    searchSeqRef.current++;
    lastDispatchedAutoMoveKeyRef.current = '';
    relayRef.current?.sendCancelMove();
    void cancelAccessibilityMove();
    engineRef.current?.resetGame();
    boardDiffTrackerRef.current.reset(STARTING_FEN);
    setConfirmRearm(false);
    syncedPlyCountRef.current = 0;
    setSafeBlundersMade(0);
    setArmedBlunder(false);
    setLatestBlunderGate(null);
    setLastVision(undefined);
    setConfig(prev => ({ ...prev, matchOutcome: outcomeAfterReset(prev.matchOutcome, autoResetCloseLossRef.current) }));
    if (syncActive) {
      if (!ignoredPlacement.current && fenRef.current !== STARTING_FEN) {
        ignoredPlacement.current = placementOnlyFromFen(fenRef.current);
      }
      if (ignoredPlacement.current) setReceivedBoard(false);
    }
    fenRef.current = STARTING_FEN;
    suggestionRef.current = null;
    lastMoveRef.current = null;
    setShownReply(null);
    setGameId(id => id + 1);
    setEditMode(false);
    setFen(STARTING_FEN);
    setFenHistory([STARTING_FEN]);
    setLastMove(null);
    setSuggestion(null);
    setThinking(false);
    setEvalWhiteCp(15);
    setEvalWhiteMate(null);
    setTelemetry([]);
    setPlySnapshots([]);
    setLogStart(0);
    setDeviationBanner(null);
  };

  const handleFlipBoard = () => {
    setBoardOrientation((prev) => (prev === 'w' ? 'b' : 'w'));
  };

  const handleUserMove = (move: BoardMoveInput) => {
    const turn = getTurnFromFen(fen);
    commitLocalMove(move, turn === myColor ? 'user' : 'opponent');
  };

  const handleApplySuggestionPill = () => {
    if (!suggestion || syncActive || suggestion.fen !== fenRef.current) return;
    commitLocalMove(
      {
        from: suggestion.from as Square,
        to: suggestion.to as Square,
        promotion: suggestion.promotion as 'q' | 'r' | 'b' | 'n' | undefined,
      },
      'engine',
      suggestion
    );
  };

  const handleSetCustomFen = (nextFen: string) => {
    if (!syncActive) resetPosition([nextFen], []);
  };

  const handleEditSquare = (sq: Square) => {
    let chess: Chess;
    try {
      chess = new Chess(sanitizeFenForMaia(fen));
    } catch {
      chess = new Chess(KINGS_ONLY_FEN);
    }

    if (editBrush === 'clear') {
      const existing = chess.get(sq);
      // Keep both kings on the board so the position stays valid for Maia-2 & Stockfish
      if (existing && existing.type === 'k') return;
      chess.remove(sq);
    } else {
      const color = editBrush[0] as Color;
      const type = editBrush[1].toLowerCase() as PieceSymbol;
      if (type === 'k') {
        // Move existing king of same color before placing
        const board = chess.board();
        for (const row of board) {
          for (const cell of row) {
            if (cell && cell.type === 'k' && cell.color === color) {
              chess.remove(cell.square as Square);
            }
          }
        }
      }
      chess.put({ color, type }, sq);
    }

    try {
      const cleaned = sanitizeFenForMaia(chess.fen());
      handleSetCustomFen(cleaned);
    } catch {
      // Ignore temporary illegal king placement
    }
  };

  const handleRelayConnect = (url: string) => {
    setSyncMode('pc');
    setMobileAutoMoveEnabled(false);
    if (phoneAppStateRef.current !== 'idle') {
      phoneAppStateRef.current = 'idle';
      setPhoneAppState('idle');
      void stopPhoneAppSync().catch(() => undefined);
    }
    setRelayUrl(url);
    relayRef.current?.connect(url);
    if (relayRef.current?.getStatus() !== 'disconnected') {
      remember(RELAY_URL_STORAGE_KEY, url);
      remember(RESUME_KEY, '1');
    }
  };

  const handleDisconnectAllSync = async () => {
    remember(HOST_KEY, null);
    remember(RESUME_KEY, null);
    setMobileAutoMoveEnabled(false);
    relayRef.current?.sendCancelMove();
    void cancelAccessibilityMove();
    if (host) {
      await invoke('stop_host').catch(() => undefined);
      setHost(null);
    }
    if (phoneRelayRunning) {
      await stopPhoneRelay().catch(() => undefined);
      setPhoneRelayRunning(false);
    }
    if (phoneAppStateRef.current !== 'idle') {
      phoneAppStateRef.current = 'idle';
      setPhoneAppState('idle');
      setPhoneAppDetail(undefined);
      await stopPhoneAppSync().catch(() => undefined);
    }
    setReceivedBoard(false);
    setBridgeBoard(null);
    relayRef.current?.disconnect();
  };

  const handleStartPhoneWebRelay = async () => {
    // Strictly on-device localhost 127.0.0.1:8765 — NEVER attempts outbound PC LAN connections!
    setSyncMode('phone-web');
    if (host) {
      await invoke('stop_host').catch(() => undefined);
      setHost(null);
    }
    if (phoneAppStateRef.current !== 'idle') {
      phoneAppStateRef.current = 'idle';
      setPhoneAppState('idle');
      await stopPhoneAppSync().catch(() => undefined);
    }
    const localUrl = await startPhoneRelay();
    setPhoneRelayRunning(true);
    relayRef.current?.connect(localUrl);
  };

  const handleStartPhoneAppSync = async () => {
    setSyncMode('phone-app');
    if (host) {
      await invoke('stop_host').catch(() => undefined);
      setHost(null);
    }
    if (phoneRelayRunning) {
      await stopPhoneRelay().catch(() => undefined);
      setPhoneRelayRunning(false);
    }
    relayRef.current?.disconnect();
    setReceivedBoard(false);
    setBridgeBoard(null);
    boardDiffTrackerRef.current.reset(STARTING_FEN);
    setPhoneAppDetail('Requesting Android screen capture permission...');
    const started = await startPhoneAppSync();
    if (!started) {
      setPhoneAppDetail('Screen capture is only available on Android');
    }
  };

  const handleStopPhoneAppSync = async () => {
    phoneAppStateRef.current = 'idle';
    setPhoneAppState('idle');
    setPhoneAppDetail('Stopped');
    setReceivedBoard(false);
    setBridgeBoard(null);
    await stopPhoneAppSync().catch(() => undefined);
  };

  const handleRescanPhoneAppBoard = async () => {
    boardDiffTrackerRef.current.reset(fenRef.current);
    setPhoneAppDetail('Rescanning board...');
    await rescanPhoneAppBoard().catch(() => undefined);
  };

  const handleFlipPhoneAppOrientation = async () => {
    await flipPhoneAppOrientation().catch(() => undefined);
  };

  const handleResyncRestart = async () => {
    ignoredPlacement.current = null;
    watchdog.recover();
    if (syncMode === 'pc') {
      const client = relayRef.current;
      if (client) {
        if (client.getStatus() === 'disconnected') {
          if (host) client.connect('ws://127.0.0.1:8765');
          else if (relayUrl) handleRelayConnect(relayUrl);
        }
        client.recover();
      }
      return;
    }
    if (syncMode === 'phone-web') {
      if (!phoneRelayRunning) {
        await handleStartPhoneWebRelay();
      } else {
        const client = relayRef.current;
        if (client) {
          if (client.getStatus() === 'disconnected') {
            client.connect('ws://127.0.0.1:8765/ws');
          }
          client.recover();
        }
      }
      return;
    }
    if (syncMode === 'phone-app') {
      if (phoneAppStateRef.current === 'idle') {
        await handleStartPhoneAppSync();
      } else {
        await handleRescanPhoneAppBoard();
      }
    }
  };

  const handleSyncModeChange = async (nextMode: SyncHubMode) => {
    if (nextMode === syncMode) return;
    await handleDisconnectAllSync();
    setSyncMode(nextMode);
    if (nextMode === 'phone-web' && isTauriApp()) {
      await handleStartPhoneWebRelay().catch(() => undefined);
    }
  };

  const handleConfigChange = (next: EngineConfig) => {
    if (next.bracket !== config.bracket) {
      try {
        localStorage.setItem(ELO_MODE_STORAGE_KEY, next.bracket);
      } catch {
        // ignore
      }
    }
    if (
      next.safeBlundersEnabled !== config.safeBlundersEnabled ||
      next.safeBlunderBudget !== config.safeBlunderBudget
    ) {
      try {
        localStorage.setItem(
          SAFE_BLUNDERS_STORAGE_KEY,
          JSON.stringify({
            enabled: next.safeBlundersEnabled,
            budget: next.safeBlunderBudget,
          })
        );
      } catch {
        // ignore
      }
      setConfirmRearm(false);
      if (confirmRearm || !next.safeBlundersEnabled || safeBlundersMade >= next.safeBlunderBudget) {
        engineRef.current?.setArmedBlunder(false);
        setArmedBlunder(false);
      }
    }
    setLastVision(undefined);
    setConfig({ ...next, matchOutcome: activeOutcome(next) });
  };

  const handleLoadLocalOnnxFile = (file: File) => {
    const worker = maiaWorkerRef.current;
    if (!worker) return;
    setWorkerHealth((prev) => ({
      ...prev,
      maiaReady: false,
      maiaModelName: `Loading ${file.name}...`,
      maiaWarning: undefined,
    }));
    void worker.loadLocalModelFile(file).then(() => {
      if (maiaWorkerRef.current === worker) {
        customFileRef.current = file;
        setCustomMaia(true);
      }
    }).catch(error => {
      if (maiaWorkerRef.current !== worker) return;
      setWorkerHealth(prev => ({
        ...prev, maiaReady: worker.isReady(), maiaModelName: worker.name,
        maiaIsFallback: worker.isFallback, maiaWarning: worker.warning,
      }));
      setOverlayPrompt('Could not load ' + file.name + '. ' + String(error));
    });
  };

  const handleBoardThemeChange = (theme: BoardTheme) => {
    setBoardTheme(theme);
    try {
      localStorage.setItem(BOARD_THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
  };

  const handleCloseTutorial = () => {
    setTutorialOpen(false);
    try {
      localStorage.setItem(TUTORIAL_SEEN_KEY, '1');
    } catch {
      // ignore
    }
  };

  const activePreset = ELO_PRESETS[config.bracket];
  const currentMoves = useMemo(() =>
    fenHistory.length > 1 ? telemetry.slice(1 - fenHistory.length) : [],
    [telemetry, fenHistory.length]
  );
  const player = (side: Color) => (
    <PlayerRow side={side} mine={myColor === side} winner={winner}
      active={currentTurn === side && !gameOverLabel && !waitingForBoard && !editMode}
      inCheck={inCheck}
      lastMove={currentMoves.slice(-2).find(move => move.side === side)?.san} />
  );

  return (
    <div className="app-shell" data-fast={fast} data-float-mode={desktopFloatMode ? 'true' : 'false'}>
      {/* ==================== TOP BAR (CLEAN & ZERO CLUTTER) ==================== */}
      <header className="top-bar">
        <div className="top-bar__brand">
          <img className="brand-mark" src="/favicon.svg" alt="" />
          <div className="brand-titles">
            <h1 className="brand-name">RyanEngine</h1>
            <div className="status-badges">
              {recoveryVisible ? (
                <button
                  type="button"
                  className={'sync-pill sync-recover is-' + connectionLabel.toLowerCase()}
                  aria-label={'Reconnect / Resync · ' + connectionLabel}
                  title={connectionLabel + ' · Resync / Restart'}
                  onClick={() => void handleResyncRestart()}
                >
                  <span className="sync-dot" />
                  Resync / Restart
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={`sync-pill is-${
                      syncMode === 'phone-app'
                        ? phoneAppState === 'live'
                          ? 'connected'
                          : phoneAppState === 'watching'
                          ? 'connecting'
                          : 'disconnected'
                        : relayStatus
                    }`}
                    onClick={() => setSettingsOpen(true)}
                    title="Open Connection & Sync Hub"
                  >
                    <span className="sync-dot" />
                    <span>{syncStatusView.badgeLabel}</span>
                  </button>
                  {syncMode !== 'standalone' && (
                    <button
                      type="button"
                      className="sync-resync-btn"
                      onClick={() => void handleResyncRestart()}
                      title="Resync board and restart engine watchdog"
                      aria-label="Resync / Restart"
                    >
                      <RefreshCw size={11} />
                      <span>Resync</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`maia-pill ${
                      !workerHealth.maiaReady
                        ? 'is-loading'
                        : workerHealth.maiaIsFallback
                        ? 'is-missing'
                        : 'is-ready'
                    }`}
                    onClick={() => setSettingsOpen(true)}
                    title={
                      workerHealth.maiaWarning ??
                      'Maia-2 ONNX policy active (tap for Diagnostics)'
                    }
                  >
                    <span className="maia-dot" />
                    <span>
                      {!workerHealth.maiaReady
                        ? 'Maia...'
                        : workerHealth.maiaIsFallback
                        ? 'Fallback'
                        : customMaia ? 'Custom' : maiaVariant === 'rapid' ? 'Rapid' : 'Maia'}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="top-bar__actions">
          {config.safeBlundersEnabled && config.mode === 'human-weighted' && (
            <button
              type="button"
              className={`top-chip top-chip--blunder ${armedBlunder ? 'is-armed' : ''}`}
              onClick={handleToggleArmBlunder}
              title={blunderHint + (armedBlunder ? ' · Tap to disarm' : '')}
              aria-live="polite"
              aria-pressed={armedBlunder}
            >
              <span>{blunderLabel} {blunderCount}</span>
            </button>
          )}

          {autoMoveArmed && (
            <button
              type="button"
              className="top-chip top-chip--kill"
              onClick={handleKillAutoMove}
              title="Tap to pause Mobile Auto-Move immediately"
            >
              <ShieldAlert size={14} />
              <span>Auto ON</span>
            </button>
          )}

          <button
            type="button"
            className={`top-chip top-chip--float ${floatingActive ? 'is-active' : ''}`}
            onClick={() => void handleToggleFloat()}
            title={
              floatingActive
                ? 'Exit Floating Window Mode'
                : isAndroidApp()
                ? 'Open draggable Floating Chess Overlay'
                : 'Pin Always-on-Top Corner Mini-Widget'
            }
            aria-label={floatingActive ? 'Restore' : 'Float'}
            disabled={floatBusy}
            aria-pressed={floatingActive}
          >
            {desktopFloatMode ? <Maximize2 size={14} /> : <PictureInPicture2 size={14} />}
            <span>{desktopFloatMode ? 'Restore' : 'Float'}</span>
          </button>

          {!desktopFloatMode && (
            <button
              type="button"
              className="top-chip"
              onClick={handleToggleMyColor}
              aria-label={myColor === 'w' ? 'White' : 'Black'}
              title="Switch your side (White / Black)"
            >
              <span className={`color-swatch ${myColor === 'w' ? 'is-white' : 'is-black'}`} />
              <span>{myColor === 'w' ? 'White' : 'Black'}</span>
            </button>
          )}

          <button
            type="button"
            className={`top-chip top-chip--blitz ${config.lowTimeMode ? 'is-active' : ''}`}
            onClick={handleToggleLowTime}
            title="Low-Time Scramble Mode (<45s remaining)"
            aria-label="Low Time"
            aria-pressed={config.lowTimeMode}
          >
            <Zap size={14} />
            <span>{desktopFloatMode ? 'Low' : 'Low Time'}</span>
          </button>

          <span className="top-bar-sep" aria-hidden="true" />

          <button
            type="button"
            className={`top-chip top-chip--close-loss ${lossActive ? 'is-active' : ''}`}
            data-outcome={outcome}
            onClick={() => changeOutcome()}
            disabled={config.mode !== 'human-weighted'}
            aria-label={`Match outcome · ${outcomeLabel}`}
            title={config.mode !== 'human-weighted' ? 'Choose Human-Weighted to change match outcome'
              : `${outcomeLabel}${lossActive ? ' · ' + phaseLabel : ''} · Tap for ${fullLoss ? 'Normal' : lossActive ? 'Full Loss' : 'Close Loss'}`}
          >
            {lossActive ? <span className="close-loss-dot" aria-hidden="true" /> : <TrendingDown size={14} />}
            {lossActive ? (
              <>
                <span className="close-loss-full">{fullLoss ? 'FULL LOSS' : 'CLOSE LOSS ON'}</span>
                <span className="close-loss-compact">{fullLoss ? 'FL ON' : `CL · ${displayPhase === 'fighting-down' ? 'Fighting' : phaseLabel}`}</span>
              </>
            ) : <span>Normal</span>}
          </button>

          {!desktopFloatMode && (
            <button
              type="button"
              className={`top-chip top-chip--review ${
                gameOverLabel && plySnapshots.length > 0 ? 'is-ready' : ''
              }`}
              onClick={() => {
                setReviewInitialPly(null);
                setReviewOpen(true);
              }}
              disabled={plySnapshots.length === 0 && savedGames.length === 0}
              title="Open Post-Game Move Explainer & Follow-Up Analyzer"
              aria-label="Analyze Game"
            >
              <Sparkles size={14} />
              <span>Analyze</span>
            </button>
          )}

          {update.state.info?.hasUpdate && update.state.bannerDismissed && (
            <button
              type="button"
              className="top-chip top-chip--update"
              onClick={update.showBanner}
              title={`Update ready: ${update.state.info.latestVersion}`}
            >
              <Download size={13} />
              <span>Update</span>
            </button>
          )}

          <button
            type="button"
            className={`icon-btn ${settingsOpen ? 'is-active' : ''} ${
              update.state.info?.hasUpdate ? 'has-update-dot' : ''
            }`}
            onClick={() => setSettingsOpen(true)}
            aria-label="Settings and Tools"
            title={
              update.state.info?.hasUpdate
                ? `Settings & Tools (${update.state.info.latestVersion} ready)`
                : 'Settings & Tools'
            }
          >
            <Settings size={18} />
          </button>

          {!desktopFloatMode && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setTutorialOpen(true)}
              aria-label="Help Tutorial"
              title="How To Play"
            >
              <HelpCircle size={18} />
            </button>
          )}
        </div>
      </header>

      {/* Non-Intrusive 1-Click In-App Auto-Updater Banner */}
      <UpdateBanner update={update} />

      {/* Android Floating Overlay Permission Prompt Banner */}
      {overlayPrompt && (
        <div className="context-banner is-edit" role="status">
          <span>{overlayPrompt}</span>
          <button
            type="button"
            className="banner-btn"
            onClick={() => setOverlayPrompt(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Clear red warning banner whenever Maia-2 ONNX is missing or failed to load */}
      {workerHealth.maiaReady && workerHealth.maiaIsFallback && (
        <div className="context-banner is-error" role="alert">
          <span className="banner-msg">
            <AlertTriangle size={14} />
            <span>
              <strong>Maia-2 ONNX missing — running Stockfish-only fallback</strong>
            </span>
          </span>
          <button
            type="button"
            className="banner-btn"
            onClick={() => setSettingsOpen(true)}
          >
            Load .onnx
          </button>
        </div>
      )}

      {/* Optional compact notice banner for Board Edit Mode or Deviation Recovery */}
      {(editMode || deviationBanner) && (
        <div className={`context-banner ${editMode ? 'is-edit' : 'is-sync'}`}>
          {editMode ? (
            <>
              <span>
                Board Editor active — tap squares to place{' '}
                <strong>{editBrush === 'clear' ? 'Empty (Clear)' : editBrush}</strong>
              </span>
              <button
                type="button"
                className="banner-btn"
                onClick={() => setEditMode(false)}
              >
                <CheckCircle2 size={14} /> Done
              </button>
            </>
          ) : (
            <span>{deviationBanner}</span>
          )}
        </div>
      )}

      {/* ==================== MAIN TWO-COLUMN (DESKTOP) / SINGLE-COLUMN (MOBILE) ==================== */}
      <main className="main-workspace">
        {/* LEFT / CENTER: EVAL BAR + LARGE INTERACTIVE CHESSBOARD */}
        <section className="board-stage" aria-label="Interactive Chessboard">
          {gameOverLabel && plySnapshots.length > 0 && (
            <div className="review-gameover-banner" role="status" aria-live="polite">
              <div className="review-gameover-banner__left">
                <Sparkles size={15} className="text-emerald" />
                <span>
                  <strong>{gameOverLabel}</strong> · Explain every move &amp; follow-up plan
                </span>
              </div>
              <button
                type="button"
                className="review-gameover-banner__cta"
                onClick={() => {
                  setReviewInitialPly(null);
                  setReviewOpen(true);
                }}
              >
                Review &amp; Explain Game
              </button>
            </div>
          )}
          {lossActive && (
            <div className="close-loss-banner" data-outcome={outcome} role="status" aria-live="polite">
              <div className="close-loss-banner__left">
                <span className="close-loss-dot" aria-hidden="true" />
                <span className="close-loss-banner__text">
                  <strong>{fullLoss ? 'FULL LOSS' : 'CLOSE LOSS'}<span className="close-loss-active-word"> ACTIVE</span></strong>
                  <span className="close-loss-description"> — {fullLoss ? 'Plays naturally to a clean loss' : 'Plays competitively & slips naturally'}</span>
                </span>
                <span className="close-loss-phase-pill">{phaseLabel}</span>
              </div>
              <button
                type="button"
                className="close-loss-banner__off"
                onClick={() => changeOutcome('normal')}
              >
                Turn Off
              </button>
            </div>
          )}
          {player(boardOrientation === 'w' ? 'b' : 'w')}
          <div className="board-frame" data-outcome={outcome}>
            <EvalBar
              result={winner ?? (gameOverLabel ? 'draw' : undefined)}
              evalWhiteCp={evalWhiteCp}
              evalWhiteMate={evalWhiteMate}
              orientation={boardOrientation}
            />
            <ChessBoard
              key={`${syncActive}-${gameId}`}
              fen={preview ?? fen}
              orientation={boardOrientation}
              boardTheme={boardTheme}
              suggestion={preview ? null : suggestion}
              opponentThreat={preview ? null : opponentThreat}
              showOpponentArrow={showOpponentArrow}
              showGhostPiece={showGhostPiece}
              lastMove={preview ? suggestion : lastMove}
              smartOneTap={smartOneTap}
              fast={fast}
              autoQueen={autoQueen || config.lowTimeMode}
              disabled={syncActive || Boolean(gameOverLabel)}
              editMode={editMode}
              editBrush={editBrush}
              onEditSquare={handleEditSquare}
              onUserMove={handleUserMove}
            />
          </div>
          {player(boardOrientation)}
        </section>

        {/* RIGHT (DESKTOP) / BOTTOM DOCK (MOBILE): 4 THUMB-FRIENDLY CONTROLS */}
        <section className="control-dock" aria-label="Blitz Controls">
          <MoveHistory
            moves={currentMoves}
            myColor={myColor}
            onSelectPly={
              plySnapshots.length > 0
                ? (idx) => {
                    const offset = Math.max(0, plySnapshots.length - currentMoves.length);
                    setReviewInitialPly(offset + idx);
                    setReviewOpen(true);
                  }
                : undefined
            }
          />
          {/* 1. Large Suggestion Pill wrapped with subtle circular Human Pace Ring */}
          <SuggestionPill
            suggestion={suggestion}
            thinking={thinking}
            engineMode={config.mode}
            isMyTurn={isMyTurn}
            isLiveSynced={syncActive}
            syncMode={syncMode}
            relayStatus={relayStatus}
            phoneRelayRunning={phoneRelayRunning}
            phoneAppState={phoneAppState}
            receivedBoard={receivedBoard}
            previewing={Boolean(preview)}
            waitingForBoard={waitingForBoard}
            waitingForNewGame={ignoredPlacement.current !== null}
            winner={winner}
            inCheck={inCheck}
            gameOverLabel={gameOverLabel}
            lowTimeMode={config.lowTimeMode}
            outcomeHint={fullLoss && !gameOverLabel ? (resignCue ? 'Safe to Resign' : phaseLabel) : undefined}
            blunderHint={config.safeBlundersEnabled && config.mode === 'human-weighted' &&
              (armedBlunder || confirmRearm || suggestion?.isSafeBlunder) ? blunderHint : undefined}
            onApplySuggestion={handleApplySuggestionPill}
          />

          {/* 2, 3, 4: Thumb-friendly quick action controls */}
          <div className="dock-action-row">
            {/* Control 2: Undo */}
            <button
              type="button"
              className="dock-btn"
              onClick={handleUndo}
              disabled={syncActive || fenHistory.length <= 1}
              title="Undo last move"
            >
              <Undo2 size={17} />
              <span>Undo</span>
            </button>

            <button type="button" className={`dock-btn new-game ${gameOverLabel ? 'finished' : ''}`}
              onClick={handleNewGame}
              title={syncActive ? 'Reset RyanEngine and wait for the next synced position' : 'Start a fresh game'}>
              <RotateCcw size={17} />
              <span>New game</span>
            </button>
            <button type="button" className="dock-btn" onClick={handleFlipBoard} title="Flip board perspective">
              <FlipVertical2 size={17} />
              <span>Flip</span>
            </button>

            {/* Control 4: 1-Tap 2-Mode Elo Toggle Pill (<1000 Elo / 1000+ Elo) */}
            <button
              type="button"
              className={`dock-btn dock-btn--bracket ${
                config.bracket === 'under-1000' ? 'is-under1000' : 'is-1000plus'
              }`}
              onClick={handleToggleEloMode}
              title={`Active Elo mode: ${activePreset.label} (tap to toggle <1000 / 1000+)`}
              aria-pressed={config.bracket === '1000-plus'}
            >
              <span className="dock-btn__eyebrow">Elo Mode</span>
              <strong>{activePreset.shortLabel}</strong>
            </button>
          </div>

          {/* Desktop-only unobtrusive engine readiness footnote (hidden on small mobile) */}
          <div className="desktop-status-strip">
            <div className="status-pair">
              <span>Policy</span>
              <strong className={workerHealth.maiaIsFallback ? 'text-amber' : 'text-emerald'}>
                {workerHealth.maiaReady
                  ? workerHealth.maiaIsFallback
                    ? 'SF-Human Fallback'
                    : customMaia ? 'Custom' : maiaVariant === 'rapid' ? 'Rapid' : 'Normal'
                  : 'Warming...'}
              </strong>
            </div>
            <div className="status-pair">
              <span>Tactics</span>
              <strong className={workerHealth.stockfishReady ? 'text-emerald' : 'text-amber'}>
                {workerHealth.stockfishReady
                  ? config.mode === 'max-stockfish'
                    ? 'SF 600ms · PV1'
                    : config.lowTimeMode
                    ? 'SF 60ms · PV4'
                    : 'SF 220ms · PV8'
                  : 'Warming...'}
              </strong>
            </div>
            <div className="status-pair">
              <span>Book</span>
              <strong>{config.persona === 'solid' ? 'Solid' : 'Tactical'}</strong>
            </div>
            <button
              type="button"
              className="status-pair status-pair--action"
              onClick={() => {
                if (update.state.info?.hasUpdate) {
                  update.showBanner();
                } else if (update.state.phase !== 'checking') {
                  void update.checkNow();
                }
              }}
              title="Check public GitHub Releases for updates"
            >
              <span>v{installedVersion}</span>
              <strong
                className={
                  update.state.info?.hasUpdate
                    ? 'text-emerald'
                    : update.state.phase === 'failed'
                    ? 'text-amber'
                    : undefined
                }
              >
                {update.state.phase === 'checking'
                  ? 'Checking…'
                  : update.state.info?.hasUpdate
                  ? `${update.state.info.latestVersion} Ready`
                  : 'Check updates'}
              </strong>
            </button>
          </div>
        </section>
      </main>

      {/* Slide-over Settings & Tools Drawer */}
      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={config}
        onConfigChange={handleConfigChange}
        onResetSlidersToBracket={() =>
          setConfig((prev) => applyPresetToConfig(prev, prev.bracket))
        }
        safeBlundersMade={safeBlundersMade}
        armedBlunder={armedBlunder}
        blunderHint={blunderHint}
        confirmRearm={confirmRearm}
        onToggleArmBlunder={handleToggleArmBlunder}
        latestBlunderGate={latestBlunderGate}
        latestCloseLossPhase={displayPhase}
        visionLabel={visionLabel}
        smoothnessLabel={smoothnessLabel}
        autoResetCloseLoss={autoResetCloseLoss}
        onAutoResetCloseLossChange={(enabled) => {
          setAutoResetCloseLoss(enabled);
          try {
            localStorage.setItem(AUTO_RESET_CLOSE_LOSS_STORAGE_KEY, enabled ? '1' : '0');
          } catch {
            // ignore
          }
        }}
        syncedPlyCount={syncedPlyCountRef.current}
        update={update}
        smartOneTap={smartOneTap}
        onSmartOneTapChange={setSmartOneTap}
        autoQueen={autoQueen}
        onAutoQueenChange={setAutoQueen}
        autoApplyMyMove={autoApplyMyMove}
        onAutoApplyMyMoveChange={setAutoApplyMyMove}
        showOpponentArrow={showOpponentArrow}
        onShowOpponentArrowChange={(enabled) => {
          setShowOpponentArrow(enabled);
          try {
            localStorage.setItem(SHOW_OPP_ARROW_STORAGE_KEY, enabled ? '1' : '0');
          } catch {
            // ignore
          }
        }}
        showGhostPiece={showGhostPiece}
        onShowGhostPieceChange={(enabled) => {
          setShowGhostPiece(enabled);
          try {
            localStorage.setItem(SHOW_GHOST_PIECE_STORAGE_KEY, enabled ? '1' : '0');
          } catch {
            // ignore
          }
        }}
        minimizeToTray={minimizeToTray}
        onMinimizeToTrayChange={(enabled) => {
          setMinimizeToTrayState(enabled);
          try {
            localStorage.setItem(MINIMIZE_TO_TRAY_STORAGE_KEY, enabled ? '1' : '0');
          } catch {
            // ignore
          }
        }}
        lastSyncDebug={lastSyncDebug}
        boardTheme={boardTheme}
        fastAnimations={fastAnimations}
        onFastAnimationsChange={value => {
          setFastAnimations(value);
          try { localStorage.setItem('ryanengine_fast', String(value)); } catch { /* session only */ }
        }}
        onBoardThemeChange={handleBoardThemeChange}
        syncMode={syncMode}
        onSyncModeChange={handleSyncModeChange}
        relayUrl={relayUrl}
        onRelayUrlChange={setRelayUrl}
        relayStatus={relayStatus}
        relayDetail={relayDetail}
        receivedBoard={receivedBoard}
        host={host}
        phoneRelayRunning={phoneRelayRunning}
        phoneAppState={phoneAppState}
        phoneAppDetail={phoneAppDetail}
        onStartHost={async (address) => {
          setSyncMode('pc');
          setMobileAutoMoveEnabled(false);
          if (phoneRelayRunning) {
            await stopPhoneRelay().catch(() => undefined);
            setPhoneRelayRunning(false);
          }
          if (phoneAppStateRef.current !== 'idle') {
            phoneAppStateRef.current = 'idle';
            setPhoneAppState('idle');
            await stopPhoneAppSync().catch(() => undefined);
          }
          const url = await invoke<string | null>('start_host', { address });
          remember(HOST_KEY, url);
          setHost({ url });
          relayRef.current?.connect('ws://127.0.0.1:8765');
        }}
        onStartPhoneWebRelay={handleStartPhoneWebRelay}
        onStartPhoneAppSync={handleStartPhoneAppSync}
        onStopPhoneAppSync={handleStopPhoneAppSync}
        onRescanPhoneAppBoard={handleRescanPhoneAppBoard}
        onFlipPhoneAppOrientation={handleFlipPhoneAppOrientation}
        onResyncRestart={handleResyncRestart}
        onCheckRelayVersion={() => relayRef.current?.checkVersion() ?? Promise.resolve(null)}
        autoPreview={autoPreview}
        onAutoPreviewChange={(enabled) => {
          setAutoPreview(enabled);
          try { localStorage.setItem('ryan.preview', enabled ? '1' : '0'); } catch { /* session only */ }
        }}
        mobileAutoMoveEnabled={mobileAutoMoveEnabled}
        onMobileAutoMoveEnabledChange={(enabled) => {
          setMobileAutoMoveEnabled(enabled);
          if (!enabled) {
            relayRef.current?.sendCancelMove();
            void cancelAccessibilityMove();
          }
        }}
        mobileAutoMoveMethod={mobileAutoMoveMethod}
        onMobileAutoMoveMethodChange={setMobileAutoMoveMethod}
        calibrationTick={calibrationTick}
        onRelayConnect={handleRelayConnect}
        onRelayDisconnect={handleDisconnectAllSync}
        onOpenQrScanner={() => setQrOpen(true)}
        maiaVariant={customMaia ? null : maiaVariant}
        onMaiaChange={(variant) => {
          searchSeqRef.current++;
          clearAutoApplyTimer();
          setSuggestion(null);
          setThinking(false);
          customFileRef.current = null;
          setCustomMaia(false);
          setWorkerHealth(prev => ({
            ...prev, maiaReady: false, stockfishReady: false, maiaIsFallback: false,
            maiaWarning: undefined, stockfishError: undefined,
            maiaDiagnostics: { ...prev.maiaDiagnostics, status: 'loading', loadedFrom: null,
              modelBytes: null, loadMs: null, errorDetail: null },
          }));
          if (variant === maiaVariant) setReloadId(id => id + 1);
          setMaiaVariant(variant);
          try { localStorage.setItem('ryan.maia', variant); } catch { /* session only */ }
        }}
        workerHealth={workerHealth}
        onLoadLocalOnnxFile={handleLoadLocalOnnxFile}
        fen={fen}
        myColor={myColor}
        editMode={editMode}
        onEditModeChange={setEditMode}
        editBrush={editBrush}
        onEditBrushChange={setEditBrush}
        onSetCustomFen={handleSetCustomFen}
        onResetStartPosition={handleNewGame}
        onKingsOnlyPosition={() => handleSetCustomFen(KINGS_ONLY_FEN)}
        onRotateBoard={handleFlipBoard}
        telemetry={telemetry.slice(logStart)}
        onClearTelemetry={() => setLogStart(telemetry.length)}
      />

      {/* Interactive Post-Game Move Explainer & Follow-Up Analyzer Drawer */}
      <GameReviewDrawer
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        currentGame={
          plySnapshots.length > 0
            ? {
                id: buildGameRecordId(gameStartedAtRef.current, myColor),
                myColor,
                resultLabel: gameOverLabel ?? 'Active Game',
                startedAt: gameStartedAtRef.current,
                completedAt: Date.now(),
                plies: plySnapshots,
              }
            : null
        }
        savedGames={savedGames}
        onSavedGamesUpdate={setSavedGames}
        onUpdateCurrentGamePlies={setPlySnapshots}
        initialPlyIndex={reviewInitialPly}
        orientation={boardOrientation}
        boardTheme={boardTheme}
        fast={fast}
        engineController={engineRef.current}
      />

      {/* Camera QR Scanner Modal */}
      <QrScannerModal
        open={qrOpen}
        onClose={() => setQrOpen(false)}
        onScan={(scannedUrl) => {
          handleRelayConnect(scannedUrl);
        }}
      />

      {/* First-Launch / Help Interactive 4-Card Tutorial */}
      <TutorialModal open={tutorialOpen} onClose={handleCloseTutorial} />
    </div>
  );
};

export default App;
