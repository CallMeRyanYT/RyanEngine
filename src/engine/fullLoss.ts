import { Chess, type Move } from 'chess.js';
import { fullLossPhase } from './outcomes';
import type { UciCandidateLine } from './types';

const value = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

export function tradeWeight(move: Move, downMaterial: boolean, recaptured: boolean): number {
  let weight = move.san.includes('+') ? 0.10 : 1;
  if (move.captured) {
    const equal = move.piece === move.captured && (move.piece === 'q' || move.piece === 'r');
    if (equal && downMaterial && recaptured) weight *= 5;
    else if (!recaptured || value[move.captured] > value[move.piece]) weight *= 0.15;
  }
  return weight;
}

export function fullLossPool(
  board: Chess, ply: number, best: number, lines: UciCandidateLine[],
  legal: Map<string, Move>, probabilities: Map<string, number>, history: readonly string[],
) {
  const phase = fullLossPhase(ply, best);
  const trade = phase === 'trading-down';
  const downMaterial = board.board().flat().reduce((sum, p) =>
    p ? sum + (p.color === board.turn() ? 1 : -1) * value[p.type] : sum, 0) < 0;
  const positions = new Set(history.map(f => f.split(' ', 4).join(' ')));
  const previous = history.at(-3) ? new Chess(history.at(-3)!) : null;
  const pool = lines.map(line => {
    const move = legal.get(line.uci)!;
    const next = new Chess(move.after);
    const repeat = positions.has(move.after.split(' ', 4).join(' '));
    const reverse = (move.piece === 'k' || move.piece === 'r') &&
      previous?.get(move.to)?.type === move.piece && previous.get(move.to)?.color === move.color;
    const recaptured = !!move.captured && next.isAttacked(move.to, next.turn());
    const immediate = line.mate === -1 || next.moves().some(san => san.endsWith('#'));
    return { line, move, repeat, reverse, recaptured, immediate, cp: line.moverCp,
      p: probabilities.get(line.uci) ?? 0, draw: next.isStalemate() || next.isInsufficientMaterial() };
  });
  let eligible = pool;
  function prefer(test: (item: typeof pool[number]) => boolean) {
    const subset = eligible.filter(test);
    if (subset.length) eligible = subset;
  }
  prefer(c => !c.move.san.endsWith('#') && c.line.mate !== 1);
  prefer(c => (c.line.mate ?? 0) <= 0);
  if (ply < 36) {
    prefer(c => !c.immediate);
    prefer(c => c.line.mate === null || c.line.mate < -2);
  }
  prefer(c => !c.draw);
  prefer(c => !c.repeat);

  if (phase === 'opening') {
    prefer(c => c.line.mate === null && c.cp >= best - 80);
    prefer(c => c.p >= 0.04);
  } else if (trade) {
    if (eligible.some(c => c.cp <= -300)) prefer(c => c.cp <= -250);
    else if (best >= 80) prefer(c => c.cp <= -150);
    else prefer(c => c.cp <= -100);
    // Once the material is gone, stop finding needlessly prolonged escapes.
    if (ply >= 36 && (downMaterial || best <= -350)) {
      prefer(c => c.immediate || (c.line.mate !== null && c.line.mate < 0 && c.line.mate >= -3));
      prefer(c => c.immediate);
    }
    // If an opponent gives back material, avoid the tactical refutation.
    if (best > -250) prefer(c => c.cp < best - 65);
    if (best <= -600 && ply >= 36) prefer(c => c.cp < -550);
  } else {
    // Ease into the deficit, with an immediate refusal of a gifted advantage.
    const limit = best >= 80 ? -150 : Math.max(-650, best - 70);
    prefer(c => c.cp <= limit);
    prefer(c => c.line.mate === null && c.cp >= -720);
    prefer(c => c.p >= 0.06);
  }
  prefer(c => !c.reverse);
  const target = trade ? Math.min(-540, best - 125) : Math.max(-550, Math.min(-170, best - 145));
  const weighted = eligible.map(c => {
    let weight = Math.pow(Math.max(0.001, c.p), 1.12);
    if (phase !== 'opening') {
      // Prefer likely human moves in the target band over absurd sacrifice lines.
      const distance = Math.abs(c.cp - target);
      weight *= trade ? (c.cp <= -400 ? 1 : 0.42) : 0.08 + Math.exp(-distance / 160);
      if (c.line.mate !== null && c.line.mate < 0) weight *= ply >= 36 ? 1.6 : 0.04;
      if (c.line === lines[0]) weight *= 0.16;
      if (trade) {
        weight *= tradeWeight(c.move, downMaterial, c.recaptured);
        if (ply >= 36 && !c.move.captured && (c.move.piece === 'k' || c.move.piece === 'p')) {
          weight *= 'fgh'.includes(c.move.from[0]) ? 3.5 : 1.4;
        }
      }
      if (!c.move.captured && c.move.piece === 'k' && !board.inCheck()) weight *= 0.55;
    }
    return { line: c.line, weight };
  });
  return { weighted, phase };
}
