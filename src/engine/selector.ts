import { activeOutcome, fullLossPhase, mateHorizon } from './outcomes';
import { fullLossPool } from './fullLoss';
import { chooseMateDefense } from './mateVision';
import { Chess, type Move, type Square } from 'chess.js';
import { getPlyFromFen, sanitizeFenForMaia } from './fen';
import { IMPERFECTION_LEVEL_SCALES } from './presets';
import type {
  CandidateSummary,
  MatchPhase,
  EngineConfig,
  GameImperfectionState,
  HumanPolicyResult,
  SelectionReason,
  UciAnalysisResult,
  UciCandidateLine,
} from './types';

export interface SelectionInput {
  fen: string;
  config: EngineConfig;
  policy: HumanPolicyResult;
  uci: UciAnalysisResult | null;
  /** Optional extra Stockfish `searchmoves`-evaluated Maia candidates for Safe Blunder discovery */
  extraBlunderLines?: UciCandidateLine[];
  /** Optional square opponent just moved to (for detecting obvious 1-move recaptures) */
  lastMoveToSquare?: string | null;
  /** Running per-game imperfection state (cooldown, mistake count, avgCPL, safe blunder budget) */
  gameState?: GameImperfectionState;
  /** Real per-game ply count tracked by Live Sync (overrides FEN fullmove=1 from DOM scrapers) */
  plyOverride?: number;
  positionHistory?: readonly string[];
  rng?: () => number;
}

export interface SelectionOutput {
  uci: string;
  san: string;
  maiaProb: number;
  /** Chosen move evaluation STRICTLY from side-to-move's perspective */
  moverCp: number;
  mate: number | null;
  /** Best overall Stockfish move evaluation STRICTLY from side-to-move's perspective */
  bestMoverCp: number;
  bestMate: number | null;
  /** Non-negative centipawn drop: bestMoverCp - moverCp */
  cpl: number;
  /** True when move was injected by the Safe Blunder Switch */
  isSafeBlunder: boolean;
  /** Exact diagnostic of the Safe Blunder gate for Telemetry */
  blunderGateStatus: string;
  /** Active Close Loss Mode phase for this move (`off` when disabled or non-Human-Weighted) */
  closeLossPhase: MatchPhase;
  mateVision?: string;
  /** Smoothness guard intervention label when Streak Breaker, No-Unusual-#1, or Top-3 Governor acted */
  smoothnessIntervention: string | null;
  /** True when chosen move was an obvious recapture (excluded from streak & rolling governor counters) */
  isObviousRecapture: boolean;
  /** True when Stockfish Move #1 was 50-165cp better than Move #2 in a non-obvious critical position */
  isCriticalPosition: boolean;
  /** True when chosen move matched Stockfish #1 (cpl === 0) */
  matchedSfTop1: boolean;
  /** True when chosen move was inside Stockfish's Top 3 MultiPV moves */
  matchedSfTop3: boolean;
  /** Stockfish criticality gap (bestMoverCp - secondBestMoverCp) in centipawns */
  critGapCp: number;
  reason: SelectionReason;
  topCandidates: CandidateSummary[];
}

const PIECE_VALUES: Record<string, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 0,
};

/** Absolute upper cap on base blunder tolerance even if custom Settings slider is dragged high */
const HARD_MAX_CP_DROP_CAP = 180;
/** Hard ceiling for Budgeted Minor Mistakes (never a catastrophic blunder) */
const HARD_MINOR_MISTAKE_CEILING = 175;
/** Hard ceiling for Advantage Relaxation ("Human Cruise Control") */
const HARD_CRUISE_CEILING = 250;
/** Multiplier applied to Stockfish #1 weight when consecutiveTop1Streak >= streakCap */
const STREAK_BREAKER_TOP1_PENALTY = 0.25;
/** Hard 2-move streak-breaker penalty on SF #1 when consecutiveTop1 >= 2 or consecutiveZeroCpl >= 4 */
const HARD_STREAK_BREAKER_TOP1_WEIGHT = 0.15;
/** Heavy suppression multiplier for quiet/non-obvious SF #1 with Maia < 0.12 */
const UNUSUAL_TOP1_SUPPRESSION = 0.15;
/** Human-plausibility floor for quiet/non-obvious Stockfish #1 moves in Normal Mode */
const UNUSUAL_TOP1_MAIA_FLOOR = 0.12;
/** Rolling Top-1/Top-3 & CPL Governor boost for natural rank #4-#8 human moves */
const GOVERNOR_DEEP_BOOST = 2.5;
/** Rolling Top-1/Top-3 & CPL Governor suppression for SF #1 */
const GOVERNOR_TOP1_SUPPRESS = 0.15;
/** Rolling Top-1/Top-3 & CPL Governor softening for SF #2-#3 */
const GOVERNOR_TOP23_SOFTEN = 0.45;
/** Multiplier applied to Stockfish #1 weight when it is a non-obvious quiet critical move */
const QUIET_CRITICAL_TOP1_PENALTY = 0.55;
/** Weight boost for safe Maia-plausible #4-#7 candidates when consecutiveTop3Streak >= top3StreakCap */
const TOP3_STREAK_DEEP_BOOST = 4.0;
/** Stronger boost if Top-3 streak persists past cap */
const TOP3_STREAK_DEEP_BOOST_EXTRA = 7.0;
/** Gentle Top-3 dampening while the soft Top-3 streak breaker is armed and a safe #4-#7 exists */
const TOP3_STREAK_TOP3_DAMPEN = 0.40;
/** Stronger Top-3 dampening if Top-3 streak persists past cap */
const TOP3_STREAK_TOP3_DAMPEN_EXTRA = 0.22;

/**
 * Sample an item from weighted probabilities using `rng()`.
 */
function weightedSample<T extends { weight: number }>(items: T[], rng: () => number): T {
  const total = items.reduce((acc, it) => acc + Math.max(0, it.weight), 0);
  if (total <= 0) return items[0];
  let threshold = rng() * total;
  for (const item of items) {
    threshold -= Math.max(0, item.weight);
    if (threshold <= 0) return item;
  }
  return items[items.length - 1];
}

/**
 * Detect if playing `move` cleanly hangs a Queen or Rook on the destination square
 * (e.g. moving Q/R to an attacked square where opponent can capture it for a clear material loss).
 */
function hangsMajorPieceCleanly(baseFen: string, move: Move, cpDrop: number): boolean {
  if (move.piece !== 'q' && move.piece !== 'r') {
    return false;
  }
  // If Stockfish itself says this Q/R move loses <= 90 cp, it's a sound tactic/trade, not a hang
  if (cpDrop <= 90) {
    return false;
  }
  const probe = new Chess(baseFen);
  const applied = probe.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion,
  });
  if (!applied) return false;

  const oppColor = probe.turn();
  const dest = move.to as Square;
  if (!probe.isAttacked(dest, oppColor)) {
    return false;
  }

  // If moving Q/R onto a square attacked by opponent AND Stockfish scores a >= 130 cp drop,
  // treat it as cleanly hanging a major piece and hard-veto it.
  const capturedVal = move.captured ? PIECE_VALUES[move.captured] ?? 0 : 0;
  const ownVal = PIECE_VALUES[move.piece];
  if (ownVal > capturedVal && cpDrop >= 130) {
    return true;
  }
  return cpDrop >= 170;
}

/**
 * Strict anti-sandbagging check for Close Loss Mode:
 * Blocks any move that walks into mate-in-1 OR leaves ANY of our Queens cleanly
 * hanging in 1 ply (undefended capture or captured by a lower-value piece), while
 * allowing equal Queen-for-Queen trades (`QxQ`).
 */
export function allowsCleanQueenHangIn1Ply(baseFen: string, move: Move): boolean {
  const probe = new Chess(baseFen);
  const applied = probe.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion,
  });
  if (!applied) return true;

  const oppMoves = probe.moves({ verbose: true });
  for (const opp of oppMoves) {
    if (opp.san.includes('#')) {
      return true;
    }
    if (opp.captured !== 'q') {
      continue;
    }
    // Equal Queen-for-Queen trade is legitimate human play, NOT a Queen hang
    if (move.captured === 'q' && opp.to === move.to) {
      continue;
    }
    const attackerVal = PIECE_VALUES[opp.piece] ?? 0;
    // Lower-value attacker winning our Queen immediately (e.g. p/n/b/r takes Q)
    if (attackerVal < PIECE_VALUES.q) {
      return true;
    }
    // Queen captures our Queen: check if we can legally recapture
    const afterOpp = new Chess(probe.fen());
    const didCap = afterOpp.move({
      from: opp.from,
      to: opp.to,
      promotion: opp.promotion,
    });
    if (didCap) {
      const canRecapture = afterOpp
        .moves({ verbose: true })
        .some((recap) => recap.to === opp.to);
      if (!canRecapture) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check if a candidate allows opponent mate-in-1 or mate-in-2.
 */
function allowsMateIn2(line: UciCandidateLine): boolean {
  return line.mate !== null && line.mate < 0 && Math.abs(line.mate) <= 2;
}

/**
 * Strict 1-ply opponent capture check for Safe Blunder Safety Veto:
 * NEVER allow a Safe Blunder that leaves ANY of our Queens or Rooks cleanly hanging
 * in 1 move (undefended capture or lower-value piece winning Q/R immediately), or walks
 * into immediate 1-ply checkmate.
 */
function allowsCleanQueenOrRookHangIn1Ply(baseFen: string, move: Move): boolean {
  const probe = new Chess(baseFen);
  const applied = probe.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion,
  });
  if (!applied) return true;

  const oppMoves = probe.moves({ verbose: true });
  for (const opp of oppMoves) {
    if (opp.san.includes('#')) {
      return true;
    }
    if (opp.captured !== 'q' && opp.captured !== 'r') {
      continue;
    }
    const lostVal = PIECE_VALUES[opp.captured] ?? 0;
    const attackerVal = PIECE_VALUES[opp.piece] ?? 0;

    // Lower-value attacker capturing Q or R (e.g. pawn/knight/bishop takes Q or R, or R takes Q)
    if (attackerVal + 150 < lostVal) {
      return true;
    }

    // Check if our Q/R on opp.to is completely undefended (opponent takes it for free)
    const afterOpp = new Chess(probe.fen());
    const didCap = afterOpp.move({
      from: opp.from,
      to: opp.to,
      promotion: opp.promotion,
    });
    if (didCap) {
      const canRecapture = afterOpp
        .moves({ verbose: true })
        .some((recap) => recap.to === opp.to);
      if (!canRecapture) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check if bestLine has a trivial forced mate <= 3 moves.
 */
function hasForcedMateIn3(line: UciCandidateLine): boolean {
  return line.mate !== null && line.mate > 0 && line.mate <= 3;
}

/**
 * Detect if `bestMove` is simply rescuing an already cleanly hanging Queen or Rook.
 */
function isRescuingHangingMajorPiece(chess: Chess, bestMove: Move): boolean {
  if (bestMove.piece !== 'q' && bestMove.piece !== 'r') {
    return false;
  }
  const ownColor = chess.turn();
  const oppColor = ownColor === 'w' ? 'b' : 'w';
  const fromSq = bestMove.from as Square;
  if (!chess.isAttacked(fromSq, oppColor)) {
    return false;
  }
  // Attacked and undefended, or it's a Queen under attack
  return bestMove.piece === 'q' || !chess.isAttacked(fromSq, ownColor);
}

/**
 * Check if a candidate allows opponent a forced mate-in-4 (hard safety veto).
 */
function allowsMateIn4(line: UciCandidateLine): boolean {
  return line.mate !== null && line.mate < 0 && Math.abs(line.mate) <= 4;
}

/**
 * Check if bestLine has a forced mate-in-4 (always play mate cleanly).
 */
function hasForcedMateIn4(line: UciCandidateLine): boolean {
  return line.mate !== null && line.mate > 0 && line.mate <= 4;
}

/**
 * Evaluate practical human blitz appeal ONLY for moves that have ALREADY passed
 * Stockfish's safety guardrails.
 */
function practicalBlitzBonus(move: Move, bestMoverCp: number): number {
  let bonus = 0;
  if (move.san.includes('#')) return 1000;
  if (move.san.includes('+')) bonus += 0.35;

  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) {
      bonus += 0.45;
    } else if (bestMoverCp >= 150) {
      bonus += 0.2;
    }
  }

  if (move.flags.includes('k') || move.flags.includes('q')) bonus += 0.35;
  if (move.promotion === 'q') bonus += 0.65;

  return bonus;
}

/**
 * Practical human preference during Advantage Relaxation ("Human Cruise Control"):
 * rewards clean simplification trades, king safety (castling/king tuck), and pushing passed/advanced pawns.
 */
function cruiseControlPracticalBonus(move: Move): number {
  let bonus = 0;
  if (move.flags.includes('k') || move.flags.includes('q')) bonus += 0.55; // King safety
  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) {
      bonus += 0.65; // Clean simplifying trade when already up material
    }
  }
  if (move.piece === 'p') {
    const destRank = Number(move.to[1]);
    // Advancing pawns toward promotion (ranks 5-7 for White, ranks 2-4 for Black)
    if ((move.color === 'w' && destRank >= 5) || (move.color === 'b' && destRank <= 4)) {
      bonus += 0.45;
    }
  }
  if (move.piece === 'n' || move.piece === 'b') {
    if (move.from[1] === '1' || move.from[1] === '8') {
      bonus += 0.3; // Completing development smoothly
    }
  }
  return bonus;
}

/**
 * Subtle positional style bonus for Stockfish MultiPV Human-Gap Sampling
 * (used ONLY when Maia-2 ONNX is unavailable, and ONLY inside the verified safe pool).
 */
function solidHumanStyleBonus(move: Move): number {
  let bonus = 0;
  if (move.flags.includes('k') || move.flags.includes('q')) bonus += 0.22;
  if (
    (move.piece === 'n' || move.piece === 'b') &&
    (move.from[1] === '1' || move.from[1] === '8')
  ) {
    bonus += 0.16;
  }
  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) bonus += 0.15;
  }
  return bonus;
}

