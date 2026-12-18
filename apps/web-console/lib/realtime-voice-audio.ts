/**
 * Browser & isomorphic audio codecs, gapless playback queue, and AudioWorklet
 * microphone capture for OpenAI Realtime GA / fish-realtime voice sessions.
 */
import type { RealtimeVoiceAudioFormat } from './realtime-voice.ts';

export const REALTIME_PCM_SAMPLE_RATE = 24000;
export const REALTIME_ULAW_SAMPLE_RATE = 8000;
export const REALTIME_FRAME_SAMPLES = 1920;

export const VOICE_BINARY_HEADER_BYTES = 4;
export const VOICE_FRAME_CLIENT_AUDIO_IN = 1;
export const VOICE_FRAME_SERVER_AUDIO_OUT = 2;
export const VOICE_FLAG_PCM_24KHZ = 0;
export const VOICE_FLAG_ULAW_8KHZ = 1;

export type VoiceBinaryFrameType = 1 | 2;

export interface UnpackedVoiceBinaryFrame {
  type: VoiceBinaryFrameType;
  format: RealtimeVoiceAudioFormat;
  seq: number;
  payload: Uint8Array;
}

const DEFAULT_CAPTURE_WORKLET_URL = '/realtime-capture-worklet.js';
const REALTIME_CAPTURE_PROCESSOR_NAME = 'realtime-capture';
const DEFAULT_PLAYBACK_JITTER_LEAD_SEC = 0.025;
const DEFAULT_PLAYBACK_FADE_OUT_SEC = 0.015;
const BASE64_CHUNK_SIZE = 0x8000;
const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

export interface PlaybackAudioParamLike {
  value: number;
  setValueAtTime?(value: number, startTime: number): unknown;
  linearRampToValueAtTime?(value: number, endTime: number): unknown;
  cancelScheduledValues?(cancelTime: number): unknown;
}

export interface PlaybackGainNodeLike {
  readonly gain: PlaybackAudioParamLike;
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface PlaybackAudioBufferLike {
  getChannelData(channel: number): Float32Array;
}

export interface PlaybackBufferSourceLike {
  buffer: PlaybackAudioBufferLike | null;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  disconnect(): void;
}

export interface PlaybackAudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void> | void;
  close(): Promise<void> | void;
  createBuffer(channels: number, length: number, sampleRate: number): PlaybackAudioBufferLike;
  createBufferSource(): PlaybackBufferSourceLike;
  createGain?(): PlaybackGainNodeLike;
}

export interface PlaybackChunkMeta {
  responseId?: string;
  itemId?: string;
}

export interface RealtimePlaybackQueueOptions {
  sampleRate?: number;
  jitterLeadSec?: number;
  fadeOutSec?: number;
  onOutputRms?: (rms: number) => void;
  createAudioContext?: (sampleRate: number) => PlaybackAudioContextLike;
}

export interface MicMediaTrackLike {
  stop(): void;
}

export interface MicMediaStreamLike {
  getTracks(): readonly MicMediaTrackLike[];
}

export interface MicAudioConstraints {
  channelCount: number;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export interface MicGetUserMediaConstraints {
  audio: MicAudioConstraints;
}

export interface MicMediaDevicesLike {
  getUserMedia(constraints: MicGetUserMediaConstraints): Promise<MicMediaStreamLike>;
}

export interface CaptureAudioNodeLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface CaptureGainNodeLike extends CaptureAudioNodeLike {
  readonly gain: { value: number };
}

export interface CaptureWorkletPortLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
}

export interface CaptureWorkletNodeLike extends CaptureAudioNodeLike {
  readonly port: CaptureWorkletPortLike;
}

export interface CaptureAudioContextLike {
  readonly state?: string;
  readonly destination: unknown;
  readonly audioWorklet?: {
    addModule(moduleUrl: string): Promise<void>;
  };
  resume?(): Promise<void> | void;
  close(): Promise<void> | void;
  createMediaStreamSource(stream: MicMediaStreamLike): CaptureAudioNodeLike;
  createGain(): CaptureGainNodeLike;
}

