'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import {
  fetchImBots,
  fetchImEvents,
  fetchImEventsPage,
  fetchImMemories,
  postImEvent,
  updateImChannelStatus,
  upsertImMemory,
} from '@/lib/stage-a-bridge';
import { subscribeImEvents } from '@/lib/stage-a-sse';
import { startPollTimer } from '@/lib/poll-timer';
import type {
  ImBotOption,
  ImBotStatusPayload,
  ImChannelRecord,
  ImEventKind,
  ImEventPage,
  ImEventRecord,
  ImKbPrReceiptPayload,
  ImSharedMemoryRecord,
  ImStreamNotification,
} from '@/lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

export interface ImChannelDetailProps {
  channel: ImChannelRecord;
  onChannelChange: (channel: ImChannelRecord) => void;
  parentTitle?: string;
  onOpenKnowledgePr?: (proposalId?: string) => void;
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void;
}

type StreamConnectionState = 'connecting' | 'live' | 'offline';
type BotStatusMap = Record<string, ImBotStatusPayload>;
type TranslateFn = (key: MessageKey, vars?: Record<string, string | number>) => string;

const MAX_PAGES_PER_LOAD = 10;

const POST_KINDS: ImEventKind[] = [
  'text',
  'fact_proposal',
  'artifact_ref',
  'task_receipt',
  'approval_request',
  'conflict_alert',
];

const KNOWN_PROPOSAL_STATUSES = new Set(['pending', 'approved', 'merged', 'rejected']);

const STREAM_DOT_CLASS: Record<StreamConnectionState, string> = {
  live: styles.dotOk,
  connecting: styles.dotLoading,
  offline: styles.dotWarn,
};

