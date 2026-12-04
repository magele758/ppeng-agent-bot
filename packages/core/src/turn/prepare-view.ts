import { withAttachmentContent } from '../ingestion/message-attachments.js';
import { resolveIngestionSettings } from '../ingestion/settings.js';
/**
 * Product view ports around A's prepareRichView / fold budget.
 */

import type { GoalSnapshot } from '../bots/goals/types.js';
import { currentGoalExecution, historicalGoalStatus } from '../bots/goals/current-execution.js';
import { isGoalCommand } from '../session/bot-compact-policy.js';
import { envBool } from '../env.js';
import { embedReplyQuotes } from '../reply-quote.js';
import { resolveMicroCompactConfig } from '../session/compact-settings.js';
import { resolveHistoryTokenBudget } from '../session/session-budget.js';
import {
  selectEpisodicMessages,
  selectEpisodicMessagesWithCognitiveState
} from '../model/episodic-selection.js';
import type { ImageAssetRecord, SessionMessage, SessionRecord } from '../types.js';
import { annotateRetiredToolParts, messagesMayNeedRetiredAnnotation } from '../dyn-tools/annotate-retired.js';
import { readDynToolSettings } from '../dyn-tools/settings.js';
import { tryCreateDynToolStore } from '../dyn-tools/store.js';
import { microCompactMessages } from '@ppeng/agent-loop/session';
import { coordinatorViewOf } from '../bots/concurrent-fork.js';
import { sealSharedExposure, sharedMessageVisible } from '../bots/shared-context-isolation.js';
import {
  applyOptionalFoldBudget as applyOptionalFoldBudgetA,
  capRollingSummaryText,
  capSessionMap,
  compactSummaryMaxChars,
  MAX_VISIBLE_MESSAGES,
  prepareRichView,
  SESSION_CACHE_MAX
} from '@ppeng/agent-loop';

export {
  capRollingSummaryText,
  capSessionMap,
  compactSummaryMaxChars,
  MAX_VISIBLE_MESSAGES,
  SESSION_CACHE_MAX
};

export interface PrepareViewHost {
  store: {
    getAttachment?(id: string): import('../ingestion/attachment-ingest-service.js').AttachmentRecord | undefined;
    listSentAttachments?(sessionId: string): Array<{ id: string }>;
    getImageAsset(id: string): ImageAssetRecord | undefined;
    readHistoryById?(sessionId: string, messageId: string): SessionMessage | undefined;
    getDaemonControl?(key: string): unknown;
    setDaemonControl?(key: string,value: unknown): void;
    agentMemory?(): unknown;
    upsertSessionMemory?(input: unknown): unknown;
    listSessionMemory?(sessionId: string): unknown[];
    deleteSessionMemory?(sessionId: string, scope: 'scratch' | 'long', key: string): boolean;
  };
  emitTrace(sessionId: string, event: { kind: string; payload?: unknown }): void;
  turnShapeBySession: Map<string, { systemPromptChars: number; toolCount: number }>;
  promptBuilder: {
    lastCognitivePhaseBySession: Map<string, { phase: string; confidence: number }>;
  };
}

function annotateGoalHistory(host: PrepareViewHost,session: SessionRecord,message:SessionMessage):SessionMessage {
  if(message.key!=='compact-summary' || !session.metadata.botId)return message;
  const parts=message.parts.map(part=>{
    if(part.type!=='text' || !part.text.includes('goal_'))return part;
    const snapshot=host.store.getDaemonControl?.(`bot_goals:${session.metadata.botId}`) as GoalSnapshot|undefined;
    return {...part,text:historicalGoalStatus(part.text,snapshot)+part.text};
  });
  return {...message,parts};
}

/** Chat adapters hoist system messages, so old execution instructions must expire in the send view. */
function foregroundNotices(host: PrepareViewHost, session: SessionRecord, messages: SessionMessage[]): SessionMessage[] {
  if (session.metadata.canonicalBotChat !== true) return messages;
  const request = messages.findLastIndex(message => message.role === 'user' && !message.key?.startsWith('human-steer:'));
  const recent = messages.filter((message, index) => index >= request || !isTurnNotice(message))
    .map(message => annotateGoalHistory(host,session,message));
  if (!session.metadata.botId || !recent.some(isGoalCommand)) return recent;
  const current = currentGoalExecution(session,host.store);
  const key = current && `goal-execution:${current.id}`;
  return recent.filter(message => !isGoalCommand(message) || message.key === key);
}

