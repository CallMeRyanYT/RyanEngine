import type { Color, EngineConfig, TelemetryEntry } from '../engine';

export interface TelemetrySummaryStats {
  totalMoves: number;
  engineMoves: number;
  avgCpl: number | null;
  avgMaiaProb: number | null;
  avgThinkMs: number | null;
  bookMoves: number;
  punisherSaves: number;
}

export function computeTelemetryStats(entries: ReadonlyArray<TelemetryEntry>): TelemetrySummaryStats {
  const cpls: number[] = [];
  const maiaProbs: number[] = [];
  const thinkTimes: number[] = [];
  let engineMoves = 0;
  let bookMoves = 0;
  let punisherSaves = 0;

  for (const e of entries) {
    if (e.source === 'engine' || e.maiaProb !== null) {
      engineMoves += 1;
    }
    if (typeof e.cpl === 'number' && Number.isFinite(e.cpl)) {
      cpls.push(e.cpl);
    }
    if (typeof e.maiaProb === 'number' && Number.isFinite(e.maiaProb)) {
      maiaProbs.push(e.maiaProb);
    }
    if (typeof e.simulatedThinkMs === 'number' && Number.isFinite(e.simulatedThinkMs)) {
      thinkTimes.push(e.simulatedThinkMs);
    }
    if (e.reason === 'book') bookMoves += 1;
    if (e.reason === 'punisher-mate' || e.reason === 'punisher-blunder') {
      punisherSaves += 1;
    }
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;

  return {
    totalMoves: entries.length,
    engineMoves,
    avgCpl: avg(cpls),
    avgMaiaProb: avg(maiaProbs),
    avgThinkMs: avg(thinkTimes),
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
