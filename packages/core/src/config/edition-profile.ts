import { ValidationError } from '../errors.js';

export const EDITION_PROFILE_KEY = 'edition_profile';

export type EditionProfile = 'standard' | 'lab';

/**
 * Optional experimental/advanced module groups that are dormant in `standard`
 * mode and enabled in `lab` mode (or explicitly enabled individually).
 *
 * User-confirmed daily capabilities (`daydream`, `a2ui`, `sidechat`, `obsidian`)
 * are always part of the `standard` edition and are intentionally NOT gated here.
 */
export const LAB_MODULE_IDS = [
  'multi-agent',
  'factory',
  'eval-and-extend',
  'domains',
  'device',
  'self-heal'
] as const;

export type LabModuleId = (typeof LAB_MODULE_IDS)[number];

const LAB_MODULE_SET = new Set<string>(LAB_MODULE_IDS);

export interface EditionProfileSettings {
  profile: EditionProfile;
  enabledModules: LabModuleId[];
}

export interface ResolvedEditionProfile extends EditionProfileSettings {
  source: 'kv' | 'env' | 'default';
  activeModules: LabModuleId[];
}

interface ControlStore {
  getDaemonControl?(key: string): unknown;
  setDaemonControl?(key: string, value: unknown): void;
}

export function parseEditionProfile(raw: unknown): EditionProfile | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'standard' || norm === 'lite' || norm === 'core') return 'standard';
  if (norm === 'lab' || norm === 'experimental' || norm === 'full') return 'lab';
  return undefined;
}

export function normalizeLabModules(raw: unknown): LabModuleId[] {
  if (!Array.isArray(raw)) return [];
  const out: LabModuleId[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!LAB_MODULE_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id as LabModuleId);
  }
  return out;
}

export function defaultEditionProfile(): EditionProfileSettings {
  return { profile: 'standard', enabledModules: [] };
}

export function resolveEditionProfile(
  store?: ControlStore,
  env: NodeJS.ProcessEnv = process.env
): ResolvedEditionProfile {
  const saved = store?.getDaemonControl?.(EDITION_PROFILE_KEY) as Partial<EditionProfileSettings> | undefined;
  const savedProfile = parseEditionProfile(saved?.profile);
  const envProfile = parseEditionProfile(env.RAW_AGENT_PROFILE);

  const profile: EditionProfile = savedProfile ?? envProfile ?? 'standard';
  const source: 'kv' | 'env' | 'default' = savedProfile ? 'kv' : envProfile ? 'env' : 'default';
  const enabledModules = normalizeLabModules(saved?.enabledModules);

  const activeModules: LabModuleId[] =
    profile === 'lab' ? [...LAB_MODULE_IDS] : [...enabledModules];

  return { profile, enabledModules, source, activeModules };
}

export function writeEditionProfile(
  store: ControlStore,
  raw: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): ResolvedEditionProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('Expected an edition profile settings object');
  }
  const previous = store.getDaemonControl?.(EDITION_PROFILE_KEY) as Partial<EditionProfileSettings> | undefined;
  const next: EditionProfileSettings = {
    profile: parseEditionProfile(previous?.profile) ?? 'standard',
    enabledModules: normalizeLabModules(previous?.enabledModules)
  };
  if ('profile' in raw) {
    const parsed = parseEditionProfile(raw.profile);
    if (!parsed) throw new ValidationError('profile must be "standard" or "lab"');
    next.profile = parsed;
  }
  if ('enabledModules' in raw) {
    if (!Array.isArray(raw.enabledModules)) {
      throw new ValidationError('enabledModules must be an array of LabModuleId');
    }
    const invalid = raw.enabledModules.filter(
      (item) => typeof item !== 'string' || !LAB_MODULE_SET.has(item.trim())
    );
    if (invalid.length > 0) {
      throw new ValidationError(`Unknown lab module(s): ${invalid.join(', ')}`);
    }
    next.enabledModules = normalizeLabModules(raw.enabledModules);
  }
  store.setDaemonControl?.(EDITION_PROFILE_KEY, next);
  return resolveEditionProfile(store, env);
}

export function isLabModuleActive(
  resolved: Pick<ResolvedEditionProfile, 'profile' | 'activeModules'>,
  moduleId: LabModuleId
): boolean {
  return resolved.profile === 'lab' || resolved.activeModules.includes(moduleId);
}
