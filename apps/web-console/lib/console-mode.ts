export const CONSOLE_MODE_KEY = 'lab.consoleMode';
export const CONSOLE_MODE_CHANGED_EVENT = 'ppeng-console-mode-changed';
export const EDITION_PROFILE_ENDPOINT = '/api/edition/profile';

export const CONSOLE_MODES = ['standard', 'lab'] as const;
export type ConsoleMode = (typeof CONSOLE_MODES)[number];
export const DEFAULT_CONSOLE_MODE: ConsoleMode = 'standard';

export const LAB_MODULE_IDS = [
  'multi-agent',
  'factory',
  'eval-and-extend',
  'domains',
  'device',
  'self-heal'
] as const;
export type LabModuleId = (typeof LAB_MODULE_IDS)[number];

export interface EditionProfileState {
  profile: ConsoleMode;
  enabledModules: LabModuleId[];
  activeModules: LabModuleId[];
  source?: 'kv' | 'env' | 'default';
}

export const BEHAVIOR_PRESET_IDS = ['steady', 'frugal', 'explore'] as const;
export type BehaviorPresetId = (typeof BEHAVIOR_PRESET_IDS)[number];

export interface BehaviorPresetSpec {
  id: BehaviorPresetId;
  thinkingEffort: 'low' | 'medium' | 'high';
  maxTurns: number;
  maxToolCallsPerTurn: number;
}

export const BEHAVIOR_PRESETS: readonly BehaviorPresetSpec[] = [
  { id: 'steady', thinkingEffort: 'medium', maxTurns: 16, maxToolCallsPerTurn: 12 },
  { id: 'frugal', thinkingEffort: 'low', maxTurns: 8, maxToolCallsPerTurn: 6 },
  { id: 'explore', thinkingEffort: 'high', maxTurns: 32, maxToolCallsPerTurn: 24 }
] as const;

const LAB_MODE_ALIASES = new Set(['lab', 'experimental', 'full']);

export function parseConsoleMode(raw: unknown): ConsoleMode {
  if (typeof raw !== 'string') return DEFAULT_CONSOLE_MODE;
  return LAB_MODE_ALIASES.has(raw.trim().toLowerCase()) ? 'lab' : 'standard';
}

export function readStoredConsoleMode(storage: Pick<Storage, 'getItem'> | undefined): ConsoleMode {
  try {
    return parseConsoleMode(storage?.getItem(CONSOLE_MODE_KEY));
  } catch {
    return DEFAULT_CONSOLE_MODE;
  }
}

export function writeStoredConsoleMode(
  storage: Pick<Storage, 'setItem'> | undefined,
  mode: ConsoleMode
): void {
  try {
    storage?.setItem(CONSOLE_MODE_KEY, mode);
  } catch {
    /* 隐私模式 / 配额：忽略，仅本次会话生效 */
  }
}

export function isLabMode(mode: ConsoleMode): boolean {
  return mode === 'lab';
}

export function nextConsoleMode(mode: ConsoleMode): ConsoleMode {
  return mode === 'lab' ? 'standard' : 'lab';
}