export interface RealtimeMicCaptureOptions {
  onFrame: (pcm16: Int16Array, rms: number) => void;
  workletUrl?: string;
  mediaDevices?: MicMediaDevicesLike;
  createAudioContext?: (sampleRate: number) => CaptureAudioContextLike;
  createWorkletNode?: (ctx: CaptureAudioContextLike, name: string) => CaptureWorkletNodeLike;
}

export interface RealtimeMicCaptureHandle {
  setMuted(muted: boolean): void;
  stop(): void;
}

const MIC_CONSTRAINTS: MicGetUserMediaConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
};

function bytesToBinaryChunk(bytes: Uint8Array, start: number, end: number): string {
  let chunk = '';
  for (let i = start; i < end; i += 1) {
    chunk += String.fromCharCode(bytes[i]);
  }
  return chunk;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const end = Math.min(offset + BASE64_CHUNK_SIZE, bytes.length);
    binary += bytesToBinaryChunk(bytes, offset, end);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const trimmed = b64.trim();
  if (!trimmed) return new Uint8Array(0);
  const binary = atob(trimmed);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function linearToUlaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const clipped = Math.min(ULAW_CLIP, Math.abs(sample));
  const mag = clipped + ULAW_BIAS;
  const exponent = 31 - Math.clz32(mag >> 7);
  const mantissa = (mag >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function ulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const mag = (((mantissa << 3) + ULAW_BIAS) << exponent) - ULAW_BIAS;
  return sign ? -mag : mag;
}

function formatToBinaryFlag(format: RealtimeVoiceAudioFormat): number {
  return format === 'g711_ulaw_8khz' ? VOICE_FLAG_ULAW_8KHZ : VOICE_FLAG_PCM_24KHZ;
}

function parseBinaryFrameType(byte: number): VoiceBinaryFrameType | null {
  if (byte === VOICE_FRAME_CLIENT_AUDIO_IN) return VOICE_FRAME_CLIENT_AUDIO_IN;
  if (byte === VOICE_FRAME_SERVER_AUDIO_OUT) return VOICE_FRAME_SERVER_AUDIO_OUT;
  return null;
}

function parseBinaryFrameFormat(flag: number): RealtimeVoiceAudioFormat | null {
  if (flag === VOICE_FLAG_PCM_24KHZ) return 'pcm_24khz';
  if (flag === VOICE_FLAG_ULAW_8KHZ) return 'g711_ulaw_8khz';
  return null;
}

function toUint8Bytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

export function packVoiceBinaryFrame(
  payload: Uint8Array,
  format: RealtimeVoiceAudioFormat,
  seq: number,
  frameType: VoiceBinaryFrameType = VOICE_FRAME_CLIENT_AUDIO_IN,
): Uint8Array {
  const safeSeq = Number.isFinite(seq) ? seq >>> 0 : 0;
  const out = new Uint8Array(VOICE_BINARY_HEADER_BYTES + payload.byteLength);
  out[0] = frameType;
  out[1] = formatToBinaryFlag(format);
  out[2] = (safeSeq >>> 8) & 0xff;
  out[3] = safeSeq & 0xff;
  out.set(payload, VOICE_BINARY_HEADER_BYTES);
  return out;
}

export function unpackVoiceBinaryFrame(
  data: ArrayBuffer | Uint8Array,
): UnpackedVoiceBinaryFrame | null {
  const bytes = toUint8Bytes(data);
  if (bytes.byteLength < VOICE_BINARY_HEADER_BYTES) return null;
  const type = parseBinaryFrameType(bytes[0]);
  const format = parseBinaryFrameFormat(bytes[1]);
  if (!type || !format) return null;
  const seq = ((bytes[2] << 8) | bytes[3]) & 0xffff;
  return { type, format, seq, payload: bytes.subarray(VOICE_BINARY_HEADER_BYTES) };
}

function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function ulawBytesToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(new ArrayBuffer(bytes.length * 4));
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = ulawToLinear(bytes[i]) / 32768;
  }
  return out;
}

