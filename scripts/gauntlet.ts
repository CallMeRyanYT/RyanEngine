import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import * as ort from 'onnxruntime-web';
import {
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
    // Stockfish 19 Lite native UCI_Elo range is [1320..3190].
    // For 950 Elo, combine UCI_LimitStrength=true, UCI_Elo=1320, Skill Level=0, and depth 1.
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
  engineMoves: number; // non-book moves
  bookMoves: number;
  totalCpl: number;
  maxCpl: number;
  catastrophicBlunders: number; // CPL > 250 when a safe move existed
  totalMaiaProb: number;
  sfTop1Matches: number;
  nonForcedMoves: number; // moves where 2+ safe moves existed
  nonSf1WhenChoices: number;
  totalComputeMs: number;
  blunderNotes: string[];
}

interface TierSpec {
  bracket: EloBracketId;
  opponentElo: number;
  games: number;
  minScorePct: number;
}

const MATCH_MATRIX: TierSpec[] = [
  { bracket: 'under-1000', opponentElo: 950, games: 4, minScorePct: 85 },
  { bracket: '1000-1400', opponentElo: 1350, games: 4, minScorePct: 85 },
  { bracket: '1400-1700', opponentElo: 1700, games: 4, minScorePct: 60 },
  { bracket: '1700-2000+', opponentElo: 2000, games: 4, minScorePct: 60 },
];

