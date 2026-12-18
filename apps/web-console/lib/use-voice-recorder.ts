import { useEffect, useRef, useSyncExternalStore } from 'react';

export const RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
] as const;

export type VoiceRecorderErrorCode = 'mic_unavailable';

export interface VoiceRecorderSnapshot {
  recording: boolean;
  elapsedMs: number;
  error: VoiceRecorderErrorCode | null;
}

export interface VoiceRecorderHandle extends VoiceRecorderSnapshot {
  supported: boolean;
  start: () => Promise<void>;
  stop: () => Promise<File | null>;
  cancel: () => void;
}

export interface RecorderStream {
  getTracks(): Array<{ stop(): void }>;
}

export interface RecorderLike {
  readonly state: string;
  start(): void;
  stop(): void;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
}

export interface VoiceRecorderHost {
  supported: boolean;
  isTypeSupported(mime: string): boolean;
  getUserMedia(): Promise<RecorderStream>;
  createRecorder(stream: RecorderStream, mime: string): RecorderLike;
  now(): number;
  schedule(tick: () => void): () => void;
}

export interface VoiceRecorderController {
  supported: boolean;
  getState: () => VoiceRecorderSnapshot;
  subscribe: (listener: () => void) => () => void;
  start: () => Promise<void>;
  stop: () => Promise<File | null>;
  cancel: () => void;
}

export function pickRecorderMimeType(isTypeSupported: (mime: string) => boolean): string {
  for (const mime of RECORDER_MIME_CANDIDATES) {
    if (isTypeSupported(mime)) return mime;
  }
  return '';
}

export function voiceFileExt(mime: string): string {
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('ogg')) return 'ogg';
  return 'webm';
}

export function voiceNoteFile(chunks: Blob[], mime: string, now: number): File {
  const type = mime || 'audio/webm';
  return new File(chunks, `voice-note-${now}.${voiceFileExt(type)}`, { type });
}

export function voiceRecorderSupported(): boolean {
  if (typeof MediaRecorder === 'undefined') return false;
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
}

export function browserIsTypeSupported(mime: string): boolean {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return false;
  return MediaRecorder.isTypeSupported(mime);
}

export function bindMediaRecorder(recorder: MediaRecorder): RecorderLike {
  const bound: RecorderLike = {
    get state() { return recorder.state; },
    start() { recorder.start(); },
    stop() { recorder.stop(); },
    ondataavailable: null,
    onstop: null,
  };
  recorder.ondataavailable = (event) => {
    bound.ondataavailable?.(event);
  };
  recorder.onstop = () => {
    bound.onstop?.();
  };
  return bound;
}

function requestMic(): Promise<RecorderStream> {
  return navigator.mediaDevices.getUserMedia({ audio: true });
}

function createBrowserRecorder(stream: RecorderStream, mime: string): RecorderLike {
  return bindMediaRecorder(new MediaRecorder(stream as MediaStream, { mimeType: mime }));
}

function scheduleElapsed(tick: () => void): () => void {
  const id = setInterval(tick, 200);
  return () => clearInterval(id);
}

export function browserVoiceHost(): VoiceRecorderHost {
  return {
    supported: voiceRecorderSupported(),
    isTypeSupported: browserIsTypeSupported,
    getUserMedia: requestMic,
    createRecorder: createBrowserRecorder,
    now: () => Date.now(),
    schedule: scheduleElapsed,
  };
}

function pushChunk(chunks: Blob[], data: Blob): void {
  if (data.size > 0) chunks.push(data);
}

function releaseStream(current: RecorderStream | null): void {
  if (!current) return;
  for (const track of current.getTracks()) track.stop();
}

export function createVoiceRecorder(host: VoiceRecorderHost): VoiceRecorderController {
  let recording = false;
  let elapsedMs = 0;
  let error: VoiceRecorderErrorCode | null = null;
  let chunks: Blob[] = [];
  let recorder: RecorderLike | null = null;
  let stream: RecorderStream | null = null;
  let stopTimer: (() => void) | null = null;
  let mime = '';
  let opening = false;
  let generation = 0;
  let snapshot: VoiceRecorderSnapshot = { recording, elapsedMs, error };
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function touch(): void {
    snapshot = { recording, elapsedMs, error };
    emit();
  }

  function discardStop(): void {
    if (stopTimer) stopTimer();
    stopTimer = null;
    releaseStream(stream);
    stream = null;
    recorder = null;
    recording = false;
    elapsedMs = 0;
    touch();
  }

  function failStart(): void {
    error = 'mic_unavailable';
    discardStop();
  }

  function failStartUnlessCancelled(token: number): void {
    if (token !== generation) return;
    failStart();
  }

  function armTimer(startedAt: number): void {
    if (stopTimer) stopTimer();
    stopTimer = host.schedule(() => {
      elapsedMs = host.now() - startedAt;
      touch();
    });
  }

  async function openRecorder(chosen: string): Promise<void> {
    const token = generation;
    const opened = await host.getUserMedia();
    if (token !== generation) {
      releaseStream(opened);
      return;
    }
    stream = opened;
    mime = chosen;
    chunks = [];
    recorder = host.createRecorder(stream, chosen);
    recorder.ondataavailable = (event) => pushChunk(chunks, event.data);
    recorder.start();
    recording = true;
    elapsedMs = 0;
    error = null;
    armTimer(host.now());
    touch();
  }

  function takeFile(): File {
    const file = voiceNoteFile(chunks, mime, host.now());
    chunks = [];
    discardStop();
    return file;
  }

  function haltRecorder(): void {
    const current = recorder;
    recorder = null;
    if (!current || current.state === 'inactive') return;
    current.onstop = null;
    current.stop();
  }

  async function start(): Promise<void> {
    const token = generation;
    if (recording || opening) return;
    opening = true;
    error = null;
    try {
      const chosen = pickRecorderMimeType(host.isTypeSupported);
      if (!chosen) {
        failStart();
        return;
      }
      await openRecorder(chosen);
    } catch {
      failStartUnlessCancelled(token);
    } finally {
      opening = false;
    }
  }

  function stop(): Promise<File | null> {
    const current = recorder;
    const token = generation;
    if (!recording || !current || current.state === 'inactive') return Promise.resolve(null);
    return new Promise((resolve) => {
      current.onstop = () => resolve(token === generation ? takeFile() : null);
      current.stop();
    });
  }

  function cancel(): void {
    generation += 1;
    chunks = [];
    haltRecorder();
    discardStop();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { supported: host.supported, getState: () => snapshot, subscribe, start, stop, cancel };
}

export function useVoiceRecorder(): VoiceRecorderHandle {
  const controller = useRef<VoiceRecorderController | null>(null);
  if (!controller.current) controller.current = createVoiceRecorder(browserVoiceHost());
  const active = controller.current;
  const snapshot = useSyncExternalStore(active.subscribe, active.getState, active.getState);
  useEffect(() => () => active.cancel(), [active]);
  return {
    supported: active.supported,
    recording: snapshot.recording,
    elapsedMs: snapshot.elapsedMs,
    error: snapshot.error,
    start: active.start,
    stop: active.stop,
    cancel: active.cancel,
  };
}
