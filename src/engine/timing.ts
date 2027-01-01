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
    const gap = hasCrit ? Math.max(0, ctx.critGapCp!) : 15;
    const spread =
      typeof ctx.maiaTop3SpreadCp === 'number' && Number.isFinite(ctx.maiaTop3SpreadCp)
        ? Math.max(0, ctx.maiaTop3SpreadCp)
        : 0;
    const closeCount =
      typeof ctx.closeCandidateCount === 'number' && Number.isFinite(ctx.closeCandidateCount)
        ? Math.max(0, ctx.closeCandidateCount)
        : 0;
    const tension = Math.max(0, Math.min(1, ctx.tacticalTension ?? 0.2));

    // Remaining clock pressure multiplier (5+0 Blitz naturally compresses deep thinks under low clock)
    let clockScale = 1.0;
    if (typeof ctx.remainingSeconds === 'number' && ctx.remainingSeconds > 0) {
      if (ctx.remainingSeconds < 15) {
        clockScale = 0.22;
      } else if (ctx.remainingSeconds < 35) {
        clockScale = 0.38;
      } else if (ctx.remainingSeconds < 70) {
        clockScale = 0.62;
      } else if (ctx.remainingSeconds < 120) {
        clockScale = 0.84;
      }
    }

    // Full Loss keeps its dedicated 3–9s human pacing untouched
    if (ctx.fullLoss) {
      const targetMs = Math.round(3000 + (6000 * (this.rng() + this.rng())) / 2);
      return {
        targetMs,
        minMs: 3000,
        maxMs: 9000,
        phaseFactor: Number(phaseFactor.toFixed(2)),
        entropyBits: Number(entropy.toFixed(2)),
        reason: 'normal',
      };
    }

    // Close Loss Phase 2 slip keeps its natural 6–12s calculation pause untouched
    if (ctx.isCloseLossSlip) {
      const isHealthy = !ctx.lowTimeMode && clockScale >= 0.8;
      const baseMs = ctx.lowTimeMode ? 1250 : 8600 * (0.92 + tension * 0.18) * clockScale;
      const sigmaSlip = ctx.lowTimeMode ? 0.24 : 0.20;
      const floorSlip = isHealthy ? 6000 : ctx.lowTimeMode ? 280 : Math.max(450, Math.round(6000 * clockScale));
      const ceilSlip = isHealthy ? 12000 : ctx.lowTimeMode ? 3200 : Math.max(1200, Math.round(12000 * clockScale));
      const targetMs = Math.round(
        Math.max(floorSlip, Math.min(ceilSlip, baseMs * Math.exp(sigmaSlip * z)))
      );
      return {
        targetMs,
        minMs: Math.round(Math.max(floorSlip, baseMs * Math.exp(-sigmaSlip))),
        maxMs: Math.round(Math.min(ceilSlip, baseMs * Math.exp(sigmaSlip))),
        phaseFactor: Number(phaseFactor.toFixed(2)),
        entropyBits: Number(entropy.toFixed(2)),
        reason: ctx.lowTimeMode ? 'scramble' : 'critical',
      };
    }

    // --- 3-Tier Natural Human Pacing Model (target CV ~0.85–1.15, positive complexity correlation) ---
    // Tier 1: Obvious moves (forced reply, mate-in-1, book, recapture, or single dominant Maia >= 60%) -> 1.2–3.0s
    // Tier 3: Complex tactical / branching (top-3 Maia eval spread >= 150 cp, sharp crit gap >= 60 cp,
    //         or >= 3 close branching candidates with high entropy) -> 13.0–24.0s
    // Tier 2: Standard developing / quiet moves -> 4.0–9.0s
    const isForcedSingle = ctx.legalMoveCount <= 1;
    const isDominantHuman = !ctx.isBookMove && ctx.topMaiaProb >= 0.60;
    const isObviousRecapture = ctx.isRecapture && ctx.topMaiaProb >= 0.42;
    const isComplexBranching =
      spread >= 150 ||
      (hasCrit && gap >= 60) ||
      (closeCount >= 3 && entropy >= 2.4 && (tension >= 0.35 || spread >= 90 || gap >= 30));

    let medianMs: number;
    let sigma: number;
    let floorMs: number;
    let ceilingMs: number;
    let reason: TimingEstimate['reason'] = ctx.lowTimeMode ? 'scramble' : 'normal';

    if (isForcedSingle) {
      reason = 'forced';
      medianMs = ctx.lowTimeMode ? 360 : 1450 * clockScale;
      sigma = 0.22;
      floorMs = ctx.lowTimeMode ? 260 : Math.max(350, Math.round(1200 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 900 : Math.max(850, Math.round(2300 * clockScale));
    } else if (ctx.isForcedMateIn1) {
      reason = 'mate';
      medianMs = ctx.lowTimeMode ? 400 : 1550 * clockScale;
      sigma = 0.24;
      floorMs = ctx.lowTimeMode ? 260 : Math.max(350, Math.round(1200 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 1050 : Math.max(950, Math.round(2500 * clockScale));
    } else if (ctx.isBookMove) {
      reason = 'book';
      medianMs = ctx.lowTimeMode ? 440 : (1450 + Math.min(ctx.ply, 10) * 45) * clockScale;
      sigma = 0.26;
      floorMs = ctx.lowTimeMode ? 280 : Math.max(350, Math.round(1200 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 1200 : Math.max(1000, Math.round(2800 * clockScale));
    } else if (isObviousRecapture) {
      reason = 'recapture';
      medianMs = ctx.lowTimeMode ? 500 : 1900 * (0.92 + tension * 0.16) * clockScale;
      sigma = 0.24;
      floorMs = ctx.lowTimeMode ? 300 : Math.max(400, Math.round(1200 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 1400 : Math.max(1100, Math.round(3000 * clockScale));
    } else if (isDominantHuman && spread < 220) {
      // Single dominant Maia move (>= 60%) feels natural and brisk (1.2–3.0s)
      reason = ctx.lowTimeMode ? 'scramble' : 'normal';
      const dominanceSpeed = Math.max(0.78, 1.08 - (ctx.topMaiaProb - 0.60) * 0.75);
      medianMs = ctx.lowTimeMode ? 560 : 2100 * dominanceSpeed * clockScale;
      sigma = 0.26;
      floorMs = ctx.lowTimeMode ? 300 : Math.max(400, Math.round(1200 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 1600 : Math.max(1200, Math.round(3000 * clockScale));
    } else if (isComplexBranching) {
      // Deliberate 13.0–24.0s think spikes on tactical / branching positions (compressed under low clock)
      reason = ctx.lowTimeMode ? 'scramble' : 'critical';
      const spreadLift = Math.min(0.28, (spread / 300) * 0.24);
      const gapLift = Math.min(0.22, (gap / 180) * 0.20);
      const branchLift = closeCount >= 3 ? Math.min(0.18, (closeCount - 2) * 0.08) : 0;
      const complexFactor =
        (0.84 + spreadLift + gapLift + branchLift + tension * 0.16) *
        (0.85 + Math.min(phaseFactor, 1.35) * 0.18);
      medianMs = ctx.lowTimeMode
        ? 1450 * (0.90 + tension * 0.25)
        : 16200 * complexFactor * clockScale;
      sigma = ctx.lowTimeMode ? 0.28 : 0.24;
      floorMs = ctx.lowTimeMode ? 500 : Math.max(1100, Math.round(13000 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 3200 : Math.max(2400, Math.round(24000 * clockScale));
    } else {
      // Standard developing / quiet moves: 4.0–9.0s (phase + entropy + tension modulated)
      reason = ctx.lowTimeMode ? 'scramble' : 'normal';
      const entropyFactor = 0.82 + Math.min(entropy, 3.4) * 0.12;
      const tensionFactor = 0.90 + tension * 0.24;
      const mildCritFactor = 0.92 + Math.min(1, gap / 60) * 0.22;
      const phaseSoft = 0.78 + phaseFactor * 0.24;
      medianMs = ctx.lowTimeMode
        ? 840 * entropyFactor * tensionFactor
        : 5600 * phaseSoft * entropyFactor * tensionFactor * mildCritFactor * clockScale;
      sigma = ctx.lowTimeMode ? 0.30 : 0.28;
      floorMs = ctx.lowTimeMode ? 340 : Math.max(600, Math.round(4000 * clockScale));
      ceilingMs = ctx.lowTimeMode ? 2400 : Math.max(1600, Math.round(9000 * clockScale));
    }

    const rawLogNormal = medianMs * Math.exp(sigma * z);
    const targetMs = Math.round(Math.max(floorMs, Math.min(ceilingMs, rawLogNormal)));
    const minMs = Math.round(Math.max(floorMs, Math.min(ceilingMs, medianMs * Math.exp(-sigma))));
    const maxMs = Math.round(Math.min(ceilingMs, Math.max(floorMs, medianMs * Math.exp(sigma))));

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
