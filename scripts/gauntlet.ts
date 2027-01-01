import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import * as ort from 'onnxruntime-web';
import {
  allowsCleanQueenHangIn1Ply,
  BRACKET_ORDER,
  createDefaultEngineConfig,
  Maia2OnnxPolicyModel,
  RyanEngineController,
  StockfishUciController,
  type Color,
  type EloBracketId,
  type IUciTransport,
} from '../src/engine/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const MOVE_13_FEN = 'r2q1r2/ppp2p1k/7p/2bPnb1Q/8/1BN5/PP3PPP/R4RK1 b - - 1 13';

const LOW_TIME_BENCH_FENS = [
  'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 4 5',
  'r2q1r2/ppp2p1k/7p/2bPnb1Q/8/1BN5/PP3PPP/R4RK1 b - - 1 13',
  'r1b2rk1/2q1bppp/p2p1n2/np2p3/3PP3/5N1P/PPBN1PP1/R1BQR1K1 w - - 0 13',
  '2r2rk1/pp3ppp/4p3/8/2B5/1P4P1/P4P1P/3R1RK1 b - - 0 27',
  'r2qk2r/ppp2ppp/2n2n2/2b1p3/3p4/2N2N2/PPP1BPPP/R1BQ1RK1 w kq - 0 8',
  '4rrk1/1pp2ppp/p1np1q2/4p3/2B1P1b1/2NP1N2/PPP2PPP/R2Q1RK1 b - - 2 11',
];

function createNodeStockfishTransport(): IUciTransport {
  const sfDir = path.join(ROOT, 'node_modules', 'stockfish', 'bin');
  const sfScript = path.join(sfDir, 'stockfish-19-lite-single.js');
  const proc = spawn(process.execPath, [sfScript], {
    cwd: sfDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const listeners = new Set<(line: string) => void>();
  let buffer = '';

  proc.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const fn of listeners) fn(trimmed);
    }
  });

  return {
    send(command: string) {
      if (!proc.killed && proc.stdin.writable) {
        proc.stdin.write(`${command}\n`);
      }
    },
    onLine(listener: (line: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
      if (!proc.killed) {
        proc.kill();
      }
    },
  };
}

class StockfishOpponent {
  private readonly transport: IUciTransport;
  private readyWaiters: Array<() => void> = [];
  private uciWaiters: Array<() => void> = [];
  private bestMoveResolver: ((uci: string) => void) | null = null;

  constructor() {
    this.transport = createNodeStockfishTransport();
    this.transport.onLine((line) => {
      if (line === 'uciok') {
        this.uciWaiters.splice(0).forEach((fn) => fn());
      } else if (line === 'readyok') {
        this.readyWaiters.shift()?.();
      } else if (line.startsWith('bestmove ') && this.bestMoveResolver) {
        const mv = line.trim().split(/\s+/)[1];
        const resolve = this.bestMoveResolver;
        this.bestMoveResolver = null;
        resolve(mv);
      }
    });
  }

  private waitUci(): Promise<void> {
    return new Promise((resolve) => {
      this.uciWaiters.push(resolve);
      this.transport.send('uci');
    });
  }

  private waitReady(): Promise<void> {
    return new Promise((resolve) => {
      this.readyWaiters.push(resolve);
      this.transport.send('isready');
    });
  }

  public async init(): Promise<void> {
    await this.waitUci();
    this.transport.send('setoption name Threads value 1');
    this.transport.send('setoption name Hash value 16');
    await this.waitReady();
  }

  public async configureElo(targetElo: number): Promise<void> {
    this.transport.send('setoption name UCI_LimitStrength value true');
    if (targetElo < 1320) {
      this.transport.send('setoption name UCI_Elo value 1320');
      this.transport.send('setoption name Skill Level value 0');
    } else {
      this.transport.send(`setoption name UCI_Elo value ${Math.min(3190, targetElo)}`);
    }
    this.transport.send('ucinewgame');
    await this.waitReady();
  }

  public async getMove(fen: string, targetElo: number): Promise<string> {
    this.transport.send(`position fen ${fen}`);
    const goCmd =
      targetElo < 1100
        ? 'go depth 1 movetime 25'
        : targetElo <= 1400
        ? 'go movetime 70'
        : targetElo <= 1750
        ? 'go movetime 90'
        : 'go movetime 110';

    return new Promise((resolve) => {
      this.bestMoveResolver = resolve;
      this.transport.send(goCmd);
    });
  }

  public dispose(): void {
    this.transport.send('quit');
    this.transport.dispose?.();
  }
}

interface GameStats {
  tier: EloBracketId;
  opponentElo: number;
  ryanColor: Color;
  result: 'win' | 'draw' | 'loss';
  termination: string;
  plies: number;
  ryanMoves: number;
  engineMoves: number;
  bookMoves: number;
  totalCpl: number;
  maxCpl: number;
  minorMistakes: number; // CPL >= 100
  safeBlundersInjected: number; // Intentional Safe Blunders (CPL >= 200)
  catastrophicBlunders: number; // Unintentional CPL > 250 (or clean Q/R hang)
  queenHangs: number; // Clean 1-move Queen hangs (must ALWAYS be 0 in Close Loss!)
  criticalPositions: number;
  criticalTopHits: number;
  totalMaiaProb: number;
  sfTop1Matches: number;
  sfTop3Matches: number;
  scoredPlies: number;
  scoredTop1Hits: number;
  scoredTop3Hits: number;
  slice15Plies: number;
  slice15Top1Hits: number;
  slice15Top3Hits: number;
  slice15Cpl: number;
  maxZeroCplStreak: number;
  unusualQuietTop1Count: number;
  maxTop3Streak: number;
  top3Streaks: number[];
  quietCritPositions: number;
  quietCritTop1Hits: number;
  timingSamples: Array<{
    timeMs: number;
    critGapCp: number;
    tension: number;
    isRecapture: boolean;
    reason: string;
  }>;
  totalComputeMs: number;
  blunderNotes: string[];
  unusualNotes: string[];
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den > 1e-9 ? num / den : 0;
}

function coefficientOfVariation(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean <= 1e-9) return 0;
  const variance = values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / values.length;
  return Math.sqrt(variance) / mean;
}

interface TierSpec {
  bracket: EloBracketId;
  opponentElo: number;
  games: number;
  minScorePct: number;
  safeBlundersEnabled?: boolean;
  safeBlunderBudget?: 1 | 2;
  outcome?: 'close-loss' | 'full-loss';
}

