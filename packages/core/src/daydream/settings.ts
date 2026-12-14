import type { DaydreamSettings, DaydreamDeps } from './types.js';

export const DEFAULT_DAYDREAM_TIMEZONE = 'UTC';
export const DEFAULT_DAYDREAM_DAILY_AT = '03:00';

type DaydreamReadDeps = Pick<DaydreamDeps, 'defaultTimezone' | 'now'> & {
  settingsStore: Pick<DaydreamDeps['settingsStore'], 'getDaemonControl'> & {
    getBot?(botId: string): { createdAt?: string } | undefined;
  };
};

// Standalone services without Bot timestamps keep the first read as their default start.
const standaloneStarts = new WeakMap<DaydreamReadDeps['settingsStore'], Map<string, string>>();

function defaultEffectiveFrom(deps: DaydreamReadDeps, botId: string): string {
  const createdAt = deps.settingsStore.getBot?.(botId)?.createdAt;
  if (createdAt) return createdAt;
  let starts = standaloneStarts.get(deps.settingsStore);
  if (!starts) {
    starts = new Map();
    standaloneStarts.set(deps.settingsStore, starts);
  }
  let start = starts.get(botId);
  if (!start) {
    start = new Date(deps.now?.() ?? Date.now()).toISOString();
    starts.set(botId, start);
  }
  return start;
}

const localDates = new Map<string, Intl.DateTimeFormat>();
const localTimes = new Map<string, Intl.DateTimeFormat>();
function localFormatter(cache: Map<string, Intl.DateTimeFormat>, timezone: string, locale: string, options: Intl.DateTimeFormatOptions) {
  let format = cache.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {...options, timeZone: timezone});
    cache.set(timezone, format);
  }
  return format;
}
export function daydreamLocalDate(now: number, timezone: string): string {
  return localFormatter(localDates, timezone, 'en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function shiftDay(date: string, offset: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
}
export function daydreamLocalTime(now: number, timezone: string): string {
  return localFormatter(localTimes, timezone, 'en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}
export function readDaydreamSettings(deps: DaydreamReadDeps, botId: string): DaydreamSettings {
  const key = `bot_daydream:${botId}`;
  const stored = deps.settingsStore.getDaemonControl(key) as Partial<DaydreamSettings> | undefined;
  if (stored) {
    const { maxChunks: _legacyQuota, ...settings } = stored as DaydreamSettings & { maxChunks?: unknown };
    return {
      ...settings,
      auditEnabled: settings.auditEnabled ?? true,
      wikiEnabled: settings.wikiEnabled ?? true,
      ...(settings.focusGoal ? { focusGoal: settings.focusGoal } : {}),
      ...(Array.isArray(settings.verbatimRules) && settings.verbatimRules.length ? { verbatimRules: settings.verbatimRules } : {})
    };
  }
  const legacy = deps.settingsStore.getDaemonControl('memory_settings') as {
    dreamerEnabled?: boolean;
  } | undefined;
  return {
    enabled: legacy?.dreamerEnabled !== false,
    timezone: deps.defaultTimezone ?? DEFAULT_DAYDREAM_TIMEZONE,
    dailyAt: DEFAULT_DAYDREAM_DAILY_AT,
    memoryPolicy: 'auto',
    skillPolicy: 'propose',
    collaborationEnabled: true,
    effectiveFrom: defaultEffectiveFrom(deps, botId),
    auditEnabled: true,
    wikiEnabled: true
  };
}
export function updateDaydreamSettings(deps: DaydreamDeps, botId: string, patch: Partial<DaydreamSettings>): DaydreamSettings {
  const old = readDaydreamSettings(deps, botId);
  const next: DaydreamSettings = { ...old, ...patch, effectiveFrom: old.effectiveFrom };
  if ('maxChunks' in next) delete (next as Record<string, unknown>).maxChunks;
  if (typeof next.focusGoal === 'string') {
    const trimmed = next.focusGoal.trim();
    if (trimmed) next.focusGoal = trimmed;
    else delete next.focusGoal;
  }
  if (Array.isArray(next.verbatimRules)) {
    const cleaned = next.verbatimRules.map(item => String(item).trim()).filter(Boolean).slice(0, 20);
    if (cleaned.length) next.verbatimRules = cleaned;
    else delete next.verbatimRules;
  }
  validateSettings(next);
  if (!old.enabled && next.enabled)
    next.effectiveFrom = new Date(deps.now?.() ?? Date.now()).toISOString();
  deps.settingsStore.setDaemonControl(`bot_daydream:${botId}`, next);
  return next;
}
function validatePolicy(next: DaydreamSettings): void {
  if (!['auto', 'review'].includes(next.memoryPolicy) || !['propose', 'autoPrivate'].includes(next.skillPolicy))
    throw new Error('Invalid policy');
}
function validateOptionalExtensions(next: DaydreamSettings): void {
  if (next.auditEnabled !== undefined && typeof next.auditEnabled !== 'boolean')
    throw new Error('Invalid boolean');
  if (next.wikiEnabled !== undefined && typeof next.wikiEnabled !== 'boolean')
    throw new Error('Invalid boolean');
  if (next.focusGoal !== undefined && (typeof next.focusGoal !== 'string' || next.focusGoal.length > 500))
    throw new Error('Invalid focusGoal');
  if (next.verbatimRules !== undefined && (!Array.isArray(next.verbatimRules) || next.verbatimRules.some(r => typeof r !== 'string' || r.length > 200)))
    throw new Error('Invalid verbatimRules');
}
function validateSettings(next: DaydreamSettings): void {
  if (typeof next.enabled !== 'boolean' || typeof next.collaborationEnabled !== 'boolean')
    throw new Error('Invalid boolean');
  new Intl.DateTimeFormat('en', { timeZone: next.timezone });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(next.dailyAt))
    throw new Error('Invalid daily time');
  validatePolicy(next);
  validateOptionalExtensions(next);
}
