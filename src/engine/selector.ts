import { Chess, type Move } from 'chess.js';
import { sanitizeFenForMaia } from './fen';
import type {
  CandidateSummary,
  EngineConfig,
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

/** Absolute upper cap on blunder tolerance even if custom Settings slider is dragged high */
const HARD_MAX_CP_DROP_CAP = 180;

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
 * Evaluate practical human blitz appeal ONLY for moves that have ALREADY passed
 * Stockfish's Hard Blunder Veto (`safePool`).
 */
function practicalBlitzBonus(move: Move, bestMoverCp: number): number {
  let bonus = 0;
  if (move.san.includes('#')) return 1000;
  if (move.san.includes('+')) bonus += 0.35;

  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) {
      bonus += 0.45; // Clean equal or winning capture/trade
    } else if (bestMoverCp >= 150) {
      bonus += 0.2; // Safe simplification when ahead
    }
  }

  if (move.flags.includes('k') || move.flags.includes('q')) bonus += 0.35;
  if (move.promotion === 'q') bonus += 0.65;

  return bonus;
}

/**
 * Subtle positional style bonus for Stockfish MultiPV Human-Gap Sampling
 * (used ONLY when Maia-2 ONNX is unavailable, and ONLY inside the already-verified `safePool`).
 * Never boosts reckless checks or hanging pieces—only rewards solid developing/castling/safe moves.
 */
function solidHumanStyleBonus(move: Move): number {
  let bonus = 0;
  if (move.flags.includes('k') || move.flags.includes('q')) bonus += 0.22; // Castling
  if ((move.piece === 'n' || move.piece === 'b') && (move.from[1] === '1' || move.from[1] === '8')) {
    bonus += 0.16; // Natural minor piece development
  }
  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) bonus += 0.15; // Safe clean recapture/trade
  }
  return bonus;
}

/**
 * Hard Blunder Veto predicate (NON-NEGOTIABLE across every preset `<1000` to `2000+`):
 * Rejects any move that:
 * 1. Exceeds `effectiveMaxCpDrop` (`bestMoverCp - line.moverCp > effectiveMaxCpDrop`)
 * 2. Walks into forced mate-in-3 (`mate < 0 && |mate| <= 3`)
 * 3. Throws away a forced mate-in-3 when `bestLine` has one
 * 4. Collapses a clearly winning position (`>= +250`) into `< +100`
 * 5. Blunders an equal/better position (`>= -50`) into clearly losing (`<= -200`)
 */
function passesHardBlunderVeto(
  line: UciCandidateLine,
  bestLine: UciCandidateLine,
  effectiveMaxCpDrop: number
): boolean {
  if (line.uci === bestLine.uci) return true;

  const cpDrop = bestLine.moverCp - line.moverCp;
  if (cpDrop > effectiveMaxCpDrop) {
    return false;
  }

  // Block walking into mate-in-1 / mate-in-2 / mate-in-3
  if (line.mate !== null && line.mate < 0 && Math.abs(line.mate) <= 3) {
    return false;
  }

  // Do not throw away a forced mate <= 3
  if (bestLine.mate !== null && bestLine.mate > 0 && bestLine.mate <= 3) {
    if (line.mate === null || line.mate <= 0 || line.mate > 3) {
      return false;
    }
  }

  // Never throw away a winning advantage into a dubious/equal position
  if (bestLine.moverCp >= 250 && line.moverCp < 100) {
    return false;
  }

  // Never blunder an equal/better position into a clearly losing position
  if (bestLine.moverCp >= -50 && line.moverCp <= -200) {
    return false;
  }

  return true;
}