/**
 * Hard Blunder Veto predicate (NON-NEGOTIABLE base guardrail across all presets):
 * Rejects any move that:
 * 1. Exceeds `effectiveMaxCpDrop`
 * 2. Walks into forced mate-in-4
 * 3. Throws away a forced mate-in-4
 * 4. Cleanly hangs a Queen or Rook
 * 5. Collapses a clearly winning position (`>= +250`) into `< +100`
 * 6. Blunders an equal/better position (`>= -50`) into clearly losing (`<= -200`)
 */
function passesHardBlunderVeto(
  baseFen: string,
  move: Move,
  line: UciCandidateLine,
  bestLine: UciCandidateLine,
  effectiveMaxCpDrop: number
): boolean {
  if (line.uci === bestLine.uci) return true;

  const isDeepBestMate = bestLine.mate !== null && bestLine.mate >= 5;
  const cpDrop = isDeepBestMate
    ? line.mate !== null && line.mate > 0
      ? Math.max(0, (line.mate - bestLine.mate!) * 25)
      : line.mate !== null && line.mate < 0
      ? 9999
      : line.moverCp >= 380
      ? Math.max(25, Math.min(130, 500 - Math.min(450, line.moverCp)))
      : 9999
    : bestLine.moverCp - line.moverCp;
  if (cpDrop > effectiveMaxCpDrop) return false;
  if (allowsMateIn4(line)) return false;

  if (hasForcedMateIn4(bestLine) && !hasForcedMateIn4(line)) {
    return false;
  }

  if (hangsMajorPieceCleanly(baseFen, move, cpDrop)) {
    return false;
  }

  if (bestLine.moverCp >= 220 && line.moverCp < 100) {
    return false;
  }

  if (bestLine.moverCp >= -50 && line.moverCp <= -200) {
    return false;
  }

  return true;
}

/**
 * Stage 3 — Stockfish-First Safe Pool -> Maia Human Ranking + Controlled Human Imperfection.
 *
 * Layers three safe, realistic human behaviors on top of strict Stockfish blunder guards:
 * 1. Advantage Relaxation ("Human Cruise Control"): when ahead >= +250 cp, relaxes maxCpDrop
 *    up to `cruiseDropMax` while staying >= +150 cp and preferring practical Maia human moves.
 * 2. Imperfect Critical-Position Handling: when SF #1 is 50–165 cp better than #2 (excluding
 *    forced check evasions, obvious recaptures, or saving a hanging Q/R), with probability
 *    `criticalMissChance` picks a natural safe #2/#3 move instead of snapping 100% to #1.
 * 3. Budgeted Minor Mistake Injector: past move 8 and after cooldown >= 5 moves, occasionally
 *    picks a safe 100–maxMinorMistakeCp human inaccuracy (hard capped <= 175 cp, never flipping
 *    a win or dropping an equal game below -140 cp).
 */
