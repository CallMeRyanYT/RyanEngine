export type Color = 'w' | 'b';

export type EloBracketId = 'under-1000' | '1000-plus';

export type EngineMode = 'human-weighted' | 'pure-maia' | 'max-stockfish';

export type OpeningPersona = 'solid' | 'aggressive';

export type HumanImperfectionLevel = 'off' | 'subtle' | 'natural' | 'relaxed';

export interface EloPreset {
  id: EloBracketId;
  label: string;
  shortLabel: string;
  description: string;
  selfElo: number;
  oppoElo: number;
  minP: number;
  maxCpDrop: number;
  temperature: number;
  /** Max consecutive non-forced SF #1 moves before applying 0.25x streak-breaker penalty */
  streakCap: number;
  /** Max consecutive non-forced SF Top-3 moves before boosting safe Maia-plausible #4-#7 moves */
  top3StreakCap: number;
  /** Probability of choosing natural #2/#3 human move in a critical position (50-165cp gap) */
  criticalMissChance: number;
  /** Probability of injecting a safe budgeted minor mistake (100-maxMinorMistakeCp) after cooldown */
  minorMistakeChance: number;
  /** Hard ceiling for budgeted minor mistakes (<= 175 cp) */
  maxMinorMistakeCp: number;
  /** Max cpDrop allowed during Advantage Relaxation ("Human Cruise Control") */
  cruiseDropMax: number;
  /** Minimum bestMoverCp required to enter Human Cruise Control (+220 or +250) */
  cruiseMinBestCp: number;
  /** Minimum candidateMoverCp floor preserved during Human Cruise Control (+120 or +150) */
  cruiseFloorCp: number;
}

export type SafeBlunderBudget = 1 | 2;

export type MatchOutcome = 'normal' | 'close-loss' | 'full-loss';
export type MateHorizon = 'auto' | 2 | 3;
export type MatchPhase = 'off' | 'opening' | 'drifting' | 'fighting-down' | 'giving-edge' | 'trading-down';

export interface EngineConfig {
  bracket: EloBracketId;
  mode: EngineMode;
  persona: OpeningPersona;
  lowTimeMode: boolean;
  imperfectionLevel: HumanImperfectionLevel;
  /** Toggleable Safe Blunder Switch (Human-Weighted mode ONLY; OFF by default) */
  safeBlundersEnabled: boolean;
  /** Max intentional non-game-losing blunders per batch (1 or 2) */
  safeBlunderBudget: SafeBlunderBudget;
  matchOutcome: MatchOutcome;
  humanMateVision: boolean;
  mateHorizon: MateHorizon;
  selfElo: number;
  oppoElo: number;
  minP: number;
  maxCpDrop: number;
  temperature: number;
  streakCap: number;
  top3StreakCap?: number;
  criticalMissChance: number;
  minorMistakeChance: number;
  maxMinorMistakeCp: number;
  cruiseDropMax: number;
  cruiseMinBestCp: number;
  cruiseFloorCp: number;
}

export interface GameImperfectionState {
  minorMistakesMade: number;
  movesSinceLastMistake: number;
  consecutiveTop1Streak: number;
  consecutiveTop3Streak?: number;
  /** Consecutive non-forced, non-book, non-recapture moves with cpl <= 10 */
  consecutiveZeroCpl?: number;
  /** Non-book, non-forced, non-recapture, non-mate scored engine plies for rolling Top-1/Top-3 & ACPL governor */
  scoredPlies?: number;
  /** Top-1 hits within `scoredPlies` */
  top1Hits?: number;
  /** Top-3 hits within `scoredPlies` */
  top3Hits?: number;
  /** Cumulative CPL across `scoredPlies` */
  cumulativeCpl?: number;
  /** Hysteresis flag for Rolling Top-3 & CPL Smoothness Governor */
  governorActive?: boolean;
  safeBlundersMade: number;
  movesSinceLastBlunder: number;
  armedBlunder: boolean;
  closeLossSlipsMade?: number;
  movesSinceCloseLossSlip?: number;
  engineMovesPlayed: number;
  totalCpl: number;
  avgCPL: number;
  criticalPositionsSeen: number;
  criticalTopHits: number;
  sfTop1Matches: number;
  sfTop3Matches: number;
}

export interface PolicyMove {
  uci: string;
  san: string;
  probability: number;
}

export interface HumanPolicyResult {
  moves: PolicyMove[];
  winProbability: number;
  modelName: string;
  isFallback: boolean;
  inferenceMs: number;
  warning?: string;
}

/**
 * Abstract human-policy interface so Maia-2 can be seamlessly swapped
 * for Maia-3 or any custom ONNX model without modifying selection logic.
 */
export interface IHumanPolicyModel {
  readonly name: string;
  readonly isFallback: boolean;
  isReady(): boolean;
  warmup(): Promise<void>;
  predict(fen: string, selfElo: number, oppoElo: number): Promise<HumanPolicyResult>;
  dispose?(): Promise<void> | void;
}

