import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { AuthorizationError, NotFoundError, ValidationError, isBlockedPath } from '@ppeng/agent-core';
import { AgentMemoryStore } from '@ppeng/agent-core';
import type {
  MemoryFilter,
  MemoryScope,
  MemorySettingsPatch,
  MemoryTier,
  MemoryVerificationState
} from '@ppeng/agent-core';
import {
  consolidateWikiPages,
  getWikiPage,
  listWikiPages,
  previewContextPackAsync,
  dreamNowForUser,
  dreamRunKey,
  filterJournalForScope,
  formatCompiledContextPack,
  hasPersistedMemorySettings,
  parseCompilerMode,
  parseCuratorMode,
  parseMemoryEmbeddingMode,
  parseMinTaskTools,
  parseSteeringMode,
  parseWikiDir,
  readMemorySettings,
  renderWikiIndex,
  repairWikiLinks,
  resolveWikiRoot,
  suppressedFactKeysForScope,
  writeMemorySettings
} from '@ppeng/agent-core';
import type { RawAgentRuntime, RequestAuth } from '@ppeng/agent-core';
import type { RouteSpec } from '../routing.js';
import { json } from '../http-utils.js';
import { guardSession } from '../session-guard.js';

function getStore(runtime: RawAgentRuntime): AgentMemoryStore {
  return runtime.store.agentMemory();
}

/**
 * Under auth.isolate a caller only reads its own user's memory: whatever userId the request
 * names is ignored in favour of the logged-in user. Other modes keep the requested value.
 */
function effectiveUserId(auth: RequestAuth, requested: string | undefined): string | undefined {
  return auth.isolate && auth.user ? auth.user.id : requested;
}

function optionalString(value: unknown): string | undefined {
  return value != null ? String(value) : undefined;
}

/**
 * Isolated writes land on the caller's own user/tenant; the router already
 * rejected foreign `userId` / `sessionId` and non-admin shared-scope writes.
 */
function memoryWriteOwner(auth: RequestAuth, body: Record<string, unknown>): { userId?: string; tenantId?: string } {
  if (!auth.isolate || !auth.user) {
    return { userId: optionalString(body.userId), tenantId: optionalString(body.tenantId) };
  }
  const shared = body.scope === 'team.memory' || body.scope === 'project.memory';
  return {
    userId: shared ? optionalString(body.userId) : auth.user.id,
    tenantId: auth.user.tenantId
  };
}

function assertMemoryOwner(runtime: RawAgentRuntime, auth: RequestAuth, entry: {userId?:string;tenantId?:string;sessionId?:string}): void {
  if (!auth.isolate) return;
  if (!auth.user || (entry.userId && entry.userId !== auth.user.id) || (entry.tenantId && entry.tenantId !== auth.user.tenantId)) throw new NotFoundError('Memory');
  if (entry.sessionId) guardSession(runtime, entry.sessionId, auth, { allowMissing: true });
  if (!entry.userId && !entry.sessionId && !auth.admin) throw new NotFoundError('Memory');
}

const MEMBER_ROLES = new Set(['owner', 'admin', 'member', 'viewer']);
const SENSITIVE_WIKI_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg']);
const VERIFICATION_STATES = new Set<MemoryVerificationState>(['unverified', 'verified', 'refuted']);
const MEMORY_TIERS = new Set<MemoryTier>(['core', 'index', 'archive']);

function expandWikiPath(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return resolve(home, value.slice(2));
  }
  return resolve(value);
}

function validateWikiDir(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new ValidationError('wikiDir must be a string or null');
  }
  if (raw.includes('\0')) {
    throw new ValidationError('wikiDir must not contain null bytes');
  }
  const parsed = parseWikiDir(raw);
  if (!parsed) return null;
  const home = homedir();
  const expanded = expandWikiPath(parsed, home);
  const segments = parsed.split(/[/\\]+/).map((s) => s.toLowerCase());
  if (isBlockedPath(expanded, home) || segments.some((s) => SENSITIVE_WIKI_SEGMENTS.has(s))) {
    throw new ValidationError('wikiDir cannot point to a sensitive system or credential directory');
  }
  try {
    const real = realpathSync(expanded);
    if (isBlockedPath(real, home)) {
      throw new ValidationError('wikiDir cannot point to a sensitive system or credential directory');
    }
  } catch (err) {
    if (err instanceof ValidationError) throw err;
  }
  return parsed;
}

