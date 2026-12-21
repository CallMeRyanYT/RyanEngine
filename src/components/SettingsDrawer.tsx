import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Download,
  Edit3,
  FolderOpen,
  QrCode,
  RotateCw,
  Sliders,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  ELO_PRESETS,
  validateFenStrict,
  type Color,
  type EngineConfig,
  type EngineMode,
  type OpeningPersona,
  type TelemetryEntry,
} from '../engine';
import {
  buildExportBundle,
  computeTelemetryStats,
  downloadTextFile,
} from '../services/telemetryExport';
import type { RelayConnectionState } from '../services/relayClient';
import type { WorkerHealthStatus } from '../services/workerBridge';
import { ChessPieceSvg, type PieceCode } from './ChessPieces';
import type { BoardTheme } from './ChessBoard';

type DrawerTab = 'engine' | 'editor' | 'telemetry';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  config: EngineConfig;
  onConfigChange: (next: EngineConfig) => void;
  onResetSlidersToBracket: () => void;
  smartOneTap: boolean;
  onSmartOneTapChange: (v: boolean) => void;
  autoQueen: boolean;
  onAutoQueenChange: (v: boolean) => void;
  autoApplyMyMove: boolean;
  onAutoApplyMyMoveChange: (v: boolean) => void;
  boardTheme: BoardTheme;
  onBoardThemeChange: (theme: BoardTheme) => void;
  // Relay / Live Sync
  relayUrl: string;
  onRelayUrlChange: (url: string) => void;
  relayStatus: RelayConnectionState;
  relayDetail?: string;
  onRelayConnect: (url: string) => void;
  onRelayDisconnect: () => void;
  onOpenQrScanner: () => void;
  maiaVariant: 'normal' | 'rapid' | null;
  onMaiaChange: (variant: 'normal' | 'rapid') => void;
  workerHealth: WorkerHealthStatus;
  onLoadLocalOnnxFile: (file: File) => void;
  // Board Editor
  fen: string;
  myColor: Color;
  editMode: boolean;
  onEditModeChange: (v: boolean) => void;
  editBrush: PieceCode | 'clear';
  onEditBrushChange: (brush: PieceCode | 'clear') => void;
  onSetCustomFen: (fen: string) => void;
  onResetStartPosition: () => void;
  onKingsOnlyPosition: () => void;
  onRotateBoard: () => void;
  // Telemetry
  telemetry: TelemetryEntry[];
  onClearTelemetry: () => void;
}

