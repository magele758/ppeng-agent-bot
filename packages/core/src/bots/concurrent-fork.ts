/**
 * Canonical bot chats stay the coordinator. One in-flight turn runs on the
 * parent. Each additional pending human piece gets its own sub-agent.
 */

import type { ImagePart, MessagePart, MessageReplyTo, SessionMessage, SessionRecord } from '../types.js';
import type { SqliteStateStore } from '../storage.js';
import { listPendingHumanWork } from '../session/human-continuation.js';
import { assertWriterClaim, WriterClaimError } from '../session/writer-claim.js';
import { inheritBotIdentityMetadata } from '../memory/bot-memory-scope.js';
import { childPermissionMode, inheritBotAllowlists, inheritModelOverride } from '../runtime/spawn-policy.js';
import { inheritForkContextGraphMetadata, syncForkArtifactsToParentGraph } from '../session/bot-context-graph.js';
import { embedReplyQuotes, REPLY_QUOTE_MARKER } from '../reply-quote.js';
import { bindInheritedImages, cleanupForkCopiedFiles, forkOpeningMessage, inheritForkRetrievalMetadata, visibleTaskText } from './fork-inheritance.js';
import { sharedMessageVisible } from './shared-context-isolation.js';
import { childSessionTrace } from '../stores/trace-visible.js';
import { boundForegroundReceiptId, goalScope, settleGoalExecution, type GoalRuntimeHost } from './goals/runtime-host.js';
import { GOAL_CONTROL_KEY_PREFIX } from './goals/running-control.js';

export interface WorkPiece {
  id: string;
  text: string;
  /** Set when the source message carries images or attachment references but no visible text. */
  hasAttachment?: boolean;
  replyTo?: MessageReplyTo;
}

export interface ConcurrentForkPlan {
  parentPieceId?: string;
  forks: WorkPiece[];
}

export interface ConcurrentForkRef {
  sourceMessageId: string;
  childSessionId: string;
  status: 'running' | 'idle' | 'failed';
}

export const CONCURRENT_FORKS_KEY = 'concurrentBotForks';
export const COORDINATOR_NOTE_PREFIX = '【协调】';

const activeWorkPiece = new Map<string, string>();

export function planConcurrentBotForks(input: {
  inFlight: boolean;
  activePieceId?: string;
  pending: readonly WorkPiece[];
  /** Pending piece whose goal the foreground turn is already bound to; kept in the foreground when idle. */
  boundPieceId?: string;
}): ConcurrentForkPlan {
  const pending = input.pending.filter((piece) => piece.id && (piece.text.trim() || piece.hasAttachment));
  if (!input.inFlight) {
    const bound = pending.find((piece) => piece.id === input.boundPieceId);
    if (bound) return { parentPieceId: bound.id, forks: pending.filter((piece) => piece !== bound) };
    if (pending.length <= 1) return { parentPieceId: pending[0]?.id, forks: [] };
    return { parentPieceId: pending[0]!.id, forks: pending.slice(1) };
  }
  if (input.activePieceId) {
    return {
      parentPieceId: input.activePieceId,
      forks: pending.filter((piece) => piece.id !== input.activePieceId)
    };
  }
  if (pending.length <= 1) return { parentPieceId: pending[0]?.id, forks: [] };
  return { parentPieceId: pending[0]!.id, forks: pending.slice(1) };
}

export function rememberActiveWorkPiece(sessionId: string, pieceId: string | undefined): void {
  if (pieceId) activeWorkPiece.set(sessionId, pieceId);
}

export function activeWorkPieceId(sessionId: string): string | undefined {
  return activeWorkPiece.get(sessionId);
}

export function clearActiveWorkPiece(sessionId: string): void {
  activeWorkPiece.delete(sessionId);
}

