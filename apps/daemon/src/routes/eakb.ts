import {
  DEFAULT_EAKB_SETTINGS,
  describeEakbConnection,
  distillGraphToEakbProposal,
  getEakbProposal,
  AppError,
  createEakbProposal,
  listEakbProposals,
  probeEakbHealth,
  readEakbSettings,
  readEakbSpan,
  reviewEakbProposal,
  searchEakbHybrid,
  ValidationError,
  writeEakbSettings,
  type CreateProposalRequest,
  type EakbClientOptions,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { json } from '../http-utils.js';
import type { RouteContext, RouteSpec } from '../routing.js';

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Request body must be an object');
  }
  return value as Record<string, unknown>;
}

function options(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv): EakbClientOptions {
  return { env, store: runtime.store };
}

function settingsView(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv) {
  const settings = readEakbSettings(runtime.store);
  const connection = describeEakbConnection(env, runtime.store);
  return { settings, defaults: DEFAULT_EAKB_SETTINGS, connection, effective: { connection } };
}

type UpstreamFailureResult = {
  reason: string;
  statusCode?: number;
  conflict?: { code?: string; message?: string };
};

function upstreamFailure(result: UpstreamFailureResult): never {
  const status = result.statusCode && result.statusCode >= 400 ? result.statusCode : 503;
  const conflictDetail = result.conflict?.message
    ? `: ${result.conflict.code ? `[${result.conflict.code}] ` : ''}${result.conflict.message}`
    : result.conflict?.code
      ? `: [${result.conflict.code}]`
      : '';
  const code = status === 409 && result.conflict?.code === 'l0_override_required'
    ? 'l0_override_required'
    : 'EAKB_UPSTREAM';
  throw new AppError(code, `EAKB request failed: ${result.reason}${conflictDetail}`, status);
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${key} is required`);
  return value.trim();
}

function resultBody<T>(result: {
  ok: boolean;
  data?: T;
  reason?: string;
  statusCode?: number;
  conflict?: { code?: string; message?: string };
}): T {
  if (!result.ok || result.data === undefined) {
    upstreamFailure({
      reason: result.reason ?? 'invalid_response',
      statusCode: result.statusCode,
      conflict: result.conflict
    });
  }
  return result.data;
}

function optionalQuery(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key)?.trim();
  return value ? value : undefined;
}

function parseLimit(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const limit = Number(raw);
  if (!Number.isFinite(limit)) throw new ValidationError('limit must be a number');
  return Math.floor(limit);
}

function proposalListQuery(url: URL): { status?: string; corpus_id?: string; source_graph_id?: string; limit?: number } {
  const query: { status?: string; corpus_id?: string; source_graph_id?: string; limit?: number } = {};
  const status = optionalQuery(url, 'status');
  const corpusId = optionalQuery(url, 'corpus_id');
  const sourceGraphId = optionalQuery(url, 'source_graph_id');
  const limit = parseLimit(optionalQuery(url, 'limit'));
  if (status) query.status = status;
  if (corpusId) query.corpus_id = corpusId;
  if (sourceGraphId) query.source_graph_id = sourceGraphId;
  if (limit !== undefined) query.limit = limit;
  return query;
}

/** HTTP adapters for EAKB Knowledge PRs and the Context Graph distillation bridge. */
export function eakbRoutes(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv = process.env): RouteSpec[] {
  const client = options(runtime, env);
  return [
    {
      method: 'GET',
      pattern: '/api/eakb/settings',
      handler: (ctx) => json(ctx.response, 200, settingsView(runtime, env))
    },
    {
      method: 'PATCH',
      pattern: '/api/eakb/settings',
      handler: async (ctx) => {
        const settings = writeEakbSettings(runtime.store, objectBody(await ctx.readBody()));
        json(ctx.response, 200, { ...settingsView(runtime, env), settings });
      }
    },
    {
      method: 'GET',
      pattern: '/api/eakb/health',
      handler: async (ctx) => json(ctx.response, 200, await probeEakbHealth(client))
    },
    {
      method: 'POST',
      pattern: '/api/eakb/search',
      handler: async (ctx) => json(ctx.response, 200, resultBody(await searchEakbHybrid(objectBody(await ctx.readBody()) as never, client)))
    },
    {
      method: 'POST',
      pattern: '/api/eakb/read-span',
      handler: async (ctx) => json(ctx.response, 200, resultBody(await readEakbSpan(objectBody(await ctx.readBody()) as never, client)))
    },
    {
      method: 'GET',
      pattern: '/api/eakb/proposals',
      handler: async (ctx) => {
        json(ctx.response, 200, resultBody(await listEakbProposals(proposalListQuery(ctx.url), client)));
      }
    },
    {
      method: 'POST',
      pattern: '/api/eakb/proposals',
      handler: async (ctx) => {
        const body = objectBody(await ctx.readBody());
        const request = { ...body, corpus_id: requireString(body, 'corpus_id'), title: requireString(body, 'title'), content: requireString(body, 'content') } as CreateProposalRequest;
        if (!Array.isArray(request.evidence_refs)) request.evidence_refs = [];
        if (!request.authority_tier) request.authority_tier = readEakbSettings(runtime.store).defaultAuthorityTier;
        json(ctx.response, 201, resultBody(await createEakbProposal(request, client)));
      }
    },
    {
      method: 'GET',
      pattern: '/api/eakb/proposals/:id',
      handler: async (ctx) => {
        const proposal = resultBody(await getEakbProposal(ctx.requireParam('id'), client));
        json(ctx.response, 200, { proposal });
      }
    },
    {
      method: 'POST',
      pattern: '/api/eakb/proposals/:id/review',
      handler: async (ctx) => {
        const body = objectBody(await ctx.readBody());
        const decision = requireString(body, 'decision');
        if (decision !== 'approve' && decision !== 'reject') throw new ValidationError('decision must be approve or reject');
        const reviewed = resultBody(await reviewEakbProposal(ctx.requireParam('id'), { ...body, decision } as never, client));
        json(ctx.response, 200, reviewed);
      }
    },
    {
      method: 'POST',
      pattern: '/api/eakb/distill',
      handler: async (ctx) => {
        const body = objectBody(await ctx.readBody());
        if (!body.bundle || typeof body.bundle !== 'object' || Array.isArray(body.bundle)) throw new ValidationError('bundle is required');
        const outcome = await distillGraphToEakbProposal({ ...body, bundle: body.bundle as never, env, store: runtime.store } as never);
        json(ctx.response, outcome.applied ? 201 : 200, outcome);
      }
    }
  ];
}
