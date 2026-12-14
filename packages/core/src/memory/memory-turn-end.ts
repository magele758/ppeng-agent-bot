import { principalFromSession, sameBotPrincipal } from '../bots/bot-identity.js';
import {
  hasRevokedSharedContext,
  sharedExposureState,
  sharedMessageVisible,
  type SharedExposureLookup
} from '../bots/shared-context-isolation.js';
import type { SqliteStateStore } from '../storage.js';
/**
 * Turn-end auto-write: dialogue extract + curator (+ dreamer after accept).
 * Fire-and-forget, fail-soft.
 */

import { createLogger } from '../logger.js';
import { readDaydreamSettings } from '../daydream/settings.js';
import { tryBotDaydreamPrincipal } from '../runtime/daydream-evidence.js';
import { isMemoryContextAppendixText, meetsTaskExperienceDepth } from './memory-gate.js';
import { publishTaskEndObservation, type TurnMemoryOutcome } from './memory-curator.js';
import {
  analyzeTemporarySentences,
  extractDialogueFacts,
  shouldAttemptDialogueExtract
} from './memory-dialogue-extract.js';
import { dreamNowForUser, type DreamDialogueTurn } from './memory-dreamer.js';
import { resolveMemorySettings, type MemorySteeringMode } from './memory-settings.js';
import { resolveBotMemoryAgentId, type BotMemoryLookup } from './bot-memory-scope.js';
import { saveSemanticFact } from './memory-writer.js';
import type { AgentMemoryStore } from './store.js';
import type { SessionMessage, SessionRecord } from '../types.js';

const log = createLogger('memory-turn-end');

const ATTACHMENT_PLACEHOLDER_RE = /^\((?:attachment|image)\)$/i;

function stripNonUserEnvelopes(text: string): string {
  const withoutFences = text.replace(/«external [^»]*»[\s\S]*?«end external»/g, '').trim();
  if (!withoutFences) return '';
  if (ATTACHMENT_PLACEHOLDER_RE.test(withoutFences)) return '';
  if (withoutFences.startsWith('[routine-context ') && withoutFences.endsWith('[/routine-context]')) {
    return '';
  }
  return withoutFences;
}

function lastUserEntryFromMessages(messages: SessionMessage[]): { message: SessionMessage; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    const rawTexts = m.parts
      .filter((p): p is Extract<(typeof m.parts)[number], { type: 'text' }> => p.type === 'text')
      .map((p) => p.text.trim())
      .filter(Boolean);
    const nonAppendix = rawTexts.filter((t) => !isMemoryContextAppendixText(t));
    // Skip synthetic memory-appendix-only user messages, but NEVER fall back past a real user turn
    // (such as an attachment-only turn whose fenced body stripped to empty).
    if (nonAppendix.length === 0 && rawTexts.length > 0) continue;
    const userTexts = nonAppendix.map(stripNonUserEnvelopes).filter(Boolean);
    return { message: m, text: userTexts.join('\n') };
  }
  return undefined;
}

export function lastUserTextFromMessages(messages: SessionMessage[]): string {
  return lastUserEntryFromMessages(messages)?.text ?? '';
}

function lastAssistantEntryFromMessages(messages: SessionMessage[]): { message: SessionMessage; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    const texts = m.parts
      .filter((p): p is Extract<(typeof m.parts)[number], { type: 'text' }> => p.type === 'text')
      .map((p) => p.text.trim())
      .filter(Boolean)
      .filter((t) => !isMemoryContextAppendixText(t));
    if (texts.length > 0) return { message: m, text: texts.join('\n') };
  }
  return undefined;
}

export function lastAssistantTextFromMessages(messages: SessionMessage[]): string {
  return lastAssistantEntryFromMessages(messages)?.text ?? '';
}

export function collectToolsUsed(messages: SessionMessage[]): string[] {
  const names = new Set<string>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool_call' && p.name) names.add(p.name);
    }
  }
  return [...names];
}

export function resolveSessionUserId(session: SessionRecord): string | undefined {
  if (session.mode === 'subagent') return undefined;
  const fromMeta = session.metadata?.userId;
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();
  const env = process.env.RAW_AGENT_DEFAULT_USER_ID?.trim();
  return env || undefined;
}

