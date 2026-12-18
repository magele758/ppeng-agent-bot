/**
 * Request-only audio/video projection. Never writes session message rows.
 * L2 derivations and video keyframe assets are caches, not transcript edits.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { applyMediaHysteresisBudget } from '@ppeng/agent-loop';
import type { ModelInputModality } from '@ppeng/api-types';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import {
  audioSttVariantKey,
  isSttConfigured,
  resolveAudioSttEndpoint,
  resolveDefaultSttFallbackEndpoint,
  transcribeAudioFile,
  type AudioSttEndpoint
} from '../media/audio-stt.js';
import { readMediaSettings, type MediaSettings } from '../media/settings.js';
import type {
  AudioTranscriptDerivation,
  MediaDerivationKind,
  MediaDerivationRecord,
  VideoBundleDerivation
} from '../media/types.js';
import { processVideoForFallback, videoBundleVariantKey, type MediaExecBinary } from '../media/video-processor.js';
import { resolveModelMediaDescriptor, type ModelMediaDescriptor } from '../model/provider-catalog.js';
import type { SqliteStateStore } from '../storage.js';
import type { AudioPart, ImagePart, MessagePart, SessionMessage, SessionRecord, TextPart, VideoPart } from '../types.js';

const GEMINI_AUDIO = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/webm',
  'audio/aac', 'audio/x-aac', 'audio/flac', 'audio/x-flac', 'audio/mp4', 'audio/m4a', 'audio/x-m4a',
  'audio/aiff', 'audio/x-aiff'
]);
const OPENAI_AUDIO = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3']);
const QWEN_AUDIO = new Set([
  ...OPENAI_AUDIO,
  'audio/aac', 'audio/amr', 'audio/3gpp'
]);
const NATIVE_VIDEO = new Set(['video/mp4', 'video/quicktime', 'video/mov', 'video/webm', 'video/mpeg', 'video/mpg']);
const MAX_INLINE_MEDIA_BYTES = 32 * 1024 * 1024;

export interface MediaProjectionStore {
  getDaemonControl?(key: string): unknown;
  getAttachment?(id: string): AttachmentRecord | undefined;
  getMediaDerivation?(sha256: string, kind: MediaDerivationKind, variantKey: string): MediaDerivationRecord | undefined;
  upsertMediaDerivation?(record: MediaDerivationRecord): MediaDerivationRecord;
  listMediaDerivationsForSession?(sessionId: string): MediaDerivationRecord[];
  evictMediaDerivationsForSession?(sessionId: string, maxBytes: number, stateDir: string): { removed: number; freedBytes: number };
  dbPath?: string;
}

export interface MediaProjectionHost {
  store: MediaProjectionStore;
  stateDir?: string;
  mediaFetch?: typeof fetch;
  mediaExecBinary?: MediaExecBinary;
}

export interface MediaProjectionOptions {
  readOnly?: boolean;
  descriptor?: ModelMediaDescriptor;
  signal?: AbortSignal;
}

interface MediaProjectionContext extends MediaProjectionHost {
  stateDir: string;
  sessionId: string;
  settings: MediaSettings;
  fallbackEndpoint?: AudioSttEndpoint;
  signal?: AbortSignal;
}

interface LocalMediaFile {
  path: string;
  sha256: string;
  mimeType: string;
  fileName: string;
}

function mimeBase(mime: string): string {
  return mime.split(';')[0]?.trim().toLowerCase() ?? '';
}

function clock(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function chatCompletions(descriptor: ModelMediaDescriptor): boolean {
  return descriptor.providerKind === 'openai-compatible' && (descriptor.httpKind ?? 'chat_completions') === 'chat_completions';
}

function isNativeMediaPart(part: MessagePart): part is AudioPart | VideoPart | ImagePart {
  return part.type === 'audio' || part.type === 'video' || part.type === 'image';
}

export function nativeMediaRequirements(messages: readonly SessionMessage[]): ModelInputModality[] {
  const modalities = new Set<ModelInputModality>();
  for (const { parts } of messages) {
    for (const part of parts) {
      if (isNativeMediaPart(part)) modalities.add(part.type);
    }
  }
  return [...modalities];
}

/** Match the hybrid adapter's full-history capability check and turn scope. */
export function mediaDescriptorForView(
  descriptor: ModelMediaDescriptor,
  messages: readonly SessionMessage[]
): ModelMediaDescriptor {
  const { vlWire, vlInputModalities } = descriptor;
  if (!vlWire) return descriptor;
  const media = nativeMediaRequirements(messages);
  const triggersVl = vlWire.scope === 'last_user'
    ? messages.findLast(message => message.role === 'user')?.parts.some(isNativeMediaPart)
    : media.length > 0;
  const useVl = triggersVl && media.every(modality => vlInputModalities.includes(modality));
  const primary = { ...descriptor, vlWire: undefined, vlInputModalities: [] };
  if (!useVl) return primary;
  return { ...primary, httpKind: vlWire.httpKind, mediaProfile: vlWire.mediaProfile, inputModalities: vlInputModalities };
}

