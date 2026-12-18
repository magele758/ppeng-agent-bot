import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeSpawnEnv } from '../sandbox/env-sanitizer.js';
import type { SqliteStateStore } from '../storage.js';
import { ingestImageAsset } from '../image-assets.js';
import { AudioSttNotConfiguredError, transcribeAudioFile, type AudioSttEndpoint } from './audio-stt.js';
import { newMediaDerivationRecord } from './cache-port.js';
import type { MediaSettings } from './settings.js';
import type { AudioTranscriptDerivation, MediaDerivationRecord, VideoBundleDerivation, VideoKeyframeEntry } from './types.js';

/** Matches attachment derived-cache budget (2 GiB) without importing ingestion settings. */
export const VIDEO_DERIVATION_SESSION_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;

export class VideoProcessorUnavailableError extends Error {
  constructor(detail?: string) {
    const why = detail ? `（${detail}）` : '';
    super(`本机缺少 ffmpeg 或 ffprobe${why}，无法抽取视频画面。请安装视频处理工具后再试。不会假定已经看过该视频。`);
    this.name = 'VideoProcessorUnavailableError';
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

let probeCache: MediaToolProbe | undefined;

export function clearMediaToolProbeCache(): void {
  probeCache = undefined;
}

export function videoBundleVariantKey(settings: Pick<MediaSettings, 'videoMaxKeyframes' | 'videoExtractAudio'>): string {
  const frames = Math.max(1, Math.min(32, Math.floor(settings.videoMaxKeyframes)));
  return `video:frames=${frames}:audio=${settings.videoExtractAudio ? 1 : 0}`;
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
): Promise<string> {
  const buffer = await readFile(pngPath);
  const asset = await ingestImageAsset(input.store, input.stateDir, {
    sessionId: input.sessionId,
    buffer,
    mimeType: 'image/png',
    sourceType: 'derived',
    derivedFromIds
  });
  return asset.id;
}

async function transcribeTrack(
  input: ProcessVideoInput,
  wavPath: string,
  exec: MediaExecBinary
): Promise<{ transcript?: AudioTranscriptDerivation; notice?: string }> {
  await runTool(exec, 'ffmpeg', ['-y', '-i', input.filePath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', wavPath], input.signal);
  const wav = await readFile(wavPath);
  try {
    const result = await transcribeAudioFile({
      store: input.store,
      filePath: wavPath,
      mimeType: 'audio/wav',
      fileName: 'audio.wav',
      sha256: createHash('sha256').update(wav).digest('hex'),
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
  const variantKey = videoBundleVariantKey(input.settings);
  const cached = input.store.getMediaDerivation(input.sha256, 'video_bundle', variantKey);
  const cachedBundle = cached ? readBundle(cached) : undefined;
  if (cached && cachedBundle) return { derivation: cachedBundle, fromCache: true, record: cached };

  const tools = await probeMediaTools(input.execBinary, input.signal);
  if (!tools.ffmpegAvailable || !tools.ffprobeAvailable) {
    throw new VideoProcessorUnavailableError(
      `ffmpeg=${tools.ffmpegAvailable ? 'yes' : 'no'}, ffprobe=${tools.ffprobeAvailable ? 'yes' : 'no'}`
    );
  }
  const exec = input.execBinary ?? execMediaBinary;
  const fileStat = await stat(input.filePath).catch((error: unknown) => {
    throw new Error(`Cannot read video ${input.fileName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  await mkdir(join(input.stateDir, 'media-cache'), { recursive: true });
  const work = await mkdtemp(join(input.stateDir, 'media-cache', 'work-'));
  try {
    const probed = await runTool(
      exec,
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input.filePath],
      input.signal
    );
    const meta = readProbe(probed.stdout);
    const posterPath = join(work, 'poster.png');
    await runTool(exec, 'ffmpeg', ['-y', '-ss', '0', '-i', input.filePath, '-frames:v', '1', posterPath], input.signal);
    const posterImageAssetId = await ingestFrame(input, posterPath, []);
    const frameCount = Math.max(1, Math.min(32, Math.floor(input.settings.videoMaxKeyframes)));
    const keyframes: VideoKeyframeEntry[] = [];
    for (const tSec of keyframeTimes(meta.durationMs, frameCount)) {
      throwIfAborted(input.signal);
      const framePath = join(work, `frame-${keyframes.length}.png`);
      await runTool(
        exec,
        'ffmpeg',
        ['-y', '-ss', tSec.toFixed(3), '-i', input.filePath, '-frames:v', '1', framePath],
        input.signal
      );
      const imageAssetId = await ingestFrame(input, framePath, [posterImageAssetId]);
      keyframes.push({ tSec, imageAssetId });
    }
    const audio = meta.hasAudio && input.settings.videoExtractAudio
      ? await transcribeTrack(input, join(work, 'audio.wav'), exec)
      : {};
    const derivation: VideoBundleDerivation = {
      durationMs: meta.durationMs,
      width: meta.width,
      height: meta.height,
      hasAudio: meta.hasAudio,
      codec: meta.codec,
      posterImageAssetId,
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
        sizeBytes: fileStat.size
      })
    );
    input.store.evictMediaDerivationsForSession(input.sessionId, VIDEO_DERIVATION_SESSION_BUDGET_BYTES, input.stateDir);
    const stored = input.store.getMediaDerivation(input.sha256, 'video_bundle', variantKey) ?? record;
    return { derivation, fromCache: false, record: stored };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
