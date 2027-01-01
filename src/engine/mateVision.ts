import type { Move } from 'chess.js';
import { mateHorizon } from './outcomes';
import type { EngineConfig, UciCandidateLine } from './types';

export function perceivedDanger(mateIn: number) {
  return Math.min(-280, -450 + Math.max(0, mateIn - 3) * 35);
}

// Keep Stockfish's real scores for telemetry and the eval bar. Only the choice
// between a natural move and a computer defense uses perceived danger.
export function chooseMateDefense(
  config: EngineConfig, ply: number, lines: UciCandidateLine[],
  moves: Map<string, Move>, probs: Map<string, number>, rng: () => number,
  safe: (m: Move) => boolean,
) {
  const close = config.matchOutcome === 'close-loss';
  const horizon = mateHorizon(config, ply);
  const prefix = Number.isFinite(horizon) ? `Vision: ${horizon}m` : 'Vision: Off';
  const threats = lines.filter(l => (l.mate ?? 0) < 0);
  const defenses = lines.filter(l => (l.mate ?? 0) >= 0);
  if (!threats.length || !defenses.length) return { status: prefix };
  const p = (line: UciCandidateLine) => probs.get(line.uci) ?? 0;
  const best = defenses[0];
  if ((best.mate ?? 0) > 0 && !close) return { status: prefix };
  const danger = (l: UciCandidateLine) => Math.abs(l.mate!);
  const nearest = Math.min(...threats.map(danger));
  if (!Number.isFinite(horizon) || !probs.size) {
    return { line: best, status: `${prefix} | Engine block M-${nearest}` };
  }
  const clean = defenses.filter(l => safe(moves.get(l.uci)!));
  const usable = clean.length ? clean : defenses;
  const priority = [...usable].sort((a, b) => p(b) - p(a));
  const findable3 = priority.some(l => p(l) >= 0.10);
  const quiet = moves.get(best.uci)!;
  const obscure2 = defenses.length === 1 && p(best) < 0.04 && !quiet.captured &&
    quiet.piece !== 'k' && !/[+#]/.test(quiet.san);
  const missedTwo = obscure2 && threats.some(l => l.mate === -2 && p(l) >= 0.04 && safe(moves.get(l.uci)!))
    && rng() < (close ? 0.60 : 0.35);
  const overlooked = threats.filter(l => {
    const n = danger(l);
    return (n > horizon || (n === 3 && !findable3) || (n === 2 && missedTwo))
      && p(l) > 0 && safe(moves.get(l.uci)!);
  });
  const acceptable = (l: UciCandidateLine) =>
    l.moverCp >= usable[0].moverCp - 200 ||
    (usable[0].moverCp >= 300 && l.moverCp >= 140) ||
    (p(usable[0]) < 0.12 && l.moverCp >= usable[0].moverCp - 245 && l.moverCp >= -120);
  const natural = priority.find(acceptable) ?? usable[0];
  if (overlooked.length) {
    const score = (line: UciCandidateLine) => p(line) * Math.exp(perceivedDanger(danger(line)) / 240);
    const missed = overlooked.sort((a,b) => score(b) - score(a))[0];
    if (missedTwo || (p(missed) >= 0.08 && score(missed) > p(natural))) {
      return { line: missed, status: `${prefix} | Ignored ${danger(missed) > horizon ? 'deep ' : ''}M-${danger(missed)}` };
    }
  }
  // Deep threats that did not change the choice should not displace ordinary
  // positional selection or the calibrated Close Loss drift.
  if (nearest > horizon || (nearest === 3 && !findable3)) {
    return { status: `${prefix} | Ignored deep M-${nearest}` };
  }
  const min = nearest === 2 ? 0.08 : nearest === 3 ? 0.10 : 0;
  const line = priority.find(l => p(l) >= min && acceptable(l)) ?? natural;
  return { line, status: `${prefix} | Human block M-${nearest} (Maia ${Math.round(p(line) * 100)}%)` };
}