function parseVerificationState(raw: unknown): MemoryVerificationState | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !VERIFICATION_STATES.has(raw as MemoryVerificationState)) {
    throw new ValidationError('verificationState must be unverified, verified, or refuted');
  }
  return raw as MemoryVerificationState;
}

function parseVerificationEvidence(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new ValidationError('verificationEvidence must be a string');
  }
  return raw;
}

function parseMemoryTier(raw: unknown): MemoryTier | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !MEMORY_TIERS.has(raw as MemoryTier)) {
    throw new ValidationError('tier must be core, index, or archive');
  }
  return raw as MemoryTier;
}

function resolveScopedWikiRoot(
  runtime: RawAgentRuntime,
  auth: RequestAuth,
  params: { userId?: string; tenantId?: string; agentId?: string }
): string {
  const settings = readMemorySettings(runtime.store);
  const userId = effectiveUserId(auth, params.userId)?.trim() || undefined;
  const tenantId = (auth.isolate ? auth.user?.tenantId : params.tenantId)?.trim() || undefined;
  const agentId = params.agentId?.trim() || undefined;
  try {
    return resolveWikiRoot({
      stateDir: runtime.stateDir,
      wikiDir: settings.wikiDir,
      scope: { userId, tenantId, agentId }
    });
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : String(error));
  }
}

