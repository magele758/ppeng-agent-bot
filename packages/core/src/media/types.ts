/**
 * Multimodal media derivation & context-cache contracts.
 * Shared across core storage, STT/ffmpeg derivation, runtime projection, and daemon APIs.
 */

export type MediaDerivationKind =
  | 'image_normalized'
  | 'audio_stt'
  | 'video_bundle'
  | 'gemini_file';

export interface MediaDerivationRecord {
  id: string;
  sessionId?: string;
  sha256: string;
  kind: MediaDerivationKind;
  /** Deterministic cache discriminator (e.g. "2048x1536k", "whisper-1:auto", "frames=8"). */
  variantKey: string;
  /** JSON-serialized typed payload (AudioTranscriptDerivation / VideoBundleDerivation / etc.). */
  payloadJson: string;
  /** Derived sidecar relative file path under stateDir, if any. */
  localRelPath?: string;
  sizeBytes: number;
  createdAt: string;
  lastAccessedAt: string;
  expiresAt?: string;
}

export interface ImageNormalizedDerivation {
  mimeType: string;
  localRelPath: string;
  width: number;
  height: number;
  sizeBytes: number;
  originalWidth?: number;
  originalHeight?: number;
  resized: boolean;
}

export interface AudioTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface AudioTranscriptDerivation {
  text: string;
  segments?: AudioTranscriptSegment[];
  durationMs?: number;
  language?: string;
  model: string;
  provider?: string;
}

export interface VideoKeyframeEntry {
  tSec: number;
  imageAssetId: string;
}

export interface VideoBundleDerivation {
  durationMs?: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
  codec?: string;
  posterImageAssetId?: string;
  keyframes: VideoKeyframeEntry[];
  transcript?: AudioTranscriptDerivation;
  /** Set when the audio track was extracted but speech-to-text is not configured. */
  notice?: string;
}

export interface GeminiFileDerivation {
  fileUri: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  expiresAt: string;
}

export interface MediaRuntimeCapabilitiesStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  sharpAvailable: boolean;
  sttConfigured: boolean;
}