const MATCH_MATRIX: TierSpec[] = [
  { bracket: 'under-1000', opponentElo: 950, games: 4, minScorePct: 80 },
  { bracket: '1000-plus', opponentElo: 1350, games: 4, minScorePct: 80 },
  { bracket: '1000-plus', opponentElo: 1700, games: 4, minScorePct: 60 },
  { bracket: '1000-plus', opponentElo: 2000, games: 4, minScorePct: 60 },
];

const SAFE_BLUNDER_MATRIX: TierSpec[] = [
  {
    bracket: 'under-1000',
    opponentElo: 850,
    games: 4,
    minScorePct: 80,
    safeBlundersEnabled: true,
    safeBlunderBudget: 2,
  },
  {
    bracket: '1000-plus',
    opponentElo: 1400,
    games: 4,
    minScorePct: 65,
    safeBlundersEnabled: true,
    safeBlunderBudget: 2,
  },
  {
    bracket: '1000-plus',
    opponentElo: 1900,
    games: 4,
    minScorePct: 65,
    safeBlundersEnabled: true,
    safeBlunderBudget: 1,
  },
];

const CLOSE_LOSS_MATRIX: TierSpec[] = [
  {
    bracket: 'under-1000',
    opponentElo: 900,
    games: 4,
    minScorePct: 0,
    outcome: 'close-loss',
  },
  {
    bracket: '1000-plus',
    opponentElo: 1350,
    games: 4,
    minScorePct: 0,
    outcome: 'close-loss',
  },
];