/** Active model or VL can receive this audio MIME without a transcript. */
export function audioStaysNative(descriptor: ModelMediaDescriptor, mimeType: string): boolean {
  const mime = mimeBase(mimeType);
  const gemini = descriptor.providerKind === 'gemini-native' && descriptor.inputModalities.includes('audio');
  const chat = chatCompletions(descriptor)
    && descriptor.inputModalities.includes('audio')
    && (descriptor.mediaProfile === 'openai' || descriptor.mediaProfile === 'qwen-omni');
  const vl = descriptor.vlInputModalities.includes('audio');
  if (gemini && GEMINI_AUDIO.has(mime)) return true;
  if ((chat || vl) && descriptor.mediaProfile === 'qwen-omni' && QWEN_AUDIO.has(mime)) return true;
  if ((chat || vl) && OPENAI_AUDIO.has(mime)) return true;
  return false;
}

/** Active model can receive this video MIME. VL image routes do not count. */
export function videoStaysNative(descriptor: ModelMediaDescriptor, mimeType: string): boolean {
  const mime = mimeBase(mimeType);
  if (!NATIVE_VIDEO.has(mime) || !descriptor.inputModalities.includes('video')) return false;
  if (descriptor.providerKind === 'gemini-native') return true;
  return chatCompletions(descriptor) && descriptor.mediaProfile === 'qwen-omni';
}

export function maxInlineMediaBytes(settings: Pick<MediaSettings, 'geminiInlineMaxBytes'>): number {
  return Math.min(settings.geminiInlineMaxBytes, MAX_INLINE_MEDIA_BYTES);
}

function attachmentForPart(store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart) {
  const row = store.getAttachment?.(part.assetId);
  return row?.sessionId === sessionId && row.kind === part.type ? row : undefined;
}

function mediaMimeStaysNative(part: AudioPart | VideoPart, descriptor: ModelMediaDescriptor): boolean {
  return part.type === 'audio' ? audioStaysNative(descriptor, part.mimeType) : videoStaysNative(descriptor, part.mimeType);
}

function inlineMediaSize(store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart): number {
  const { source } = part;
  if (source?.type === 'base64') return Buffer.byteLength(source.data, 'base64');
  if (source?.type === 'url') {
    if (!source.url.startsWith('data:')) return 0;
    // The adapter validates the data URL. Count its payload without copying the string.
    const encodedLength = source.url.length - source.url.indexOf(',') - 1;
    const padding = source.url.endsWith('==') ? 2 : source.url.endsWith('=') ? 1 : 0;
    return Math.floor(encodedLength * 3 / 4) - padding;
  }
  return attachmentForPart(store, sessionId, part)?.sizeBytes ?? part.sizeBytes ?? 0;
}

function fitsNativeInlineBudget(
  store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart,
  descriptor: ModelMediaDescriptor, inlineMaxBytes: number
): boolean {
  return descriptor.providerKind === 'gemini-native' || inlineMediaSize(store, sessionId, part) <= inlineMaxBytes;
}

export function mediaPartStaysNative(
  store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart,
  descriptor: ModelMediaDescriptor, inlineMaxBytes: number
): boolean {
  return mediaMimeStaysNative(part, descriptor) && fitsNativeInlineBudget(store, sessionId, part, descriptor, inlineMaxBytes);
}

