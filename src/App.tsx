import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type PieceSymbol, type Square } from 'chess.js';
import {
  AlertTriangle,
  HelpCircle,
  RefreshCw,
  RotateCcw,
  Settings,
  Undo2,
  Zap,
  CheckCircle2,
} from 'lucide-react';
import {
  applyPresetToConfig,
  BRACKET_ORDER,
  createDefaultEngineConfig,
  ELO_PRESETS,
  getPlyFromFen,
  getTurnFromFen,
  RyanEngineController,
  sanitizeFenForMaia,
  STARTING_FEN,
  type Color,
  type EloBracketId,
  type EngineConfig,
  type EngineSuggestion,
  type TelemetryEntry,
} from './engine';
import {
  createBrowserStockfishController,
  WorkerMaiaPolicyModel,
  type WorkerHealthStatus,
} from './services/workerBridge';
import { RelayClient, type RelayConnectionState } from './services/relayClient';
import { invoke } from '@tauri-apps/api/core';
import {
  previewReply,
  positionRandom,
  processRelayBoardUpdate,
  shouldAutoApplyMyMove,
  type RelayBoardMessage,
} from './services/syncStateMachine';
import { EvalBar } from './components/EvalBar';
import { ChessBoard, type BoardMoveInput, type BoardTheme } from './components/ChessBoard';
import { SuggestionPill } from './components/SuggestionPill';
import { SettingsDrawer } from './components/SettingsDrawer';
import { TutorialModal } from './components/TutorialModal';
import { QrScannerModal } from './components/QrScannerModal';
import type { PieceCode } from './components/ChessPieces';