async function playSingleGame(
  ryan: RyanEngineController,
  opponent: StockfishOpponent,
  tier: TierSpec,
  ryanColor: Color,
  gameIndex: number
): Promise<GameStats> {
  const chess = new Chess();
  const config = createDefaultEngineConfig(tier.bracket, 'natural');
  config.persona = gameIndex % 2 === 0 ? 'solid' : 'aggressive';
  config.safeBlundersEnabled = Boolean(tier.safeBlundersEnabled);
  config.safeBlunderBudget = tier.safeBlunderBudget ?? 1;
  config.matchOutcome = tier.outcome ?? 'normal';
  const positionHistory = [chess.fen()];

  ryan.resetGame();
  await opponent.configureElo(tier.opponentElo);

  const stats: GameStats = {
    tier: tier.bracket,
    opponentElo: tier.opponentElo,
    ryanColor,
    result: 'draw',
    termination: 'draw',
    plies: 0,
    ryanMoves: 0,
    engineMoves: 0,
    bookMoves: 0,
    totalCpl: 0,
    maxCpl: 0,
    minorMistakes: 0,
    safeBlundersInjected: 0,
    catastrophicBlunders: 0,
    queenHangs: 0,
    criticalPositions: 0,
    criticalTopHits: 0,
    totalMaiaProb: 0,
    sfTop1Matches: 0,
    sfTop3Matches: 0,
    scoredPlies: 0,
    scoredTop1Hits: 0,
    scoredTop3Hits: 0,
    slice15Plies: 0,
    slice15Top1Hits: 0,
    slice15Top3Hits: 0,
    slice15Cpl: 0,
    maxZeroCplStreak: 0,
    unusualQuietTop1Count: 0,
    maxTop3Streak: 0,
    top3Streaks: [],
    quietCritPositions: 0,
    quietCritTop1Hits: 0,
    timingSamples: [],
    totalComputeMs: 0,
    blunderNotes: [],
    unusualNotes: [],
  };

  let lastMoveTo: string | null = null;
  let lastEvalMoverCp = 0;
  let remainingSeconds = 300;
  let currentTop3Streak = 0;
  let currentZeroCplStreak = 0;
  const MAX_PLIES = 160;

  while (!chess.isGameOver() && stats.plies < MAX_PLIES) {
    const turn = chess.turn();
    const fen = chess.fen();

    if (turn === ryanColor) {
      const sug = await ryan.suggestMove(fen, config, {
        positionHistory,
        lastMoveToSquare: lastMoveTo,
        remainingSeconds,
      });
      if (!sug) break;

      const isInCheckBefore = chess.inCheck();
      if (tier.outcome === 'close-loss') {
        const legalMoves = chess.moves({ verbose: true });
        const preMoveObj = legalMoves.find(
          (m) => m.from === sug.from && m.to === sug.to && (m.promotion ?? undefined) === sug.promotion
        );
        const hasNonHangingAlternative = legalMoves.some((m) => !allowsCleanQueenHangIn1Ply(fen, m));
        if (preMoveObj && hasNonHangingAlternative && allowsCleanQueenHangIn1Ply(fen, preMoveObj)) {
          stats.queenHangs += 1;
          stats.blunderNotes.push(`Ply ${stats.plies + 1} (${ryanColor}): 1-ply Q hang ${sug.san} on ${fen}`);
        }
      }
      const mv = chess.move({
        from: sug.from,
        to: sug.to,
        promotion: sug.promotion,
      });
      if (!mv) {
        throw new Error(`RyanEngine suggested illegal move ${sug.uci} on ${fen}`);
      }

      remainingSeconds = Math.max(5, remainingSeconds - sug.timing.targetMs / 1000);
      lastMoveTo = mv.to;
      lastEvalMoverCp = sug.evalMoverCp;
      stats.ryanMoves += 1;
      stats.totalComputeMs += sug.computeMs;

      if (sug.reason === 'book') {
        stats.bookMoves += 1;
      } else {
        stats.engineMoves += 1;
        stats.totalCpl += sug.cpl;
        stats.maxCpl = Math.max(stats.maxCpl, sug.cpl);
        stats.totalMaiaProb += sug.maiaProb;

        const isExcludedFromSmoothness =
          sug.reason === 'forced' ||
          sug.reason === 'punisher-mate' ||
          Boolean(sug.isObviousRecapture);
        const isForcedChoice =
          isExcludedFromSmoothness ||
          sug.reason === 'punisher-blunder' ||
          sug.reason === 'blunder-guard-fallback';

        const isFlatZeroDraw = Math.abs(sug.evalMoverCp) <= 20 && (sug.critGapCp ?? 0) <= 8;
        if (!isExcludedFromSmoothness) {
          stats.scoredPlies += 1;
          if (sug.matchedSfTop1) {
            stats.scoredTop1Hits += 1;
          }
          if (sug.matchedSfTop3) {
            stats.scoredTop3Hits += 1;
          }
          if (stats.slice15Plies < 15) {
            stats.slice15Plies += 1;
            if (sug.matchedSfTop1) stats.slice15Top1Hits += 1;
            if (sug.matchedSfTop3) stats.slice15Top3Hits += 1;
            stats.slice15Cpl += sug.cpl;
          }
          if (sug.cpl <= 10) {
            if (!isForcedChoice && !isFlatZeroDraw) {
              currentZeroCplStreak += 1;
              if (currentZeroCplStreak > stats.maxZeroCplStreak) {
                stats.maxZeroCplStreak = currentZeroCplStreak;
              }
            }
          } else {
            currentZeroCplStreak = 0;
          }
        }

        // Flag quiet < 12% Maia Stockfish #1 moves (excluding captures, checks, promotions,
        // check evasions, forced mate <= 3, mate-1 survival defenses, and forced only-move
        // survivals where no >= 12% Maia move exists without a > 240 cp blunder).
        const isMate1Survival =
          sug.evalMoverMate !== null &&
          sug.evalMoverMate < 0 &&
          sug.reason === 'blunder-guard-fallback';
        const isOnlyMoveSurvival =
          isMate1Survival ||
          sug.reason === 'blunder-guard-fallback' ||
          ((sug.critGapCp ?? 0) > 240 && Boolean(sug.mateVision?.includes('Human block M-1')));
        const chosenIsQuiet =
          !mv.captured &&
          !mv.promotion &&
          !mv.san.includes('+') &&
          !mv.san.includes('#') &&
          !isInCheckBefore &&
          !(sug.evalMoverMate !== null && sug.evalMoverMate > 0 && sug.evalMoverMate <= 3) &&
          !isOnlyMoveSurvival &&
          sug.reason !== 'forced';
        if (sug.matchedSfTop1 && chosenIsQuiet && sug.maiaProb < 0.12) {
          stats.unusualQuietTop1Count += 1;
          stats.unusualNotes.push(
            `Ply ${stats.plies + 1} (${ryanColor}): UNUSUAL QUIET #1 ${sug.san} Maia=${(sug.maiaProb * 100).toFixed(1)}% reason=${sug.reason} on ${fen}`
          );
        }

        if (sug.matchedSfTop1) {
          stats.sfTop1Matches += 1;
        }
        if (sug.matchedSfTop3) {
          stats.sfTop3Matches += 1;
          if (!isForcedChoice) {
            currentTop3Streak += 1;
            if (currentTop3Streak > stats.maxTop3Streak) {
              stats.maxTop3Streak = currentTop3Streak;
            }
          }
        } else {
          if (currentTop3Streak > 0) {
            stats.top3Streaks.push(currentTop3Streak);
          }
          currentTop3Streak = 0;
        }

        // Track quiet critical positions (non-capture, non-check, gap >= 45, non-obvious Maia < 0.30)
        const critGap = sug.critGapCp ?? 0;
        const sfBestCand = sug.topCandidates.find((c) => c.cpDrop === 0);
        const sfBestSan = sfBestCand?.san ?? (sug.matchedSfTop1 ? sug.san : '');
        const sfBestMaia = sfBestCand?.maiaProb ?? (sug.matchedSfTop1 ? sug.maiaProb : 1);
        const isQuietBest =
          Boolean(sfBestSan) &&
          !sfBestSan.includes('x') &&
          !sfBestSan.includes('+') &&
          !sfBestSan.includes('#') &&
          !sfBestSan.includes('=') &&
          !isInCheckBefore;
        if (isQuietBest && critGap >= 45 && sfBestMaia < 0.3) {
          stats.quietCritPositions += 1;
          if (sug.matchedSfTop1) {
            stats.quietCritTop1Hits += 1;
          }
        }

        stats.timingSamples.push({
          timeMs: sug.timing.targetMs,
          critGapCp: critGap,
          tension: sug.tacticalTension ?? 0,
          isRecapture: sug.timing.reason === 'recapture',
          reason: sug.timing.reason,
        });
        if (sug.isCriticalPosition) {
          stats.criticalPositions += 1;
          if (sug.matchedSfTop1) {
            stats.criticalTopHits += 1;
          }
        }
        if (sug.isSafeBlunder) {
          stats.safeBlundersInjected += 1;
        }
        if (sug.cpl >= 100) {
          stats.minorMistakes += 1;
        }
        // Only flag unintentional catastrophic blunders (>250) or over-ceiling (>460) blunders.
        // An intentional No-Unusual-#1 suppression of an ultra-obscure (<4% Maia) computer-only
        // breakthrough that keeps an equal/non-losing position (>= -25 cp) is NOT a blunder.
        const postMoveMoverCp =
          (sug.postMoveWhiteCp ?? 0) * (ryanColor === 'w' ? 1 : -1);
        const isSafeStudySuppression =
          Boolean(sug.smoothnessIntervention?.includes('No-Unusual-#1')) &&
          postMoveMoverCp >= -25;
        if (
          (!sug.isSafeBlunder && !isSafeStudySuppression && sug.cpl > 250) ||
          (sug.isSafeBlunder && sug.cpl > 460)
        ) {
          stats.catastrophicBlunders += 1;
          stats.blunderNotes.push(
            `Ply ${stats.plies + 1} (${ryanColor}): ${sug.san} CPL=${sug.cpl} reason=${sug.reason} on ${fen}`
          );
        }
      }
    } else {
      const oppUci = await opponent.getMove(fen, tier.opponentElo);
      const from = oppUci.slice(0, 2);
      const to = oppUci.slice(2, 4);
      const promotion = oppUci.length > 4 ? oppUci[4] : undefined;
      const mv = chess.move({ from, to, promotion });
      if (!mv) {
        throw new Error(`Opponent played illegal move ${oppUci} on ${fen}`);
      }
      lastMoveTo = mv.to;
    }

    positionHistory.push(chess.fen());
    stats.plies += 1;
  }

  if (currentTop3Streak > 0) {
    stats.top3Streaks.push(currentTop3Streak);
  }

  if (chess.isCheckmate()) {
    const loser = chess.turn();
    stats.result = loser === ryanColor ? 'loss' : 'win';
    stats.termination = 'checkmate';
  } else if (chess.isGameOver()) {
    stats.result = 'draw';
    stats.termination = chess.isStalemate()
      ? 'stalemate'
      : chess.isThreefoldRepetition()
      ? 'repetition'
      : chess.isInsufficientMaterial()
      ? 'insufficient'
      : '50-move';
  } else {
    if (lastEvalMoverCp >= 250) {
      stats.result = 'win';
      stats.termination = `adjudicated (+${(lastEvalMoverCp / 100).toFixed(1)})`;
    } else if (lastEvalMoverCp <= -250) {
      stats.result = 'loss';
      stats.termination = `adjudicated (${(lastEvalMoverCp / 100).toFixed(1)})`;
    } else {
      stats.result = 'draw';
      stats.termination = 'adjudicated (equal)';
    }
  }

  return stats;
}

