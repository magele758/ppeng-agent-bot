import { withAttachmentContent } from '../ingestion/message-attachments.js';
import { resolveIngestionSettings } from '../ingestion/settings.js';
import type { MediaExecBinary } from '../media/video-processor.js';
/**
 * Product view ports around A's prepareRichView / fold budget.
 */

import type { GoalSnapshot } from '../bots/goals/types.js';
import { currentGoalExecution, historicalGoalStatus } from '../bots/goals/current-execution.js';
import { GOAL_CONTROL_KEY_PREFIX } from '../bots/goals/running-control.js';
import { isGoalCommand } from '../session/bot-compact-policy.js';
import { envBool } from '../env.js';
import { embedReplyQuotes } from '../reply-quote.js';
import { resolveMicroCompactConfig } from '../session/compact-settings.js';
import { resolveHistoryTokenBudget } from '../session/session-budget.js';
import { resolveBotWindowBudget } from '../session/history/window.js';
import {
  selectEpisodicMessages,
  selectEpisodicMessagesWithCognitiveState
} from '../model/episodic-selection.js';
import { planModelFallback } from '../model/fallback-chain.js';
import {
  mediaDescriptorForAdapter, resolveModelMediaDescriptor, type ModelMediaDescriptor, type ModelProvidersStore
} from '../model/provider-catalog.js';
import { resolveModelRoute } from '../model/registry-router.js';
import type { ImageAssetRecord, ModelAdapter, SessionMessage, SessionRecord } from '../types.js';
import { annotateRetiredToolParts, messagesMayNeedRetiredAnnotation } from '../dyn-tools/annotate-retired.js';
import { readDynToolSettings } from '../dyn-tools/settings.js';
import { tryCreateDynToolStore } from '../dyn-tools/store.js';
import { microCompactMessages, type SurfaceNode } from '@ppeng/agent-loop/session';
import { coordinatorViewOf } from '../bots/concurrent-fork.js';
import { hasRevokedSharedContext, sealSharedExposure, sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { projectA2uiMessagesForModel, replaySessionA2uiMetadata, resolveA2uiSourceMessages } from '../a2ui/surface-state.js';
import {
  attachImageVisualSummary, canSendMediaNatively, mediaDescriptorForView, nativeMediaRequirements,
  projectMediaForModel, type MediaProjectionStore
} from './media-projection.js';
import {
  applyOptionalFoldBudget as applyOptionalFoldBudgetA,
  capRollingSummaryText,
  capSessionMap,
  compactSummaryMaxChars,
  isToolMediaObservationMessage,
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
    getSession?(sessionId: string): SessionRecord | undefined;
    updateSession?(sessionId: string, patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>): SessionRecord;
    getAttachment?(id: string): import('../ingestion/attachment-ingest-service.js').AttachmentRecord | undefined;
    listSentAttachments?(sessionId: string): Array<{ id: string }>;
    getImageAsset(id: string): ImageAssetRecord | undefined;
    readHistoryById?(sessionId: string, messageId: string): SessionMessage | undefined;
    listSurfaceNodes?(sessionId: string): SurfaceNode[];
    getDaemonControl?(key: string): unknown;
    setDaemonControl?(key: string,value: unknown): void;
    agentMemory?(): unknown;
    upsertSessionMemory?(input: unknown): unknown;
    listSessionMemory?(sessionId: string): unknown[];
    deleteSessionMemory?(sessionId: string, scope: 'scratch' | 'long', key: string): boolean;
  };
  emitTrace(sessionId: string, event: { kind: string; payload?: unknown }): void;
  turnShapeBySession: Map<string, { systemPromptChars: number; toolCount: number; toolSchemaTokens?: number }>;
  modelAdapter?: Partial<ModelAdapter> & { contextWindow?: number };
  resolveModelAdapter?: (session: SessionRecord) => Partial<ModelAdapter> & { contextWindow?: number };
  resolveContextAdapter?: (session: SessionRecord) => Partial<ModelAdapter> & { contextWindow?: number };
  promptBuilder: {
    lastCognitivePhaseBySession: Map<string, { phase: string; confidence: number }>;
  };
  /** Directory that holds attachment bytes and media derivation sidecars. */
  stateDir?: string;
  mediaSignal?(sessionId: string): AbortSignal | undefined;
  /** Test seam for speech-to-text. Production uses global fetch. */
  mediaFetch?: typeof fetch;
  /** Test seam for ffmpeg/ffprobe. Production probes the real binaries. */
  mediaExecBinary?: MediaExecBinary;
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
  const request = messages.findLastIndex(isForegroundUserRequest);
  const recent = messages.filter((message, index) => index >= request || !isTurnNotice(message))
    .map(message => annotateGoalHistory(host,session,message));
  if (!session.metadata.botId || !recent.some(isGoalCommand)) return recent;
  const current = currentGoalExecution(session,host.store);
  const key = current && `goal-execution:${current.id}`;
  return recent.filter(message => !isGoalCommand(message) || message.key === key);
}

