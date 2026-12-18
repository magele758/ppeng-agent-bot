import { finishSignals } from '../bots/goals/finish-check.js';
import { readBotFinishSettings } from '../bots/goals/finish-settings.js';
import { hasDurableWake, registerFinishWake } from '../bots/goals/finish-wake.js';
import { BotGoalService } from '../bots/goals/service.js';
import { scheduleMemoryTurnEnd } from '../memory/memory-turn-end.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import type { SqliteStateStore } from '../storage.js';
import type { ModelAdapter, SessionMessage, SessionRecord } from '../types.js';

export interface VoicePostCallTurn {
  role: 'user' | 'assistant';
  text: string;
  isPlaceholder?: boolean;
}

export interface RunVoicePostCallHooksOptions {
  turns: VoicePostCallTurn[];
  now?: number;
}

export interface VoicePostCallHooksResult {
  memoryScheduled: boolean;
  finishPromiseDetected: boolean;
  finishWakeRegistered: boolean;
}

export interface VoicePostCallRuntimeHost {
  readonly store: SqliteStateStore;
  readonly stateDir?: string;
  readonly modelAdapter?: Pick<ModelAdapter, 'completeText'>;
  getSession(sessionId: string): SessionRecord | undefined;
}

interface SubstantiveTurn {
  role: 'user' | 'assistant';
  text: string;
}

