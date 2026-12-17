import { api } from './api.ts';

/**
 * Browser-side mirror types and HTTP API helpers for OpenAI Realtime GA /
 * fish-realtime full-duplex voice calls. Mirrors `packages/core/src/realtime-voice/types.ts`.
 */

export type RealtimeVoiceAudioFormat = 'pcm_24khz' | 'g711_ulaw_8khz';

export interface RealtimeVoiceSettings {
  enabled: boolean;
  /** WebSocket endpoint, e.g. ws://relay.example.test:8795/v1/realtime */
  endpointUrl: string;
  /** Optional custom default voice-call system instructions */
  instructions: string;
  /** Negotiated OpenAI Realtime GA wire audio format */
  audioFormat: RealtimeVoiceAudioFormat;
  /** Expose authorized read-only session tools to the realtime model */
  enableTools: boolean;
  /** Persist completed assistant voice replies to session transcript */
  persistTranscript: boolean;
  /** Human-readable voice profile label displayed in UI (e.g. Lydia) */
  voiceLabel: string;
}

export interface RealtimeVoiceWireFormat {
  type: 'audio/pcm' | 'audio/pcmu';
  rate?: number;
}

export interface RealtimeVoiceHealthResult {
  ok: boolean;
  healthUrl: string;
  sessions?: number;
  capacity?: number;
  latencyMs: number;
  error?: string;
}

export type RealtimeVoiceCallPhase =
  | 'connecting'
  | 'ready'
  | 'listening'
  | 'speaking'
  | 'tool_running'
  | 'closed'
  | 'error';

export type RealtimeVoiceSseEvent =
  | { type: 'voice_state'; callId: string; phase: RealtimeVoiceCallPhase; detail?: string }
  | { type: 'audio_delta'; callId: string; responseId: string; itemId: string; delta: string; audioFormat: RealtimeVoiceAudioFormat }
  | { type: 'transcript_delta'; callId: string; responseId: string; itemId: string; delta: string }
  | { type: 'transcript_done'; callId: string; responseId: string; itemId: string; transcript: string; persisted?: boolean }
  | { type: 'speech_started'; callId: string; audioStartMs: number }
  | { type: 'speech_stopped'; callId: string; audioEndMs: number }
  | { type: 'tool_call'; callId: string; toolCallId: string; name: string; status: 'running' | 'done' | 'error'; summary?: string }
  | { type: 'response_done'; callId: string; responseId: string; status: string; reason?: string }
  | { type: 'error'; callId: string; message: string };

export interface RealtimeVoiceSettingsResponse {
  settings: RealtimeVoiceSettings;
  defaults: RealtimeVoiceSettings;
  healthUrl: string;
}

export interface RealtimeVoiceStartCallBody {
  instructions?: string;
  voiceLabel?: string;
}

export interface RealtimeVoiceStartCallResult {
  callId: string;
  sessionId: string;
  audioFormat: RealtimeVoiceAudioFormat;
  voiceLabel: string;
}

export type RealtimeVoiceControlAction = 'cancel' | 'greet' | 'prompt';

export interface RealtimeVoiceControlBody {
  action: RealtimeVoiceControlAction;
  text?: string;
}

export const DEFAULT_REALTIME_VOICE_SETTINGS: RealtimeVoiceSettings = {
  enabled: false,
  endpointUrl: '',
  instructions: '',
  audioFormat: 'pcm_24khz',
  enableTools: true,
  persistTranscript: true,
  voiceLabel: 'Lydia (audio-book / Koto)',
};

function sessionVoiceBase(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/realtime-voice`;
}

function callVoicePath(sessionId: string, callId: string, suffix = ''): string {
  return `${sessionVoiceBase(sessionId)}/${encodeURIComponent(callId)}${suffix}`;
}

function jsonInit(method: 'POST' | 'PATCH', payload: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  };
}

function parseErrorField(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed?.error === 'string' ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

async function readFetchError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  const msg = parseErrorField(text);
  return msg || `HTTP ${res.status}`;
}

export async function fetchRealtimeVoiceSettings(): Promise<RealtimeVoiceSettingsResponse> {
  return (await api('/api/realtime-voice/settings')) as RealtimeVoiceSettingsResponse;
}

export async function saveRealtimeVoiceSettings(
  patch: Partial<RealtimeVoiceSettings>,
): Promise<RealtimeVoiceSettingsResponse> {
  return (await api('/api/realtime-voice/settings', jsonInit('PATCH', patch))) as RealtimeVoiceSettingsResponse;
}

export async function fetchRealtimeVoiceHealth(): Promise<RealtimeVoiceHealthResult> {
  const res = (await api('/api/realtime-voice/health', { cache: 'no-store' })) as {
    health: RealtimeVoiceHealthResult;
  };
  return res.health;
}

export async function probeRealtimeVoiceEndpoint(endpointUrl?: string): Promise<RealtimeVoiceHealthResult> {
  const payload = endpointUrl === undefined ? {} : { endpointUrl };
  const res = (await api('/api/realtime-voice/probe', jsonInit('POST', payload))) as {
    health: RealtimeVoiceHealthResult;
  };
  return res.health;
}

export async function startRealtimeVoiceCall(
  sessionId: string,
  body?: RealtimeVoiceStartCallBody,
): Promise<RealtimeVoiceStartCallResult> {
  return (await api(
    `${sessionVoiceBase(sessionId)}/start`,
    jsonInit('POST', body ?? {}),
  )) as RealtimeVoiceStartCallResult;
}

export function realtimeVoiceEventsUrl(sessionId: string, callId: string): string {
  return callVoicePath(sessionId, callId, '/events');
}

export async function sendRealtimeVoiceAudio(
  sessionId: string,
  callId: string,
  audio: string,
): Promise<void> {
  const res = await fetch(callVoicePath(sessionId, callId, '/audio'), jsonInit('POST', { audio }));
  if (!res.ok) {
    throw new Error(await readFetchError(res));
  }
}

export async function sendRealtimeVoiceControl(
  sessionId: string,
  callId: string,
  body: RealtimeVoiceControlBody,
): Promise<void> {
  await api(callVoicePath(sessionId, callId, '/control'), jsonInit('POST', body));
}

export async function stopRealtimeVoiceCall(sessionId: string, callId: string): Promise<void> {
  await api(callVoicePath(sessionId, callId), { method: 'DELETE', keepalive: true });
}