function isTurnNotice(message: SessionMessage): boolean {
  if (message.role !== 'system') return false;
  if (message.key?.startsWith('goal-execution:')) return true;
  return message.parts.some(part => part.type === 'text' && /^\[(?:output format|completion review)\]/.test(part.text));
}

export async function prepareMessagesForModel(
  host: PrepareViewHost,
  session: SessionRecord,
  messages: SessionMessage[]
): Promise<SessionMessage[]> {
  const dynSettings = readDynToolSettings(host.store);
  const mayNeedRetired =
    dynSettings.enabled || messagesMayNeedRetiredAnnotation(messages, session);
  sealSharedExposure(host.store,session.id,messages);
  const scoped=messages.filter(message=>sharedMessageVisible(host.store,session.id,message));
  const budget = resolveHistoryTokenBudget('RAW_AGENT_EPISODIC_TOKEN_BUDGET', host.turnShapeBySession.get(session.id) ?? {});
  const attached = withAttachmentContent(scoped, session.id, host.store, budget, {
    cardMaxTokens: resolveIngestionSettings(host.store as Parameters<typeof resolveIngestionSettings>[0]).attachmentCardMaxTokens
  });
  return prepareRichView(session, coordinatorViewOf(session, embedReplyQuotes(foregroundNotices(host, session, attached), id => {
    const original = host.store.readHistoryById?.(session.id, id);
    return original && sharedMessageVisible(host.store, session.id, original) ? original : undefined;
  })), {
    getImageAsset: (id) => host.store.getImageAsset(id),
    annotateRetired: (msgs, sess) => {
      if (!mayNeedRetired) return msgs;
      const dynStore = tryCreateDynToolStore(host.store as Parameters<typeof tryCreateDynToolStore>[0]);
      const retiredNames = dynStore ? dynStore.listRetiredNames(sess.id) : new Set<string>();
      if (retiredNames.size === 0) return msgs;
      return annotateRetiredToolParts(msgs, retiredNames);
    },
    refusalPreservation: envBool(process.env, 'RAW_AGENT_REFUSAL_PRESERVATION', true),
    microCompact: resolveMicroCompactConfig({ store: host.store, env: process.env }),
    emitTrace: (sessionId, event) => host.emitTrace(sessionId, event)
  });
}

export function applyOptionalFoldBudget(
  host: PrepareViewHost,
  session: SessionRecord,
  folded: SessionMessage[]
): SessionMessage[] {
  const compacted = microCompactMessages(
    folded,
    resolveMicroCompactConfig({ store: host.store, env: process.env })
  ).messages;
  return applyOptionalFoldBudgetA(session, compacted, {
    maxVisibleMessages: MAX_VISIBLE_MESSAGES,
    selectEpisodic: (msgs, sess) => selectEpisodicForHost(host, sess, msgs),
    emitTrace: (sessionId, event) => host.emitTrace(sessionId, event)
  });
}

function selectEpisodicForHost(
  host: PrepareViewHost,
  session: SessionRecord,
  folded: SessionMessage[]
): SessionMessage[] {
  const forceCut =
    session.metadata?.sessionCut === true || session.metadata?.canonicalBotChat === true;
  const useEpisodic = forceCut || envBool(process.env, 'RAW_AGENT_EPISODIC_SELECTION', true);
  if (!useEpisodic) {
    return folded.slice(-MAX_VISIBLE_MESSAGES);
  }
  const useCognitiveState = envBool(process.env, 'RAW_AGENT_COGNITIVE_STATE_SELECTION', true);
  const tokenBudget = resolveHistoryTokenBudget(
    'RAW_AGENT_EPISODIC_TOKEN_BUDGET',
    host.turnShapeBySession.get(session.id) ?? {}
  );
  if (useCognitiveState) {
    const result = selectEpisodicMessagesWithCognitiveState(folded, tokenBudget);
    host.promptBuilder.lastCognitivePhaseBySession.set(session.id, {
      phase: result.cognitivePhase,
      confidence: result.cognitiveConfidence
    });
    capSessionMap(host.promptBuilder.lastCognitivePhaseBySession);
    return result.selected;
  }
  return selectEpisodicMessages(folded, tokenBudget, {
    minRecentMessages: MAX_VISIBLE_MESSAGES,
    includeInitialContext: true
  });
}