export function int16ToPcm16Bytes(samples: Int16Array): Uint8Array {
  if (samples.length === 0) return new Uint8Array(0);
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i], true);
  }
  return bytes;
}

export function encodePcm16ToUlawBytes(pcm24k: Int16Array): Uint8Array {
  const outLen = Math.floor(pcm24k.length / 3);
  if (outLen === 0) return new Uint8Array(0);
  const ulaw = new Uint8Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const base = i * 3;
    const avg = Math.round((pcm24k[base] + pcm24k[base + 1] + pcm24k[base + 2]) / 3);
    ulaw[i] = linearToUlaw(avg);
  }
  return ulaw;
}

export function encodeAudioFrameBytes(
  samples: Int16Array,
  format: RealtimeVoiceAudioFormat,
): Uint8Array {
  if (format === 'g711_ulaw_8khz') {
    return encodePcm16ToUlawBytes(samples);
  }
  return int16ToPcm16Bytes(samples);
}

export function decodeAudioBytesToFloat32(
  bytes: Uint8Array,
  format: RealtimeVoiceAudioFormat,
): { samples: Float32Array<ArrayBuffer>; sampleRate: number } {
  if (format === 'g711_ulaw_8khz') {
    return { samples: ulawBytesToFloat32(bytes), sampleRate: REALTIME_ULAW_SAMPLE_RATE };
  }
  return { samples: pcm16BytesToFloat32(bytes), sampleRate: REALTIME_PCM_SAMPLE_RATE };
}

export function pcm16Base64ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  return pcm16BytesToFloat32(base64ToBytes(b64));
}

export function int16ToBase64(samples: Int16Array): string {
  return bytesToBase64(int16ToPcm16Bytes(samples));
}

export function encodePcm16ToUlawBase64(pcm24k: Int16Array): string {
  return bytesToBase64(encodePcm16ToUlawBytes(pcm24k));
}

export function ulawBase64ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  return ulawBytesToFloat32(base64ToBytes(b64));
}

export function decodeAudioDeltaToFloat32(
  b64: string,
  format: RealtimeVoiceAudioFormat,
): { samples: Float32Array<ArrayBuffer>; sampleRate: number } {
  return decodeAudioBytesToFloat32(base64ToBytes(b64), format);
}

export function createSilentFrame(sampleCount = REALTIME_FRAME_SAMPLES): Int16Array {
  const safeCount = Number.isFinite(sampleCount) ? Math.max(0, Math.floor(sampleCount)) : 0;
  return new Int16Array(safeCount);
}

export function computeRmsLevel(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const norm = samples[i] / 32768;
    sumSq += norm * norm;
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

export function computeFloat32Rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (Number.isFinite(sample)) {
      sumSq += sample * sample;
    }
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

type BrowserAudioGlobal = {
  AudioContext?: new (options?: { sampleRate?: number }) => unknown;
  webkitAudioContext?: new (options?: { sampleRate?: number }) => unknown;
  AudioWorkletNode?: new (ctx: unknown, name: string) => unknown;
  navigator?: { mediaDevices?: MicMediaDevicesLike };
};

function getBrowserAudioGlobal(): BrowserAudioGlobal {
  return globalThis as unknown as BrowserAudioGlobal;
}

function resolveAudioContextCtor(): new (options?: { sampleRate?: number }) => unknown {
  const g = getBrowserAudioGlobal();
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) throw new Error('Web Audio API AudioContext is unavailable');
  return Ctor;
}

function instantiateAudioContext(
  Ctor: new (options?: { sampleRate?: number }) => unknown,
  sampleRate: number,
): unknown {
  try {
    return new Ctor({ sampleRate });
  } catch {
    return new Ctor();
  }
}

function createBrowserPlaybackContext(sampleRate: number): PlaybackAudioContextLike {
  return instantiateAudioContext(resolveAudioContextCtor(), sampleRate) as PlaybackAudioContextLike;
}

function createBrowserCaptureContext(sampleRate: number): CaptureAudioContextLike {
  return instantiateAudioContext(resolveAudioContextCtor(), sampleRate) as CaptureAudioContextLike;
}

