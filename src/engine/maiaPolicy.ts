import { Chess } from 'chess.js';
import {
  createMaia,
  type Maia,
  type SessionLike,
  type TensorConstructor,
} from '@indiefoundry/maia2-onnx';
import { sanitizeFenForMaia, STARTING_FEN } from './fen';
import type { HumanPolicyResult, IHumanPolicyModel, PolicyMove } from './types';

export interface Maia2PolicyOptions {
  session: SessionLike;
  Tensor: TensorConstructor;
  modelName?: string;
}

/**
 * Concrete IHumanPolicyModel backed by @indiefoundry/maia2-onnx.
 *
 * Works identically with:
 * - onnxruntime-web (single-threaded WASM inside Browser/Tauri Web Worker)
 * - onnxruntime-node (inside a standalone Node.js Lichess/Chess.com bot)
 *
 * All Black-to-move mirroring is performed cleanly by @indiefoundry/maia2-onnx's
 * encodePosition/decodeMoves, while we pre-clean castling & en-passant FEN via chess.js.
 */
export class Maia2OnnxPolicyModel implements IHumanPolicyModel {
  public readonly name: string;
  public readonly isFallback = false;
  private readonly maia: Maia;
  private ready = false;

  constructor(options: Maia2PolicyOptions) {
    this.name = options.modelName ?? 'Maia-2 ONNX (int8-fp16)';
    this.maia = createMaia({
      session: options.session,
      Tensor: options.Tensor,
    });
  }

  public isReady(): boolean {
    return this.ready;
  }

  public async warmup(): Promise<void> {
    if (this.ready) return;
    // Run one dummy inference on the starting position to compile WASM kernels upfront
    await this.maia.predict(STARTING_FEN, 1500, 1500);
    this.ready = true;
  }

  public async predict(
    rawFen: string,
    selfElo: number,
    oppoElo: number
  ): Promise<HumanPolicyResult> {
    const start = Date.now();
    const cleanedFen = sanitizeFenForMaia(rawFen);
    const pred = await this.maia.predict(cleanedFen, selfElo, oppoElo);
    this.ready = true;

    const moves: PolicyMove[] = pred.moves.map((m) => ({
      uci: m.uci,
      san: m.san,
      probability: m.p,
    }));

    return {
      moves,
      winProbability: pred.sideToMoveWinProb,
      modelName: this.name,
      isFallback: false,
      inferenceMs: Date.now() - start,
    };
  }
}

const PIECE_VALUE: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3.1,
  r: 5,
  q: 9,
  k: 0,
};

const CENTER_SQUARES = new Set(['d4', 'e4', 'd5', 'e5']);
const EXTENDED_CENTER = new Set(['c3', 'd3', 'e3', 'f3', 'c4', 'f4', 'c5', 'f5', 'c6', 'd6', 'e6', 'f6']);

/**
 * Lightweight deterministic fallback policy used ONLY when `public/models/maia2_int8_fp16.onnx`
 * has not yet been placed by the user. Clearly flagged `isFallback: true` in UI and telemetry.
 */
export class HeuristicFallbackPolicyModel implements IHumanPolicyModel {
  public readonly name = 'Heuristic Fallback (Maia-2 ONNX missing)';
  public readonly isFallback = true;

  public isReady(): boolean {
    return true;
  }

  public async warmup(): Promise<void> {
    // No-op
  }

  public async predict(
    rawFen: string,
    selfElo: number,
    _oppoElo: number
  ): Promise<HumanPolicyResult> {
    const start = Date.now();
    const cleanedFen = sanitizeFenForMaia(rawFen);
    const chess = new Chess(cleanedFen);
    const legal = chess.moves({ verbose: true });
    if (legal.length === 0) {
      return {
        moves: [],
        winProbability: 0.5,
        modelName: this.name,
        isFallback: true,
        inferenceMs: Date.now() - start,
      };
    }

    const eloScale = Math.max(0.6, Math.min(1.3, selfElo / 1600));
    const scored = legal.map((m) => {
      let logit = 0.0;
      if (m.san.includes('#')) logit += 6.0;
      if (m.san.includes('+')) logit += 0.55;
      if (m.flags.includes('k') || m.flags.includes('q')) logit += 1.25; // Castling
      if (m.captured) {
        const gain = (PIECE_VALUE[m.captured] ?? 1) - (PIECE_VALUE[m.piece] ?? 1) * 0.45;
        logit += 0.9 + Math.max(-0.5, gain * 0.45);
      }
      if (m.promotion === 'q') logit += 3.5;
      if (CENTER_SQUARES.has(m.to)) logit += 0.65;
      else if (EXTENDED_CENTER.has(m.to)) logit += 0.3;
      if ((m.piece === 'n' || m.piece === 'b') && (m.from[1] === '1' || m.from[1] === '8')) {
        logit += 0.6;
      }
      if (m.piece === 'k' && !m.flags.includes('k') && !m.flags.includes('q')) {
        logit -= 0.7;
      }
      return {
        uci: m.from + m.to + (m.promotion ?? ''),
        san: m.san,
        logit: logit * eloScale,
      };
    });

    const maxLogit = Math.max(...scored.map((s) => s.logit));
    const exps = scored.map((s) => Math.exp(s.logit - maxLogit));
    const sum = exps.reduce((a, b) => a + b, 0);

    const moves: PolicyMove[] = scored
      .map((s, idx) => ({
        uci: s.uci,
        san: s.san,
        probability: exps[idx] / sum,
      }))
      .sort((a, b) => b.probability - a.probability);

    return {
      moves,
      winProbability: 0.5,
      modelName: this.name,
      isFallback: true,
      inferenceMs: Date.now() - start,
    };
  }
}