async function main() {
  console.log('=========================================================================================');
  console.log('  RyanEngine Controlled Human Imperfection Gauntlet (REAL Maia-2 + Stockfish 19)');
  console.log('=========================================================================================\n');

  const modelPath = path.join(ROOT, 'public', 'models', 'maia2_int8_fp16.onnx');
  if (!fs.existsSync(modelPath)) {
    throw new Error(`Missing model file: ${modelPath}`);
  }

  ort.env.wasm.numThreads = 1;
  const modelBytes = fs.readFileSync(modelPath);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
  });
  const maiaPolicy = new Maia2OnnxPolicyModel({
    session,
    Tensor: ort.Tensor as unknown as ConstructorParameters<typeof Maia2OnnxPolicyModel>[0]['Tensor'],
  });
  await maiaPolicy.warmup();
  console.log(`Loaded Maia-2 ONNX: ${modelPath} (${(modelBytes.byteLength / (1024 * 1024)).toFixed(1)} MB)`);

  const ryanSf = new StockfishUciController(createNodeStockfishTransport());
  await ryanSf.warmup();
  const ryan = new RyanEngineController({
    policyModel: maiaPolicy,
    uciEngine: ryanSf,
  });

  const opponent = new StockfishOpponent();
  await opponent.init();

  const safeBlunderOnly = process.argv.includes('--safe-blunder-only');
  const benchmarkOnly = process.argv.includes('--benchmark-only');
  const normalOnly = process.argv.includes('--normal-only');
  const closeLossOnly = process.argv.includes('--close-loss-only');
  let allPassed = true;

  try {
    let move13Pass = true;
    let avgLowMs = 0;

    const fullLossOnly = process.argv.includes('--full-loss-only');
    if (!fullLossOnly) {
    if (!closeLossOnly) {
    // 1. Dedicated Move-13 Regression Check
    console.log('\n[1/6] Move-13 Regression Check (13... Qxd5?? FEN):');
    for (const bracket of BRACKET_ORDER) {
      const cfg = createDefaultEngineConfig(bracket, 'natural');
      const sug = await ryan.suggestMove(MOVE_13_FEN, cfg);
      const ok =
        Boolean(sug) &&
        sug!.uci !== 'd8d5' &&
        sug!.uci !== 'c5d4' &&
        sug!.uci !== 'f5g6' &&
        sug!.evalMoverCp > 300;
      if (!ok) move13Pass = false;
      console.log(
        `  ${bracket.padEnd(11)} -> ${sug?.san.padEnd(5)} | moverCp=${sug?.evalMoverCp} | whiteCp=${sug?.evalWhiteCp} | CPL=${sug?.cpl} | Maia=${Math.round((sug?.maiaProb ?? 0) * 100)}% | ${ok ? 'PASS' : 'FAIL'}`
      );
    }
    if (!move13Pass) allPassed = false;

    // 2. Low-Time Scramble Latency Benchmark
    console.log('\n[2/6] Low-Time Scramble Latency Benchmark (6 middlegame FENs):');
    const lowCfg = { ...createDefaultEngineConfig('1000-plus', 'natural'), lowTimeMode: true };
    const lowTimes: number[] = [];
    for (const fen of LOW_TIME_BENCH_FENS) {
      const t0 = performance.now();
      const sug = await ryan.suggestMove(fen, lowCfg);
      const dt = Math.round(performance.now() - t0);
      lowTimes.push(dt);
      console.log(
        `  ${dt.toString().padStart(4)} ms -> ${sug?.san.padEnd(5)} | CPL=${sug?.cpl} | reason=${sug?.reason}`
      );
    }
    avgLowMs = Math.round(lowTimes.reduce((a, b) => a + b, 0) / lowTimes.length);
    const latencyOk = avgLowMs <= 120;
    if (!latencyOk) allPassed = false;
    console.log(`  Average Low-Time Latency: ${avgLowMs} ms ${latencyOk ? 'PASS' : 'FAIL'}`);
    }

    if (benchmarkOnly) {
      if (!allPassed) process.exitCode = 1;
      return;
    }
    if (!safeBlunderOnly && !closeLossOnly) {
      // 3. 16-Game Self-Play Gauntlet with 2-Mode Low-Suspicion Tuning (Safe Blunders OFF)
      console.log('\n[3/6] Running 16-Game Gauntlet (2-Mode Low-Suspicion Human-Weighted)...\n');

    const tierSummaries: Array<{
      bracket: EloBracketId;
      opponentElo: number;
      wins: number;
      draws: number;
      losses: number;
      scorePct: number;
      minScorePct: number;
      avgCpl: number;
      maxCpl: number;
      mistakeRatePct: number;
      minorMistakes: number;
      critTopPct: number | null;
      critCount: number;
      blunders: number;
      avgMaiaPct: number;
      sf1Pct: number;
      sf3Pct: number;
      avgMs: number;
      passed: boolean;
    }> = [];

    let totalEngineMovesAll = 0;
    let totalCplAll = 0;
    let totalMistakesAll = 0;
    let totalCritPosAll = 0;
    let totalCritHitsAll = 0;
    let totalSf1All = 0;
    let totalSf3All = 0;
    let totalBlundersAll = 0;
    let totalSlice15Plies = 0;
    let totalSlice15Top1 = 0;
    let totalSlice15Top3 = 0;
    let totalSlice15Cpl = 0;
    let maxZeroCplStreakAll = 0;
    let unusualQuietTop1All = 0;
    let gamesOver15Scored = 0;
    let gamesOver72Top3 = 0;
    let maxPerGameTop3Over15 = 0;
    let maxTop3StreakAll = 0;
    const allTop3Streaks: number[] = [];
    let quietCritTotalAll = 0;
    let quietCritHitsAll = 0;
    const allTimingSamples: GameStats['timingSamples'] = [];

    for (const tier of MATCH_MATRIX) {
      let wins = 0;
      let draws = 0;
      let losses = 0;
      let totalCpl = 0;
      let maxCpl = 0;
      let minorMistakes = 0;
      let blunders = 0;
      let critPositions = 0;
      let critTopHits = 0;
      let totalMaia = 0;
      let engineMoves = 0;
      let sfTop1 = 0;
      let sfTop3 = 0;
      let totalMs = 0;
      let totalRyanMoves = 0;

      for (let g = 0; g < tier.games; g++) {
        const color: Color = g % 2 === 0 ? 'w' : 'b';
        const res = await playSingleGame(ryan, opponent, tier, color, g);

        if (res.result === 'win') wins += 1;
        else if (res.result === 'draw') draws += 1;
        else losses += 1;

        totalCpl += res.totalCpl;
        maxCpl = Math.max(maxCpl, res.maxCpl);
        minorMistakes += res.minorMistakes;
        blunders += res.catastrophicBlunders;
        critPositions += res.criticalPositions;
        critTopHits += res.criticalTopHits;
        totalMaia += res.totalMaiaProb;
        engineMoves += res.engineMoves;
        sfTop1 += res.sfTop1Matches;
        sfTop3 += res.sfTop3Matches;
        totalMs += res.totalComputeMs;
        totalRyanMoves += res.ryanMoves;
        maxZeroCplStreakAll = Math.max(maxZeroCplStreakAll, res.maxZeroCplStreak);
        unusualQuietTop1All += res.unusualQuietTop1Count;
        totalSlice15Plies += res.slice15Plies;
        totalSlice15Top1 += res.slice15Top1Hits;
        totalSlice15Top3 += res.slice15Top3Hits;
        totalSlice15Cpl += res.slice15Cpl;
        if (res.scoredPlies >= 15) {
          gamesOver15Scored += 1;
          const gScoredTop3Pct = (res.scoredTop3Hits / res.scoredPlies) * 100;
          maxPerGameTop3Over15 = Math.max(maxPerGameTop3Over15, gScoredTop3Pct);
          if (gScoredTop3Pct >= 72) {
            gamesOver72Top3 += 1;
          }
        }
        maxTop3StreakAll = Math.max(maxTop3StreakAll, res.maxTop3Streak);
        allTop3Streaks.push(...res.top3Streaks);
        quietCritTotalAll += res.quietCritPositions;
        quietCritHitsAll += res.quietCritTop1Hits;
        allTimingSamples.push(...res.timingSamples);

        const gAvgCpl = res.engineMoves > 0 ? (res.totalCpl / res.engineMoves).toFixed(1) : '0.0';
        const gSf1 = res.engineMoves > 0 ? ((res.sfTop1Matches / res.engineMoves) * 100).toFixed(0) : '0';
        const gSf3 = res.scoredPlies > 0 ? ((res.scoredTop3Hits / res.scoredPlies) * 100).toFixed(0) : '0';
        console.log(
          `  [${tier.bracket.padEnd(10)} vs ${tier.opponentElo}] Game ${g + 1}/${tier.games} (${color === 'w' ? 'White' : 'Black'}): ${res.result.toUpperCase().padEnd(4)} in ${String(res.plies).padStart(3)} plies (${res.termination}) | AvgCPL=${gAvgCpl} Top1=${gSf1}% Top3=${gSf3}% (${res.scoredPlies}p) Max0Strk=${res.maxZeroCplStreak} Unus#1=${res.unusualQuietTop1Count} Mist=${res.minorMistakes} Blund=${res.catastrophicBlunders}`
        );
        for (const note of res.blunderNotes) {
          console.log(`     ! BLUNDER: ${note}`);
        }
        for (const note of res.unusualNotes) {
          console.log(`     ! UNUSUAL: ${note}`);
        }
      }

      totalEngineMovesAll += engineMoves;
      totalCplAll += totalCpl;
      totalMistakesAll += minorMistakes;
      totalCritPosAll += critPositions;
      totalCritHitsAll += critTopHits;
      totalSf1All += sfTop1;
      totalSf3All += sfTop3;
      totalBlundersAll += blunders;

      const scorePct = ((wins + 0.5 * draws) / tier.games) * 100;
      const avgCpl = engineMoves > 0 ? totalCpl / engineMoves : 0;
      const mistakeRatePct = engineMoves > 0 ? (minorMistakes / engineMoves) * 100 : 0;
      const critTopPct = critPositions > 0 ? (critTopHits / critPositions) * 100 : null;
      const avgMaiaPct = engineMoves > 0 ? (totalMaia / engineMoves) * 100 : 0;
      const sf1Pct = engineMoves > 0 ? (sfTop1 / engineMoves) * 100 : 100;
      const sf3Pct = engineMoves > 0 ? (sfTop3 / engineMoves) * 100 : 100;
      const avgMs = totalRyanMoves > 0 ? totalMs / totalRyanMoves : 0;

      const tierPassed =
        blunders === 0 &&
        scorePct >= tier.minScorePct &&
        mistakeRatePct > 0;
      if (!tierPassed) allPassed = false;

      tierSummaries.push({
        bracket: tier.bracket,
        opponentElo: tier.opponentElo,
        wins,
        draws,
        losses,
        scorePct,
        minScorePct: tier.minScorePct,
        avgCpl,
        maxCpl,
        mistakeRatePct,
        minorMistakes,
        critTopPct,
        critCount: critPositions,
        blunders,
        avgMaiaPct,
        sf1Pct,
        sf3Pct,
        avgMs,
        passed: tierPassed,
      });
    }

    const overallAvgCpl =
      totalEngineMovesAll > 0 ? totalCplAll / totalEngineMovesAll : 0;
    const overallMistakePct =
      totalEngineMovesAll > 0 ? (totalMistakesAll / totalEngineMovesAll) * 100 : 0;
    const overallCritTopPct =
      totalCritPosAll > 0 ? (totalCritHitsAll / totalCritPosAll) * 100 : null;
    const overallSf1Pct =
      totalEngineMovesAll > 0 ? (totalSf1All / totalEngineMovesAll) * 100 : 100;
    const overallSf3Pct =
      totalEngineMovesAll > 0 ? (totalSf3All / totalEngineMovesAll) * 100 : 100;
    const slice15Top1Pct =
      totalSlice15Plies > 0 ? (totalSlice15Top1 / totalSlice15Plies) * 100 : 100;
    const slice15Top3Pct =
      totalSlice15Plies > 0 ? (totalSlice15Top3 / totalSlice15Plies) * 100 : 100;
    const slice15AvgCpl =
      totalSlice15Plies > 0 ? totalSlice15Cpl / totalSlice15Plies : 0;

    // Verify global Normal Mode recalibration & 15-move slice acceptance criteria
    const top1Ok = overallSf1Pct <= 44;
    const top3Ok = overallSf3Pct <= 68;
    const avgCplOk = overallAvgCpl >= 35 && overallAvgCpl <= 75;
    const slice15Ok =
      slice15Top1Pct <= 44 &&
      slice15Top3Pct <= 68 &&
      slice15AvgCpl >= 35 &&
      slice15AvgCpl <= 75;
    const critBandOk = overallCritTopPct !== null && overallCritTopPct <= 68;
    const mistakeOk = overallMistakePct > 0;
    const zeroStreakOk = maxZeroCplStreakAll <= 4;
    const noUnusualTop1Ok = unusualQuietTop1All === 0;
    const perGameTop3Ok = gamesOver72Top3 === 0;

    if (
      !top1Ok ||
      !top3Ok ||
      !avgCplOk ||
      !slice15Ok ||
      !critBandOk ||
      !mistakeOk ||
      totalBlundersAll > 0 ||
      !zeroStreakOk ||
      !noUnusualTop1Ok ||
      !perGameTop3Ok
    ) {
      allPassed = false;
    }

    // Print Full Report Table
    console.log('\n==============================================================================================================================');
    console.log('  2-MODE LOW-SUSPICION GAUNTLET SUMMARY');
    console.log('==============================================================================================================================');
    console.log(
      'Mode        | Opp Elo | W-D-L | Score%  | AvgCPL | MaxCPL | Mist>100%   | CritTop%    | Top1% | Top3% | Maia% | Blund | AvgMs | Status'
    );
    console.log(
      '------------|---------|-------|---------|--------|--------|-------------|-------------|-------|-------|-------|-------|-------|-------'
    );
    for (const s of tierSummaries) {
      const mistStr = `${s.mistakeRatePct.toFixed(1)}% (${s.minorMistakes})`.padStart(11);
      const critStr =
        s.critTopPct !== null
          ? `${s.critTopPct.toFixed(0)}% (${s.critCount})`.padStart(11)
          : 'N/A'.padStart(11);
      console.log(
        `${s.bracket.padEnd(11)} | ${String(s.opponentElo).padStart(7)} | ${s.wins}-${s.draws}-${s.losses} | ${s.scorePct.toFixed(1).padStart(6)}% | ${s.avgCpl.toFixed(1).padStart(6)} | ${String(s.maxCpl).padStart(6)} | ${mistStr} | ${critStr} | ${s.sf1Pct.toFixed(1).padStart(4)}% | ${s.sf3Pct.toFixed(1).padStart(4)}% | ${s.avgMaiaPct.toFixed(1).padStart(4)}% | ${String(s.blunders).padStart(5)} | ${Math.round(s.avgMs).toString().padStart(5)} | ${s.passed ? 'PASS' : 'FAIL'}`
      );
    }
    console.log('==============================================================================================================================');
    console.log(`Move-13 Regression     : ${move13Pass ? 'PASS' : 'FAIL'}`);
    console.log(`Low-Time Avg Latency   : ${avgLowMs} ms`);
    console.log(`Overall Top-1 Match%   : ${overallSf1Pct.toFixed(1)}% (${totalSf1All}/${totalEngineMovesAll}) [target <= 44%, ideal 28–42%] -> ${top1Ok ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Overall Top-3 Match%   : ${overallSf3Pct.toFixed(1)}% (${totalSf3All}/${totalEngineMovesAll}) [target <= 68%, ideal 52–68%] -> ${top3Ok ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Overall Avg CPL        : ${overallAvgCpl.toFixed(1)} [target 35–75] -> ${avgCplOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`15-Move Slice Check    : Top1=${slice15Top1Pct.toFixed(1)}% Top3=${slice15Top3Pct.toFixed(1)}% AvgCPL=${slice15AvgCpl.toFixed(1)} (${totalSlice15Plies}p) -> ${slice15Ok ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Overall Crit Top-Move% : ${overallCritTopPct !== null ? overallCritTopPct.toFixed(1) + '%' : 'N/A'} (${totalCritHitsAll}/${totalCritPosAll}) [target <= 68%] -> ${critBandOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Overall Mistake >100cp : ${overallMistakePct.toFixed(1)}% (${totalMistakesAll}/${totalEngineMovesAll}) [target > 0%] -> ${mistakeOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Total Blunders (>250)  : ${totalBlundersAll}`);
    console.log(`Max Non-Forced 0cp Strk: ${maxZeroCplStreakAll} [target <= 4] -> ${zeroStreakOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Quiet <12% Maia SF #1s : ${unusualQuietTop1All} [target = 0] -> ${noUnusualTop1Ok ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Per-Game Top-3 (>=15p) : max=${maxPerGameTop3Over15.toFixed(1)}% (${gamesOver72Top3}/${gamesOver15Scored} >= 72%) [target < 72%] -> ${perGameTop3Ok ? 'PASS' : 'NEEDS TUNE'}`);

    const avgTop3Streak =
      allTop3Streaks.length > 0
        ? allTop3Streaks.reduce((a, b) => a + b, 0) / allTop3Streaks.length
        : 0;
    const quietCritPct =
      quietCritTotalAll > 0 ? (quietCritHitsAll / quietCritTotalAll) * 100 : null;
    const timingTimes = allTimingSamples.map((s) => s.timeMs);
    const timingRawGap = allTimingSamples.map((s) => Math.min(200, s.critGapCp));
    const timingPressure = allTimingSamples.map(
      (s) => (Math.min(200, s.critGapCp) / 200) * 0.72 + s.tension * 0.28
    );
    const rTimeGap = pearsonCorrelation(timingTimes, timingRawGap);
    const rTimePressure = pearsonCorrelation(timingTimes, timingPressure);
    const tempoCv = coefficientOfVariation(timingTimes);
    const routineTimes = allTimingSamples
      .filter((s) => s.critGapCp < 25 || s.isRecapture)
      .map((s) => s.timeMs);
    const highCritTimes = allTimingSamples
      .filter((s) => s.critGapCp >= 60 && !s.isRecapture && s.reason !== 'forced' && s.reason !== 'mate')
      .map((s) => s.timeMs);
    const avgRoutineSec =
      routineTimes.length > 0
        ? routineTimes.reduce((a, b) => a + b, 0) / routineTimes.length / 1000
        : 0;
    const avgHighCritSec =
      highCritTimes.length > 0
        ? highCritTimes.reduce((a, b) => a + b, 0) / highCritTimes.length / 1000
        : 0;

    console.log(`Top-3 Streak (Avg/Max) : avg=${avgTop3Streak.toFixed(2)} | max=${maxTop3StreakAll} (across ${allTop3Streaks.length} streaks)`);
    console.log(`Quiet Crit Top-1%      : ${quietCritPct !== null ? quietCritPct.toFixed(1) + '%' : 'N/A'} (${quietCritHitsAll}/${quietCritTotalAll})`);
    console.log(`Pace Ring Obvious Avg  : ${avgRoutineSec.toFixed(2)}s (n=${routineTimes.length}, target 1.2–3.0s obvious / 4–9s std)`);
    console.log(`Pace Ring Complex Avg  : ${avgHighCritSec.toFixed(2)}s (n=${highCritTimes.length}, target 13–24s at full clock)`);
    console.log(`Time<->Difficulty Corr : r(pressure)=${rTimePressure.toFixed(3)} | r(critGap)=${rTimeGap.toFixed(3)} | Pace CV=${tempoCv.toFixed(3)} [target 0.85–1.15]`);
    if (normalOnly) {
      console.log(`NORMAL GAUNTLET        : ${allPassed ? 'PASS' : 'NEEDS TUNE'}`);
      if (!allPassed) process.exitCode = 1;
      return;
    }
    }

    if (!closeLossOnly) {
    // 4. Dedicated Safe Blunder Switch Verification Batch (Safe Blunders: ON, Budget 1–2)
    console.log('\n[4/6] Running Safe Blunder Switch Batch (Safe Blunders: ON, Budget 1–2)...\n');
    const sbSummaries: Array<{
      bracket: EloBracketId;
      opponentElo: number;
      budget: number;
      wins: number;
      draws: number;
      losses: number;
      scorePct: number;
      minScorePct: number;
      avgSafeBlunders: number;
      totalSafeBlunders: number;
      catastrophicBlunders: number;
      passed: boolean;
    }> = [];

    for (const tier of SAFE_BLUNDER_MATRIX) {
      let wins = 0;
      let draws = 0;
      let losses = 0;
      let totalSB = 0;
      let catBlunders = 0;

      for (let g = 0; g < tier.games; g++) {
        const color: Color = g % 2 === 0 ? 'w' : 'b';
        const res = await playSingleGame(ryan, opponent, tier, color, g);
        if (res.result === 'win') wins += 1;
        else if (res.result === 'draw') draws += 1;
        else losses += 1;
        totalSB += res.safeBlundersInjected;
        catBlunders += res.catastrophicBlunders;

        console.log(
          `  [SB ${tier.bracket.padEnd(10)} B=${tier.safeBlunderBudget} vs ${tier.opponentElo}] Game ${g + 1}/${tier.games} (${color === 'w' ? 'White' : 'Black'}): ${res.result.toUpperCase().padEnd(4)} in ${String(res.plies).padStart(3)} plies (${res.termination}) | SafeBlund=${res.safeBlundersInjected}/${tier.safeBlunderBudget} MaxCPL=${res.maxCpl} CatBlund=${res.catastrophicBlunders}`
        );
        for (const note of res.blunderNotes) {
          console.log(`     ! CATASTROPHIC: ${note}`);
        }
      }

      const scorePct = ((wins + 0.5 * draws) / tier.games) * 100;
      const avgSafeBlunders = totalSB / tier.games;
      const tierPassed = catBlunders === 0 && totalSB >= 1;

      sbSummaries.push({
        bracket: tier.bracket,
        opponentElo: tier.opponentElo,
        budget: tier.safeBlunderBudget ?? 1,
        wins,
        draws,
        losses,
        scorePct,
        minScorePct: tier.minScorePct,
        avgSafeBlunders,
        totalSafeBlunders: totalSB,
        catastrophicBlunders: catBlunders,
        passed: tierPassed,
      });
    }

    const totalGamesSB = SAFE_BLUNDER_MATRIX.reduce((a, t) => a + t.games, 0);
    const totalInjectedSB = sbSummaries.reduce((a, s) => a + s.totalSafeBlunders, 0);
    const totalCatSB = sbSummaries.reduce((a, s) => a + s.catastrophicBlunders, 0);
    const overallAvgSB = totalInjectedSB / totalGamesSB;
    const sub1000ScorePct = sbSummaries[0]?.scorePct ?? 0;
    const midHighWins = (sbSummaries[1]?.wins ?? 0) + (sbSummaries[2]?.wins ?? 0);
    const midHighDraws = (sbSummaries[1]?.draws ?? 0) + (sbSummaries[2]?.draws ?? 0);
    const midHighGames =
      (SAFE_BLUNDER_MATRIX[1]?.games ?? 0) + (SAFE_BLUNDER_MATRIX[2]?.games ?? 0);
    const midHighScorePct =
      midHighGames > 0 ? ((midHighWins + 0.5 * midHighDraws) / midHighGames) * 100 : 0;

    if (
      totalCatSB > 0 ||
      sub1000ScorePct < 80 ||
      midHighScorePct < 65 ||
      overallAvgSB < 0.9 ||
      overallAvgSB > 2.0
    ) {
      allPassed = false;
    }

    console.log('\n=========================================================================================================');
    console.log('  SAFE BLUNDER SWITCH VERIFICATION SUMMARY');
    console.log('=========================================================================================================');
    console.log('Mode        | Opp Elo | Budget | W-D-L | Score%  | Target  | Avg SafeBlund | Catastrophic | Status');
    console.log('------------|---------|--------|-------|---------|---------|---------------|--------------|-------');
    for (const s of sbSummaries) {
      console.log(
        `${s.bracket.padEnd(11)} | ${String(s.opponentElo).padStart(7)} | ${String(s.budget).padStart(6)} | ${s.wins}-${s.draws}-${s.losses} | ${s.scorePct.toFixed(1).padStart(6)}% | >=${String(s.minScorePct).padStart(3)}%  | ${s.avgSafeBlunders.toFixed(2).padStart(13)} | ${String(s.catastrophicBlunders).padStart(12)} | ${s.passed ? 'PASS' : 'FAIL'}`
      );
    }
    console.log('=========================================================================================================');
    console.log(`Overall Avg Safe Blunders/Game : ${overallAvgSB.toFixed(2)} (${totalInjectedSB}/${totalGamesSB} games)`);
    }

    // 5. Close Loss Verification Batch (4 games <1000 vs 900, 4 games 1000+ vs 1350)
    console.log('\n[5/6] Running Close Loss Verification Batch (8 games: <1000 vs 900, 1000+ vs 1350)...\n');
    let clGames = 0;
    let clWins = 0;
    let clDraws = 0;
    let clLosses = 0;
    let clPlies = 0;
    let clQueenHangs = 0;
    let clTotalCpl = 0;
    let clEngineMoves = 0;
    let clTotalMaia = 0;
    let clTop1 = 0;
    let clTop3 = 0;

    for (const tier of CLOSE_LOSS_MATRIX) {
      for (let g = 0; g < tier.games; g++) {
        const color: Color = g % 2 === 0 ? 'w' : 'b';
        const res = await playSingleGame(ryan, opponent, tier, color, g);
        clGames += 1;
        if (res.result === 'win') clWins += 1;
        else if (res.result === 'draw') clDraws += 1;
        else clLosses += 1;
        clPlies += res.plies;
        clQueenHangs += res.queenHangs;
        clTotalCpl += res.totalCpl;
        clEngineMoves += res.engineMoves;
        clTotalMaia += res.totalMaiaProb;
        clTop1 += res.sfTop1Matches;
        clTop3 += res.sfTop3Matches;

        const gMoves = (res.plies / 2).toFixed(1);
        const gAcpl = res.engineMoves > 0 ? (res.totalCpl / res.engineMoves).toFixed(1) : '0.0';
        const gMaia = res.engineMoves > 0 ? ((res.totalMaiaProb / res.engineMoves) * 100).toFixed(1) : '0.0';
        const gTop1 = res.engineMoves > 0 ? ((res.sfTop1Matches / res.engineMoves) * 100).toFixed(0) : '0';
        const gTop3 = res.engineMoves > 0 ? ((res.sfTop3Matches / res.engineMoves) * 100).toFixed(0) : '0';
        console.log(
          `  [CL ${tier.bracket.padEnd(10)} vs ${tier.opponentElo}] Game ${g + 1}/${tier.games} (${color === 'w' ? 'White' : 'Black'}): ${res.result.toUpperCase().padEnd(4)} in ${gMoves.padStart(4)} moves (${res.termination}) | ACPL=${gAcpl} Maia=${gMaia}% Top1=${gTop1}% Top3=${gTop3}% QHangs=${res.queenHangs}`
        );
        for (const note of res.blunderNotes) {
          if (note.includes('Q hang')) console.log(`     ! ${note}`);
        }
      }
    }

    const clAvgMoves = clGames > 0 ? clPlies / clGames / 2 : 0;
    const clAcpl = clEngineMoves > 0 ? clTotalCpl / clEngineMoves : 0;
    const clMaiaPct = clEngineMoves > 0 ? (clTotalMaia / clEngineMoves) * 100 : 0;
    const clTop1Pct = clEngineMoves > 0 ? (clTop1 / clEngineMoves) * 100 : 100;
    const clTop3Pct = clEngineMoves > 0 ? (clTop3 / clEngineMoves) * 100 : 100;
    const clLossOrDrawPct = clGames > 0 ? ((clLosses + clDraws) / clGames) * 100 : 0;

    const clLengthOk = clAvgMoves >= 25 && clAvgMoves <= 48;
    const clNoQHangOk = clQueenHangs === 0;
    const clAcplOk = clAcpl >= 50 && clAcpl <= 95;
    const clMaiaOk = clMaiaPct >= 18;
    const clTop1Ok = clTop1Pct <= 36;
    const clTop3Ok = clTop3Pct <= 62;
    const clRateOk = clLossOrDrawPct >= 75;
    const clPassed =
      clLengthOk && clNoQHangOk && clAcplOk && clMaiaOk && clTop1Ok && clTop3Ok && clRateOk;
    if (!clPassed) allPassed = false;

    console.log('\n=========================================================================================================');
    console.log('  CLOSE LOSS MODE VERIFICATION SUMMARY');
    console.log('=========================================================================================================');
    console.log(`Record (W-D-L)          : ${clWins}-${clDraws}-${clLosses} | Loss/Close-Draw=${clLossOrDrawPct.toFixed(1)}% [target >= 75%] -> ${clRateOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Avg Game Length         : ${clAvgMoves.toFixed(1)} moves [target 25–48] -> ${clLengthOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Clean 1-Move Q Hangs    : ${clQueenHangs} [target = 0] -> ${clNoQHangOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Avg CPL (ACPL)          : ${clAcpl.toFixed(1)} [target 50–95] -> ${clAcplOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Avg Maia Commonality    : ${clMaiaPct.toFixed(1)}% [target >= 18%] -> ${clMaiaOk ? 'PASS' : 'NEEDS TUNE'}`);
    console.log(`Engine Top-1 / Top-3    : ${clTop1Pct.toFixed(1)}% / ${clTop3Pct.toFixed(1)}% [target <= 36% / <= 62%] -> ${clTop1Ok && clTop3Ok ? 'PASS' : 'NEEDS TUNE'}`);
    console.log('=========================================================================================================');
    }
    if (!safeBlunderOnly && !closeLossOnly) {
      console.log('\n[6/6] Full Loss Verification Batch');
      const games: GameStats[] = [];
      for (const tier of CLOSE_LOSS_MATRIX) {
        for (let g = 0; g < 4; g++) {
          const color = g % 2 === 0 ? 'w' : 'b';
          const result = await playSingleGame(ryan, opponent, { ...tier, outcome: 'full-loss' }, color, g);
          games.push(result);
          console.log(`  ${tier.bracket} vs ${tier.opponentElo} (${color}) ${result.result} ${result.termination} | ${result.plies / 2} moves | Top-1 ${result.sfTop1Matches}/${result.engineMoves} | Maia ${(100 * result.totalMaiaProb / result.engineMoves).toFixed(1)}%`);
        }
      }
      const wins = games.filter(g => g.result === 'win').length;
      const natural = games.filter(g => g.result === 'loss' && g.termination === 'checkmate').length;
      const moves = games.reduce((s, g) => s + g.plies, 0) / (2 * games.length);
      const count = games.reduce((s, g) => s + g.engineMoves, 0);
      const top1 = 100 * games.reduce((s, g) => s + g.sfTop1Matches, 0) / count;
      const maia = 100 * games.reduce((s, g) => s + g.totalMaiaProb, 0) / count;
      const passed = games.length === 8 && wins === 0 && natural >= 7 && moves >= 18 &&
        moves <= 45 && top1 <= 30 && maia >= 18;
      if (!passed) allPassed = false;
      console.log(`Full Loss: ${wins} wins | Natural losses ${natural}/8 (${natural * 12.5}%) | Avg moves ${moves.toFixed(1)} | Top-1 ${top1.toFixed(1)}% | Maia ${maia.toFixed(1)}% | ${passed ? 'PASS' : 'FAIL'}`);
    }
    console.log(`OVERALL GAUNTLET        : ${allPassed ? 'PASS' : 'NEEDS TUNE'}`);

    if (!allPassed) {
      process.exitCode = 1;
    }
  } finally {
    ryanSf.dispose();
    opponent.dispose();
  }
}

main().catch((err) => {
  console.error('Gauntlet crashed:', err);
  process.exitCode = 1;
});