const WHITE_PIECES: PieceCode[] = ['wK', 'wQ', 'wR', 'wB', 'wN', 'wP'];
const BLACK_PIECES: PieceCode[] = ['bK', 'bQ', 'bR', 'bB', 'bN', 'bP'];

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  open,
  onClose,
  config,
  onConfigChange,
  onResetSlidersToBracket,
  smartOneTap,
  onSmartOneTapChange,
  autoQueen,
  onAutoQueenChange,
  autoApplyMyMove,
  onAutoApplyMyMoveChange,
  boardTheme,
  onBoardThemeChange,
  relayUrl,
  onRelayUrlChange,
  relayStatus,
  relayDetail,
  onRelayConnect,
  onRelayDisconnect,
  onOpenQrScanner,
  maiaVariant,
  onMaiaChange,
  workerHealth,
  onLoadLocalOnnxFile,
  fen,
  myColor,
  editMode,
  onEditModeChange,
  editBrush,
  onEditBrushChange,
  onSetCustomFen,
  onResetStartPosition,
  onKingsOnlyPosition,
  onRotateBoard,
  telemetry,
  onClearTelemetry,
}) => {
  const [activeTab, setActiveTab] = useState<DrawerTab>('engine');
  const [fenDraft, setFenDraft] = useState(fen);
  const [fenError, setFenError] = useState<string | null>(null);
  const [copiedFen, setCopiedFen] = useState(false);

  useEffect(() => {
    setFenDraft(fen);
    setFenError(null);
  }, [fen]);

  const stats = useMemo(() => computeTelemetryStats(telemetry), [telemetry]);

  const fenFields = useMemo(() => {
    const parts = fen.trim().split(/\s+/);
    return {
      placement: parts[0] ?? '',
      turn: (parts[1] === 'b' ? 'b' : 'w') as Color,
      castling: parts[2] ?? '-',
      ep: parts[3] ?? '-',
      halfmove: parts[4] ?? '0',
      fullmove: parts[5] ?? '1',
    };
  }, [fen]);

  const updateFenMeta = (nextTurn: Color, nextCastling: string) => {
    const normalizedCastling = nextCastling.length > 0 ? nextCastling : '-';
    const candidate = `${fenFields.placement} ${nextTurn} ${normalizedCastling} - ${fenFields.halfmove} ${fenFields.fullmove}`;
    const valid = validateFenStrict(candidate);
    if (valid.ok) {
      onSetCustomFen(valid.fen);
      setFenError(null);
    } else {
      setFenError(valid.error);
    }
  };

  const toggleCastlingFlag = (flag: 'K' | 'Q' | 'k' | 'q') => {
    const current = fenFields.castling === '-' ? '' : fenFields.castling;
    const has = current.includes(flag);
    const ordered = (['K', 'Q', 'k', 'q'] as const).filter((f) =>
      f === flag ? !has : current.includes(f)
    );
    updateFenMeta(fenFields.turn, ordered.join(''));
  };

  const handleApplyFenDraft = () => {
    const valid = validateFenStrict(fenDraft);
    if (!valid.ok) {
      setFenError(valid.error);
      return;
    }
    setFenError(null);
    onSetCustomFen(valid.fen);
  };

  const handleCopyFen = async () => {
    try {
      await navigator.clipboard.writeText(fen);
      setCopiedFen(true);
      setTimeout(() => setCopiedFen(false), 1500);
    } catch {
      // Clipboard fallback
    }
  };

  const handleExportBoth = () => {
    const { pgn, json } = buildExportBundle(telemetry, myColor, config);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    downloadTextFile(`ryanengine-${stamp}.pgn`, pgn, 'application/x-chess-pgn');
    setTimeout(() => {
      downloadTextFile(`ryanengine-telemetry-${stamp}.json`, json, 'application/json');
    }, 180);
  };

  if (!open) return null;

  const isConnected = relayStatus === 'connected';
  const preset = ELO_PRESETS[config.bracket];

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="settings-drawer"
        onClick={(e) => e.stopPropagation()}
        aria-label="Settings and Tools"
      >
        <div className="drawer-header">
          <div>
            <h2>Settings &amp; Tools</h2>
            <p className="drawer-subtitle">Engine tuning, LAN PC sync, board editor &amp; telemetry</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close drawer">
            <X size={20} />
          </button>
        </div>

        <div className="drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'engine'}
            className={`drawer-tab ${activeTab === 'engine' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('engine')}
          >
            <Sliders size={15} />
            Engine &amp; Sync
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'editor'}
            className={`drawer-tab ${activeTab === 'editor' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('editor')}
          >
            <Edit3 size={15} />
            Board Editor
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'telemetry'}
            className={`drawer-tab ${activeTab === 'telemetry' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('telemetry')}
          >
            <Activity size={15} />
            Telemetry ({telemetry.length})
          </button>
        </div>

        <div className="drawer-body">
          {/* ============== TAB 1: ENGINE & LAN SYNC ============== */}
          {activeTab === 'engine' && (
            <div className="drawer-section-stack">
              {/* Zero-Touch PC LAN Sync */}
              <section className="panel-card">
                <div className="panel-card__head">
                  <h3>Zero-Touch PC LAN Sync</h3>
                  <span className={`status-chip is-${relayStatus}`}>
                    {isConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
                    {relayStatus === 'connected'
                      ? 'Synced'
                      : relayStatus === 'connecting'
                      ? 'Connecting'
                      : relayStatus === 'reconnecting'
                      ? 'Reconnecting'
                      : 'Standalone'}
                  </span>
                </div>

                <div className="input-row">
                  <input
                    type="text"
                    className="text-input"
                    value={relayUrl}
                    onChange={(e) => onRelayUrlChange(e.target.value)}
                    placeholder="ws://192.168.1.50:8765"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btn-secondary icon-only"
                    onClick={onOpenQrScanner}
                    title="Scan terminal QR code"
                  >
                    <QrCode size={17} />
                  </button>
                </div>

                <div className="button-row">
                  {relayStatus === 'disconnected' ? (
                    <button
                      type="button"
                      className="btn-primary flex-1"
                      onClick={() => onRelayConnect(relayUrl)}
                    >
                      Connect to PC Relay
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-danger flex-1"
                      onClick={onRelayDisconnect}
                    >
                      Disconnect Relay
                    </button>
                  )}
                </div>

                {relayDetail && <p className="field-hint">{relayDetail}</p>}
                <p className="field-hint">
                  While Live Sync is connected, PC is the single source of truth—suggestions never
                  auto-mutate the board, and manual deviations cancel &amp; re-sync automatically.
                </p>
              </section>

              {/* Engine Mode & Opening Persona */}
              <section className="panel-card">
                <h3>Engine Mode</h3>
                <div className="segmented-control">
                  {(
                    [
                      { id: 'human-weighted', label: 'Human-Weighted' },
                      { id: 'pure-maia', label: 'Pure Maia' },
                      { id: 'max-stockfish', label: 'Max Stockfish' },
                    ] as Array<{ id: EngineMode; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`seg-btn ${config.mode === item.id ? 'is-active' : ''}`}
                      onClick={() => onConfigChange({ ...config, mode: item.id })}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <h3 className="mt-12">Maia-2 Model</h3>
                <div className="segmented-control">
                  {(['normal', 'rapid'] as const).map(variant => (
                    <button key={variant} type="button"
                      className={`seg-btn ${maiaVariant === variant ? 'is-active' : ''}`}
                      aria-pressed={maiaVariant === variant}
                      onClick={() => {
                        if (maiaVariant !== variant || workerHealth.maiaIsFallback) onMaiaChange(variant);
                      }}>
                      {variant === 'normal' ? 'Normal' : 'Rapid'}
                    </button>
                  ))}
                </div>
                <small role="status">
                  {!workerHealth.maiaReady ? 'Loading Maia…' : workerHealth.maiaIsFallback
                    ? 'Maia unavailable · tap to retry' : config.mode === 'max-stockfish'
                    ? 'Max Stockfish skips Maia' : maiaVariant ? 'Ready offline' : 'Using local file'}
                </small>

                <h3 className="mt-12">Opening Book Persona (Plies 1–10)</h3>
                <div className="segmented-control">
                  {(
                    [
                      { id: 'solid', label: 'Solid e4 / d4' },
                      { id: 'aggressive', label: 'Aggressive Tactical' },
                    ] as Array<{ id: OpeningPersona; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`seg-btn ${config.persona === item.id ? 'is-active' : ''}`}
                      onClick={() => onConfigChange({ ...config, persona: item.id })}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <h3 className="mt-12">Board Theme</h3>
                <div className="segmented-control">
                  {(
                    [
                      { id: 'chesscom-green', label: 'Chess.com Green' },
                      { id: 'slate-dark', label: 'Slate Dark' },
                    ] as Array<{ id: BoardTheme; label: string }>
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`seg-btn ${boardTheme === item.id ? 'is-active' : ''}`}
                      onClick={() => onBoardThemeChange(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </section>

              {/* Fine-Tune Sliders */}
              <section className="panel-card">
                <div className="panel-card__head">
                  <h3>Selection Sliders ({preset.label})</h3>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={onResetSlidersToBracket}
                  >
                    Reset defaults
                  </button>
                </div>

                <div className="slider-group">
                  <div className="slider-label">
                    <span>Min Human Prob (minP)</span>
                    <strong>{Math.round(config.minP * 100)}%</strong>
                  </div>
                  <input
                    type="range"
                    min={0.02}
                    max={0.25}
                    step={0.01}
                    value={config.minP}
                    onChange={(e) =>
                      onConfigChange({ ...config, minP: Number(e.target.value) })
                    }
                  />
                </div>

                <div className="slider-group">
                  <div className="slider-label">
                    <span>Max Guardrail Drop (maxCpDrop)</span>
                    <strong>{config.maxCpDrop} cp</strong>
                  </div>
                  <input
                    type="range"
                    min={15}
                    max={180}
                    step={5}
                    value={config.maxCpDrop}
                    onChange={(e) =>
                      onConfigChange({ ...config, maxCpDrop: Number(e.target.value) })
                    }
                  />
                </div>

                <div className="slider-group">
                  <div className="slider-label">
                    <span>Softmax Temperature</span>
                    <strong>{config.temperature.toFixed(2)}</strong>
                  </div>
                  <input
                    type="range"
                    min={0.2}
                    max={1.4}
                    step={0.05}
                    value={config.temperature}
                    onChange={(e) =>
                      onConfigChange({ ...config, temperature: Number(e.target.value) })
                    }
                  />
                </div>

                <div className="meta-pills">
                  <span>SelfElo {config.selfElo}</span>
                  <span>OppoElo {config.oppoElo}</span>
                  <span>{config.lowTimeMode ? 'SF 60ms · PV5' : 'SF 220ms · PV6'}</span>
                </div>
              </section>

              {/* Blitz Touch Preferences */}
              <section className="panel-card">
                <h3>Blitz Input &amp; Standalone Behavior</h3>

                <label className="toggle-row">
                  <div>
                    <strong>Smart One-Tap Move</strong>
                    <span>Tap any target square when only one legal piece can reach it</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={smartOneTap}
                    onChange={(e) => onSmartOneTapChange(e.target.checked)}
                  />
                </label>

                <label className="toggle-row">
                  <div>
                    <strong>Auto-Queen Promotion</strong>
                    <span>Promote pawns to Queen immediately during fast blitz</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={autoQueen}
                    onChange={(e) => onAutoQueenChange(e.target.checked)}
                  />
                </label>

                <label className={`toggle-row ${isConnected ? 'is-muted' : ''}`}>
                  <div>
                    <strong>Auto-Apply My Move (Standalone Mode)</strong>
                    <span>
                      {isConnected
                        ? 'Disabled automatically while Live PC Sync is active'
                        : 'Opponent-Only Tap Mode: advances your suggested move automatically'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={autoApplyMyMove}
                    disabled={isConnected}
                    onChange={(e) => onAutoApplyMyMoveChange(e.target.checked)}
                  />
                </label>
              </section>

              {/* Offline Worker Status & Local ONNX Loader */}
              <section className="panel-card">
                <div className="panel-card__head">
                  <h3>Offline Worker &amp; Model Status</h3>
                  <label className="btn-secondary btn-sm file-pick-label">
                    <FolderOpen size={14} />
                    <span>Load .onnx</span>
                    <input
                      type="file"
                      accept=".onnx"
                      disabled={!workerHealth.maiaReady}
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) {
                          onLoadLocalOnnxFile(file);
                          e.target.value = '';
                        }
                      }}
                    />
                  </label>
                </div>
                <div className="health-list">
                  <div className="health-row">
                    <span>Maia-2 Policy Worker</span>
                    <strong className={workerHealth.maiaIsFallback ? 'text-amber' : 'text-emerald'}>
                      {workerHealth.maiaReady ? workerHealth.maiaModelName : 'Warming up...'}
                    </strong>
                  </div>
                  <div className="health-row">
                    <span>Model Source</span>
                    <strong>{workerHealth.maiaDiagnostics.loadedFrom ?? 'Not loaded'}</strong>
                  </div>
                  {workerHealth.maiaDiagnostics.modelBytes !== null && (
                    <div className="health-row">
                      <span>Model Size / Load Time</span>
                      <strong>
                        {(workerHealth.maiaDiagnostics.modelBytes / (1024 * 1024)).toFixed(1)} MB
                        {workerHealth.maiaDiagnostics.loadMs !== null
                          ? ` · ${workerHealth.maiaDiagnostics.loadMs}ms`
                          : ''}
                      </strong>
                    </div>
                  )}
                  <div className="health-row">
                    <span>Stockfish Lite-Single WASM</span>
                    <strong className={workerHealth.stockfishReady ? 'text-emerald' : 'text-amber'}>
                      {workerHealth.stockfishReady ? 'Warm & Ready' : 'Warming up...'}
                    </strong>
                  </div>
                </div>
                {workerHealth.maiaWarning && (
                  <div className="alert-box is-error mt-8">{workerHealth.maiaWarning}</div>
                )}
                {workerHealth.stockfishError && (
                  <div className="alert-box is-error mt-8">{workerHealth.stockfishError}</div>
                )}
              </section>
            </div>
          )}

          {/* ============== TAB 2: BOARD EDITOR ============== */}
          {activeTab === 'editor' && (
            <div className="drawer-section-stack">
              <section className="panel-card">
                <div className="panel-card__head">
                  <h3>Board Placement Editor</h3>
                  <button
                    type="button"
                    className={`pill-toggle ${editMode ? 'is-active' : ''}`}
                    onClick={() => onEditModeChange(!editMode)}
                  >
                    {editMode ? 'Editing Board: ON' : 'Enable Tap-to-Place'}
                  </button>
                </div>
                <p className="field-hint">
                  Turn on Tap-to-Place, choose a piece (or Clear X) below, then tap squares on the
                  board. Close the drawer while editing if needed on mobile.
                </p>

                <div className="piece-palette">
                  {WHITE_PIECES.map((code) => (
                    <button
                      key={code}
                      type="button"
                      className={`palette-btn ${editBrush === code ? 'is-active' : ''}`}
                      onClick={() => {
                        onEditBrushChange(code);
                        if (!editMode) onEditModeChange(true);
                      }}
                      title={code}
                    >
                      <ChessPieceSvg code={code} className="palette-piece" />
                    </button>
                  ))}
                  {BLACK_PIECES.map((code) => (
                    <button
                      key={code}
                      type="button"
                      className={`palette-btn ${editBrush === code ? 'is-active' : ''}`}
                      onClick={() => {
                        onEditBrushChange(code);
                        if (!editMode) onEditModeChange(true);
                      }}
                      title={code}
                    >
                      <ChessPieceSvg code={code} className="palette-piece" />
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`palette-btn is-clear ${editBrush === 'clear' ? 'is-active' : ''}`}
                    onClick={() => {
                      onEditBrushChange('clear');
                      if (!editMode) onEditModeChange(true);
                    }}
                    title="Clear square"
                  >
                    <X size={18} />
                    <span>Clear</span>
                  </button>
                </div>

                <div className="button-grid-3 mt-12">
                  <button type="button" className="btn-secondary" onClick={onResetStartPosition}>
                    Reset
                  </button>
                  <button type="button" className="btn-secondary" onClick={onKingsOnlyPosition}>
                    Kings only
                  </button>
                  <button type="button" className="btn-secondary" onClick={onRotateBoard}>
                    <RotateCw size={14} /> Rotate
                  </button>
                </div>
              </section>

              <section className="panel-card">
                <h3>Side to Move &amp; Castling Rights</h3>
                <div className="segmented-control">
                  <button
                    type="button"
                    className={`seg-btn ${fenFields.turn === 'w' ? 'is-active' : ''}`}
                    onClick={() => updateFenMeta('w', fenFields.castling)}
                  >
                    White to Move
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${fenFields.turn === 'b' ? 'is-active' : ''}`}
                    onClick={() => updateFenMeta('b', fenFields.castling)}
                  >
                    Black to Move
                  </button>
                </div>

                <div className="castling-grid mt-12">
                  {(
                    [
                      { flag: 'K', label: 'White O-O (K)' },
                      { flag: 'Q', label: 'White O-O-O (Q)' },
                      { flag: 'k', label: 'Black O-O (k)' },
                      { flag: 'q', label: 'Black O-O-O (q)' },
                    ] as const
                  ).map((item) => (
                    <label key={item.flag} className="check-chip">
                      <input
                        type="checkbox"
                        checked={fenFields.castling.includes(item.flag)}
                        onChange={() => toggleCastlingFlag(item.flag)}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
              </section>

              <section className="panel-card">
                <h3>Current FEN</h3>
                <textarea
                  className="fen-textarea"
                  rows={2}
                  value={fenDraft}
                  onChange={(e) => setFenDraft(e.target.value)}
                  spellCheck={false}
                />
                {fenError && <div className="alert-box is-error mt-8">{fenError}</div>}
                <div className="button-row mt-8">
                  <button type="button" className="btn-primary flex-1" onClick={handleApplyFenDraft}>
                    Edit / Apply FEN
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => void handleCopyFen()}>
                    {copiedFen ? <Check size={15} /> : <Copy size={15} />}
                    {copiedFen ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </section>
            </div>
          )}

          {/* ============== TAB 3: DIAGNOSTICS & TELEMETRY ============== */}
          {activeTab === 'telemetry' && (
            <div className="drawer-section-stack">
              <section className="panel-card">
                <div className="panel-card__head">
                  <h3>Session Averages</h3>
                  <div className="inline-actions">
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      onClick={handleExportBoth}
                      disabled={telemetry.length === 0}
                    >
                      <Download size={14} /> Export PGN + JSON
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-sm icon-only"
                      onClick={onClearTelemetry}
                      disabled={telemetry.length === 0}
                      title="Clear telemetry log"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                <div className="stats-grid">
                  <div className="stat-tile">
                    <span>Avg CPL</span>
                    <strong>{stats.avgCpl !== null ? `${stats.avgCpl.toFixed(1)}` : '—'}</strong>
                  </div>
                  <div className="stat-tile">
                    <span>Avg Human %</span>
                    <strong>
                      {stats.avgMaiaProb !== null ? `${Math.round(stats.avgMaiaProb * 100)}%` : '—'}
                    </strong>
                  </div>
                  <div className="stat-tile">
                    <span>Avg Pace</span>
                    <strong>
                      {stats.avgThinkMs !== null ? `${(stats.avgThinkMs / 1000).toFixed(1)}s` : '—'}
                    </strong>
                  </div>
                  <div className="stat-tile">
                    <span>Book / Punish</span>
                    <strong>
                      {stats.bookMoves} / {stats.punisherSaves}
                    </strong>
                  </div>
                </div>
              </section>

              <section className="panel-card">
                <h3>Model Load Diagnostics</h3>
                <div className="health-list">
                  <div className="health-row">
                    <span>Status</span>
                    <strong className={workerHealth.maiaIsFallback ? 'text-amber' : 'text-emerald'}>
                      {workerHealth.maiaReady
                        ? workerHealth.maiaIsFallback
                          ? 'Maia Missing · SF-Human'
                          : 'Maia ON'
                        : 'Loading...'}
                    </strong>
                  </div>
                  <div className="health-row">
                    <span>Loaded From</span>
                    <strong>{workerHealth.maiaDiagnostics.loadedFrom ?? 'None'}</strong>
                  </div>
                  <div className="health-row">
                    <span>WASM / Model Bytes</span>
                    <strong>
                      {workerHealth.maiaDiagnostics.wasmBytes
                        ? `${(workerHealth.maiaDiagnostics.wasmBytes / (1024 * 1024)).toFixed(1)} MB`
                        : '—'}{' '}
                      /{' '}
                      {workerHealth.maiaDiagnostics.modelBytes
                        ? `${(workerHealth.maiaDiagnostics.modelBytes / (1024 * 1024)).toFixed(1)} MB`
                        : '—'}
                    </strong>
                  </div>
                </div>
                {workerHealth.maiaDiagnostics.errorDetail && (
                  <div className="alert-box is-error mt-8">
                    {workerHealth.maiaDiagnostics.errorDetail}
                  </div>
                )}
              </section>

              <section className="panel-card">
                <h3>Per-Move Diagnostic Log</h3>
                {telemetry.length === 0 ? (
                  <p className="field-hint">
                    Moves played in this session will appear here with FEN, Maia Human %, Stockfish
                    Eval, CPL, top 3 candidates, and simulated think time.
                  </p>
                ) : (
                  <div className="telemetry-list">
                    {[...telemetry].reverse().map((entry) => {
                      const evalStr =
                        entry.evalWhiteMate !== null
                          ? `M${entry.evalWhiteMate}`
                          : entry.evalWhiteCp !== null
                          ? `${entry.evalWhiteCp >= 0 ? '+' : ''}${(entry.evalWhiteCp / 100).toFixed(2)}`
                          : '—';
                      return (
                        <div key={entry.id} className="telemetry-row">
                          <div className="telemetry-row__top">
                            <span className="telemetry-move">
                              {entry.moveNumber}
                              {entry.side === 'w' ? '.' : '...'} {entry.san}
                            </span>
                            <span className="telemetry-source">{entry.source}</span>
                            <span className="telemetry-metrics">
                              {entry.maiaProb !== null && entry.reason !== 'sf-human-fallback' && (
                                <span>Human {Math.round(entry.maiaProb * 100)}%</span>
                              )}
                              <span>Eval {evalStr}</span>
                              {entry.cpl !== null && <span>CPL {entry.cpl}</span>}
                              {entry.simulatedThinkMs !== null && (
                                <span>{(entry.simulatedThinkMs / 1000).toFixed(1)}s</span>
                              )}
                            </span>
                          </div>
                          {entry.topCandidates.length > 0 && (
                            <div className="telemetry-candidates">
                              Top 3:{' '}
                              {entry.topCandidates
                                .map(
                                  (c) =>
                                    `${c.san} (${
                                      entry.reason === 'sf-human-fallback'
                                        ? `${Math.round(c.weight * 100)}%w`
                                        : `${Math.round(c.maiaProb * 100)}%`
                                    } / ${
                                      c.mate !== null
                                        ? `M${c.mate}`
                                        : `${c.moverCp >= 0 ? '+' : ''}${(c.moverCp / 100).toFixed(2)}`
                                    }, Δ${c.cpDrop})`
                                )
                                .join(' · ')}
                            </div>
                          )}
                          <div className="telemetry-fen">{entry.fenAfter}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
