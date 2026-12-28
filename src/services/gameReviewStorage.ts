import {
  buildNullMoveFen,
  scorePlyCriticality,
  type Color,
  type CompletedGameRecord,
  type PlySnapshot,
  type RyanEngineController,
} from '../engine';

export const COMPLETED_GAMES_STORAGE_KEY = 'ryanengine_completed_games_v1';
const MAX_SAVED_GAMES = 5;

export function createPlySnapshot(input: Omit<PlySnapshot, 'isCritical' | 'criticalScore'> & {
  isCritical?: boolean;
}): PlySnapshot {
  const base: PlySnapshot = {
    ...input,
    pvUci: input.pvUci.slice(0, 6),
    opponentThreatPv: input.opponentThreatPv.slice(0, 4),
    isCritical: Boolean(input.isCritical),
  };
  const { isCritical, score } = scorePlyCriticality(base);
  return {
    ...base,
    isCritical,
    criticalScore: score,
  };
}

export function loadCompletedGames(): CompletedGameRecord[] {
  try {
    const raw = localStorage.getItem(COMPLETED_GAMES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (g): g is CompletedGameRecord =>
          Boolean(g) &&
          typeof g.id === 'string' &&
          Array.isArray(g.plies) &&
          g.plies.length > 0
      )
      .slice(0, MAX_SAVED_GAMES);
  } catch {
    return [];
  }
}

export function saveCompletedGame(record: CompletedGameRecord): CompletedGameRecord[] {
  if (!record.plies.length) return loadCompletedGames();
  const existing = loadCompletedGames().filter((g) => g.id !== record.id);
  const compactRecord: CompletedGameRecord = {
    ...record,
    plies: record.plies.map((p) => ({
      ...p,
      pvUci: p.pvUci.slice(0, 6),
      opponentThreatPv: p.opponentThreatPv.slice(0, 4),
    })),
  };
  const next = [compactRecord, ...existing].slice(0, MAX_SAVED_GAMES);
  try {
    localStorage.setItem(COMPLETED_GAMES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // If storage quota is tight, keep only the 3 most recent games
    try {
      localStorage.setItem(COMPLETED_GAMES_STORAGE_KEY, JSON.stringify(next.slice(0, 3)));
    } catch {
      // ignore storage errors
    }
  }
  return next;
}

export interface ReviewBackfillProgress {
  completed: number;
  total: number;
  active: boolean;
}

/**
 * Fast background Stockfish depth-12 fill-in for any plies in a game missing cached
 * follow-up PVs, evals, or opponent threat PVs (common in Live Sync or opponent moves).
 */
export async function analyzeMissingPliesForReview(
  plies: ReadonlyArray<PlySnapshot>,
  controller: RyanEngineController,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: ReviewBackfillProgress, updatedPlies: PlySnapshot[]) => void;
  } = {}
): Promise<PlySnapshot[]> {
  const working: PlySnapshot[] = plies.map((p) => ({
    ...p,
    pvUci: [...p.pvUci],
    opponentThreatPv: [...p.opponentThreatPv],
  }));

  const missingIndices: number[] = [];
  for (let i = 0; i < working.length; i++) {
    const p = working[i];
    const needsPv = p.pvUci.length < 2 || p.evalAfterCp === null;
    const needsThreat = p.opponentThreatPv.length === 0 && buildNullMoveFen(p.fenBefore) !== null;
    if (needsPv || needsThreat) {
      missingIndices.push(i);
    }
  }

  const total = working.length;
  if (missingIndices.length === 0) {
    options.onProgress?.({ completed: total, total, active: false }, working);
    return working;
  }

  let alreadyDone = total - missingIndices.length;
  options.onProgress?.({ completed: alreadyDone, total, active: true }, [...working]);

  for (const idx of missingIndices) {
    if (options.signal?.aborted) break;
    const ply = working[idx];

    // 1. Fill missing evalAfterCp + continuation PV from fenAfter (depth 12, capped at 220ms)
    if (ply.pvUci.length < 2 || ply.evalAfterCp === null) {
      const afterAnalysis = await controller.analyzePositionForReview(ply.fenAfter, {
        depth: 12,
        movetimeMs: 220,
        signal: options.signal,
      });
      if (options.signal?.aborted) break;
      if (afterAnalysis) {
        if (ply.evalAfterCp === null) {
          ply.evalAfterCp = afterAnalysis.evalWhiteCp;
          ply.mateAfter = afterAnalysis.evalWhiteMate;
        }
        if (ply.pvUci.length < 2 && afterAnalysis.pvUci.length > 0) {
          ply.pvUci = afterAnalysis.pvUci.slice(0, 6);
        }
        // Carry evalAfterCp cleanly into next ply's evalBeforeCp when missing
        if (idx + 1 < working.length && working[idx + 1].evalBeforeCp === null) {
          working[idx + 1].evalBeforeCp = afterAnalysis.evalWhiteCp;
          working[idx + 1].mateBefore = afterAnalysis.evalWhiteMate;
        }
      }
    }

    // 2. Fill missing evalBeforeCp for the first move if needed
    if (ply.evalBeforeCp === null && idx === 0) {
      ply.evalBeforeCp = 15;
    }

    // 3. Fast null-move opponent threat check on fenBefore (depth 8, capped at 75ms)
    if (ply.opponentThreatPv.length === 0) {
      const nullFen = buildNullMoveFen(ply.fenBefore);
      if (nullFen) {
        const threatRes = await controller.analyzePositionForReview(nullFen, {
          depth: 8,
          movetimeMs: 75,
          signal: options.signal,
        });
        if (options.signal?.aborted) break;
        if (threatRes && threatRes.pvUci.length > 0) {
          ply.opponentThreatPv = threatRes.pvUci.slice(0, 4);
        }
      }
    }

    // Recompute criticality once evals & threats are populated
    const { isCritical, score } = scorePlyCriticality(ply);
    ply.isCritical = isCritical;
    ply.criticalScore = score;

    alreadyDone += 1;
    options.onProgress?.(
      { completed: Math.min(alreadyDone, total), total, active: alreadyDone < total },
      working.map((item) => ({ ...item }))
    );
  }

  if (!options.signal?.aborted) {
    options.onProgress?.({ completed: total, total, active: false }, working);
  }
  return working;
}

export function buildGameRecordId(startedAt: number, myColor: Color): string {
  return `game-${startedAt}-${myColor}`;
}