export function selectMove(input: SelectionInput): SelectionOutput {
  const outcome = activeOutcome(input.config);
  const rng = input.rng ?? Math.random;
  const cleanedFen = sanitizeFenForMaia(input.fen);
  const chess = new Chess(cleanedFen);
  const legalMoves = chess.moves({ verbose: true });

  if (legalMoves.length === 0) {
    throw new Error(`No legal moves in position: ${cleanedFen}`);
  }

  const moveByUci = new Map<string, Move>();
  for (const m of legalMoves) {
    moveByUci.set(m.from + m.to + (m.promotion ?? ''), m);
  }

  const maiaProbByUci = new Map<string, number>();
  const hasRealMaia = !input.policy.isFallback && input.policy.moves.length > 0;
  if (hasRealMaia) {
    for (const pm of input.policy.moves) {
      if (moveByUci.has(pm.uci)) {
        maiaProbByUci.set(pm.uci, pm.probability);
      }
    }
  }

  // Step A: Deduplicated, strictly legal Stockfish MultiPV candidates sorted best-moverCp first
  const sfByUci = new Map<string, UciCandidateLine>();
  for (const rawLine of input.uci?.lines ?? []) {
    if (!moveByUci.has(rawLine.uci)) continue;
    const prev = sfByUci.get(rawLine.uci);
    if (
      !prev ||
      rawLine.depth > prev.depth ||
      (rawLine.depth === prev.depth && rawLine.moverCp > prev.moverCp)
    ) {
      sfByUci.set(rawLine.uci, rawLine);
    }
  }
  const evaluatedLines = Array.from(sfByUci.values()).sort((a, b) => {
    if (b.moverCp !== a.moverCp) return b.moverCp - a.moverCp;
    return a.multipv - b.multipv;
  });

  // Single legal move: instant forced move
  if (legalMoves.length === 1) {
    const only = legalMoves[0];
    const onlyUci = only.from + only.to + (only.promotion ?? '');
    const sfLine = evaluatedLines[0];
    const moverCp = sfLine?.moverCp ?? 0;
    const mate = sfLine?.mate ?? null;
    const maiaProb = maiaProbByUci.get(onlyUci) ?? 1;
    return {
      uci: onlyUci,
      san: only.san,
      maiaProb,
      moverCp,
      mate,
      bestMoverCp: moverCp,
      bestMate: mate,
      cpl: 0,
      isSafeBlunder: false,
      blunderGateStatus: 'Skipped: forced single legal move',
      closeLossPhase:
        outcome === 'full-loss'
          ? fullLossPhase(Math.max(getPlyFromFen(cleanedFen), input.plyOverride ?? 0), moverCp)
          : outcome === 'close-loss'
          ? getPlyFromFen(cleanedFen) <= 20
            ? 'opening'
            : 'fighting-down'
          : 'off',
      smoothnessIntervention: null,
      isObviousRecapture: false,
      isCriticalPosition: false,
      matchedSfTop1: true,
      matchedSfTop3: true,
      critGapCp: 0,
      reason: 'forced',
      topCandidates: [
        {
          uci: onlyUci,
          san: only.san,
          maiaProb,
          moverCp,
          cpDrop: 0,
          mate,
          weight: 1,
        },
      ],
    };
  }

  // --- Mode: Explicit Pure Maia Human ---
  if (input.config.mode === 'pure-maia' && hasRealMaia) {
    const temp = Math.max(0.15, input.config.temperature);
    const minP = Math.max(0.01, input.config.minP);
    let pool = input.policy.moves.filter((m) => moveByUci.has(m.uci) && m.probability >= minP);
    if (pool.length === 0) {
      pool = input.policy.moves.filter((m) => moveByUci.has(m.uci)).slice(0, 3);
    }

    const weighted = pool.map((m) => ({
      uci: m.uci,
      weight: Math.pow(Math.max(1e-6, m.probability), 1 / temp),
    }));
    const picked = weightedSample(weighted, rng);
    const moveObj = moveByUci.get(picked.uci)!;
    const bestLine = evaluatedLines[0] ?? null;
    const sfLine = sfByUci.get(picked.uci) ?? null;
    const bestMoverCp = bestLine?.moverCp ?? 0;
    const chosenMoverCp = sfLine?.moverCp ?? bestMoverCp;
    const cpl = sfLine ? Math.max(0, bestMoverCp - sfLine.moverCp) : 0;

    const totalW = weighted.reduce((acc, w) => acc + w.weight, 0) || 1;
    return {
      uci: picked.uci,
      san: moveObj.san,
      maiaProb: maiaProbByUci.get(picked.uci) ?? 0,
      moverCp: chosenMoverCp,
      mate: sfLine?.mate ?? null,
      bestMoverCp,
      bestMate: bestLine?.mate ?? null,
      cpl,
      isSafeBlunder: false,
      blunderGateStatus: 'Skipped: Pure Maia mode',
      closeLossPhase: 'off',
      smoothnessIntervention: null,
      isObviousRecapture: false,
      isCriticalPosition: false,
      matchedSfTop1: bestLine ? picked.uci === bestLine.uci : true,
      matchedSfTop3:
        evaluatedLines.length === 0
          ? true
          : evaluatedLines.slice(0, 3).some((l) => l.uci === picked.uci),
      critGapCp:
        evaluatedLines.length >= 2
          ? Math.max(0, evaluatedLines[0].moverCp - evaluatedLines[1].moverCp)
          : 0,
      reason: 'pure-maia',
      topCandidates: [...weighted]
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 3)
        .map((w) => {
          const line = sfByUci.get(w.uci);
          const mCp = line?.moverCp ?? 0;
          return {
            uci: w.uci,
            san: moveByUci.get(w.uci)!.san,
            maiaProb: maiaProbByUci.get(w.uci) ?? 0,
            moverCp: mCp,
            cpDrop: line ? Math.max(0, bestMoverCp - mCp) : 0,
            mate: line?.mate ?? null,
            weight: w.weight / totalW,
          };
        }),
    };
  }

  // Stockfish MUST have evaluated lines for Human-Weighted, SF-Human Fallback, or Max Stockfish
  if (evaluatedLines.length === 0) {
    throw new Error('Stockfish returned zero evaluated lines for position; refusing unguarded move');
  }

  const bestLine = evaluatedLines[0];
  const secondLine = evaluatedLines[1] ?? null;
  const bestMoverCp = bestLine.moverCp;
  const bestMate = bestLine.mate;
  const bestMoveObj = moveByUci.get(bestLine.uci)!;

  const buildTopCandidates = (
    items: Array<{ line: UciCandidateLine; weight: number }>
  ): CandidateSummary[] => {
    const totalW = items.reduce((acc, it) => acc + Math.max(0, it.weight), 0) || 1;
    return [...items]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((it) => ({
        uci: it.line.uci,
        san: moveByUci.get(it.line.uci)!.san,
        maiaProb: maiaProbByUci.get(it.line.uci) ?? 0,
        moverCp: it.line.moverCp,
        cpDrop: Math.max(0, bestMoverCp - it.line.moverCp),
        mate: it.line.mate,
        weight: it.weight / totalW,
      }));
  };

  // --- Mode: Max Stockfish (Debug) ---
  if (input.config.mode === 'max-stockfish') {
    return {
      uci: bestLine.uci,
      san: bestMoveObj.san,
      maiaProb: maiaProbByUci.get(bestLine.uci) ?? 0,
      moverCp: bestLine.moverCp,
      mate: bestLine.mate,
      bestMoverCp,
      bestMate,
      cpl: 0,
      isSafeBlunder: false,
      blunderGateStatus: 'Inactive: Max Stockfish mode',
      closeLossPhase: 'off',
      smoothnessIntervention: null,
      isObviousRecapture: false,
      isCriticalPosition: false,
      matchedSfTop1: true,
      matchedSfTop3: true,
      critGapCp: secondLine ? Math.max(0, bestMoverCp - secondLine.moverCp) : 0,
      reason: 'max-stockfish',
      topCandidates: buildTopCandidates(
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.01 }))
      ),
    };
  }

  // --- Determine Critical Position Status (50-165 cp gap between SF #1 and SF #2) ---
  const topGap = secondLine ? bestMoverCp - secondLine.moverCp : 0;
  const isObviousRecapture = Boolean(
    bestMoveObj.captured &&
      input.lastMoveToSquare &&
      bestMoveObj.to === input.lastMoveToSquare &&
      (!hasRealMaia || (maiaProbByUci.get(bestLine.uci) ?? 0) >= 0.3)
  );
  const isForcedCheckEvasion = chess.inCheck();
  const isMajorPieceRescue = isRescuingHangingMajorPiece(chess, bestMoveObj);

  const isCriticalPosition = Boolean(
    secondLine &&
      topGap >= 50 &&
      topGap <= 165 &&
      !hasForcedMateIn4(bestLine) &&
      !isForcedCheckEvasion &&
      !isObviousRecapture &&
      !isMajorPieceRescue
  );

  // Imperfection scaling based on Settings -> Human Imperfection (`off | subtle | natural | relaxed`)
  const imperfectionLevel = input.config.imperfectionLevel ?? 'natural';
  const impScale = IMPERFECTION_LEVEL_SCALES[imperfectionLevel] ?? IMPERFECTION_LEVEL_SCALES.natural;
  const imperfectionActive = impScale.probScale > 0;
  const ply = Math.max(getPlyFromFen(cleanedFen), input.plyOverride ?? 0);

  const top3UciSet = new Set(evaluatedLines.slice(0, 3).map((l) => l.uci));
  const top2To5UciSet = new Set(evaluatedLines.slice(1, 5).map((l) => l.uci));
  const rank4To7UciSet = new Set(evaluatedLines.slice(3, 7).map((l) => l.uci));

  // Combined map of ALL Stockfish-evaluated legal candidates (MultiPV + extra searchmoves probes)
  const allScoredMap = new Map<string, UciCandidateLine>(sfByUci);
  for (const extra of input.extraBlunderLines ?? []) {
    if (!moveByUci.has(extra.uci)) continue;
    const prev = allScoredMap.get(extra.uci);
    if (!prev || extra.depth > prev.depth) {
      allScoredMap.set(extra.uci, extra);
    }
  }
  const allScoredLines = Array.from(allScoredMap.values()).sort((a, b) => {
    if (b.moverCp !== a.moverCp) return b.moverCp - a.moverCp;
    return a.multipv - b.multipv;
  });

  const consecutiveTop1Streak = input.gameState?.consecutiveTop1Streak ?? 0;
  const consecutiveTop3Streak = input.gameState?.consecutiveTop3Streak ?? 0;
  const consecutiveZeroCpl = input.gameState?.consecutiveZeroCpl ?? 0;
  const scoredPlies = input.gameState?.scoredPlies ?? 0;
  const top1Hits = input.gameState?.top1Hits ?? 0;
  const top3Hits = input.gameState?.top3Hits ?? 0;
  const cumulativeCpl = input.gameState?.cumulativeCpl ?? 0;
  const rollingTop1Rate = scoredPlies > 0 ? top1Hits / scoredPlies : 0;
  const rollingTop3Rate = scoredPlies > 0 ? top3Hits / scoredPlies : 0;
  const rollingAvgCpl = scoredPlies > 0 ? cumulativeCpl / scoredPlies : 50;
  const prevGovernorActive = Boolean(input.gameState?.governorActive);

  const streakCap = Math.max(1, input.config.streakCap ?? 3);
  const top3StreakCap = Math.max(
    2,
    input.config.top3StreakCap ?? (input.config.bracket === 'under-1000' ? 4 : 5)
  );
  const streakBreakerArmed = imperfectionActive && consecutiveTop1Streak >= streakCap;
  const hardStreakBreakerArmed =
    imperfectionActive &&
    outcome === 'normal' &&
    input.config.mode === 'human-weighted' &&
    (consecutiveTop1Streak >= 2 || consecutiveZeroCpl >= 4);
  const top3StreakBreakerArmed =
    imperfectionActive &&
    input.config.mode === 'human-weighted' &&
    consecutiveTop3Streak >= top3StreakCap;

  // Quiet Critical-Move Relaxation:
  // Detect quiet SF #1 (no capture, no check, no promotion, no king evasion, no Q/R rescue)
  // with moderate/high criticality (cpGap >= 45) where Maia doesn't see it as overwhelmingly obvious (< 0.30).
  const isBestMoveQuiet =
    !bestMoveObj.captured &&
    !bestMoveObj.promotion &&
    !bestMoveObj.san.includes('+') &&
    !bestMoveObj.san.includes('#') &&
    !isForcedCheckEvasion &&
    !isMajorPieceRescue;
  const bestMaiaProbEarly = maiaProbByUci.get(bestLine.uci) ?? 0;
  const quietCriticalRelaxArmed = Boolean(
    imperfectionActive &&
      input.config.mode === 'human-weighted' &&
      secondLine &&
      isBestMoveQuiet &&
      topGap >= 45 &&
      !hasForcedMateIn4(bestLine) &&
      hasRealMaia &&
      bestMaiaProbEarly < 0.3
  );

  // Helper: realistic centipawn drop that avoids 99,000-cp sentinel distortion when bestLine is a deep mate (M4+)
  // or extreme +10.0+ crushing-position Stockfish endgame scaling variance (+35.5 vs +30.7).
  const effectiveCpDrop = (line: UciCandidateLine): number => {
    if (bestMate !== null && bestMate > 0) {
      if (line.mate !== null && line.mate > 0) {
        return Math.max(0, (line.mate - bestMate) * 25);
      }
      if (line.mate !== null && line.mate < 0) return 9999;
      if (line.moverCp >= 350) return Math.max(25, Math.min(130, 500 - Math.min(450, line.moverCp)));
      return Math.max(180, 500 - line.moverCp);
    }
    if (bestMate !== null && bestMate < 0) {
      if (line.mate !== null && line.mate < 0) {
        return Math.max(0, (Math.abs(bestMate) - Math.abs(line.mate)) * 45);
      }
      return 0;
    }
    if (line.mate !== null && line.mate < 0) return 9999;
    if (bestMoverCp >= 650 && line.moverCp >= 380) {
      return Math.min(180, Math.round(Math.max(0, bestMoverCp - line.moverCp) * 0.35));
    }
    return Math.max(0, bestMoverCp - line.moverCp);
  };

  // Active Human Mate Vision safety predicate (shared by Streak Breaker, No-Unusual-#1, & Top-3 Governor)
  // Also refuses walking from a non-mate position directly into a forced mate against us (prevents CPL=450 blunders).
  const activeMateVisionHorizon = mateHorizon(input.config, ply);
  const passesActiveMateVision = (line: UciCandidateLine): boolean => {
    if (line.mate === null || line.mate >= 0) return true;
    const dist = Math.abs(line.mate);
    if (bestMate !== null && bestMate < 0) {
      // Already getting force-mated on every legal move: avoid M-1 when non-M-1 exists,
      // but allow M-2+ human moves instead of 0.3% Maia computer mate-delaying sacs.
      return dist >= 2;
    }
    if (dist <= 2) return false;
    if (bestMate === null) return false;
    return dist > activeMateVisionHorizon;
  };

  // Detect if SF #1 is the ONLY move avoiding immediate mate-in-1 (exempt from No-Unusual-#1)
  const otherLines = allScoredLines.filter((l) => l.uci !== bestLine.uci);
  const isMate1Escape =
    otherLines.length > 0 && otherLines.every((l) => l.mate !== null && l.mate === -1);

  // No-Unusual-#1 Rule: quiet/non-obvious SF #1 with Maia < 0.12
  // (exempt: obvious recaptures, single-legal moves, captures/promotions, direct checks, forced mate <= 3, check evasions, mate-in-1 escapes)
  const isQuietUnusualTop1 = Boolean(
    imperfectionActive &&
      outcome === 'normal' &&
      input.config.mode === 'human-weighted' &&
      hasRealMaia &&
      bestMaiaProbEarly < UNUSUAL_TOP1_MAIA_FLOOR &&
      !isObviousRecapture &&
      !bestMoveObj.captured &&
      !bestMoveObj.promotion &&
      !bestMoveObj.san.includes('+') &&
      !bestMoveObj.san.includes('#') &&
      !isForcedCheckEvasion &&
      !isMate1Escape &&
      !hasForcedMateIn3(bestLine)
  );

  // Also detect any quiet < 12% Maia move tied at 0.0 cp loss with SF #1 (e.g., tied M6 in crushing endgames)
  // so Cruise Control / Top-3 Governor never accidentally promote a low-Maia quiet 0-cp engine match!
  const isQuietUnusualZeroCpl = (line: UciCandidateLine): boolean => {
    if (!imperfectionActive || outcome !== 'normal' || input.config.mode !== 'human-weighted' || !hasRealMaia) {
      return false;
    }
    const p = maiaProbByUci.get(line.uci) ?? 0;
    if (p >= UNUSUAL_TOP1_MAIA_FLOOR) return false;
    if (line.uci !== bestLine.uci && effectiveCpDrop(line) > 0) return false;
    const mv = moveByUci.get(line.uci);
    if (!mv) return false;
    return (
      !mv.captured &&
      !mv.promotion &&
      !mv.san.includes('+') &&
      !mv.san.includes('#') &&
      !isForcedCheckEvasion &&
      !isObviousRecapture &&
      !isMate1Escape &&
      !hasForcedMateIn3(bestLine)
    );
  };

  // Early-Acting Rolling Top-1 / Top-3 & CPL Smoothness Governor (starts at scoredPlies >= 3 so 15-move games stay smooth).
  // Triggers when top1Rate > 42% OR top3Rate > 65% OR rollingAvgCpl < 35; holds until <= 40%, <= 62%, and >= 40 ACPL.
  // Disabled in Low Time mode and forced mate-in-1/2 finishes so endgames close out naturally.
  const isForcedMateIn2 = bestMate !== null && bestMate > 0 && bestMate <= 2;
  const governorEligible = Boolean(
    imperfectionActive &&
      outcome === 'normal' &&
      input.config.mode === 'human-weighted' &&
      !input.config.lowTimeMode &&
      !isObviousRecapture &&
      !isForcedCheckEvasion &&
      !isMajorPieceRescue &&
      !isForcedMateIn2 &&
      scoredPlies >= 3
  );
  const rollingGovernorActive = Boolean(
    governorEligible &&
      (rollingTop1Rate > 0.42 ||
        rollingTop3Rate > 0.65 ||
        rollingAvgCpl < 35 ||
        (prevGovernorActive &&
          (rollingTop1Rate > 0.40 || rollingTop3Rate > 0.62 || rollingAvgCpl < 40)))
  );

  // Safe candidate predicate for No-Unusual-#1 alternatives (within <= maxBandCp loss)
  const bestMoveHangsQueenIn1Ply = allowsCleanQueenHangIn1Ply(cleanedFen, bestMoveObj);
  const getNoUnusualAlternatives = (maxBandCp: number, allowWideBand = false): UciCandidateLine[] =>
    allScoredLines.filter((line) => {
      if (line.uci === bestLine.uci) return false;
      if (isQuietUnusualZeroCpl(line)) return false;
      const moveObj = moveByUci.get(line.uci);
      if (!moveObj) return false;
      const cpDrop = effectiveCpDrop(line);
      const isDeepWinning = (bestMate !== null && bestMate >= 4) || bestMoverCp >= 300;
      const isAlreadyLosing = bestMoverCp <= -200 && bestMate === null;
      const effectiveBand = allowWideBand
        ? isDeepWinning || isAlreadyLosing
          ? Math.max(maxBandCp, 245)
          : Math.min(245, maxBandCp)
        : maxBandCp;
      if (cpDrop > effectiveBand) return false;
      if (!passesActiveMateVision(line)) return false;
      if (!bestMoveHangsQueenIn1Ply && allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) return false;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;
      if (bestMoverCp >= 450 && line.moverCp < 100 && !(line.mate !== null && line.mate > 0)) return false;
      if (bestMoverCp >= 220 && bestMoverCp < 450 && line.moverCp < 40 && !(line.mate !== null && line.mate > 0)) return false;
      if (!allowWideBand && bestMoverCp >= -50 && line.moverCp <= -200) return false;
      if (allowWideBand && bestMoverCp >= -50 && line.moverCp <= -245) return false;
      const p = maiaProbByUci.get(line.uci) ?? 0;
      return p > bestMaiaProbEarly;
    });

  // Safe deep candidate predicate for Rolling Top-1/Top-3 & CPL Governor (rank #4-#8, Maia >= 0.10, cpl 35-125)
  const isGovernorDeepCandidate = (
    line: UciCandidateLine,
    minDropCp = 35,
    maxDropCp = 125,
    minMaiaProb = 0.10
  ): boolean => {
    if (top3UciSet.has(line.uci)) return false;
    if (isQuietUnusualZeroCpl(line)) return false;
    const moveObj = moveByUci.get(line.uci);
    if (!moveObj) return false;
    const cpDrop = effectiveCpDrop(line);
    // Keep tighter tolerance when defending a fightable slightly-worse position (-180..-20)
    // unless Top-3 rate is already past 65%, so 2000+ opponents don't grind down.
    const cappedMax =
      bestMoverCp < -20 && bestMoverCp > -200 && rollingTop3Rate <= 0.65
        ? Math.min(maxDropCp, 85)
        : maxDropCp;
    if (cpDrop < minDropCp || cpDrop > cappedMax) return false;
    if (!passesActiveMateVision(line)) return false;
    if (allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) return false;
    if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;
    if (bestMoverCp >= 220 && line.moverCp < 100 && !(line.mate !== null && line.mate > 0)) return false;
    if (bestMoverCp >= -50 && line.moverCp <= -200) return false;
    if (hasRealMaia) {
      return (maiaProbByUci.get(line.uci) ?? 0) >= minMaiaProb;
    }
    return true;
  };

  // Safe Maia-plausible #4-#7 predicate for Soft Top-3 Streak Breaker:
  // Never loses a winning edge, never walks into mate-in-4, never hangs a major piece cleanly.
  const isSafePlausibleDeepAlt = (
    line: UciCandidateLine,
    defendingTight: boolean
  ): boolean => {
    if (!rank4To7UciSet.has(line.uci)) return false;
    const moveObj = moveByUci.get(line.uci);
    if (!moveObj) return false;
    const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
    if (bestMoverCp >= 150 && line.moverCp < 100) return false;
    if (bestMoverCp >= -50 && line.moverCp < -130) return false;
    if (defendingTight && cpDrop > 35) return false;
    if (allowsMateIn4(line)) return false;
    if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;
    if (allowsCleanQueenOrRookHangIn1Ply(cleanedFen, moveObj)) return false;
    if (hasRealMaia) {
      return (maiaProbByUci.get(line.uci) ?? 0) >= 0.03;
    }
    return true;
  };

  let blunderGateStatus = input.config.safeBlundersEnabled
    ? 'Skipped: not evaluated'
    : 'Off (enable in Settings)';
  let mateVision: string | undefined;
  let activeMatchPhase: MatchPhase = 'off';
  const activeInterventions = new Set<string>();
  const formatInterventions = (): string | null =>
    activeInterventions.size > 0 ? Array.from(activeInterventions).join(' + ') : null;

  const makeFinalOutput = (
    chosenLine: UciCandidateLine,
    reason: SelectionReason,
    weightedCandidates: Array<{ line: UciCandidateLine; weight: number }>,
    isSafeBlunder = false,
    gateOverride?: string,
    phaseOverride?: MatchPhase,
    interventionOverride?: string | null
  ): SelectionOutput => {
    // Cap mate sentinel arithmetic so ACPL reflects real chess centipawns instead of 100000-scale spikes
    let rawDrop: number;
    if (bestMate !== null && bestMate > 0 && chosenLine.mate === null) {
      rawDrop = Math.min(450, Math.max(250, 500 - Math.min(250, Math.max(0, chosenLine.moverCp - 140))));
    } else if (bestMate !== null && bestMate > 0 && chosenLine.mate !== null && chosenLine.mate > 0) {
      rawDrop = Math.min(250, Math.max(0, (chosenLine.mate - bestMate) * 40));
    } else if ((bestMate === null || bestMate > 0) && chosenLine.mate !== null && chosenLine.mate < 0) {
      // If already completely lost (e.g. -800 -> M-5 under Human Mate Vision), don't inflate into a fake 450cp blunder
      rawDrop = bestMoverCp <= -450 ? Math.max(40, Math.min(180, 650 + bestMoverCp)) : 450;
    } else if (bestMate !== null && bestMate < 0 && chosenLine.mate !== null && chosenLine.mate < 0) {
      rawDrop = Math.min(250, Math.max(0, (Math.abs(bestMate) - Math.abs(chosenLine.mate)) * 45));
    } else if (
      bestMate === null &&
      bestMoverCp >= 650 &&
      chosenLine.moverCp >= 380 &&
      chosenLine.mate === null
    ) {
      rawDrop = Math.min(200, Math.round(Math.max(0, bestMoverCp - chosenLine.moverCp) * 0.35));
    } else {
      rawDrop = Math.max(0, bestMoverCp - chosenLine.moverCp);
    }
    const cpl = Math.max(0, rawDrop);
    const chosenMoveObj = moveByUci.get(chosenLine.uci)!;
    const chosenIsObviousRecapture = Boolean(
      chosenMoveObj.captured &&
        input.lastMoveToSquare &&
        chosenMoveObj.to === input.lastMoveToSquare &&
        (!hasRealMaia || (maiaProbByUci.get(chosenLine.uci) ?? 0) >= 0.3)
    );
    return {
      uci: chosenLine.uci,
      san: chosenMoveObj.san,
      maiaProb: hasRealMaia ? maiaProbByUci.get(chosenLine.uci) ?? 0 : 0,
      moverCp: chosenLine.moverCp,
      mate: chosenLine.mate,
      bestMoverCp,
      bestMate,
      cpl,
      isSafeBlunder,
      blunderGateStatus: gateOverride ?? blunderGateStatus,
      mateVision,
      closeLossPhase: phaseOverride ?? activeMatchPhase,
      smoothnessIntervention:
        interventionOverride !== undefined ? interventionOverride : formatInterventions(),
      isObviousRecapture: chosenIsObviousRecapture,
      isCriticalPosition,
      matchedSfTop1: !isSafeBlunder && (chosenLine.uci === bestLine.uci || cpl === 0),
      matchedSfTop3: top3UciSet.has(chosenLine.uci),
      critGapCp: Math.max(0, topGap),
      reason,
      topCandidates: buildTopCandidates(weightedCandidates),
    };
  };

  // ============================================================================
  // CLOSE LOSS MODE (Human-Weighted Mode ONLY — 3-Phase Competitive Slide)
  // Plays realistic human chess and naturally barely loses while strictly
  // blocking 1-move Queen hangs, mate-in-1/2 blunders, and bizarre 0% moves.
  // ============================================================================
  const closeLossEnabled = outcome === 'close-loss';
  if (outcome === 'full-loss') {
    const candidates = new Map(sfByUci);
    for (const extra of input.extraBlunderLines ?? []) {
      if (moveByUci.has(extra.uci) && !candidates.has(extra.uci)) candidates.set(extra.uci, extra);
    }
    // MultiPV can end early in a winning position. Never force our own mate
    // just because it was the only move Stockfish finished evaluating.
    if ([...candidates.values()].every(l => (l.mate ?? 0) > 0 || moveByUci.get(l.uci)!.san.endsWith('#'))) {
      for (const [uci, move] of moveByUci) {
        if (!candidates.has(uci) && !move.san.endsWith('#')) {
          candidates.set(uci, { uci, moverCp: 0, mate: null, depth: 0, multipv: 0, pv: [uci] });
        }
      }
    }
    const pool = fullLossPool(chess, ply, bestMoverCp,
      [bestLine, ...[...candidates.values()].filter(l => l !== bestLine)],
      moveByUci, maiaProbByUci, input.positionHistory ?? []);
    const chosen = weightedSample(pool.weighted, rng);
    return makeFinalOutput(chosen.line, pool.phase === 'opening' ? 'human-weighted' : 'full-loss',
      pool.weighted, false, 'Paused during Full Loss', pool.phase);
  }

  if (input.config.mode === 'human-weighted') {
    // Normal-mode probes (Safe Blunder, No-Unusual-#1, Streak Breaker, Governor) all enforce
    // their own mate vision vetoes. A losing probe outside the regular MultiPV pool must not
    // trigger chooseMateDefense and cancel an unrelated safe selection or No-Unusual-#1 override.
    const combined = !closeLossEnabled ? evaluatedLines : [...evaluatedLines, ...(input.extraBlunderLines ?? [])
      .filter(l => !sfByUci.has(l.uci) && moveByUci.has(l.uci))];
    const vision = chooseMateDefense(input.config, ply, combined, moveByUci,
      maiaProbByUci, rng, move => !allowsCleanQueenHangIn1Ply(cleanedFen, move));
    mateVision = vision.status;
    // A mate defense must still pass the existing Close Loss queen guard.
    // Otherwise let the calibrated pool pick from the remaining defenses.
    if (vision.line && (!closeLossEnabled ||
        !allowsCleanQueenHangIn1Ply(cleanedFen, moveByUci.get(vision.line.uci)!))) {
      const phase = !closeLossEnabled ? 'off' : ply <= 20 ? 'opening'
        : bestMoverCp <= -120 || bestMoverCp >= 60 ? 'fighting-down' : 'drifting';
      return makeFinalOutput(vision.line, input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted', [{line: vision.line, weight: 1}],
        false, 'Mate defense', phase);
    }
  }

  if (closeLossEnabled) {
    const closeLossSlipsMade = input.gameState?.closeLossSlipsMade ?? 0;
    const movesSinceCloseLossSlip = input.gameState?.movesSinceCloseLossSlip ?? 4;

    // Combine Stockfish MultiPV lines + extra `searchmoves`-scored Maia candidates
    const clPoolMap = new Map<string, UciCandidateLine>();
    for (const l of evaluatedLines) clPoolMap.set(l.uci, l);
    for (const extra of input.extraBlunderLines ?? []) {
      if (!moveByUci.has(extra.uci)) continue;
      if (!clPoolMap.has(extra.uci)) {
        clPoolMap.set(extra.uci, extra);
      }
    }
    const allClLines = Array.from(clPoolMap.values()).sort((a, b) => b.moverCp - a.moverCp);

    const queenSafe = allClLines.filter((line) => {
      const moveObj = moveByUci.get(line.uci);
      if (!moveObj) return false;
      return !allowsCleanQueenHangIn1Ply(cleanedFen, moveObj);
    });
    const anyAvoidsMate2 = (queenSafe.length ? queenSafe : allClLines).some((l) => !allowsMateIn2(l));
    const noQueenHangLines = queenSafe.filter((l) => !anyAvoidsMate2 || !allowsMateIn2(l));
    const baseSafeClLines =
      noQueenHangLines.length > 0
        ? noQueenHangLines
        : allClLines.filter((l) => !anyAvoidsMate2 || !allowsMateIn2(l));
    const antiSandbagPool = baseSafeClLines.length > 0 ? baseSafeClLines : allClLines;

    const filterMinMaia = (pool: UciCandidateLine[], minProb: number): UciCandidateLine[] => {
      if (!hasRealMaia) return pool;
      const filtered = pool.filter((l) => (maiaProbByUci.get(l.uci) ?? 0) >= minProb);
      return filtered.length > 0 ? filtered : pool;
    };

    const pickByMaia = (
      pool: UciCandidateLine[],
      phase: MatchPhase,
      reason: SelectionReason,
      gateLabel: string
    ): SelectionOutput => {
      const weighted = pool.map((line) => {
        const move = moveByUci.get(line.uci)!;
        const pawnPush = !move.captured && move.piece === 'p' && 'fgh'.includes(move.from[0]);
        const weight = hasRealMaia
          ? Math.max(0.02, Math.pow(maiaProbByUci.get(line.uci) ?? 0.05, 0.85))
          : 1;
        const kingMove = move.piece === 'k' && !move.isKingsideCastle() && !move.isQueensideCastle();
        return { line, weight: weight * (kingMove && ply >= 20 ? 9 : pawnPush && ply <= 40 ? 2 : 1) };
      });
      const chosen = weightedSample(weighted, rng);
      return makeFinalOutput(chosen.line, reason, weighted, false, gateLabel, phase);
    };

    // --- PHASE 1: Normal Competitive Opening (Plies 1–20 / Moves 1–10) ---
    if (ply <= 20) {
      activeMatchPhase = 'opening';
      // Keep an early advantage near equal before it grows into a forced win.
      const openingLead = input.config.bracket === 'under-1000' ? 30 : 45;
      if (ply >= 13 && (bestMoverCp >= openingLead || (bestMate !== null && bestMate > 0))) {
        const equalBand = antiSandbagPool.filter(
          (l) => l.moverCp >= -150 && l.moverCp <= 0 && (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.02)
        );
        if (equalBand.length > 0) {
          return pickByMaia(
            equalBand,
            'opening',
            'close-loss-drift',
            'Close Loss · Phase 1: Equalizing opening'
          );
        }
        const closeOpening = antiSandbagPool.filter(
          (l) => l.mate === null && l.moverCp >= -140 && (bestMate !== null || bestMoverCp - l.moverCp <= 300)
        );
        const commonSafe = filterMinMaia(closeOpening.length ? closeOpening : antiSandbagPool, 0.02);
        const softer = [...commonSafe].sort((a, b) => a.moverCp - b.moverCp).slice(0, 2);
        return pickByMaia(
          softer,
          'opening',
          'close-loss-drift',
          'Close Loss · Phase 1: Soft opening'
        );
      }
      // Normal opening selection can reintroduce a vetoed capture or mate.
      if (noQueenHangLines.length && noQueenHangLines.length < allClLines.length) {
        const safeBest = noQueenHangLines[0].moverCp;
        const safeOpening = noQueenHangLines.filter((l) => safeBest - l.moverCp <= 80);
        return pickByMaia(safeOpening, 'opening', 'human-weighted', 'Close Loss · Phase 1: Safe opening');
      }
      // Otherwise fall through to normal Human-Weighted play tagged `opening` (skip Safe Blunder injection)
      blunderGateStatus = 'Close Loss · Phase 1: Normal opening';
    } else if (
      bestMoverCp <= -120 ||
      (ply > 20 && bestMoverCp >= 60)
    ) {
      // --- PHASE 3: Fighting Resistance (Down >= 1.2 pawns OR Prevent Comebacks / Crushing past Move 10) ---
      activeMatchPhase = 'fighting-down';

      // Prevent Accidental Crushing / Comebacks any time past move 10 (bestMoverCp >= +60)
      if (bestMoverCp >= 60 || (bestMate !== null && bestMate > 0)) {
        // Prefer gradual drift. Allow a missed capture that keeps the game balanced.
        const closeLines = antiSandbagPool.filter(
          (l) => ((bestMate !== null || bestMoverCp <= 500) && l.moverCp >= -140 && l.moverCp <= 100) ||
            (bestMate === null && bestMoverCp - l.moverCp <= 320)
        );
        if (!closeLines.length || (bestMate === 1 && ply >= 48)) {
          return pickByMaia(antiSandbagPool.slice(0, 1), 'fighting-down', 'close-loss-resistance', 'Close Loss · Forced finish');
        }
        const cbSlip = closeLines.filter(
          (l) =>
            l.moverCp >= -280 &&
            l.moverCp <= -90 &&
            (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.025)
        );
        const cb12 =
          cbSlip.length > 0
            ? cbSlip
            : closeLines.filter(
                (l) =>
                  l.moverCp >= -320 &&
                  l.moverCp <= 30 &&
                  (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.12)
              );
        const cb08 =
          cb12.length > 0
            ? cb12
            : closeLines.filter(
                (l) =>
                  l.moverCp >= -360 &&
                  l.moverCp <= 50 &&
                  (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.08)
              );
        if (cb08.length > 0) {
          return pickByMaia(
            cb08,
            ply < 52 ? 'drifting' : 'fighting-down',
            ply < 52 ? 'close-loss-drift' : 'close-loss-resistance',
            ply < 52
              ? 'Close Loss · Phase 2: Missed refutation'
              : 'Close Loss · Phase 3: Missed comeback'
          );
        }
        // When common moves all win, prefer a quiet alternative within one minor piece.
        const alternatives = closeLines.filter((l) => l.moverCp < bestMoverCp);
        const lowestCommon = [...filterMinMaia(alternatives.length ? alternatives : closeLines, 0.02)]
          .sort((a, b) => a.moverCp - b.moverCp)
          .slice(0, 1);
        return pickByMaia(
          lowestCommon,
          ply < 52 ? 'drifting' : 'fighting-down',
          ply < 52 ? 'close-loss-drift' : 'close-loss-resistance',
          'Close Loss · Phase 3: Gentle decline'
        );
      }

      // Once behind, allow a missed defense instead of prolonging every endgame.
      if (ply >= 24 && bestMoverCp <= -120) {
        // If every evaluated continuation is a forced loss, don't shuffle to
        // prolong it. Still rule out immediate mates and clean queen hangs.
        const forcedLoss = allClLines.every((l) => l.mate !== null && l.mate < 0);
        if (forcedLoss && queenSafe.length) {
          const finish = queenSafe.filter((l) => l.mate === -2);
          if (finish.length) {
            return pickByMaia(finish, 'fighting-down', 'close-loss-resistance', 'Close Loss · Forced loss');
          }
        }
        // Otherwise keep the one/two-move mate and queen safety vetoes above.
        const missedThreat = noQueenHangLines.filter(
          (l) => l.mate !== null && l.mate <= -3
        );
        if (missedThreat.length) {
          const shortest = Math.max(...missedThreat.map((l) => l.mate!));
          const nearMate = missedThreat.filter((l) => l.mate === shortest);
          return pickByMaia(
            nearMate,
            'fighting-down',
            'close-loss-resistance',
            'Close Loss · Phase 3: Missed defense'
          );
        }
        const endgamePool = filterMinMaia(antiSandbagPool, 0.005).filter(
          (l) => l.uci === bestLine.uci || bestMoverCp - l.moverCp <= 195
        );
        const poolToUse = endgamePool.length > 0 ? endgamePool : filterMinMaia(antiSandbagPool, 0.08);
        const hasAlt = poolToUse.some((l) => l.uci !== bestLine.uci);
        const weighted = poolToUse.map((line) => {
          const mv = moveByUci.get(line.uci)!;
          const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
          const maiaProb = maiaProbByUci.get(line.uci) ?? 0.08;
          // Favor premature king activity over counterattacks that restart the game.
          const advances = mv.color === 'w' ? mv.to[1] > mv.from[1] : mv.to[1] < mv.from[1];
          const activity = mv.piece === 'k' ? (advances ? 48 : 8) : mv.captured || mv.san.endsWith('+') ? 0.25 : 1;
          let w = (hasRealMaia ? Math.pow(maiaProb, 0.72) : 1) * Math.exp(-cpDrop / 190) * activity;
          if (hasAlt && line.uci === bestLine.uci) w *= 0.28;
          if (hasAlt && top3UciSet.has(line.uci)) w *= 0.55;
          return { line, weight: Math.max(0.02, w) };
        });
        const chosen = weightedSample(weighted, rng);
        return makeFinalOutput(
          chosen.line,
          'close-loss-resistance',
          weighted,
          false,
          'Close Loss · Phase 3: Endgame conversion',
          'fighting-down'
        );
      }

      // Defend competitively before move 13.
      const fightPool = filterMinMaia(antiSandbagPool, 0.08).filter(
        (l) => l.uci === bestLine.uci || bestMoverCp - l.moverCp <= 165
      );
      const poolToUse = fightPool.length > 0 ? fightPool : filterMinMaia(antiSandbagPool, 0.08);
      const hasCloseAlt = poolToUse.some(
        (l) => l.uci !== bestLine.uci && bestMoverCp - l.moverCp <= 115
      );
      const hasDeepFightAlt = poolToUse.some((l) => !top3UciSet.has(l.uci));
      const weighted = poolToUse.map((line) => {
        const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
        const maiaProb = maiaProbByUci.get(line.uci) ?? 0.08;
        let w = (hasRealMaia ? Math.pow(maiaProb, 0.78) : 1) * Math.exp(-cpDrop / 115);
        if (hasCloseAlt && line.uci === bestLine.uci) w *= 0.28;
        if (hasDeepFightAlt && !top3UciSet.has(line.uci)) w *= 1.65;
        return { line, weight: Math.max(0.02, w) };
      });
      const chosen = weightedSample(weighted, rng);
      return makeFinalOutput(
        chosen.line,
        'close-loss-resistance',
        weighted,
        false,
        'Close Loss · Phase 3: Fighting Down',
        'fighting-down'
      );
    } else {
      // --- PHASE 2: Controlled Realistic Drift (Moves 11–26+, bestMoverCp > -120) ---
      activeMatchPhase = 'drifting';

      // 2A. Never Crush Opponent if bestMoverCp >= +60 (or forced mate)
      if (bestMoverCp >= 60 || (bestMate !== null && bestMate > 0)) {
        const preferredSlip = antiSandbagPool.filter(
          (l) =>
            l.moverCp >= -320 &&
            l.moverCp <= -110 &&
            (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.14)
        );
        const equalBand14 =
          preferredSlip.length > 0
            ? preferredSlip
            : antiSandbagPool.filter(
                (l) =>
                  l.moverCp >= -360 &&
                  l.moverCp <= 40 &&
                  (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.14)
              );
        const equalBand08 =
          equalBand14.length > 0
            ? equalBand14
            : antiSandbagPool.filter(
                (l) =>
                  l.moverCp >= -380 &&
                  l.moverCp <= 50 &&
                  (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.08)
              );
        if (equalBand08.length > 0) {
          return pickByMaia(
            equalBand08,
            'drifting',
            'close-loss-drift',
            'Close Loss · Phase 2: Missed refutation'
          );
        }
        // If every safe move is > +50, pick the softest common Maia >= 0.08 move (never hangs Queen or M2!)
        const lowestSafe = [...filterMinMaia(antiSandbagPool, 0.08)]
          .sort((a, b) => a.moverCp - b.moverCp)
          .slice(0, 3);
        return pickByMaia(
          lowestSafe,
          'drifting',
          'close-loss-drift',
          'Close Loss · Phase 2: Soft drift'
        );
      }

      // 2B. Inject Realistic Rating-Appropriate Slips (-130 to -320 cp, Maia >= 0.14)
      // Allow additional slips whenever opponent hands position back above -120 cp
      if (closeLossSlipsMade === 0 || movesSinceCloseLossSlip >= 2 || bestMoverCp >= 0) {
        const slipPrimary = antiSandbagPool.filter((l) => {
          const cpDrop = bestMoverCp - l.moverCp;
          return (
            l.moverCp >= -320 &&
            l.moverCp <= -130 &&
            cpDrop >= 80 &&
            cpDrop <= 380 &&
            (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.14)
          );
        });
        const slipFallback =
          slipPrimary.length > 0
            ? slipPrimary
            : ply >= 22
            ? antiSandbagPool.filter((l) => {
                const cpDrop = bestMoverCp - l.moverCp;
                return (
                  l.moverCp >= -340 &&
                  l.moverCp <= -130 &&
                  cpDrop >= 80 &&
                  cpDrop <= 380 &&
                  (!hasRealMaia || (maiaProbByUci.get(l.uci) ?? 0) >= 0.025)
                );
              })
            : [];
        const slipChance =
          closeLossSlipsMade === 0 ? 0.95 : 0.80;
        if (slipFallback.length > 0 && rng() < slipChance) {
          return pickByMaia(
            slipFallback,
            'drifting',
            'close-loss-drift',
            'Close Loss · Phase 2: Drift Slip'
          );
        }
      }

      // 2C. Gentle Natural Drift Fallback (realistic 50–90 ACPL, Top-1 <= 36%, Top-3 <= 62%)
      const gentleBand = filterMinMaia(antiSandbagPool, 0.01).filter(
        (l) => l.moverCp >= -220 && l.moverCp <= 10 && (l.uci === bestLine.uci || bestMoverCp - l.moverCp <= 145)
      );
      const driftPool = gentleBand.length > 0 ? gentleBand : filterMinMaia(antiSandbagPool, 0.08);
      const hasDriftAlt = driftPool.some((l) => l.uci !== bestLine.uci);
      const hasDeepDriftAlt = driftPool.some((l) => !top3UciSet.has(l.uci));
      const weightedDrift = driftPool.map((line) => {
        const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
        const maiaProb = maiaProbByUci.get(line.uci) ?? 0.08;
        const sweetSpot = cpDrop >= 25 && cpDrop <= 130 ? 1.65 : cpDrop > 130 ? 0.60 : 0.80;
        let w = (hasRealMaia ? Math.pow(maiaProb, 0.75) : 1) * sweetSpot;
        const move = moveByUci.get(line.uci)!;
        if (move.piece === 'k') w *= 18;
        if (!move.captured && move.piece === 'p' && 'fgh'.includes(move.from[0])) w *= 2;
        if (hasDriftAlt && line.uci === bestLine.uci) w *= 0.20;
        if (hasDeepDriftAlt && top3UciSet.has(line.uci)) w *= 0.45;
        return { line, weight: Math.max(0.02, w) };
      });
      const chosenDrift = weightedSample(weightedDrift, rng);
      return makeFinalOutput(
        chosenDrift.line,
        'close-loss-drift',
        weightedDrift,
        false,
        'Close Loss · Phase 2: Natural drift',
        'drifting'
      );
    }
  }

  // --- Always Take Trivial Forced Mate <= 3 Immediately ---
  if (hasForcedMateIn3(bestLine)) {
    return makeFinalOutput(
      bestLine,
      'punisher-mate',
      evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 })),
      false,
      input.config.safeBlundersEnabled ? 'Skipped: forced mate <= 3' : 'Off (enable in Settings)'
    );
  }

  // ============================================================================
  // SAFE BLUNDER SWITCH (Human-Weighted Mode ONLY, Low-Time OFF)
  // Injects 1–2 realistic, non-game-losing blunders (>= 200 cp) per game while
  // enforcing strict safety vetoes (no 1-ply Q/R hang, no mate allowed, no hole digging).
  // ============================================================================
  const safeBlundersMade = input.gameState?.safeBlundersMade ?? 0;
  const movesSinceLastBlunder = input.gameState?.movesSinceLastBlunder ?? 8;
  const armedBlunder = Boolean(input.gameState?.armedBlunder);
  const blunderBudget = input.config.safeBlunderBudget ?? 1;

  const positionFloorCp = input.config.bracket === 'under-1000' ? -20 : 50;
  const passesPositionFloor = bestMoverCp >= positionFloorCp;

  const safeBlunderEligible =
    !closeLossEnabled &&
    input.config.mode === 'human-weighted' &&
    input.config.safeBlundersEnabled &&
    !input.config.lowTimeMode &&
    safeBlundersMade < blunderBudget &&
    (armedBlunder || (ply >= 20 && movesSinceLastBlunder >= 8));

  if (input.config.mode === 'human-weighted' && input.config.safeBlundersEnabled) {
    if (input.config.lowTimeMode) {
      blunderGateStatus = 'Skipped: Low Time active';
    } else if (safeBlundersMade >= blunderBudget) {
      blunderGateStatus = `Budget reached (${safeBlundersMade}/${blunderBudget})`;
    } else if (!armedBlunder && ply < 20) {
      blunderGateStatus = `Skipped: ply ${ply} < 20`;
    } else if (!armedBlunder && movesSinceLastBlunder < 8) {
      blunderGateStatus = `Skipped: cooldown ${movesSinceLastBlunder}/8 moves`;
    } else if (!passesPositionFloor) {
      const sign = bestMoverCp >= 0 ? '+' : '';
      const floorSign = positionFloorCp >= 0 ? '+' : '';
      blunderGateStatus = `Skipped: eval ${sign}${Math.round(bestMoverCp)} cp < ${floorSign}${positionFloorCp} cp floor`;
    }
  }

  if (safeBlunderEligible && passesPositionFloor) {
    // Combine Stockfish MultiPV lines + extra `searchmoves`-scored Maia candidates
    const blunderPoolMap = new Map<string, UciCandidateLine>();
    for (const l of evaluatedLines) blunderPoolMap.set(l.uci, l);
    for (const extra of input.extraBlunderLines ?? []) {
      if (!moveByUci.has(extra.uci)) continue;
      if (!blunderPoolMap.has(extra.uci)) {
        blunderPoolMap.set(extra.uci, extra);
      }
    }
    const allBlunderCandidates = Array.from(blunderPoolMap.values()).filter(
      (line) => line.uci !== bestLine.uci
    );

    const passesNonNegotiableSafeBlunderVetoes = (line: UciCandidateLine): boolean => {
      // Never allow forced mate against us
      if (line.mate !== null && line.mate < 0) return false;
      if (line.moverCp <= -50000) return false;
      const moveObj = moveByUci.get(line.uci);
      if (!moveObj) return false;
      // Never hang a Queen or Rook cleanly in 1 move or allow 1-ply mate
      if (allowsCleanQueenOrRookHangIn1Ply(cleanedFen, moveObj)) return false;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, Math.max(200, bestMoverCp - line.moverCp))) {
        return false;
      }
      return true;
    };

    const minBlunderDropCp = armedBlunder ? 180 : 200;
    const tier1MinDropCp = armedBlunder ? 180 : 205;
    const tier2MaxDropCp = armedBlunder ? 450 : 285;
    let rngSkippedCandidate: { tier: string; san: string; drop: number } | null = null;

    // --- TIER 1: Cushion Blunder (Preferred, Zero Risk of Losing) ---
    // Eligible whenever bestMoverCp >= +340 (or forced mate >= M4)
    const isTier1Eligible =
      (bestMate === null && bestMoverCp >= 340) || (bestMate !== null && bestMate >= 4);

    if (isTier1Eligible) {
      const filterTier1 = (minMaia: number) =>
        allBlunderCandidates.filter((line) => {
          if (!passesNonNegotiableSafeBlunderVetoes(line)) return false;
          // MUST keep clearly winning (>= +140 cp) and non-losing
          if (line.moverCp < 140) return false;

          if (bestMate !== null && bestMate >= 4) {
            // Missing a non-trivial mate-in-4+ into a winning non-mate line
            if (line.mate !== null && line.mate > 0 && line.mate <= 3) return false;
          } else {
            const cpDrop = bestMoverCp - line.moverCp;
            if (cpDrop < tier1MinDropCp || cpDrop > 450) return false;
          }

          if (hasRealMaia) {
            return (maiaProbByUci.get(line.uci) ?? 0) >= minMaia;
          }
          const moveObj = moveByUci.get(line.uci)!;
          return (
            !moveObj.san.includes('x') ||
            (moveObj.captured ? PIECE_VALUES[moveObj.captured] >= 100 : true)
          );
        });

      const primaryT1 = filterTier1(0.08);
      const tier1Cands = primaryT1.length > 0 ? primaryT1 : filterTier1(armedBlunder ? 0.025 : 0.04);
      const tier1Chance = safeBlundersMade === 0 ? 0.68 : 0.48;

      if (tier1Cands.length > 0) {
        if (armedBlunder || rng() < tier1Chance) {
          const weightedT1 = tier1Cands.map((line) => ({
            line,
            weight: hasRealMaia
              ? Math.max(0.05, maiaProbByUci.get(line.uci) ?? 0.05)
              : Math.max(0.1, 1 - Math.abs(bestMoverCp - line.moverCp - 290) / 300),
          }));
          const chosen = weightedSample(weightedT1, rng);
          const chosenDrop = Math.round(
            bestMate !== null && bestMate >= 4 && chosen.line.mate === null
              ? Math.min(450, Math.max(250, 500 - Math.min(250, Math.max(0, chosen.line.moverCp - 140))))
              : Math.max(0, bestMoverCp - chosen.line.moverCp)
          );
          const maiaPct = Math.round((maiaProbByUci.get(chosen.line.uci) ?? 0) * 100);
          return makeFinalOutput(
            chosen.line,
            'safe-blunder-cushion',
            [...weightedT1, { line: bestLine, weight: 0.15 }],
            true,
            `Fired (Tier 1 Cushion, -${chosenDrop} cp, Maia ${maiaPct}%)`
          );
        } else {
          const topT1 = tier1Cands[0];
          rngSkippedCandidate = {
            tier: 'Tier 1',
            san: moveByUci.get(topT1.uci)!.san,
            drop: Math.round(Math.max(0, bestMoverCp - topT1.moverCp)),
          };
        }
      }
    }

    // --- TIER 2: Recoverable Human Oversight (Equal / Slight-Edge Backup) ---
    // Only past move 14 (ply >= 28) if safeBlundersMade === 0 (or explicitly armed)
    const isTier2Eligible =
      bestMate === null && ((ply >= 28 && safeBlundersMade === 0) || armedBlunder);
    const tier2PostFloor = input.config.bracket === 'under-1000' ? -140 : -75;

    if (isTier2Eligible) {
      const filterTier2 = (minMaia: number) =>
        allBlunderCandidates.filter((line) => {
          if (!passesNonNegotiableSafeBlunderVetoes(line)) return false;
          const cpDrop = bestMoverCp - line.moverCp;
          if (cpDrop < minBlunderDropCp || cpDrop > tier2MaxDropCp) return false;
          if (line.moverCp < tier2PostFloor) return false;

          if (hasRealMaia) {
            return (maiaProbByUci.get(line.uci) ?? 0) >= minMaia;
          }
          return line.multipv <= 8;
        });

      const primaryT2 = filterTier2(armedBlunder ? 0.08 : 0.14);
      const tier2Cands =
        primaryT2.length > 0 ? primaryT2 : armedBlunder ? filterTier2(0.025) : ply >= 36 ? filterTier2(0.08) : [];
      const tier2Chance = ply >= 40 ? 0.38 : 0.28;

      if (tier2Cands.length > 0) {
        if (armedBlunder || rng() < tier2Chance) {
          const weightedT2 = tier2Cands.map((line) => ({
            line,
            weight: hasRealMaia
              ? Math.max(0.08, maiaProbByUci.get(line.uci) ?? 0.08)
              : Math.max(0.1, 1 - (bestMoverCp - line.moverCp - minBlunderDropCp) / 150),
          }));
          const chosen = weightedSample(weightedT2, rng);
          const chosenDrop = Math.round(Math.max(0, bestMoverCp - chosen.line.moverCp));
          const maiaPct = Math.round((maiaProbByUci.get(chosen.line.uci) ?? 0) * 100);
          return makeFinalOutput(
            chosen.line,
            'safe-blunder-oversight',
            [...weightedT2, { line: bestLine, weight: 0.15 }],
            true,
            `Fired (Tier 2 Oversight, -${chosenDrop} cp, Maia ${maiaPct}%)`
          );
        } else if (!rngSkippedCandidate) {
          const topT2 = tier2Cands[0];
          rngSkippedCandidate = {
            tier: 'Tier 2',
            san: moveByUci.get(topT2.uci)!.san,
            drop: Math.round(Math.max(0, bestMoverCp - topT2.moverCp)),
          };
        }
      }
    }

    if (rngSkippedCandidate) {
      blunderGateStatus = `Skipped: RNG roll (${rngSkippedCandidate.tier} ready: ${rngSkippedCandidate.san} -${rngSkippedCandidate.drop} cp)`;
    } else {
      // Find closest veto-passing candidate drop for clear diagnostic visibility
      let closestSafeDrop: number | null = null;
      for (const cand of allBlunderCandidates) {
        if (!passesNonNegotiableSafeBlunderVetoes(cand)) continue;
        const d = Math.round(Math.max(0, bestMoverCp - cand.moverCp));
        if (d <= 450 && (closestSafeDrop === null || d > closestSafeDrop)) {
          closestSafeDrop = d;
        }
      }
      const rangeStr = armedBlunder ? '180-450' : '200-450';
      blunderGateStatus = `Skipped: no safe ${rangeStr} cp candidate (closest: ${
        closestSafeDrop !== null ? `-${closestSafeDrop} cp` : 'none'
      })`;
    }
  }

  // --- Always Take Forced Mate <= 4 Immediately (unless it's a quiet < 12% Maia M4 with a winning human move!) ---
  if (hasForcedMateIn4(bestLine)) {
    const skipObscureQuietM4 =
      isQuietUnusualTop1 &&
      bestMaiaProbEarly < UNUSUAL_TOP1_MAIA_FLOOR &&
      bestMate === 4 &&
      getNoUnusualAlternatives(150, true).length > 0;
    if (!skipObscureQuietM4) {
      return makeFinalOutput(
        bestLine,
        'punisher-mate',
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
      );
    }
  }

  // Post-Safe-Blunder Tightening: once a Safe Blunder has been played this game,
  // tighten imperfection rates so RyanEngine smoothly converts the win!
  const postBlunderTighten = safeBlundersMade > 0 ? 0.5 : 1.0;

  // --- Always Punish Cleanly Hanging Enemy Queen/Rook (> 300 cp gap & Maia >= 0.04) Immediately ---
  // Never fire on a quiet non-obvious < 8% Maia #1 move (No-Unusual-#1 Rule), and skip when
  // #2 is ALREADY >= +350 (already up a full Rook/piece) so mop-ups flow smoothly through Cruise Control + Governor!
  const bestMaiaProb = maiaProbByUci.get(bestLine.uci) ?? 0;
  if (
    secondLine &&
    effectiveCpDrop(secondLine) > 300 &&
    secondLine.moverCp < 350 &&
    !isQuietUnusualTop1 &&
    (!hasRealMaia || bestMaiaProb >= 0.04)
  ) {
    return makeFinalOutput(
      bestLine,
      'punisher-blunder',
      evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
    );
  }

  // ============================================================================
  // GUARD 1: 2-Move Consecutive #1 (>= 2) & 0.0 cp (>= 4) Streak Breaker
  // Breaks short and mid-game accuracy bursts cleanly by selecting a plausible non-#1
  // Maia-2 move (Maia >= 10%, cpl 30-115 cp, passing Queen-hang & Mate Vision)
  // while down-weighting Stockfish #1 to 0.15x.
  // ============================================================================
  if (
    hardStreakBreakerArmed &&
    !isObviousRecapture &&
    (!isForcedCheckEvasion || consecutiveZeroCpl >= 4) &&
    !isMajorPieceRescue &&
    !hasForcedMateIn4(bestLine)
  ) {
    const filterStreakAlts = (minMaia: number, minDrop: number, maxDrop: number) =>
      allScoredLines.filter((line) => {
        if (line.uci === bestLine.uci) return false;
        if (isQuietUnusualZeroCpl(line)) return false;
        const moveObj = moveByUci.get(line.uci);
        if (!moveObj) return false;
        const cpDrop = effectiveCpDrop(line);
        if (cpDrop < minDrop || cpDrop > maxDrop) return false;
        if (!passesActiveMateVision(line)) return false;
        if (allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) return false;
        if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;
        if (bestMoverCp >= 220 && line.moverCp < 100 && !(line.mate !== null && line.mate > 0)) return false;
        if (bestMoverCp >= -50 && line.moverCp <= -200) return false;
        if (hasRealMaia) {
          return (maiaProbByUci.get(line.uci) ?? 0) >= minMaia;
        }
        return true;
      });

    const primaryStreakAlts = filterStreakAlts(0.10, 30, 115);
    let streakAlts =
      primaryStreakAlts.length > 0
        ? primaryStreakAlts
        : consecutiveZeroCpl >= 4
        ? filterStreakAlts(0.04, 11, bestMoverCp >= 300 ? 220 : 155)
        : filterStreakAlts(0.10, 15, 115);
    // Endgame / defending 0-cp streak safety net: if every top move is within 10 cp except a slightly softer
    // non-blunder move (11-240 cp, still keeping winning >= +100 or non-blunder), break the 0-cp streak!
    if (streakAlts.length === 0 && consecutiveZeroCpl >= 4) {
      streakAlts = filterStreakAlts(0.005, 11, bestMoverCp >= 300 || bestMoverCp <= -250 ? 240 : 210);
    }

    if (streakAlts.length > 0) {
      activeInterventions.add('Streak Breaker');
      const altWeighted = streakAlts.map((line) => {
        const cpDrop = effectiveCpDrop(line);
        const p = maiaProbByUci.get(line.uci) ?? 0.12;
        let w = (hasRealMaia ? Math.pow(p, 0.90) : 1) * Math.exp(-cpDrop / 160);
        if (rollingGovernorActive && !top3UciSet.has(line.uci)) {
          w *= GOVERNOR_DEEP_BOOST;
          activeInterventions.add('Top-3 Governor');
        }
        return { line, weight: Math.max(0.02, w) };
      });
      const chosenAlt = weightedSample(altWeighted, rng);
      const altTotalW = altWeighted.reduce((acc, it) => acc + it.weight, 0);
      // Record SF #1 down-weighted to 0.15x in diagnostics while selecting cleanly among alternatives
      const displayCandidates = [
        ...altWeighted,
        { line: bestLine, weight: altTotalW * HARD_STREAK_BREAKER_TOP1_WEIGHT },
      ];
      return makeFinalOutput(
        chosenAlt.line,
        input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted',
        displayCandidates
      );
    }
  }

  // ============================================================================
  // GUARD 2: Strict Human-Plausibility Floor on SF #1 (Quiet < 12% Maia Ban)
  // Prevents safety vetoes or sharp engine lines from forcing < 12% Maia quiet
  // Stockfish #1 moves whenever a safe human alternative exists (<= 140-245 cp).
  // ============================================================================
  if (isQuietUnusualTop1 && bestMaiaProbEarly < UNUSUAL_TOP1_MAIA_FLOOR) {
    const alts140 = getNoUnusualAlternatives(140, false);
    const alts150 = alts140.length > 0 ? alts140 : getNoUnusualAlternatives(150, false);
    const altsWide = getNoUnusualAlternatives(245, true);
    // Prefer a genuinely human move (>= 12% Maia, then >= 8% Maia) from the acceptable band
    const strongHumanAlts150 = alts150.filter((l) => (maiaProbByUci.get(l.uci) ?? 0) >= 0.12);
    const humanAlts150 = alts150.filter((l) => (maiaProbByUci.get(l.uci) ?? 0) >= 0.08);
    const humanAltsWide = altsWide.filter((l) => (maiaProbByUci.get(l.uci) ?? 0) >= 0.10);
    // For obscure (< 12% Maia) computer-only study wins (e.g. 0.1% pawn breakthrough vs 98% Kg7 = 0.00),
    // prefer an overwhelmingly natural human move (Maia >= 25%) that stays equal/non-losing (>= -20 cp).
    const studyMissAlts =
      altsWide.length === 0 && bestMaiaProbEarly < UNUSUAL_TOP1_MAIA_FLOOR && bestMoverCp >= 200
        ? allScoredLines.filter((line) => {
            if (line.uci === bestLine.uci) return false;
            const moveObj = moveByUci.get(line.uci);
            if (!moveObj) return false;
            if ((maiaProbByUci.get(line.uci) ?? 0) < 0.25) return false;
            if (line.moverCp < -20) return false;
            if (!passesActiveMateVision(line)) return false;
            if (!bestMoveHangsQueenIn1Ply && allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) return false;
            if (hangsMajorPieceCleanly(cleanedFen, moveObj, 200)) return false;
            return true;
          })
        : [];
    const naturalPool =
      strongHumanAlts150.length > 0
        ? strongHumanAlts150
        : humanAlts150.length > 0
        ? humanAlts150
        : humanAltsWide.length > 0
        ? humanAltsWide
        : alts150.length > 0
        ? alts150
        : altsWide.length > 0
        ? altsWide
        : studyMissAlts;
    if (naturalPool.length > 0) {
      activeInterventions.add('No-Unusual-#1');
      const sortedNatural = [...naturalPool].sort(
        (a, b) => (maiaProbByUci.get(b.uci) ?? 0) - (maiaProbByUci.get(a.uci) ?? 0)
      );
      const weightedNat = sortedNatural.map((line) => {
        const cpDrop = effectiveCpDrop(line);
        const p = maiaProbByUci.get(line.uci) ?? 0.10;
        let w = Math.pow(Math.max(0.01, p), 1.25) * Math.exp(-cpDrop / 180);
        if (rollingGovernorActive && isGovernorDeepCandidate(line, 20, 140, 0.10)) {
          w *= GOVERNOR_DEEP_BOOST;
          activeInterventions.add('Top-3 Governor');
        }
        return { line, weight: Math.max(0.01, w) };
      });
      const chosenNat =
        sortedNatural.length === 1 ? weightedNat[0] : weightedSample(weightedNat, rng);
      const natTotal = weightedNat.reduce((acc, it) => acc + it.weight, 0);
      const chosenNatDrop = effectiveCpDrop(chosenNat.line);
      const natReason: SelectionReason =
        chosenNatDrop > input.config.maxCpDrop &&
        bestMoverCp >= (input.config.cruiseMinBestCp ?? 250) &&
        chosenNat.line.moverCp >= (input.config.cruiseFloorCp ?? 150)
          ? 'cruise-control'
          : input.config.lowTimeMode
          ? 'low-time-practical'
          : 'human-weighted';
      return makeFinalOutput(
        chosenNat.line,
        natReason,
        [...weightedNat, { line: bestLine, weight: natTotal * UNUSUAL_TOP1_SUPPRESSION }]
      );
    }
  }

  // Dynamic Rolling Top-1/Top-3 Governor strength: baseline 2.5x / 0.15x (#1) / 0.45x (#2-#3) per spec,
  // escalating smoothly when rolling Top-1 > 44% or Top-3 > 65% so even 15-move games hit target bands cleanly.
  const govDeepBoost =
    rollingTop3Rate >= 0.66 || rollingTop1Rate >= 0.44
      ? 14.0
      : rollingTop3Rate > 0.64 || rollingTop1Rate > 0.42
      ? 5.5
      : GOVERNOR_DEEP_BOOST;
  const govTop1Dampen =
    rollingTop1Rate >= 0.44 || rollingTop3Rate >= 0.66
      ? 0.02
      : GOVERNOR_TOP1_SUPPRESS;
  const govTop23Dampen =
    rollingTop3Rate >= 0.66
      ? 0.06
      : rollingTop3Rate > 0.64
      ? 0.22
      : GOVERNOR_TOP23_SOFTEN;

  // ============================================================================
  // MECHANIC 1: Advantage Relaxation ("Human Cruise Control" — Zero-Risk Mistakes)
  // Runs first whenever comfortably ahead (>= cruiseMinBestCp) so winning games
  // cruise via natural practical human moves while staying >= cruiseFloorCp!
  // ============================================================================
  const cruiseMinBestCp = input.config.cruiseMinBestCp ?? 250;
  const cruiseFloorCp = input.config.cruiseFloorCp ?? 150;

  if (
    imperfectionActive &&
    ((bestMate === null && bestMoverCp >= cruiseMinBestCp) ||
      (bestMate !== null && bestMate >= 5))
  ) {
    const effectiveCruiseMax = Math.min(
      HARD_CRUISE_CEILING,
      Math.max(input.config.maxCpDrop, Math.round(input.config.cruiseDropMax * impScale.cruiseScale))
    );

    const rawCruisePool = allScoredLines.filter((line) => {
      if (line.uci === bestLine.uci) return true;
      const moveObj = moveByUci.get(line.uci)!;
      const cpDrop = effectiveCpDrop(line);
      if (cpDrop > effectiveCruiseMax) return false;
      // MUST keep the position clearly winning (>= cruiseFloorCp) and allow no forced mate!
      if (line.moverCp < cruiseFloorCp) return false;
      if (!passesActiveMateVision(line)) return false;
      if (!input.config.lowTimeMode && allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) return false;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;

      if (hasRealMaia) {
        return (maiaProbByUci.get(line.uci) ?? 0) >= 0.015;
      }
      return true;
    });
    const nonUnusualCruise = rawCruisePool.filter((l) => !isQuietUnusualZeroCpl(l));
    const cruisePool = nonUnusualCruise.length > 0 ? nonUnusualCruise : rawCruisePool;

    if (cruisePool.length >= 2) {
      const temperature = Math.max(0.25, input.config.temperature);
      // In Human Cruise Control, prefer natural practical Maia moves (safe trades,
      // king safety, passed pawns) over Stockfish's sharpest computer line!
      const scored = cruisePool.map((line) => {
        const moveObj = moveByUci.get(line.uci)!;
        const cpDrop = effectiveCpDrop(line);
        const maiaProb = maiaProbByUci.get(line.uci) ?? 0.025;
        const practical = cruiseControlPracticalBonus(moveObj);
        const maiaTerm = hasRealMaia
          ? 0.58 * Math.log(Math.max(1e-3, maiaProb))
          : -cpDrop / 180;
        // Very light Stockfish penalty so safe simpler human lines (#2-#8) get played naturally
        const sfTerm = hasRealMaia ? -0.06 * (cpDrop / 100) : 0;
        const blitzTerm = input.config.lowTimeMode ? practicalBlitzBonus(moveObj, bestMoverCp) : 0;
        // Encourage natural variety among safe #2-#8 winning moves instead of hugging SF #1
        const top1Dampen = line.uci === bestLine.uci ? -1.15 : 0;
        const deepSafeLift = !top3UciSet.has(line.uci) && (!hasRealMaia || maiaProb >= 0.015) ? 0.85 : 0;

        return {
          line,
          logit: (maiaTerm + sfTerm + practical + blitzTerm + top1Dampen + deepSafeLift) / temperature,
        };
      });

      const maxLogit = Math.max(...scored.map((s) => s.logit));
      const hasCruiseQuietAlt = cruisePool.some((l) => top2To5UciSet.has(l.uci));
      const hasCruiseDeepAlt =
        top3StreakBreakerArmed && cruisePool.some((l) => isSafePlausibleDeepAlt(l, false));
      const hasCruiseGovPrimary =
        rollingGovernorActive &&
        cruisePool.some((l) => isGovernorDeepCandidate(l, 35, 115, 0.10));
      const hasCruiseGovSecondary =
        rollingGovernorActive &&
        !hasCruiseGovPrimary &&
        cruisePool.some((l) => isGovernorDeepCandidate(l, 15, 160, 0.06));
      const hasCruiseGovCeiling =
        rollingGovernorActive &&
        !hasCruiseGovPrimary &&
        !hasCruiseGovSecondary &&
        rollingTop3Rate > 0.66 &&
        cruisePool.some((l) => isGovernorDeepCandidate(l, 0, effectiveCruiseMax, 0.03));
      const hasCruiseGovDeep = hasCruiseGovPrimary || hasCruiseGovSecondary || hasCruiseGovCeiling;
      const cruiseDeepBoost =
        consecutiveTop3Streak > top3StreakCap
          ? TOP3_STREAK_DEEP_BOOST_EXTRA
          : TOP3_STREAK_DEEP_BOOST;
      const cruiseTop3Dampen =
        consecutiveTop3Streak > top3StreakCap
          ? TOP3_STREAK_TOP3_DAMPEN_EXTRA
          : TOP3_STREAK_TOP3_DAMPEN;
      const weighted = scored.map((s) => {
        let weight = Math.exp(s.logit - maxLogit);
        if (streakBreakerArmed && s.line.uci === bestLine.uci) {
          weight *= STREAK_BREAKER_TOP1_PENALTY;
        }
        if (isQuietUnusualTop1 && s.line.uci === bestLine.uci) {
          weight *= UNUSUAL_TOP1_SUPPRESSION;
          activeInterventions.add('No-Unusual-#1');
        }
        if (quietCriticalRelaxArmed && hasCruiseQuietAlt && s.line.uci === bestLine.uci) {
          weight *= QUIET_CRITICAL_TOP1_PENALTY;
        }
        if (hasCruiseGovDeep) {
          activeInterventions.add('Top-3 Governor');
          const isGovMatch = hasCruiseGovPrimary
            ? isGovernorDeepCandidate(s.line, 35, 125, 0.10)
            : hasCruiseGovSecondary
            ? isGovernorDeepCandidate(s.line, 15, 160, 0.06)
            : isGovernorDeepCandidate(s.line, 0, effectiveCruiseMax, 0.03);
          if (isGovMatch) {
            weight *= govDeepBoost;
          } else if (s.line.uci === bestLine.uci) {
            weight *= govTop1Dampen;
          } else if (top3UciSet.has(s.line.uci)) {
            weight *= govTop23Dampen;
          }
        } else if (rollingGovernorActive && s.line.uci === bestLine.uci) {
          activeInterventions.add('Top-3 Governor');
          weight *= govTop1Dampen;
        }
        if (hasCruiseDeepAlt) {
          if (isSafePlausibleDeepAlt(s.line, false)) {
            weight *= cruiseDeepBoost;
          } else if (top3UciSet.has(s.line.uci)) {
            weight *= cruiseTop3Dampen;
          }
        }
        return { line: s.line, weight };
      });

      const chosen = weightedSample(weighted, rng);
      const chosenCpDrop = bestMoverCp - chosen.line.moverCp;
      return makeFinalOutput(
        chosen.line,
        chosenCpDrop > input.config.maxCpDrop
          ? 'cruise-control'
          : input.config.lowTimeMode
          ? 'low-time-practical'
          : 'human-weighted',
        weighted
      );
    }
  }

  // ============================================================================
  // MECHANIC 2: Imperfect Critical-Position Handling (Break High Critical Streak)
  // ============================================================================
  if (imperfectionActive && isCriticalPosition && secondLine) {
    const criticalMissProb = Math.min(
      0.6,
      input.config.criticalMissChance * impScale.probScale * postBlunderTighten
    );

    // Check Moves #2–#5 (or all scored non-#1 lines when Top-3 Governor is active) for natural human candidates passing Safety Floor
    const criticalSlice = rollingGovernorActive ? allScoredLines.slice(1) : evaluatedLines.slice(1, 5);
    const criticalAlts = criticalSlice.filter((line) => {
      const moveObj = moveByUci.get(line.uci)!;
      const cpDrop = bestMoverCp - line.moverCp;
      if (cpDrop > HARD_MINOR_MISTAKE_CEILING) return false;
      if (allowsMateIn4(line)) return false;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;

      // Safety Floor: never throw a winning game (>= +220 -> >= +100),
      // >= +80 when ahead (>= +100), >= -120 when equal, tight <= 75cp drop when already defending (<-30)
      if (bestMoverCp >= 220 && line.moverCp < 100) return false;
      if (bestMoverCp >= 100 && line.moverCp < 80) return false;
      if (bestMoverCp >= -30 && bestMoverCp < 100 && line.moverCp < -120) return false;
      if (bestMoverCp < -30 && cpDrop > 75) return false;

      // Must be a natural human move (Maia >= 0.06, or solid positional move in SF-Human fallback)
      if (hasRealMaia) {
        return (maiaProbByUci.get(line.uci) ?? 0) >= 0.06;
      }
      return (
        !moveObj.san.includes('x') ||
        (moveObj.captured
          ? (PIECE_VALUES[moveObj.captured] ?? 100) >= (PIECE_VALUES[moveObj.piece] ?? 100)
          : true)
      );
    });

    if (criticalAlts.length > 0 && rng() < criticalMissProb) {
      const hasDeepCritAlt =
        top3StreakBreakerArmed && criticalAlts.some((l) => isSafePlausibleDeepAlt(l, false));
      const hasGovCritDeep =
        rollingGovernorActive && criticalAlts.some((l) => !top3UciSet.has(l.uci));
      const weightedAlts = criticalAlts.map((line) => {
        let weight = hasRealMaia
          ? Math.max(0.05, Math.pow(maiaProbByUci.get(line.uci) ?? 0.08, 0.75))
          : Math.max(0.1, 1 - (bestMoverCp - line.moverCp) / 210);
        if (hasDeepCritAlt && isSafePlausibleDeepAlt(line, false)) {
          weight *= 2.0;
        }
        if (hasGovCritDeep) {
          activeInterventions.add('Top-3 Governor');
          if (!top3UciSet.has(line.uci)) {
            weight *= govDeepBoost;
          } else {
            weight *= govTop23Dampen;
          }
        }
        return { line, weight };
      });
      const pickedAlt = weightedSample(weightedAlts, rng);
      return makeFinalOutput(pickedAlt.line, 'critical-imperfection', [
        ...weightedAlts,
        { line: bestLine, weight: 0.25 },
      ]);
    }
  }

  // ============================================================================
  // MECHANIC 3: Budgeted Minor Mistake Injector (Safe 100–maxMinorMistakeCp)
  // ============================================================================
  const movesSinceLastMistake = input.gameState?.movesSinceLastMistake ?? 5;
  const hasImmediateMateThreat =
    bestMate !== null || evaluatedLines.slice(0, 3).some((l) => allowsMateIn4(l));

  if (
    imperfectionActive &&
    ply >= 16 && // Past move 8 (16 half-moves)
    bestMoverCp >= -20 && // Never inject voluntary 100+cp inaccuracies when already defending a worse position
    movesSinceLastMistake >= 5 && // Cooldown >= 5 moves so mistakes never chain back-to-back
    !(input.config.lowTimeMode && hasImmediateMateThreat)
  ) {
    const maxAllowedMistakeCp = Math.min(
      HARD_MINOR_MISTAKE_CEILING,
      Math.max(105, Math.round(input.config.maxMinorMistakeCp * Math.min(1.1, impScale.cruiseScale)))
    );

    const mistakeCandidates = evaluatedLines.slice(1, 8).filter((line) => {
      const moveObj = moveByUci.get(line.uci)!;
      const cpDrop = bestMoverCp - line.moverCp;
      if (cpDrop < 100 || cpDrop > maxAllowedMistakeCp) return false;
      if (allowsMateIn4(line)) return false;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) return false;

      // Never throw a winning game (>= +220) below +100, or >= +200 below +50
      if (bestMoverCp >= 220 && line.moverCp < 100) return false;
      if (bestMoverCp >= 200 && line.moverCp < 50) return false;
      // Never drop an equal/fighting position below -140 cp
      if (bestMoverCp >= -50 && line.moverCp < -140) return false;

      // Must be a natural human-looking move (Maia >= 0.05 or within Stockfish MultiPV 8)
      if (hasRealMaia) {
        return (maiaProbByUci.get(line.uci) ?? 0) >= 0.05;
      }
      return line.multipv <= 8;
    });

    if (mistakeCandidates.length > 0) {
      let mistakeProb = Math.min(
        0.32,
        input.config.minorMistakeChance * impScale.probScale * postBlunderTighten
      );
      // Gentle statistical nudge if game is past move 15 with 0 minor mistakes so far
      if (
        input.gameState &&
        input.gameState.engineMovesPlayed >= 10 &&
        input.gameState.minorMistakesMade === 0
      ) {
        mistakeProb = Math.min(0.38, mistakeProb * 1.45);
      }

      if (rng() < mistakeProb) {
        const hasGovMistakeDeep =
          rollingGovernorActive && mistakeCandidates.some((l) => !top3UciSet.has(l.uci));
        const weightedMistakes = mistakeCandidates.map((line) => {
          let weight = hasRealMaia
            ? Math.max(0.05, Math.pow(maiaProbByUci.get(line.uci) ?? 0.06, 0.75))
            : Math.max(0.1, 1 - (bestMoverCp - line.moverCp) / 220);
          if (hasGovMistakeDeep) {
            activeInterventions.add('Top-3 Governor');
            if (!top3UciSet.has(line.uci)) {
              weight *= govDeepBoost;
            } else {
              weight *= govTop23Dampen;
            }
          }
          return { line, weight };
        });
        const picked = weightedSample(weightedMistakes, rng);
        return makeFinalOutput(picked.line, 'budgeted-mistake', [
          ...weightedMistakes,
          { line: bestLine, weight: 0.2 },
        ]);
      }
    }
  }

  // ============================================================================
  // BASE STAGE 3: Hard Blunder Veto Safe Pool -> Low-Suspicion Maia Ranking
  // ============================================================================
  const effectiveMaxCpDrop = Math.min(
    Math.max(5, input.config.maxCpDrop),
    HARD_MAX_CP_DROP_CAP
  );

  const safePool = evaluatedLines.filter((line) =>
    passesHardBlunderVeto(
      cleanedFen,
      moveByUci.get(line.uci)!,
      line,
      bestLine,
      effectiveMaxCpDrop
    )
  );
  if (safePool.length === 0) {
    safePool.push(bestLine);
  }

  // Pull in normal human inaccuracies (Maia >= 0.10, 0-130 cp loss) AND any extra `searchmoves`
  // human moves needed by Maia-led selection, No-Unusual-#1, or Rolling Top-1/Top-3 Governor.
  // Respect mistake cooldown (<= 95 cp when movesSinceLastMistake < 5) and critical safety floors.
  const safePoolUcis = new Set(safePool.map((l) => l.uci));
  if (
    imperfectionActive &&
    outcome === 'normal' &&
    input.config.mode === 'human-weighted' &&
    !input.config.lowTimeMode &&
    hasRealMaia &&
    (!isCriticalPosition || rollingGovernorActive || isQuietUnusualTop1)
  ) {
    const humanInaccuracyCeiling =
      movesSinceLastMistake < 5 || bestMoverCp < -50 ? 95 : 130;
    for (const line of allScoredLines) {
      if (safePoolUcis.has(line.uci)) continue;
      const moveObj = moveByUci.get(line.uci);
      if (!moveObj) continue;
      const p = maiaProbByUci.get(line.uci) ?? 0;
      if (p < 0.10) continue;
      const cpDrop = effectiveCpDrop(line);
      if (cpDrop > humanInaccuracyCeiling) continue;
      if (!passesActiveMateVision(line)) continue;
      if (allowsCleanQueenHangIn1Ply(cleanedFen, moveObj)) continue;
      if (hangsMajorPieceCleanly(cleanedFen, moveObj, cpDrop)) continue;
      if (bestMoverCp >= 220 && line.moverCp < 100 && !(line.mate !== null && line.mate > 0)) continue;
      if (bestMoverCp >= -50 && line.moverCp <= -200) continue;
      safePool.push(line);
      safePoolUcis.add(line.uci);
    }
  }
  if (isQuietUnusualTop1) {
    for (const alt of getNoUnusualAlternatives(150)) {
      if (!safePoolUcis.has(alt.uci)) {
        safePool.push(alt);
        safePoolUcis.add(alt.uci);
      }
    }
  }
  if (rollingGovernorActive) {
    const govPullMinDrop = rollingTop3Rate > 0.65 ? 0 : 15;
    const govPullMaxDrop =
      rollingTop3Rate >= 0.66 && (bestMoverCp >= -20 || bestMoverCp <= -200) ? 135 : 125;
    const govPullMinMaia = rollingTop3Rate > 0.65 ? 0.03 : 0.08;
    for (const line of allScoredLines) {
      if (
        !safePoolUcis.has(line.uci) &&
        isGovernorDeepCandidate(line, govPullMinDrop, govPullMaxDrop, govPullMinMaia)
      ) {
        safePool.push(line);
        safePoolUcis.add(line.uci);
      }
    }
  }

  if (safePool.length === 1) {
    // Blunder-veto fallback: when a blunder guard rejects bad candidates and narrows the pool to [bestLine],
    // prefer the highest-Maia safe move (even ranked #3-#6 with 40-120 cp / up to 140-245 cp loss)
    // whenever SF #1 is low-Maia (< 12%) or a strictly higher-Maia safe human alternative exists
    // (outside explicit critical-ahead safety floor tests).
    if (
      imperfectionActive &&
      outcome === 'normal' &&
      hasRealMaia &&
      !isObviousRecapture &&
      !isForcedCheckEvasion &&
      !isMajorPieceRescue &&
      !isMate1Escape &&
      !hasForcedMateIn4(bestLine)
    ) {
      const needUnusualEscape = bestMaiaProbEarly < UNUSUAL_TOP1_MAIA_FLOOR;
      const bandAltsPrimary = needUnusualEscape
        ? getNoUnusualAlternatives(140, false)
        : !isCriticalPosition
        ? getNoUnusualAlternatives(120, false).filter((l) => (maiaProbByUci.get(l.uci) ?? 0) >= 0.12)
        : [];
      const bandAlts =
        bandAltsPrimary.length > 0
          ? bandAltsPrimary
          : needUnusualEscape
          ? getNoUnusualAlternatives(245, true)
          : [];
      if (bandAlts.length > 0) {
        bandAlts.sort((a, b) => (maiaProbByUci.get(b.uci) ?? 0) - (maiaProbByUci.get(a.uci) ?? 0));
        const highestMaiaAlt = bandAlts[0];
        if (needUnusualEscape) {
          activeInterventions.add('No-Unusual-#1');
        }
        return makeFinalOutput(
          highestMaiaAlt,
          input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted',
          [
            { line: highestMaiaAlt, weight: 0.85 },
            { line: bestLine, weight: 0.15 },
          ]
        );
      }
    }
    return makeFinalOutput(
      safePool[0],
      'blunder-guard-fallback',
      evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
    );
  }

  const temperature = Math.max(0.15, input.config.temperature);

  // Maia-2 ONNX Unavailable -> Stockfish MultiPV Human-Gap Sampling (STRICTLY inside safePool!)
  if (!hasRealMaia) {
    const hasAltInSafePool = safePool.some((l) => l.uci !== bestLine.uci);
    const scored = safePool.map((line, idx) => {
      const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
      const moveObj = moveByUci.get(line.uci)!;
      const gapPenalty = -(cpDrop / 100) * (imperfectionActive ? 0.45 : 1.15);
      const humanSweetSpot = cpDrop >= 15 && cpDrop <= 75 ? 0.24 * temperature : 0;
      const styleBonus = solidHumanStyleBonus(moveObj);
      const rankPrior = idx === 0 ? (imperfectionActive ? 0 : 0.25) : 0;
      return {
        line,
        logit: (gapPenalty + humanSweetSpot + styleBonus + rankPrior) / temperature,
      };
    });

    const maxLogit = Math.max(...scored.map((s) => s.logit));
    const sfFallbackDefending = bestMoverCp <= -50;
    const hasSfFallbackDeepAlt =
      top3StreakBreakerArmed &&
      safePool.some((l) => isSafePlausibleDeepAlt(l, sfFallbackDefending));
    const sfDeepBoost =
      consecutiveTop3Streak > top3StreakCap
        ? TOP3_STREAK_DEEP_BOOST_EXTRA
        : TOP3_STREAK_DEEP_BOOST;
    const weighted = scored.map((s) => {
      let weight = Math.exp(s.logit - maxLogit);
      if (streakBreakerArmed && hasAltInSafePool && s.line.uci === bestLine.uci) {
        weight *= STREAK_BREAKER_TOP1_PENALTY;
      }
      if (hasSfFallbackDeepAlt) {
        if (isSafePlausibleDeepAlt(s.line, sfFallbackDefending)) {
          weight *= sfDeepBoost;
        } else if (top3UciSet.has(s.line.uci)) {
          weight *= TOP3_STREAK_TOP3_DAMPEN;
        }
      }
      return { line: s.line, weight };
    });

    const chosen = weightedSample(weighted, rng);
    return makeFinalOutput(chosen.line, 'sf-human-fallback', weighted);
  }

  // Real Maia-2 ONNX Active -> Low-Suspicion Human Ranking strictly inside `safePool` (MultiPV 8)
  const minP = input.config.minP;
  // A near-equal second or third choice shouldn't need four times the
  // policy probability of a weaker fourth choice. Keep the strict slider
  // when imperfections are off or defending a worse position.
  const defendingUnderPressure = bestMoverCp <= -50 || (safeBlundersMade > 0 && bestMoverCp < 120);
  const humanSafeMoves = safePool.filter((line) => {
    const p = maiaProbByUci.get(line.uci) ?? 0;
    if (p >= minP) return true;
    if (
      rollingGovernorActive &&
      isGovernorDeepCandidate(
        line,
        rollingTop3Rate > 0.66 ? 0 : 15,
        115,
        rollingTop3Rate > 0.66 ? 0.03 : 0.08
      )
    ) {
      return true;
    }
    if (top3StreakBreakerArmed && isSafePlausibleDeepAlt(line, defendingUnderPressure)) {
      return true;
    }
    if (quietCriticalRelaxArmed && top2To5UciSet.has(line.uci) && p >= 0.04) {
      return true;
    }
    if (!imperfectionActive || p < 0.015) return false;
    return !top3UciSet.has(line.uci) ||
      (!defendingUnderPressure && line.uci !== bestLine.uci && effectiveCpDrop(line) <= 34);
  });
  const rawRankingPool = humanSafeMoves.length > 0 ? humanSafeMoves : safePool;
  const nonUnusualRanking = rawRankingPool.filter((l) => !isQuietUnusualZeroCpl(l));
  const rankingPool = nonUnusualRanking.length > 0 ? nonUnusualRanking : rawRankingPool;
  const hasSafeMaiaAlt = rankingPool.some((l) => l.uci !== bestLine.uci);
  const hasSafeQuietTop2To5Alt = rankingPool.some((l) => top2To5UciSet.has(l.uci));
  const hasSafeDeepTop3BreakAlt =
    top3StreakBreakerArmed &&
    rankingPool.some((l) => isSafePlausibleDeepAlt(l, defendingUnderPressure));
  const hasGovernorPrimaryDeep =
    rollingGovernorActive &&
    rankingPool.some((l) => isGovernorDeepCandidate(l, 35, 125, 0.10));
  const hasGovernorSecondaryDeep =
    rollingGovernorActive &&
    !hasGovernorPrimaryDeep &&
    rollingTop3Rate > 0.62 &&
    rankingPool.some((l) => isGovernorDeepCandidate(l, 15, 125, 0.06));
  const govCeilingMaxDrop =
    rollingTop3Rate >= 0.66 && (bestMoverCp >= -20 || bestMoverCp <= -200) ? 135 : 125;
  const hasGovernorCeilingDeep =
    rollingGovernorActive &&
    !hasGovernorPrimaryDeep &&
    !hasGovernorSecondaryDeep &&
    rollingTop3Rate > 0.65 &&
    rankingPool.some((l) => isGovernorDeepCandidate(l, 0, govCeilingMaxDrop, 0.03));
  const hasGovernorDeep =
    hasGovernorPrimaryDeep || hasGovernorSecondaryDeep || hasGovernorCeilingDeep;
  const hasCloseSafeAlt = rankingPool.some(
    (l) => l.uci !== bestLine.uci && effectiveCpDrop(l) <= 34
  );

  // Let Maia-2 lead over Stockfish in non-losing positions:
  // Gentle piece-wise SF penalty slope for 0-110 cp so a 25% Maia move losing 65 cp (#4-#6)
  // naturally beats a 12% Maia move losing 0 cp (#1) most of the time!
  const sfPenaltySlopeLow = imperfectionActive
    ? input.config.lowTimeMode
      ? 0.24
      : bestMoverCp >= 100
      ? 0.08
      : defendingUnderPressure
      ? 0.55
      : 0.18
    : input.config.lowTimeMode
    ? 0.65
    : 0.95;

  const maiaPower = imperfectionActive ? (defendingUnderPressure ? 0.78 : 0.85) : 1.0;

  const scored = rankingPool.map((line) => {
    const maiaProb = maiaProbByUci.get(line.uci) ?? 0.005;
    const maiaTerm = maiaPower * Math.log(Math.max(1e-4, maiaProb));
    const cpDrop = effectiveCpDrop(line);
    const sfTerm =
      cpDrop <= 110
        ? -sfPenaltySlopeLow * (cpDrop / 100)
        : -(sfPenaltySlopeLow * 1.1 + 0.85 * ((cpDrop - 110) / 100));
    const blitzTerm = input.config.lowTimeMode
      ? practicalBlitzBonus(moveByUci.get(line.uci)!, bestMoverCp)
      : 0;
    // De-bias SF #1 gently whenever safe alternatives exist and we are not losing
    const top1Dampen =
      imperfectionActive &&
      !defendingUnderPressure &&
      line.uci === bestLine.uci &&
      (hasCloseSafeAlt || (hasSafeMaiaAlt && bestMoverCp >= 100))
        ? -0.65
        : 0;
    // Strong diversity uplift for natural safe #4-#8 moves
    const deepSafeLift =
      imperfectionActive &&
      !defendingUnderPressure &&
      !top3UciSet.has(line.uci) &&
      maiaProb >= 0.04
        ? cpDrop <= 65
          ? 0.65
          : cpDrop <= 110
          ? 0.40
          : 0
        : 0;

    return {
      line,
      logit: (maiaTerm + sfTerm + blitzTerm + top1Dampen + deepSafeLift) / temperature,
    };
  });

  const maxLogit = Math.max(...scored.map((s) => s.logit));
  const deepTop3Boost =
    consecutiveTop3Streak > top3StreakCap
      ? TOP3_STREAK_DEEP_BOOST_EXTRA
      : TOP3_STREAK_DEEP_BOOST;
  const deepTop3Dampen =
    consecutiveTop3Streak > top3StreakCap
      ? TOP3_STREAK_TOP3_DAMPEN_EXTRA
      : TOP3_STREAK_TOP3_DAMPEN;
  const weighted = scored.map((s) => {
    let weight = Math.exp(s.logit - maxLogit);
    // Consecutive #1-Move Streak Breaker: 0.25x penalty on SF #1 when safe #2-#8 Maia candidate exists
    if (streakBreakerArmed && hasSafeMaiaAlt && s.line.uci === bestLine.uci) {
      weight *= STREAK_BREAKER_TOP1_PENALTY;
      if (consecutiveTop1Streak >= 2) {
        activeInterventions.add('Streak Breaker');
      }
    }
    // No-Unusual-#1 Rule: suppress quiet < 12% Maia SF #1 heavily (0.15x) when natural alternatives exist
    if (isQuietUnusualTop1 && hasSafeMaiaAlt && s.line.uci === bestLine.uci) {
      weight *= UNUSUAL_TOP1_SUPPRESSION;
      activeInterventions.add('No-Unusual-#1');
    }
    // Quiet Critical-Move Relaxation: 0.55x weight penalty on non-obvious quiet SF #1 (gap >= 45cp, Maia < 0.30)
    if (quietCriticalRelaxArmed && !defendingUnderPressure && hasSafeQuietTop2To5Alt) {
      if (s.line.uci === bestLine.uci) {
        weight *= QUIET_CRITICAL_TOP1_PENALTY;
      } else if (
        top2To5UciSet.has(s.line.uci) &&
        solidHumanStyleBonus(moveByUci.get(s.line.uci)!) > 0
      ) {
        weight *= 1.15;
      }
    }
    // Early-Acting Rolling Top-1 / Top-3 & CPL Smoothness Governor:
    // Suppress #1 (0.15x), soften #2-#3 (0.45x), and boost safe #4-#8 human moves (2.5x+)
    if (hasGovernorDeep) {
      activeInterventions.add('Top-3 Governor');
      const isGovDeep = hasGovernorPrimaryDeep
        ? isGovernorDeepCandidate(s.line, 35, 125, 0.10)
        : hasGovernorSecondaryDeep
        ? isGovernorDeepCandidate(s.line, 15, 125, 0.06)
        : isGovernorDeepCandidate(s.line, 0, govCeilingMaxDrop, 0.03);
      if (isGovDeep) {
        weight *= govDeepBoost;
      } else if (s.line.uci === bestLine.uci) {
        weight *= govTop1Dampen;
      } else if (top3UciSet.has(s.line.uci)) {
        weight *= govTop23Dampen;
      }
    } else if (rollingGovernorActive && hasSafeMaiaAlt && s.line.uci === bestLine.uci) {
      activeInterventions.add('Top-3 Governor');
      weight *= govTop1Dampen;
    }
    // Soft Top-3 Streak Breaker: boost safe Maia-plausible #4-#7 candidates after 4 (<1000) / 5 (1000+) Top-3 moves
    if (hasSafeDeepTop3BreakAlt) {
      if (isSafePlausibleDeepAlt(s.line, defendingUnderPressure)) {
        weight *= deepTop3Boost;
      } else if (top3UciSet.has(s.line.uci)) {
        weight *= deepTop3Dampen;
      }
    }
    return { line: s.line, weight };
  });

  const chosen = weightedSample(weighted, rng);
  return makeFinalOutput(
    chosen.line,
    input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted',
    weighted
  );
}
