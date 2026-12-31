import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Compass,
  Lightbulb,
  Loader2,
  Play,
  RotateCcw,
  Shield,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import {
  explainMove,
  selectKeyMoveIndices,
  STARTING_FEN,
  type Color,
  type CompletedGameRecord,
  type PlySnapshot,
  type RyanEngineController,
} from '../engine';
import {
  analyzeMissingPliesForReview,
  saveCompletedGame,
  type ReviewBackfillProgress,
} from '../services/gameReviewStorage';
import { ChessBoard, type BoardTheme, type ReviewBoardArrows } from './ChessBoard';
import { usePresence } from './usePresence';

interface GameReviewDrawerProps {
  open: boolean;
  onClose: () => void;
  currentGame: CompletedGameRecord | null;
  savedGames: CompletedGameRecord[];
  onSavedGamesUpdate: (games: CompletedGameRecord[]) => void;
  onUpdateCurrentGamePlies?: (plies: PlySnapshot[]) => void;
  initialPlyIndex?: number | null;
  orientation: Color;
  boardTheme: BoardTheme;
  fast: boolean;
  engineController: RyanEngineController | null;
}

export const GameReviewDrawer: React.FC<GameReviewDrawerProps> = ({
  open,
  onClose,
  currentGame,
  savedGames,
  onSavedGamesUpdate,
  onUpdateCurrentGamePlies,
  initialPlyIndex = null,
  orientation,
  boardTheme,
  fast,
  engineController,
}) => {
  const [selectedGameId, setSelectedGameId] = useState<string>('current');
  const [workingPlies, setWorkingPlies] = useState<PlySnapshot[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [followUpStep, setFollowUpStep] = useState<number>(0);
  const [showThreatArrow, setShowThreatArrow] = useState<boolean>(true);
  const [reviewOrientation, setReviewOrientation] = useState<Color>(orientation);
  const [progress, setProgress] = useState<ReviewBackfillProgress>({
    completed: 0,
    total: 0,
    active: false,
  });

  const activeListItemRef = useRef<HTMLButtonElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const availableGames = useMemo(() => {
    const list: Array<{ id: string; label: string; record: CompletedGameRecord }> = [];
    if (currentGame && currentGame.plies.length > 0) {
      list.push({
        id: 'current',
        label: `Current Game (${currentGame.plies.length} plies)`,
        record: currentGame,
      });
    }
    for (const saved of savedGames) {
      if (currentGame && saved.id === currentGame.id) continue;
      const timeStr = new Date(saved.completedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      list.push({
        id: saved.id,
        label: `${saved.resultLabel} · ${saved.plies.length} plies (${timeStr})`,
        record: saved,
      });
    }
    return list;
  }, [currentGame, savedGames]);

  const activeGame = useMemo(() => {
    const found = availableGames.find((g) => g.id === selectedGameId);
    return found ?? availableGames[0] ?? null;
  }, [availableGames, selectedGameId]);

  // Reset selected game & move index whenever drawer opens
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setReviewOrientation(orientation);
    const defaultId =
      currentGame && currentGame.plies.length > 0
        ? 'current'
        : availableGames[0]?.id ?? 'current';
    setSelectedGameId(defaultId);
    const sourceRecord =
      defaultId === 'current' ? currentGame : availableGames[0]?.record ?? null;
    const plies = sourceRecord?.plies ?? [];
    setWorkingPlies(plies);
    const startIdx =
      initialPlyIndex !== null && initialPlyIndex >= 0 && initialPlyIndex < plies.length
        ? initialPlyIndex
        : Math.max(0, plies.length - 1);
    setSelectedIdx(startIdx);
    setFollowUpStep(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPlyIndex]);

  // Sync workingPlies when user switches between Current Game and a Saved Game
  useEffect(() => {
    if (!open || !activeGame) return;
    const plies = activeGame.record.plies;
    setWorkingPlies(plies);
    setSelectedIdx((prev) =>
      prev >= 0 && prev < plies.length ? prev : Math.max(0, plies.length - 1)
    );
    setFollowUpStep(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGame?.id, open]);

  // Run fast background Stockfish pass over any missing PVs / threats whenever drawer opens or game changes
  useEffect(() => {
    if (!open || !activeGame || !engineController) return;
    const record = activeGame.record;
    if (record.plies.length === 0) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    let cancelled = false;
    void analyzeMissingPliesForReview(record.plies, engineController, {
      signal: ac.signal,
      onProgress: (prog, updated) => {
        if (cancelled) return;
        setProgress(prog);
        setWorkingPlies(updated);
      },
    })
      .then((finalPlies) => {
        if (cancelled || ac.signal.aborted) return;
        setWorkingPlies(finalPlies);
        if (activeGame.id === 'current') {
          onUpdateCurrentGamePlies?.(finalPlies);
        }
        const saved = saveCompletedGame({
          ...record,
          plies: finalPlies,
        });
        onSavedGamesUpdate(saved);
      })
      .catch(() => {
        if (!cancelled) {
          setProgress((p) => ({ ...p, active: false }));
        }
      });

    return () => {
      cancelled = true;
      ac.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeGame?.id, engineController]);

  // Reset follow-up stepper whenever the reviewed move changes
  useEffect(() => {
    setFollowUpStep(0);
  }, [selectedIdx]);

  // Scroll active move chip into view cleanly
  useEffect(() => {
    activeListItemRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selectedIdx]);

  // Keyboard navigation: Left/Right arrows step moves, Escape closes drawer
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        setSelectedIdx((i) => Math.min(Math.max(0, workingPlies.length - 1), i + 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, workingPlies.length]);

  const keyMoveIndices = useMemo(() => selectKeyMoveIndices(workingPlies, 5), [workingPlies]);
  const keyMoveSet = useMemo(() => new Set(keyMoveIndices), [keyMoveIndices]);

  const activePly = workingPlies[selectedIdx] ?? null;

  const explanation = useMemo(() => {
    if (!activePly) return null;
    return explainMove(activePly);
  }, [activePly]);

  // Group moves into full-move pairs for clean display
  const moveRows = useMemo(() => {
    const rows: Array<{
      number: number;
      w?: { ply: PlySnapshot; index: number };
      b?: { ply: PlySnapshot; index: number };
    }> = [];
    for (let i = 0; i < workingPlies.length; i++) {
      const ply = workingPlies[i];
      const prev = rows[rows.length - 1];
      if (ply.side === 'b' && prev && prev.number === ply.moveNumber && !prev.b) {
        prev.b = { ply, index: i };
      } else {
        rows.push({
          number: ply.moveNumber,
          [ply.side]: { ply, index: i },
        });
      }
    }
    return rows;
  }, [workingPlies]);

  if (!usePresence(open)) return null;

  const maxFollowUpSteps = Math.min(3, explanation?.followUpSteps.length ?? 0);
  const activeStepData =
    followUpStep > 0 && explanation
      ? explanation.followUpSteps[followUpStep - 1] ?? null
      : null;

  const boardFen = activeStepData
    ? activeStepData.fenAfter
    : activePly
    ? activePly.fenAfter
    : STARTING_FEN;

  const boardLastMove = activeStepData
    ? { from: activeStepData.from, to: activeStepData.to }
    : activePly
    ? { from: activePly.uci.slice(0, 2), to: activePly.uci.slice(2, 4) }
    : null;

  const reviewArrows: ReviewBoardArrows | null = explanation
    ? followUpStep > 0
      ? {
          played: null,
          followUp: explanation.followUpSteps[followUpStep] ?? activeStepData,
          threat: null,
        }
      : {
          played: explanation.playedArrow,
          followUp: explanation.followUpArrows[0] ?? null,
          threat: showThreatArrow ? explanation.threatArrow : null,
        }
    : null;

  const handleJumpNextKeyMove = () => {
    if (keyMoveIndices.length === 0) return;
    const next = keyMoveIndices.find((idx) => idx > selectedIdx) ?? keyMoveIndices[0];
    setSelectedIdx(next);
  };

  const currentKeyOrdinal = keyMoveIndices.indexOf(selectedIdx);

  return (
    <div
      className="review-backdrop"
      data-open={open}
      inert={!open}
      onClick={onClose}
    >
      <section
        className="review-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Post-Game Move Explainer and Follow-Up Analyzer"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="review-header">
          <div className="review-header__title">
            <Sparkles size={18} className="text-emerald" />
            <div>
              <h2>Post-Game Review &amp; Explainer</h2>
              <p className="review-subtitle">
                {activeGame?.record.resultLabel || 'Click any move to see why it was played'}
              </p>
            </div>
          </div>

          <div className="review-header__right">
            {progress.active && progress.total > 0 && (
              <div className="review-progress-pill" role="status" aria-live="polite">
                <Loader2 size={13} className="spin-icon" />
                <span>
                  Analyzing {progress.completed}/{progress.total}…
                </span>
              </div>
            )}

            {availableGames.length > 1 && (
              <select
                className="review-game-select"
                aria-label="Choose saved game to review"
                value={activeGame?.id ?? 'current'}
                onChange={(e) => setSelectedGameId(e.target.value)}
              >
                {availableGames.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="Close Post-Game Review"
            >
              <X size={18} />
            </button>
          </div>
        </header>

        {progress.active && progress.total > 0 && (
          <div className="review-progress-track">
            <div
              className="review-progress-fill"
              style={{
                width: `${Math.max(4, Math.round((progress.completed / progress.total) * 100))}%`,
              }}
            />
          </div>
        )}

        {workingPlies.length === 0 ? (
          <div className="review-empty">
            <Sparkles size={28} className="text-emerald" />
            <h3>No moves recorded yet</h3>
            <p>
              Play a game in Standalone or Live Sync mode, then open Review anytime to walk through
              each move’s idea, prevented threats, and follow-up plan.
            </p>
          </div>
        ) : (
          <div className="review-body">
            {/* LEFT COLUMN: INTERACTIVE BOARD + ARROWS + NAVIGATION */}
            <div className="review-board-col">
              <div className="review-board-wrap">
                <ChessBoard
                  fen={boardFen}
                  orientation={reviewOrientation}
                  boardTheme={boardTheme}
                  suggestion={null}
                  reviewArrows={reviewArrows}
                  lastMove={boardLastMove}
                  smartOneTap={false}
                  fast={fast}
                  autoQueen={true}
                  disabled={true}
                  editMode={false}
                  editBrush="wQ"
                  onEditSquare={() => undefined}
                  onUserMove={() => undefined}
                />
              </div>

              {/* Arrow Legend & Threat Toggle */}
              <div className="review-legend-bar">
                <div className="review-legend-items">
                  <span className="legend-dot is-played">Played</span>
                  <span className="legend-dot is-followup">Follow-Up</span>
                  {explanation?.threatArrow && (
                    <button
                      type="button"
                      className={`threat-toggle-btn ${showThreatArrow ? 'is-on' : ''}`}
                      onClick={() => setShowThreatArrow((v) => !v)}
                      aria-pressed={showThreatArrow}
                    >
                      <span className="threat-swatch" />
                      <span>Stopped Threat</span>
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="review-mini-btn"
                  onClick={() => setReviewOrientation((o) => (o === 'w' ? 'b' : 'w'))}
                  title="Flip review board"
                >
                  Flip
                </button>
              </div>

              {/* Stepper Controls & Jump to Key Move */}
              <div className="review-nav-bar">
                <div className="review-nav-group">
                  <button
                    type="button"
                    className="review-nav-btn"
                    onClick={() => setSelectedIdx(0)}
                    disabled={selectedIdx <= 0}
                    aria-label="First move"
                    title="First move"
                  >
                    <ChevronsLeft size={16} />
                  </button>
                  <button
                    type="button"
                    className="review-nav-btn"
                    onClick={() => setSelectedIdx((i) => Math.max(0, i - 1))}
                    disabled={selectedIdx <= 0}
                    aria-label="Previous move"
                    title="Previous move (Left arrow)"
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <span className="review-ply-counter">
                    {selectedIdx + 1} / {workingPlies.length}
                  </span>
                  <button
                    type="button"
                    className="review-nav-btn"
                    onClick={() =>
                      setSelectedIdx((i) => Math.min(workingPlies.length - 1, i + 1))
                    }
                    disabled={selectedIdx >= workingPlies.length - 1}
                    aria-label="Next move"
                    title="Next move (Right arrow)"
                  >
                    <ChevronRight size={16} />
                  </button>
                  <button
                    type="button"
                    className="review-nav-btn"
                    onClick={() => setSelectedIdx(workingPlies.length - 1)}
                    disabled={selectedIdx >= workingPlies.length - 1}
                    aria-label="Last move"
                    title="Last move"
                  >
                    <ChevronsRight size={16} />
                  </button>
                </div>

                {keyMoveIndices.length > 0 && (
                  <button
                    type="button"
                    className="review-key-jump-btn"
                    onClick={handleJumpNextKeyMove}
                    title="Jump to next critical key move"
                  >
                    <Star size={14} />
                    <span>
                      Next Key Move
                      {currentKeyOrdinal >= 0
                        ? ` (${currentKeyOrdinal + 1}/${keyMoveIndices.length})`
                        : ` (${keyMoveIndices.length})`}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: 3-PART EXPLANATION CARD + INTERACTIVE MOVE LIST */}
            <div className="review-info-col">
              {activePly && explanation && (
                <div className="explain-card">
                  <div className="explain-card__head">
                    <div className="explain-card__move">
                      <span className={`move-side-dot is-${activePly.side}`} aria-hidden="true" />
                      <strong>
                        {activePly.moveNumber}
                        {activePly.side === 'w' ? '.' : '...'} {activePly.san}
                      </strong>
                      <span className={`side-label-pill is-${activePly.side}`}>
                        {activePly.side === 'w' ? 'White' : 'Black'}
                      </span>
                      {keyMoveSet.has(selectedIdx) && (
                        <span className="key-move-badge">
                          <Star size={11} /> Key Move
                        </span>
                      )}
                    </div>
                    <div className="explain-motif-chips">
                      {explanation.motifs.slice(0, 3).map((motif) => (
                        <span key={motif} className="motif-chip">
                          {motif}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Part 1: Why it was played */}
                  <div className="explain-section">
                    <div className="explain-section__label">
                      <Lightbulb size={14} className="text-emerald" />
                      <span>Why it was played</span>
                    </div>
                    <p className="explain-section__text">{explanation.idea}</p>
                  </div>

                  {/* Part 2: What threat it stopped */}
                  <div className="explain-section">
                    <div className="explain-section__label">
                      <Shield size={14} className={explanation.stopped ? 'text-rose' : 'text-muted'} />
                      <span>What it stopped</span>
                    </div>
                    <p
                      className={`explain-section__text ${
                        explanation.stopped ? '' : 'is-muted'
                      }`}
                    >
                      {explanation.stopped ??
                        'No urgent threat on the board — free to carry out your own plan.'}
                    </p>
                  </div>

                  {/* Part 3: Next 2-3 Move Follow-Up Plan + Mini-Stepper */}
                  <div className="explain-section">
                    <div className="explain-section__label">
                      <Compass size={14} className="text-sky" />
                      <span>Follow-up plan</span>
                    </div>
                    <p className="explain-section__text">{explanation.followUp}</p>

                    {maxFollowUpSteps > 0 && (
                      <div className="followup-stepper">
                        <button
                          type="button"
                          className="followup-step-btn"
                          onClick={() =>
                            setFollowUpStep((s) => (s < maxFollowUpSteps ? s + 1 : 0))
                          }
                        >
                          <Play size={12} />
                          <span>
                            {followUpStep === 0
                              ? 'Show Follow-Up'
                              : followUpStep < maxFollowUpSteps
                              ? `Next Step (${followUpStep}/${maxFollowUpSteps})`
                              : `End of Line (${followUpStep}/${maxFollowUpSteps})`}
                          </span>
                        </button>

                        {followUpStep > 0 && (
                          <button
                            type="button"
                            className="followup-reset-btn"
                            onClick={() => setFollowUpStep(0)}
                          >
                            <RotateCcw size={12} />
                            <span>Snap Back</span>
                          </button>
                        )}

                        <div className="followup-pills">
                          {explanation.followUpSteps.slice(0, 3).map((step, idx) => (
                            <button
                              key={`${step.uci}-${idx}`}
                              type="button"
                              className={`followup-pill is-side-${step.side} ${
                                followUpStep === idx + 1 ? 'is-active' : ''
                              }`}
                              onClick={() => setFollowUpStep(idx + 1)}
                            >
                              <i className={`move-side-dot is-${step.side}`} aria-hidden="true" />
                              <span>{step.side === 'b' ? `...${step.san}` : step.san}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Clickable Move List with Key Move Badges */}
              <div className="review-moves-panel">
                <div className="review-moves-head">
                  <span>Game Moves</span>
                  <span className="review-moves-hint">
                    Click any move or use ← / → keys
                  </span>
                </div>
                <div className="review-moves-colhead" aria-hidden="true">
                  <span className="review-move-num">#</span>
                  <span className="move-col-side is-side-w">
                    <i className="move-side-dot is-w" />
                    <span>White</span>
                    {activeGame?.record.myColor === 'w' && <em className="move-you-tag">You</em>}
                  </span>
                  <span className="move-col-side is-side-b">
                    <i className="move-side-dot is-b" />
                    <span>Black</span>
                    {activeGame?.record.myColor === 'b' && <em className="move-you-tag">You</em>}
                  </span>
                </div>
                <div className="review-moves-grid">
                  {moveRows.map((row) => (
                    <div key={row.number} className="review-move-row">
                      <span className="review-move-num">{row.number}.</span>
                      {(['w', 'b'] as const).map((side) => {
                        const cell = row[side];
                        if (!cell) {
                          return <span key={side} className="review-move-empty" />;
                        }
                        const isActive = cell.index === selectedIdx;
                        const isKey = keyMoveSet.has(cell.index);
                        return (
                          <button
                            key={side}
                            ref={isActive ? activeListItemRef : undefined}
                            type="button"
                            className={`review-move-btn is-side-${side} ${isActive ? 'is-active' : ''} ${
                              isKey ? 'is-key' : ''
                            }`}
                            onClick={() => setSelectedIdx(cell.index)}
                            title={`${side === 'w' ? 'White' : 'Black'} move ${row.number}${
                              side === 'w' ? '.' : '...'
                            } ${cell.ply.san}`}
                          >
                            <span className="review-move-btn__san">
                              <i className={`move-side-dot is-${side}`} aria-hidden="true" />
                              <span>{cell.ply.san}</span>
                            </span>
                            {isKey && (
                              <Star
                                size={11}
                                className="review-move-star"
                                aria-label="Key move"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
