import openingBookData from './openingBook.json';
import { getPlyFromFen, positionKeyFromFen } from './fen';
import type { CandidateSummary, EloBracketId, OpeningPersona } from './types';

interface BookMoveRecord {
  uci: string;
  san: string;
  name: string;
  nextKey: string;
  weights: [number, number, number, number];
}

interface BookPositionRecord {
  solid: BookMoveRecord[];
  aggressive: BookMoveRecord[];
}

interface OpeningBookSchema {
  version: number;
  maxPly: number;
  positions: Record<string, BookPositionRecord>;
}

const BOOK = openingBookData as unknown as OpeningBookSchema;

const TIER_INDEX: Record<EloBracketId, 0 | 1 | 2 | 3> = {
  'under-1000': 0,
  '1000-1400': 1,
  '1400-1700': 2,
  '1700-2000+': 3,
};

export interface BookLookupResult {
  uci: string;
  san: string;
  openingName: string;
  probability: number;
  topCandidates: CandidateSummary[];
  expectedReply: {
    uci: string;
    san: string;
    from: string;
    to: string;
    probability: number;
  } | null;
}

function selectWeightedMove(
  entries: BookMoveRecord[],
  tierIdx: 0 | 1 | 2 | 3,
  rng: () => number
): { chosen: BookMoveRecord; probabilities: number[] } {
  const weights = entries.map((e) => Math.max(1, e.weights[tierIdx] ?? 1));
  const total = weights.reduce((a, b) => a + b, 0);
  const probabilities = weights.map((w) => w / total);

  let roll = rng() * total;
  let chosen = entries[0];
  for (let i = 0; i < entries.length; i++) {
    roll -= weights[i];
    if (roll <= 0) {
      chosen = entries[i];
      break;
    }
  }
  return { chosen, probabilities };
}

/**
 * Stage 1 — Human Opening Book (Plies 1–10).
 *
 * Returns an instant 0ms human opening move weighted by the active persona
 * (`solid` or `aggressive`) and Elo tier (`under-1000` .. `1700-2000+`).
 * If the opponent played an off-book / bizarre beginner move or ply >= 10,
 * returns `null` so RyanEngine immediately exits into Stages 2–3.
 */
export function lookupOpeningBook(
  fen: string,
  persona: OpeningPersona,
  bracket: EloBracketId,
  rng: () => number = Math.random
): BookLookupResult | null {
  const ply = getPlyFromFen(fen);
  if (ply >= BOOK.maxPly) {
    return null;
  }

  let key: string;
  try {
    key = positionKeyFromFen(fen);
  } catch {
    return null;
  }

  const pos = BOOK.positions[key];
  if (!pos) {
    return null;
  }

  const tierIdx = TIER_INDEX[bracket];
  // Primary persona first; if opponent dragged us into a valid opening covered by the other persona,
  // allow graceful fallback only if the primary persona has no entry for this exact reply.
  const primaryList = pos[persona];
  const fallbackPersona: OpeningPersona = persona === 'solid' ? 'aggressive' : 'solid';
  const entries = primaryList && primaryList.length > 0 ? primaryList : pos[fallbackPersona];

  if (!entries || entries.length === 0) {
    return null;
  }

  const { chosen, probabilities } = selectWeightedMove(entries, tierIdx, rng);
  const chosenIdx = entries.indexOf(chosen);
  const chosenProb = probabilities[chosenIdx] ?? probabilities[0];

  const topCandidates: CandidateSummary[] = entries.slice(0, 3).map((e, idx) => ({
    uci: e.uci,
    san: e.san,
    maiaProb: probabilities[idx] ?? 0,
    moverCp: 15, // Standard equal book opening baseline (mover perspective)
    cpDrop: 0,
    mate: null,
    weight: probabilities[idx] ?? 0,
  }));

  // Estimate opponent's most likely book reply for the faint dashed ghost arrow
  let expectedReply: BookLookupResult['expectedReply'] = null;
  const nextPos = BOOK.positions[chosen.nextKey];
  if (nextPos) {
    const combined = [...nextPos.solid, ...nextPos.aggressive];
    if (combined.length > 0) {
      const merged = new Map<string, { uci: string; san: string; weight: number }>();
      for (const item of combined) {
        const w = item.weights[tierIdx] ?? 1;
        const prev = merged.get(item.uci);
        if (prev) {
          prev.weight += w;
        } else {
          merged.set(item.uci, { uci: item.uci, san: item.san, weight: w });
        }
      }
      const ranked = Array.from(merged.values()).sort((a, b) => b.weight - a.weight);
      const totalReplyW = ranked.reduce((a, b) => a + b.weight, 0) || 1;
      const top = ranked[0];
      expectedReply = {
        uci: top.uci,
        san: top.san,
        from: top.uci.slice(0, 2),
        to: top.uci.slice(2, 4),
        probability: top.weight / totalReplyW,
      };
    }
  }

  return {
    uci: chosen.uci,
    san: chosen.san,
    openingName: chosen.name,
    probability: chosenProb,
    topCandidates,
    expectedReply,
  };
}