function recentDreamTurns(messages: SessionMessage[], sessionId: string): DreamDialogueTurn[] {
  const maxTurns = 6;
  const turns: DreamDialogueTurn[] = [];
  let pendingAssistant: { text: string; ref: { sessionId: string; messageId: string; seq?: number } } | undefined;
  for (let i = messages.length - 1; i >= 0 && turns.length < maxTurns; i--) {
    const message = messages[i]!;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const rawTexts = message.parts
      .filter((part): part is Extract<(typeof message.parts)[number], { type: 'text' }> => part.type === 'text')
      .map((part) => part.text.trim())
      .filter(Boolean);
    const nonAppendix = rawTexts.filter((t) => !isMemoryContextAppendixText(t));
    // Skip synthetic memory-appendix-only user messages without breaking turn pairing.
    if (message.role === 'user' && nonAppendix.length === 0 && rawTexts.length > 0) continue;
    const text = nonAppendix
      .map((raw) => (message.role === 'user' ? stripNonUserEnvelopes(raw) : raw))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!text) {
      // A real user turn with only an attachment/placeholder still marks a turn boundary;
      // drop any pendingAssistant from that attachment turn so it cannot bind to an earlier user turn.
      if (message.role === 'user') pendingAssistant = undefined;
      continue;
    }
    if (message.role === 'assistant') {
      if (pendingAssistant === undefined) {
        pendingAssistant = {
          text: text.slice(0, 1200),
          ref: { sessionId, messageId: message.id, seq: message.seq }
        };
      }
      continue;
    }
    const { hadTemporaryClause: hadTemp } = analyzeTemporarySentences(text);
    const sourceRefs = [
      { sessionId, messageId: message.id, seq: message.seq },
      ...(!hadTemp && pendingAssistant ? [pendingAssistant.ref] : [])
    ];
    turns.push({
      userText: text.slice(0, 1200),
      assistantText: hadTemp ? undefined : pendingAssistant?.text,
      sourceRefs
    });
    pendingAssistant = undefined;
  }
  return turns.reverse();
}

export interface ScheduleMemoryTurnEndParams {
  outcome?: TurnMemoryOutcome;
  stopReason?: string;
  endedWithAnswer?: boolean;
  goalMet?: boolean;
  /** Stable id for this run. A second schedule with the same id is a no-op. */
  turnRunId?: string;
}

interface MemoryTurnEndInput extends ScheduleMemoryTurnEndParams {
  store: AgentMemoryStore;
  settingsStore?: { getDaemonControl?(key: string): unknown };
  session: SessionRecord;
  messages: SessionMessage[];
  /** Conversation history for the multi-turn dreamer, bounded by the current turn's start. */
  readEarlierDreamMessages?: () => SessionMessage[];
  agentId?: string;
  /** Resolves metadata.botId / session.agentId to the bot's memory namespace. */
  botLookup?: BotMemoryLookup;
  assistantText?: string;
  stateDir?: string;
  completeText?: (input: { system: string; user: string }) => Promise<string> | undefined;
}

function visibleMemoryTurn(input: MemoryTurnEndInput) {
  const exposureLookup = (input.settingsStore ?? input.botLookup) as SharedExposureLookup | undefined;
  const messages = input.messages.filter((message) => sharedMessageVisible(exposureLookup, input.session.id, message));
  const exposure = sharedExposureState(exposureLookup, input.session.id);
  const hasRevoked = hasRevokedSharedContext(exposureLookup, input.session.id);
  const userEntry = lastUserEntryFromMessages(messages);
  const userText = userEntry?.text ?? '';
  const assistantEntry = lastAssistantEntryFromMessages(messages);
  const assistantText = hasRevoked || messages.length !== input.messages.length
    ? assistantEntry?.text || undefined
    : input.assistantText;
  return { messages, hasSharedDomain: Boolean(exposure.active) || hasRevoked, userEntry, userText, assistantEntry, assistantText };
}

function resolveTurnMemoryScope(session: SessionRecord, botLookup?: BotMemoryLookup) {
  const botAgentId = resolveBotMemoryAgentId(session, botLookup);
  const plainSubagent = session.mode === 'subagent' && !botAgentId;
  const identityStore = botLookup as SqliteStateStore | undefined;
  const principal = botAgentId && identityStore?.setDaemonControl ? principalFromSession(identityStore, session) : undefined;
  const metaUserId = typeof session.metadata?.userId === 'string'
    ? session.metadata.userId.trim() || undefined : undefined;
  const userId = plainSubagent ? undefined
    : principal?.userId ?? (botAgentId ? metaUserId : resolveSessionUserId(session));
  const metaTenantId = typeof session.metadata?.tenantId === 'string'
    ? session.metadata.tenantId.trim() || undefined : undefined;
  const tenantId = plainSubagent ? undefined
    : metaTenantId ?? (process.env.RAW_AGENT_DEFAULT_TENANT_ID?.trim() || undefined);
  return { userId, tenantId, botAgentId, plainSubagent, principal };
}