function createBrowserWorkletNode(
  ctx: CaptureAudioContextLike,
  name: string,
): CaptureWorkletNodeLike {
  const Ctor = getBrowserAudioGlobal().AudioWorkletNode;
  if (!Ctor) throw new Error('AudioWorkletNode is unavailable in this browser');
  return new Ctor(ctx, name) as CaptureWorkletNodeLike;
}

function resolveMediaDevices(provided?: MicMediaDevicesLike): MicMediaDevicesLike {
  const mediaDevices = provided ?? getBrowserAudioGlobal().navigator?.mediaDevices;
  if (!mediaDevices) throw new Error('Microphone capture is unavailable in this environment');
  return mediaDevices;
}

function resumeContextIfSuspended(ctx: { state?: string; resume?(): Promise<void> | void }): void {
  if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
    void Promise.resolve(ctx.resume()).catch(() => undefined);
  }
}

function closeContextQuietly(ctx: { close(): Promise<void> | void } | null): void {
  if (!ctx) return;
  try {
    void Promise.resolve(ctx.close()).catch(() => undefined);
  } catch {
    // Ignore already-closed AudioContext errors.
  }
}

function disconnectAudioNodeQuietly(node: { disconnect(): void } | null): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Ignore already-disconnected audio nodes.
  }
}

function stopSourceQuietly(source: PlaybackBufferSourceLike): void {
  source.onended = null;
  try {
    source.stop();
  } catch {
    // Ignore InvalidStateError when source has already ended.
  }
  disconnectAudioNodeQuietly(source);
}

function tryStopSourceAt(source: PlaybackBufferSourceLike, when: number): boolean {
  try {
    source.stop(when);
    return true;
  } catch {
    disconnectAudioNodeQuietly(source);
    return false;
  }
}

