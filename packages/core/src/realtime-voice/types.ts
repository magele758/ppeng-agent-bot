/**
 * Shared contracts for OpenAI Realtime GA / fish-realtime full-duplex voice
 * integration and Dual-Brain RealtimeAgent orchestration.
 * Persisted in `daemon_control` KV (no new RAW_AGENT_* switches).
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
  /** Expose authorized session tools to the realtime model */
  enableTools: boolean;
  /** Persist completed voice turns to session transcript */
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

export type RealtimeVoiceControlAction =
  | 'cancel'
  | 'greet'
  | 'prompt'
  | 'truncate'
  | 'context_sync';

export interface RealtimeVoiceControl {
  action: RealtimeVoiceControlAction;
  text?: string;
  itemId?: string;
  responseId?: string;
  audioEndMs?: number;
}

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

export interface VoiceAnnouncementItem {
  eventId: string;
  priority: VoiceAnnouncementPriority;
  goalId?: string;
  alias?: string;
  revision?: number;
  approvalId?: string;
  summary: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface VoiceSeedMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface VoiceBrainContext {
  instructions: string;
  seedMessages: VoiceSeedMessage[];
  contextDigest: string;
  activeGoalCount: number;
  hasCoachingContract: boolean;
  workspaceSummary: string;
  mediaSummary: string;
  skillSummary: string;
  effectiveToolNames: string[];
}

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
  | { type: 'error'; callId: string; message: string };