export function parseConcurrentForks(metadata: Record<string, unknown> | undefined): ConcurrentForkRef[] {
  const raw = metadata?.[CONCURRENT_FORKS_KEY];
  if (!Array.isArray(raw)) return [];
  const forks: ConcurrentForkRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.sourceMessageId !== 'string' || typeof row.childSessionId !== 'string') continue;
    const status = row.status === 'idle' || row.status === 'failed' || row.status === 'running' ? row.status : 'running';
    forks.push({ sourceMessageId: row.sourceMessageId, childSessionId: row.childSessionId, status });
  }
  return forks;
}

function pieceText(message: SessionMessage | undefined): string {
  if (!message) return '';
  return visibleTaskText(
    message.parts
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  );
}

function pieceHasAttachment(message: SessionMessage | undefined): boolean {
  if (!message) return false;
  return message.parts.some((part) => partCarriesAttachment(part));
}

function partCarriesAttachment(part: SessionMessage['parts'][number]): boolean {
  if (part.type === 'image') return true;
  if (part.type !== 'text') return false;
  return (part.contextSources?.length ?? 0) > 0 || (part.attachmentRefs?.length ?? 0) > 0;
}

export function pendingBotWorkPieces(store: SqliteStateStore, sessionId: string): WorkPiece[] {
  const waiting = listPendingHumanWork(store, sessionId);
  // Nothing waiting means no piece and no fork: skip folding the whole transcript,
  // which runSession otherwise paid on every start of a canonical bot chat.
  if (waiting.length === 0) return [];
  const messages = new Map(store.foldMessages(sessionId).map((message) => [message.id, message]));
  const pieces: WorkPiece[] = [];
  const goalIntake = store.getDaemonControl<Record<string, string>>(`bot.goal-intake:${sessionId}`) ?? {};
  for (const pending of waiting) {
    if (goalIntake[pending.id] && !goalIntake[pending.id]!.startsWith('goal_')) continue;
    const message = messages.get(pending.id);
    if (message && !sharedMessageVisible(store, sessionId, message)) continue;
    const text = pieceText(message);
    const hasAttachment = pieceHasAttachment(message);
    if (!text && !hasAttachment) continue;
    pieces.push({
      id: pending.id,
      text,
      ...(hasAttachment ? { hasAttachment: true } : {}),
      ...(message?.replyTo ? { replyTo: message.replyTo } : {})
    });
  }
  return pieces;
}

function isCanonicalBotChat(session: SessionRecord | undefined): session is SessionRecord {
  return session?.mode === 'chat' && session.metadata?.canonicalBotChat === true;
}

function latestAssistant(store: SqliteStateStore, sessionId: string): string {
  const messages = store.foldMessages(sessionId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'assistant') continue;
    const text = pieceText(message);
    if (text) return text;
  }
  return '';
}

function deliverNote(store: SqliteStateStore, sessionId: string, key: string, text: string): void {
  try {
    store.appendMessage(sessionId, 'system', [{ type: 'text', text }], { key });
  } catch {
    try {
      store.enqueueSteer(sessionId, text, { target: 'next-step', role: 'system', key });
    } catch {
      /* The parent turn owns the transcript; the child result stays on the child. */
    }
  }
}

function writeForks(store: SqliteStateStore, sessionId: string, forks: ConcurrentForkRef[]): void {
  const session = store.getSession(sessionId);
  if (!session) return;
  store.updateSession(sessionId, {
    metadata: { ...session.metadata, [CONCURRENT_FORKS_KEY]: forks }
  });
}

export function coordinatorNote(childSessionId: string, excerpt: string): string {
  return `${COORDINATOR_NOTE_PREFIX}这段并发工作已交给子代理 ${childSessionId}。你是协调者，不要亲自重做。\n任务摘录：${excerpt.slice(0, 240)}`;
}

function coordinatorTaskText(message: SessionMessage): string {
  return visibleTaskText(
    message.parts
      .filter((part) => !(part.type === 'text' && part.text.startsWith(REPLY_QUOTE_MARKER)))
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  );
}

