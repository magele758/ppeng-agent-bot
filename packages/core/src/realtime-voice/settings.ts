/**
 * Persisted realtime-voice settings (`daemon_control` KV).
 * Saved from the Lab and applied immediately. No environment-variable switch.
 */

import type {
  RealtimeVoiceAgentOptions,
  RealtimeVoiceAudioFormat,
  RealtimeVoiceSettings,
  RealtimeVoiceWireFormat,
} from './types.js';

export const REALTIME_VOICE_SETTINGS_KEY = 'realtime_voice_settings';

export const DEFAULT_REALTIME_VOICE_SETTINGS: RealtimeVoiceSettings = {
  enabled: false,
  endpointUrl: '',
  instructions: '',
  audioFormat: 'pcm_24khz',
  enableTools: true,
  persistTranscript: true,
  voiceLabel: 'Lydia (audio-book / Koto)',
};

const AUDIO_FORMATS = new Set<string>(['pcm_24khz', 'g711_ulaw_8khz']);
const BOOLEAN_KEYS = ['enabled', 'enableTools', 'persistTranscript'] as const;
const OPTIONAL_BOOLEAN_KEYS = ['enableUserStt', 'enableDualBrain', 'enableWsTransport'] as const;
const MAX_INSTRUCTIONS = 8000;
const MAX_VOICE_LABEL = 120;
const SETTING_KEYS = Object.keys(DEFAULT_REALTIME_VOICE_SETTINGS) as Array<keyof RealtimeVoiceSettings>;
const ALL_KNOWN_KEYS = new Set<string>([...SETTING_KEYS, ...OPTIONAL_BOOLEAN_KEYS]);

export function resolveRealtimeVoiceAgentOptions(settings: RealtimeVoiceSettings): RealtimeVoiceAgentOptions {
  return {
    enableUserStt: settings.enableUserStt ?? true,
    enableDualBrain: settings.enableDualBrain ?? true,
    enableWsTransport: settings.enableWsTransport ?? true,
  };
}

interface RealtimeVoiceSettingsReader {
  getDaemonControl<T>(key: string): T | undefined;
}

interface RealtimeVoiceSettingsWriter extends RealtimeVoiceSettingsReader {
  setDaemonControl(key: string, value: unknown): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function endpointError(detail: string): Error {
  return new Error(`Invalid endpointUrl: ${detail}`);
}

function parseWsEndpoint(raw: string): URL {
  if (typeof raw !== 'string') throw endpointError('expected a ws:// or wss:// URL');
  const trimmed = raw.trim();
  if (!trimmed) throw endpointError('expected a ws:// or wss:// URL');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw endpointError('expected a ws:// or wss:// URL');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw endpointError('expected a ws:// or wss:// URL');
  }
  if (!parsed.hostname) throw endpointError('hostname is required');
  if (parsed.username || parsed.password) throw endpointError('credentials are not allowed');
  return parsed;
}

/** Returns the trimmed `ws://` or `wss://` URL, or throws `Error`. */
export function validateRealtimeEndpointUrl(raw: string): string {
  parseWsEndpoint(raw);
  return raw.trim();
}

/**
 * `ws://host:port/...` → `http://host:port/health`,
 * `wss://host:port/...` → `https://host:port/health`.
 * Empty input returns `''`. Invalid or non-WebSocket URLs throw `Error`.
 */
export function deriveRealtimeHealthUrl(endpointUrl: string): string {
  if (typeof endpointUrl !== 'string') throw endpointError('expected a ws:// or wss:// URL');
  if (endpointUrl.trim() === '') return '';
  const parsed = parseWsEndpoint(endpointUrl);
  const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return `${protocol}//${parsed.host}/health`;
}

export function toWireAudioFormat(format: RealtimeVoiceAudioFormat): RealtimeVoiceWireFormat {
  if (format === 'pcm_24khz') return { type: 'audio/pcm', rate: 24000 };
  if (format === 'g711_ulaw_8khz') return { type: 'audio/pcmu' };
  throw new Error('Invalid audioFormat: expected pcm_24khz or g711_ulaw_8khz');
}

function overlayStored(stored: Record<string, unknown>): RealtimeVoiceSettings {
  const next: RealtimeVoiceSettings = { ...DEFAULT_REALTIME_VOICE_SETTINGS };
  for (const key of SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(stored, key) && stored[key] !== undefined) {
      (next as unknown as Record<string, unknown>)[key] = stored[key];
    }
  }
  for (const key of OPTIONAL_BOOLEAN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(stored, key) && typeof stored[key] === 'boolean') {
      next[key] = stored[key] as boolean;
    }
  }
  return next;
}

export function readRealtimeVoiceSettings(store: RealtimeVoiceSettingsReader): RealtimeVoiceSettings {
  const stored = store.getDaemonControl<unknown>(REALTIME_VOICE_SETTINGS_KEY);
  if (!isPlainObject(stored)) return { ...DEFAULT_REALTIME_VOICE_SETTINGS };
  return overlayStored(stored);
}

function assertKnownKeys(patch: Record<string, unknown>): void {
  for (const key of Object.keys(patch)) {
    if (!ALL_KNOWN_KEYS.has(key)) {
      throw new Error(`Unknown setting ${key}`);
    }
  }
}

function trimmedString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${label}`);
  return value.trim();
}

function canonicalize(next: RealtimeVoiceSettings): RealtimeVoiceSettings {
  const result: RealtimeVoiceSettings = {
    enabled: next.enabled,
    endpointUrl: trimmedString(next.endpointUrl, 'endpointUrl'),
    instructions: trimmedString(next.instructions, 'instructions'),
    audioFormat: next.audioFormat,
    enableTools: next.enableTools,
    persistTranscript: next.persistTranscript,
    voiceLabel: trimmedString(next.voiceLabel, 'voiceLabel'),
  };
  for (const key of OPTIONAL_BOOLEAN_KEYS) {
    if (next[key] !== undefined) result[key] = next[key];
  }
  return result;
}

function assertSettings(next: RealtimeVoiceSettings): void {
  for (const key of BOOLEAN_KEYS) {
    if (typeof next[key] !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  for (const key of OPTIONAL_BOOLEAN_KEYS) {
    if (next[key] !== undefined && typeof next[key] !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  if (!AUDIO_FORMATS.has(next.audioFormat)) {
    throw new Error('Invalid audioFormat: expected pcm_24khz or g711_ulaw_8khz');
  }
  if (next.instructions.length > MAX_INSTRUCTIONS) {
    throw new Error('Invalid instructions: expected at most 8000 characters');
  }
  if (next.voiceLabel.length > MAX_VOICE_LABEL) {
    throw new Error('Invalid voiceLabel: expected at most 120 characters');
  }
  if (next.endpointUrl === '') {
    if (next.enabled) throw endpointError('WebSocket URL is required when realtime voice is enabled');
    return;
  }
  validateRealtimeEndpointUrl(next.endpointUrl);
}

export function writeRealtimeVoiceSettings(
  store: RealtimeVoiceSettingsWriter,
  patch: Partial<RealtimeVoiceSettings>
): RealtimeVoiceSettings {
  if (!isPlainObject(patch)) throw new Error('Invalid settings patch');
  assertKnownKeys(patch);
  const next = canonicalize({ ...readRealtimeVoiceSettings(store), ...patch });
  assertSettings(next);
  store.setDaemonControl(REALTIME_VOICE_SETTINGS_KEY, next);
  return next;
}
