/**
 * Multimodal media processing & context-cache settings persisted in daemon_control KV.
 * Lab UI is the control plane; no new RAW_AGENT_* feature flag env vars.
 */

import { nowIso } from '../id.js';

export const MEDIA_SETTINGS_KEY = 'media_settings';

export const DEFAULT_AUDIO_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const DEFAULT_VIDEO_MAX_KEYFRAMES = 8;
export const DEFAULT_IMAGE_NORMALIZE_MAX_DIM = 2048;
export const DEFAULT_IMAGE_NORMALIZE_MAX_BYTES = 1_500_000;
export const DEFAULT_CONTEXT_MEDIA_HIGH_WATER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CONTEXT_MEDIA_LOW_WATER_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HOT_AUDIO_TURNS = 2;
export const DEFAULT_HOT_VIDEO_TURNS = 1;
export const DEFAULT_GEMINI_INLINE_MAX_BYTES = 12 * 1024 * 1024;

export interface MediaSettings {
  /** OpenAI-compatible audio transcription base URL (empty = inherit default OpenAI-compatible provider if usable). */
  sttBaseUrl: string;
  /** Optional dedicated API key for STT endpoint (empty = inherit provider key). */
  sttApiKey: string;
  /** STT model id (e.g. whisper-1, gpt-4o-mini-transcribe). */
  sttModel: string;
  /** Optional ISO-639-1 language hint for STT (empty = auto-detect). */
  sttLanguage: string;
  /** Max single uploaded audio file size in bytes. */
  audioMaxBytes: number;
  /** Max single uploaded video file size in bytes. */
  videoMaxBytes: number;
  /** Max keyframes extracted per video when falling back via ffmpeg. */
  videoMaxKeyframes: number;
  /** Whether to extract & transcribe audio track during video fallback. */
  videoExtractAudio: boolean;
  /** Send-time image max dimension (px) for normalization & poison-image guard. */
  imageNormalizeMaxDim: number;
  /** Send-time image target byte cap for normalization. */
  imageNormalizeMaxBytes: number;
  /** Hysteresis high-water mark (bytes) for active multimodal request payload before evicting older turns. */
  contextMediaHighWaterBytes: number;
  /** Hysteresis low-water target (bytes) to evict down to once high-water is crossed (preserves KV cache). */
  contextMediaLowWaterBytes: number;
  /** Max recent user turns kept as raw native audio bytes before folding to cached transcript/placeholder. */
  hotAudioTurns: number;
  /** Max recent user turns kept as raw native video bytes before folding to keyframes/timeline placeholder. */
  hotVideoTurns: number;
  /** Threshold above which Gemini native adapter prefers Files API upload cache over inline_data. */
  geminiInlineMaxBytes: number;
  updatedAt: string;
}

export type MediaSettingsPatch = Partial<Omit<MediaSettings, 'updatedAt'>>;

export interface MediaSettingsStore {
  getDaemonControl<T>(key: string): T | undefined;
  setDaemonControl(key: string, value: unknown): void;
}