function isForegroundUserRequest(message: SessionMessage): boolean {
  return message.role === 'user' && !message.key?.startsWith('human-steer:') && !message.key?.startsWith(GOAL_CONTROL_KEY_PREFIX);
}

function isTurnNotice(message: SessionMessage): boolean {
  if (message.role !== 'system') return false;
  if (message.key?.startsWith('goal-execution:')) return true;
  return message.parts.some(part => part.type === 'text' && /^\[(?:output format|completion review)\]/.test(part.text));
}

export function isCompactionHookNotice(message: SessionMessage): boolean {
  return (
    message.role === 'system' &&
    message.parts.some((part) => part.type === 'text' && /^\[(?:pre-compact|on-compact)\]/.test(part.text))
  );
}

/**
 * A compaction summary (and any `[pre-compact]` / `[on-compact]` hook system notice
 * appended during compaction) is written to the end of the log, after the verbatim tail
 * it left behind. The model must read them as background: after the leading system
 * messages and before the recent turns, never behind the latest user message.
 */
export function placeCompactSummaryBeforeHistory(messages: SessionMessage[]): SessionMessage[] {
  const summaries = messages.filter((message) => message.key === 'compact-summary');
  const hookNotices = messages.filter(isCompactionHookNotice);
  if (summaries.length === 0 && hookNotices.length === 0) return messages;
  const rest = messages.filter((message) => message.key !== 'compact-summary' && !isCompactionHookNotice(message));
  let leading = 0;
  while (leading < rest.length && rest[leading]!.role === 'system') leading += 1;
  const placed = [...rest.slice(0, leading), ...hookNotices, ...summaries, ...rest.slice(leading)];
  return placed.every((message, index) => message === messages[index]) ? messages : placed;
}

function hasSurfaceUpdate(message: SessionMessage): boolean {
  return message.parts.some(part => part.type === 'surface_update');
}

function surfaceUpdateSources(host: PrepareViewHost, session: SessionRecord, scoped: SessionMessage[]): SessionMessage[] {
  const store = host.store;
  const cursor = session.metadata?.a2uiSurfaceCursor as { seq?: number } | undefined;
  return resolveA2uiSourceMessages(scoped, {
    afterSeq: cursor?.seq ?? 0,
    readHistoryById: store.readHistoryById ? (messageId) => store.readHistoryById!(session.id, messageId) : undefined,
    listSurfaceNodes: store.listSurfaceNodes ? () => store.listSurfaceNodes!(session.id) : undefined,
    isSourceSeqVisible: (seq) => sharedMessageVisible(store, session.id, { seq })
  });
}

function prepareA2uiProjection(
  host: PrepareViewHost,
  session: SessionRecord,
  scoped: SessionMessage[],
  readOnly: boolean
): SessionRecord {
  const latest = host.store.getSession?.(session.id) ?? session;
  const updates = scoped.filter(hasSurfaceUpdate);
  const hasCompacted =
    Boolean(host.store.listSurfaceNodes) &&
    scoped.some(message => Boolean(message.replaces) || message.key === 'compact-summary');
  if (updates.length === 0 && !hasCompacted) return latest;
  const candidates = hasCompacted
    ? scoped.filter(message => hasSurfaceUpdate(message) || Boolean(message.replaces) || message.key === 'compact-summary')
    : updates;
  const existing = latest.metadata ?? {};
  const metadata = replaySessionA2uiMetadata(existing, surfaceUpdateSources(host, latest, candidates));
  if (metadata === existing) return latest;
  if (!readOnly) host.store.updateSession?.(session.id, { metadata });
  return { ...latest, metadata };
}

