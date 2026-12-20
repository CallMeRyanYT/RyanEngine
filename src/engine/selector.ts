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
  cp: number;
  mate: number | null;
  bestCp: number;
  bestMate: number | null;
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
 * Evaluate practical human blitz appeal for Low-Time Scramble Mode (<45s remaining):
 * rewards safe checks, clean recaptures, and simple equal/winning trades while
 * penalizing risky queen/king drifts.
 */
function practicalBlitzBonus(move: Move, sideEvalCp: number): number {
  let bonus = 0;

  // Immediate checkmate is always highest priority
  if (move.san.includes('#')) {
    return 1000;
  }

  // Safe checks force opponent response & burn opponent clock in scrambles
  if (move.san.includes('+')) {
    bonus += 0.45;
  }

  // Clean recaptures and simple favorable/equal trades reduce board complexity
  if (move.captured) {
    const capVal = PIECE_VALUES[move.captured] ?? 100;
    const ownVal = PIECE_VALUES[move.piece] ?? 100;
    if (capVal >= ownVal) {
      bonus += 0.55; // Cleanly winning or equal trade
    } else if (sideEvalCp >= 150) {
      bonus += 0.2; // Simplification when clearly ahead
    }
  }

  // Castling keeps the king safe against quick scramble forks/mates
  if (move.flags.includes('k') || move.flags.includes('q')) {
    bonus += 0.35;
  }

  // Queen promotions in scramble are crystal clear
  if (move.promotion === 'q') {
    bonus += 0.7;
  }

  return bonus;
}