export function defaultMediaSettings(): MediaSettings {
  return {
    sttBaseUrl: '',
    sttApiKey: '',
    sttModel: 'whisper-1',
    sttLanguage: '',
    audioMaxBytes: DEFAULT_AUDIO_MAX_BYTES,
    videoMaxBytes: DEFAULT_VIDEO_MAX_BYTES,
    videoMaxKeyframes: DEFAULT_VIDEO_MAX_KEYFRAMES,
    videoExtractAudio: true,
    imageNormalizeMaxDim: DEFAULT_IMAGE_NORMALIZE_MAX_DIM,
    imageNormalizeMaxBytes: DEFAULT_IMAGE_NORMALIZE_MAX_BYTES,
    contextMediaHighWaterBytes: DEFAULT_CONTEXT_MEDIA_HIGH_WATER_BYTES,
    contextMediaLowWaterBytes: DEFAULT_CONTEXT_MEDIA_LOW_WATER_BYTES,
    hotAudioTurns: DEFAULT_HOT_AUDIO_TURNS,
    hotVideoTurns: DEFAULT_HOT_VIDEO_TURNS,
    geminiInlineMaxBytes: DEFAULT_GEMINI_INLINE_MAX_BYTES,
    updatedAt: nowIso()
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function cleanStr(value: unknown, fallback: string, maxLen = 512): string {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLen);
}

export function normalizeMediaSettings(raw: Partial<MediaSettings> | null | undefined): MediaSettings {
  const base = defaultMediaSettings();
  if (!raw || typeof raw !== 'object') return base;
  const highWater = clampInt(
    raw.contextMediaHighWaterBytes,
    base.contextMediaHighWaterBytes,
    2 * 1024 * 1024,
    256 * 1024 * 1024
  );
  const lowWater = clampInt(
    raw.contextMediaLowWaterBytes,
    Math.min(base.contextMediaLowWaterBytes, Math.floor(highWater * 0.75)),
    1 * 1024 * 1024,
    Math.max(1 * 1024 * 1024, highWater - 512 * 1024)
  );
  return {
    sttBaseUrl: cleanStr(raw.sttBaseUrl, base.sttBaseUrl),
    sttApiKey: cleanStr(raw.sttApiKey, base.sttApiKey),
    sttModel: cleanStr(raw.sttModel, base.sttModel, 128) || base.sttModel,
    sttLanguage: cleanStr(raw.sttLanguage, base.sttLanguage, 32),
    audioMaxBytes: clampInt(raw.audioMaxBytes, base.audioMaxBytes, 256 * 1024, 512 * 1024 * 1024),
    videoMaxBytes: clampInt(raw.videoMaxBytes, base.videoMaxBytes, 1024 * 1024, 2 * 1024 * 1024 * 1024),
    videoMaxKeyframes: clampInt(raw.videoMaxKeyframes, base.videoMaxKeyframes, 1, 32),
    videoExtractAudio: raw.videoExtractAudio !== false,
    imageNormalizeMaxDim: clampInt(raw.imageNormalizeMaxDim, base.imageNormalizeMaxDim, 256, 6000),
    imageNormalizeMaxBytes: clampInt(raw.imageNormalizeMaxBytes, base.imageNormalizeMaxBytes, 128 * 1024, 12 * 1024 * 1024),
    contextMediaHighWaterBytes: highWater,
    contextMediaLowWaterBytes: lowWater,
    hotAudioTurns: clampInt(raw.hotAudioTurns, base.hotAudioTurns, 1, 20),
    hotVideoTurns: clampInt(raw.hotVideoTurns, base.hotVideoTurns, 1, 10),
    geminiInlineMaxBytes: clampInt(raw.geminiInlineMaxBytes, base.geminiInlineMaxBytes, 512 * 1024, 20 * 1024 * 1024),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : base.updatedAt
  };
}

export function hasPersistedMediaSettings(store: Pick<MediaSettingsStore, 'getDaemonControl'>): boolean {
  const stored = store.getDaemonControl<unknown>(MEDIA_SETTINGS_KEY);
  return Boolean(stored && typeof stored === 'object');
}

export function readMediaSettings(store: Pick<MediaSettingsStore, 'getDaemonControl'>): MediaSettings {
  const stored = store.getDaemonControl<Partial<MediaSettings>>(MEDIA_SETTINGS_KEY);
  return normalizeMediaSettings(stored);
}

export function writeMediaSettings(store: MediaSettingsStore, patch: MediaSettingsPatch): MediaSettings {
  const current = readMediaSettings(store);
  const merged = normalizeMediaSettings({
    ...current,
    ...patch,
    updatedAt: nowIso()
  });
  store.setDaemonControl(MEDIA_SETTINGS_KEY, merged);
  return merged;
}

/** Redacted STT endpoint: `origin + pathname`, or a non-throwing scrub when the value is not a URL. */
export function redactSttBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  const hierarchical = redactedHierarchicalSttBaseUrl(trimmed);
  if (hierarchical !== undefined) return hierarchical;
  return scrubLooseSttBaseUrl(trimmed);
}

function redactedHierarchicalSttBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.origin === 'null') return undefined;
    return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

function scrubLooseSttBaseUrl(value: string): string {
  const cut = value.search(/[?#]/);
  const head = cut === -1 ? value : value.slice(0, cut);
  if (head.startsWith('//')) {
    try {
      const url = new URL(`https:${head}`);
      if (url.hostname) return `//${url.host}${url.pathname}`;
    } catch {
      // Fall through to authority strip.
    }
    return `//${head.slice(2).replace(/^[^/?#]*@/, '')}`;
  }
  return head.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/+)?[^/?#]*@/, '$1');
}

export function redactMediaSettings(settings: MediaSettings): MediaSettings & { sttApiKeySet: boolean } {
  return {
    ...settings,
    sttBaseUrl: redactSttBaseUrl(settings.sttBaseUrl),
    sttApiKey: settings.sttApiKey ? '***' : '',
    sttApiKeySet: Boolean(settings.sttApiKey)
  };
}
