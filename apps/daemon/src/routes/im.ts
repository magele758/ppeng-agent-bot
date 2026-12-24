import {
  AuthorizationError,
  autoDistillResolvedTopic,
  channelContextGraphId,
  compileParticipantContextMount,
  createImChannelService,
  createRuntimeImBotHost,
  dispatchImChannelBots,
  getImEventBus,
  syncImEventToContextGraph,
  ValidationError,
  type ImChannelCreateInput,
  type ImChannelRecord,
  type ImChannelService,
  type ImEventBus,
  type ImEventInput,
  type ImEventRecord,
  type ImSharedMemoryInput,
  type ImSharedMemoryRecord,
  type ImStreamNotification,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { json, sseInit } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

const SSE_KEEPALIVE_MS = 20_000;
const SSE_REPLAY_LIMIT = 200;

function plainBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Request body must be an object');
  }
  return value as Record<string, unknown>;
}

function principal(ctx: RouteContext): string {
  return ctx.auth.user?.id ?? 'local';
}

function claimedIdentity(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new AuthorizationError('IM participant identity required');
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function boundParticipantId(ctx: RouteContext, body?: Record<string, unknown>): string {
  const self = principal(ctx);
  const claimed = [
    claimedIdentity(ctx.url.searchParams.get('participantId')),
    claimedIdentity(ctx.url.searchParams.get('viewerParticipantId')),
    claimedIdentity(body?.participantId),
    claimedIdentity(body?.viewerParticipantId),
    claimedIdentity(body?.senderId)
  ];
  if (claimed.some((value) => value !== undefined && value !== self)) {
    throw new AuthorizationError('IM participant identity required');
  }
  return self;
}

function channelId(ctx: RouteContext): string {
  return ctx.requireParam('id');
}

function listNumber(value: string | null): number | undefined {
  if (value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new ValidationError('sequence values must be non-negative integers');
  return parsed;
}

function firstHeaderValue(raw: string | string[] | undefined): string {
  const text = Array.isArray(raw) ? raw[0] : raw;
  return typeof text === 'string' ? text.trim() : '';
}

function parseOptionalSeqHeader(raw: string | string[] | undefined): number | undefined {
  const text = firstHeaderValue(raw);
  if (!text) return undefined;
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function streamResumeSeq(ctx: RouteContext): number | undefined {
  const fromHeader = parseOptionalSeqHeader(ctx.request.headers['last-event-id']);
  if (fromHeader !== undefined) return fromHeader;
  return listNumber(ctx.url.searchParams.get('afterSeq'));
}

function derivedMemoryScopeId(
  scopeKind: ImSharedMemoryRecord['scopeKind'],
  channel: { id: string; spaceId?: string }
): string {
  if (scopeKind === 'global') return '';
  if (scopeKind === 'space') {
    if (!channel.spaceId) throw new ValidationError('space memories require a channel space');
    return channel.spaceId;
  }
  return channel.id;
}

function memoryScopeId(
  scopeKind: ImSharedMemoryRecord['scopeKind'],
  channel: { id: string; spaceId?: string },
  requested: unknown
): string {
  const derived = derivedMemoryScopeId(scopeKind, channel);
  if (omittedPrincipal(requested)) return derived;
  if (typeof requested !== 'string') throw new ValidationError('scopeId must be a string');
  if (requested.trim() === derived) return derived;
  throw new AuthorizationError('IM shared memory scope required');
}

function omittedPrincipal(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function sharedPrincipal(value: string): boolean {
  return value === '' || value === '*';
}

function memoryPrincipalId(ctx: RouteContext, body: Record<string, unknown>): string {
  if (omittedPrincipal(body.principalId)) return '*';
  if (typeof body.principalId !== 'string') throw new AuthorizationError('IM shared memory principal required');
  const requested = body.principalId.trim();
  if (sharedPrincipal(requested)) return '*';
  if (requested === principal(ctx)) return requested;
  throw new AuthorizationError('IM shared memory principal required');
}

function serializeChannel(channel: ImChannelRecord): ImChannelRecord & { contextGraphId: string } {
  return { ...channel, contextGraphId: channelContextGraphId(channel.id) };
}

function isEpochActiveMember(
  service: ImChannelService,
  targetChannelId: string,
  viewer: string,
  expectedEpoch?: number
): boolean {
  try {
    service.assertActiveMember(targetChannelId, viewer, expectedEpoch);
    return true;
  } catch {
    return false;
  }
}

function isNotificationVisibleToViewer(notification: ImStreamNotification, viewer: string): boolean {
  if (notification.type === 'im_event') {
    return notification.event.visibility !== 'private_receipt' || notification.event.senderId === viewer;
  }
  if (notification.type === 'im_memory_updated') {
    return notification.memory.principalId === '*' || notification.memory.principalId === viewer;
  }
  return true;
}

function writeSseFrame(
  response: ServerResponse<IncomingMessage>,
  notification: ImStreamNotification,
  id?: string
): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    const idLine = id ? `id: ${id}\n` : '';
    response.write(`${idLine}event: ${notification.type}\ndata: ${JSON.stringify(notification)}\n\n`);
  } catch {
    /* disconnected client */
  }
}

function writeSseComment(response: ServerResponse<IncomingMessage>, text: string): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    response.write(`: ${text}\n\n`);
  } catch {
    /* disconnected client */
  }
}

