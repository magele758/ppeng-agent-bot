import {
  createRegisteredMachinePort,
  createCompositeRegisteredMachineBackend,
  getSharedDesktopAgentHub,
  getSharedDeviceLocalHub
} from '../registered-machines/index.js';
import { createAgentInboxPort } from '../agent-inbox/index.js';
import {parkBackgroundDurableWait} from '../waits/background-source.js';
/**
 * Build RuntimeToolServices for builtin tools — extracted from RawAgentRuntime.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NotFoundError, ValidationError } from '../errors.js';
import {
  imageBufferToDataUrl,
  messageImageAssetIds,
  touchImageAccess
} from '../image-assets.js';
import type { RuntimeToolServices } from '../tools/builtin-tools.js';
import {
  HARNESS_ARTIFACT_DIR,
  harnessWriteSpecBasename,
  type BackgroundJobRecord,
  type ImageAssetRecord,
  type RunContext
} from '../types.js';
import { approvalGrantsDirectIsolation } from '../sandbox/model-isolation.js';
import type { SqliteStateStore } from '../storage.js';
import { persistActiveSkillManifest } from '../skills/skill-manifest-gate.js';
import type { SkillManifest } from '../skills/skill-manifest.js';
import { primaryWorkspacePath } from '../workspace/index.js';
import { loadForkSiblingFileFacts, recordForkSiblingWrite } from '../bots/fork-sibling-isolation.js';
import {
  hasRevokedSharedContext,
  sharedMemoryVisible,
  sharedMessageVisible
} from '../bots/shared-context-isolation.js';
import { subagentMemorySessionIds } from '../memory/bot-memory-scope.js';
import { suppressionFactKey } from '../memory/deletion-suppression.js';
import { invalidateMemoryProjection, projectionStateDir, sessionIdsForDeletedMemory } from '../memory/memory-projection.js';
import { agentScopeToSession, memoryBackendFromEnv, sessionScopeToAgent } from '../memory/memory-backend.js';
import { readSessionMemoryWritePrevious } from '../memory/session-memory-bridge.js';
import { lexicalOverlapScore } from '../memory/memory-semantic-merge.js';
import type { AgentMemory, MemoryFilter, MemoryScope } from '../memory/types.js';
import { agentRowReadable, resolveAgentMemoryFilter } from '../tools/memory-tools.js';
import type { DeleteAgentMemoryInput, UpsertAgentMemoryInput } from '../tools/runtime-tool-services.js';

export interface ToolServicesHost {
  store: SqliteStateStore;
  stateDir: string;
  resolveSkillLoad: (
    name: string,
    sessionId: string
  ) => Promise<{ content?: string; error?: string; manifest?: SkillManifest; requiredSkills?: string[] }>;
  resolveSkillSearch: (query: string, sessionId: string, limit?: number) => Promise<{ content: string }>;
  unblockDependentTasks: (taskId: string) => Promise<void>;
  spawnSubagent: (
    context: RunContext,
    prompt: string,
    role?: string,
    opts?: {
      allowedTools?: string[];
      model?: string;
      minConfidence?: number;
      summaryMaxChars?: number;
      signal?: AbortSignal;
      scratchKeyFilter?: (key: string) => boolean;
    }
  ) => Promise<string>;
  spawnSubagentOutcome?: (
    context: RunContext,
    prompt: string,
    role?: string,
    opts?: {
      allowedTools?: string[];
      model?: string;
      minConfidence?: number;
      summaryMaxChars?: number;
      signal?: AbortSignal;
      scratchKeyFilter?: (key: string) => boolean;
    }
  ) => Promise<{ ok: boolean; content: string }>;
  spawnTeammate: (
    context: RunContext,
    input: { name: string; role: string; prompt: string }
  ) => Promise<string>;
  spawnTeammateOutcome?: (
    context: RunContext,
    input: { name: string; role: string; prompt: string }
  ) => Promise<{ ok: boolean; content: string }>;
  startBackgroundJob: (
    sessionId: string,
    command: string,
    options?: { isolation?: unknown }
  ) => Promise<BackgroundJobRecord>;
  compactContext?: (context: RunContext, opts?: { force?: boolean }) => Promise<string>;
}

const SESSION_PREFETCH_SCOPES = ['session.scratch', 'session.long'] as const;
const DURABLE_PREFETCH_SCOPES = ['user.memory', 'team.memory', 'project.memory'] as const;

function interleaveMemoryLists(lists: AgentMemory[][]): AgentMemory[] {
  const result: AgentMemory[] = [];
  const longest = Math.max(0, ...lists.map(rows => rows.length));
  for (let index = 0; index < longest; index++) {
    for (const rows of lists) {
      const row = rows[index];
      if (row) result.push(row);
    }
  }
  return result;
}

function readLegacyPrefetchMemory(
  store: SqliteStateStore, scope: 'scratch' | 'long', sessionId: string, limit: number, query?: string
): AgentMemory[] {
  return store.listSessionMemoryByRelevance(sessionId, scope)
    .filter(row => !query || lexicalOverlapScore(`${row.key} ${row.value}`, query) > 0)
    .slice(0, limit)
    .map(row => ({
      ...row,
      scope: sessionScopeToAgent(scope),
      namespace: 'default',
      importance: row.importance ?? 0.5,
      confidence: 'medium',
      accessCount: row.accessCount ?? 0,
      createdAt: row.updatedAt
    }));
}

function readPrefetchMemory(
  store: SqliteStateStore, filter: MemoryFilter
): AgentMemory[] {
  const memory = store.agentMemory();
  const sessionScope = agentScopeToSession(filter.scope ?? '');
  const { sessionId, limit = 20, query } = filter;
  if (!sessionScope || !sessionId) return memory.search(filter);

  const backend = memoryBackendFromEnv();
  if (backend === 'session') return readLegacyPrefetchMemory(store, sessionScope, sessionId, limit, query);
  const rows = memory.search(filter);
  if (rows.length || backend !== 'dual') return rows;
  // The legacy side of the dual backend is a fallback only when this scope has no agent-memory rows.
  if (query && memory.search({ ...filter, query: undefined, limit: 1 }).length) return [];
  return readLegacyPrefetchMemory(store, sessionScope, sessionId, limit, query);
}

function prefetchCandidates(
  store: SqliteStateStore,
  filtersByScope: MemoryFilter[][],
  limit: number,
  query?: string
): AgentMemory[] {
  const scopes = filtersByScope.map(filters => interleaveMemoryLists(filters.map(filter =>
    readPrefetchMemory(store, { ...filter, query, limit, orderBy: 'importance' })
      .filter(row => sharedMemoryVisible(store, row))
  )));
  return interleaveMemoryLists(scopes);
}

function isContinuityMemory(row: AgentMemory): boolean {
  return row.scope !== 'session.long' || row.source === 'compact' || row.key.startsWith('compact:') || row.importance >= 0.7;
}

function prefetchMemory(
  store: SqliteStateStore,
  input: { sessionId: string; query?: string; limit?: number }
): AgentMemory[] {
  const session = store.getSession(input.sessionId);
  if (!session) return [];
  const sessionIds = subagentMemorySessionIds(session, store);
  const sessionFilters = SESSION_PREFETCH_SCOPES.map(scope =>
    sessionIds.map(sessionId => ({ scope, sessionId }))
  );
  const durableFilter = resolveAgentMemoryFilter({ session }, store);
  const durableFilters = DURABLE_PREFETCH_SCOPES.map(scope => [{ ...durableFilter, scope }]);
  const limit = input.limit ?? 20;
  const scopeLimit = Math.ceil(limit / (SESSION_PREFETCH_SCOPES.length + DURABLE_PREFETCH_SCOPES.length)) + 2;
  const query = input.query?.trim();
  const matches = prefetchCandidates(store, [...sessionFilters, ...durableFilters], scopeLimit, query);
  if (!query || matches.length >= limit) return matches.slice(0, limit);

  // Preserve matching items first, then retain decisions that no longer share the current wording.
  const continuityFilters = [...sessionFilters.slice(1), ...durableFilters];
  const continuity = prefetchCandidates(store, continuityFilters, scopeLimit).filter(isContinuityMemory);
  const distinct = new Map(matches.map(row => [row.id, row]));
  for (const row of continuity) distinct.set(row.id, row);
  return [...distinct.values()].slice(0, limit);
}

const LONG_TERM_DELETE_SCOPES = new Set<MemoryScope>(['user.memory', 'team.memory', 'project.memory']);

function canDeleteAgentMemoryRow(
  row: AgentMemory,
  liveSession: Parameters<typeof agentRowReadable>[1],
  filter: ReturnType<typeof resolveAgentMemoryFilter>,
  input: DeleteAgentMemoryInput,
  store: SqliteStateStore
): boolean {
  if (row.scope !== input.scope || row.namespace !== input.namespace || row.key !== input.key) return false;
  if (!agentRowReadable(row, liveSession, filter)) return false;
  if (!sharedMemoryVisible(store, row)) return false;
  if (filter.userId === undefined || filter.userId === null) return row.userId == null;
  return row.userId === filter.userId;
}

function deleteOwnedAgentMemory(store: SqliteStateStore, input: DeleteAgentMemoryInput, stateDir?: string): boolean {
  if (!LONG_TERM_DELETE_SCOPES.has(input.scope)) return false;
  if (input.session.mode === 'subagent') return false;
  const liveSession = store.getSession(input.session.id);
  if (!liveSession || liveSession.mode === 'subagent') return false;
  const filter = resolveAgentMemoryFilter({ session: liveSession }, store);
  const am = store.agentMemory();
  const candidates = am.search({
    scope: input.scope,
    namespace: input.namespace,
    key: input.key,
    ...filter,
    limit: 50
  });
  const owned = candidates.filter((row) => canDeleteAgentMemoryRow(row, liveSession, filter, input, store));
  if (owned.length === 0) return false;
  for (const row of owned) {
    const factKey = suppressionFactKey(row.value);
    am.delete(row.id);
    invalidateMemoryProjection(store, sessionIdsForDeletedMemory({ sessionId: row.sessionId ?? input.session.id, sourceRefs: row.sourceRefs }), factKey, {
      stateDir: projectionStateDir(store, stateDir),
      sourceRefs: row.sourceRefs,
      deletedText: row.value
    });
  }
  return true;
}

export type CreatedToolServices = RuntimeToolServices & {
  deleteAgentMemory: (input: DeleteAgentMemoryInput) => Promise<boolean>;
};

interface RevokedExposureImageSets {
  visibleIds: Set<string>;
  revokedIds: Set<string>;
}

function addNodeImageIds(
  store: SqliteStateStore,
  node: Parameters<typeof messageImageAssetIds>[1],
  target: Set<string>
): void {
  for (const id of messageImageAssetIds(store, node)) target.add(id);
}

function collectRevokedExposureImageSets(
  store: SqliteStateStore,
  sessionId: string
): RevokedExposureImageSets | undefined {
  if (!hasRevokedSharedContext(store, sessionId)) return undefined;
  const visibleIds = new Set<string>();
  const revokedIds = new Set<string>();
  for (const node of store.listSurfaceNodes(sessionId)) {
    if (node.surfaceOp === 'hide') continue;
    addNodeImageIds(store, node, sharedMessageVisible(store, sessionId, node) ? visibleIds : revokedIds);
  }
  return { visibleIds, revokedIds };
}

function contactSheetBlockedByRevocation(
  asset: ImageAssetRecord,
  sets: RevokedExposureImageSets
): boolean {
  const derived = Array.isArray(asset.derivedFromIds) ? asset.derivedFromIds : [];
  if (derived.length === 0) return true;
  return derived.some((id) => sets.revokedIds.has(id) || !sets.visibleIds.has(id));
}

function imageAssetBlockedByRevocation(
  asset: ImageAssetRecord,
  sets: RevokedExposureImageSets | undefined
): boolean {
  if (!sets) return false;
  if (asset.kind === 'contact_sheet') return contactSheetBlockedByRevocation(asset, sets);
  return sets.revokedIds.has(asset.id) && !sets.visibleIds.has(asset.id);
}

function isAllowedVisionAsset(
  store: SqliteStateStore,
  sessionId: string,
  id: string,
  revokedSets: RevokedExposureImageSets | undefined
): boolean {
  const asset = store.getImageAsset(id);
  if (!asset || asset.sessionId !== sessionId) return false;
  return !imageAssetBlockedByRevocation(asset, revokedSets);
}

function isVisionAssetReadable(store: SqliteStateStore, sessionId: string, id: string): boolean {
  const revokedSets = collectRevokedExposureImageSets(store, sessionId);
  return isAllowedVisionAsset(store, sessionId, id, revokedSets);
}

async function collectVisionDataUrls(
  host: ToolServicesHost,
  sessionId: string,
  assetIds: readonly string[]
): Promise<string[]> {
  const urls: string[] = [];
  for (const id of assetIds) {
    if (!isVisionAssetReadable(host.store, sessionId, id)) continue;
    await touchImageAccess(host.store, id);
    const dataUrl = await imageBufferToDataUrl(host.store, host.stateDir, id);
    if (dataUrl && isVisionAssetReadable(host.store, sessionId, id)) urls.push(dataUrl);
  }
  return urls;
}

export function createToolServices(host: ToolServicesHost): CreatedToolServices {
  return {
    stateStore: host.store,
    registeredMachines: createRegisteredMachinePort(
      host.store,
      createCompositeRegisteredMachineBackend({
        agentHub: getSharedDesktopAgentHub(),
        deviceLocalHub: getSharedDeviceLocalHub()
      })
    ),
    agentInbox: createAgentInboxPort(host.store),
    loadSkill: async (name, sessionId) => {
      const result = await host.resolveSkillLoad(name, sessionId);
      if (result.manifest) persistActiveSkillManifest(host.store, sessionId, result.manifest);
      return result;
    },
    searchSkills: (query, sessionId, limit) => host.resolveSkillSearch(query, sessionId, limit),
    updateTodo: async (sessionId, items) => {
      const session = host.store.getSession(sessionId);
      if (!session) {
        throw new NotFoundError('Session', sessionId);
      }
      return host.store.updateSession(sessionId, { todo: items }).todo;
    },
    createTask: async (input) => host.store.createTask(input),
    getTask: async (taskId) => host.store.getTask(taskId),
    listTasks: async () => host.store.listTasks(),
    updateTask: async (taskId, patch) => {
      const mergedPatch = { ...patch };
      if (patch.metadata) {
        const existing = host.store.getTask(taskId);
        mergedPatch.metadata = { ...existing?.metadata, ...patch.metadata };
      }
      const task = host.store.updateTask(taskId, mergedPatch);
      if (patch.status === 'completed') {
        await host.unblockDependentTasks(taskId);
      }
      return task;
    },
    harnessWriteSpec: async (context, input) => {
      const root = context.workspaceRoot ?? context.repoRoot;
      const relName = harnessWriteSpecBasename(input.kind);
      const relPath = join(HARNESS_ARTIFACT_DIR, relName);
      const dir = join(root, HARNESS_ARTIFACT_DIR);
      await mkdir(dir, { recursive: true });
      const abs = join(root, relPath);
      await writeFile(abs, input.content, 'utf8');
      return relPath;
    },
    spawnSubagent: async (context, prompt, role, opts) =>
      host.spawnSubagent(context, prompt, role, opts),
    spawnSubagentOutcome: host.spawnSubagentOutcome
      ? async (context, prompt, role, opts) =>
          host.spawnSubagentOutcome!(context, prompt, role, opts)
      : undefined,
    spawnTeammate: async (context, input) => host.spawnTeammate(context, input),
    spawnTeammateOutcome: host.spawnTeammateOutcome
      ? async (context, input) => host.spawnTeammateOutcome!(context, input)
      : undefined,
    listAgents: async () => host.store.listAgents(),
    sendMail: async (context, input) =>
      host.store.createMail({
        fromAgentId: context.agent.id,
        toAgentId: input.toAgentId,
        type: input.type ?? 'message',
        content: input.content,
        correlationId: input.correlationId,
        sessionId: context.session.id,
        taskId: context.task?.id
      }),
    readInbox: async (agentId) => {
      const messages = host.store.listMailbox(agentId, true);
      return messages.map((message) => host.store.markMailRead(message.id));
    },
    startBackgroundJob: async (sessionId, command, options) => {
      const job=await host.startBackgroundJob(sessionId,command,options);
      const parked=parkBackgroundDurableWait(host.store,sessionId,job);
      return {...job,...(parked?{waitFor:parked.waitFor,waitId:parked.waitId,hostParked:true}:{})};
    },
    directIsolationApproved: (sessionId, toolName, args) =>
      approvalGrantsDirectIsolation(host.store.listApprovals(), sessionId, toolName, args),
    getBackgroundJob: async (jobId) => host.store.getBackgroundJob(jobId),
    listBackgroundJobs: async (sessionId) => host.store.listBackgroundJobs(sessionId),
    listWorkspaces: async () =>
      host.store.listWorkspaces().map((workspace) => ({
        id: workspace.id,
        taskId: workspace.taskId,
        name: workspace.name,
        rootPath: workspace.rootPath,
        mode: workspace.mode
      })),
    upsertSessionMemory: async (sessionId, scope, key, value, metadata) => {
      const entry = host.store.upsertSessionMemory({ sessionId, scope, key, value, metadata });
      if (!entry || typeof entry !== 'object') return;
      const previous = readSessionMemoryWritePrevious(entry);
      if (previous === undefined) return;
      // RuntimeToolServices types this as void. memory_set reads the receipt at runtime.
      return { previous } as unknown as void;
    },
    currentUserText: async (sessionId) => host.store.listHistory(sessionId,{role:'user',limit:1}).messages
      .flatMap(message=>message.parts.filter(part=>part.type==='text').map(part=>part.text)).join('\n'),
    listSessionMemory: async (sessionId, scope) => host.store.listSessionMemory(sessionId, scope),
    deleteSessionMemory: async (sessionId, scope, key) =>
      host.store.deleteSessionMemory(sessionId, scope, key),
    upsertAgentMemory: async (input: UpsertAgentMemoryInput) => {
      const am = host.store.agentMemory();
      if (input.expectedUpdatedAt !== undefined) {
        const result = am.setIfUnchanged({
          scope: input.scope,
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          sessionId: input.sessionId,
          userId: input.userId,
          tenantId: input.tenantId,
          agentId: input.agentId,
          importance: 0.5,
          confidence: 'medium',
          verificationState: input.verificationState,
          verificationEvidence: input.verificationEvidence,
          expectedUpdatedAt: input.expectedUpdatedAt
        });
        if (!result.ok && result.conflict) {
          return {
            conflict: true,
            currentUpdatedAt: result.currentUpdatedAt,
            entry: result.entry
          } as unknown as void;
        }
        return { previous: result.previous, entry: result.entry } as unknown as void;
      }
      const saved = am.setWithPrevious({
        scope: input.scope,
        namespace: input.namespace,
        key: input.key,
        value: input.value,
        sessionId: input.sessionId,
        userId: input.userId,
        tenantId: input.tenantId,
        agentId: input.agentId,
        importance: 0.5,
        confidence: 'medium',
        verificationState: input.verificationState,
        verificationEvidence: input.verificationEvidence
      });
      // Same void-typed host contract; the object is the atomic previous row.
      return { previous: saved.previous, entry: saved.entry } as unknown as void;
    },
    deleteAgentMemory: async (input: DeleteAgentMemoryInput) => deleteOwnedAgentMemory(host.store, input, host.stateDir),
    listAgentMemory: async (input) =>
      host.store.agentMemory().search({
        scope: input.scope,
        sessionId: input.sessionId,
        userId: input.userId,
        tenantId: input.tenantId,
        tenantOrGlobal: input.tenantOrGlobal,
        agentId: input.agentId,
        agentUnscoped: input.agentUnscoped,
        query: input.query,
        limit: input.limit ?? 40
      }),
    prefetchAgentMemory: async (input) => prefetchMemory(host.store, input),
    getAgentMemoryById: async (id) => host.store.agentMemory().getEntryById(id),
    botLookup: host.store,
    historyStore: host.store,
    chatAttachmentStore: host.store,
    listSessionMessages: (sessionId) => host.store.listMessages(sessionId),
    compactContext: host.compactContext
      ? (context, opts) => host.compactContext!(context, opts)
      : undefined,
    webSearchSettingsStore: host.store,
    visionAnalyze: async ({ sessionId: sid, assetIds, prompt, signal: sig }) => {
      const vlModel = process.env.RAW_AGENT_VL_MODEL_NAME?.trim();
      const baseUrl = (
        process.env.RAW_AGENT_VL_BASE_URL ??
        process.env.RAW_AGENT_BASE_URL ??
        ''
      ).trim();
      const apiKey = (
        process.env.RAW_AGENT_VL_API_KEY ??
        process.env.RAW_AGENT_API_KEY ??
        ''
      ).trim();
      if (!vlModel || !baseUrl || !apiKey) {
        throw new ValidationError(
          'vision_analyze requires RAW_AGENT_VL_MODEL_NAME and API base URL/key'
        );
      }
      const { runOpenAiVisionTurn } = await import('../model/model-adapters.js');
      const urls = await collectVisionDataUrls(host, sid, assetIds);
      if (urls.length === 0) {
        throw new NotFoundError('image assets', sid);
      }
      return runOpenAiVisionTurn({
        baseUrl,
        apiKey,
        model: vlModel,
        userPrompt: prompt,
        imageDataUrls: urls,
        signal: sig
      });
    },
    forkSiblingFileFacts: (context) =>
      loadForkSiblingFileFacts(host.store, context.session, primaryWorkspacePath(context), context.stateDir),
    noteForkSiblingWrite: (context, absolutePath) => {
      recordForkSiblingWrite(host.store, context.session, primaryWorkspacePath(context), absolutePath);
    }
  };
}