function resolveNonNegativeSeconds(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

function normalizeMetaId(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function metaIdChanged(current: string, next: string): boolean {
  return next !== '' && next !== current;
}

function canFadeOutGain(
  gain: PlaybackGainNodeLike | null,
  fadeOutSec: number,
): gain is PlaybackGainNodeLike {
  if (!gain || fadeOutSec <= 0) return false;
  return typeof gain.gain.linearRampToValueAtTime === 'function';
}

function scheduleGainFadeOut(param: PlaybackAudioParamLike, now: number, fadeEnd: number): void {
  param.cancelScheduledValues?.(now);
  param.setValueAtTime?.(param.value, now);
  param.linearRampToValueAtTime?.(0, fadeEnd);
}

interface ScheduledSourceEntry {
  source: PlaybackBufferSourceLike;
  startAt: number;
  endAt: number;
}

interface PlaybackSegment {
  startAt: number;
  endAt: number;
}

interface RetireBatch {
  remaining: number;
}

function segmentPlayedSeconds(seg: PlaybackSegment, now: number): number {
  if (now <= seg.startAt) return 0;
  return Math.min(now, seg.endAt) - seg.startAt;
}

function sumPlayedSeconds(segments: readonly PlaybackSegment[], now: number): number {
  let total = 0;
  for (const seg of segments) {
    total += segmentPlayedSeconds(seg, now);
  }
  return total;
}

export class RealtimePlaybackQueue {
  private readonly defaultSampleRate: number;
  private readonly jitterLeadSec: number;
  private readonly fadeOutSec: number;
  private readonly onOutputRms?: (rms: number) => void;
  private readonly createAudioContext: (sampleRate: number) => PlaybackAudioContextLike;
  private ctx: PlaybackAudioContextLike | null = null;
  private outputGain: PlaybackGainNodeLike | null = null;
  private activeSources = new Set<ScheduledSourceEntry>();
  private retiringSources = new Set<PlaybackBufferSourceLike>();
  private retiringGains = new Set<PlaybackGainNodeLike>();
  private segments: PlaybackSegment[] = [];
  private activeResponseId = '';
  private activeItemId = '';
  private frozenPlayedMs = 0;
  private interrupted = false;
  private nextStartTime = 0;
  private disposed = false;

  constructor(options: RealtimePlaybackQueueOptions = {}) {
    this.defaultSampleRate = options.sampleRate ?? REALTIME_PCM_SAMPLE_RATE;
    this.jitterLeadSec = resolveNonNegativeSeconds(
      options.jitterLeadSec,
      DEFAULT_PLAYBACK_JITTER_LEAD_SEC,
    );
    this.fadeOutSec = resolveNonNegativeSeconds(
      options.fadeOutSec,
      DEFAULT_PLAYBACK_FADE_OUT_SEC,
    );
    this.onOutputRms = options.onOutputRms;
    this.createAudioContext = options.createAudioContext ?? createBrowserPlaybackContext;
  }

  warm(): void {
    if (this.disposed) return;
    this.ensureContext();
  }

  private ensureContext(): PlaybackAudioContextLike {
    if (!this.ctx) {
      this.ctx = this.createAudioContext(this.defaultSampleRate);
      this.nextStartTime = this.ctx.currentTime;
    }
    resumeContextIfSuspended(this.ctx);
    return this.ctx;
  }

  private ensureOutputTarget(ctx: PlaybackAudioContextLike): unknown {
    if (typeof ctx.createGain !== 'function') return ctx.destination;
    if (!this.outputGain) {
      const gain = ctx.createGain();
      gain.gain.value = 1;
      gain.connect(ctx.destination);
      this.outputGain = gain;
    }
    return this.outputGain;
  }

  private resolveStartTime(ctx: PlaybackAudioContextLike): number {
    if (this.nextStartTime > ctx.currentTime) {
      return this.nextStartTime;
    }
    return ctx.currentTime + this.jitterLeadSec;
  }

  private resetPlaybackTracking(responseId: string, itemId: string): void {
    this.segments = [];
    this.frozenPlayedMs = 0;
    this.interrupted = false;
    this.activeResponseId = responseId;
    this.activeItemId = itemId;
  }

  private syncChunkMeta(meta?: PlaybackChunkMeta): void {
    const nextResp = normalizeMetaId(meta?.responseId);
    const nextItem = normalizeMetaId(meta?.itemId);
    if (this.interrupted || metaIdChanged(this.activeResponseId, nextResp)) {
      this.resetPlaybackTracking(nextResp, nextItem);
      return;
    }
    if (metaIdChanged(this.activeItemId, nextItem)) {
      this.resetPlaybackTracking(this.activeResponseId, nextItem);
    }
  }

  private trackSource(entry: ScheduledSourceEntry): void {
    this.activeSources.add(entry);
    entry.source.onended = () => {
      this.activeSources.delete(entry);
    };
  }

  private scheduleBuffer(
    ctx: PlaybackAudioContextLike,
    samples: Float32Array,
    sampleRate: number,
    startAt: number,
    endAt: number,
  ): void {
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ensureOutputTarget(ctx));
    this.trackSource({ source, startAt, endAt });
    source.start(startAt);
  }

  enqueue(
    samples: Float32Array,
    sampleRate = this.defaultSampleRate,
    meta?: PlaybackChunkMeta,
  ): void {
    if (this.disposed || samples.length === 0 || sampleRate <= 0) return;
    const ctx = this.ensureContext();
    this.syncChunkMeta(meta);
    const startAt = this.resolveStartTime(ctx);
    const endAt = startAt + samples.length / sampleRate;
    this.scheduleBuffer(ctx, samples, sampleRate, startAt, endAt);
    this.nextStartTime = endAt;
    this.segments.push({ startAt, endAt });
    this.onOutputRms?.(computeFloat32Rms(samples));
  }

  private computePlayedMs(): number {
    if (this.disposed || !this.ctx) return 0;
    if (this.interrupted) return this.frozenPlayedMs;
    return Math.max(0, Math.round(sumPlayedSeconds(this.segments, this.ctx.currentTime) * 1000));
  }

  getPlayedMs(): number {
    return this.computePlayedMs();
  }

  getActiveResponseId(): string {
    return this.activeResponseId;
  }

  getActiveItemId(): string {
    return this.activeItemId;
  }

  private stopAllActiveSources(): void {
    for (const entry of this.activeSources) {
      stopSourceQuietly(entry.source);
    }
    this.activeSources.clear();
  }

  private finishRetiredSource(
    source: PlaybackBufferSourceLike,
    gain: PlaybackGainNodeLike,
    batch: RetireBatch,
  ): void {
    this.retiringSources.delete(source);
    disconnectAudioNodeQuietly(source);
    batch.remaining -= 1;
    if (batch.remaining <= 0) {
      this.retiringGains.delete(gain);
      disconnectAudioNodeQuietly(gain);
    }
  }

  private retireOneSource(
    entry: ScheduledSourceEntry,
    gain: PlaybackGainNodeLike,
    fadeEnd: number,
    batch: RetireBatch,
  ): void {
    if (entry.startAt >= fadeEnd) {
      stopSourceQuietly(entry.source);
      return;
    }
    batch.remaining += 1;
    this.retiringSources.add(entry.source);
    entry.source.onended = () => {
      this.finishRetiredSource(entry.source, gain, batch);
    };
    if (!tryStopSourceAt(entry.source, fadeEnd)) {
      entry.source.onended = null;
      this.finishRetiredSource(entry.source, gain, batch);
    }
  }

  private fadeOutAndDetachGain(ctx: PlaybackAudioContextLike, gain: PlaybackGainNodeLike): void {
    const now = ctx.currentTime;
    const fadeEnd = now + this.fadeOutSec;
    scheduleGainFadeOut(gain.gain, now, fadeEnd);
    this.outputGain = null;
    const batch: RetireBatch = { remaining: 0 };
    for (const entry of this.activeSources) {
      this.retireOneSource(entry, gain, fadeEnd, batch);
    }
    this.activeSources.clear();
    if (batch.remaining > 0) {
      this.retiringGains.add(gain);
      return;
    }
    disconnectAudioNodeQuietly(gain);
  }

  interrupt(): void {
    this.frozenPlayedMs = this.computePlayedMs();
    this.segments = [];
    this.interrupted = true;
    if (this.ctx && canFadeOutGain(this.outputGain, this.fadeOutSec)) {
      this.fadeOutAndDetachGain(this.ctx, this.outputGain);
    } else {
      this.stopAllActiveSources();
    }
    this.nextStartTime = this.ctx ? this.ctx.currentTime : 0;
    this.onOutputRms?.(0);
  }

  get bufferedSeconds(): number {
    if (this.disposed || !this.ctx) return 0;
    return Math.max(0, this.nextStartTime - this.ctx.currentTime);
  }

  private stopRetiringNodes(): void {
    for (const source of this.retiringSources) {
      stopSourceQuietly(source);
    }
    this.retiringSources.clear();
    for (const gain of this.retiringGains) {
      disconnectAudioNodeQuietly(gain);
    }
    this.retiringGains.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAllActiveSources();
    this.stopRetiringNodes();
    disconnectAudioNodeQuietly(this.outputGain);
    this.outputGain = null;
    this.resetPlaybackTracking('', '');
    this.nextStartTime = 0;
    this.onOutputRms?.(0);
    const ctx = this.ctx;
    this.ctx = null;
    closeContextQuietly(ctx);
  }
}

function isInt16Array(value: unknown): value is Int16Array {
  if (value instanceof Int16Array) return true;
  return Object.prototype.toString.call(value) === '[object Int16Array]';
}

function resolveFrameRms(rms: unknown, pcm16: Int16Array): number {
  return typeof rms === 'number' ? rms : computeRmsLevel(pcm16);
}

function forwardWorkletFrame(
  data: unknown,
  onFrame: (pcm16: Int16Array, rms: number) => void,
): void {
  if (typeof data !== 'object' || data === null) return;
  const payload = data as { pcm16?: unknown; rms?: unknown };
  if (!isInt16Array(payload.pcm16)) return;
  onFrame(payload.pcm16, resolveFrameRms(payload.rms, payload.pcm16));
}

function stopStreamTracks(stream: MicMediaStreamLike): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop failures during teardown.
    }
  }
}