function attachKeepaliveAndCleanup(
  ctx: RouteContext,
  unsubscribe: () => void
): () => void {
  let closed = false;
  const timer = setInterval(() => writeSseComment(ctx.response, 'keepalive'), SSE_KEEPALIVE_MS);
  timer.unref?.();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    unsubscribe();
  };
  ctx.request.once('close', cleanup);
  ctx.response.once('close', cleanup);
  return cleanup;
}

function writeReplayPage(
  response: ServerResponse<IncomingMessage>,
  targetChannelId: string,
  viewer: string,
  events: readonly ImEventRecord[],
  cursor: number
): number {
  let nextCursor = cursor;
  for (const event of events) {
    if (event.seq > nextCursor) nextCursor = event.seq;
    const notification: ImStreamNotification = { type: 'im_event', channelId: targetChannelId, event };
    if (!isNotificationVisibleToViewer(notification, viewer)) continue;
    writeSseFrame(response, notification, String(event.seq));
  }
  return nextCursor;
}

function replayChannelEvents(
  service: ImChannelService,
  response: ServerResponse<IncomingMessage>,
  viewer: string,
  targetChannelId: string,
  afterSeq: number
): number {
  let cursor = afterSeq;
  for (let pageCount = 0; pageCount < 200; pageCount += 1) {
    const prevCursor = cursor;
    const page = service.listEventsPage(viewer, targetChannelId, {
      afterSeq: prevCursor,
      limit: SSE_REPLAY_LIMIT,
      viewerParticipantId: viewer
    });
    const writtenCursor = writeReplayPage(response, targetChannelId, viewer, page.events, prevCursor);
    cursor = Math.max(writtenCursor, page.nextSeq);
    if (!page.hasMore || page.nextSeq <= prevCursor) break;
  }
  return cursor;
}

function deliverChannelNotification(
  response: ServerResponse<IncomingMessage>,
  notification: ImStreamNotification,
  state: { lastSentSeq: number }
): void {
  if (notification.type === 'im_event') {
    if (notification.event.seq <= state.lastSentSeq) return;
    state.lastSentSeq = notification.event.seq;
    writeSseFrame(response, notification, String(notification.event.seq));
    return;
  }
  writeSseFrame(response, notification);
}

function handleChannelStream(
  ctx: RouteContext,
  service: ImChannelService,
  bus: ImEventBus
): void {
  const viewer = boundParticipantId(ctx);
  const targetChannelId = channelId(ctx);
  service.getChannel(viewer, targetChannelId);
  const initialEpoch = service.assertActiveMember(targetChannelId, viewer).membershipEpoch;
  const resumeSeq = streamResumeSeq(ctx);
  sseInit(ctx.response);
  writeSseComment(ctx.response, 'connected');
  const state = {
    lastSentSeq: resumeSeq === undefined
      ? 0
      : replayChannelEvents(service, ctx.response, viewer, targetChannelId, resumeSeq)
  };
  let cleanup: (() => void) | undefined;
  const unsubscribe = bus.subscribeChannel(targetChannelId, (notification) => {
    if (!isEpochActiveMember(service, targetChannelId, viewer, initialEpoch)) {
      cleanup?.();
      if (!ctx.response.writableEnded) ctx.response.end();
      return;
    }
    if (!isNotificationVisibleToViewer(notification, viewer)) return;
    deliverChannelNotification(ctx.response, notification, state);
  });
  cleanup = attachKeepaliveAndCleanup(ctx, unsubscribe);
}

