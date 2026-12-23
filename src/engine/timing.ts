import type { Chess, Move } from 'chess.js';
import type { PolicyMove, TimingContext, TimingEstimate } from './types';

/**
 * Estimate tactical piece tension in [0, 1] directly from the board state:
 * - King currently in check
 * - Distinct minor/major piece and pawn capture targets available
 * - Own non-pawn pieces currently attacked by the opponent
 */
export function computeTacticalTension(
  chess: Chess,
  legalMoves: ReadonlyArray<Move>
): number {
  let score = 0;

  if (chess.inCheck()) {
    score += 0.35;
  }

  const pieceCaptureTargets = new Set<string>();
  const pawnCaptureTargets = new Set<string>();
  for (const m of legalMoves) {
    if (!m.captured) continue;
    if (m.captured === 'p') {
      pawnCaptureTargets.add(m.to);
    } else {
      pieceCaptureTargets.add(m.to);
    }
  }
  score += Math.min(0.45, pieceCaptureTargets.size * 0.18);
  score += Math.min(0.16, pawnCaptureTargets.size * 0.08);

  const ownColor = chess.turn();
  const oppColor = ownColor === 'w' ? 'b' : 'w';
  let attackedOwnPieces = 0;
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = board[r][f];
      if (!sq || sq.color !== ownColor || sq.type === 'p' || sq.type === 'k') continue;
      if (chess.isAttacked(sq.square, oppColor)) {
        attackedOwnPieces += 1;
      }
    }
  }
  score += Math.min(0.45, attackedOwnPieces * 0.16);

  return Math.max(0, Math.min(1, Number(score.toFixed(3))));
}

/**
 * Compute Shannon entropy (in bits) of a human move probability distribution.
 */
export function computePolicyEntropy(moves: ReadonlyArray<Pick<PolicyMove, 'probability'>>): number {
  let entropy = 0;
  for (const m of moves) {
    if (m.probability > 1e-9) {
      entropy -= m.probability * Math.log2(m.probability);
    }
  }
  return Math.max(0, entropy);
}

/**
 * Inverted U-curve game phase scaling for 5+0 Blitz:
 * - Opening (plies 1..12): fast, confident (0.45 -> 0.85)
 * - Middlegame (plies 18..44): deepest calculation (1.15 -> 1.35 peak around ply 28)
 * - Endgame (plies 52+): compressed, intuitive (0.85 -> 0.55)
 */
export function computePhaseMultiplier(ply: number): number {
  const clampedPly = Math.max(1, ply);
  if (clampedPly <= 10) {
    return 0.42 + (clampedPly / 10) * 0.38; // 0.46 .. 0.80
  }
  // Smooth Gaussian-like bell peaking at ply 28
  const center = 28;
  const width = 20;
  const bell = Math.exp(-0.5 * Math.pow((clampedPly - center) / width, 2));
  return 0.52 + 0.83 * bell; // ranges roughly 0.55 .. 1.35
}

/**
 * Stage 4 — Cognitive Pacing Model for 5+0 Blitz.
 *
 * Uses:
 * - Log-normal think time distribution
 * - Inverted U-curve game phase scaling
 * - AR(1) move-to-move autocorrelation (rho ≈ 0.4)
 * - Sharp speedups for book replies, single-legal moves, recaptures, and mate-in-1
 * - Maia Shannon entropy scaling (compressed in Low-Time scramble mode)
 *
 * Pure TypeScript with zero UI/DOM imports so it can be reused directly in a Node.js bot.
 */
export class CognitiveTimer {
  private readonly rho: number;
  private readonly rng: () => number;
  private prevZ = 0;
  private hasPrev = false;

  constructor(options?: { rho?: number; rng?: () => number }) {
    this.rho = options?.rho ?? 0.4;
    this.rng = options?.rng ?? Math.random;
  }

  public reset(): void {
    this.prevZ = 0;
    this.hasPrev = false;
  }