const VOICE_WATCH_PROMISE_CUE =
  /帮你盯着|持续关注|一直盯着|盯着(?:它|进度|结果|日志|服务|这边)|有(?:消息|动静|情况|变化)[^。\n]{0,8}(?:告诉|通知|汇报|同步|叫)你|\b(?:keep an eye on|watch(?:ing)? (?:it|this|that) for you|i(?:'ll| will) monitor (?:it|this|that))\b/i;

const scheduledVoiceCallKeys = new Set<string>();
const checkedVoiceWakeKeys = new Set<string>();
const MAX_DEDUP_KEYS = 1024;

function claimDedupKey(bucket: Set<string>, sessionId: string, callId: string): boolean {
  const normalizedCallId = callId.trim();
  if (!normalizedCallId) return true;
  const key = `${sessionId}:${normalizedCallId}`;
  if (bucket.has(key)) return false;
  bucket.add(key);
  if (bucket.size > MAX_DEDUP_KEYS) {
    const oldest = bucket.values().next().value;
    if (typeof oldest === 'string') bucket.delete(oldest);
  }
  return true;
}

function hasPendingApproval(store: SqliteStateStore, sessionId: string): boolean {
  if (!store.db || typeof store.db.prepare !== 'function') return false;
  try {
    return Boolean(
      store.db.prepare("SELECT 1 FROM approvals WHERE session_id=? AND status='pending' LIMIT 1").get(sessionId)
    );
  } catch {
    return false;
  }
}

function isUntouchableForFinishWake(store: SqliteStateStore, session: SessionRecord): boolean {
  if (session.mode === 'subagent' || session.status === 'waiting_approval') return true;
  const meta = session.metadata ?? {};
  if (meta.botGoalBudgetExceeded || meta.botWorkTaskId || meta.botGoalWorker) return true;
  return hasPendingApproval(store, session.id);
}

function hasActiveGoalOrDurableWait(store: SqliteStateStore, session: SessionRecord, now: number): boolean {
  if (hasDurableWake(store, session, [])) return true;
  const botId = typeof session.metadata?.botId === 'string' ? session.metadata.botId.trim() : '';
  if (!botId) return false;
  return new BotGoalService(store, () => now, session.id)
    .list(botId)
    .some((goal) => goal.status === 'queued' || goal.status === 'running' || goal.status === 'waiting');
}

function buildVoiceTurnMessages(
  sessionId: string,
  callId: string,
  turns: readonly SubstantiveTurn[],
  baseSeq: number,
  now: number
): SessionMessage[] {
  const createdAt = new Date(now).toISOString();
  const safeCallId = callId.trim() || 'call';
  return turns.map((turn, index) => ({
    id: `voice-post:${safeCallId}:${index}`,
    sessionId,
    role: turn.role,
    parts: [{ type: 'text', text: turn.text }],
    createdAt,
    seq: baseSeq + index + 1,
  }));
}

function isFinalTurnUnbackedPromise(lastReply: string): boolean {
  const signals = finishSignals(lastReply, []);
  if (signals.needsUser) return false;
  if (signals.defer || VOICE_WATCH_PROMISE_CUE.test(lastReply)) return true;
  return signals.promise && !signals.ask;
}

function isPenultimateDeferredPromise(prevReply: string): boolean {
  if (!prevReply) return false;
  const signals = finishSignals(prevReply, []);
  if (signals.needsUser) return false;
  return signals.defer || VOICE_WATCH_PROMISE_CUE.test(prevReply);
}

function detectVoiceFinishPromise(recentAssistantReplies: readonly string[]): boolean {
  const lastReply = recentAssistantReplies.at(-1)?.trim() ?? '';
  if (!lastReply) return false;
  if (finishSignals(lastReply, []).needsUser) return false;
  if (isFinalTurnUnbackedPromise(lastReply)) return true;
  const prevReply = recentAssistantReplies.length >= 2 ? recentAssistantReplies[recentAssistantReplies.length - 2]?.trim() ?? '' : '';
  return isPenultimateDeferredPromise(prevReply);
}

function safeResolveSession(runtime: VoicePostCallRuntimeHost, sessionId: string): SessionRecord | undefined {
  try {
    return runtime.getSession(sessionId) ?? runtime.store.getSession(sessionId);
  } catch {
    return undefined;
  }
}

function safeFoldMessages(store: SqliteStateStore, sessionId: string): SessionMessage[] {
  try {
    return store.foldMessages(sessionId);
  } catch {
    return [];
  }
}

function extractSubstantiveTurns(turns: readonly VoicePostCallTurn[] | undefined): SubstantiveTurn[] {
  return (turns ?? [])
    .filter((turn) => !turn.isPlaceholder && typeof turn.text === 'string' && turn.text.trim().length > 0)
    .map((turn) => ({ role: turn.role, text: turn.text.trim() }));
}

function trySchedulePostCallMemory(
  runtime: VoicePostCallRuntimeHost,
  session: SessionRecord,
  callId: string,
  substantiveTurns: readonly SubstantiveTurn[],
  assistantTurns: readonly SubstantiveTurn[],
  foldedMessages: readonly SessionMessage[],
  now: number
): boolean {
  const hasUserTurn = substantiveTurns.some((turn) => turn.role === 'user');
  if (!hasUserTurn || assistantTurns.length === 0 || typeof runtime.store.agentMemory !== 'function') {
    return false;
  }
  if (!claimDedupKey(scheduledVoiceCallKeys, session.id, callId)) return false;

  const normalizedCallId = callId.trim();
  const callKeyPrefix = normalizedCallId ? `realtime-voice:${normalizedCallId}:` : '';
  const earlierMessages = callKeyPrefix
    ? foldedMessages.filter((message) => !message.key?.startsWith(callKeyPrefix))
    : [...foldedMessages];
  const maxSeq = foldedMessages.reduce((max, message) => Math.max(max, message.seq ?? 0), 0);
  const turnMessages = buildVoiceTurnMessages(session.id, callId, substantiveTurns, maxSeq, now);
  const completeTextFn = runtime.modelAdapter?.completeText;
  const completeText = completeTextFn
    ? (input: { system: string; user: string }) => completeTextFn.call(runtime.modelAdapter, input)
    : undefined;

  try {
    scheduleMemoryTurnEnd({
      store: runtime.store.agentMemory(),
      settingsStore: runtime.store,
      session,
      messages: turnMessages,
      readEarlierDreamMessages: () => earlierMessages,
      agentId: session.agentId,
      botLookup: runtime.store,
      assistantText: assistantTurns.at(-1)?.text,
      stateDir: runtime.stateDir,
      completeText,
      outcome: 'success',
      stopReason: 'end',
      endedWithAnswer: true,
      turnRunId: normalizedCallId || undefined,
    });
    return true;
  } catch {
    return false;
  }
}

function tryHandlePostCallPromise(
  runtime: VoicePostCallRuntimeHost,
  session: SessionRecord,
  callId: string,
  assistantTurns: readonly SubstantiveTurn[],
  foldedMessages: readonly SessionMessage[],
  now: number
): { finishPromiseDetected: boolean; finishWakeRegistered: boolean } {
  const recentAssistantReplies = assistantTurns.slice(-2).map((turn) => turn.text);
  if (recentAssistantReplies.length === 0 || !detectVoiceFinishPromise(recentAssistantReplies)) {
    return { finishPromiseDetected: false, finishWakeRegistered: false };
  }
  try {
    if (
      isUntouchableForFinishWake(runtime.store, session) ||
      hasActiveGoalOrDurableWait(runtime.store, session, now) ||
      !claimDedupKey(checkedVoiceWakeKeys, session.id, callId)
    ) {
      return { finishPromiseDetected: false, finishWakeRegistered: false };
    }
    const settings = readBotFinishSettings(runtime.store);
    if (!settings.wakeEnabled) {
      return { finishPromiseDetected: true, finishWakeRegistered: false };
    }
    const lastHuman = foldedMessages.findLast((message) => message.role === 'user' && !message.key);
    const promiseText = redactToolContent(recentAssistantReplies.join('\n'), process.env).slice(-600);
    const decision = registerFinishWake(runtime.store, session.id, {
      settings,
      humanMessageId: lastHuman?.id,
      promise: promiseText,
      reason: 'voice_post_call_unbacked_promise',
      now,
    });
    return { finishPromiseDetected: true, finishWakeRegistered: decision.registered };
  } catch {
    return { finishPromiseDetected: false, finishWakeRegistered: false };
  }
}

/**
 * Post-call cognitive hooks executed once a realtime voice call ends:
 * 1) Deduplicated, fail-open `scheduleMemoryTurnEnd` when at least one substantive
 *    user + assistant exchange occurred.
 * 2) Zero-cost promise signal check over the last 1-2 assistant turns via `finish-check.ts`;
 *    when the assistant promised to report back / keep watching without any active goal or
 *    durable wait (and session is not waiting on approval or a subagent/worker), marks
 *    `finishPromiseDetected: true` and registers a wake via `finish-wake.ts` when wake
 *    follow-ups are enabled (deduplicated per `sessionId:callId`).
 */
export async function runVoicePostCallHooks(
  runtime: VoicePostCallRuntimeHost,
  sessionId: string,
  callId: string,
  options: RunVoicePostCallHooksOptions
): Promise<VoicePostCallHooksResult> {
  const session = safeResolveSession(runtime, sessionId);
  if (!session) {
    return { memoryScheduled: false, finishPromiseDetected: false, finishWakeRegistered: false };
  }

  const now = options.now ?? Date.now();
  const substantiveTurns = extractSubstantiveTurns(options.turns);
  const assistantTurns = substantiveTurns.filter((turn) => turn.role === 'assistant');
  const foldedMessages = safeFoldMessages(runtime.store, sessionId);

  const memoryScheduled = trySchedulePostCallMemory(
    runtime,
    session,
    callId,
    substantiveTurns,
    assistantTurns,
    foldedMessages,
    now
  );
  const promiseOutcome = tryHandlePostCallPromise(runtime, session, callId, assistantTurns, foldedMessages, now);
  return { memoryScheduled, ...promiseOutcome };
}