const STREAM_LABEL_KEY: Record<StreamConnectionState, MessageKey> = {
  live: 'stageABridge.im.streamLive',
  connecting: 'stageABridge.im.streamConnecting',
  offline: 'stageABridge.im.streamOffline',
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function upsertMergedEvent(
  byId: Map<string, ImEventRecord>,
  idBySeq: Map<number, string>,
  event: ImEventRecord,
): void {
  const prevId = idBySeq.get(event.seq);
  if (prevId && prevId !== event.id) byId.delete(prevId);
  idBySeq.set(event.seq, event.id);
  byId.set(event.id, event);
}

function mergeEvents(previous: ImEventRecord[], incoming: ImEventRecord[]): ImEventRecord[] {
  if (incoming.length === 0) return previous;
  const byId = new Map<string, ImEventRecord>();
  const idBySeq = new Map<number, string>();
  for (const event of [...previous, ...incoming]) upsertMergedEvent(byId, idBySeq, event);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function isSameMemory(item: ImSharedMemoryRecord, incoming: ImSharedMemoryRecord): boolean {
  if (item.id === incoming.id) return true;
  return item.scopeKind === incoming.scopeKind && item.key === incoming.key;
}

function mergeMemory(
  previous: ImSharedMemoryRecord[],
  incoming: ImSharedMemoryRecord,
): ImSharedMemoryRecord[] {
  const index = previous.findIndex((item) => isSameMemory(item, incoming));
  if (index < 0) return [...previous, incoming];
  const next = [...previous];
  next[index] = incoming;
  return next;
}

function mergeMemories(
  base: ImSharedMemoryRecord[],
  updates: ImSharedMemoryRecord[],
): ImSharedMemoryRecord[] {
  let next = base;
  for (const memory of updates) next = mergeMemory(next, memory);
  return next;
}

function removeBotStatus(previous: BotStatusMap, botId: string): BotStatusMap {
  if (!(botId in previous)) return previous;
  const next = { ...previous };
  delete next[botId];
  return next;
}

function applyBotStatus(previous: BotStatusMap, bot: ImBotStatusPayload): BotStatusMap {
  if (bot.status === 'thinking' || bot.status === 'error') {
    return { ...previous, [bot.botId]: bot };
  }
  return removeBotStatus(previous, bot.botId);
}

function clearBotThinkingIfReply(previous: BotStatusMap, event: ImEventRecord): BotStatusMap {
  if (event.senderKind !== 'bot') return previous;
  if (previous[event.senderId]?.status !== 'thinking') return previous;
  return removeBotStatus(previous, event.senderId);
}

function clearBotThinkingFromEvents(previous: BotStatusMap, events: ImEventRecord[]): BotStatusMap {
  let next = previous;
  for (const event of events) next = clearBotThinkingIfReply(next, event);
  return next;
}

function appendBotMention(body: string, botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed) return body;
  const token = `@${trimmed} `;
  if (!body) return token;
  return /\s$/.test(body) ? `${body}${token}` : `${body} ${token}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function nonEmptyString(value: unknown): string | undefined {
  const trimmed = trimmedString(value);
  return trimmed || undefined;
}

function normalizeBotOption(item: unknown): ImBotOption | null {
  if (!isPlainRecord(item)) return null;
  const id = nonEmptyString(item.id);
  if (!id) return null;
  return { id, name: trimmedString(item.name) };
}

function pushUniqueBotOption(result: ImBotOption[], seen: Set<string>, item: unknown): void {
  const bot = normalizeBotOption(item);
  if (!bot || seen.has(bot.id)) return;
  seen.add(bot.id);
  result.push(bot);
}

function sanitizeBotOptions(items: unknown): ImBotOption[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: ImBotOption[] = [];
  for (const item of items) pushUniqueBotOption(result, seen, item);
  return result;
}

function formatBotOptionLabel(bot: ImBotOption): string {
  const name = trimmedString(bot.name);
  return name && name !== bot.id ? `${name} (@${bot.id})` : `@${bot.id}`;
}

function readStructuredProposalId(event: ImEventRecord): string | undefined {
  const data = (event as { structuredData?: unknown }).structuredData;
  if (!isPlainRecord(data)) return undefined;
  return nonEmptyString(data.proposalId) ?? nonEmptyString(data.proposal_id);
}

function readEvidenceRefId(item: unknown): string | undefined {
  if (!isPlainRecord(item) || item.kind !== 'eakb_span') return undefined;
  return nonEmptyString(item.ref);
}

function readEvidenceProposalId(refs: ImEventRecord['evidenceRefs']): string | undefined {
  if (!Array.isArray(refs)) return undefined;
  for (const item of refs) {
    const ref = readEvidenceRefId(item);
    if (ref) return ref;
  }
  return undefined;
}

function readReceiptProposalId(event: ImEventRecord): string | undefined {
  return readStructuredProposalId(event) ?? readEvidenceProposalId(event.evidenceRefs);
}

function localizedProposalStatus(status: string, t: TranslateFn): string {
  if (KNOWN_PROPOSAL_STATUSES.has(status)) {
    return t(`stageABridge.eakb.statuses.${status}` as MessageKey);
  }
  return status;
}

function botDisplayName(item: ImBotStatusPayload): string {
  const name = trimmedString(item.botName);
  return name || item.botId;
}

function createTrackedStreamFetch(onLive: () => void): typeof fetch | undefined {
  if (typeof globalThis.fetch !== 'function') return undefined;
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (response.ok && response.body) onLive();
    return response;
  };
}

function maxNextSeq(cursor: number, page: ImEventPage): number {
  let next = Math.max(cursor, page.nextSeq);
  for (const event of page.events) {
    if (event.seq > next) next = event.seq;
  }
  return next;
}

function shouldDrainMore(page: ImEventPage, cursor: number, next: number): boolean {
  return page.hasMore && next > cursor;
}

async function loadEventsPage(channelId: string, cursor: number): Promise<ImEventPage> {
  if (typeof fetchImEventsPage === 'function') return fetchImEventsPage(channelId, cursor);
  const events = await fetchImEvents(channelId, cursor);
  return { events, nextSeq: Math.max(cursor, ...events.map((event) => event.seq)), hasMore: false };
}

interface IncrementalEventsBatch {
  events: ImEventRecord[];
  nextSeq: number;
  drained: boolean;
}

async function fetchIncrementalEvents(
  channelId: string,
  afterSeq: number,
): Promise<IncrementalEventsBatch> {
  const collected: ImEventRecord[] = [];
  let cursor = afterSeq;
  let drained = false;
  for (let pages = 0; pages < MAX_PAGES_PER_LOAD; pages += 1) {
    const page = await loadEventsPage(channelId, cursor);
    collected.push(...page.events);
    const next = maxNextSeq(cursor, page);
    const more = shouldDrainMore(page, cursor, next);
    cursor = next;
    if (!more) {
      drained = true;
      break;
    }
  }
  return { events: collected, nextSeq: cursor, drained };
}

interface NotificationDispatchContext {
  lastSeqRef: { current: number };
  historyDrainedRef: { current: boolean };
  memoryVersionRef: { current: number };
  sseMemoriesRef: { current: ImSharedMemoryRecord[] };
  setEvents: (updater: (previous: ImEventRecord[]) => ImEventRecord[]) => void;
  setMemories: (updater: (previous: ImSharedMemoryRecord[]) => ImSharedMemoryRecord[]) => void;
  setBotStatuses: (updater: (previous: BotStatusMap) => BotStatusMap) => void;
  setLatestReceipt: (receipt: ImKbPrReceiptPayload) => void;
  onChannelChangeRef: { current: (channel: ImChannelRecord) => void };
  onKnowledgePrSubmittedRef: { current: ((receipt: ImKbPrReceiptPayload) => void) | undefined };
}

type NotificationHandlerMap = {
  [K in ImStreamNotification['type']]: (
    notification: Extract<ImStreamNotification, { type: K }>,
    ctx: NotificationDispatchContext,
  ) => void;
};

const NOTIFICATION_HANDLERS: NotificationHandlerMap = {
  im_event(notification, ctx) {
    if (ctx.historyDrainedRef.current) {
      ctx.lastSeqRef.current = Math.max(ctx.lastSeqRef.current, notification.event.seq);
    }
    ctx.setEvents((previous) => mergeEvents(previous, [notification.event]));
    ctx.setBotStatuses((previous) => clearBotThinkingIfReply(previous, notification.event));
  },
  im_channel_updated(notification, ctx) {
    ctx.onChannelChangeRef.current(notification.channel);
  },
  im_memory_updated(notification, ctx) {
    ctx.memoryVersionRef.current += 1;
    ctx.sseMemoriesRef.current = mergeMemory(ctx.sseMemoriesRef.current, notification.memory);
    ctx.setMemories((previous) => mergeMemory(previous, notification.memory));
  },
  im_kb_pr_submitted(notification, ctx) {
    ctx.setLatestReceipt(notification.receipt);
    ctx.onKnowledgePrSubmittedRef.current?.(notification.receipt);
  },
  im_bot_status(notification, ctx) {
    ctx.setBotStatuses((previous) => applyBotStatus(previous, notification.bot));
  },
};

function dispatchNotification(
  notification: ImStreamNotification,
  ctx: NotificationDispatchContext,
): void {
  const handler = NOTIFICATION_HANDLERS[notification.type] as
    | ((item: ImStreamNotification, target: NotificationDispatchContext) => void)
    | undefined;
  handler?.(notification, ctx);
}

function useChannelStream(
  channelId: string,
  ctx: NotificationDispatchContext,
  updateStreamState: (next: StreamConnectionState) => void,
): void {
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  useEffect(() => {
    if (typeof subscribeImEvents !== 'function') return undefined;
    let closed = false;
    updateStreamState('connecting');
    const markLive = () => {
      if (!closed) updateStreamState('live');
    };
    const onNotification = (notification: ImStreamNotification) => {
      if (closed || notification.channelId !== channelId) return;
      updateStreamState('live');
      dispatchNotification(notification, ctxRef.current);
    };
    const onError = () => {
      if (!closed) updateStreamState('offline');
    };
    const stream = subscribeImEvents(channelId, onNotification, {
      afterSeq: ctxRef.current.lastSeqRef.current,
      onError,
      fetch: createTrackedStreamFetch(markLive),
    });
    return () => {
      closed = true;
      stream?.close();
    };
  }, [channelId, updateStreamState]);
}

function applyLatestMemories(
  nextMemories: ImSharedMemoryRecord[],
  memVerBefore: number,
  memoryVersionRef: { current: number },
  sseMemoriesRef: { current: ImSharedMemoryRecord[] },
  setMemories: (next: ImSharedMemoryRecord[]) => void,
): void {
  if (memoryVersionRef.current === memVerBefore) {
    sseMemoriesRef.current = [];
    setMemories(nextMemories);
    return;
  }
  setMemories(mergeMemories(nextMemories, sseMemoriesRef.current));
}

function useChannelFeed(
  channelId: string,
  onChannelChange: (channel: ImChannelRecord) => void,
  onKnowledgePrSubmitted?: (receipt: ImKbPrReceiptPayload) => void,
) {
  const [events, setEvents] = useState<ImEventRecord[]>([]);
  const [memories, setMemories] = useState<ImSharedMemoryRecord[]>([]);
  const [error, setError] = useState('');
  const [streamState, setStreamState] = useState<StreamConnectionState>('connecting');
  const [botStatuses, setBotStatuses] = useState<BotStatusMap>({});
  const [latestReceipt, setLatestReceipt] = useState<ImKbPrReceiptPayload | null>(null);
  const lastSeqRef = useRef(0);
  const historyDrainedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const memoryVersionRef = useRef(0);
  const sseMemoriesRef = useRef<ImSharedMemoryRecord[]>([]);
  const streamStateRef = useRef<StreamConnectionState>('connecting');
  const activeRef = useRef(true);
  const channelIdRef = useRef(channelId);
  const onChannelChangeRef = useRef(onChannelChange);
  const onKnowledgePrSubmittedRef = useRef(onKnowledgePrSubmitted);
  onChannelChangeRef.current = onChannelChange;
  onKnowledgePrSubmittedRef.current = onKnowledgePrSubmitted;

  const updateStreamState = useCallback((next: StreamConnectionState) => {
    streamStateRef.current = next;
    setStreamState(next);
  }, []);

  const isCurrent = useCallback(
    (id: string) => activeRef.current && channelIdRef.current === id,
    [],
  );

  const isLatest = useCallback(
    (id: string, seq: number) => isCurrent(id) && loadSeqRef.current === seq,
    [isCurrent],
  );

  useEffect(() => {
    if (channelIdRef.current === channelId) return;
    channelIdRef.current = channelId;
    lastSeqRef.current = 0;
    historyDrainedRef.current = false;
    loadSeqRef.current += 1;
    memoryVersionRef.current = 0;
    sseMemoriesRef.current = [];
    setEvents([]);
    setMemories([]);
    setBotStatuses({});
    setLatestReceipt(null);
    setError('');
  }, [channelId]);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const applyLoadSuccess = useCallback(
    (
      batch: IncrementalEventsBatch,
      nextMemories: ImSharedMemoryRecord[],
      seq: number,
      memVerBefore: number,
    ) => {
      if (batch.drained) historyDrainedRef.current = true;
      lastSeqRef.current = Math.max(lastSeqRef.current, batch.nextSeq);
      setEvents((previous) => mergeEvents(previous, batch.events));
      setBotStatuses((previous) => clearBotThinkingFromEvents(previous, batch.events));
      if (seq !== loadSeqRef.current) return;
      applyLatestMemories(nextMemories, memVerBefore, memoryVersionRef, sseMemoriesRef, setMemories);
      setError('');
    },
    [],
  );

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const memVerBefore = memoryVersionRef.current;
    try {
      const [batch, nextMemories] = await Promise.all([
        fetchIncrementalEvents(channelId, lastSeqRef.current),
        fetchImMemories(channelId),
      ]);
      if (!isCurrent(channelId)) return;
      applyLoadSuccess(batch, nextMemories, seq, memVerBefore);
    } catch (caught) {
      if (isLatest(channelId, seq)) setError(errorText(caught));
    }
  }, [applyLoadSuccess, channelId, isCurrent, isLatest]);

  useEffect(
    () =>
      startPollTimer({
        run: load,
        delayMs: () => (streamStateRef.current === 'live' ? 15_000 : 5_000),
      }),
    [load],
  );

  useChannelStream(
    channelId,
    {
      lastSeqRef,
      historyDrainedRef,
      memoryVersionRef,
      sseMemoriesRef,
      setEvents,
      setMemories,
      setBotStatuses,
      setLatestReceipt,
      onChannelChangeRef,
      onKnowledgePrSubmittedRef,
    },
    updateStreamState,
  );

  return { events, memories, error, load, streamState, botStatuses, latestReceipt };
}

async function loadImBotsSafe(): Promise<ImBotOption[]> {
  try {
    return sanitizeBotOptions(await fetchImBots());
  } catch {
    return [];
  }
}

function useImBots(): ImBotOption[] {
  const [bots, setBots] = useState<ImBotOption[]>([]);

  useEffect(() => {
    if (typeof fetchImBots !== 'function') return undefined;
    let active = true;
    void loadImBotsSafe().then((items) => {
      if (active) setBots(items);
    });
    return () => {
      active = false;
    };
  }, []);

  return bots;
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };

  return { busy, error, run };
}

function ErrorNote({ message }: { message: string }) {
  const { t } = useI18n();
  if (!message) return null;
  return <p role="alert">{t('stageABridge.common.errorPrefix', { error: message })}</p>;
}

function TopicToggle({ channel, onChannelChange }: ImChannelDetailProps) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const open = channel.topicStatus === 'open';

  const toggle = () =>
    run(async () => {
      onChannelChange(await updateImChannelStatus(channel.id, open ? 'resolved' : 'open'));
    });

  return (
    <>
      <button type="button" className={styles.pill} disabled={busy} onClick={toggle}>
        {t(open ? 'stageABridge.im.resolveTopic' : 'stageABridge.im.reopenTopic')}
      </button>
      <ErrorNote message={error} />
    </>
  );
}

function ParentBadge({ parentChannelId, parentTitle }: { parentChannelId?: string; parentTitle?: string }) {
  const { t } = useI18n();
  if (!parentChannelId) return null;
  return (
    <span className={styles.badge}>
      {t('stageABridge.im.parentBadge', { title: parentTitle || parentChannelId })}
    </span>
  );
}

function GraphBadge({ graphId }: { graphId?: string }) {
  const { t } = useI18n();
  if (!graphId) return null;
  return <span className={styles.badge}>{t('stageABridge.im.graphIdLabel', { id: graphId })}</span>;
}

function isTopic(channel: ImChannelRecord): boolean {
  return channel.kind === 'bbs_topic' || channel.kind === 'thread';
}

function StreamStatusBadge({ state }: { state: StreamConnectionState }) {
  const { t } = useI18n();
  return (
    <span className={styles.formRow} role="status" data-testid="im-stream-status" data-stream-state={state}>
      <span className={`${styles.healthDot} ${STREAM_DOT_CLASS[state]}`} aria-hidden="true" />
      <span className={styles.badge}>{t(STREAM_LABEL_KEY[state])}</span>
    </span>
  );
}

interface ChannelHeaderProps extends ImChannelDetailProps {
  streamState: StreamConnectionState;
}

function ChannelHeader(props: ChannelHeaderProps) {
  const { t } = useI18n();
  const { channel, parentTitle, streamState } = props;
  return (
    <div className={styles.panelHead}>
      <h3 className={styles.panelTitle}>{channel.title}</h3>
      <div className={styles.formRow}>
        <span className={styles.badge}>{t(`stageABridge.im.kinds.${channel.kind}` as MessageKey)}</span>
        <span className={styles.badge}>{t(`stageABridge.im.statuses.${channel.topicStatus}` as MessageKey)}</span>
        <StreamStatusBadge state={streamState} />
        <ParentBadge parentChannelId={channel.parentChannelId} parentTitle={parentTitle} />
        <GraphBadge graphId={channel.contextGraphId} />
        {isTopic(channel) && (
          <TopicToggle key={channel.id} channel={channel} onChannelChange={props.onChannelChange} />
        )}
      </div>
    </div>
  );
}

function AutoDistillBanner({
  receipt,
  onOpenKnowledgePr,
}: {
  receipt: ImKbPrReceiptPayload | null;
  onOpenKnowledgePr?: (proposalId?: string) => void;
}) {
  const { t } = useI18n();
  if (!receipt) return null;
  return (
    <div className={styles.formRow} role="status" data-testid="im-auto-distill-notice">
      <span className={styles.statusNote}>
        {t('stageABridge.im.autoDistillNotice', {
          id: receipt.proposalId,
          status: localizedProposalStatus(receipt.status, t),
        })}
      </span>
      {onOpenKnowledgePr && (
        <button
          type="button"
          className={styles.pill}
          data-testid="im-auto-distill-view-pr"
          onClick={() => onOpenKnowledgePr(receipt.proposalId)}
        >
          {t('stageABridge.im.viewKnowledgePr')}
        </button>
      )}
    </div>
  );
}

function ReceiptPrAction({
  event,
  onOpenKnowledgePr,
}: {
  event: ImEventRecord;
  onOpenKnowledgePr: (proposalId?: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.formRow}>
      <button
        type="button"
        className={styles.pill}
        data-testid="im-receipt-view-pr"
        onClick={() => onOpenKnowledgePr(readReceiptProposalId(event))}
      >
        {t('stageABridge.im.viewKnowledgePr')}
      </button>
    </div>
  );
}

function EventRow({
  event,
  onOpenKnowledgePr,
}: {
  event: ImEventRecord;
  onOpenKnowledgePr?: (proposalId?: string) => void;
}) {
  const { t } = useI18n();
  const isReceipt = event.kind === 'kb_pr_submitted';
  const badgeClass = isReceipt ? `${styles.badge} ${styles.badgeAccent}` : styles.badge;
  return (
    <li className={styles.itemRow}>
      <div className={styles.itemMeta}>
        <span>{event.senderId}</span>
        <span className={badgeClass}>{t(`stageABridge.im.eventKinds.${event.kind}` as MessageKey)}</span>
        <time dateTime={event.createdAt}>{event.createdAt}</time>
      </div>
      <div className={styles.preBlock}>{event.body}</div>
      {isReceipt && onOpenKnowledgePr && (
        <ReceiptPrAction event={event} onOpenKnowledgePr={onOpenKnowledgePr} />
      )}
    </li>
  );
}

function EventList({
  events,
  onOpenKnowledgePr,
}: {
  events: ImEventRecord[];
  onOpenKnowledgePr?: (proposalId?: string) => void;
}) {
  const { t } = useI18n();
  if (events.length === 0) return <p className={styles.statusNote}>{t('stageABridge.im.emptyEvents')}</p>;
  return (
    <ul className={styles.itemList}>
      {events.map((event) => (
        <EventRow key={event.id} event={event} onOpenKnowledgePr={onOpenKnowledgePr} />
      ))}
    </ul>
  );
}

function BotStatusRow({ item }: { item: ImBotStatusPayload }) {
  const { t } = useI18n();
  if (item.status === 'error') {
    return (
      <p role="alert" className={styles.alertBox} data-testid={`im-bot-error-${item.botId}`}>
        {t('stageABridge.im.botError', {
          bot: botDisplayName(item),
          reason: item.reason || t('common.error'),
        })}
      </p>
    );
  }
  return (
    <p role="status" className={styles.statusNote} data-testid={`im-bot-thinking-${item.botId}`}>
      <span className={`${styles.healthDot} ${styles.dotLoading}`} aria-hidden="true" />{' '}
      {t('stageABridge.im.botThinking', { bot: botDisplayName(item) })}
    </p>
  );
}

function BotStatusBanner({ statuses }: { statuses: ImBotStatusPayload[] }) {
  if (statuses.length === 0) return null;
  return (
    <div className={styles.formStack} data-testid="im-bot-status-banner">
      {statuses.map((item) => (
        <BotStatusRow key={item.botId} item={item} />
      ))}
    </div>
  );
}

function BotMentionPicker({
  bots,
  disabled,
  onPick,
}: {
  bots: ImBotOption[];
  disabled: boolean;
  onPick: (botId: string) => void;
}) {
  const { t } = useI18n();
  const handlePick = (event: { target: { value: string } }) => {
    if (event.target.value) onPick(event.target.value);
  };
  return (
    <select
      aria-label={t('stageABridge.im.mentionBotLabel')}
      data-testid="im-mention-bot-picker"
      value=""
      disabled={disabled || bots.length === 0}
      onChange={handlePick}
    >
      <option value="">{t('stageABridge.im.mentionBotPlaceholder')}</option>
      {bots.map((bot) => (
        <option key={bot.id} value={bot.id}>
          {formatBotOptionLabel(bot)}
        </option>
      ))}
    </select>
  );
}

function PostForm({
  channelId,
  bots,
  onSaved,
}: {
  channelId: string;
  bots: ImBotOption[];
  onSaved: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [kind, setKind] = useState<ImEventKind>('text');
  const [body, setBody] = useState('');
  const { busy, error, run } = useAction();
  const blocked = busy || !body.trim();

  const submit = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    void run(async () => {
      await postImEvent(channelId, { body: body.trim(), kind });
      setBody('');
      await onSaved();
    });
  };

  const insertMention = (botId: string) => {
    setBody((previous) => appendBotMention(previous, botId));
  };

  return (
    <form className={styles.formStack} onSubmit={submit}>
      <div className={styles.formRow}>
        <select
          aria-label={t('stageABridge.im.eventKindLabel')}
          value={kind}
          onChange={(event) => setKind(event.target.value as ImEventKind)}
        >
          {POST_KINDS.map((option) => (
            <option key={option} value={option}>
              {t(`stageABridge.im.eventKinds.${option}` as MessageKey)}
            </option>
          ))}
        </select>
        <BotMentionPicker bots={bots} disabled={busy} onPick={insertMention} />
      </div>
      <textarea
        className={styles.textarea}
        aria-label={t('stageABridge.im.postPlaceholder')}
        placeholder={t('stageABridge.im.postPlaceholder')}
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
      <div className={styles.formRow}>
        <button type="submit" className={styles.pill} disabled={blocked}>
          {t('stageABridge.im.sendButton')}
        </button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

function MemoryList({ memories }: { memories: ImSharedMemoryRecord[] }) {
  const { t } = useI18n();
  if (memories.length === 0) return <p className={styles.statusNote}>{t('stageABridge.im.emptyMemories')}</p>;
  return (
    <ul className={styles.itemList}>
      {memories.map((memory) => (
        <li key={memory.id} className={styles.itemMeta}>
          <code className={styles.codeText}>{memory.key}</code>: <span>{memory.value}</span>
        </li>
      ))}
    </ul>
  );
}

function MemoryInput(props: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <input
      className={styles.inputGrow}
      aria-label={props.label}
      placeholder={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

function MemoryForm({ channelId, onSaved }: { channelId: string; onSaved: () => Promise<void> }) {
  const { t } = useI18n();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const { busy, error, run } = useAction();
  const blocked = [busy, !key.trim(), !value.trim()].includes(true);

  const submit = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (blocked) return;
    void run(async () => {
      await upsertImMemory(channelId, { scopeKind: 'channel', key: key.trim(), value: value.trim() });
      setKey('');
      setValue('');
      await onSaved();
    });
  };

  return (
    <form className={styles.formStack} onSubmit={submit}>
      <div className={styles.formRow}>
        <MemoryInput label={t('stageABridge.im.memoryKeyPlaceholder')} value={key} onChange={setKey} />
        <MemoryInput label={t('stageABridge.im.memoryValuePlaceholder')} value={value} onChange={setValue} />
        <button type="submit" className={styles.pill} disabled={blocked}>
          {t('stageABridge.im.memorySave')}
        </button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

export function ImChannelDetail({
  channel,
  onChannelChange,
  parentTitle,
  onOpenKnowledgePr,
  onKnowledgePrSubmitted,
}: ImChannelDetailProps) {
  const { t } = useI18n();
  const { events, memories, error, load, streamState, botStatuses, latestReceipt } = useChannelFeed(
    channel.id,
    onChannelChange,
    onKnowledgePrSubmitted,
  );
  const bots = useImBots();
  return (
    <section className={styles.panelCard}>
      <ChannelHeader
        channel={channel}
        onChannelChange={onChannelChange}
        parentTitle={parentTitle}
        streamState={streamState}
      />
      <AutoDistillBanner receipt={latestReceipt} onOpenKnowledgePr={onOpenKnowledgePr} />
      <h4 className={styles.panelTitle}>{t('stageABridge.im.eventsTitle')}</h4>
      <ErrorNote message={error} />
      <EventList events={events} onOpenKnowledgePr={onOpenKnowledgePr} />
      <BotStatusBanner statuses={Object.values(botStatuses)} />
      <PostForm key={channel.id} channelId={channel.id} bots={bots} onSaved={load} />
      <h4 className={styles.panelTitle}>{t('stageABridge.im.memoriesTitle')}</h4>
      <MemoryList memories={memories} />
      <MemoryForm key={channel.id} channelId={channel.id} onSaved={load} />
    </section>
  );
}
