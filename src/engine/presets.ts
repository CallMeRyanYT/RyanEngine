import type {
  EloBracketId,
  EloPreset,
  EngineConfig,
  HumanImperfectionLevel,
} from './types';

export const ELO_PRESETS: Record<EloBracketId, EloPreset> = {
  'under-1000': {
    id: 'under-1000',
    label: '<1000 Elo',
    shortLabel: '<1000 Elo',
    description: 'Low-suspicion club play that punishes hanging pieces cleanly while staying human',
    selfElo: 1450,
    oppoElo: 850,
    minP: 0.06,
    maxCpDrop: 115,
    temperature: 0.95,
    streakCap: 2,
    top3StreakCap: 4,
    criticalMissChance: 0.44,
    minorMistakeChance: 0.16,
    maxMinorMistakeCp: 175,
    cruiseDropMax: 240,
    cruiseMinBestCp: 220,
    cruiseFloorCp: 120,
  },
  '1000-plus': {
    id: '1000-plus',
    label: '1000+ Elo',
    shortLabel: '1000+ Elo',
    description: 'Strong practical human blitz with natural move variety and blunder guards',
    selfElo: 1950,
    oppoElo: 1700,
    minP: 0.07,
    maxCpDrop: 65,
    temperature: 0.78,
    streakCap: 3,
    top3StreakCap: 5,
    criticalMissChance: 0.34,
    minorMistakeChance: 0.10,
    maxMinorMistakeCp: 145,
    cruiseDropMax: 190,
    cruiseMinBestCp: 250,
    cruiseFloorCp: 150,
  },
};

export const IMPERFECTION_LEVEL_SCALES: Record<
  HumanImperfectionLevel,
  { label: string; probScale: number; cruiseScale: number }
> = {
  off: { label: 'Off', probScale: 0, cruiseScale: 0 },
  subtle: { label: 'Subtle', probScale: 0.55, cruiseScale: 0.75 },
  natural: { label: 'Natural', probScale: 1.0, cruiseScale: 1.0 },
  relaxed: { label: 'Relaxed', probScale: 1.35, cruiseScale: 1.15 },
};

export const BRACKET_ORDER: EloBracketId[] = ['under-1000', '1000-plus'];

/**
 * Normalize legacy 4-tier localStorage values (`1000-1400`, `1400-1700`, `1700-2000+`)
 * cleanly onto the new 2-mode toggle (`under-1000` | `1000-plus`).
 */
export function normalizeBracketId(raw: string | null | undefined): EloBracketId {
  if (raw === 'under-1000') return 'under-1000';
  return '1000-plus';
}

export function createDefaultEngineConfig(
  bracket: EloBracketId = '1000-plus',
  imperfectionLevel: HumanImperfectionLevel = 'natural'
): EngineConfig {
  const safeBracket = normalizeBracketId(bracket);
  const preset = ELO_PRESETS[safeBracket];
  return {
    bracket: safeBracket,
    mode: 'human-weighted',
    persona: 'solid',
    lowTimeMode: false,
    imperfectionLevel,
    safeBlundersEnabled: false,
    safeBlunderBudget: 1,
    matchOutcome: 'normal',
    humanMateVision: true,
    mateHorizon: 'auto',
    selfElo: preset.selfElo,
    oppoElo: preset.oppoElo,
    minP: preset.minP,
    maxCpDrop: preset.maxCpDrop,
    temperature: preset.temperature,
    streakCap: preset.streakCap,
    top3StreakCap: preset.top3StreakCap,
    criticalMissChance: preset.criticalMissChance,
    minorMistakeChance: preset.minorMistakeChance,
    maxMinorMistakeCp: preset.maxMinorMistakeCp,
    cruiseDropMax: preset.cruiseDropMax,
    cruiseMinBestCp: preset.cruiseMinBestCp,
    cruiseFloorCp: preset.cruiseFloorCp,
  };
}

export function applyPresetToConfig(config: EngineConfig, bracket: EloBracketId): EngineConfig {
  const safeBracket = normalizeBracketId(bracket);
  const preset = ELO_PRESETS[safeBracket];
  return {
    ...config,
    bracket: safeBracket,
    selfElo: preset.selfElo,
    oppoElo: preset.oppoElo,
    minP: preset.minP,
    maxCpDrop: preset.maxCpDrop,
    temperature: preset.temperature,
    streakCap: preset.streakCap,
    top3StreakCap: preset.top3StreakCap,
    criticalMissChance: preset.criticalMissChance,
    minorMistakeChance: preset.minorMistakeChance,
    maxMinorMistakeCp: preset.maxMinorMistakeCp,
    cruiseDropMax: preset.cruiseDropMax,
    cruiseMinBestCp: preset.cruiseMinBestCp,
    cruiseFloorCp: preset.cruiseFloorCp,
  };
}