function currentQuotedImages(messages: readonly SessionMessage[], loadOriginal: (id: string) => SessionMessage | undefined) {
  const request = messages.findLast(message => message.role === 'user' && !isToolMediaObservationMessage(message));
  if (!request?.replyTo) return undefined;
  const targetId = request.replyTo.messageId;
  const original = messages.find(message => message.id === targetId) ?? loadOriginal(targetId);
  if (original?.role !== 'assistant') return undefined;
  const imageIds = new Set(original.parts.flatMap(part => part.type === 'image' ? [part.assetId] : []));
  return { requestId: request.id, imageIds };
}

function imageAssetForView(
  store: Pick<PrepareViewHost['store'], 'getImageAsset'>,
  sessionId: string,
  id: string,
  message: SessionMessage | undefined,
  quote: ReturnType<typeof currentQuotedImages>
): ImageAssetRecord | undefined {
  const asset = store.getImageAsset(id);
  if (asset?.retentionTier === 'cold' && asset.sessionId === sessionId && quote && quote.requestId === message?.id && quote.imageIds.has(id)) {
    // A deliberate quote retrieves the image for this request without changing storage retention.
    return { ...asset, retentionTier: 'hot' };
  }
  return asset;
}

/** Keep raw media in the prepared view when an eligible turn candidate can carry it. */
export function nativeMediaProjectionDescriptor(
  store: MediaProjectionStore & Pick<PrepareViewHost['store'], 'getImageAsset' | 'readHistoryById'>,
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv,
  preferred?: ModelMediaDescriptor
): ModelMediaDescriptor | undefined {
  if (!nativeMediaRequirements(messages).some(modality => modality === 'audio' || modality === 'video')) return undefined;
  if (typeof store.getDaemonControl !== 'function') return undefined;
  const quote = currentQuotedImages(messages, id => {
    const original = store.readHistoryById?.(session.id, id);
    return original && sharedMessageVisible(store, session.id, original) ? original : undefined;
  });
  // Rich-view preparation replaces missing and cold image refs with text.
  const routable = messages.map(message => {
    const parts = message.parts.filter(part => {
      if (part.type !== 'image' || part.source) return true;
      const asset = imageAssetForView(store, session.id, part.assetId, message, quote);
      return asset !== undefined && asset.retentionTier !== 'cold';
    });
    return parts.length === message.parts.length ? message : { ...message, parts };
  });
  const requiredModalities = nativeMediaRequirements(routable);
  const options = { store: store as unknown as ModelProvidersStore, session, env };
  const descriptor = preferred ?? resolveModelMediaDescriptor(options.store, session, env);
  const acceptsMedia = (candidate: ModelMediaDescriptor | undefined): candidate is ModelMediaDescriptor =>
    candidate !== undefined && canSendMediaNatively(store, session.id, routable, candidate);
  if (acceptsMedia(descriptor)) return mediaDescriptorForView(descriptor, routable);

  const route = resolveModelRoute({ ...options, requiredModalities });
  if (route.rolePinFailed) return undefined;
  const native = route.candidates.map(mediaDescriptorForAdapter).find(acceptsMedia);
  if (native) return mediaDescriptorForView(native, routable);
  if (route.decisions.some(decision => decision.data?.rolePinned === true)) return undefined;

  const chain = planModelFallback({
    ...options, primary: route.primary, primaryRef: route.primaryRef ?? null, requiredModalities
  });
  const backup = chain?.candidates.map(({ adapter }) => mediaDescriptorForAdapter(adapter)).find(acceptsMedia);
  return backup && mediaDescriptorForView(backup, routable);
}