function disconnectNodeQuietly(node: CaptureAudioNodeLike | null): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Ignore already-disconnected nodes.
  }
}

function postWorkletMessageQuietly(port: CaptureWorkletPortLike, message: unknown): void {
  try {
    port.postMessage(message);
  } catch {
    // Ignore closed worklet port errors during teardown.
  }
}

interface CaptureGraph {
  ctx: CaptureAudioContextLike;
  stream: MicMediaStreamLike;
  source: CaptureAudioNodeLike;
  worklet: CaptureWorkletNodeLike;
  silentGain: CaptureGainNodeLike;
}

interface ResolvedCaptureDeps {
  createAudioContext: (sampleRate: number) => CaptureAudioContextLike;
  createWorkletNode: (ctx: CaptureAudioContextLike, name: string) => CaptureWorkletNodeLike;
  workletUrl: string;
}

function resolveCaptureDeps(options: RealtimeMicCaptureOptions): ResolvedCaptureDeps {
  return {
    createAudioContext: options.createAudioContext ?? createBrowserCaptureContext,
    createWorkletNode: options.createWorkletNode ?? createBrowserWorkletNode,
    workletUrl: options.workletUrl ?? DEFAULT_CAPTURE_WORKLET_URL,
  };
}

function connectCaptureNodes(
  ctx: CaptureAudioContextLike,
  stream: MicMediaStreamLike,
  createWorklet: (ctx: CaptureAudioContextLike, name: string) => CaptureWorkletNodeLike,
  onFrame: (pcm16: Int16Array, rms: number) => void,
): CaptureGraph {
  const source = ctx.createMediaStreamSource(stream);
  const worklet = createWorklet(ctx, REALTIME_CAPTURE_PROCESSOR_NAME);
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;
  worklet.port.onmessage = (event) => {
    forwardWorkletFrame(event.data, onFrame);
  };
  source.connect(worklet);
  worklet.connect(silentGain);
  silentGain.connect(ctx.destination);
  return { ctx, stream, source, worklet, silentGain };
}

