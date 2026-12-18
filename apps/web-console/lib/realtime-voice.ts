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
  /** Enable non-blocking shadow user STT to backfill user speech into the session feed (default true) */
  enableUserStt?: boolean;
  /** Enable dual-brain background goal orchestration meta-tools & proactive announcements (default true) */
  enableDualBrain?: boolean;
  /** Prefer full-duplex binary WebSocket transport with automatic HTTP/SSE fallback (default true) */
  enableWsTransport?: boolean;
}

export interface RealtimeVoiceAgentOptions {
  enableUserStt: boolean;
  enableDualBrain: boolean;
  enableWsTransport: boolean;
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

export type VoiceToolTier =
  | 'L0_readonly'
  | 'L1_controlled_edit'
  | 'L2_approval'
  | 'L3_delegate';

export type VoiceAnnouncementPriority =
  | 'approval'
  | 'terminal'
  | 'pending_review'
  | 'milestone';

export type VoiceAnnouncementStatus =
  | 'queued'
  | 'accepted'
  | 'playing'
  | 'played'
  | 'dropped'
  | 'interrupted';

export interface RealtimeVoiceWsTicket {
  callId: string;
  ticket: string;
  wsUrl: string;
  expiresAt: string;
  transport: 'ws' | 'http_sse';
}

export type RealtimeVoiceSseEvent =
  | { type: 'voice_state'; callId: string; phase: RealtimeVoiceCallPhase; detail?: string }
  | { type: 'audio_delta'; callId: string; responseId: string; itemId: string; delta: string; audioFormat: RealtimeVoiceAudioFormat }
  | { type: 'audio_meta'; callId?: string; responseId: string; itemId: string }
  | { type: 'transcript_delta'; callId: string; responseId: string; itemId: string; delta: string }
  | { type: 'transcript_done'; callId: string; responseId: string; itemId: string; transcript: string; persisted?: boolean; interrupted?: boolean; truncated?: boolean }
  | { type: 'user_transcript_placeholder'; callId: string; itemId: string; messageId?: string; seq?: number }
  | { type: 'user_transcript_done'; callId: string; itemId: string; transcript: string; source: 'upstream' | 'shadow_stt' | 'fallback'; persisted?: boolean; durationMs?: number }
  | { type: 'speech_started'; callId: string; audioStartMs: number }
  | { type: 'speech_stopped'; callId: string; audioEndMs: number }
  | { type: 'tool_call'; callId: string; toolCallId: string; name: string; status: 'running' | 'pending' | 'done' | 'error'; summary?: string; approvalId?: string }
  | { type: 'approval_required'; callId: string; approvalId: string; toolName: string; summary: string; goalId?: string }
  | { type: 'goal_update'; callId: string; botId: string; goalId: string; alias?: string; revision: number; status: string; title?: string; summary?: string }
  | { type: 'announcement'; callId: string; eventId: string; priority: VoiceAnnouncementPriority; status: VoiceAnnouncementStatus; summary: string }
  | { type: 'transport_state'; callId: string; mode: 'ws' | 'http_sse'; reconnecting?: boolean; droppedFrames?: number }
  | { type: 'response_done'; callId: string; responseId: string; status: string; reason?: string }
  | { type: 'error'; callId: string; message: string; recoverable?: boolean; fatal?: boolean; code?: string };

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

export type RealtimeVoiceControlAction =
  | 'cancel'
  | 'greet'
  | 'prompt'
  | 'truncate'
  | 'context_sync'
  | 'playout_drained';

export interface RealtimeVoiceControlBody {
  action: RealtimeVoiceControlAction;
  text?: string;
  itemId?: string;
  responseId?: string;
  audioEndMs?: number;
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

function withSignal(init: RequestInit, signal?: AbortSignal): RequestInit {
  return signal ? { ...init, signal } : init;
}

export async function requestRealtimeVoiceWsTicket(
  sessionId: string,
  callId: string,
  options?: { signal?: AbortSignal },
): Promise<RealtimeVoiceWsTicket> {
  return (await api(
    callVoicePath(sessionId, callId, '/ws-ticket'),
    withSignal(jsonInit('POST', {}), options?.signal),
  )) as RealtimeVoiceWsTicket;
}

export function botGoalsEventsUrl(botId: string, sessionId?: string): string {
  const base = `/api/bots/${encodeURIComponent(botId)}/goals/events`;
  const trimmed = sessionId?.trim() ?? '';
  return trimmed ? `${base}?sessionId=${encodeURIComponent(trimmed)}` : base;
}

function audioRequestInit(audio: string, signal?: AbortSignal): RequestInit {
  return withSignal(jsonInit('POST', { audio }), signal);
}

export async function sendRealtimeVoiceAudio(
  sessionId: string,
  callId: string,
  audio: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const res = await fetch(
    callVoicePath(sessionId, callId, '/audio'),
    audioRequestInit(audio, options?.signal),
  );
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
