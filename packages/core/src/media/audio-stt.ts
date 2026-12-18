import { addAbortListener } from 'node:events';

const VOICE_PCM_RATE = 24_000;
const STT_PCM_RATE = 16_000;
const PCM16_BYTES_PER_SAMPLE = 2;
const WAV_HEADER_BYTES = 44;
const DEFAULT_BUFFER_STT_TIMEOUT_MS = 6_000;
const MAX_BUFFER_STT_BYTES = 24 * 1024 * 1024;
const MAX_BUFFER_STT_RESPONSE_BYTES = 2 * 1024 * 1024;

// Shadow STT reads only these fields from the persisted media settings.
type AudioBufferMediaSettings = {
  sttBaseUrl?: string;
  sttApiKey?: string;
  sttModel?: string;
  sttLanguage?: string;
};

export interface TranscribeAudioBufferOptions {
  mimeType?: string;
  filename?: string;
  settings?: AudioBufferMediaSettings;
  fallbackProvider?: { baseUrl?: string; apiKey?: string; model?: string };
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface AudioBufferTranscriptResult {
  ok: boolean;
  text: string;
  error?: string;
}

function downsampleVoicePcm16(pcm: Buffer): Buffer {
  const sourceSamples = pcm.length / PCM16_BYTES_PER_SAMPLE;
  const targetSamples = Math.floor(sourceSamples * STT_PCM_RATE / VOICE_PCM_RATE);
  const samples = Buffer.allocUnsafe(targetSamples * PCM16_BYTES_PER_SAMPLE);
  for (let index = 0; index < targetSamples; index += 1) {
    const sourceIndex = index * VOICE_PCM_RATE / STT_PCM_RATE;
    const sourceOffset = Math.floor(sourceIndex) * PCM16_BYTES_PER_SAMPLE;
    const left = pcm.readInt16LE(sourceOffset);
    const sample = Number.isInteger(sourceIndex)
      ? left
      : Math.round((left + pcm.readInt16LE(sourceOffset + PCM16_BYTES_PER_SAMPLE)) / 2);
    samples.writeInt16LE(sample, index * PCM16_BYTES_PER_SAMPLE);
  }
  return samples;
}

/** Wrap mono signed little-endian PCM16. Requesting 16 kHz resamples the 24 kHz voice capture. */
export function encodePcm16ToWav(pcm: Buffer, sampleRate = VOICE_PCM_RATE): Buffer {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate * PCM16_BYTES_PER_SAMPLE > 0xffffffff) {
    throw new RangeError('Invalid WAV sample rate');
  }
  const wholeSamples = pcm.subarray(0, pcm.length - pcm.length % PCM16_BYTES_PER_SAMPLE);
  const samples = sampleRate === STT_PCM_RATE ? downsampleVoicePcm16(wholeSamples) : wholeSamples;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + samples.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16); // PCM format chunk size
  header.writeUInt16LE(1, 20); // PCM format tag
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * PCM16_BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(PCM16_BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(PCM16_BYTES_PER_SAMPLE * 8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

function audioBufferSttFailure(error: string): AudioBufferTranscriptResult {
  return { ok: false, text: '', error };
}

function audioBufferTranscriptionUrl(baseUrl: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/audio/transcriptions`;
    return url.href;
  } catch {
    return undefined;
  }
}

async function requestAudioBufferTranscript(
  url: string,
  apiKey: string,
  form: FormData,
  signal: AbortSignal,
  fetchFn: typeof fetch
): Promise<AudioBufferTranscriptResult> {
  const headers = { Authorization: `Bearer ${apiKey}` };
  const response = await fetchFn(url, { method: 'POST', headers, body: form, signal });
  if (signal.aborted || !response.ok) {
    void response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    return audioBufferSttFailure(`Audio transcription failed (HTTP ${response.status})`);
  }
  if (!response.body) return audioBufferSttFailure('Audio transcription response did not include text');
  const raw = await readAudioBufferTranscriptBody(response.body, signal);
  if (raw === undefined) return audioBufferSttFailure('Audio transcription response exceeds the size limit');
  const body = JSON.parse(raw) as { text?: unknown } | null;
  if (typeof body?.text !== 'string') return audioBufferSttFailure('Audio transcription response did not include text');
  return { ok: true, text: body.text.trim() };
}

async function readAudioBufferTranscriptBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): Promise<string | undefined> {
  const reader = body.getReader();
  const cancelRead = () => { void reader.cancel().catch(() => undefined); };
  const abortListener = addAbortListener(signal, cancelRead);
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return chunks.join('') + decoder.decode();
      totalBytes += chunk.value.byteLength;
      if (totalBytes > MAX_BUFFER_STT_RESPONSE_BYTES) return undefined;
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    abortListener[Symbol.dispose]();
    cancelRead();
    reader.releaseLock();
  }
}

/** Transcribe a call slice directly from memory without creating a media derivation. */
export async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  options: TranscribeAudioBufferOptions
): Promise<AudioBufferTranscriptResult> {
  let timeout: AbortSignal | undefined;
  let abortListener: Disposable | undefined;
  try {
    const { settings, fallbackProvider } = options;
    const configuredBaseUrl = settings?.sttBaseUrl?.trim();
    const url = audioBufferTranscriptionUrl(configuredBaseUrl || fallbackProvider?.baseUrl?.trim() || '');
    const settingsKey = settings?.sttApiKey?.trim();
    const apiKey = configuredBaseUrl ? settingsKey : fallbackProvider?.apiKey?.trim() || settingsKey;
    if (!url || !apiKey) return audioBufferSttFailure('Audio transcription service is not configured');
    if (audioBuffer.length > MAX_BUFFER_STT_BYTES) return audioBufferSttFailure('Audio exceeds the transcription upload limit');

    timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_BUFFER_STT_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();

    const form = new FormData();
    const audio = new Blob([Uint8Array.from(audioBuffer)], { type: options.mimeType ?? 'audio/wav' });
    form.append('file', audio, options.filename ?? 'audio.wav');
    form.append('model', settings?.sttModel?.trim() || fallbackProvider?.model?.trim() || 'whisper-1');
    form.append('response_format', 'json');
    const language = settings?.sttLanguage?.trim();
    if (language) form.append('language', language);

    const interrupted = new Promise<never>((_resolve, reject) => {
      abortListener = addAbortListener(signal, () => reject(signal.reason));
    });
    // Bound the fetch and body read even when an injected transport ignores its abort signal.
    return await Promise.race([
      interrupted,
      requestAudioBufferTranscript(url, apiKey, form, signal, options.fetchFn ?? fetch)
    ]);
  } catch (error) {
    if (options?.signal?.aborted) return audioBufferSttFailure('Audio transcription was cancelled');
    if (timeout?.aborted) return audioBufferSttFailure('Audio transcription timed out');
    if (error instanceof SyntaxError) return audioBufferSttFailure('Audio transcription response was not JSON');
    return audioBufferSttFailure('Audio transcription request failed');
  } finally {
    abortListener?.[Symbol.dispose]();
  }
}
