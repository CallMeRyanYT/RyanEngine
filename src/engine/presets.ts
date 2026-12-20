import type { EloBracketId, EloPreset, EngineConfig } from './types';

export const ELO_PRESETS: Record<EloBracketId, EloPreset> = {
  'under-1000': {
    id: 'under-1000',
    label: 'Under 1000',
    shortLabel: '<1000',
    description: 'Punishes free pieces naturally with clean, solid human play',
    selfElo: 1500,
    oppoElo: 900,
    minP: 0.08,
    maxCpDrop: 90,
    temperature: 0.85,
  },
  '1000-1400': {
    id: '1000-1400',
    label: '1000–1400',
    shortLabel: '1000–1400',
    description: 'Natural club-level play that avoids blunders and punishes tactics',
    selfElo: 1700,
    oppoElo: 1250,
    minP: 0.10,
    maxCpDrop: 75,
    temperature: 0.80,
  },
  '1400-1700': {
    id: '1400-1700',
    label: '1400–1700',
    shortLabel: '1400–1700',
    description: 'Strong practical blitz with tight tactical guardrails',
    selfElo: 1900,
    oppoElo: 1550,
    minP: 0.10,
    maxCpDrop: 55,
    temperature: 0.70,
  },
  '1700-2000+': {
    id: '1700-2000+',
    label: '1700–2000+',
    shortLabel: '1700–2000+',
    description: 'Sharp high-rated human precision with natural variety',
    selfElo: 2000,
    oppoElo: 2000,
    minP: 0.08,
    maxCpDrop: 35,
    temperature: 0.55,
  },
};

export const BRACKET_ORDER: EloBracketId[] = [
  'under-1000',
  '1000-1400',
  '1400-1700',
  '1700-2000+',
];

export function createDefaultEngineConfig(bracket: EloBracketId = '1000-1400'): EngineConfig {
  const preset = ELO_PRESETS[bracket];
  return {
    bracket,
    mode: 'human-weighted',
    persona: 'solid',
    lowTimeMode: false,
    selfElo: preset.selfElo,
    oppoElo: preset.oppoElo,
    minP: preset.minP,
    maxCpDrop: preset.maxCpDrop,
    temperature: preset.temperature,
  };
}

export function applyPresetToConfig(config: EngineConfig, bracket: EloBracketId): EngineConfig {
  const preset = ELO_PRESETS[bracket];
  return {
    ...config,
    bracket,
    selfElo: preset.selfElo,
    oppoElo: preset.oppoElo,
    minP: preset.minP,
    maxCpDrop: preset.maxCpDrop,
    temperature: preset.temperature,
  };
}