export function coordinatorViewOf(session: SessionRecord, messages: SessionMessage[]): SessionMessage[] {
  const forks = parseConcurrentForks(session.metadata);
  if (forks.length === 0 && !messages.some(isGoalControlReceipt)) return messages;
  const bySource = new Map(forks.map((fork) => [fork.sourceMessageId, fork]));
  return messages.map((message) => {
    if (isGoalControlReceipt(message)) {
      return {
        ...message,
        replyTo: undefined,
        parts: [{ type: 'text', text: '【协调】用户发来一条任务栈指令，已由任务栈处理，见 [goal coordination] 回执。这不是当前目标的新需求，不要据此改变当前工作。' }]
      };
    }
    const fork = bySource.get(message.id);
    if (!fork || message.role !== 'user') return message;
    return {
      ...message,
      parts: [{ type: 'text', text: coordinatorNote(fork.childSessionId, coordinatorTaskText(message)) }]
    };
  });
}

function isGoalControlReceipt(message: SessionMessage): boolean {
  return message.role === 'user' && message.key?.startsWith(GOAL_CONTROL_KEY_PREFIX) === true;
}

export interface ConcurrentForkHost {
  store: SqliteStateStore;
  runSession(sessionId: string): Promise<unknown>;
  log: { warn(message: string, details?: unknown): void };
  emitTrace?(sessionId: string, event: { kind: 'child_session' | 'cg_compaction'; payload: Record<string, unknown> }): void;
  /** Settle a forked child that carries a durable goal. Absent hosts only deliver the note. */
  goalHost?(): GoalRuntimeHost;
}

function forkPlan(store: SqliteStateStore, session: SessionRecord, inFlight: boolean, pending: readonly WorkPiece[]): ConcurrentForkPlan {
  const sessionId = session.id;
  const boundPieceId = inFlight ? undefined : boundForegroundReceiptId(store, session, pending.map((piece) => piece.id));
  const plan = planConcurrentBotForks({ inFlight, activePieceId: activeWorkPieceId(sessionId), pending, boundPieceId });
  if (!inFlight) rememberActiveWorkPiece(sessionId, plan.parentPieceId ?? pending[0]?.id);
  return plan;
}

export function applyConcurrentBotForks(host: ConcurrentForkHost, sessionId: string, inFlight: boolean): string[] {
  const session = host.store.getSession(sessionId);
  if (!isCanonicalBotChat(session)) return [];
  const pending = pendingBotWorkPieces(host.store, sessionId);
  const plan = forkPlan(host.store, session, inFlight, pending);
  const known = parseConcurrentForks(session.metadata);
  const knownSources = new Set(known.map((fork) => fork.sourceMessageId));
  const created: ConcurrentForkRef[] = [];
  for (const piece of plan.forks) {
    if (knownSources.has(piece.id)) continue;
    const child = spawnWorkChild(host, session, piece);
    host.emitTrace?.(sessionId, childSessionTrace(child.id, 'concurrent-bot-work'));
    created.push({ sourceMessageId: piece.id, childSessionId: child.id, status: 'running' });
    knownSources.add(piece.id);
    runFork(host, sessionId, child.id);
  }
  if (created.length > 0) writeForks(host.store, sessionId, [...known, ...created]);
  return created.map((fork) => fork.childSessionId);
}

function runFork(host: ConcurrentForkHost, sessionId: string, childId: string): void {
  void Promise.resolve(host.runSession(childId)).then(
    () => finishSuccessfulFork(host, sessionId, childId),
    (error: unknown) => finishFailedFork(host, sessionId, childId, error)
  ).catch(error => host.log.warn('Concurrent bot fork did not finish', { sessionId, childId, error: String(error) }));
}

function forkNeverStarted(child: SessionRecord | undefined, assistant: string): boolean {
  return Boolean(child?.metadata.botGoalId && !child.metadata.botGoalExecutionId && !child.metadata.outcome && !assistant);
}