export interface UciCandidateLine {
  multipv: number;
  uci: string;
  san?: string;
  /**
   * Score STRICTLY from the side-to-move's perspective (moverCp):
   * - Positive = good for whoever is currently to move (White if turn='w', Black if turn='b')
   * - mate +N = +100000 - N
   * - mate -N = -100000 + |N|
   */
  moverCp: number;
  /** Positive = current mover mates in N; negative = current mover gets mated in |N|; null = non-mate */
  mate: number | null;
  depth: number;
  pv: string[];
  bound?: 'exact' | 'lowerbound' | 'upperbound';
}

export interface UciAnalysisResult {
  bestMove: string | null;
  lines: UciCandidateLine[];
  depth: number;
  elapsedMs: number;
  searchId?: number;
}

export interface UciAnalyzeOptions {
  movetimeMs: number;
  multiPv: number;
  /** Optional UCI search depth limit (used by fast post-game background analysis) */
  depth?: number;
  searchMoves?: string[];
  signal?: AbortSignal;
}

/**
 * Abstract UCI chess engine interface (implemented by Browser Web Worker
 * in the Tauri app, or by a Node.js child_process/stockfish adapter in a bot).
 */
export interface IUciEngine {
  isReady(): boolean;
  warmup(): Promise<void>;
  analyze(fen: string, options: UciAnalyzeOptions): Promise<UciAnalysisResult>;
  stop(): void;
  dispose?(): void;
}

export interface TimingContext {
  ply: number;
  legalMoveCount: number;
  maiaEntropyBits: number;
  topMaiaProb: number;
  isBookMove: boolean;
  isRecapture: boolean;
  isForcedMateIn1: boolean;
  lowTimeMode: boolean;
  remainingSeconds?: number;
  /** Stockfish criticality gap (bestMoverCp - secondBestMoverCp) in centipawns */
  critGapCp?: number;
  /** Eval spread (max - min moverCp) across top 3 scored Maia human moves */
  maiaTop3SpreadCp?: number;
  /** Number of safe scored moves close to the best move (<= 35 cp drop) */
  closeCandidateCount?: number;
  /** Normalized board tactical piece tension in [0, 1] */
  tacticalTension?: number;
  /** True when the chosen move is a Phase 2 Close Loss realistic slip (pauses naturally 6-12s) */
  isCloseLossSlip?: boolean;
  fullLoss?: boolean;
}

export interface TimingEstimate {
  /** Recommended simulated human think time in milliseconds */
  targetMs: number;
  minMs: number;
  maxMs: number;
  phaseFactor: number;
  entropyBits: number;
  reason: 'book' | 'forced' | 'recapture' | 'mate' | 'critical' | 'scramble' | 'normal';
}

export type SelectionReason =
  | 'book'
  | 'punisher-mate'
  | 'punisher-blunder'
  | 'human-weighted'
  | 'cruise-control'
  | 'critical-imperfection'
  | 'budgeted-mistake'
  | 'safe-blunder-cushion'
  | 'safe-blunder-oversight'
  | 'full-loss'
  | 'close-loss-drift'
  | 'close-loss-resistance'
  | 'low-time-practical'
  | 'sf-human-fallback'
  | 'blunder-guard-fallback'
  | 'pure-maia'
  | 'max-stockfish'
  | 'forced';

export interface CandidateSummary {
  uci: string;
  san: string;
  maiaProb: number;
  /** Side-to-move centipawns (positive = good for mover) */
  moverCp: number;
  /** Non-negative drop relative to bestMoverCp (bestMoverCp - moverCp) */
  cpDrop: number;
  mate: number | null;
  weight: number;
}

