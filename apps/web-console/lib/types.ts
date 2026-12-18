/**
 * API view types shared with the daemon via @ppeng/api-types.
 *
 * These are type-only re-exports. Local aliases preserve backward compatibility
 * with existing component imports.
 */
import type { AudioPart, VideoPart } from '@ppeng/api-types';

export type {
  ApiMessagePart as MessagePart,
  ApiChatMessage as ChatMessage,
  ApiSessionSummary as SessionSummary,
  ApiAgentInfo as AgentInfo,
  ApiBotInfo as BotInfo,
  ApiTaskSummary as TaskSummary,
  ApiApprovalItem as ApprovalItem,
  ApiMailItem as MailItem,
  AudioPart,
  VideoPart,
  ImagePart,
  MediaPart,
  MediaSource,
  ModelInputModality,
} from '@ppeng/api-types';

/** Optional media fields mirrored from `@ppeng/api-types` message parts. */
export type AudioVideoOptionalFields = Pick<AudioPart, 'durationMs' | 'fileName' | 'sizeBytes'> &
  Pick<VideoPart, 'durationMs' | 'width' | 'height' | 'posterAssetId' | 'fileName' | 'sizeBytes'>;

export const MODEL_INPUT_MODALITIES = ['text', 'image', 'audio', 'video'] as const;

export const MEDIA_PROFILES = ['openai', 'qwen-omni'] as const;
export type MediaProfile = (typeof MEDIA_PROFILES)[number];

export const MODEL_PROVIDER_KINDS = [
  'openai-compatible',
  'anthropic-compatible',
  'heuristic',
  'gemini-native',
] as const;
export type ModelProviderKind = (typeof MODEL_PROVIDER_KINDS)[number];

/** Lab KV `media_settings`. Secrets may be redacted as an empty string. */
export interface MediaSettings {
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  sttLanguage: string;
  audioMaxBytes: number;
  videoMaxBytes: number;
  videoMaxKeyframes: number;
  videoExtractAudio: boolean;
  imageNormalizeMaxDim: number;
  imageNormalizeMaxBytes: number;
  contextMediaHighWaterBytes: number;
  contextMediaLowWaterBytes: number;
  hotAudioTurns: number;
  hotVideoTurns: number;
  geminiInlineMaxBytes: number;
  updatedAt: string;
}

export type MediaSettingsPatch = Partial<Omit<MediaSettings, 'updatedAt'>>;

export interface MediaRuntimeFlags {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  sharpAvailable: boolean;
  sttConfigured: boolean;
}

export type MediaSettingsEffective = MediaSettings & MediaRuntimeFlags & { sttApiKeySet: boolean };

/** Structured media echoed on a bot-room message after refresh. */
export interface BotRoomMediaPart {
  type: 'audio' | 'video' | 'image' | string;
  assetId: string;
  mimeType?: string;
  fileName?: string;
  sizeBytes?: number;
}

/**
 * Room transcript row. `mediaParts` is the client name; the daemon also sends
 * the same objects as `parts`.
 */
export interface BotRoomMessage {
  id: string;
  roomId?: string;
  seq?: number;
  text?: string;
  attachmentIds?: string[];
  mediaParts?: BotRoomMediaPart[];
  parts?: BotRoomMediaPart[];
  createdAt?: string;
}

/** `GET` / `PATCH /api/media/settings` body. */
export interface MediaSettingsResponse {
  settings: MediaSettings & { sttApiKeySet: boolean };
  effective: MediaRuntimeFlags;
}