/** Check the actual wire profile and inline limit before committing to a native candidate. */
export function canSendMediaNatively(
  store: MediaProjectionStore, sessionId: string, messages: readonly SessionMessage[], candidate: ModelMediaDescriptor
): boolean {
  const descriptor = mediaDescriptorForView(candidate, messages);
  const inlineMaxBytes = maxInlineMediaBytes(settingsOf(store));
  return messages.every(message => message.parts.every(part => {
    if (part.type === 'image') return descriptor.inputModalities.includes('image');
    if (part.type !== 'audio' && part.type !== 'video') return true;
    return mediaPartStaysNative(store, sessionId, part, descriptor, inlineMaxBytes);
  }));
}

export function formatAudioTranscript(part: Pick<AudioPart, 'assetId' | 'fileName'>, derivation: AudioTranscriptDerivation): string {
  const name = part.fileName ? ` file=${part.fileName}` : '';
  const lines = [`[audio assetId=${part.assetId}${name}]`];
  if (derivation.segments?.length) {
    for (const segment of derivation.segments) lines.push(`[${clock(segment.startSec)}-${clock(segment.endSec)}] ${segment.text}`);
  } else if (derivation.text) lines.push(derivation.text);
  return lines.join('\n');
}

export function formatVideoTimeline(part: Pick<VideoPart, 'assetId' | 'fileName'>, bundle: VideoBundleDerivation): string {
  const name = part.fileName ? ` file=${part.fileName}` : '';
  const frames = bundle.keyframes.map((frame) => `${frame.tSec.toFixed(3)}s=${frame.imageAssetId}`).join('; ');
  const audio = bundle.transcript?.text
    ? `audio: ${bundle.transcript.text}`
    : bundle.notice
      ? `audio: ${bundle.notice}`
      : 'audio: none';
  return [`[video assetId=${part.assetId}${name}]`, `timeline: ${frames || 'none'}`, audio].join('\n');
}

function textPart(text: string): TextPart {
  return { type: 'text', text };
}

function archivedPlaceholder(part: AudioPart | VideoPart): string {
  if (part.type === 'audio') {
    return `[archived audio ${part.assetId}] 这段音频已从上下文折叠。没有可用转写。不要假装听过或复述其内容。`;
  }
  return `[archived video ${part.assetId}] 这段视频已从上下文折叠。没有可用画面或转写。不要假装看过该视频。`;
}

function projectionRoot(host: MediaProjectionHost): string | undefined {
  if (host.stateDir) return host.stateDir;
  if (host.store.dbPath && host.store.dbPath !== ':memory:') return dirname(host.store.dbPath);
  return undefined;
}

function canProject(store: MediaProjectionStore): boolean {
  return typeof store.getMediaDerivation === 'function' && typeof store.upsertMediaDerivation === 'function';
}

function settingsOf(store: MediaProjectionStore): MediaSettings {
  if (typeof store.getDaemonControl !== 'function') return readMediaSettings({ getDaemonControl: () => undefined });
  return readMediaSettings(store as Parameters<typeof readMediaSettings>[0]);
}

function descriptorOf(store: MediaProjectionStore, session: SessionRecord, env: NodeJS.ProcessEnv): ModelMediaDescriptor {
  return resolveModelMediaDescriptor(store as Parameters<typeof resolveModelMediaDescriptor>[0], session, env);
}

function fallbackSttEndpoint(store: MediaProjectionStore): AudioSttEndpoint | undefined {
  if (typeof store.getDaemonControl !== 'function') return undefined;
  return resolveDefaultSttFallbackEndpoint(store as Parameters<typeof resolveDefaultSttFallbackEndpoint>[0]);
}

function parseCachedPayload<T>(record: MediaDerivationRecord | undefined): T | undefined {
  if (!record) return undefined;
  try {
    return JSON.parse(record.payloadJson) as T;
  } catch {
    return undefined;
  }
}