export interface EngineSuggestion {
  fen: string;
  uci: string;
  san: string;
  from: string;
  to: string;
  promotion?: string;
  /** Side-to-move centipawns (positive = good for whoever is currently to move) */
  evalMoverCp: number;
  /** Side-to-move forced mate (positive = mover mates, negative = mover gets mated) */
  evalMoverMate: number | null;
  /** White-perspective centipawns ONLY for UI Eval Bar (positive = White better, negative = Black better) */
  evalWhiteCp: number;
  /** White-perspective mate ONLY for UI Eval Bar (positive = White mates, negative = Black mates) */
  evalWhiteMate: number | null;
  /** Post-move chosen-candidate evaluation from White's perspective (for Telemetry / Safe Blunder badge) */
  postMoveWhiteCp: number;
  /** Post-move chosen-candidate mate from White's perspective */
  postMoveWhiteMate: number | null;
  /** Strictly non-negative side-to-move centipawn loss (bestMoverCp - chosenMoverCp) */
  cpl: number;
  /** True when this move was an intentional Safe Blunder injection */
  isSafeBlunder: boolean;
  /** Human-readable diagnostic describing why Safe Blunder fired or was skipped on this move */
  blunderGateStatus?: string;
  /** Active Close Loss Mode phase for this suggestion (`off` when inactive) */
  closeLossPhase?: MatchPhase;
  mateVision?: string;
  /** Smoothness guard intervention label when Streak Breaker, No-Unusual-#1, or Top-3 Governor acted */
  smoothnessIntervention?: string | null;
  /** True when the move was an obvious recapture (excluded from streak & rolling governor counters) */
  isObviousRecapture?: boolean;
  /** True when Stockfish Move #1 was 50-165cp better than Move #2 (non-forced critical position) */
  isCriticalPosition: boolean;
  /** True when the chosen move matched Stockfish's #1 move (cpl === 0) */
  matchedSfTop1: boolean;
  /** True when the chosen move was inside Stockfish's Top 3 MultiPV moves */
  matchedSfTop3: boolean;
  /** Stockfish criticality gap (bestMoverCp - secondBestMoverCp) in centipawns */
  critGapCp?: number;
  /** Eval spread (max - min moverCp) across top 3 scored Maia human moves */
  maiaTop3SpreadCp?: number;
  /** Number of safe scored moves close to the best move (<= 35 cp drop) */
  closeCandidateCount?: number;
  /** Normalized board tactical piece tension in [0, 1] */
  tacticalTension?: number;
  maiaProb: number;
  maiaIsFallback: boolean;
  reason: SelectionReason;
  topCandidates: CandidateSummary[];
  /** Stockfish principal variation continuation AFTER the suggested move (next 4-6 plies) */
  pvUci?: string[];
  /** Opponent's most likely human reply after this move (for faint dashed ghost arrow) */
  expectedReply: {
    uci: string;
    san: string;
    from: string;
    to: string;
    probability: number;
  } | null;
  timing: TimingEstimate;
  computeMs: number;
}

export interface PlySnapshot {
  ply: number;
  moveNumber: number;
  side: Color;
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  /** White-perspective centipawns before this move (null if not yet analyzed) */
  evalBeforeCp: number | null;
  /** White-perspective centipawns after this move (null if not yet analyzed) */
  evalAfterCp: number | null;
  mateBefore?: number | null;
  mateAfter?: number | null;
  /** Next 4-6 plies from Stockfish starting after this move (legal in `fenAfter`) */
  pvUci: string[];
  /** Concrete threat PV the opponent had BEFORE this move (if they got a free move on `fenBefore`) */
  opponentThreatPv: string[];
  maiaProb?: number | null;
  isCritical: boolean;
  criticalScore?: number;
}

export interface CompletedGameRecord {
  id: string;
  myColor: Color;
  resultLabel: string;
  startedAt: number;
  completedAt: number;
  plies: PlySnapshot[];
}

export interface MoveArrowSpec {
  from: string;
  to: string;
  san: string;
  uci: string;
  side: Color;
}

export interface MoveExplanation {
  ply: number;
  san: string;
  uci: string;
  side: Color;
  motifs: string[];
  /** Natural spoken English explanation of why the move was played */
  idea: string;
  /** Natural spoken English description of what opponent threat it stopped, if any */
  stopped: string | null;
  /** Short "if/then" spoken plan covering the next 2-3 moves */
  followUp: string;
  /** Played move arrow (rendered solid emerald in review) */
  playedArrow: MoveArrowSpec;
  /** Prevented threat arrow (rendered subtle dashed red in review when toggled) */
  threatArrow: MoveArrowSpec | null;
  /** Continuation arrows starting from `fenAfter` */
  followUpArrows: MoveArrowSpec[];
  /** Step-by-step board positions for the "Show Follow-Up" mini-stepper */
  followUpSteps: Array<MoveArrowSpec & { fenAfter: string }>;
}

export interface TelemetryEntry {
  id: string;
  moveNumber: number;
  ply: number;
  side: Color;
  fenBefore: string;
  fenAfter: string;
  uci: string;
  san: string;
  source: 'engine' | 'user' | 'opponent' | 'pc-sync';
  maiaProb: number | null;
  evalWhiteCp: number | null;
  evalWhiteMate: number | null;
  postMoveWhiteCp?: number | null;
  postMoveWhiteMate?: number | null;
  cpl: number | null;
  blunderStateBefore?: Pick<GameImperfectionState, 'safeBlundersMade' | 'armedBlunder'>;
  isSafeBlunder?: boolean;
  blunderGateStatus?: string;
  closeLossPhase?: MatchPhase;
  mateVision?: string;
  smoothnessIntervention?: string | null;
  isObviousRecapture?: boolean;
  isCriticalPosition?: boolean;
  matchedSfTop1?: boolean;
  matchedSfTop3?: boolean;
  topCandidates: CandidateSummary[];
  simulatedThinkMs: number | null;
  reason: SelectionReason | null;
  timestamp: number;
}

export interface MoveDiffResult {
  matched: boolean;
  moves: Array<{ uci: string; san: string; from: string; to: string; promotion?: string }>;
}

export interface ModelLoadDiagnostics {
  status: 'loading' | 'ready' | 'fallback';
  modelName: string;
  loadedFrom: string | null;
  modelBytes: number | null;
  wasmBytes: number | null;
  loadMs: number | null;
  errorDetail: string | null;
}
