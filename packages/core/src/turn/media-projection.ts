/**
 * Request-only audio/video projection. Never writes session message rows.
 * L2 derivations and video keyframe assets are caches, not transcript edits.
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { applyMediaHysteresisBudget } from '@ppeng/agent-loop';
import type { ModelInputModality } from '@ppeng/api-types';
import type { AttachmentRecord } from '../ingestion/attachment-ingest-service.js';
import {
  audioSttVariantKey,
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

export interface MediaProjectionStore {
  getDaemonControl?<T>(key: string): T | undefined;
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

function cachedPayload<T>(store: MediaProjectionStore, sessionId: string, sha256: string | undefined, kind: MediaDerivationKind): T | undefined {
  if (!sha256 || typeof store.listMediaDerivationsForSession !== 'function') return undefined;
  const rows = store.listMediaDerivationsForSession(sessionId)
    .filter((row) => row.sha256 === sha256 && row.kind === kind)
    .sort((left, right) => right.lastAccessedAt.localeCompare(left.lastAccessedAt));
  return parseCachedPayload(rows[0]);
}

function parseCachedPayload<T>(record: MediaDerivationRecord | undefined): T | undefined {
  if (!record) return undefined;
  try {
    return JSON.parse(record.payloadJson) as T;
  } catch {
    return undefined;
  }
}

async function localMediaFile(stateDir: string, row: AttachmentRecord, mimeType: string): Promise<LocalMediaFile> {
  if (!row.localRelPath) throw new Error(`${row.kind} ${row.id} has no local file`);
  const path = join(stateDir, row.localRelPath);
  await stat(path);
  const sha256 = row.sha256 || createHash('sha256').update(await readFile(path)).digest('hex');
  return { path, sha256, mimeType: row.mimeType || mimeType, fileName: row.fileName };
}

function sttEndpoint(settings: MediaSettings): AudioSttEndpoint | undefined {
  const baseUrl = settings.sttBaseUrl.trim();
  if (!baseUrl) return undefined;
  return { baseUrl, apiKey: settings.sttApiKey.trim() };
}

async function audioTranscript(
  store: MediaProjectionStore,
  stateDir: string,
  session: SessionRecord,
  part: AudioPart,
  settings: MediaSettings,
  fetchImpl: typeof fetch | undefined
): Promise<AudioTranscriptDerivation> {
  const row = store.getAttachment?.(part.assetId);
  if (!row || row.sessionId !== session.id || row.kind !== 'audio') {
    throw new Error(`Audio asset ${part.assetId} is not available in this session`);
  }
  const file = await localMediaFile(stateDir, row, part.mimeType);
  const result = await transcribeAudioFile({
    store: store as SqliteStateStore,
    filePath: file.path,
    mimeType: file.mimeType,
    fileName: file.fileName,
    sha256: file.sha256,
    settings,
    fallbackEndpoint: sttEndpoint(settings),
    fetchImpl,
    sessionId: session.id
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
  store: MediaProjectionStore,
  stateDir: string,
  session: SessionRecord,
  part: VideoPart,
  settings: MediaSettings,
  fetchImpl: typeof fetch | undefined,
  execBinary: MediaExecBinary | undefined
): Promise<MessagePart[]> {
  const row = store.getAttachment?.(part.assetId);
  if (!row || row.sessionId !== session.id || row.kind !== 'video') {
    throw new Error(`Video asset ${part.assetId} is not available in this session`);
  }
  const file = await localMediaFile(stateDir, row, part.mimeType);
  const processed = await processVideoForFallback({
    store: store as SqliteStateStore,
    stateDir,
    sessionId: session.id,
    filePath: file.path,
    fileName: file.fileName,
    sha256: file.sha256,
    settings,
    fallbackSttEndpoint: sttEndpoint(settings),
    fetchImpl,
    execBinary
  });
  return videoBundleParts(part, processed.derivation);
}

function foldText(store: MediaProjectionStore, sessionId: string, part: AudioPart | VideoPart): string {
  const row = store.getAttachment?.(part.assetId);
  if (part.type === 'audio') {
    const transcript = cachedPayload<AudioTranscriptDerivation>(store, sessionId, row?.sha256, 'audio_stt');
    if (transcript?.text) return formatAudioTranscript(part, transcript);
    return archivedPlaceholder(part);
  }
  const bundle = cachedPayload<VideoBundleDerivation>(store, sessionId, row?.sha256, 'video_bundle');
  if (bundle?.keyframes) return formatVideoTimeline(part, bundle);
  return archivedPlaceholder(part);
}

function applyHysteresis(
  store: MediaProjectionStore,
  session: SessionRecord,
  messages: SessionMessage[],
  settings: MediaSettings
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
    formatArchivedPlaceholder: (part) => foldText(store, session.id, part)
  });
  return next.every((message, index) => message === messages[index]) ? messages : next;
}

function readOnlyDerivations(store: MediaProjectionStore, sessionId: string, settings: MediaSettings) {
  // getMediaDerivation touches the LRU timestamp. The session listing is a pure read.
  const rows = store.listMediaDerivationsForSession?.(sessionId) ?? [];
  const baseUrl = settings.sttBaseUrl.trim();
  const variantKeys = new Map<MediaDerivationKind, string>([
    ['video_bundle', videoBundleVariantKey(settings, sessionId, sttEndpoint(settings))]
  ]);
  if (baseUrl) variantKeys.set('audio_stt', audioSttVariantKey(settings, baseUrl));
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
  cache: ReadonlyMap<string, MediaDerivationRecord>
): MessagePart[] {
  if (part.type !== 'audio' && part.type !== 'video') return [part];
  const native = part.type === 'audio' ? audioStaysNative : videoStaysNative;
  if (native(descriptor, part.mimeType)) return [part];
  const row = store.getAttachment?.(part.assetId);
  if (!row || row.sessionId !== sessionId || row.kind !== part.type || !row.sha256) return [part];
  if (part.type === 'audio') {
    const transcript = parseCachedPayload<AudioTranscriptDerivation>(cache.get(`audio_stt:${row.sha256}`));
    return typeof transcript?.text === 'string' ? [textPart(formatAudioTranscript(part, transcript))] : [part];
  }
  const bundle = parseCachedPayload<VideoBundleDerivation>(cache.get(`video_bundle:${row.sha256}`));
  return Array.isArray(bundle?.keyframes) ? videoBundleParts(part, bundle) : [part];
}

function projectReadOnlyMedia(
  store: MediaProjectionStore,
  session: SessionRecord,
  messages: readonly SessionMessage[],
  descriptor: ModelMediaDescriptor,
  settings: MediaSettings
): SessionMessage[] {
  const cache = readOnlyDerivations(store, session.id, settings);
  const projected = messages.map((message) => {
    const parts = message.parts.flatMap((part) => projectCachedPart(store, session.id, part, descriptor, cache));
    return parts.length === message.parts.length && parts.every((part, index) => part === message.parts[index])
      ? message : { ...message, parts };
  });
  return applyHysteresis(store, session, projected, settings);
}

async function projectParts(
  store: MediaProjectionStore,
  stateDir: string,
  session: SessionRecord,
  parts: readonly MessagePart[],
  descriptor: ModelMediaDescriptor,
  settings: MediaSettings,
  fetchImpl: typeof fetch | undefined,
  execBinary: MediaExecBinary | undefined,
  forceAudioTranscript: boolean
): Promise<MessagePart[]> {
  const projected: MessagePart[] = [];
  for (const part of parts) {
    if (part.type === 'audio' && (forceAudioTranscript || !audioStaysNative(descriptor, part.mimeType))) {
      const derivation = await audioTranscript(store, stateDir, session, part, settings, fetchImpl);
      projected.push(textPart(formatAudioTranscript(part, derivation)));
      continue;
    }
    if (part.type === 'video' && !forceAudioTranscript && !videoStaysNative(descriptor, part.mimeType)) {
      projected.push(...await videoFallbackParts(store, stateDir, session, part, settings, fetchImpl, execBinary));
      continue;
    }
    projected.push(part);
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
  if (options.readOnly) {
    const descriptor = mediaDescriptorForView(options.descriptor ?? descriptorOf(host.store, session, env), messages);
    return projectReadOnlyMedia(host.store, session, messages, descriptor, settingsOf(host.store));
  }
  const stateDir = projectionRoot(host);
  if (!stateDir || !canProject(host.store)) return messages.slice();
  const settings = settingsOf(host.store);
  const descriptor = mediaDescriptorForView(options.descriptor ?? descriptorOf(host.store, session, env), messages);
  let changed = false;
  const projected: SessionMessage[] = [];
  for (const message of messages) {
    const parts = await projectParts(
      host.store,
      stateDir,
      session,
      message.parts,
      descriptor,
      settings,
      host.mediaFetch,
      host.mediaExecBinary,
      forceAudioTranscript
    );
    const same = parts.length === message.parts.length && parts.every((part, index) => part === message.parts[index]);
    if (!same) changed = true;
    projected.push(same ? message : { ...message, parts });
  }
  const view = changed ? projected : messages.slice();
  if (forceAudioTranscript) return changed ? projected : messages.slice();
  return applyHysteresis(host.store, session, view, settings);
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
  env: NodeJS.ProcessEnv = process.env
): Promise<SessionMessage[]> {
  return projectMessages(host, session, messages, env, true, {});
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


