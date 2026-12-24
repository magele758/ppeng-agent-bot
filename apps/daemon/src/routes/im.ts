import {
  AuthorizationError,
  channelContextGraphId,
  compileParticipantContextMount,
  createImChannelService,
  ValidationError,
  type ImChannelCreateInput,
  type ImChannelRecord,
  type ImEventInput,
  type ImSharedMemoryInput,
  type ImSharedMemoryRecord,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { json } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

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

/** HTTP surface for the unified IM fabric, including BBS topics and thread channels. */
export function imRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  const service = createImChannelService(runtime.store);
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
        const channel = serializeChannel(service.updateChannel(principal(ctx), channelId(ctx), plainBody(await ctx.readBody()) as never));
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
      method: 'POST',
      pattern: '/api/im/channels/:id/events',
      handler: async (ctx) => {
        const body = plainBody(await ctx.readBody());
        const senderId = boundParticipantId(ctx, body);
        const { provenance: _provenance, senderKind: _senderKind, senderId: _senderId, ...rest } = body;
        const result = service.postEvent(principal(ctx), channelId(ctx), { ...rest, senderId } as ImEventInput);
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
