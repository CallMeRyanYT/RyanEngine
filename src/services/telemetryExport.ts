import type { Color, EngineConfig, TelemetryEntry } from '../engine';

export interface TelemetrySummaryStats {
  totalMoves: number;
  engineMoves: number;
  nonBookEngineMoves: number;
  avgCpl: number | null;
  avgMaiaProb: number | null;
  avgThinkMs: number | null;
  /** Percentage of non-book engine moves with CPL >= 100 */
  mistakeRatePct: number | null;
  mistakeCount: number;
  /** Percentage of critical positions (50-165cp gap) where SF #1 was played */
  criticalTopMovePct: number | null;
  criticalPositions: number;
  /** Percentage of non-book engine moves matching Stockfish #1 */
  engineTop1MatchPct: number | null;
  /** Percentage of non-book engine moves inside Stockfish Top 3 */
  engineTop3MatchPct: number | null;
  bookMoves: number;
  punisherSaves: number;
}

export function computeTelemetryStats(entries: ReadonlyArray<TelemetryEntry>): TelemetrySummaryStats {
  const cpls: number[] = [];
  const maiaProbs: number[] = [];
  const thinkTimes: number[] = [];
  let engineMoves = 0;
  let nonBookEngineMoves = 0;
  let mistakeCount = 0;
  let criticalPositions = 0;
  let criticalTopHits = 0;
  let sfTop1Matches = 0;
  let sfTop3Matches = 0;
  let bookMoves = 0;
  let punisherSaves = 0;

  for (const e of entries) {
    const isBook = e.reason === 'book';
    const isEngineScored = typeof e.cpl === 'number' && Number.isFinite(e.cpl);

    if (e.source === 'engine' || e.maiaProb !== null || isEngineScored) {
      engineMoves += 1;
    }
    if (isBook) {
      bookMoves += 1;
    } else if (isEngineScored) {
      nonBookEngineMoves += 1;
      cpls.push(e.cpl!);
      if (e.cpl! >= 100) {
        mistakeCount += 1;
      }
      const matchedTop1 = typeof e.matchedSfTop1 === 'boolean' ? e.matchedSfTop1 : e.cpl === 0;
      if (matchedTop1) {
        sfTop1Matches += 1;
      }
      const matchedTop3 =
        typeof e.matchedSfTop3 === 'boolean' ? e.matchedSfTop3 : matchedTop1;
      if (matchedTop3) {
        sfTop3Matches += 1;
      }
      if (e.isCriticalPosition) {
        criticalPositions += 1;
        if (matchedTop1) {
          criticalTopHits += 1;
        }
      }
    }

    if (typeof e.maiaProb === 'number' && Number.isFinite(e.maiaProb)) {
      maiaProbs.push(e.maiaProb);
    }
    if (typeof e.simulatedThinkMs === 'number' && Number.isFinite(e.simulatedThinkMs)) {
      thinkTimes.push(e.simulatedThinkMs);
    }
    if (e.reason === 'punisher-mate' || e.reason === 'punisher-blunder') {
      punisherSaves += 1;
    }
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;

  return {
    totalMoves: entries.length,
    engineMoves,
    nonBookEngineMoves,
    avgCpl: avg(cpls),
    avgMaiaProb: avg(maiaProbs),
    avgThinkMs: avg(thinkTimes),
    mistakeRatePct:
      nonBookEngineMoves > 0 ? (mistakeCount / nonBookEngineMoves) * 100 : null,
    mistakeCount,
    criticalTopMovePct:
      criticalPositions > 0 ? (criticalTopHits / criticalPositions) * 100 : null,
    criticalPositions,
    engineTop1MatchPct:
      nonBookEngineMoves > 0 ? (sfTop1Matches / nonBookEngineMoves) * 100 : null,
    engineTop3MatchPct:
      nonBookEngineMoves > 0 ? (sfTop3Matches / nonBookEngineMoves) * 100 : null,
    bookMoves,
    punisherSaves,
  };
}

export function buildPgnWithComments(
  entries: ReadonlyArray<TelemetryEntry>,
  myColor: Color,
  config: EngineConfig
): string {
  const now = new Date();
  const dateStr = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
  const whiteName = myColor === 'w' ? `RyanEngine (${config.bracket})` : 'Opponent';
  const blackName = myColor === 'b' ? `RyanEngine (${config.bracket})` : 'Opponent';

  const headers = [
    `[Event "RyanEngine 5+0 Blitz Session"]`,
    `[Site "Local Offline"]`,
    `[Date "${dateStr}"]`,
    `[White "${whiteName}"]`,
    `[Black "${blackName}"]`,
    `[TimeControl "300+0"]`,
    `[Result "*"]`,
  ];

  const tokens: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.side === 'w') {
      tokens.push(`${e.moveNumber}.`);
    } else if (i === 0) {
      tokens.push(`${e.moveNumber}...`);
    }
    tokens.push(e.san);

    const metaParts: string[] = [];
    if (e.evalWhiteMate !== null) {
      metaParts.push(`eval #${e.evalWhiteMate}`);
    } else if (e.evalWhiteCp !== null) {
      const sign = e.evalWhiteCp >= 0 ? '+' : '';
      metaParts.push(`eval ${sign}${(e.evalWhiteCp / 100).toFixed(2)}`);
    }
    if (e.maiaProb !== null) {
      metaParts.push(`human ${Math.round(e.maiaProb * 100)}%`);
    }
    if (e.cpl !== null) {
      metaParts.push(`cpl ${e.cpl}`);
    }
    if (e.simulatedThinkMs !== null) {
      metaParts.push(`pace ${(e.simulatedThinkMs / 1000).toFixed(1)}s`);
    }
    if (metaParts.length > 0) {
      tokens.push(`{${metaParts.join(' | ')}}`);
    }
  }
  tokens.push('*');

  return `${headers.join('\n')}\n\n${tokens.join(' ')}\n`;
}

export function buildExportBundle(
  entries: ReadonlyArray<TelemetryEntry>,
  myColor: Color,
  config: EngineConfig
): { pgn: string; json: string } {
  const stats = computeTelemetryStats(entries);
  const pgn = buildPgnWithComments(entries, myColor, config);
  const payload = {
    app: 'RyanEngine',
    exportedAt: new Date().toISOString(),
    myColor,
    config,
    summary: stats,
    pgn,
    moves: entries,
  };
  return {
    pgn,
    json: JSON.stringify(payload, null, 2),
  };
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