async function finishSuccessfulFork(host: ConcurrentForkHost, sessionId: string, childId: string): Promise<void> {
  try {
    const child = host.store.getSession(childId);
    const assistant = latestAssistant(host.store, childId);
    if (!forkNeverStarted(child, assistant)) {
      const summary = assistant || '子代理没有留下文字结果。';
      deliverNote(host.store, sessionId, `bot-fork-result:${childId}`, `【子代理完成】${childId}\n${summary.slice(0, 4000)}`);
    }
    finishFork(host.store, sessionId, childId, 'idle');
    try {
      await syncForkArtifactsToParentGraph({
        store: host.store,
        parentSessionId: sessionId,
        childSessionId: childId,
        emitTrace: host.emitTrace ? (sid, ev) => host.emitTrace?.(sid, ev) : undefined
      });
    } catch {
      /* Context Graph sync is strictly fail-open */
    }
  } finally {
    await settleForkGoal(host, childId);
  }
}

async function finishFailedFork(host: ConcurrentForkHost, sessionId: string, childId: string, error: unknown): Promise<void> {
  try {
    deliverNote(host.store, sessionId, `bot-fork-result:${childId}`, `【子代理失败】${childId}\n${String(error).slice(0, 500)}`);
    finishFork(host.store, sessionId, childId, 'failed');
    host.log.warn('Concurrent bot sub-agent failed', { sessionId, childId, error: String(error) });
  } finally {
    await settleForkGoal(host, childId, error);
  }
}

/** A fork that owns a durable goal must settle it; the coordinator note is not the result. */
async function settleForkGoal(host: ConcurrentForkHost, childId: string, error?: unknown): Promise<void> {
  const child = host.store.getSession(childId);
  if (!child || !goalScope(host.store, child)) return;
  const goalHost = host.goalHost?.();
  const runtime: GoalRuntimeHost = goalHost ?? {
    store: host.store,
    isRunning: () => false,
    cancel: () => undefined,
    run: async () => undefined,
    capabilities: () => ({ registeredTools: [], enabledStrategies: [] })
  };
  try {
    await settleGoalExecution(runtime, childId, error);
  } catch (settleError) {
    host.log.warn('Concurrent bot fork did not settle its goal', { childId, error: String(settleError) });
  }
}

function finishFork(
  store: SqliteStateStore,
  sessionId: string,
  childSessionId: string,
  status: ConcurrentForkRef['status']
): void {
  try {
    store.transaction(() => {
      const session = store.getSession(sessionId);
      if (!session) return;
      assertWriterClaim({ sessionId, activeWriterRunId: session.activeWriterRunId, boundWriterRunId: store.getLocalWriterId(sessionId) });
      const forks = parseConcurrentForks(session.metadata).map((fork) =>
        fork.childSessionId === childSessionId ? { ...fork, status } : fork
      );
      writeForks(store, sessionId, forks);
    });
  } catch (error) {
    if (!(error instanceof WriterClaimError)) throw error;
  }
}

function forkGoalWork(host: ConcurrentForkHost, parent: SessionRecord, goalId: string | undefined): Record<string, unknown> {
  if (!goalId?.startsWith('goal_')) return {};
  const scope = goalScope(host.store, parent);
  const goal = scope?.service.get(scope.botId, goalId);
  const execution = goal ? scope?.service.executions(scope.botId, goalId).find(item => item.id === goal.activeExecutionId && item.status === 'running') : undefined;
  if (!scope || !goal || !execution) return { botGoalId: goalId, botGoalScopeSessionId: parent.id };
  return {
    botGoalId: goalId, botGoalScopeSessionId: parent.id, botGoalWorker: true,
    botGoalWorkerRevision: goal.revision, botGoalWorkerExecutionId: execution.id, botGoalWorkerFence: execution.fence
  };
}

function openingImageCopies(store: SqliteStateStore, opening: readonly MessagePart[]): Map<string, ImagePart> {
  const copies = new Map<string, ImagePart>();
  for (const part of opening) {
    if (part.type !== 'image') continue;
    // Fork image copies end their lineage with the immediate source asset.
    const sourceId = store.getImageAsset(part.assetId)?.derivedFromIds?.at(-1);
    if (sourceId) copies.set(sourceId, part);
  }
  return copies;
}

