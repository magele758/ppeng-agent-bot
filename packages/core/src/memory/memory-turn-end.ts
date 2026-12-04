import { principalFromSession } from '../bots/bot-identity.js';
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
import { isMemoryContextAppendixText, meetsTaskExperienceDepth } from './memory-gate.js';
import { publishTaskEndObservation } from './memory-curator.js';
import {
  analyzeTemporarySentences,
  extractDialogueFacts,
  shouldAttemptDialogueExtract
} from './memory-dialogue-extract.js';
import { dreamNowForUser, type DreamDialogueTurn } from './memory-dreamer.js';
import { resolveMemorySettings } from './memory-settings.js';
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

export function scheduleMemoryTurnEnd(input: {
  store: AgentMemoryStore;
  settingsStore?: { getDaemonControl?(key: string): unknown };
  session: SessionRecord;
  messages: SessionMessage[];
  agentId?: string;
  /** Resolves metadata.botId / session.agentId to the bot's memory namespace. */
  botLookup?: BotMemoryLookup;
  assistantText?: string;
  stateDir?: string;
  completeText?: (input: { system: string; user: string }) => Promise<string> | undefined;
}): void {
  try {
    const settings = resolveMemorySettings(input.settingsStore);
    const exposureLookup = (input.settingsStore ?? input.botLookup) as SharedExposureLookup | undefined;
    const visibleMessages = input.messages.filter((message) =>
      sharedMessageVisible(exposureLookup, input.session.id, message)
    );
    const exposure = sharedExposureState(exposureLookup, input.session.id);
    const hasRevoked = hasRevokedSharedContext(exposureLookup, input.session.id);
    const hasSharedDomain = Boolean(exposure.active) || hasRevoked;
    const visibleUserEntry = lastUserEntryFromMessages(visibleMessages);
    const userText = visibleUserEntry?.text ?? '';
    const visibleAssistantEntry = lastAssistantEntryFromMessages(visibleMessages);
    const visibleAssistantText = visibleAssistantEntry?.text ?? '';
    const assistantText = hasRevoked || visibleMessages.length !== input.messages.length
      ? visibleAssistantText || undefined
      : input.assistantText;
    const botAgentId = resolveBotMemoryAgentId(input.session, input.botLookup);
    const plainSubagent = input.session.mode === 'subagent' && !botAgentId;
    const identityStore = input.botLookup as SqliteStateStore | undefined;
    const principal = botAgentId && identityStore?.setDaemonControl ? principalFromSession(identityStore, input.session) : undefined;
    const metaUserId = typeof input.session.metadata?.userId === 'string'
      ? input.session.metadata.userId.trim() || undefined : undefined;
    const userId = plainSubagent ? undefined
      : principal?.userId ?? (botAgentId ? metaUserId : resolveSessionUserId(input.session));
    const toolsUsed = collectToolsUsed(visibleMessages);
    const metaTenantId = typeof input.session.metadata?.tenantId === 'string'
      ? input.session.metadata.tenantId.trim() || undefined : undefined;
    const tenantId = plainSubagent ? undefined
      : metaTenantId ?? (process.env.RAW_AGENT_DEFAULT_TENANT_ID?.trim() || undefined);

    const { durableText: durableUserText, hadTemporaryClause: hadTemporaryUserClause } =
      analyzeTemporarySentences(userText);

    if (settings.dialogueExtract && userId && shouldAttemptDialogueExtract(userText)) {
      const lastUserRef = visibleUserEntry ? [visibleUserEntry.message] : [];
      const lastAssistantRef = !hadTemporaryUserClause && visibleAssistantEntry ? [visibleAssistantEntry.message] : [];
      const extractSourceRefs = [...lastUserRef, ...lastAssistantRef].map((message) => ({
        sessionId: input.session.id,
        messageId: message.id,
        seq: message.seq
      }));
      void extractDialogueFacts({
        userText,
        assistantText: hadTemporaryUserClause ? undefined : assistantText,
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
              sourceRefs: extractSourceRefs,
              agentId: botAgentId
            });
          }
          input.store.insertObservation({
            kind: 'dialogue_extract',
            sessionId: input.session.id,
            userId,
            agentId: input.agentId,
            tenantId,
            taskContent: (durableUserText || userText).slice(0, 400),
            toolsUsed,
            gate: 'accepted',
            gateReason: `extracted_${facts.length}`
          });
        })
        .catch((e) => {
          log.warn(`dialogue extract failed: ${e instanceof Error ? e.message : String(e)}`);
        });
    }

    if (settings.curatorMode !== 'off') {
      const runAutoDream = (dreamUserId: string | undefined, dreamTenantId: string | undefined) => {
        if (plainSubagent || !settings.dreamerEnabled || !dreamUserId) return;
        void dreamNowForUser({
          store: input.store,
          userId: dreamUserId,
          tenantId: dreamTenantId,
          sessionId: input.session.id,
          turns: recentDreamTurns(visibleMessages, input.session.id),
          settingsStore: input.settingsStore,
          // Plain-text journals (disk + SQLite) cannot track per-line shared exposure windows; omit them when sharing is active/revoked.
          stateDir: hasSharedDomain ? undefined : input.stateDir,
          persistJournal: !hasSharedDomain,
          completeText: input.completeText,
          agentId: botAgentId
        });
      };
      if (hadTemporaryUserClause) {
        // Never persist temporary user clauses into observations or assistant temporary-execution echoes into episodic memory.
        input.store.insertObservation({
          kind: 'task_end',
          sessionId: input.session.id,
          userId,
          agentId: input.agentId,
          tenantId,
          taskContent: durableUserText.slice(0, 400),
          outcome: 'success',
          toolsUsed,
          gate: 'rejected',
          gateReason: 'gate_temporary_instruction'
        });
        if (
          durableUserText &&
          settings.curatorMode === 'inline' &&
          meetsTaskExperienceDepth({ toolsUsed, minTaskTools: settings.minTaskTools })
        ) {
          runAutoDream(userId, tenantId);
        }
      } else if (!visibleUserEntry || userText) {
        publishTaskEndObservation(
          input.store,
          {
            sessionId: input.session.id,
            taskContent: userText,
            outcome: 'success',
            toolsUsed,
            userId,
            agentId: input.agentId,
            tenantId,
            rawSummary: assistantText?.slice(0, 280)
          },
          {
            settingsStore: input.settingsStore,
            memoryAgentId: botAgentId,
            afterAccept: (obs) => runAutoDream(obs.userId, obs.tenantId)
          }
        );
      }
    }
  } catch (e) {
    log.warn(`scheduleMemoryTurnEnd failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
