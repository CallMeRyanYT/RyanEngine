import type { PolicyMove, TimingContext, TimingEstimate } from './types';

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

    // Base 5+0 Blitz median think time (~2.6s in normal middlegame, ~0.75s in scramble)
    let baseMedianMs = ctx.lowTimeMode ? 760 : 2550;
    let sigma = ctx.lowTimeMode ? 0.28 : 0.42;
    let reason: TimingEstimate['reason'] = ctx.lowTimeMode ? 'scramble' : 'normal';

    // Entropy multiplier: high ambiguity (~2.5-3.5 bits) adds time; consensus (~0.3 bits) speeds up
    const entropyFactor = ctx.lowTimeMode
      ? 0.78 + Math.min(entropy, 3.0) * 0.14
      : 0.68 + Math.min(entropy, 3.5) * 0.24;

    let multiplier = phaseFactor * entropyFactor;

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
      baseMedianMs = ctx.lowTimeMode ? 400 : 880;
      sigma = 0.28;
      multiplier = 0.85 + Math.min(ctx.ply, 10) * 0.03;
      reason = 'book';
    } else if (ctx.isRecapture && ctx.topMaiaProb >= 0.42) {
      baseMedianMs = ctx.lowTimeMode ? 420 : 950;
      sigma = 0.26;
      multiplier = 0.92;
      reason = 'recapture';
    } else if (ctx.topMaiaProb >= 0.78) {
      // Very clear human move consensus
      multiplier *= 0.65;
    }

    // Optional remaining clock scaling (for official bot use when clock is known)
    if (typeof ctx.remainingSeconds === 'number' && ctx.remainingSeconds > 0) {
      if (ctx.remainingSeconds < 15) {
        multiplier *= 0.35;
      } else if (ctx.remainingSeconds < 45) {
        multiplier *= 0.55;
      } else if (ctx.remainingSeconds < 90) {
        multiplier *= 0.78;
      }
    }

    const medianMs = baseMedianMs * multiplier;
    const rawLogNormal = medianMs * Math.exp(sigma * z);

    const floorMs = ctx.lowTimeMode ? 280 : 420;
    const ceilingMs = ctx.lowTimeMode ? 2400 : 12500;
    const targetMs = Math.round(Math.max(floorMs, Math.min(ceilingMs, rawLogNormal)));
    const minMs = Math.round(Math.max(floorMs, medianMs * Math.exp(-sigma)));
    const maxMs = Math.round(Math.min(ceilingMs, medianMs * Math.exp(sigma)));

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
