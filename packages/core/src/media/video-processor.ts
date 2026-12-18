import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeSpawnEnv } from '../sandbox/env-sanitizer.js';
import type { SqliteStateStore } from '../storage.js';
import { ingestImageAsset } from '../image-assets.js';
import {
  AudioSttNotConfiguredError,
  sttCacheFingerprint,
  transcribeAudioFile,
  type AudioSttEndpoint,
  type SttAvailabilitySettings
} from './audio-stt.js';
import { newMediaDerivationRecord } from './cache-port.js';
import type { MediaSettings } from './settings.js';
import type { AudioTranscriptDerivation, MediaDerivationRecord, VideoBundleDerivation, VideoKeyframeEntry } from './types.js';

/** Matches attachment derived-cache budget (2 GiB) without importing ingestion settings. */
export const VIDEO_DERIVATION_SESSION_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
/** Lossy extract cap. Matches the ffmpeg `-fs` limit and stays under the STT upload cap. */
export const VIDEO_AUDIO_EXTRACT_MAX_BYTES = 23_000_000;
const VIDEO_HEADER_BYTES = 64;
/**
 * Below this size a payload cannot name another local file. Playlist signatures
 * are still rejected. The in-repo runtime probe uses an 11-byte `video-bytes` fixture.
 */
const MIN_UNRECOGNIZED_CONTAINER_BYTES = 12;

export class VideoProcessorUnavailableError extends Error {
  constructor(detail?: string) {
    const why = detail ? `（${detail}）` : '';
    super(`本机缺少 ffmpeg 或 ffprobe${why}，无法抽取视频画面。请安装视频处理工具后再试。不会假定已经看过该视频。`);
    this.name = 'VideoProcessorUnavailableError';
  }
}

export class VideoContainerRejectedError extends Error {
  constructor() {
    super('拒绝处理该文件：它不是允许的视频容器，或是伪装成视频的播放列表。');
    this.name = 'VideoContainerRejectedError';
  }
}

export interface MediaExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type MediaExecBinary = (
  command: string,
  args: string[],
  opts?: { cwd?: string; signal?: AbortSignal }
) => Promise<MediaExecResult>;

export interface MediaToolProbe {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
}

export interface ProcessedVideo {
  derivation: VideoBundleDerivation;
  fromCache: boolean;
  record: MediaDerivationRecord;
}

