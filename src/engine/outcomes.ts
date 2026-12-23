import type { EngineConfig, MatchOutcome, MatchPhase } from './types';

export function nextOutcome(mode: MatchOutcome): MatchOutcome {
  return mode === 'normal' ? 'close-loss' : mode === 'close-loss' ? 'full-loss' : 'normal';
}

export function activeOutcome(config: EngineConfig): MatchOutcome {
  return config.mode === 'human-weighted' ? config.matchOutcome : 'normal';
}

export function outcomeAfterReset(mode: MatchOutcome, autoReset: boolean, newGame = true): MatchOutcome {
  return autoReset && newGame ? 'normal' : mode;
}

export function fullLossPhase(ply: number, cp: number): MatchPhase {
  return ply < 12 ? 'opening' : ply >= 36 || cp <= -350 ? 'trading-down' : 'giving-edge';
}

export const phaseLabels: Record<MatchPhase, string> = {
  off: 'Off', opening: 'Opening', drifting: 'Drifting', 'fighting-down': 'Fighting Down',
  'giving-edge': 'Giving Edge', 'trading-down': 'Trading Down',
};

export function mateHorizon(config: EngineConfig, ply: number): number {
  if (!config.humanMateVision || config.mode !== 'human-weighted') return Infinity;
  const h = config.mateHorizon === 'auto' ? (config.bracket === 'under-1000' ? 2 : 3) : config.mateHorizon;
  return config.matchOutcome === 'close-loss' && ply >= 20 ? Math.min(h, 2) : h;
}

export function readMatchPreferences(raw: string | null): Pick<EngineConfig, 'matchOutcome' | 'humanMateVision' | 'mateHorizon'> {
  let value: Partial<EngineConfig> = {};
  try { value = JSON.parse(raw ?? '{}') ?? {}; } catch { /* Reset invalid preferences. */ }
  return {
    matchOutcome: value.matchOutcome === 'close-loss' || value.matchOutcome === 'full-loss' ? value.matchOutcome : 'normal',
    humanMateVision: value.humanMateVision !== false,
    mateHorizon: value.mateHorizon === 2 || value.mateHorizon === 3 ? value.mateHorizon : 'auto',
  };
}