function rebindQuotedImages(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  original: SessionMessage,
  opening: readonly MessagePart[],
  copiedFiles?: string[]
): SessionMessage {
  const copies = openingImageCopies(store, opening);
  const parts = original.parts.flatMap((part): MessagePart[] => {
    if (part.type !== 'image') return [part];
    const existing = copies.get(part.assetId);
    if (existing) return [existing];
    const [copy] = bindInheritedImages(store, parentId, childId, [part], undefined, copiedFiles);
    if (copy?.type !== 'image') return [];
    copies.set(part.assetId, copy);
    return [copy];
  });
  return { ...original, parts };
}

function openingWithReply(
  store: SqliteStateStore,
  parentId: string,
  childId: string,
  piece: WorkPiece,
  opening: MessagePart[],
  copiedFiles?: string[]
): MessagePart[] {
  if (!piece.replyTo) return opening;
  const synthetic: SessionMessage = {
    id: piece.id,
    sessionId: parentId,
    role: 'user',
    parts: opening,
    createdAt: '',
    replyTo: piece.replyTo
  };
  const [embedded] = embedReplyQuotes([synthetic], (messageId) => {
    const original = loadVisibleQuote(store, parentId, messageId);
    return original?.role === 'assistant' ? rebindQuotedImages(store, parentId, childId, original, opening, copiedFiles) : undefined;
  });
  return embedded?.parts ?? opening;
}

function loadVisibleQuote(store: SqliteStateStore, parentId: string, messageId: string): SessionMessage | undefined {
  const original = store.readHistoryById?.(parentId, messageId);
  if (!original || !sharedMessageVisible(store, parentId, original)) return undefined;
  return original;
}

function visibleForkSourceParts(store: SqliteStateStore, parentId: string, pieceId: string): MessagePart[] | undefined {
  const source = store.foldMessages(parentId).find((message) => message.id === pieceId);
  if (!source || !sharedMessageVisible(store, parentId, source)) return undefined;
  return source.parts;
}

function spawnWorkChild(host: ConcurrentForkHost, parent: SessionRecord, piece: WorkPiece): SessionRecord {
  const botId = typeof parent.metadata?.botId === 'string' ? parent.metadata.botId : undefined;
  const permissionMode = childPermissionMode(parent.metadata);
  const goalId = host.store.getDaemonControl<Record<string,string>>(`bot.goal-intake:${parent.id}`)?.[piece.id];
  const copiedFiles: string[] = [];
  try {
    return host.store.transaction(() => {
      const child = host.store.createSession({
        title: `子任务: ${piece.text.slice(0, 40)}`,
        mode: 'subagent',
        agentId: parent.agentId,
        taskId: parent.taskId,
        parentSessionId: parent.id,
        background: true,
        metadata: {
          ...forkGoalWork(host, parent, goalId),
          parentSessionId: parent.id,
          spawnSource: 'concurrent-bot-work',
          sourceMessageId: piece.id,
          subagentRole: parent.agentId,
          ...(botId ? { botId } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...inheritBotAllowlists(parent.metadata, {
            agentAllowedTools: host.store.getAgent(parent.agentId)?.allowedTools
          }),
          ...inheritModelOverride(parent.metadata),
          ...inheritBotIdentityMetadata(parent, host.store),
          ...inheritForkRetrievalMetadata(parent.metadata),
          ...inheritForkContextGraphMetadata(host.store, parent)
        }
      });
      const opening = forkOpeningMessage({
        store: host.store,
        parentSessionId: parent.id,
        childSessionId: child.id,
        taskText: piece.text,
        triggerParts: visibleForkSourceParts(host.store, parent.id, piece.id),
        copiedFiles
      });
      host.store.appendMessage(child.id, 'user', openingWithReply(host.store, parent.id, child.id, piece, opening, copiedFiles));
      return child;
    });
  } catch (err) {
    cleanupForkCopiedFiles(copiedFiles);
    throw err;
  }
}