/**
 * Stage 3 — Stockfish Tactical Guardrail, Sub-1000 Punisher & Human-Weighted Best Selection.
 *
 * Implements:
 * 1. `max-stockfish`: Pure Stockfish top move (debug/reference).
 * 2. `pure-maia`: Pure Elo-conditioned Maia-2 distribution sampling.
 * 3. `human-weighted` (default):
 *    - Sub-1000 / Free-Material Punisher: forced mate (<=3) OR hanging piece/blunder
 *      where top punishing move is > 250 cp better than alternatives AND Maia prob >= 0.03.
 *    - Low-Time Scramble Mode: boosts practical blitz moves (safe checks, clean recaptures,
 *      simple trades) while blocking hanging pieces and mate-in-2.
 *    - Human-Weighted Best Pool: all legal moves with Maia prob >= minP whose Stockfish
 *      eval is within maxCpDrop of the best move in that human pool, sampled via softmax
 *      blending Maia probability and Stockfish score using `temperature`.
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
  for (const pm of input.policy.moves) {
    maiaProbByUci.set(pm.uci, pm.probability);
  }

  // Single legal move: instant forced move
  if (legalMoves.length === 1) {
    const only = legalMoves[0];
    const onlyUci = only.from + only.to + (only.promotion ?? '');
    const sfLine = input.uci?.lines[0];
    const cp = sfLine?.cp ?? 0;
    const mate = sfLine?.mate ?? null;
    return {
      uci: onlyUci,
      san: only.san,
      maiaProb: maiaProbByUci.get(onlyUci) ?? 1,
      cp,
      mate,
      bestCp: cp,
      bestMate: mate,
      cpl: 0,
      reason: 'forced',
      topCandidates: [
        {
          uci: onlyUci,
          san: only.san,
          maiaProb: maiaProbByUci.get(onlyUci) ?? 1,
          cp,
          mate,
          weight: 1,
        },
      ],
    };
  }

  // Build Stockfish score lookup
  const uciLines: UciCandidateLine[] = (input.uci?.lines ?? []).filter((l) =>
    moveByUci.has(l.uci)
  );
  const sfByUci = new Map<string, UciCandidateLine>();
  for (const line of uciLines) {
    if (!sfByUci.has(line.uci)) {
      sfByUci.set(line.uci, line);
    }
  }

  const topSf = uciLines[0] ?? null;
  const secondSf = uciLines[1] ?? null;
  const worstSf = uciLines[uciLines.length - 1] ?? null;
  const bestCp = topSf?.cp ?? 0;
  const bestMate = topSf?.mate ?? null;

  // Conservative fallback cp for moves outside Stockfish's MultiPV window:
  // since Stockfish sorts MultiPV strictly best-first, any unranked move is <= worst MultiPV line.
  const unrankedCpFloor = worstSf ? worstSf.cp - 65 : 0;

  const evalForUci = (uci: string): { cp: number; mate: number | null; evaluated: boolean } => {
    const found = sfByUci.get(uci);
    if (found) {
      return { cp: found.cp, mate: found.mate, evaluated: true };
    }
    return { cp: unrankedCpFloor, mate: null, evaluated: false };
  };

  const makeTopCandidates = (
    items: Array<{ uci: string; weight: number }>
  ): CandidateSummary[] => {
    const totalW = items.reduce((acc, it) => acc + Math.max(0, it.weight), 0) || 1;
    return [...items]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((it) => {
        const m = moveByUci.get(it.uci)!;
        const ev = evalForUci(it.uci);
        return {
          uci: it.uci,
          san: m.san,
          maiaProb: maiaProbByUci.get(it.uci) ?? 0,
          cp: ev.cp,
          mate: ev.mate,
          weight: it.weight / totalW,
        };
      });
  };

  // --- Mode 1: Max Stockfish (Debug) ---
  if (input.config.mode === 'max-stockfish' && topSf) {
    const m = moveByUci.get(topSf.uci)!;
    const candidates = uciLines.slice(0, 3).map((l, idx) => ({
      uci: l.uci,
      weight: idx === 0 ? 1 : 0.01,
    }));
    return {
      uci: topSf.uci,
      san: m.san,
      maiaProb: maiaProbByUci.get(topSf.uci) ?? 0,
      cp: topSf.cp,
      mate: topSf.mate,
      bestCp,
      bestMate,
      cpl: 0,
      reason: 'max-stockfish',
      topCandidates: makeTopCandidates(candidates),
    };
  }

  // --- Mode 2: Pure Maia Human ---
  if (input.config.mode === 'pure-maia' || uciLines.length === 0) {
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
    const ev = evalForUci(picked.uci);
    return {
      uci: picked.uci,
      san: moveObj.san,
      maiaProb: maiaProbByUci.get(picked.uci) ?? 0,
      cp: ev.cp,
      mate: ev.mate,
      bestCp,
      bestMate,
      cpl: Math.max(0, bestCp - ev.cp),
      reason: 'pure-maia',
      topCandidates: makeTopCandidates(weighted),
    };
  }

  // --- Mode 3: Human-Weighted Best (Default) ---
  const topSfMaiaProb = topSf ? (maiaProbByUci.get(topSf.uci) ?? 0) : 0;

  // 3A. Sub-1000 / Free-Material Punisher:
  // (i) Forced checkmate <= 3 moves with human visibility (or mate in 1 always!)
  if (
    topSf &&
    topSf.mate !== null &&
    topSf.mate > 0 &&
    topSf.mate <= 3 &&
    (topSf.mate === 1 || topSfMaiaProb >= 0.03)
  ) {
    const moveObj = moveByUci.get(topSf.uci)!;
    return {
      uci: topSf.uci,
      san: moveObj.san,
      maiaProb: topSfMaiaProb,
      cp: topSf.cp,
      mate: topSf.mate,
      bestCp,
      bestMate,
      cpl: 0,
      reason: 'punisher-mate',
      topCandidates: makeTopCandidates(
        uciLines.slice(0, 3).map((l, idx) => ({ uci: l.uci, weight: idx === 0 ? 1 : 0.05 }))
      ),
    };
  }

  // (ii) Cleanly hanging piece / huge opponent blunder:
  // Top punishing move is > 250 cp better than alternatives AND Maia prob >= 0.03
  if (topSf && topSfMaiaProb >= 0.03) {
    const alternativeCp = secondSf ? secondSf.cp : unrankedCpFloor;
    const cpAdvantage = topSf.cp - alternativeCp;
    if (cpAdvantage > 250) {
      const moveObj = moveByUci.get(topSf.uci)!;
      return {
        uci: topSf.uci,
        san: moveObj.san,
        maiaProb: topSfMaiaProb,
        cp: topSf.cp,
        mate: topSf.mate,
        bestCp,
        bestMate,
        cpl: 0,
        reason: 'punisher-blunder',
        topCandidates: makeTopCandidates(
          uciLines.slice(0, 3).map((l, idx) => ({ uci: l.uci, weight: idx === 0 ? 1 : 0.08 }))
        ),
      };
    }
  }

  // 3B. Build Human Candidate Pool (Maia prob >= minP)
  const minP = input.config.minP;
  const maxCpDrop = input.config.lowTimeMode
    ? Math.max(input.config.maxCpDrop, 110) // Slightly wider pool in scramble for practical moves, still blocking blunders
    : input.config.maxCpDrop;
  const temperature = Math.max(0.15, input.config.temperature);

  interface EnrichedCandidate {
    uci: string;
    move: Move;
    maiaProb: number;
    cp: number;
    mate: number | null;
    evaluated: boolean;
  }

  const enrich = (uci: string): EnrichedCandidate => {
    const ev = evalForUci(uci);
    return {
      uci,
      move: moveByUci.get(uci)!,
      maiaProb: maiaProbByUci.get(uci) ?? 0,
      cp: ev.cp,
      mate: ev.mate,
      evaluated: ev.evaluated,
    };
  };

  let humanPool: EnrichedCandidate[] = input.policy.moves
    .filter((pm) => moveByUci.has(pm.uci) && pm.probability >= minP)
    .map((pm) => enrich(pm.uci));

  // If no single move cleared minP (very flat position), take top 4 Maia moves
  if (humanPool.length === 0) {
    humanPool = input.policy.moves
      .filter((pm) => moveByUci.has(pm.uci))
      .slice(0, 4)
      .map((pm) => enrich(pm.uci));
  }

  // Ensure Stockfish's best move is included if it has reasonable human visibility (>= 0.03)
  // AND every move in the initial humanPool is a blunder (> 180 cp worse than best)
  const bestInHumanPoolCp = Math.max(...humanPool.map((c) => c.cp));
  if (topSf && bestCp - bestInHumanPoolCp > 180 && topSfMaiaProb >= 0.025) {
    if (!humanPool.some((c) => c.uci === topSf.uci)) {
      humanPool.push(enrich(topSf.uci));
    }
  }

  // Guardrail: Block mate-in-2 (or mate-in-1) blunders whenever any safer legal move exists
  const avoidsImmediateMate = (c: EnrichedCandidate) =>
    !(c.mate !== null && c.mate < 0 && Math.abs(c.mate) <= 2);

  const nonMatePool = humanPool.filter(avoidsImmediateMate);
  if (nonMatePool.length > 0) {
    humanPool = nonMatePool;
  } else if (topSf && avoidsImmediateMate(enrich(topSf.uci))) {
    // All Maia candidates walk into mate-in-2; rescue with Stockfish's safe move
    humanPool = [enrich(topSf.uci)];
  }

  // Filter human pool to moves within `maxCpDrop` of the best move *in that human pool*
  const poolBestCp = Math.max(...humanPool.map((c) => c.cp));
  let filteredPool = humanPool.filter((c) => poolBestCp - c.cp <= maxCpDrop);
  if (filteredPool.length === 0) {
    // Fallback to the best-scoring human move
    filteredPool = [humanPool.reduce((a, b) => (b.cp > a.cp ? b : a))];
  }

  // In Low-Time Scramble mode, also block hanging pieces (> 180 cp drop from Stockfish best)
  // when at least one evaluated human move doesn't hang a piece
  if (input.config.lowTimeMode && topSf) {
    const safeScramble = filteredPool.filter((c) => bestCp - c.cp <= 180);
    if (safeScramble.length > 0) {
      filteredPool = safeScramble;
    } else if (topSfMaiaProb >= 0.02) {
      filteredPool = [enrich(topSf.uci)];
    }
  }

  // 3C. Softmax Weighting blending Maia Probability + Stockfish Score (+ Practical Blitz Bonus)
  // Logit = log(maiaProb) + sfWeight * ((cp - poolBestCp) / 100) + practicalBonus
  const sfPenaltyScale = input.config.lowTimeMode ? 0.65 : 0.95;

  const scored = filteredPool.map((c) => {
    const maiaTerm = Math.log(Math.max(1e-4, c.maiaProb));
    const cpDiffPawns = (c.cp - poolBestCp) / 100; // <= 0
    const sfTerm = sfPenaltyScale * cpDiffPawns;
    const blitzTerm = input.config.lowTimeMode ? practicalBlitzBonus(c.move, bestCp) : 0;

    return {
      candidate: c,
      logit: (maiaTerm + sfTerm + blitzTerm) / temperature,
    };
  });

  const maxLogit = Math.max(...scored.map((s) => s.logit));
  const weighted = scored.map((s) => ({
    uci: s.candidate.uci,
    candidate: s.candidate,
    weight: Math.exp(s.logit - maxLogit),
  }));

  const chosen = weightedSample(weighted, rng);
  const c = chosen.candidate;
  const cpl = Math.max(0, bestCp - c.cp);

  return {
    uci: c.uci,
    san: c.move.san,
    maiaProb: c.maiaProb,
    cp: c.cp,
    mate: c.mate,
    bestCp,
    bestMate,
    cpl,
    reason: input.config.lowTimeMode ? 'low-time-practical' : 'human-weighted',
    topCandidates: makeTopCandidates(weighted),
  };
}