function requireAudioWorklet(ctx: CaptureAudioContextLike): { addModule(moduleUrl: string): Promise<void> } {
  if (!ctx.audioWorklet) {
    throw new Error('AudioWorklet is unavailable in this browser context');
  }
  return ctx.audioWorklet;
}

async function buildCaptureGraph(
  stream: MicMediaStreamLike,
  options: RealtimeMicCaptureOptions,
): Promise<CaptureGraph> {
  const deps = resolveCaptureDeps(options);
  const ctx = deps.createAudioContext(REALTIME_PCM_SAMPLE_RATE);
  try {
    resumeContextIfSuspended(ctx);
    await requireAudioWorklet(ctx).addModule(deps.workletUrl);
    return connectCaptureNodes(ctx, stream, deps.createWorkletNode, options.onFrame);
  } catch (err) {
    closeContextQuietly(ctx);
    throw err;
  }
}

function createMicCaptureHandle(graph: CaptureGraph): RealtimeMicCaptureHandle {
  let stopped = false;
  return {
    setMuted(muted: boolean): void {
      if (stopped) return;
      postWorkletMessageQuietly(graph.worklet.port, { type: 'mute', muted: Boolean(muted) });
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      postWorkletMessageQuietly(graph.worklet.port, { type: 'stop' });
      graph.worklet.port.onmessage = null;
      disconnectNodeQuietly(graph.source);
      disconnectNodeQuietly(graph.worklet);
      disconnectNodeQuietly(graph.silentGain);
      stopStreamTracks(graph.stream);
      closeContextQuietly(graph.ctx);
    },
  };
}

export async function startRealtimeMicCapture(
  options: RealtimeMicCaptureOptions,
): Promise<RealtimeMicCaptureHandle> {
  const mediaDevices = resolveMediaDevices(options.mediaDevices);
  const stream = await mediaDevices.getUserMedia(MIC_CONSTRAINTS);
  try {
    const graph = await buildCaptureGraph(stream, options);
    return createMicCaptureHandle(graph);
  } catch (err) {
    stopStreamTracks(stream);
    throw err;
  }
}