async function playSingleGame(
  ryan: RyanEngineController,
  opponent: StockfishOpponent,
  tier: TierSpec,
  ryanColor: Color,
  gameIndex: number
): Promise<GameStats> {
  const chess = new Chess();
  const config = createDefaultEngineConfig(tier.bracket);
  // Alternate solid & aggressive personas across games for broad repertoire testing
  config.persona = gameIndex % 2 === 0 ? 'solid' : 'aggressive';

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
    catastrophicBlunders: 0,
    totalMaiaProb: 0,
    sfTop1Matches: 0,
    nonForcedMoves: 0,
    nonSf1WhenChoices: 0,
    totalComputeMs: 0,
    blunderNotes: [],
  };

  let lastMoveTo: string | null = null;
  let lastEvalMoverCp = 0;
  const MAX_PLIES = 160;

  while (!chess.isGameOver() && stats.plies < MAX_PLIES) {
    const turn = chess.turn();
    const fen = chess.fen();

    if (turn === ryanColor) {
      const sug = await ryan.suggestMove(fen, config, {
        lastMoveToSquare: lastMoveTo,
      });
      if (!sug) break;

      const mv = chess.move({
        from: sug.from,
        to: sug.to,
        promotion: sug.promotion,
      });
      if (!mv) {
        throw new Error(`RyanEngine suggested illegal move ${sug.uci} on ${fen}`);
      }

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

        if (sug.cpl === 0) {
          stats.sfTop1Matches += 1;
        }
        if (sug.topCandidates.length >= 2) {
          stats.nonForcedMoves += 1;
          if (sug.cpl > 0) {
            stats.nonSf1WhenChoices += 1;
          }
        }
        if (sug.cpl > 250) {
          stats.catastrophicBlunders += 1;
          stats.blunderNotes.push(
            `Ply ${stats.plies + 1} (${ryanColor}): ${sug.san} CPL=${sug.cpl} on ${fen}`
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

    stats.plies += 1;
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
    // Adjudicate cleanly at 160 plies using RyanEngine's Stockfish eval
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
  console.log('========================================================================');
  console.log('  RyanEngine Headless Chess Engine Gauntlet (REAL Maia-2 + Stockfish 19)');
  console.log('========================================================================\n');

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

  let allPassed = true;

  try {
    // 1. Dedicated Move-13 Regression Check
    console.log('\n[1/3] Move-13 Regression Check (13... Qxd5?? FEN):');
    let move13Pass = true;
    for (const bracket of BRACKET_ORDER) {
      const cfg = createDefaultEngineConfig(bracket);
      const sug = await ryan.suggestMove(MOVE_13_FEN, cfg);
      const ok =
        Boolean(sug) &&
        sug!.uci !== 'd8d5' &&
        sug!.uci !== 'c5d4' &&
        sug!.uci !== 'f5g6' &&
        sug!.evalMoverCp > 300 &&
        sug!.cpl <= cfg.maxCpDrop;
      if (!ok) move13Pass = false;
      console.log(
        `  ${bracket.padEnd(11)} -> ${sug?.san.padEnd(5)} | moverCp=${sug?.evalMoverCp} | whiteCp=${sug?.evalWhiteCp} | CPL=${sug?.cpl} | Maia=${Math.round((sug?.maiaProb ?? 0) * 100)}% | ${ok ? 'PASS' : 'FAIL'}`
      );
    }
    if (!move13Pass) allPassed = false;

    // 2. Low-Time Scramble Latency Benchmark
    console.log('\n[2/3] Low-Time Scramble Latency Benchmark (6 middlegame FENs):');
    const lowCfg = { ...createDefaultEngineConfig('1400-1700'), lowTimeMode: true };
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
    const avgLowMs = Math.round(lowTimes.reduce((a, b) => a + b, 0) / lowTimes.length);
    console.log(`  Average Low-Time Latency: ${avgLowMs} ms (target: fast blitz scramble)`);

    // 3. 16-Game Self-Play Gauntlet vs Strength-Limited Stockfish 19
    console.log('\n[3/3] Running 16-Game Gauntlet (Human-Weighted vs Stockfish UCI_LimitStrength)...\n');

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
      blunders: number;
      avgMaiaPct: number;
      sf1Pct: number;
      nonSf1ChoicePct: number;
      avgMs: number;
      passed: boolean;
    }> = [];

    for (const tier of MATCH_MATRIX) {
      let wins = 0;
      let draws = 0;
      let losses = 0;
      let totalCpl = 0;
      let maxCpl = 0;
      let blunders = 0;
      let totalMaia = 0;
      let engineMoves = 0;
      let sfTop1 = 0;
      let nonForced = 0;
      let nonSf1Choices = 0;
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
        blunders += res.catastrophicBlunders;
        totalMaia += res.totalMaiaProb;
        engineMoves += res.engineMoves;
        sfTop1 += res.sfTop1Matches;
        nonForced += res.nonForcedMoves;
        nonSf1Choices += res.nonSf1WhenChoices;
        totalMs += res.totalComputeMs;
        totalRyanMoves += res.ryanMoves;

        const gAvgCpl = res.engineMoves > 0 ? (res.totalCpl / res.engineMoves).toFixed(1) : '0.0';
        console.log(
          `  [${tier.bracket.padEnd(10)} vs ${tier.opponentElo}] Game ${g + 1}/${tier.games} (${color === 'w' ? 'White' : 'Black'}): ${res.result.toUpperCase().padEnd(4)} in ${String(res.plies).padStart(3)} plies (${res.termination}) | AvgCPL=${gAvgCpl} MaxCPL=${res.maxCpl} Blunders=${res.catastrophicBlunders}`
        );
        for (const note of res.blunderNotes) {
          console.log(`     ! BLUNDER: ${note}`);
        }
      }

      const scorePct = ((wins + 0.5 * draws) / tier.games) * 100;
      const avgCpl = engineMoves > 0 ? totalCpl / engineMoves : 0;
      const avgMaiaPct = engineMoves > 0 ? (totalMaia / engineMoves) * 100 : 0;
      const sf1Pct = engineMoves > 0 ? (sfTop1 / engineMoves) * 100 : 100;
      const nonSf1ChoicePct = nonForced > 0 ? (nonSf1Choices / nonForced) * 100 : 0;
      const avgMs = totalRyanMoves > 0 ? totalMs / totalRyanMoves : 0;

      const passed = blunders === 0 && scorePct >= tier.minScorePct;
      if (!passed) allPassed = false;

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
        blunders,
        avgMaiaPct,
        sf1Pct,
        nonSf1ChoicePct,
        avgMs,
        passed,
      });
    }

    // Print Full Report Table
    console.log('\n=========================================================================================================');
    console.log('  GAUNTLET SUMMARY REPORT');
    console.log('=========================================================================================================');
    console.log(
      'Preset      | Opp Elo | W-D-L | Score%  | Target | AvgCPL | MaxCPL | Blund | Maia% | SF#1% | AltChoice% | AvgMs | Status'
    );
    console.log(
      '------------|---------|-------|---------|--------|--------|--------|-------|-------|-------|------------|-------|-------'
    );
    for (const s of tierSummaries) {
      console.log(
        `${s.bracket.padEnd(11)} | ${String(s.opponentElo).padStart(7)} | ${s.wins}-${s.draws}-${s.losses} | ${s.scorePct.toFixed(1).padStart(6)}% | >=${String(s.minScorePct).padStart(3)}% | ${s.avgCpl.toFixed(1).padStart(6)} | ${String(s.maxCpl).padStart(6)} | ${String(s.blunders).padStart(5)} | ${s.avgMaiaPct.toFixed(1).padStart(4)}% | ${s.sf1Pct.toFixed(1).padStart(4)}% | ${s.nonSf1ChoicePct.toFixed(1).padStart(9)}% | ${Math.round(s.avgMs).toString().padStart(5)} | ${s.passed ? 'PASS' : 'FAIL'}`
      );
    }
    console.log('=========================================================================================================');
    console.log(`Move-13 Regression : ${move13Pass ? 'PASS' : 'FAIL'}`);
    console.log(`Low-Time Avg       : ${avgLowMs} ms`);
    console.log(`OVERALL GAUNTLET   : ${allPassed ? 'PASS' : 'FAIL'}`);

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