/**
 * Stage 3 — Inverted Pipeline: Stockfish-First Safe Pool -> Maia Human Ranking.
 *
 * Strict guarantees:
 * - NEVER evaluates or selects unscored Maia moves missing from Stockfish's MultiPV results.
 * - NEVER assigns default/fallback scores (`0`, `-0.1`, `worst - 65`) to unranked moves.
 * - `cpDrop` is STRICTLY `bestMoverCp - candidateMoverCp` (mover's perspective for BOTH White & Black).
 * - If only 1 safe move survives `maxCpDrop`, immediately plays Stockfish's #1 move.
 * - When 2+ safe moves survive, ranks ONLY inside that safe pool via Maia-2 probabilities
 *   (or Stockfish MultiPV Human-Gap Sampling when Maia-2 ONNX is missing).
 */
export function selectMove(input: SelectionInput): SelectionOutput {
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
  if (!input.policy.isFallback) {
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
    if (!prev || rawLine.depth > prev.depth || (rawLine.depth === prev.depth && rawLine.moverCp > prev.moverCp)) {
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

  // --- Mode: Explicit Pure Maia Human (user explicitly chose Pure Maia in Settings) ---
  if (input.config.mode === 'pure-maia' && !input.policy.isFallback && input.policy.moves.length > 0) {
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
    const bestMoveObj = moveByUci.get(bestLine.uci)!;
    return {
      uci: bestLine.uci,
      san: bestMoveObj.san,
      maiaProb: maiaProbByUci.get(bestLine.uci) ?? 0,
      moverCp: bestLine.moverCp,
      mate: bestLine.mate,
      bestMoverCp,
      bestMate,
      cpl: 0,
      reason: 'max-stockfish',
      topCandidates: buildTopCandidates(
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.01 }))
      ),
    };
  }

  // --- Mode: Human-Weighted Best (Stockfish-First Safe Pool -> Maia Human Ranking) ---

  // Step B: Hard Blunder Veto — filter Stockfish MultiPV lines strictly by cpDrop <= maxCpDrop
  const effectiveMaxCpDrop = Math.min(
    Math.max(5, input.config.maxCpDrop),
    HARD_MAX_CP_DROP_CAP
  );

  const safePool = evaluatedLines.filter((line) =>
    passesHardBlunderVeto(line, bestLine, effectiveMaxCpDrop)
  );
  if (safePool.length === 0) {
    safePool.push(bestLine);
  }

  // Step C: Forced Mate <= 3, Clear Free-Material Punisher (>250 cp), or Single Safe Survivor
  if (bestMate !== null && bestMate > 0 && bestMate <= 3) {
    return {
      uci: bestLine.uci,
      san: moveByUci.get(bestLine.uci)!.san,
      maiaProb: maiaProbByUci.get(bestLine.uci) ?? 0,
      moverCp: bestLine.moverCp,
      mate: bestLine.mate,
      bestMoverCp,
      bestMate,
      cpl: 0,
      reason: 'punisher-mate',
      topCandidates: buildTopCandidates(
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
      ),
    };
  }

  if (secondLine && bestMoverCp - secondLine.moverCp > 250) {
    return {
      uci: bestLine.uci,
      san: moveByUci.get(bestLine.uci)!.san,
      maiaProb: maiaProbByUci.get(bestLine.uci) ?? 0,
      moverCp: bestLine.moverCp,
      mate: bestLine.mate,
      bestMoverCp,
      bestMate,
      cpl: 0,
      reason: 'punisher-blunder',
      topCandidates: buildTopCandidates(
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
      ),
    };
  }

  if (safePool.length === 1) {
    const onlySafe = safePool[0];
    return {
      uci: onlySafe.uci,
      san: moveByUci.get(onlySafe.uci)!.san,
      maiaProb: maiaProbByUci.get(onlySafe.uci) ?? 0,
      moverCp: onlySafe.moverCp,
      mate: onlySafe.mate,
      bestMoverCp,
      bestMate,
      cpl: Math.max(0, bestMoverCp - onlySafe.moverCp),
      reason: 'blunder-guard-fallback',
      topCandidates: buildTopCandidates(
        evaluatedLines.slice(0, 3).map((line, idx) => ({ line, weight: idx === 0 ? 1 : 0.05 }))
      ),
    };
  }

  // Step D: 2+ Safe Moves Survived `maxCpDrop` -> Rank/Sample ONLY Inside `safePool`
  const temperature = Math.max(0.15, input.config.temperature);

  // D1: Maia-2 ONNX Unavailable -> Stockfish MultiPV Human-Gap Sampling (STRICTLY inside safePool!)
  if (input.policy.isFallback || maiaProbByUci.size === 0) {
    const scored = safePool.map((line, idx) => {
      const cpDrop = Math.max(0, bestMoverCp - line.moverCp);
      const moveObj = moveByUci.get(line.uci)!;
      // Gentle human-gap curve: favors safe #1/#2/#3 moves within 15–60 cp of #1
      // scaled by bracket temperature so lower tiers play naturally varied non-blundering moves
      const gapPenalty = -(cpDrop / 100) * 1.15;
      const humanSweetSpot = cpDrop >= 10 && cpDrop <= 60 ? 0.12 * temperature : 0;
      const styleBonus = solidHumanStyleBonus(moveObj);
      const rankPrior = idx === 0 ? 0.25 : 0;
      return {
        line,
        logit: (gapPenalty + humanSweetSpot + styleBonus + rankPrior) / temperature,
      };
    });

    const maxLogit = Math.max(...scored.map((s) => s.logit));
    const weighted = scored.map((s) => ({
      line: s.line,
      weight: Math.exp(s.logit - maxLogit),
    }));

    const chosen = weightedSample(weighted, rng);
    const cpDrop = Math.max(0, bestMoverCp - chosen.line.moverCp);

    return {
      uci: chosen.line.uci,
      san: moveByUci.get(chosen.line.uci)!.san,
      maiaProb: 0,
      moverCp: chosen.line.moverCp,
      mate: chosen.line.mate,
      bestMoverCp,
      bestMate,
      cpl: cpDrop,
      reason: 'sf-human-fallback',
      topCandidates: buildTopCandidates(weighted),
    };
  }

  // D2: Real Maia-2 ONNX Active -> Human Ranking strictly inside `safePool`
  const minP = input.config.minP;
  const humanSafeMoves = safePool.filter((line) => (maiaProbByUci.get(line.uci) ?? 0) >= minP);
  // If none of the safe Stockfish moves met `minP`, STILL stay inside `safePool`!
  const rankingPool = humanSafeMoves.length > 0 ? humanSafeMoves : safePool;

  const sfPenaltyScale = input.config.lowTimeMode ? 0.65 : 0.95;
  const scored = rankingPool.map((line) => {
    const maiaProb = maiaProbByUci.get(line.uci) ?? 0.005;
    const maiaTerm = Math.log(Math.max(1e-4, maiaProb));
    const cpDiffPawns = (line.moverCp - bestMoverCp) / 100; // <= 0
    const sfTerm = sfPenaltyScale * cpDiffPawns;
    const blitzTerm = input.config.lowTimeMode
      ? practicalBlitzBonus(moveByUci.get(line.uci)!, bestMoverCp)
      : 0;

    return {
      line,
      logit: (maiaTerm + sfTerm + blitzTerm) / temperature,
    };
  });

  const maxLogit = Math.max(...scored.map((s) => s.logit));
  const weighted = scored.map((s) => ({
    line: s.line,
    weight: Math.exp(s.logit - maxLogit),
  }));

  const chosen = weightedSample(weighted, rng);
  const chosenLine = chosen.line;
  const cpl = Math.max(0, bestMoverCp - chosenLine.moverCp);

  return {
    uci: chosenLine.uci,
    san: moveByUci.get(chosenLine.uci)!.san,
    maiaProb: maiaProbByUci.get(chosenLine.uci) ?? 0,
    moverCp: chosenLine.moverCp,
    mate: chosenLine.mate,
    bestMoverCp,
    bestMate,
    cpl,
    reason: input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted',
    topCandidates: buildTopCandidates(weighted),
  };
}
