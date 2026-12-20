import { Chess } from 'chess.js';
import {
  createMaia,
  encodePosition,
  mirrorUci,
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
 * Verify Black-to-move board mirroring parity for a FEN:
 * - When `turn === 'b'`, `encodePosition` flips ranks (1<->8), swaps piece colors,
 *   and sets side-to-move plane (12) to all 1s.
 * - `mirrorUci(mirrorUci(uci)) === uci` for every legal move.
 */
export function verifyBlackMirroringInvariants(rawFen: string): {
  mirrored: boolean;
  legalMoveCount: number;
  allMovesRoundTrip: boolean;
} {
  const cleanedFen = sanitizeFenForMaia(rawFen);
  const chess = new Chess(cleanedFen);
  const turn = chess.turn();
  const encoded = encodePosition(cleanedFen);
  const expectedMirrored = turn === 'b';

  if (encoded.mirrored !== expectedMirrored) {
    throw new Error(
      `Maia-2 mirroring mismatch for turn=${turn}: expected mirrored=${expectedMirrored}, got ${encoded.mirrored}`
    );
  }

  // Channel 12 (side-to-move plane) must always be all 1s after mirroring
  for (let sq = 0; sq < 64; sq++) {
    if (encoded.planes[12 * 64 + sq] !== 1) {
      throw new Error('Maia-2 side-to-move plane invariant failed');
    }
  }

  const legal = chess.moves({ verbose: true });
  let allMovesRoundTrip = true;
  for (const m of legal) {
    const uci = m.from + m.to + (m.promotion ?? '');
    if (mirrorUci(mirrorUci(uci)) !== uci) {
      allMovesRoundTrip = false;
      break;
    }
  }

  return {
    mirrored: encoded.mirrored,
    legalMoveCount: legal.length,
    allMovesRoundTrip,
  };
}

/**
 * Concrete IHumanPolicyModel backed by @indiefoundry/maia2-onnx.
 *
 * Works identically with:
 * - onnxruntime-web (single-threaded WASM inside Browser/Tauri Web Worker)
 * - onnxruntime-node (inside a standalone Node.js Lichess/Chess.com bot)
 *
 * Pre-cleans castling & en-passant FEN via chess.js, verifies Black-to-move
 * mirroring, and asserts every returned Maia move is legal in the original FEN.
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

    // Build ground-truth legal move map from original (un-mirrored) FEN
    const chess = new Chess(cleanedFen);
    const legalUcis = new Set(
      chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''))
    );

    const pred = await this.maia.predict(cleanedFen, selfElo, oppoElo);
    this.ready = true;

    const moves: PolicyMove[] = [];
    for (const m of pred.moves) {
      if (!legalUcis.has(m.uci)) {
        throw new Error(
          `Maia-2 mirroring/legality error: returned illegal move "${m.uci}" for FEN "${cleanedFen}"`
        );
      }
      moves.push({
        uci: m.uci,
        san: m.san,
        probability: m.p,
      });
    }

    return {
      moves,
      winProbability: pred.sideToMoveWinProb,
      modelName: this.name,
      isFallback: false,
      inferenceMs: Date.now() - start,
    };
  }
}

/**
 * Explicit sentinel policy model used ONLY when `maia2_int8_fp16.onnx` (or `maia2-rapid.fp16.onnx`)
 * is missing or failed to load.
 *
 * NEVER invents junk check/capture probabilities or random moves!
 * Returns an empty move list with `isFallback: true` so `selectMove()` strictly runs
 * Stockfish MultiPV Human-Gap Sampling inside the `cpDrop <= maxCpDrop` safe pool.
 */
export class UnavailablePolicyModel implements IHumanPolicyModel {
  public readonly name = 'Maia Missing · SF-Human';
  public readonly isFallback = true;
  public readonly warning: string;

  constructor(warning?: string) {
    this.warning =
      warning ?? 'Maia-2 ONNX missing — running Stockfish-only fallback';
  }

  public isReady(): boolean {
    return true;
  }

  public async warmup(): Promise<void> {
    // No-op
  }

  public async predict(
    _rawFen: string,
    _selfElo: number,
    _oppoElo: number
  ): Promise<HumanPolicyResult> {
    return {
      moves: [],
      winProbability: 0.5,
      modelName: this.name,
      isFallback: true,
      inferenceMs: 0,
      warning: this.warning,
    };
  }
}