export async function prepareMessagesForModel(
  host: PrepareViewHost,
  session: SessionRecord,
  messages: SessionMessage[],
  { readOnly = false, env = process.env }: { readOnly?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<SessionMessage[]> {
  const dynSettings = readDynToolSettings(host.store);
  const mayNeedRetired =
    dynSettings.enabled || messagesMayNeedRetiredAnnotation(messages, session);
  if (!readOnly) sealSharedExposure(host.store, session.id, messages);
  const scoped=messages.filter(message=>sharedMessageVisible(host.store,session.id,message));
  const effectiveSession = prepareA2uiProjection(host, session, scoped, readOnly);
  const budget = resolveHistoryTokenBudget('RAW_AGENT_EPISODIC_TOKEN_BUDGET', host.turnShapeBySession.get(session.id) ?? {});
  const attached = withAttachmentContent(scoped, session.id, host.store, budget, {
    cardMaxTokens: resolveIngestionSettings(host.store as Parameters<typeof resolveIngestionSettings>[0]).attachmentCardMaxTokens
  });
  const foreground = foregroundNotices(host, session, attached);
  const loadOriginal = (id: string) => {
    const original = host.store.readHistoryById?.(session.id, id);
    return original && sharedMessageVisible(host.store, session.id, original) ? original : undefined;
  };
  const quote = currentQuotedImages(foreground, loadOriginal);
  const ordered = placeCompactSummaryBeforeHistory(
    coordinatorViewOf(session, embedReplyQuotes(foreground, loadOriginal))
  );
  const descriptor = readOnly ? undefined : nativeMediaProjectionDescriptor(host.store, session, ordered, env);
  const projected = await projectMediaForModel({
    store: host.store as MediaProjectionStore,
    stateDir: host.stateDir,
    mediaFetch: host.mediaFetch,
    mediaExecBinary: host.mediaExecBinary
  }, session, ordered, env, { readOnly, descriptor, signal: readOnly ? undefined : host.mediaSignal?.(session.id) });
  const view = prepareRichView(session, projected, {
    getImageAsset: (id, message) => imageAssetForView(host.store, session.id, id, message, quote),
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
  const orderedView = attachImageVisualSummary(session, placeCompactSummaryBeforeHistory(view));
  const revoked = hasRevokedSharedContext(host.store, session.id);
  return projectA2uiMessagesForModel(effectiveSession, orderedView, {
    replaySurfaceUpdates: false,
    isSourceVisible: range => !revoked || sharedMessageVisible(host.store, session.id, {
      seq: range?.first, replacesEnd: range?.last
    })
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

/**
 * Bot chats size history against their real window (declared or saved), not the
 * ordinary-chat budget; compaction, not this cut, bounds a bot's history. An
 * explicit RAW_AGENT_EPISODIC_TOKEN_BUDGET still wins.
 */
function episodicTokenBudget(host: PrepareViewHost, session: SessionRecord): number {
  const shape = host.turnShapeBySession.get(session.id) ?? {};
  const explicit = Number(process.env.RAW_AGENT_EPISODIC_TOKEN_BUDGET);
  if (session.metadata?.canonicalBotChat !== true || (Number.isFinite(explicit) && explicit > 0)) {
    return resolveHistoryTokenBudget('RAW_AGENT_EPISODIC_TOKEN_BUDGET', shape);
  }
  const settings = { getDaemonControl: <T,>(key: string) => host.store.getDaemonControl?.(key) as T | undefined };
  const adapter = host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter ?? {};
  return resolveBotWindowBudget(settings, adapter, shape).historyTokens;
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
  const tokenBudget = episodicTokenBudget(host, session);
  if (useCognitiveState) {
    const result = selectEpisodicMessagesWithCognitiveState(folded, tokenBudget, {
      isColdImage: id => host.store.getImageAsset(id)?.retentionTier === 'cold'
    });
    host.promptBuilder.lastCognitivePhaseBySession.set(session.id, {
      phase: result.cognitivePhase,
      confidence: result.cognitiveConfidence
    });
    capSessionMap(host.promptBuilder.lastCognitivePhaseBySession);
    return result.selected;
  }
  return selectEpisodicMessages(folded, tokenBudget, {
    minRecentMessages: MAX_VISIBLE_MESSAGES,
    includeInitialContext: true,
    isColdImage: id => host.store.getImageAsset(id)?.retentionTier === 'cold'
  });
}
