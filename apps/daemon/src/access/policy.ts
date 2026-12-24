/**
 * Access class of every daemon route, keyed by `METHOD pattern`.
 *
 * The Router refuses to register a route missing from this table, so a new
 * endpoint cannot ship without an authorization decision; the contract test
 * `scripts/test/route-access-contract.test.mjs` exercises every entry.
 * Classes are documented on {@link RouteAccess}.
 */
import type { RouteContext } from '../routing.js';
import { authenticateExternalAgent } from '../external-agent-settings.js';
import {
  bodyRefs,
  bodyString,
  botRef,
  cronJobRef,
  memoryEntryRef,
  OWNER_KIND,
  registryRef,
  sessionRef,
  swarmTaskRef,
  taskRef,
  teamPlanRef,
  type OwnerLookups
} from './owners.js';
import type { OwnerRef, OwnerResource, RouteAccess, UnownedRule } from './types.js';

const PUBLIC: RouteAccess = { kind: 'public' };
const AUTHENTICATED: RouteAccess = { kind: 'authenticated' };
const ADMIN: RouteAccess = { kind: 'admin' };

function selfFiltered(resource: string): RouteAccess {
  return { kind: 'self-filtered', resource };
}

function owner(
  resource: OwnerResource,
  resolve: (ctx: RouteContext) => OwnerRef[] | Promise<OwnerRef[]>,
  unowned?: UnownedRule
): RouteAccess {
  return { kind: 'owner', resource, resolve, unowned };
}

function byParam(name: string, ref: (id: string) => OwnerRef) {
  return (ctx: RouteContext) => [ref(ctx.requireParam(name))];
}

function withRule(ref: OwnerRef, unowned: UnownedRule): OwnerRef {
  return ref.found ? { ...ref, unowned } : ref;
}

const SHARED_MEMORY_SCOPES = new Set(['team.memory', 'project.memory']);

function workspaceCloudFolderId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const binding = (body as Record<string, unknown>).workspaceBinding;
  if (!binding || typeof binding !== 'object') return undefined;
  const id = (binding as Record<string, unknown>).cloudFolderId;
  return typeof id === 'string' && id ? id : undefined;
}

/** Signed-in callers may only name themselves as `userId`; shared scopes are admin writes. */
async function memoryWriteRefs(ctx: RouteContext, l: OwnerLookups): Promise<OwnerRef[]> {
  const refs = await bodyRefs(ctx, [
    ['sessionId', (id) => sessionRef(l, id)],
    ['userId', (id) => ({ found: true, ownerId: id })]
  ]);
  const scope = await bodyString(ctx, 'scope');
  if (scope && SHARED_MEMORY_SCOPES.has(scope)) refs.push({ found: true, ownerId: undefined, unowned: 'admin' });
  return refs;
}

