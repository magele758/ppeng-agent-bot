import { BEHAVIOR_PRESET_IDS, type BehaviorPresetId } from './console-mode.ts';

export { BEHAVIOR_PRESET_IDS, type BehaviorPresetId };

export const BEHAVIOR_SETTING_PATHS = {
  thinkingEffort: '/api/thinking-effort/settings',
  skills: '/api/skills/settings',
  compact: '/api/compact/settings',
  sessionRecap: '/api/session-recap/settings',
  inputSuggestion: '/api/input-suggestion/settings',
  loop: '/api/loop/settings'
} as const;

export type BehaviorSetting = keyof typeof BEHAVIOR_SETTING_PATHS;

type PresetPatches = {
  thinkingEffort: { level: 'off' | 'low' | 'medium' | 'high' };
  skills: { disclosureMode: 'lazy' | 'shortlist' | 'full' };
  compact: {
    enabled: boolean;
    policy: 'keep_recent';
    keepRecent: number;
  };
  sessionRecap: { active: boolean; enabled: boolean };
  inputSuggestion: { enabled: boolean };
  loop: { repeatGuard: 'weak' | 'all' };
};

const PRESETS = {
  steady: {
    thinkingEffort: { level: 'medium' },
    skills: { disclosureMode: 'shortlist' },
    compact: { enabled: true, policy: 'keep_recent', keepRecent: 3 },
    sessionRecap: { active: true, enabled: true },
    inputSuggestion: { enabled: true },
    loop: { repeatGuard: 'weak' }
  },
  frugal: {
    thinkingEffort: { level: 'low' },
    skills: { disclosureMode: 'lazy' },
    compact: { enabled: true, policy: 'keep_recent', keepRecent: 1 },
    sessionRecap: { active: true, enabled: false },
    inputSuggestion: { enabled: false },
    loop: { repeatGuard: 'all' }
  },
  explore: {
    thinkingEffort: { level: 'high' },
    skills: { disclosureMode: 'full' },
    compact: { enabled: true, policy: 'keep_recent', keepRecent: 8 },
    sessionRecap: { active: true, enabled: true },
    inputSuggestion: { enabled: true },
    loop: { repeatGuard: 'weak' }
  }
} as const satisfies Record<BehaviorPresetId, PresetPatches>;

const BEHAVIOR_SETTINGS = Object.keys(BEHAVIOR_SETTING_PATHS) as BehaviorSetting[];

export type BehaviorSettingsSnapshot = Partial<Record<BehaviorSetting, Record<string, unknown> | null>>;

export function behaviorPresetUpdates(id: BehaviorPresetId) {
  return BEHAVIOR_SETTINGS.map((setting) => ({
    setting,
    path: BEHAVIOR_SETTING_PATHS[setting],
    patch: { ...PRESETS[id][setting] }
  }));
}

/** Match effective values for preset-owned keys, including values read from older saves. */
export function matchBehaviorPreset(current: BehaviorSettingsSnapshot): BehaviorPresetId | null {
  return BEHAVIOR_PRESET_IDS.find((id) => BEHAVIOR_SETTINGS.every((setting) =>
    Object.entries(PRESETS[id][setting]).every(([key, value]) => current[setting]?.[key] === value)
  )) ?? null;
}