async function hashMediaFile(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

async function localMediaFile(stateDir: string, row: AttachmentRecord, mimeType: string, signal?: AbortSignal): Promise<LocalMediaFile> {
  signal?.throwIfAborted();
  if (!row.localRelPath) throw new Error(`${row.kind} ${row.id} has no local file`);
  const path = join(stateDir, row.localRelPath);
  await stat(path);
  const sha256 = row.sha256 || await hashMediaFile(path, signal);
  return { path, sha256, mimeType: row.mimeType || mimeType, fileName: row.fileName };
}

async function audioTranscript(
  context: MediaProjectionContext,
  part: AudioPart
): Promise<AudioTranscriptDerivation> {
  const { store, stateDir, sessionId, settings, fallbackEndpoint, signal } = context;
  const row = attachmentForPart(store, sessionId, part);
  if (!row) {
    throw new Error(`Audio asset ${part.assetId} is not available in this session`);
  }
  const file = await localMediaFile(stateDir, row, part.mimeType, signal);
  const result = await transcribeAudioFile({
    store: store as SqliteStateStore,
    filePath: file.path,
    mimeType: file.mimeType,
    fileName: file.fileName,
    sha256: file.sha256,
    settings,
    fallbackEndpoint,
    fetchImpl: context.mediaFetch,
    signal,
    sessionId
  });
  return result.derivation;
}

function keyframeImages(bundle: VideoBundleDerivation): ImagePart[] {
  const ids: string[] = [];
  if (bundle.posterImageAssetId) ids.push(bundle.posterImageAssetId);
  for (const frame of bundle.keyframes) {
    if (!ids.includes(frame.imageAssetId)) ids.push(frame.imageAssetId);
  }
  return ids.map((assetId) => ({ type: 'image', assetId, mimeType: 'image/png' }));
}

function videoBundleParts(part: VideoPart, bundle: VideoBundleDerivation): MessagePart[] {
  return [textPart(formatVideoTimeline(part, bundle)), ...keyframeImages(bundle)];
}

async function videoFallbackParts(
  context: MediaProjectionContext,
  part: VideoPart
): Promise<MessagePart[]> {
  const { store, stateDir, sessionId, settings, fallbackEndpoint, signal } = context;
  const row = attachmentForPart(store, sessionId, part);
  if (!row) {
    throw new Error(`Video asset ${part.assetId} is not available in this session`);
  }
  const file = await localMediaFile(stateDir, row, part.mimeType, signal);
  const processed = await processVideoForFallback({
    store: store as SqliteStateStore,
    stateDir,
    sessionId,
    filePath: file.path,
    fileName: file.fileName,
    sha256: file.sha256,
    settings,
    fallbackSttEndpoint: fallbackEndpoint,
    fetchImpl: context.mediaFetch,
    execBinary: context.mediaExecBinary,
    signal
  });
  return videoBundleParts(part, processed.derivation);
}

function foldText(
  store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart,
  cache: ReadonlyMap<string, MediaDerivationRecord>
): string {
  const sha256 = attachmentForPart(store, sessionId, part)?.sha256;
  if (!sha256) return archivedPlaceholder(part);
  if (part.type === 'audio') {
    const transcript = parseCachedPayload<AudioTranscriptDerivation>(cache.get(`audio_stt:${sha256}`));
    if (transcript?.text) return formatAudioTranscript(part, transcript);
    return archivedPlaceholder(part);
  }
  const bundle = parseCachedPayload<VideoBundleDerivation>(cache.get(`video_bundle:${sha256}`));
  if (Array.isArray(bundle?.keyframes)) return formatVideoTimeline(part, bundle);
  return archivedPlaceholder(part);
}

function applyHysteresis(
  store: MediaProjectionStore,
  sessionId: string,
  messages: SessionMessage[],
  settings: MediaSettings,
  fallbackEndpoint?: AudioSttEndpoint,
  cache?: ReadonlyMap<string, MediaDerivationRecord>
): SessionMessage[] {
  if (!messages.some((message) => message.parts.some((part) => part.type === 'audio' || part.type === 'video'))) {
    return messages;
  }
  const next = applyMediaHysteresisBudget(messages, {
    highWaterBytes: settings.contextMediaHighWaterBytes,
    lowWaterBytes: settings.contextMediaLowWaterBytes,
    hotAudioTurns: settings.hotAudioTurns,
    hotVideoTurns: settings.hotVideoTurns,
    estimateBytes: (part) => {
      if (typeof part.sizeBytes === 'number' && part.sizeBytes > 0) return part.sizeBytes;
      return store.getAttachment?.(part.assetId)?.sizeBytes ?? 0;
    },
    formatArchivedPlaceholder: (part) => {
      cache ??= currentMediaDerivations(store, sessionId, settings, fallbackEndpoint);
      return foldText(store, sessionId, part, cache);
    }
  });
  return next.every((message, index) => message === messages[index]) ? messages : next;
}

function currentMediaDerivations(
  store: MediaProjectionStore, sessionId: string, settings: MediaSettings, fallbackEndpoint?: AudioSttEndpoint
) {
  // getMediaDerivation touches the LRU timestamp. The session listing is a pure read.
  const rows = store.listMediaDerivationsForSession?.(sessionId) ?? [];
  const variantKeys = new Map<MediaDerivationKind, string>([
    ['video_bundle', videoBundleVariantKey(settings, sessionId, fallbackEndpoint)]
  ]);
  if (isSttConfigured(settings, fallbackEndpoint)) {
    const endpoint = resolveAudioSttEndpoint(settings, fallbackEndpoint);
    variantKeys.set('audio_stt', audioSttVariantKey(settings, endpoint.baseUrl, endpoint.apiKey));
  }
  const now = Date.now();
  return new Map(rows.filter((row) => (
    row.variantKey === variantKeys.get(row.kind) && (!row.expiresAt || Date.parse(row.expiresAt) > now)
  )).map((row) => [`${row.kind}:${row.sha256}`, row]));
}

function projectCachedPart(
  store: MediaProjectionStore,
  sessionId: string,
  part: MessagePart,
  descriptor: ModelMediaDescriptor,
  inlineMaxBytes: number,
  cache: ReadonlyMap<string, MediaDerivationRecord>
): MessagePart[] {
  if (part.type !== 'audio' && part.type !== 'video') return [part];
  if (mediaPartStaysNative(store, sessionId, part, descriptor, inlineMaxBytes)) return [part];
  const sha256 = attachmentForPart(store, sessionId, part)?.sha256;
  if (!sha256) return [part];
  if (part.type === 'audio') {
    const transcript = parseCachedPayload<AudioTranscriptDerivation>(cache.get(`audio_stt:${sha256}`));
    return typeof transcript?.text === 'string' ? [textPart(formatAudioTranscript(part, transcript))] : [part];
  }
  const bundle = parseCachedPayload<VideoBundleDerivation>(cache.get(`video_bundle:${sha256}`));
  return Array.isArray(bundle?.keyframes) ? videoBundleParts(part, bundle) : [part];
}

function projectReadOnlyMedia(
  store: MediaProjectionStore,
  sessionId: string,
  messages: readonly SessionMessage[],
  descriptor: ModelMediaDescriptor,
  settings: MediaSettings,
  fallbackEndpoint?: AudioSttEndpoint
): SessionMessage[] {
  const cache = currentMediaDerivations(store, sessionId, settings, fallbackEndpoint);
  const inlineMaxBytes = maxInlineMediaBytes(settings);
  const projected = messages.map((message) => {
    const parts = message.parts.flatMap((part) => projectCachedPart(store, sessionId, part, descriptor, inlineMaxBytes, cache));
    return parts.length === message.parts.length && parts.every((part, index) => part === message.parts[index])
      ? message : { ...message, parts };
  });
  return applyHysteresis(store, sessionId, projected, settings, fallbackEndpoint, cache);
}

function canProjectOverLimitMedia(context: MediaProjectionContext, part: AudioPart | VideoPart): boolean {
  const row = attachmentForPart(context.store, context.sessionId, part);
  return Boolean(row?.localRelPath) && (part.type === 'video' || isSttConfigured(context.settings, context.fallbackEndpoint));
}

function shouldKeepNativeMedia(
  context: MediaProjectionContext, part: AudioPart | VideoPart, descriptor: ModelMediaDescriptor, inlineMaxBytes: number
): boolean {
  const { store, sessionId } = context;
  if (!mediaMimeStaysNative(part, descriptor)) return false;
  if (fitsNativeInlineBudget(store, sessionId, part, descriptor, inlineMaxBytes)) return true;
  if (!canProjectOverLimitMedia(context, part)) {
    throw new Error(`${part.type === 'audio' ? 'Audio' : 'Video'} exceeds the ${inlineMaxBytes}-byte inline media limit for this model`);
  }
  return false;
}

async function projectParts(
  context: MediaProjectionContext,
  parts: readonly MessagePart[],
  descriptor: ModelMediaDescriptor,
  forceAudioTranscript: boolean
): Promise<MessagePart[]> {
  const projected: MessagePart[] = [];
  const inlineMaxBytes = maxInlineMediaBytes(context.settings);
  for (const part of parts) {
    context.signal?.throwIfAborted();
    if (part.type !== 'audio' && part.type !== 'video') {
      projected.push(part);
      continue;
    }
    const keep = forceAudioTranscript
      ? part.type === 'video'
      : shouldKeepNativeMedia(context, part, descriptor, inlineMaxBytes);
    if (keep) projected.push(part);
    else if (part.type === 'audio') projected.push(textPart(formatAudioTranscript(part, await audioTranscript(context, part))));
    else projected.push(...await videoFallbackParts(context, part));
  }
  return projected;
}

async function projectMessages(
  host: MediaProjectionHost,
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv,
  forceAudioTranscript: boolean,
  options: MediaProjectionOptions
): Promise<SessionMessage[]> {
  const hasMedia = messages.some((message) => message.parts.some((part) => part.type === 'audio' || part.type === 'video'));
  if (!hasMedia) return messages.slice();
  options.signal?.throwIfAborted();
  const stateDir = projectionRoot(host);
  if (!options.readOnly && (!stateDir || !canProject(host.store))) return messages.slice();
  const settings = settingsOf(host.store);
  const fallbackEndpoint = fallbackSttEndpoint(host.store);
  const descriptor = mediaDescriptorForView(options.descriptor ?? descriptorOf(host.store, session, env), messages);
  if (options.readOnly) {
    return projectReadOnlyMedia(host.store, session.id, messages, descriptor, settings, fallbackEndpoint);
  }
  if (!stateDir) return messages.slice();
  const context = { ...host, stateDir, settings, fallbackEndpoint, sessionId: session.id, signal: options.signal };
  const projected: SessionMessage[] = [];
  for (const message of messages) {
    const parts = await projectParts(context, message.parts, descriptor, forceAudioTranscript);
    const same = parts.length === message.parts.length && parts.every((part, index) => part === message.parts[index]);
    projected.push(same ? message : { ...message, parts });
  }
  if (forceAudioTranscript) return projected;
  return applyHysteresis(host.store, session.id, projected, settings, fallbackEndpoint);
}

/** Dual-track projection plus L1 hysteresis. Copies the request view only. */
export async function projectMediaForModel(
  host: MediaProjectionHost,
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv = process.env,
  options: MediaProjectionOptions = {}
): Promise<SessionMessage[]> {
  return projectMessages(host, session, messages, env, false, options);
}

/** Upstream rejected native audio before any output. One STT replacement, no second native attempt. */
export async function projectRejectedAudio(
  host: MediaProjectionHost,
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<MediaProjectionOptions, 'signal'> = {}
): Promise<SessionMessage[]> {
  return projectMessages(host, session, messages, env, true, options);
}

function summaryText(session: SessionRecord): string {
  const summary = session.metadata?.imageVisualSummary;
  return typeof summary === 'string' ? summary.trim() : '';
}

function sheetMessage(message: SessionMessage, warmId: string): boolean {
  return message.parts.some((part) => part.type === 'image' && part.assetId === warmId);
}

/** Stable suffix on the warm contact-sheet text. Skips when the summary is already there. */
export function attachImageVisualSummary(session: SessionRecord, messages: SessionMessage[]): SessionMessage[] {
  const summary = summaryText(session);
  const warmId = session.metadata?.imageWarmContactAssetId;
  if (!summary || typeof warmId !== 'string' || !warmId) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (!sheetMessage(message, warmId)) return message;
    if (message.parts.some((part) => part.type === 'text' && part.text.includes(summary))) return message;
    const textIndex = message.parts.findIndex((part) => part.type === 'text');
    if (textIndex < 0) return message;
    changed = true;
    const parts = message.parts.map((part, index) => {
      if (index !== textIndex || part.type !== 'text') return part;
      return { ...part, text: `${part.text}\n${summary}` };
    });
    return { ...message, parts };
  });
  return changed ? next : messages;
}

/** Resolve the same catalog default used by the attachment settings readiness check. */
export function resolveProjectionSttFallback(
  store: Partial<Pick<MediaProjectionStore, 'getDaemonControl'>>,
  sttBaseUrl: string
): { baseUrl: string; apiKey: string } | undefined {
  if (sttBaseUrl.trim() || typeof store.getDaemonControl !== 'function') return undefined;
  const endpoint = resolveDefaultSttFallbackEndpoint(
    store as Parameters<typeof resolveDefaultSttFallbackEndpoint>[0]
  );
  if (!endpoint?.apiKey) return undefined;
  return { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey };
}
