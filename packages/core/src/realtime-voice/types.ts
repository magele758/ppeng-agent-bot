/**
 * Shared contracts for OpenAI Realtime GA / fish-realtime full-duplex voice
 * integration. Persisted in `daemon_control` KV (no new RAW_AGENT_* switches).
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
