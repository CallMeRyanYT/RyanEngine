export type Color = 'w' | 'b';

export type EloBracketId = 'under-1000' | '1000-1400' | '1400-1700' | '1700-2000+';

export type EngineMode = 'human-weighted' | 'pure-maia' | 'max-stockfish';

export type OpeningPersona = 'solid' | 'aggressive';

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
}

export interface EngineConfig {
  bracket: EloBracketId;
  mode: EngineMode;
  persona: OpeningPersona;
  lowTimeMode: boolean;
  selfElo: number;
  oppoElo: number;
  minP: number;
  maxCpDrop: number;
  temperature: number;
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
}

export interface TimingEstimate {
  /** Recommended simulated human think time in milliseconds */
  targetMs: number;
  minMs: number;
  maxMs: number;
  phaseFactor: number;
  entropyBits: number;
  reason: 'book' | 'forced' | 'recapture' | 'mate' | 'scramble' | 'normal';
}

export type SelectionReason =
  | 'book'
  | 'punisher-mate'
  | 'punisher-blunder'
  | 'human-weighted'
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
  /** Strictly non-negative side-to-move centipawn loss (bestMoverCp - chosenMoverCp) */
  cpl: number;
  maiaProb: number;
  maiaIsFallback: boolean;
  reason: SelectionReason;
  topCandidates: CandidateSummary[];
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
  cpl: number | null;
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