export function buildRoutePolicy(l: OwnerLookups): Map<string, RouteAccess> {
  const session = owner('session', byParam('id', (id) => sessionRef(l, id)));
  const swarmRun = owner(
    'swarm-run',
    byParam('id', (id) => registryRef(l, OWNER_KIND.swarmRun, id, Boolean(l.runtime.store.swarm().getRun(id))))
  );
  const swarmTask = owner('swarm-task', byParam('taskId', (id) => swarmTaskRef(l, id)));
  const orchestration = owner(
    'orchestration-run',
    byParam('id', (id) =>
      registryRef(l, OWNER_KIND.orchestrationRun, id, Boolean(l.runtime.store.orchestrator().getRun(id)))
    )
  );
  const teamPlan = owner('team-plan', byParam('id', (id) => teamPlanRef(l, id)));
  const cronJob = owner('cron-job', byParam('id', (id) => cronJobRef(l, id)), 'admin');
  const cloudFolderRef = (id: string) =>
    registryRef(l, OWNER_KIND.cloudFolder, id, Boolean(l.runtime.store.cloudFolders().get(id)));
  const cloudFolder = owner('cloud-folder', byParam('id', cloudFolderRef));
  const self = owner('user', byParam('id', (id) => ({ found: true, ownerId: id })));
  const sessionBodyRef = (key: string) => (ctx: RouteContext) =>
    bodyRefs(ctx, [[key, (id) => sessionRef(l, id)]]);
  const bindingRefs = async (ctx: RouteContext): Promise<OwnerRef[]> => {
    const folderId = workspaceCloudFolderId(await ctx.readBody());
    return folderId ? [cloudFolderRef(folderId)] : [];
  };
  const sessionCreateRefs = async (ctx: RouteContext): Promise<OwnerRef[]> => [
    ...(await bodyRefs(ctx, [['botId', (id) => withRule(botRef(l, id), 'allow')]])),
    ...(await bindingRefs(ctx))
  ];

  const entries: Array<[string, RouteAccess]> = [
    // auth + probes
    ['GET /api/version', PUBLIC],
    ['GET /api/health', PUBLIC],
    ['GET /api/readiness', PUBLIC],
    ['GET /api/auth/me', PUBLIC],
    ['POST /api/auth/logout', PUBLIC],
    ['GET /api/auth/google/start', PUBLIC],
    ['GET /api/auth/github/start', PUBLIC],
    ['GET /api/auth/google/callback', PUBLIC],
    ['GET /api/auth/github/callback', PUBLIC],

    // catalog / read-only runtime info
    ['GET /api/extensions', AUTHENTICATED],
    ['GET /api/tools', AUTHENTICATED],
    ['GET /api/agents', AUTHENTICATED],
    ['GET /api/skills', AUTHENTICATED],
    ['GET /api/optional-tool-groups', AUTHENTICATED],
    ['GET /api/doctor', ADMIN],
    ['GET /api/ops/magpie-cache', ADMIN],
    ['GET /api/workspaces', ADMIN],
    ['GET /api/background-jobs', ADMIN],
    ['POST /api/scheduler/run', ADMIN],
    ['GET /api/daemon/restart-request', ADMIN],
    ['POST /api/daemon/restart-request/ack', ADMIN],
    ['GET /api/config/effective', ADMIN],
    ['GET /api/edition/profile', AUTHENTICATED],
    ['PATCH /api/edition/profile', ADMIN],

    ['GET /api/factory/development/:machine/:repository', selfFiltered('factory')],
    ['PATCH /api/factory/development/:machine/:repository', ADMIN],
    ['POST /api/factory/development/:machine/:repository/preflight', selfFiltered('factory')],
    ['POST /api/factory/development/tasks', selfFiltered('factory')],
    ['GET /api/factory/development/decisions', selfFiltered('factory')],
    ['GET /api/factory/development/tasks/:id', selfFiltered('factory')],
    ['POST /api/factory/development/tasks/:id/control', selfFiltered('factory')],
    ['POST /api/factory/development/tasks/:id/decision', selfFiltered('factory')],
    ['GET /api/factory/delivery/tasks/:id/evidence/:digest', selfFiltered('factory')],
    ['GET /api/factory/delivery/queue', selfFiltered('factory')],
    ['GET /api/factory/delivery/tasks/:id', selfFiltered('factory')],
    ['POST /api/factory/delivery/tasks/:id/verify', selfFiltered('factory')],
    ['POST /api/factory/delivery/tasks/:id/grant', selfFiltered('factory')],
    ['POST /api/factory/delivery/tasks/:id/control', selfFiltered('factory')],
    ['POST /api/factory/delivery/tasks/:id/decision', selfFiltered('factory')],
    ['GET /api/factory/delivery/:machine/:repository', selfFiltered('factory')],
    ['PATCH /api/factory/delivery/:machine/:repository', ADMIN],
    ['POST /api/factory/delivery/:machine/:repository/preflight', selfFiltered('factory')],
    ['GET /api/factory/production/settings', ADMIN],
    ['PATCH /api/factory/production/settings', ADMIN],
    ['POST /api/factory/production/preflight', ADMIN],
    ['GET /api/factory/production/runs', ADMIN],
    ['POST /api/factory/production/runs', ADMIN],
    ['GET /api/factory/production/runs/:id', ADMIN],
    ['POST /api/factory/production/runs/:id/assess', ADMIN],
    ['GET /api/factory/settings', selfFiltered('factory')],
    ['PATCH /api/factory/settings', ADMIN],
    ['GET /api/factory/board', selfFiltered('factory')],
    ['POST /api/factory/machines/:id/probe', selfFiltered('factory')],
    ['POST /api/factory/tasks', selfFiltered('factory')],
    ['GET /api/factory/tasks/:id', selfFiltered('factory')],
    ['POST /api/factory/tasks/:id/cancel', selfFiltered('factory')],
    ['GET /api/factory/patrol', selfFiltered('factory')],
    ['PATCH /api/factory/patrol', ADMIN],
    ['POST /api/factory/patrol/run', selfFiltered('factory')],
    ['GET /api/factory/evidence', selfFiltered('factory')],
    ['GET /api/bot-work/default', selfFiltered('bot-work')],
    ['GET /api/bot-work/status', selfFiltered('bot-work')],
    ['GET /api/bot-work/tasks', selfFiltered('bot-work')],
    ['GET /api/bot-work/metrics', selfFiltered('bot-work')],
    ['POST /api/bot-work/tasks/:id/review', selfFiltered('bot-work')],
    ['POST /api/bot-work/tasks', selfFiltered('bot-work')],
    ['GET /api/bot-work/tasks/:id', selfFiltered('bot-work')],
    ['POST /api/bot-work/tasks/:id/cancel', selfFiltered('bot-work')],
    ['POST /api/bot-work/tasks/:id/retry', selfFiltered('bot-work')],
    ['POST /api/bots/:id/connections/:connectorId/invocations/:invocationId/resolve', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/cron/jobs/:id/runs', selfFiltered('cron-run')],
    ['GET /api/cron/runs/:id', selfFiltered('cron-run')],
    ['POST /api/cron/runs/:id/retry', selfFiltered('cron-run')],
    ['POST /api/cron/runs/:id/cancel', selfFiltered('cron-run')],
    ['POST /api/cron/runs/:id/publication', selfFiltered('cron-run')],
    ['GET /api/cron/settings', AUTHENTICATED],
    ['PATCH /api/cron/settings', ADMIN],
    ['GET /api/bots/:id/coaching', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['PUT /api/bots/:id/coaching', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/connections', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['PUT /api/bots/:id/connections/:connectorId', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['DELETE /api/bots/:id/connections/:connectorId', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['POST /api/bots/:id/connections/:connectorId/probe', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/connections/:connectorId/invocations', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['POST /api/bots/:id/connections/import', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],

    ['GET /api/bot-rooms', selfFiltered('bot-room')],
    ['POST /api/bot-rooms', selfFiltered('bot-room')],
    ['GET /api/bot-rooms/settings', selfFiltered('bot-room')],
    ['PATCH /api/bot-rooms/settings', selfFiltered('bot-room')],
    ['GET /api/bot-rooms/:id', selfFiltered('bot-room')],
    ['DELETE /api/bot-rooms/:id', selfFiltered('bot-room')],
    ['PATCH /api/bot-rooms/:id', selfFiltered('bot-room')],
    ['POST /api/bot-rooms/:id/members', selfFiltered('bot-room')],
    ['DELETE /api/bot-rooms/:id/members/:botId', selfFiltered('bot-room')],
    ['GET /api/bot-rooms/:id/messages', selfFiltered('bot-room')],
    ['POST /api/bot-rooms/:id/messages', selfFiltered('bot-room')],
    ['GET /api/bot-rooms/:id/attachments/:attachmentId', selfFiltered('bot-room')],
    ['GET /api/bot-rooms/:id/turns', selfFiltered('bot-room')],
    ['POST /api/bot-rooms/:id/stop', selfFiltered('bot-room')],
    ['POST /api/bot-rooms/:id/resume', selfFiltered('bot-room')],
    ['GET /api/bot-work/bots/:id/control', selfFiltered('bot-work')],
    ['POST /api/bot-work/bots/:id/control', selfFiltered('bot-work')],
    ['GET /api/bot-work/settings', AUTHENTICATED],
    ['POST /api/bot-work/settings', ADMIN],

    // Sidechats are personal; each read/write also checks current source-session access.
    ['GET /api/sidechats', selfFiltered('sidechat')],
    ['POST /api/sidechats', owner('session', sessionBodyRef('sessionId'))],
    ['GET /api/sidechats/:id', selfFiltered('sidechat')],
    ['DELETE /api/sidechats/:id', selfFiltered('sidechat')],
    ['PATCH /api/sidechats/:id', selfFiltered('sidechat')],
    ['POST /api/sidechats/:id/note', selfFiltered('sidechat')],
    ['POST /api/sidechats/:id/messages', selfFiltered('sidechat')],
    ['POST /api/sidechats/:id/retry', selfFiltered('sidechat')],
    ['POST /api/sidechats/:id/stop', selfFiltered('sidechat')],

    // sessions
    ['GET /api/sessions', selfFiltered('session')],
    ['GET /api/search/messages', selfFiltered('session')],
    ['POST /api/sessions/cancel-all', selfFiltered('session')],
    ['POST /api/sessions/bulk-delete', selfFiltered('session')],
    ['POST /api/sessions', owner('bot', sessionCreateRefs)],
    ['GET /api/sessions/team-overview', selfFiltered('session')],
    ['GET /api/obsidian/settings', ADMIN],
    ['PATCH /api/obsidian/settings', ADMIN],
    ['GET /api/obsidian/notes', ADMIN],
    ['POST /api/sessions/:id/obsidian', ADMIN],
    ['GET /api/sessions/:id/team', session],
    ['GET /api/sessions/:id/activity', session],
    ['GET /api/sessions/:id/model-view', session],
    ['GET /api/sessions/:id/context-stack', session],
    ['GET /api/sessions/:id/learning', session],
    ['POST /api/sessions/:id/learning', session],
    ['GET /api/sessions/:id/reliability', session],
    ['PATCH /api/sessions/:id/reliability', session],
    ['GET /api/sessions/:id/context-snapshots', session],
    ['GET /api/sessions/:id/history', session],
    ['GET /api/sessions/:id/history/:seq', session],
    ['GET /api/bot-context-settings', AUTHENTICATED],
    ['PATCH /api/bot-context-settings', ADMIN],
    ['GET /api/sessions/:id/tool-results/:messageId', session],
    ['DELETE /api/sessions/:id', session],
    ['GET /api/sessions/:id', session],
    [
      'PATCH /api/sessions/:id',
      owner('session', async (ctx) => [sessionRef(l, ctx.requireParam('id')), ...(await bindingRefs(ctx))])
    ],
    ['GET /api/sessions/:id/permission', session],
    ['POST /api/sessions/:id/permission', session],
    ['POST /api/sessions/:id/messages', session],
    ['POST /api/sessions/:id/run', session],
    ['POST /api/sessions/:id/stream', session],
    ['POST /api/sessions/:id/cancel', session],
    ['POST /api/sessions/:id/fork', session],
    ['POST /api/sessions/:id/steer', session],
    ['PATCH /api/sessions/:id/steer/:itemId', session],
    ['DELETE /api/sessions/:id/steer/:itemId', session],
    ['POST /api/sessions/:id/a2ui/action', session],
    ['GET /api/sessions/:id/a2ui/draft', session],
    ['PUT /api/sessions/:id/a2ui/draft', session],
    ['POST /api/sessions/:id/images/ingest-base64', session],
    ['POST /api/sessions/:id/images/fetch-url', session],
    ['GET /api/sessions/:id/images/:assetId', session],
    ['POST /api/sessions/:id/attachments/ingest-base64', session],
    ['POST /api/sessions/:id/attachments/stream', session],
    ['POST /api/sessions/:id/attachments/fetch-url', session],
    ['GET /api/sessions/:id/attachments', session],
    ['GET /api/sessions/:id/attachments/:attachmentId', session],
    ['GET /api/sessions/:id/artifacts', session],
    ['GET /api/sessions/:id/dyn-tools', session],
    ['POST /api/sessions/:id/dyn-tools/:name/retire', session],
    ['POST /api/sessions/:id/dyn-tools/:name/promote', session],
    ['GET /api/sessions/:id/goal', session],
    ['POST /api/sessions/:id/ask-user/reply', session],
    ['POST /api/sessions/:id/secure-form', session],
    ['GET /api/sessions/:id/trajectory', session],
    ['GET /api/sessions/:id/durable', session],
    ['POST /api/sessions/:id/durable/rollback', session],
    ['POST /api/sessions/:id/durable/fork', session],
    ['POST /api/sessions/:id/durable/signals', session],
    ['POST /api/sessions/:id/durable/reconcile', session],
    ['POST /api/sessions/:id/durable/steps/:stepId/resolve', session],
    ['POST /api/lab/composer-hint', owner('session', sessionBodyRef('sessionId'))],
    ['POST /api/chat', owner('session', sessionBodyRef('sessionId'))],
    ['POST /api/chat/stream', owner('session', sessionBodyRef('sessionId'))],
    [
      'GET /api/artifact/:id/download',
      owner(
        'artifact',
        byParam('id', (id) => {
          const row = l.runtime.getArtifactIndex(id);
          return row ? sessionRef(l, row.sessionId) : { found: false };
        })
      )
    ],
    [
      'GET /api/traces',
      owner('session', (ctx) => [sessionRef(l, ctx.url.searchParams.get('sessionId') ?? undefined)])
    ],

    // approvals / tasks / goals / teams
    ['GET /api/approvals', selfFiltered('approval')],
    [
      'POST /api/approvals/:id/:decision',
      owner(
        'approval',
        byParam('id', (id) => {
          const pending = l.runtime.listApprovals().find((a) => a.id === id);
          return pending ? sessionRef(l, pending.sessionId) : { found: false };
        })
      )
    ],
    ['POST /api/approval-explanations/:id', owner('approval', byParam('id', id => {
      const approval = l.runtime.store.getApproval(id);
      return approval ? sessionRef(l, approval.sessionId) : { found: false };
    }))],
    ['GET /api/tasks', selfFiltered('task')],
    ['GET /api/external-agents/connections', ADMIN],
    ['PATCH /api/external-agents/connections', ADMIN],
    ['POST /api/external-agent/v1/tasks/:id/cancel', { kind: 'external-agent', authenticate: ctx => { authenticateExternalAgent(l.runtime, ctx.request); } }],
    ['POST /api/external-agent/v1/tasks/:id/input', { kind: 'external-agent', authenticate: ctx => { authenticateExternalAgent(l.runtime, ctx.request); } }],
    ['GET /api/external-agents/settings', ADMIN],
    ['PATCH /api/external-agents/settings', ADMIN],
    ['POST /api/external-agent/v1/tasks', { kind: 'external-agent', authenticate: ctx => { authenticateExternalAgent(l.runtime, ctx.request); } }],
    ['GET /api/external-agent/v1/tasks/:id', { kind: 'external-agent', authenticate: ctx => { authenticateExternalAgent(l.runtime, ctx.request); } }],
    ['POST /api/tasks', selfFiltered('task')],
    ['GET /api/tasks/:id', owner('task', byParam('id', (id) => taskRef(l, id)))],
    ['GET /api/goals/settings', AUTHENTICATED],
    ['PATCH /api/goals/settings', ADMIN],
    ['GET /api/goals', selfFiltered('goal')],
    ['POST /api/goals', owner('session', sessionBodyRef('sessionId'))],
    [
      'GET /api/goals/:id',
      owner(
        'goal',
        byParam('id', (id) => {
          const goal = l.runtime.store.goal().get(id);
          return goal ? sessionRef(l, goal.sessionId) : { found: false };
        })
      )
    ],
    ['POST /api/teams', owner('session', sessionBodyRef('parentSessionId'))],
    ['GET /api/teams/dag/settings', AUTHENTICATED],
    ['PATCH /api/teams/dag/settings', ADMIN],
    ['GET /api/teams/plans', selfFiltered('team-plan')],
    ['POST /api/teams/plans', owner('session', sessionBodyRef('sessionId'))],
    ['GET /api/teams/plans/:id', teamPlan],
    ['POST /api/teams/plans/:id/start', teamPlan],
    ['POST /api/teams/plans/:id/resume', teamPlan],
    ['POST /api/teams/plans/:id/gates/:gate/decide', teamPlan],

    // bots + cron
    ['GET /api/bots', selfFiltered('bot')],
    ['GET /api/bots/:id/goals', selfFiltered('bot-goals')],
    ['PATCH /api/bots/:id/goals/settings', selfFiltered('bot-goals')],
    ['POST /api/bots/:id/goals/:goalId/actions', selfFiltered('bot-goals')],
    ['GET /api/bot-finish/settings', AUTHENTICATED],
    ['PATCH /api/bot-finish/settings', ADMIN],
    ['GET /api/git-checkpoints/settings', AUTHENTICATED],
    ['PATCH /api/git-checkpoints/settings', ADMIN],
    ['GET /api/sessions/:id/git-checkpoints', session],
    ['GET /api/sessions/:id/git-checkpoints/:seq/diff', session],
    ['POST /api/sessions/:id/git-checkpoints/:seq/rewind', session],
    ['DELETE /api/sessions/:id/git-checkpoints', session],
    ['GET /api/context-graph/settings', AUTHENTICATED],
    ['PATCH /api/context-graph/settings', ADMIN],
    ['GET /api/context-graph/health', AUTHENTICATED],
    ['GET /api/sessions/:id/context-graph', session],
    ['GET /api/context-graph/graphs/:graphId/nodes', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/nodes', AUTHENTICATED],
    ['GET /api/context-graph/graphs/:graphId/nodes/:nodeId', AUTHENTICATED],
    ['PATCH /api/context-graph/graphs/:graphId/nodes/:nodeId', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/conflicts/resolve', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/timeline', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/fork', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/merge', AUTHENTICATED],
    ['POST /api/context-graph/graphs/:graphId/knowledge-bundle', AUTHENTICATED],
    ['GET /api/im/channels', AUTHENTICATED],
    ['POST /api/im/channels', AUTHENTICATED],
    ['GET /api/im/channels/:id', AUTHENTICATED],
    ['PATCH /api/im/channels/:id', AUTHENTICATED],
    ['GET /api/im/channels/:id/participants', AUTHENTICATED],
    ['POST /api/im/channels/:id/participants', AUTHENTICATED],
    ['DELETE /api/im/channels/:id/participants/:participantId', AUTHENTICATED],
    ['GET /api/im/channels/:id/events', AUTHENTICATED],
    ['POST /api/im/channels/:id/events', AUTHENTICATED],
    ['POST /api/im/channels/:id/read', AUTHENTICATED],
    ['GET /api/im/channels/:id/memories', AUTHENTICATED],
    ['PUT /api/im/channels/:id/memories', AUTHENTICATED],
    ['GET /api/im/channels/:id/context', AUTHENTICATED],
    ['GET /api/im/channels/:id/stream', AUTHENTICATED],
    ['GET /api/im/channels/:id/events/stream', AUTHENTICATED],
    ['GET /api/im/stream', AUTHENTICATED],
    ['GET /api/im/triage', AUTHENTICATED],
    ['GET /api/eakb/settings', AUTHENTICATED],
    ['PATCH /api/eakb/settings', ADMIN],
    ['GET /api/eakb/health', AUTHENTICATED],
    ['POST /api/eakb/search', AUTHENTICATED],
    ['POST /api/eakb/read-span', AUTHENTICATED],
    ['GET /api/eakb/proposals', AUTHENTICATED],
    ['POST /api/eakb/proposals', AUTHENTICATED],
    ['GET /api/eakb/proposals/:id', AUTHENTICATED],
    ['POST /api/eakb/proposals/:id/review', ADMIN],
    ['POST /api/eakb/distill', AUTHENTICATED],
    ['POST /api/client-errors', AUTHENTICATED],
    ['GET /api/user/preferences', selfFiltered('bot-functional-group')],
    ['PATCH /api/user/preferences', selfFiltered('bot-functional-group')],
    ['GET /api/bot-pin-settings', selfFiltered('bot-functional-group')],
    ['PUT /api/bot-pin-settings', selfFiltered('bot-functional-group')],
    ['GET /api/bot-functional-groups', selfFiltered('bot-functional-group')],
    ['POST /api/bot-functional-groups', selfFiltered('bot-functional-group')],
    ['PATCH /api/bot-functional-groups/:id', selfFiltered('bot-functional-group')],
    ['DELETE /api/bot-functional-groups/:id', selfFiltered('bot-functional-group')],
    ['PUT /api/bots/:id/functional-group', selfFiltered('bot-functional-group')],
    ['PUT /api/bot-rooms/:id/functional-group', selfFiltered('bot-functional-group')],
    ['GET /api/bot-shared-context', selfFiltered('bot-shared-context')],
    ['PUT /api/bot-shared-context', selfFiltered('bot-shared-context')],
    ['POST /api/bots', selfFiltered('bot')],
    ['GET /api/bots/:id', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['PATCH /api/bots/:id', owner('bot', byParam('id', (id) => botRef(l, id)), 'admin')],
    ['DELETE /api/bots/:id', owner('bot', byParam('id', (id) => botRef(l, id)), 'admin')],
    ['POST /api/bots/:id/open', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/materials', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['POST /api/bots/:id/materials/:materialId/reveal', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/cron/jobs', selfFiltered('cron-job')],
    [
      'POST /api/cron/jobs',
      owner(
        'cron-job',
        (ctx) =>
          bodyRefs(ctx, [
            ['sessionId', (id) => sessionRef(l, id)],
            ['botId', (id) => botRef(l, id)]
          ]),
        'admin'
      )
    ],
    ['GET /api/cron/jobs/:id/health', cronJob],
    ['PATCH /api/cron/jobs/:id/health', cronJob],
    ['POST /api/cron/jobs/:id/resume', cronJob],
    ['GET /api/cron/jobs/:id', cronJob],
    ['PATCH /api/cron/jobs/:id', cronJob],
    ['DELETE /api/cron/jobs/:id', cronJob],

    // memory / users / tenants
    ['GET /api/memory/suppressions', selfFiltered('memory-entry')],
    ['POST /api/memory/suppressions/:id/restore', selfFiltered('memory-entry')],
    ['GET /api/memory/settings', AUTHENTICATED],
    ['PATCH /api/memory/settings', ADMIN],
    ['GET /api/memory/wiki', selfFiltered('memory-entry')],
    ['POST /api/memory/wiki/repair', selfFiltered('memory-entry')],
    ['GET /api/memory/observations', selfFiltered('memory-entry')],
    ['POST /api/memory/preview', selfFiltered('memory-entry')],
    ['POST /api/memory/dream-now', selfFiltered('memory-entry')],
    ['GET /api/users/:id/profile', self],
    ['PATCH /api/users/:id/profile', self],
    ['GET /api/memory', selfFiltered('memory-entry')],
    ['POST /api/memory', owner('memory-entry', (ctx) => memoryWriteRefs(ctx, l))],
    ['DELETE /api/memory/:id', owner('memory-entry', byParam('id', (id) => memoryEntryRef(l, id)), 'admin')],
    ['POST /api/memory/expire', ADMIN],
    ['GET /api/users', selfFiltered('user')],
    ['POST /api/users', ADMIN],
    ['GET /api/users/:id', self],
    ['GET /api/tenants', AUTHENTICATED],
    ['POST /api/tenants', ADMIN],
    ['PUT /api/tenants/:id/members/:userId', ADMIN],

    // swarm / orchestration
    ['GET /api/swarm/runs', selfFiltered('swarm-run')],
    [
      'POST /api/swarm/runs',
      owner('orchestration-run', (ctx) =>
        bodyRefs(ctx, [
          [
            'orchestrationRunId',
            (id) =>
              registryRef(l, OWNER_KIND.orchestrationRun, id, Boolean(l.runtime.store.orchestrator().getRun(id)))
          ]
        ])
      )
    ],
    ['GET /api/swarm/runs/:id', swarmRun],
    ['POST /api/swarm/runs/:id/start', swarmRun],
    ['PATCH /api/swarm/runs/:id/status', swarmRun],
    ['GET /api/swarm/runs/:id/tasks', swarmRun],
    ['POST /api/swarm/runs/:id/tasks', swarmRun],
    ['PATCH /api/swarm/tasks/:taskId/status', swarmTask],
    ['POST /api/swarm/tasks/:taskId/claim', swarmTask],
    ['GET /api/swarm/runs/:id/reviews', swarmRun],
    ['POST /api/swarm/runs/:id/reviews', swarmRun],
    ['GET /api/orchestration/runs', selfFiltered('orchestration-run')],
    ['POST /api/orchestration/runs', selfFiltered('orchestration-run')],
    ['GET /api/orchestration/runs/:id', orchestration],
    ['PATCH /api/orchestration/runs/:id/status', orchestration],
    ['GET /api/orchestration/runs/:id/steps', orchestration],
    ['POST /api/orchestration/runs/:id/steps', orchestration],
    ['GET /api/orchestration/runs/:id/events', orchestration],
    ['POST /api/orchestration/runs/:id/events', orchestration],

    // workspaces: projects are admin-managed host paths; cloud folders are per user
    ['GET /api/projects', AUTHENTICATED],
    ['POST /api/projects', ADMIN],
    ['GET /api/projects/:id', AUTHENTICATED],
    ['PATCH /api/projects/:id', ADMIN],
    ['DELETE /api/projects/:id', ADMIN],
    ['POST /api/projects/:id/roots', ADMIN],
    ['DELETE /api/projects/:id/roots/:rootId', ADMIN],
    ['POST /api/fs/validate', ADMIN],
    ['GET /api/fs/browse', ADMIN],
    ['GET /api/cloud-folders', selfFiltered('cloud-folder')],
    ['POST /api/cloud-folders', selfFiltered('cloud-folder')],
    ['GET /api/cloud-folders/:id', cloudFolder],
    ['DELETE /api/cloud-folders/:id', cloudFolder],

    // global agent-to-agent plumbing
    ['GET /api/mailbox', ADMIN],
    ['GET /api/mailbox/all', ADMIN],
    ['POST /api/mailbox', ADMIN],
    ['GET /api/delivery/quiet-hours', ADMIN],
    ['PATCH /api/delivery/quiet-hours', ADMIN],
    ['GET /api/outbound-drafts', ADMIN],
    ['PATCH /api/outbound-drafts/:id', ADMIN],
    ['POST /api/outbound-drafts/:id/approve', ADMIN],
    ['POST /api/outbound-drafts/:id/reject', ADMIN],

    // global settings: everyone reads the public view, admins write
    ['GET /api/ingestion/settings', AUTHENTICATED],
    ['PATCH /api/ingestion/settings', ADMIN],
    ['GET /api/media/settings', AUTHENTICATED],
    ['PATCH /api/media/settings', ADMIN],
    ['POST /api/library/pick-folder', ADMIN],
    ['GET /api/library/pages', ADMIN],
    ['POST /api/library/pages', ADMIN],
    ['GET /api/library/pages/:id', ADMIN],
    ['PATCH /api/library/pages/:id', ADMIN],
    ['DELETE /api/library/pages/:id', ADMIN],
    ['POST /api/library/pages/:id/rotate-share', ADMIN],
    ['GET /api/library/pages/:id/revisions', ADMIN],
    ['GET /api/library/pages/:id/revisions/:revision', ADMIN],
    ['POST /api/library/pages/:id/revisions/:revision/restore', ADMIN],
    ['GET /api/registered-machines', ADMIN],
    ['POST /api/registered-machines', ADMIN],
    ['DELETE /api/registered-machines/:machineId', ADMIN],
    ['POST /api/registered-machines/:machineId/refresh', ADMIN],
    ['GET /api/pages/share/:shareId', PUBLIC],
    ['GET /pages/:shareId', PUBLIC],
    ['GET /api/browser/settings', AUTHENTICATED],
    ['PATCH /api/browser/settings', ADMIN],
    ['GET /api/web/settings', AUTHENTICATED],
    ['PATCH /api/web/settings', ADMIN],
    ['GET /api/computer-use/settings', AUTHENTICATED],
    ['PATCH /api/computer-use/settings', ADMIN],
    ['GET /api/app-control/settings', AUTHENTICATED],
    ['PATCH /api/app-control/settings', ADMIN],
    ['GET /api/external-ai/settings', AUTHENTICATED],
    ['PATCH /api/external-ai/settings', ADMIN],
    ['GET /api/connectors', AUTHENTICATED],
    ['POST /api/connectors/:id/grant', ADMIN],
    ['POST /api/connectors/:id/revoke', ADMIN],
    ['GET /api/capabilities/settings', AUTHENTICATED],
    ['PATCH /api/capabilities/settings', ADMIN],
    ['GET /api/capabilities/cbom', AUTHENTICATED],
    ['GET /api/capabilities', AUTHENTICATED],
    ['POST /api/capabilities', ADMIN],
    ['GET /api/capabilities/:id', AUTHENTICATED],
    ['PATCH /api/capabilities/:id', ADMIN],
    ['POST /api/capabilities/:id/bind', ADMIN],
    ['POST /api/capabilities/:id/verify', ADMIN],
    ['POST /api/capabilities/probe/tailscale', ADMIN],
    ['GET /api/compact/settings', AUTHENTICATED],
    ['PATCH /api/compact/settings', ADMIN],
    ['GET /api/gateway/settings', ADMIN],
    ['PATCH /api/gateway/settings', ADMIN],
    ['GET /api/tool-exposure/settings', AUTHENTICATED],
    ['PATCH /api/tool-exposure/settings', ADMIN],
    ['GET /api/sessions/:id/tool-exposure', AUTHENTICATED],
    ['DELETE /api/sessions/:id/tool-exposure', AUTHENTICATED],
    ['GET /api/dyn-tools/settings', AUTHENTICATED],
    ['PATCH /api/dyn-tools/settings', ADMIN],
    ['GET /api/prompt-variant/settings', AUTHENTICATED],
    ['PATCH /api/prompt-variant/settings', ADMIN],
    ['GET /api/thinking-effort/settings', AUTHENTICATED],
    ['PATCH /api/thinking-effort/settings', ADMIN],
    ['GET /api/jev/settings', AUTHENTICATED],
    ['PATCH /api/jev/settings', ADMIN],
    ['POST /api/jev/probe', ADMIN],
    ['GET /api/langfuse/settings', AUTHENTICATED],
    ['PATCH /api/langfuse/settings', ADMIN],
    ['POST /api/langfuse/probe', ADMIN],
    ['GET /api/loop/settings', AUTHENTICATED],
    ['PATCH /api/loop/settings', ADMIN],
    ['GET /api/durable/settings', AUTHENTICATED],
    ['PATCH /api/durable/settings', ADMIN],
    ['GET /api/input-suggestion/settings', AUTHENTICATED],
    ['PATCH /api/input-suggestion/settings', ADMIN],
    ['GET /api/session-recap/settings', AUTHENTICATED],
    ['PATCH /api/session-recap/settings', ADMIN],
    ['POST /api/sessions/:id/input-suggestion', session],
    ['POST /api/sessions/:id/recap', session],
    ['GET /api/model-fallback/settings', AUTHENTICATED],
    ['PATCH /api/model-fallback/settings', ADMIN],
    ['GET /api/realtime-voice/settings', AUTHENTICATED],
    ['PATCH /api/realtime-voice/settings', ADMIN],
    ['GET /api/realtime-voice/health', AUTHENTICATED],
    ['POST /api/realtime-voice/probe', ADMIN],
    ['POST /api/sessions/:id/realtime-voice/start', session],
    ['POST /api/sessions/:id/realtime-voice/:callId/ws-ticket', session],
    ['GET /api/sessions/:id/realtime-voice/:callId/events', session],
    ['POST /api/sessions/:id/realtime-voice/:callId/audio', session],
    ['POST /api/sessions/:id/realtime-voice/:callId/control', session],
    ['DELETE /api/sessions/:id/realtime-voice/:callId', session],
    ['GET /api/model-providers', AUTHENTICATED],
    ['POST /api/model-providers', ADMIN],
    ['POST /api/model-providers/preview-scan', ADMIN],
    ['PATCH /api/model-providers/routing', ADMIN],
    ['PATCH /api/model-providers/default', ADMIN],
    ['PATCH /api/model-providers/:id', ADMIN],
    ['DELETE /api/model-providers/:id', ADMIN],
    ['POST /api/model-providers/:id/scan', ADMIN],
    ['GET /api/sandbox/settings', AUTHENTICATED],
    ['PATCH /api/sandbox/settings', ADMIN],
    // Desktop agent long-connect. Daemon bearer (AUTHENTICATED); not Factory.
    ['GET /api/desktop-agent/:machineId/events', AUTHENTICATED],
    ['POST /api/desktop-agent/:machineId/reply', AUTHENTICATED],
    ['POST /api/desktop-agent/:machineId/detach', AUTHENTICATED],
    // Phone / device-local long-connect. Same bearer; separate from desktop-agent.
    ['GET /api/device-local/:machineId/events', AUTHENTICATED],
    ['POST /api/device-local/:machineId/reply', AUTHENTICATED],
    ['POST /api/device-local/:machineId/detach', AUTHENTICATED],
    ['GET /api/secrets', ADMIN],
    // MCP client OAuth loopback. Daemon bearer still applies via checkAuth.
    ['GET /api/mcp/oauth/callback', ADMIN],
    ['PUT /api/secrets/:name', ADMIN],
    ['DELETE /api/secrets/:name', ADMIN],
    ['GET /api/user-vault', ADMIN],
    ['GET /api/user-vault/settings', ADMIN],
    ['PATCH /api/user-vault/settings', ADMIN],
    ['POST /api/user-vault/entries', ADMIN],
    ['DELETE /api/user-vault/entries/:id', ADMIN],
    ['GET /api/runtime-capabilities', AUTHENTICATED],
    ['PATCH /api/runtime-capabilities', ADMIN],
    ['GET /api/skills/settings', AUTHENTICATED],
    ['PATCH /api/skills/settings', ADMIN],
    ['GET /api/bots/:id/daydream/settings', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/daydream/runs', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/daydream/runs/:runId', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['GET /api/bots/:id/daydream/knowledge', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['PATCH /api/bots/:id/daydream/settings', ADMIN],
    ['POST /api/bots/:id/daydream/runs', ADMIN],
    ['POST /api/bots/:id/daydream/runs/:runId/outputs/:index/review', ADMIN],
    ['POST /api/bots/:id/daydream/knowledge/govern', ADMIN],
    ['POST /api/bots/:id/daydream/knowledge/:submissionId/decision', ADMIN],
    ['POST /api/bots/:id/daydream/knowledge/:artifactId/revoke', ADMIN],
    ['POST /api/bots/:id/daydream/knowledge/:artifactId/feedback', ADMIN],
    ['POST /api/bots/:id/daydream/knowledge/feedback/:feedbackId/decision', ADMIN],
    ['GET /api/bots/:id/skills', owner('bot', byParam('id', (id) => botRef(l, id)), 'allow')],
    ['PATCH /api/bots/:id/skills', ADMIN],
    ['POST /api/bots/:id/skills/manage', ADMIN],
    ['GET /api/sessions/:id/skill-operations', session],
    ['POST /api/sessions/:id/skill-operations/:operationId/confirm', ADMIN],
    ['POST /api/sessions/:id/skill-operations/:operationId/reject', ADMIN],
    ['GET /api/skill-proposals/settings', AUTHENTICATED],
    ['GET /api/sessions/:id/skill-captures', AUTHENTICATED],
    ['POST /api/sessions/:id/skill-captures/:captureId/confirm', ADMIN],
    ['POST /api/sessions/:id/skill-captures/:captureId/reject', ADMIN],
    ['PATCH /api/skill-proposals/settings', ADMIN],
    ['GET /api/skill-proposals', ADMIN],
    ['GET /api/skill-proposals/:id', ADMIN],
    ['POST /api/skill-proposals/:id/approve', ADMIN],
    ['POST /api/skill-proposals/:id/reject', ADMIN],
    ['POST /api/skill-proposals/:id/revoke', ADMIN],
    ['PATCH /api/skill-proposals/:id/sharing', ADMIN],
    ['POST /api/eval/skills/run', ADMIN],
    ['POST /api/eval/skills/compare', ADMIN],
    ['GET /api/eval/skills/synthetic-cases', ADMIN],
    ['GET /api/event-log/settings', AUTHENTICATED],
    ['PATCH /api/event-log/settings', ADMIN],

    // self-heal drives git / npm on the host
    ['POST /api/self-heal/start', ADMIN],
    ['GET /api/self-heal/status', ADMIN],
    ['GET /api/self-heal/runs', ADMIN],
    ['GET /api/self-heal/runs/:runId', ADMIN],
    ['GET /api/self-heal/runs/:runId/events', ADMIN],
    ['POST /api/self-heal/runs/:runId/stop', ADMIN],
    ['POST /api/self-heal/runs/:runId/resume', ADMIN],

    // evolution dashboard (read-only repo docs)
    ['GET /api/evolution/overview', AUTHENTICATED],
    ['GET /api/evolution/results', AUTHENTICATED],
    ['GET /api/evolution/result', AUTHENTICATED],
    ['GET /api/evolution/reports', AUTHENTICATED],
    ['GET /api/evolution/report/:id', AUTHENTICATED],
    ['POST /api/evolution/start', ADMIN]
  ];

  const table = new Map<string, RouteAccess>();
  for (const [key, access] of entries) {
    if (table.has(key)) throw new Error(`Duplicate route policy: ${key}`);
    table.set(key, access);
  }
  return table;
}
