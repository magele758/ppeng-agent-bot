/**
 * Browser & isomorphic audio codecs, gapless playback queue, and AudioWorklet
 * microphone capture for OpenAI Realtime GA / fish-realtime voice sessions.
 */
import type { RealtimeVoiceAudioFormat } from './realtime-voice.ts';

export const REALTIME_PCM_SAMPLE_RATE = 24000;
export const REALTIME_ULAW_SAMPLE_RATE = 8000;
export const REALTIME_FRAME_SAMPLES = 1920;

const DEFAULT_CAPTURE_WORKLET_URL = '/realtime-capture-worklet.js';
const REALTIME_CAPTURE_PROCESSOR_NAME = 'realtime-capture';
const BASE64_CHUNK_SIZE = 0x8000;
const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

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
}

export interface RealtimePlaybackQueueOptions {
  sampleRate?: number;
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

function bytesToBase64(bytes: Uint8Array): string {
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

export function pcm16Base64ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  const bytes = base64ToBytes(b64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function int16ToBase64(samples: Int16Array): string {
  if (samples.length === 0) return '';
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i], true);
  }
  return bytesToBase64(bytes);
}

export function encodePcm16ToUlawBase64(pcm24k: Int16Array): string {
  const outLen = Math.floor(pcm24k.length / 3);
  if (outLen === 0) return '';
  const ulaw = new Uint8Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const base = i * 3;
    const avg = Math.round((pcm24k[base] + pcm24k[base + 1] + pcm24k[base + 2]) / 3);
    ulaw[i] = linearToUlaw(avg);
  }
  return bytesToBase64(ulaw);
}

export function ulawBase64ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  const bytes = base64ToBytes(b64);
  const out = new Float32Array(new ArrayBuffer(bytes.length * 4));
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = ulawToLinear(bytes[i]) / 32768;
  }
  return out;
}

export function decodeAudioDeltaToFloat32(
  b64: string,
  format: RealtimeVoiceAudioFormat,
): { samples: Float32Array<ArrayBuffer>; sampleRate: number } {
  if (format === 'g711_ulaw_8khz') {
    return { samples: ulawBase64ToFloat32(b64), sampleRate: REALTIME_ULAW_SAMPLE_RATE };
  }
  return { samples: pcm16Base64ToFloat32(b64), sampleRate: REALTIME_PCM_SAMPLE_RATE };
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

function stopSourceQuietly(source: PlaybackBufferSourceLike): void {
  source.onended = null;
  try {
    source.stop();
  } catch {
    // Ignore InvalidStateError when source has already ended.
  }
  try {
    source.disconnect();
  } catch {
    // Ignore already-disconnected source nodes.
  }
}

export class RealtimePlaybackQueue {
  private readonly defaultSampleRate: number;
  private readonly createAudioContext: (sampleRate: number) => PlaybackAudioContextLike;
  private ctx: PlaybackAudioContextLike | null = null;
  private activeSources = new Set<PlaybackBufferSourceLike>();
  private nextStartTime = 0;
  private disposed = false;

  constructor(options: RealtimePlaybackQueueOptions = {}) {
    this.defaultSampleRate = options.sampleRate ?? REALTIME_PCM_SAMPLE_RATE;
    this.createAudioContext = options.createAudioContext ?? createBrowserPlaybackContext;
  }

  private ensureContext(): PlaybackAudioContextLike {
    if (!this.ctx) {
      this.ctx = this.createAudioContext(this.defaultSampleRate);
      this.nextStartTime = this.ctx.currentTime;
    }
    resumeContextIfSuspended(this.ctx);
    return this.ctx;
  }

  private trackSource(source: PlaybackBufferSourceLike): void {
    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
    };
  }

  enqueue(samples: Float32Array, sampleRate = this.defaultSampleRate): void {
    if (this.disposed || samples.length === 0 || sampleRate <= 0) return;
    const ctx = this.ensureContext();
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime, this.nextStartTime);
    this.nextStartTime = startAt + samples.length / sampleRate;
    this.trackSource(source);
    source.start(startAt);
  }

  interrupt(): void {
    for (const source of this.activeSources) {
      stopSourceQuietly(source);
    }
    this.activeSources.clear();
    this.nextStartTime = this.ctx ? this.ctx.currentTime : 0;
  }

  get bufferedSeconds(): number {
    if (this.disposed || !this.ctx) return 0;
    return Math.max(0, this.nextStartTime - this.ctx.currentTime);
  }

  dispose(): void {
    this.disposed = true;
    this.interrupt();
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