export interface ProcessVideoInput {
  store: SqliteStateStore;
  stateDir: string;
  sessionId: string;
  filePath: string;
  fileName: string;
  sha256: string;
  settings: MediaSettings;
  fallbackSttEndpoint?: AudioSttEndpoint;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  execBinary?: MediaExecBinary;
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

interface ProbeJson {
  format?: { duration?: string | number };
  streams?: ProbeStream[];
}

interface ExtractedAudio {
  out: string;
  mimeType: string;
  fileName: string;
}

let probeCache: MediaToolProbe | undefined;

export function clearMediaToolProbeCache(): void {
  probeCache = undefined;
}

export function videoBundleVariantKey(
  settings: Pick<MediaSettings, 'videoMaxKeyframes' | 'videoExtractAudio'> & SttAvailabilitySettings,
  sessionId = '',
  fallbackEndpoint?: AudioSttEndpoint
): string {
  const frames = Math.max(1, Math.min(32, Math.floor(settings.videoMaxKeyframes)));
  const audio = settings.videoExtractAudio ? 1 : 0;
  const session = encodeURIComponent(sessionId);
  const stt = sttCacheFingerprint(settings, fallbackEndpoint);
  return `video:session=${session}:frames=${frames}:audio=${audio}:${stt}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}

/** Every ffmpeg/ffprobe child uses a sanitized environment. */
export function execMediaBinary(
  command: string,
  args: string[],
  opts?: { cwd?: string; signal?: AbortSignal }
): Promise<MediaExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts?.cwd,
      env: sanitizeSpawnEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const onAbort = () => child.kill('SIGKILL');
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutLen >= 2 * 1024 * 1024) return;
      const slice = chunk.subarray(0, 2 * 1024 * 1024 - stdoutLen);
      stdout.push(slice);
      stdoutLen += slice.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrLen >= 64 * 1024) return;
      const slice = chunk.subarray(0, 64 * 1024 - stderrLen);
      stderr.push(slice);
      stderrLen += slice.length;
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) =>
      finish(() =>
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(stdout, stdoutLen).toString('utf8'),
          stderr: Buffer.concat(stderr, stderrLen).toString('utf8')
        })
      )
    );
  });
}

async function commandWorks(exec: MediaExecBinary, command: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await exec(command, ['-version'], { signal });
    return result.code === 0;
  } catch {
    return false;
  }
}

export async function probeMediaTools(execBinary?: MediaExecBinary, signal?: AbortSignal): Promise<MediaToolProbe> {
  if (!execBinary && probeCache) return probeCache;
  const exec = execBinary ?? execMediaBinary;
  const probe = {
    ffmpegAvailable: await commandWorks(exec, 'ffmpeg', signal),
    ffprobeAvailable: await commandWorks(exec, 'ffprobe', signal)
  };
  if (!execBinary) probeCache = probe;
  return probe;
}

async function runTool(
  exec: MediaExecBinary,
  command: string,
  args: string[],
  signal?: AbortSignal
): Promise<MediaExecResult> {
  let result: MediaExecResult;
  try {
    result = await exec(command, args, { signal });
  } catch (error) {
    if (isEnoent(error)) throw new VideoProcessorUnavailableError(command);
    throw error;
  }
  if (result.code !== 0) throw new Error(`${command} exited ${result.code}: ${result.stderr.slice(0, 400)}`);
  return result;
}

function headerText(header: Buffer): string {
  let offset = 0;
  if (header.length >= 3 && header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf) offset = 3;
  return header.subarray(offset).toString('utf8');
}

export function isDangerousMediaHeader(header: Buffer): boolean {
  const text = headerText(header);
  if (/^(?:\uFEFF|\s)*(?:#EXTM3U\b|#EXTINF\b|#EXT-X-|ffconcat\b|<\?xml\b|<!DOCTYPE\b|<MPD\b|<playlist\b|\[playlist\]|(?:file|https?|data|concat|subfile|crypto):)/i.test(text)) {
    return true;
  }
  const folded = text.toLowerCase();
  return folded.includes('#extm3u')
    || folded.includes('ffconcat')
    || folded.includes('<?xml')
    || folded.includes('#ext-x-')
    || folded.includes('#extinf')
    || folded.includes('file://');
}

function isMpegTransportStream(header: Buffer): boolean {
  if (header.length < 4 || header[0] !== 0x47) return false;
  const rest = header.subarray(1, Math.min(header.length, 16));
  for (const byte of rest) {
    if (byte < 0x09 || byte > 0x7e) return true;
  }
  return false;
}

/** MP4/MOV/M4V, WebM/MKV, AVI, MPEG-PS, and MPEG-TS. Text playlists are not containers. */
export function hasVideoContainerMagic(header: Buffer): boolean {
  if (header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return true;
  }
  if (header.length >= 12 && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'AVI ') {
    return true;
  }
  if (header.length >= 8) {
    const box = header.toString('latin1', 4, 8);
    if (box === 'ftyp' || box === 'moov' || box === 'mdat') return true;
  }
  if (
    header.length >= 4 &&
    header[0] === 0x00 &&
    header[1] === 0x00 &&
    header[2] === 0x01 &&
    (header[3] === 0xba || header[3] === 0xb3 || header[3] === 0xb9)
  ) {
    return true;
  }
  return isMpegTransportStream(header);
}

function hasPlaylistPunctuation(header: Buffer): boolean {
  for (const byte of header) {
    if (byte === 0x23 || byte === 0x3c || byte === 0x3a) return true;
  }
  return false;
}

export function assertVideoContainerAllowed(header: Buffer): void {
  if (isDangerousMediaHeader(header)) throw new VideoContainerRejectedError();
  if (hasVideoContainerMagic(header)) return;
  if (header.length < MIN_UNRECOGNIZED_CONTAINER_BYTES && !hasPlaylistPunctuation(header)) return;
  throw new VideoContainerRejectedError();
}

async function readVideoHeader(filePath: string, fileName: string): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    throw new Error(`Cannot read video ${fileName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  try {
    const buf = Buffer.alloc(VIDEO_HEADER_BYTES);
    const { bytesRead } = await handle.read(buf, 0, VIDEO_HEADER_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function ffprobeArgs(filePath: string): string[] {
  return ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', filePath];
}

function ffmpegStillArgs(filePath: string, ss: string, outPath: string): string[] {
  return ['-y', '-protocol_whitelist', 'file', '-ss', ss, '-i', filePath, '-frames:v', '1', outPath];
}

function audioExtractAttempts(filePath: string, work: string): Array<ExtractedAudio & { args: string[] }> {
  const mp3 = join(work, 'audio.mp3');
  const wav = join(work, 'audio.wav');
  const prefix = ['-y', '-protocol_whitelist', 'file', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000'];
  const cap = String(VIDEO_AUDIO_EXTRACT_MAX_BYTES);
  return [
    { args: [...prefix, '-c:a', 'libmp3lame', '-b:a', '32k', '-fs', cap, '-t', '3600', mp3], out: mp3, mimeType: 'audio/mpeg', fileName: 'audio.mp3' },
    { args: [...prefix, '-f', 'mp3', '-fs', cap, '-t', '3600', mp3], out: mp3, mimeType: 'audio/mpeg', fileName: 'audio.mp3' },
    { args: [...prefix, '-acodec', 'pcm_s16le', '-t', '600', '-fs', cap, wav], out: wav, mimeType: 'audio/wav', fileName: 'audio.wav' }
  ];
}

function keyframeTimes(durationMs: number | undefined, count: number): number[] {
  const n = Math.max(1, count);
  if (!durationMs || durationMs <= 0) return Array.from({ length: n }, (_, index) => index);
  const last = Math.max(0, durationMs / 1000 - 0.05);
  if (n === 1) return [Number(Math.min(last, durationMs / 2000).toFixed(3))];
  return Array.from({ length: n }, (_, index) => Number(((last * index) / (n - 1)).toFixed(3)));
}

function readProbe(stdout: string): { durationMs?: number; width?: number; height?: number; hasAudio: boolean; codec?: string } {
  let parsed: ProbeJson;
  try {
    parsed = JSON.parse(stdout) as ProbeJson;
  } catch {
    throw new Error('ffprobe did not return JSON');
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  if (!video) throw new Error('ffprobe found no video stream');
  const duration = Number(parsed.format?.duration);
  const width = Number(video.width);
  const height = Number(video.height);
  return {
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : undefined,
    width: Number.isFinite(width) && width > 0 ? width : undefined,
    height: Number.isFinite(height) && height > 0 ? height : undefined,
    hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
    codec: typeof video.codec_name === 'string' ? video.codec_name : undefined
  };
}

function readBundle(record: MediaDerivationRecord): VideoBundleDerivation | undefined {
  try {
    const parsed = JSON.parse(record.payloadJson) as VideoBundleDerivation;
    if (!parsed || !Array.isArray(parsed.keyframes)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function ingestFrame(
  input: ProcessVideoInput,
  pngPath: string,
  derivedFromIds: string[]
): Promise<{ id: string; sizeBytes: number }> {
  const buffer = await readFile(pngPath);
  const asset = await ingestImageAsset(input.store, input.stateDir, {
    sessionId: input.sessionId,
    buffer,
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds
  });
  return { id: asset.id, sizeBytes: buffer.length };
}

async function extractBoundedAudio(
  input: ProcessVideoInput,
  exec: MediaExecBinary,
  work: string
): Promise<ExtractedAudio> {
  let lastStderr = '';
  for (const attempt of audioExtractAttempts(input.filePath, work)) {
    throwIfAborted(input.signal);
    let result: MediaExecResult;
    try {
      result = await exec('ffmpeg', attempt.args, { signal: input.signal });
    } catch (error) {
      if (isEnoent(error)) throw new VideoProcessorUnavailableError('ffmpeg');
      throw error;
    }
    if (result.code !== 0) {
      lastStderr = result.stderr;
      continue;
    }
    const info = await stat(attempt.out).catch(() => undefined);
    if (!info || info.size <= 0) continue;
    if (info.size > VIDEO_AUDIO_EXTRACT_MAX_BYTES) {
      throw new Error(
        `Extracted audio is ${info.size} bytes and exceeds the ${VIDEO_AUDIO_EXTRACT_MAX_BYTES}-byte cap`
      );
    }
    return { out: attempt.out, mimeType: attempt.mimeType, fileName: attempt.fileName };
  }
  throw new Error(`ffmpeg audio extract failed: ${lastStderr.slice(0, 200)}`);
}

async function transcribeTrack(
  input: ProcessVideoInput,
  exec: MediaExecBinary,
  work: string
): Promise<{ transcript?: AudioTranscriptDerivation; notice?: string }> {
  const extracted = await extractBoundedAudio(input, exec, work);
  const bytes = await readFile(extracted.out);
  try {
    const result = await transcribeAudioFile({
      store: input.store,
      filePath: extracted.out,
      mimeType: extracted.mimeType,
      fileName: extracted.fileName,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      settings: input.settings,
      fallbackEndpoint: input.fallbackSttEndpoint,
      fetchImpl: input.fetchImpl,
      signal: input.signal,
      sessionId: input.sessionId
    });
    return { transcript: result.derivation };
  } catch (error) {
    if (error instanceof AudioSttNotConfiguredError) return { notice: error.message };
    throw error;
  }
}

export async function processVideoForFallback(input: ProcessVideoInput): Promise<ProcessedVideo> {
  throwIfAborted(input.signal);
  const variantKey = videoBundleVariantKey(input.settings, input.sessionId, input.fallbackSttEndpoint);
  const cached = input.store.getMediaDerivation(input.sha256, 'video_bundle', variantKey);
  const cachedBundle = cached ? readBundle(cached) : undefined;
  if (cached && cachedBundle) return { derivation: cachedBundle, fromCache: true, record: cached };

  const header = await readVideoHeader(input.filePath, input.fileName);
  assertVideoContainerAllowed(header);

  const tools = await probeMediaTools(input.execBinary, input.signal);
  if (!tools.ffmpegAvailable || !tools.ffprobeAvailable) {
    throw new VideoProcessorUnavailableError(
      `ffmpeg=${tools.ffmpegAvailable ? 'yes' : 'no'}, ffprobe=${tools.ffprobeAvailable ? 'yes' : 'no'}`
    );
  }
  const exec = input.execBinary ?? execMediaBinary;
  await mkdir(join(input.stateDir, 'media-cache'), { recursive: true });
  const work = await mkdtemp(join(input.stateDir, 'media-cache', 'work-'));
  try {
    const probed = await runTool(exec, 'ffprobe', ffprobeArgs(input.filePath), input.signal);
    const meta = readProbe(probed.stdout);
    const posterPath = join(work, 'poster.png');
    await runTool(exec, 'ffmpeg', ffmpegStillArgs(input.filePath, '0', posterPath), input.signal);
    const poster = await ingestFrame(input, posterPath, []);
    let derivedBytes = poster.sizeBytes;
    const frameCount = Math.max(1, Math.min(32, Math.floor(input.settings.videoMaxKeyframes)));
    const keyframes: VideoKeyframeEntry[] = [];
    for (const tSec of keyframeTimes(meta.durationMs, frameCount)) {
      throwIfAborted(input.signal);
      const framePath = join(work, `frame-${keyframes.length}.png`);
      await runTool(exec, 'ffmpeg', ffmpegStillArgs(input.filePath, tSec.toFixed(3), framePath), input.signal);
      const frame = await ingestFrame(input, framePath, [poster.id]);
      derivedBytes += frame.sizeBytes;
      keyframes.push({ tSec, imageAssetId: frame.id });
    }
    const audio = meta.hasAudio && input.settings.videoExtractAudio
      ? await transcribeTrack(input, exec, work)
      : {};
    const derivation: VideoBundleDerivation = {
      durationMs: meta.durationMs,
      width: meta.width,
      height: meta.height,
      hasAudio: meta.hasAudio,
      codec: meta.codec,
      posterImageAssetId: poster.id,
      keyframes,
      transcript: audio.transcript,
      notice: audio.notice
    };
    const record = input.store.upsertMediaDerivation(
      newMediaDerivationRecord({
        sessionId: input.sessionId,
        sha256: input.sha256,
        kind: 'video_bundle',
        variantKey,
        payloadJson: JSON.stringify(derivation),
        sizeBytes: derivedBytes
      })
    );
    input.store.evictMediaDerivationsForSession(input.sessionId, VIDEO_DERIVATION_SESSION_BUDGET_BYTES, input.stateDir);
    const stored = input.store.getMediaDerivation(input.sha256, 'video_bundle', variantKey) ?? record;
    return { derivation, fromCache: false, record: stored };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