export function memoryRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  return [
    {
      method: 'GET', pattern: '/api/memory/suppressions',
      handler: ({ auth, url, response }) => {
        const agentId = url.searchParams.get('agentId');
        const suppressions = getStore(runtime).listSuppressions().filter(row => {
          try { assertMemoryOwner(runtime, auth, row.memory); } catch { return false; }
          return !agentId || row.memory.agentId === agentId;
        });
        json(response, 200, { suppressions });
      }
    },
    {
      method: 'POST', pattern: '/api/memory/suppressions/:id/restore',
      handler: ({ auth, requireParam, response }) => {
        const id = requireParam('id');
        const row = getStore(runtime).listSuppressions().find(item => item.id === id);
        if (!row) throw new NotFoundError('Memory');
        assertMemoryOwner(runtime, auth, row.memory);
        json(response, 200, { entry: getStore(runtime).restoreSuppression(id) });
      }
    },
    {
      method: 'GET',
      pattern: '/api/memory/settings',
      handler: ({ response }) => {
        const settings = readMemorySettings(runtime.store);
        json(response, 200, {
          settings,
          source: hasPersistedMemorySettings(runtime.store) ? 'ui' : 'default'
        });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/memory/settings',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as MemorySettingsPatch & Record<string, unknown>;
        const patch: MemorySettingsPatch = {};
        if (body && 'curatorMode' in body) {
          const parsed = parseCuratorMode(body.curatorMode);
          if (!parsed) throw new ValidationError('curatorMode must be inline, observe_only, or off');
          patch.curatorMode = parsed;
        }
        if (body && 'dialogueExtract' in body) patch.dialogueExtract = Boolean(body.dialogueExtract);
        if (body && 'dreamerEnabled' in body) patch.dreamerEnabled = Boolean(body.dreamerEnabled);
        if (body && 'compilerEnabled' in body) patch.compilerEnabled = Boolean(body.compilerEnabled);
        if (body && 'compilerMode' in body) {
          const parsed = parseCompilerMode(body.compilerMode);
          if (!parsed) throw new ValidationError('compilerMode must be full or index');
          patch.compilerMode = parsed;
        }
        if (body && 'steeringMode' in body) {
          const parsed = parseSteeringMode(body.steeringMode);
          if (!parsed) throw new ValidationError('steeringMode must be auto, light, or strict');
          patch.steeringMode = parsed;
        }
        if (body && 'wikiEnabled' in body) {
          if (typeof body.wikiEnabled !== 'boolean') {
            throw new ValidationError('wikiEnabled must be a boolean');
          }
          patch.wikiEnabled = body.wikiEnabled;
        }
        if (body && 'wikiDir' in body) {
          patch.wikiDir = validateWikiDir(body.wikiDir);
        }
        if (body && 'embeddingRecallMode' in body) {
          const parsed = parseMemoryEmbeddingMode(body.embeddingRecallMode);
          if (!parsed) throw new ValidationError('embeddingRecallMode must be auto, on, or off');
          patch.embeddingRecallMode = parsed;
        } else if (body && 'embeddingRecall' in body) {
          patch.embeddingRecall = Boolean(body.embeddingRecall);
        }
        if (body && 'minTaskTools' in body) {
          const parsed = parseMinTaskTools(body.minTaskTools);
          if (parsed === undefined) throw new ValidationError('minTaskTools must be an integer from 0 to 20');
          patch.minTaskTools = parsed;
        }
        const settings = writeMemorySettings(runtime.store, patch);
        json(response, 200, { settings, source: 'ui' as const });
      }
    },
    {
      method: 'GET',
      pattern: '/api/memory/wiki',
      handler: ({ auth, url, response }) => {
        if (auth.isolate && !auth.user) throw new AuthorizationError('Authentication required');
        const wikiRoot = resolveScopedWikiRoot(runtime, auth, {
          userId: url.searchParams.get('userId') ?? undefined,
          tenantId: url.searchParams.get('tenantId') ?? undefined,
          agentId: url.searchParams.get('agentId') ?? undefined
        });
        const slug = url.searchParams.get('slug')?.trim();
        if (slug) {
          const page = getWikiPage(wikiRoot, slug);
          if (!page) throw new NotFoundError('Wiki page');
          json(response, 200, { wikiRoot, page });
          return;
        }
        const pages = listWikiPages(wikiRoot);
        const indexMarkdown = renderWikiIndex(wikiRoot);
        json(response, 200, { wikiRoot, pages, indexMarkdown });
      }
    },
    {
      method: 'POST',
      pattern: '/api/memory/wiki/repair',
      handler: async ({ auth, readBody, response }) => {
        if (auth.isolate && !auth.user) throw new AuthorizationError('Authentication required');
        const body = (await readBody().catch(() => ({}))) as Record<string, unknown>;
        const userId = effectiveUserId(auth, optionalString(body.userId))?.trim() || undefined;
        const tenantId = (auth.isolate ? auth.user?.tenantId : optionalString(body.tenantId))?.trim() || undefined;
        const agentId = optionalString(body.agentId)?.trim() || undefined;
        const wikiRoot = resolveScopedWikiRoot(runtime, auth, { userId, tenantId, agentId });
        let consolidate: ReturnType<typeof consolidateWikiPages> | undefined;
        if (body.consolidate === true) {
          const rows = getStore(runtime).search({
            scope: 'user.memory',
            userId,
            tenantId,
            agentId,
            ...(agentId ? {} : { agentUnscoped: true }),
            limit: 120
          }).filter((row) => row.verificationState !== 'refuted' && row.tier !== 'archive');
          consolidate = consolidateWikiPages({
            wikiRoot,
            items: rows.map((row) => ({
              id: row.id,
              topic: row.key.split(':')[0]?.trim() || row.namespace || 'general',
              content: row.value,
              sourceChars: row.value.length,
              sourceRef: row.sourceRefs?.[0] ? `${row.sourceRefs[0].sessionId}:${row.sourceRefs[0].messageId}` : row.id
            }))
          });
        }
        const repair = repairWikiLinks(wikiRoot);
        json(response, 200, { wikiRoot, ...(consolidate ? { consolidate } : {}), repair });
      }
    },
    {
      method: 'GET',
      pattern: '/api/memory/observations',
      handler: ({ url, response, auth }) => {
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        if (sessionId) guardSession(runtime, sessionId, auth, { allowMissing: true });
        const observations = getStore(runtime).listObservations({
          sessionId,
          userId: effectiveUserId(auth, url.searchParams.get('userId') ?? undefined),
          limit: Number(url.searchParams.get('limit') || 30) || 30
        });
        json(response, 200, { observations });
      }
    },
    {
      method: 'POST',
      pattern: '/api/memory/preview',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const query = String(body.query ?? '').trim();
        const sessionId = body.sessionId != null ? String(body.sessionId) : 'preview';
        guardSession(runtime, sessionId, auth, { allowMissing: true });
        const requestedUserId = body.userId != null ? String(body.userId) : undefined;
        const session = runtime.store.getSession(sessionId) ?? {
          id: sessionId,
          title: 'preview',
          agentId: 'general',
          mode: 'chat' as const,
          status: 'idle' as const,
          background: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          metadata: {
            userId: effectiveUserId(auth, requestedUserId),
            tenantId: body.tenantId != null ? String(body.tenantId) : undefined
          },
          todo: [],
          summary: ''
        };
        // Existing session ownership is authoritative; request fields cannot redirect recall.
        // For a sessionless preview, authenticated identity supplies both user and tenant.
        if (!runtime.store.getSession(sessionId) && auth.isolate && auth.user) {
          session.metadata = { ...session.metadata, userId: auth.user.id, tenantId: auth.user.tenantId };
        }
        const pack = await previewContextPackAsync({
          store: runtime.store,
          session,
          query,
          stateDir: runtime.stateDir
        });
        json(response, 200, {
          pack,
          appendix: formatCompiledContextPack(pack)
        });
      }
    },
    {
      method: 'POST',
      pattern: '/api/memory/dream-now',
      handler: async ({ readBody, response, auth }) => {
        if (auth.isolate && !auth.user) throw new AuthorizationError('Authentication required');
        const body = (await readBody()) as Record<string, unknown>;
        const userId = effectiveUserId(auth, String(body.userId ?? '').trim());
        if (!userId) throw new ValidationError('Missing required field: userId');
        const requestedTenant = auth.isolate ? auth.user?.tenantId : optionalString(body.tenantId);
        const tenantId = requestedTenant?.trim() || undefined;
        const agentId = optionalString(body.agentId)?.trim() || undefined;
        const store = getStore(runtime);
        const result = await dreamNowForUser({
          store,
          userId,
          tenantId,
          agentId,
          messagesText: body.messagesText != null ? String(body.messagesText) : undefined,
          settingsStore: runtime.store,
          stateDir: runtime.stateDir,
          force: body.force === true
        });
        const rawRun = store.latestDreamRun(dreamRunKey(userId, { tenantId, agentId }), tenantId ?? null);
        const suppressedKeys = suppressedFactKeysForScope(store, { userId, tenantId, agentId });
        const run = rawRun?.journal
          ? {
              ...rawRun,
              journal: filterJournalForScope(rawRun.journal, {
                store,
                userId,
                tenantId,
                agentId,
                suppressedKeys
              })
            }
          : rawRun;
        json(response, 200, { result, run });
      }
    },
    {
      method: 'GET',
      pattern: '/api/users/:id/profile',
      handler: ({ requireParam, response }) => {
        const profile = getStore(runtime).getUserProfile(requireParam('id'));
        json(response, 200, { profile });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/users/:id/profile',
      handler: async ({ requireParam, readBody, response }) => {
        const userId = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const cur = getStore(runtime).getUserProfile(userId);
        const profile = getStore(runtime).upsertUserProfile({
          userId,
          displayName: body.displayName != null ? String(body.displayName) : cur?.displayName,
          bio: body.bio != null ? String(body.bio) : cur?.bio,
          facts: Array.isArray(body.facts) ? body.facts.map(String) : cur?.facts ?? [],
          preferences: Array.isArray(body.preferences) ? body.preferences.map(String) : cur?.preferences ?? []
        });
        json(response, 200, { profile });
      }
    },

    // ── Agent Memory ──────────────────────────────────────────────────────────

    {
      method: 'GET',
      pattern: '/api/memory',
      handler: ({ url, response, auth }) => {
        const store = getStore(runtime);
        const filter: MemoryFilter = {};

        const scope = url.searchParams.get('scope');
        if (scope) filter.scope = scope as MemoryScope;

        const namespace = url.searchParams.get('namespace');
        if (namespace) filter.namespace = namespace;

        const userId = effectiveUserId(auth, url.searchParams.get('userId') ?? undefined);
        if (userId) filter.userId = userId;

        const tenantId = url.searchParams.get('tenantId');
        if (tenantId) filter.tenantId = tenantId;

        const sessionId = url.searchParams.get('sessionId');
        if (sessionId) {
          guardSession(runtime, sessionId, auth, { allowMissing: true });
          filter.sessionId = sessionId;
        }

        const agentId = url.searchParams.get('agentId');
        if (agentId) filter.agentId = agentId;
        else if (url.searchParams.get('agentUnscoped') === '1') filter.agentUnscoped = true;

        const query = url.searchParams.get('query');
        if (query) filter.query = query;

        const limitParam = url.searchParams.get('limit');
        if (limitParam) {
          const n = Number(limitParam);
          if (Number.isFinite(n) && n > 0) filter.limit = n;
        }

        const orderBy = url.searchParams.get('orderBy') as MemoryFilter['orderBy'] | null;
        if (orderBy) filter.orderBy = orderBy;

        const entries = store.search(filter);
        json(response, 200, { entries: url.searchParams.get('includeRevisions') === '1'
          ? entries.map(entry => ({ ...entry, revisions: store.revisions(entry.id) })) : entries });
      }
    },

    {
      method: 'POST',
      pattern: '/api/memory',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        if (!body.scope || !body.key || body.value === undefined) {
          throw new ValidationError('Missing required fields: scope, key, value');
        }
        const store = getStore(runtime);
        const sourceRefs = Array.isArray(body.sourceRefs) ? body.sourceRefs.slice(0, 200).map(raw => {
          if (!raw || typeof raw !== 'object') throw new ValidationError('Invalid memory source reference');
          const ref = raw as {sessionId?:unknown;messageId?:unknown;seq?:unknown};
          if (typeof ref.sessionId !== 'string' || typeof ref.messageId !== 'string') throw new ValidationError('Memory source requires session and message');
          guardSession(runtime, ref.sessionId, auth);
          const seq = ref.seq;
          if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1)) throw new ValidationError('Memory source sequence must be a positive integer');
          const message = ref.seq === undefined
            ? (() => { const found = runtime.getSessionMessages(ref.sessionId).find(message => message.id === ref.messageId); return found?.seq === undefined ? undefined : runtime.store.readHistory(ref.sessionId, found.seq, 0, 0)?.message; })()
            : runtime.store.readHistory(ref.sessionId, seq as number, 0, 0)?.message;
          if (!message || message.id !== ref.messageId) throw new ValidationError('Memory source message not found');
          return {sessionId: ref.sessionId, messageId: message.id, seq: message.seq};
        }) : undefined;
        const verificationState = parseVerificationState(body.verificationState);
        const verificationEvidence = parseVerificationEvidence(body.verificationEvidence);
        const tier = parseMemoryTier(body.tier);
        const entry = store.set({
          scope: String(body.scope) as MemoryScope,
          namespace: String(body.namespace ?? 'default'),
          key: String(body.key),
          value: String(body.value),
          ...memoryWriteOwner(auth, body),
          sessionId: optionalString(body.sessionId),
          agentId: body.agentId != null && String(body.agentId).trim() ? String(body.agentId).trim() : undefined,
          importance: body.importance != null ? Number(body.importance) : 0.5,
          source: body.source != null ? String(body.source) : undefined,
          sourceRefs,
          confidence: (body.confidence as 'low' | 'medium' | 'high' | undefined) ?? 'medium',
          verificationState,
          verificationEvidence,
          tier,
          expiresAt: body.expiresAt != null ? String(body.expiresAt) : undefined
        });
        json(response, 201, { entry });
      }
    },

    {
      method: 'DELETE',
      pattern: '/api/memory/:id',
      handler: ({ auth, requireParam, response }) => {
        const id = requireParam('id');
        const entry = getStore(runtime).getEntryById(id);
        if (!entry) throw new NotFoundError('Memory');
        assertMemoryOwner(runtime, auth, entry);
        getStore(runtime).deleteAndSuppress(id);
        json(response, 200, { ok: true });
      }
    },

    {
      method: 'POST',
      pattern: '/api/memory/expire',
      handler: ({ response }) => {
        const count = getStore(runtime).expire();
        json(response, 200, { deleted: count });
      }
    },

    // ── Users ─────────────────────────────────────────────────────────────────

    {
      method: 'GET',
      pattern: '/api/users',
      handler: ({ response, auth }) => {
        const store = getStore(runtime);
        if (auth.isolate && auth.user) {
          const user = store.getUser(auth.user.id);
          json(response, 200, { users: user ? [user] : [] });
          return;
        }
        json(response, 200, { users: store.listUsers() });
      }
    },

    {
      method: 'POST',
      pattern: '/api/users',
      handler: async ({ readBody, response, auth }) => {
        if (auth.isolate) throw new AuthorizationError();
        const body = (await readBody()) as Record<string, unknown>;
        if (!body.id) throw new ValidationError('Missing required field: id');
        const store = getStore(runtime);
        const now = new Date().toISOString();
        store.upsertUser({
          id: String(body.id),
          email: body.email != null ? String(body.email) : undefined,
          displayName: body.displayName != null ? String(body.displayName) : undefined,
          status: body.status != null ? String(body.status) : 'active',
          createdAt: body.createdAt != null ? String(body.createdAt) : now
        });
        const user = store.getUser(String(body.id));
        json(response, 201, { user });
      }
    },

    {
      method: 'GET',
      pattern: '/api/users/:id',
      handler: ({ requireParam, response, auth }) => {
        const id = requireParam('id');
        if (auth.isolate && auth.user && auth.user.id !== id) {
          json(response, 404, { error: 'User not found' });
          return;
        }
        const user = getStore(runtime).getUser(id);
        if (!user) {
          json(response, 404, { error: 'User not found' });
          return;
        }
        json(response, 200, { user });
      }
    },

    // ── Tenants ───────────────────────────────────────────────────────────────

    {
      method: 'GET',
      pattern: '/api/tenants',
      handler: ({ response }) => {
        const tenants = getStore(runtime).listTenants();
        json(response, 200, { tenants });
      }
    },

    {
      method: 'POST',
      pattern: '/api/tenants',
      handler: async ({ readBody, response, auth }) => {
        if (auth.isolate) throw new AuthorizationError();
        const body = (await readBody()) as Record<string, unknown>;
        if (!body.id || !body.name) throw new ValidationError('Missing required fields: id, name');
        const store = getStore(runtime);
        const now = new Date().toISOString();
        store.upsertTenant({
          id: String(body.id),
          name: String(body.name),
          createdAt: body.createdAt != null ? String(body.createdAt) : now
        });
        const tenant = store.getTenant(String(body.id));
        json(response, 201, { tenant });
      }
    },

    {
      method: 'PUT',
      pattern: '/api/tenants/:id/members/:userId',
      handler: async ({ requireParam, readBody, response, auth }) => {
        if (auth.isolate && auth.user?.tenantId !== requireParam('id')) throw new AuthorizationError();
        const body = (await readBody()) as Record<string, unknown>;
        const role = String(body.role ?? '');
        if (!MEMBER_ROLES.has(role)) throw new ValidationError('role must be owner, admin, member, or viewer');
        const store = getStore(runtime);
        const userId = requireParam('userId');
        if (!store.getUser(userId)) throw new NotFoundError('User', userId);
        store.addMembership({ userId, tenantId: requireParam('id'), role });
        json(response, 200, { memberships: store.getMemberships(userId) });
      }
    }
  ];
}