const TUTORIAL_SEEN_KEY = 'ryanengine_tutorial_seen_v1';
const RELAY_URL_STORAGE_KEY = 'ryanengine_relay_url_v1';
const BOARD_THEME_STORAGE_KEY = 'ryanengine_board_theme_v1';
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

  // Engine configuration & suggestion state
  const [config, setConfig] = useState<EngineConfig>(() =>
    createDefaultEngineConfig('1000-1400')
  );
  const [suggestion, setSuggestion] = useState<EngineSuggestion | null>(null);
  const [thinking, setThinking] = useState(false);
  const [evalWhiteCp, setEvalWhiteCp] = useState<number>(15);
  const [evalWhiteMate, setEvalWhiteMate] = useState<number | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryEntry[]>([]);

  // Input / Blitz UX preferences
  const [smartOneTap, setSmartOneTap] = useState<boolean>(true);
  const [autoQueen, setAutoQueen] = useState<boolean>(true);
  const [autoApplyMyMove, setAutoApplyMyMove] = useState<boolean>(false);
  const [boardTheme, setBoardTheme] = useState<BoardTheme>(() => {
    try {
      const saved = localStorage.getItem(BOARD_THEME_STORAGE_KEY);
      return saved === 'slate-dark' ? 'slate-dark' : 'chesscom-green';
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
  const [receivedBoard, setReceivedBoard] = useState(false);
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
  const fenRef = useRef(fen);
  const myColorRef = useRef(myColor);
  const configRef = useRef(config);
  const suggestionRef = useRef<EngineSuggestion | null>(suggestion);
  const lastMoveRef = useRef(lastMove);
  const evaluationRef = useRef({ evalWhiteCp, evalWhiteMate });
  const relayStatusRef = useRef(relayStatus);
  const editModeRef = useRef(editMode);
  const autoApplyRef = useRef(autoApplyMyMove);
  const searchSeqRef = useRef(0);
  const autoApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  fenRef.current = fen;
  myColorRef.current = myColor;
  configRef.current = config;
  suggestionRef.current = suggestion;
  lastMoveRef.current = lastMove;
  evaluationRef.current = { evalWhiteCp, evalWhiteMate };
  relayStatusRef.current = relayStatus;
  editModeRef.current = editMode;
  autoApplyRef.current = autoApplyMyMove;

  const syncActive = relayStatus !== 'disconnected';
  const isLiveSynced = relayStatus === 'connected' && receivedBoard;
  const waitingForBoard = syncActive && !isLiveSynced;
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

  const gameOverLabel = useMemo(() => {
    try {
      const c = new Chess(sanitizeFenForMaia(fen));
      if (!c.isGameOver()) return null;
      if (c.isCheckmate()) {
        return c.turn() === 'w' ? 'Checkmate · Black wins' : 'Checkmate · White wins';
      }
      if (c.isStalemate()) return 'Draw · Stalemate';
      if (c.isThreefoldRepetition()) return 'Draw · Repetition';
      if (c.isInsufficientMaterial()) return 'Draw · Insufficient Material';
      return 'Draw';
    } catch {
      return null;
    }
  }, [fen]);

  // Clear pending Standalone auto-apply timeout helper
  const clearAutoApplyTimer = useCallback(() => {
    if (autoApplyTimerRef.current !== null) {
      clearTimeout(autoApplyTimerRef.current);
      autoApplyTimerRef.current = null;
    }
  }, []);

  // Commit a move locally (used by user taps/drags, suggestion pill click, or Standalone Auto-Apply)
  const commitLocalMove = useCallback(
    (
      moveInput: BoardMoveInput,
      source: TelemetryEntry['source'],
      matchedSuggestion?: EngineSuggestion | null
    ) => {
      if (relayStatusRef.current !== 'disconnected') return false;
      clearAutoApplyTimer();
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

      const applied = chess.move({
        from: moveInput.from,
        to: moveInput.to,
        promotion: moveInput.promotion,
      });
      if (!applied) return false;

      const uci = applied.from + applied.to + (applied.promotion ?? '');
      const fenAfter = chess.fen();
      const activeSug =
        matchedSuggestion ??
        (suggestionRef.current && suggestionRef.current.uci === uci
          ? suggestionRef.current
          : null);

      engineRef.current?.cancelActiveSearch();
      setSuggestion(null);
      setThinking(false);
      setFen(fenAfter);
      setFenHistory((prev) => [...prev, fenAfter]);
      setLastMove({ from: applied.from, to: applied.to });

      const entry: TelemetryEntry = {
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
        cpl: activeSug ? activeSug.cpl : null,
        topCandidates: activeSug ? activeSug.topCandidates : [],
        simulatedThinkMs: activeSug ? activeSug.timing.targetMs : null,
        reason: activeSug ? activeSug.reason : null,
        timestamp: Date.now(),
      };
      setTelemetry((prev) => [...prev, entry]);
      return true;
    },
    [clearAutoApplyTimer]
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
        const result = await controller.suggestMove(targetFen, targetConfig, {
          lastMoveToSquare: lastMoveRef.current?.to ?? null,
          rng: relayStatusRef.current === 'connected' ? positionRandom(targetFen) : undefined,
        });

        // Drop stale result if board changed or another search superseded it
        if (seq !== searchSeqRef.current || fenRef.current !== targetFen) {
          return;
        }

        setThinking(false);
        if (!result) {
          setSuggestion(null);
          return;
        }

        setSuggestion(result);
        setEvalWhiteCp(result.evalWhiteCp);
        setEvalWhiteMate(result.evalWhiteMate);

        // Standalone Opponent-Only Tap Mode fallback (NEVER runs during Live PC Sync!)
        if (
          shouldAutoApplyMyMove(
            relayStatusRef.current !== 'disconnected',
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
                relayStatusRef.current !== 'disconnected',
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
    [clearAutoApplyTimer, commitLocalMove]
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
    const controller = new RyanEngineController({
      policyModel: maiaWorker,
      uciEngine: stockfishController,
    });
    engineRef.current = controller;

    // Warm both workers in parallel right on launch
    void maiaWorker
      .warmup()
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
      maiaWorker.dispose();
      stockfishController.dispose();
      maiaWorkerRef.current = null;
      engineRef.current = null;
    };
  }, [clearAutoApplyTimer, maiaVariant, reloadId]);

  // 2. Wire Zero-Touch PC-to-Phone LAN Auto-Sync WebSocket Relay Client
  const handleRelayBoardMessage = useCallback(
    (msg: RelayBoardMessage) => {
      if (relayStatusRef.current !== 'connected') return;
      // Skip partial DOM frames during captures and promotion.
      try { sanitizeFenForMaia(msg.fen.replace(' ? ', ' w ')); } catch { return; }
      setReceivedBoard(true);
      const transition = processRelayBoardUpdate(
        {
          currentFen: fenRef.current,
          myColor: myColorRef.current,
          activeSuggestionUci: suggestionRef.current?.uci ?? null,
        },
        msg
      );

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
        engineRef.current?.cancelActiveSearch();
        setSuggestion(null);
        setThinking(false);
      }

      if (transition.orientationChanged) {
        setMyColor(transition.nextMyColor);
        setBoardOrientation(transition.nextMyColor);
      }

      if (transition.shouldResetGame) {
        engineRef.current?.resetGame();
        setFen(transition.nextFen);
        setFenHistory([transition.nextFen]);
        setLastMove(null);
        setTelemetry([]);
        setEvalWhiteCp(15);
        setEvalWhiteMate(null);
        setDeviationBanner(null);
        return;
      }

      if (transition.kind === 'move-applied' && transition.appliedMoves.length > 0) {
        // Record each smoothly diffed move from PC into telemetry
        const stepChess = new Chess(sanitizeFenForMaia(previousFen));
        const newEntries: TelemetryEntry[] = [];
        const newFens: string[] = [];

        for (const mv of transition.appliedMoves) {
          const fenBefore = stepChess.fen();
          const plyBefore = getPlyFromFen(fenBefore);
          const side = stepChess.turn();
          stepChess.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
          const fenAfter = stepChess.fen();
          newFens.push(fenAfter);

          const followedSug = prevSug?.fen === fenBefore && prevSug.uci === mv.uci ? prevSug : null;
          newEntries.push({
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
            cpl: followedSug ? followedSug.cpl : null,
            topCandidates: followedSug ? followedSug.topCandidates : [],
            simulatedThinkMs: followedSug ? followedSug.timing.targetMs : null,
            reason: followedSug ? followedSug.reason : null,
            timestamp: Date.now(),
          });
        }

        const finalMove = transition.appliedMoves[transition.appliedMoves.length - 1];
        setFen(transition.nextFen);
        setFenHistory((prev) => [...prev, ...newFens]);
        setLastMove({ from: finalMove.from, to: finalMove.to });
        setTelemetry((prev) => [...prev, ...newEntries]);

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
        setFen(transition.nextFen);
        setFenHistory([transition.nextFen]);
        setLastMove(null);
        setDeviationBanner(null);
      }
    },
    [clearAutoApplyTimer]
  );

  useEffect(() => {
    const client = new RelayClient({
      onStatusChange: (status, detail) => {
        relayStatusRef.current = status;
        if (status !== 'disconnected') {
          clearAutoApplyTimer();
          setEditMode(false);
        }
        if (status !== 'connected') setReceivedBoard(false);
        setRelayStatus(status);
        setRelayDetail(status === 'connected' ? undefined : detail);
      },
      onBoardUpdate: handleRelayBoardMessage,
    });
    relayRef.current = client;
    return () => {
      client.dispose();
      relayRef.current = null;
    };
  }, [handleRelayBoardMessage, clearAutoApplyTimer]);

  // 3. Recompute suggestion whenever board FEN, config, side, editMode, or worker readiness updates
  useEffect(() => {
    if (editMode || waitingForBoard) {
      searchSeqRef.current++;
      engineRef.current?.cancelActiveSearch();
      setSuggestion(null);
      setThinking(false);
      return;
    }

    if (getTurnFromFen(fen) !== myColor) {
      setSuggestion(null);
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
    waitingForBoard,
    syncActive,
    workerHealth.maiaReady,
    workerHealth.stockfishReady,
    runEngineSuggestion,
  ]);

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

  const handleCycleBracket = () => {
    const idx = BRACKET_ORDER.indexOf(config.bracket);
    const nextBracket: EloBracketId = BRACKET_ORDER[(idx + 1) % BRACKET_ORDER.length];
    setConfig((prev) => applyPresetToConfig(prev, nextBracket));
  };

  const handleUndo = () => {
    clearAutoApplyTimer();
    if (fenHistory.length <= 1) return;
    engineRef.current?.cancelActiveSearch();
    const nextHistory = fenHistory.slice(0, -1);
    const restoredFen = nextHistory[nextHistory.length - 1];
    setFenHistory(nextHistory);
    setFen(restoredFen);
    setLastMove(null);
    setSuggestion(null);
    setTelemetry((prev) => prev.slice(0, -1));
  };

  const handleNewGame = () => {
    clearAutoApplyTimer();
    engineRef.current?.resetGame();
    setFen(STARTING_FEN);
    setFenHistory([STARTING_FEN]);
    setLastMove(null);
    setSuggestion(null);
    setThinking(false);
    setEvalWhiteCp(15);
    setEvalWhiteMate(null);
    setTelemetry([]);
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
    if (!suggestion || syncActive) return;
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
    clearAutoApplyTimer();
    engineRef.current?.cancelActiveSearch();
    setFen(nextFen);
    setFenHistory([nextFen]);
    setLastMove(null);
    setSuggestion(null);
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
    setRelayUrl(url);
    try {
      // Pairing paths are single-session secrets.
      if (url.includes('://') && new URL(url).pathname !== '/') {
        localStorage.removeItem(RELAY_URL_STORAGE_KEY);
      } else {
        localStorage.setItem(RELAY_URL_STORAGE_KEY, url);
      }
    } catch {
      // ignore
    }
    relayRef.current?.connect(url);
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
    setCustomMaia(true);
    void worker.loadLocalModelFile(file);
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

  return (
    <div className="app-shell">
      {/* ==================== TOP BAR (CLEAN & ZERO CLUTTER) ==================== */}
      <header className="top-bar">
        <div className="top-bar__brand">
          <div className="brand-mark" aria-hidden="true">♞</div>
          <div className="brand-titles">
            <h1 className="brand-name">RyanEngine</h1>
            <div className="status-badges">
              <button
                type="button"
                className={`sync-pill is-${relayStatus}`}
                onClick={() => setSettingsOpen(true)}
                title="Open PC LAN Sync settings"
              >
                <span className="sync-dot" />
                <span>{isLiveSynced ? 'Synced' : waitingForBoard ? 'Waiting' : 'Standalone'}</span>
              </button>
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
                    ? 'Maia Missing · SF-Human'
                    : 'Maia ON'}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="top-bar__actions">
          <button
            type="button"
            className="top-chip"
            onClick={handleToggleMyColor}
            title="Switch your side (White / Black)"
          >
            <span className={`color-swatch ${myColor === 'w' ? 'is-white' : 'is-black'}`} />
            <span>{myColor === 'w' ? 'White' : 'Black'}</span>
          </button>

          <button
            type="button"
            className={`top-chip top-chip--blitz ${config.lowTimeMode ? 'is-active' : ''}`}
            onClick={handleToggleLowTime}
            title="Low-Time Scramble Mode (<45s remaining)"
            aria-pressed={config.lowTimeMode}
          >
            <Zap size={14} />
            <span>Low Time</span>
          </button>

          <button
            type="button"
            className={`icon-btn ${settingsOpen ? 'is-active' : ''}`}
            onClick={() => setSettingsOpen(true)}
            aria-label="Settings and Tools"
            title="Settings & Tools"
          >
            <Settings size={18} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setTutorialOpen(true)}
            aria-label="Help Tutorial"
            title="How To Play"
          >
            <HelpCircle size={18} />
          </button>
        </div>
      </header>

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
          <div className="board-frame">
            <EvalBar
              evalWhiteCp={evalWhiteCp}
              evalWhiteMate={evalWhiteMate}
              orientation={boardOrientation}
            />
            <ChessBoard
              key={syncActive ? 'sync' : 'local'}
              fen={preview ?? fen}
              orientation={boardOrientation}
              boardTheme={boardTheme}
              suggestion={preview || waitingForBoard ? null : suggestion}
              lastMove={preview ? suggestion : lastMove}
              smartOneTap={smartOneTap}
              autoQueen={autoQueen}
              disabled={syncActive || Boolean(gameOverLabel)}
              editMode={editMode}
              editBrush={editBrush}
              onEditSquare={handleEditSquare}
              onUserMove={handleUserMove}
            />
          </div>
        </section>

        {/* RIGHT (DESKTOP) / BOTTOM DOCK (MOBILE): 4 THUMB-FRIENDLY CONTROLS */}
        <section className="control-dock" aria-label="Blitz Controls">
          {/* 1. Large Suggestion Pill wrapped with subtle circular Human Pace Ring */}
          <SuggestionPill
            suggestion={suggestion}
            thinking={thinking}
            engineMode={config.mode}
            isMyTurn={isMyTurn}
            isLiveSynced={syncActive}
            previewing={Boolean(preview)}
            waitingForBoard={waitingForBoard}
            gameOverLabel={gameOverLabel}
            lowTimeMode={config.lowTimeMode}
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

            {/* Control 3: New Game / Flip Board */}
            <div className="dock-split-btn">
              <button
                type="button"
                className="dock-split-half"
                onClick={handleNewGame}
                disabled={syncActive}
                title="Start a fresh game"
              >
                <RotateCcw size={15} />
                <span>New</span>
              </button>
              <button
                type="button"
                className="dock-split-half"
                onClick={handleFlipBoard}
                title="Flip board perspective"
              >
                <RefreshCw size={15} />
                <span>Flip</span>
              </button>
            </div>

            {/* Control 4: Bracket Quick Pill */}
            <button
              type="button"
              className="dock-btn dock-btn--bracket"
              onClick={handleCycleBracket}
              title={`Target opponent bracket: ${activePreset.label} (tap to cycle)`}
            >
              <span className="dock-btn__eyebrow">Bracket</span>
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
                    : 'Maia ON'
                  : 'Warming...'}
              </strong>
            </div>
            <div className="status-pair">
              <span>Tactics</span>
              <strong className={workerHealth.stockfishReady ? 'text-emerald' : 'text-amber'}>
                {workerHealth.stockfishReady
                  ? config.lowTimeMode
                    ? 'SF 60ms · PV5'
                    : 'SF 220ms · PV6'
                  : 'Warming...'}
              </strong>
            </div>
            <div className="status-pair">
              <span>Book</span>
              <strong>{config.persona === 'solid' ? 'Solid' : 'Tactical'}</strong>
            </div>
          </div>
        </section>
      </main>

      {/* Slide-over Settings & Tools Drawer */}
      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={config}
        onConfigChange={setConfig}
        onResetSlidersToBracket={() =>
          setConfig((prev) => applyPresetToConfig(prev, prev.bracket))
        }
        smartOneTap={smartOneTap}
        onSmartOneTapChange={setSmartOneTap}
        autoQueen={autoQueen}
        onAutoQueenChange={setAutoQueen}
        autoApplyMyMove={autoApplyMyMove}
        onAutoApplyMyMoveChange={setAutoApplyMyMove}
        boardTheme={boardTheme}
        onBoardThemeChange={handleBoardThemeChange}
        relayUrl={relayUrl}
        onRelayUrlChange={setRelayUrl}
        relayStatus={relayStatus}
        relayDetail={relayDetail}
        receivedBoard={receivedBoard}
        host={host}
        onStartHost={async (address) => {
          const url = await invoke<string | null>('start_host', { address });
          setHost({ url });
          relayRef.current?.connect('ws://127.0.0.1:8765');
        }}
        onCheckRelayVersion={() => relayRef.current?.checkVersion() ?? Promise.resolve(null)}
        autoPreview={autoPreview}
        onAutoPreviewChange={(enabled) => {
          setAutoPreview(enabled);
          try { localStorage.setItem('ryan.preview', enabled ? '1' : '0'); } catch { /* session only */ }
        }}
        onRelayConnect={handleRelayConnect}
        onRelayDisconnect={async () => {
          if (host) {
            await invoke('stop_host');
            setHost(null);
          }
          relayRef.current?.disconnect();
        }}
        onOpenQrScanner={() => setQrOpen(true)}
        maiaVariant={customMaia ? null : maiaVariant}
        onMaiaChange={(variant) => {
          searchSeqRef.current++;
          clearAutoApplyTimer();
          setSuggestion(null);
          setThinking(false);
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
        telemetry={telemetry}
        onClearTelemetry={() => setTelemetry([])}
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