function handleGlobalStream(
  ctx: RouteContext,
  service: ImChannelService,
  bus: ImEventBus
): void {
  const viewer = boundParticipantId(ctx);
  sseInit(ctx.response);
  writeSseComment(ctx.response, 'connected');
  const unsubscribe = bus.subscribeAll((notification) => {
    if (!isEpochActiveMember(service, notification.channelId, viewer)) return;
    if (!isNotificationVisibleToViewer(notification, viewer)) return;
    writeSseFrame(ctx.response, notification);
  });
  attachKeepaliveAndCleanup(ctx, unsubscribe);
}

function shouldAutoDistillOnPatch(previous: ImChannelRecord, updated: ImChannelRecord): boolean {
  return updated.kind === 'bbs_topic'
    && updated.topicStatus === 'resolved'
    && previous.topicStatus !== 'resolved';
}

/** HTTP surface for the unified IM fabric, including BBS topics, thread channels, Bot dispatch, and live SSE streams. */
export function imRoutes(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv = process.env): RouteSpec[] {
  const service = createImChannelService(runtime.store);
  const bus = getImEventBus(runtime.store);
  const botHost = createRuntimeImBotHost(runtime, env);
  return [
    {
      method: 'GET',
      pattern: '/api/im/channels',
      handler: (ctx) => {
        const channels = service.listChannels(principal(ctx), {
          ...(ctx.url.searchParams.get('kind') ? { kind: ctx.url.searchParams.get('kind') as ImChannelCreateInput['kind'] } : {}),
          ...(ctx.url.searchParams.get('spaceId') ? { spaceId: ctx.url.searchParams.get('spaceId')! } : {}),
          ...(ctx.url.searchParams.get('topicStatus') ? { topicStatus: ctx.url.searchParams.get('topicStatus') as ImChannelCreateInput['topicStatus'] } : {})
        }).map(serializeChannel);
        json(ctx.response, 200, { channels });
      }
    },
    {
      method: 'POST',
      pattern: '/api/im/channels',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        const channel = serializeChannel(service.createChannel(principal(ctx), body as unknown as ImChannelCreateInput));
        bus.emit({ type: 'im_channel_updated', channelId: channel.id, channel });
        json(ctx.response, 201, { channel });
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id',
      handler: (ctx) => json(ctx.response, 200, { channel: serializeChannel(service.getChannel(principal(ctx), channelId(ctx))) })
    },
    {
      method: 'PATCH',
      pattern: '/api/im/channels/:id',
      handler: async (ctx) => {
        const actor = principal(ctx);
        const id = channelId(ctx);
        const previous = service.getChannel(actor, id);
        const updated = service.updateChannel(actor, id, plainBody(await ctx.readBody()) as never);
        const channel = serializeChannel(updated);
        bus.emit({ type: 'im_channel_updated', channelId: channel.id, channel });
        if (shouldAutoDistillOnPatch(previous, updated)) {
          const autoDistill = await autoDistillResolvedTopic({
            store: runtime.store,
            principalId: actor,
            channelId: channel.id,
            previousStatus: previous.topicStatus,
            env
          });
          json(ctx.response, 200, { channel, autoDistill });
          return;
        }
        json(ctx.response, 200, { channel });
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/participants',
      handler: (ctx) => json(ctx.response, 200, { participants: service.listParticipants(principal(ctx), channelId(ctx)) })
    },
    {
      method: 'POST',
      pattern: '/api/im/channels/:id/participants',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        if (typeof body.participantId !== 'string' || !body.participantId.trim()) throw new ValidationError('participantId is required');
        const participant = service.addParticipant(principal(ctx), channelId(ctx), body.participantId, body as never);
        json(ctx.response, 201, { participant });
      }
    },
    {
      method: 'DELETE',
      pattern: '/api/im/channels/:id/participants/:participantId',
      handler: (ctx) => json(ctx.response, 200, { participant: service.removeParticipant(principal(ctx), channelId(ctx), ctx.requireParam('participantId')) })
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/events',
      handler: (ctx) => {
        const rawBeforeSeq = listNumber(ctx.url.searchParams.get('beforeSeq'));
        const page = service.listEventsPage(principal(ctx), channelId(ctx), {
          afterSeq: listNumber(ctx.url.searchParams.get('afterSeq')),
          beforeSeq: rawBeforeSeq && rawBeforeSeq > 0 ? rawBeforeSeq : undefined,
          limit: listNumber(ctx.url.searchParams.get('limit')),
          viewerParticipantId: boundParticipantId(ctx)
        });
        json(ctx.response, 200, page);
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/events/stream',
      handler: (ctx) => handleChannelStream(ctx, service, bus)
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/stream',
      handler: (ctx) => handleChannelStream(ctx, service, bus)
    },
    {
      method: 'GET',
      pattern: '/api/im/stream',
      handler: (ctx) => handleGlobalStream(ctx, service, bus)
    },
    {
      method: 'POST',
      pattern: '/api/im/channels/:id/events',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        if (body.kind === 'kb_pr_submitted') {
          throw new ValidationError('kb_pr_submitted events are reserved for system receipts');
        }
        if (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim().startsWith('imbot:')) {
          throw new ValidationError('idempotencyKey prefix imbot: is reserved');
        }
        const senderId = boundParticipantId(ctx, body);
        const id = channelId(ctx);
        const { provenance: _provenance, senderKind: _senderKind, senderId: _senderId, ...rest } = body;
        const result = service.postEvent(principal(ctx), id, { ...rest, senderId } as ImEventInput);
        if (!result.deduped) {
          bus.emit({ type: 'im_event', channelId: id, event: result.event });
          void syncImEventToContextGraph({
            store: runtime.store,
            channelId: id,
            event: result.event,
            viewerScopes: [`channel:${id}`],
            env
          });
          void dispatchImChannelBots({
            host: botHost,
            principalId: senderId,
            channelId: id,
            triggerEvent: result.event
          });
        }
        json(ctx.response, result.deduped ? 200 : 201, result);
      }
    },
    {
      method: 'POST',
      pattern: '/api/im/channels/:id/read',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        const lastReadSeq = Number(body.lastReadSeq ?? body.seq);
        if (!Number.isInteger(lastReadSeq) || lastReadSeq < 0) throw new ValidationError('lastReadSeq must be a non-negative integer');
        const participant = service.markRead(principal(ctx), channelId(ctx), boundParticipantId(ctx, body), lastReadSeq);
        json(ctx.response, 200, { participant });
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/memories',
      handler: (ctx) => json(ctx.response, 200, { memories: service.listVisibleMemories(principal(ctx), boundParticipantId(ctx), channelId(ctx)) })
    },
    {
      method: 'PUT',
      pattern: '/api/im/channels/:id/memories',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        const channel = service.getChannel(principal(ctx), channelId(ctx));
        const scopeKind = body.scopeKind as ImSharedMemoryInput['scopeKind'];
        const memory = service.upsertSharedMemory(principal(ctx), {
          ...body,
          scopeKind,
          scopeId: memoryScopeId(scopeKind, channel, body.scopeId),
          principalId: memoryPrincipalId(ctx, body),
          authorId: principal(ctx),
          sourceChannelId: typeof body.sourceChannelId === 'string' ? body.sourceChannelId : channel.id
        } as ImSharedMemoryInput);
        bus.emit({ type: 'im_memory_updated', channelId: channel.id, memory });
        json(ctx.response, 200, { memory });
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/channels/:id/context',
      handler: (ctx) => {
        const mount = compileParticipantContextMount(service, { principalId: principal(ctx), channelId: channelId(ctx), participantId: boundParticipantId(ctx) });
        json(ctx.response, 200, { mount });
      }
    },
    {
      method: 'GET',
      pattern: '/api/im/triage',
      handler: (ctx) => json(ctx.response, 200, { items: service.listTriage(principal(ctx), boundParticipantId(ctx)) })
    }
  ];
}