type TurnMemoryScope = ReturnType<typeof resolveTurnMemoryScope>;
type VisibleMemoryTurn = ReturnType<typeof visibleMemoryTurn> & ReturnType<typeof analyzeTemporarySentences> & { toolsUsed: string[] };

function daydreamCoversMemoryTurn(input: MemoryTurnEndInput, scope: TurnMemoryScope): boolean {
  const store = input.botLookup as SqliteStateStore | undefined;
  if (!scope.principal || !store?.db) return false;
  const session = input.session;
  // Match Daydream's evidence scope: an explicit Bot session or its canonical session.
  const botId = typeof session.metadata?.botId === 'string'
    ? session.metadata.botId
    : store.getBotByCanonicalSessionId(session.id)?.id;
  if (!botId) return false;
  const owner = tryBotDaydreamPrincipal(store, botId);
  if (!owner || !sameBotPrincipal(owner, scope.principal)) return false;
  return readDaydreamSettings({ settingsStore: store }, botId).enabled;
}

function scheduleDialogueExtract(
  input: MemoryTurnEndInput,
  scope: TurnMemoryScope & { userId: string },
  turn: VisibleMemoryTurn,
  steeringMode?: MemorySteeringMode
): void {
  const { userId, tenantId, botAgentId } = scope;
  const { userEntry, assistantEntry, userText, assistantText, durableText, hadTemporaryClause, toolsUsed } = turn;
  const lastUserRef = userEntry ? [userEntry.message] : [];
  const lastAssistantRef = !hadTemporaryClause && assistantEntry ? [assistantEntry.message] : [];
  const sourceRefs = [...lastUserRef, ...lastAssistantRef].map((message) => ({
    sessionId: input.session.id,
    messageId: message.id,
    seq: message.seq
  }));
  void extractDialogueFacts({
    userText,
    assistantText: hadTemporaryClause ? undefined : assistantText,
    completeText: input.completeText
  })
    .then((facts) => {
      if (facts.length === 0) return;
      const semanticStore = input.store.forSemanticWrites(tenantId);
      for (const fact of facts) {
        saveSemanticFact(semanticStore, {
          userId,
          tenantId,
          sessionId: input.session.id,
          category: fact.category,
          content: fact.content,
          importance: fact.importance,
          source: 'dialogue_extract',
          sourceRefs,
          steeringMode,
          agentId: botAgentId
        });
      }
      input.store.insertObservation({
        kind: 'dialogue_extract',
        sessionId: input.session.id,
        userId,
        agentId: input.agentId,
        tenantId,
        taskContent: (durableText || userText).slice(0, 400),
        toolsUsed,
        gate: 'accepted',
        gateReason: `extracted_${facts.length}`
      });
    })
    .catch((e) => {
      log.warn(`dialogue extract failed: ${e instanceof Error ? e.message : String(e)}`);
    });
}

const FAILURE_STOP_REASONS = new Set([
  'error',
  'abort',
  'aborted',
  'failed',
  'timeout',
  'max_turns',
  'repetition',
  'repetition_abort',
  'repeat_detection',
  'model_error',
  'tool_loop',
  'tool_loop_abort',
  'turn_recovery',
  'reasoning_spin',
  'user_abort'
]);

const scheduledMemoryTurnKeys = new Set<string>();
const MAX_SCHEDULED_MEMORY_TURNS = 1024;

function claimMemoryTurn(sessionId: string, turnRunId: string | undefined): boolean {
  const id = turnRunId?.trim();
  if (!id) return true;
  const key = `${sessionId}:${id}`;
  if (scheduledMemoryTurnKeys.has(key)) return false;
  scheduledMemoryTurnKeys.add(key);
  if (scheduledMemoryTurnKeys.size > MAX_SCHEDULED_MEMORY_TURNS) {
    const oldest = scheduledMemoryTurnKeys.values().next().value;
    if (typeof oldest === 'string') scheduledMemoryTurnKeys.delete(oldest);
  }
  return true;
}

function normalizeStopReason(stopReason: string | undefined): string {
  return typeof stopReason === 'string' ? stopReason.trim().toLowerCase() : '';
}

function turnMissed(input: ScheduleMemoryTurnEndParams): boolean {
  if (input.goalMet === false) return true;
  if (input.endedWithAnswer === false) return true;
  return FAILURE_STOP_REASONS.has(normalizeStopReason(input.stopReason));
}

function maxTurnsWithAnswer(input: ScheduleMemoryTurnEndParams): boolean {
  return normalizeStopReason(input.stopReason) === 'max_turns'
    && input.endedWithAnswer === true
    && input.goalMet !== false;
}