  private sampleStandardNormal(): number {
    // Box-Muller transform avoiding log(0)
    const u1 = Math.max(1e-7, this.rng());
    const u2 = this.rng();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  private sampleAr1Residual(): number {
    const eps = this.sampleStandardNormal();
    const z = this.hasPrev
      ? this.rho * this.prevZ + Math.sqrt(1 - this.rho * this.rho) * eps
      : eps;
    this.prevZ = Math.max(-2.4, Math.min(2.4, z));
    this.hasPrev = true;
    return this.prevZ;
  }

  public estimate(ctx: TimingContext): TimingEstimate {
    const phaseFactor = computePhaseMultiplier(ctx.ply);
    const entropy = Math.max(0, ctx.maiaEntropyBits);
    const z = this.sampleAr1Residual();

    const hasCrit = typeof ctx.critGapCp === 'number' && Number.isFinite(ctx.critGapCp);
    const gap = hasCrit ? Math.max(0, ctx.critGapCp!) : 20;
    const tension = Math.max(0, Math.min(1, ctx.tacticalTension ?? 0.2));

    // Base 5+0 Blitz median think time (~2.85s routine middlegame, ~0.78s scramble)
    // Natural human log-normal spread (sigma = 0.52) keeps tempo CV varied and time<->pressure r in 0.25–0.45
    let baseMedianMs = ctx.lowTimeMode ? 780 : 2850;
    let sigma = ctx.lowTimeMode ? 0.30 : 0.52;
    let reason: TimingEstimate['reason'] = ctx.lowTimeMode ? 'scramble' : 'normal';

    // Entropy multiplier: high ambiguity (~2.5-3.5 bits) adds time; consensus speeds up
    const entropyFactor = ctx.lowTimeMode
      ? 0.80 + Math.min(entropy, 3.0) * 0.13
      : 0.74 + Math.min(entropy, 3.5) * 0.20;

    // Position criticality multiplier driven by Stockfish Crit gap (bestMoverCp - secondBestMoverCp):
    // - Routine / low-crit (<25 cp): fast (~1.8s–4.5s)
    // - Moderate ramp (25..60 cp): smooth transition (~4.2s–8.5s)
    // - High-crit / sharp tactical (>=60 cp): noticeably longer (~9.0s–16.0s in 5+0 Blitz)
    let rawCritFactor: number;
    if (gap < 25) {
      rawCritFactor = 0.88 + (gap / 25) * 0.16; // 0.88 .. 1.04
    } else if (gap < 60) {
      rawCritFactor = 1.04 + ((gap - 25) / 35) * 1.26; // 1.04 .. 2.30
    } else {
      rawCritFactor = 2.30 + Math.min(1, (gap - 60) / 140) * 0.85; // 2.30 .. 3.15
    }
    const critFactor = ctx.lowTimeMode
      ? 1 + (rawCritFactor - 1) * 0.38
      : rawCritFactor;

    // Tactical piece tension factor (checks, hanging pieces, multi-piece clashes)
    const tensionFactor = ctx.lowTimeMode
      ? 0.94 + tension * 0.20
      : 0.90 + tension * 0.32;

    let multiplier = phaseFactor * entropyFactor * critFactor * tensionFactor;

    // Sharp human speedups for intuitive / obvious situations
    if (ctx.legalMoveCount <= 1) {
      baseMedianMs = ctx.lowTimeMode ? 320 : 580;
      sigma = 0.22;
      multiplier = 1.0;
      reason = 'forced';
    } else if (ctx.isForcedMateIn1) {
      baseMedianMs = ctx.lowTimeMode ? 360 : 680;
      sigma = 0.24;
      multiplier = 1.0;
      reason = 'mate';
    } else if (ctx.isBookMove) {
      baseMedianMs = ctx.lowTimeMode ? 400 : 920;
      sigma = 0.28;
      multiplier = 0.85 + Math.min(ctx.ply, 10) * 0.03;
      reason = 'book';
    } else if (ctx.isCloseLossSlip) {
      // Natural 6s–12s pause right before a Phase 2 Close Loss slip so clock pacing
      // reflects genuine human calculation/miscalculation instead of speed-throwing.
      baseMedianMs = ctx.lowTimeMode ? 1250 : 8600;
      sigma = ctx.lowTimeMode ? 0.24 : 0.20;
      multiplier = ctx.lowTimeMode ? 1.0 : 0.92 + tension * 0.18;
      reason = ctx.lowTimeMode ? 'scramble' : 'critical';
    } else if (ctx.isRecapture && ctx.topMaiaProb >= 0.42) {
      // Obvious recaptures stay brisk (1.8s–3.6s normal, ~0.5s scramble) even if Crit gap is large
      baseMedianMs = ctx.lowTimeMode ? 460 : 2250;
      sigma = 0.24;
      multiplier = 0.88 + tension * 0.22;
      reason = 'recapture';
    } else {
      if (!ctx.lowTimeMode && hasCrit && gap >= 60) {
        reason = 'critical';
      }
      if (ctx.topMaiaProb >= 0.78) {
        // Very clear human move consensus: noticeably faster on routine moves, gentle on sharp tactics
        multiplier *= gap >= 60 ? 0.84 : 0.70;
      }
    }

    // Optional remaining clock scaling (5+0 Blitz clock pressure compresses deep thinks naturally)
    if (typeof ctx.remainingSeconds === 'number' && ctx.remainingSeconds > 0) {
      if (ctx.remainingSeconds < 15) {
        multiplier *= 0.28;
      } else if (ctx.remainingSeconds < 45) {
        multiplier *= 0.46;
      } else if (ctx.remainingSeconds < 90) {
        multiplier *= 0.72;
      } else if (ctx.remainingSeconds < 150) {
        multiplier *= 0.88;
      }
    }

    const medianMs = baseMedianMs * multiplier;
    const rawLogNormal = medianMs * Math.exp(sigma * z);

    const isHealthyCloseLossSlip = Boolean(
      ctx.isCloseLossSlip &&
        !ctx.lowTimeMode &&
        !(typeof ctx.remainingSeconds === 'number' && ctx.remainingSeconds < 90)
    );
    const floorMs = isHealthyCloseLossSlip ? 6000 : ctx.lowTimeMode ? 280 : 450;
    const ceilingMs = isHealthyCloseLossSlip ? 12000 : ctx.lowTimeMode ? 3200 : 16500;
    const targetMs = ctx.fullLoss
      ? Math.round(3000 + 6000 * (this.rng() + this.rng()) / 2)
      : Math.round(Math.max(floorMs, Math.min(ceilingMs, rawLogNormal)));
    const minMs = ctx.fullLoss ? 3000 : Math.round(Math.max(floorMs, medianMs * Math.exp(-sigma)));
    const maxMs = ctx.fullLoss ? 9000 : Math.round(Math.min(ceilingMs, medianMs * Math.exp(sigma)));

    return {
      targetMs,
      minMs,
      maxMs,
      phaseFactor: Number(phaseFactor.toFixed(2)),
      entropyBits: Number(entropy.toFixed(2)),
      reason,
    };
  }
}