/** An abort has its own outcome. A turn-limit stop with an answer is partial. */
export function resolveMemoryTurnOutcome(input: ScheduleMemoryTurnEndParams): TurnMemoryOutcome {
  const stopReason = normalizeStopReason(input.stopReason);
  if (stopReason === 'abort' || stopReason === 'aborted' || stopReason === 'user_abort') return 'aborted';
  if (input.outcome) return input.outcome;
  if (!turnMissed(input)) return 'success';
  if (maxTurnsWithAnswer(input)) return 'partial';
  return 'failure';
}

function scheduleTurnCurator(
  input: MemoryTurnEndInput,
  scope: TurnMemoryScope,
  turn: VisibleMemoryTurn,
  settings: ReturnType<typeof resolveMemorySettings>
): void {
  const outcome = resolveMemoryTurnOutcome(input);
  const { userId, tenantId, botAgentId, plainSubagent } = scope;
  const { userEntry, userText, assistantText, durableText, hadTemporaryClause, toolsUsed, messages, hasSharedDomain } = turn;
  const runAutoDream = (dreamUserId: string | undefined, dreamTenantId: string | undefined) => {
    if (plainSubagent || !settings.dreamerEnabled || !dreamUserId) return;
    if (daydreamCoversMemoryTurn(input, scope)) return;
    const earlier = input.readEarlierDreamMessages?.() ?? [];
    const exposureLookup = (input.settingsStore ?? input.botLookup) as SharedExposureLookup | undefined;
    const visibleEarlier = earlier.filter((message) => sharedMessageVisible(exposureLookup, input.session.id, message));
    void dreamNowForUser({
      store: input.store,
      userId: dreamUserId,
      tenantId: dreamTenantId,
      sessionId: input.session.id,
      turns: recentDreamTurns([...visibleEarlier, ...messages], input.session.id),
      settingsStore: input.settingsStore,
      // Plain-text journals cannot track per-line exposure windows, so omit them for shared domains.
      stateDir: hasSharedDomain ? undefined : input.stateDir,
      persistJournal: !hasSharedDomain,
      completeText: input.completeText,
      agentId: botAgentId
    });
  };
  if (outcome === 'aborted') {
    publishTaskEndObservation(input.store, {
      sessionId: input.session.id,
      taskContent: durableText,
      outcome,
      toolsUsed,
      userId,
      agentId: input.agentId,
      tenantId,
      rawSummary: hadTemporaryClause ? undefined : assistantText?.slice(0, 280)
    }, { settingsStore: input.settingsStore });
  } else if (hadTemporaryClause) {
    // Keep temporary clauses out of observations and assistant execution echoes out of episodic memory.
    input.store.insertObservation({
      kind: 'task_end',
      sessionId: input.session.id,
      userId,
      agentId: input.agentId,
      tenantId,
      taskContent: durableText.slice(0, 400),
      outcome,
      toolsUsed,
      gate: 'rejected',
      gateReason: 'gate_temporary_instruction'
    });
    if (
      durableText &&
      settings.curatorMode === 'inline' &&
      meetsTaskExperienceDepth({
        toolsUsed,
        minTaskTools: settings.minTaskTools,
        steeringMode: settings.steeringMode,
        content: durableText
      })
    ) {
      runAutoDream(userId, tenantId);
    }
  } else if (!userEntry || userText) {
    publishTaskEndObservation(
      input.store,
      {
        sessionId: input.session.id,
        taskContent: userText,
        outcome,
        toolsUsed,
        userId,
        agentId: input.agentId,
        tenantId,
        rawSummary: assistantText?.slice(0, 280)
      },
      {
        settingsStore: input.settingsStore,
        steeringMode: settings.steeringMode,
        memoryAgentId: botAgentId,
        afterAccept: (obs) => runAutoDream(obs.userId, obs.tenantId)
      }
    );
  }
}

export function scheduleMemoryTurnEnd(input: MemoryTurnEndInput): void {
  if (!claimMemoryTurn(input.session.id, input.turnRunId)) return;
  try {
    const settings = resolveMemorySettings(input.settingsStore);
    const visible = visibleMemoryTurn(input);
    const scope = resolveTurnMemoryScope(input.session, input.botLookup);
    const toolsUsed = collectToolsUsed(visible.messages);
    const turn = { ...visible, toolsUsed, ...analyzeTemporarySentences(visible.userText) };
    if (settings.dialogueExtract && scope.userId && resolveMemoryTurnOutcome(input) !== 'aborted' && shouldAttemptDialogueExtract(turn.userText)) {
      scheduleDialogueExtract(input, { ...scope, userId: scope.userId }, turn, settings.steeringMode);
    }
    if (settings.curatorMode !== 'off') scheduleTurnCurator(input, scope, turn, settings);
  } catch (e) {
    log.warn(`scheduleMemoryTurnEnd failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
