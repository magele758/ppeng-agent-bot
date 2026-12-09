import { flowSessionView } from './flow-session-view.js';
import { applySessionFavorite } from '../session-favorite.js';
import { sessionToolGrantPatch } from '../session-tool-grant.js';
import { sendSessionList } from '../session-list-summary.js';
import { goalScope } from '@ppeng/agent-core';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  A2uiActionValidationError,
  AppError,
  applyUnboundTaskModePatch,
  applyUnboundWorkspaceBindingPatch,
  buildSessionModelView,
  canAccessSession,
  describePermissionMode,
  errorMessage,
  filterSessionsByQuery,
  mergeModelRefMetadata,
  NotFoundError,
  parseModelOverrideInput,
  normalizeBotThinkingEffort,
  parseModelRef,
  parseSessionMaxTurns,
  parsePermissionMode,
  parseTaskMode,
  parseWorkspaceBinding,
  ConflictError,
  listSessionBotActivity,
  ptcMetadataPatchFromInput,
  resolveBotIdFromBody,
  retrieveSessionToolResult,
  shiftPermissionMode,
  stampOwnerMetadata,
  storedToolResultToJson,
  ValidationError,
  normalizeContextSources,
  recordSessionA2uiDraft,
  replaySessionA2uiMetadata,
  resolveA2uiSourceMessages,
  validateAndBoundA2uiAction,
  applyContextSources,
  upsertGoalFromApi,
  type ModelStreamChunk,
  type RawAgentRuntime,
  type RequestAuth,
  type MessageReplyTo,
  type SessionRecord,
  type UpdateBotInput
} from '@ppeng/agent-core';
import { cancelInputSuggestion } from './input-suggestion.js';
import { readBotPinInput } from './bots.js';
import { guardBotChatCommand, guardBotPins, guardBotTaggedMetadata } from '../bot-pin-guard.js';
import type { RouteSpec } from '../routing.js';
import { etagFromState, json, sendIfNotModified, sseInit, sseSend } from '../http-utils.js';
import { steerHttpFromAdmission } from '../steer-ack.js';
import { appliedLoopEngine, readLoopSettings } from '../loop-settings.js';
import { steerRequestOptions } from '../steer-request.js';
import { assertWorkspaceBindingRefs } from './workspace.js';
import { guardSession, listedSessions, wrapSessionIdRoutes } from '../session-guard.js';
import { resolveSessionImagePath } from '../session-image.js';
import { messageSearchRoutes } from './message-search.js';
import { withoutRunLogs } from '../session-detail-view.js';

function imageAssetIdsFromBody(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.imageAssetIds)) return [];
  return body.imageAssetIds.map(String).filter(Boolean);
}

/** Fallback steer text when the user sent only attachments and/or images. */
function steerPlaceholder(attachmentCount: number, imageCount: number): string {
  if (attachmentCount) return '(attachment)';
  return imageCount ? '(image)' : '';
}

function steerClientRequestId(value: unknown): string | undefined {
  const id = typeof value === 'string' ? value.trim() : '';
  return id.length > 0 && id.length <= 64 ? id : undefined;
}

function attachmentIdsFromBody(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.attachmentIds)) return [];
  return body.attachmentIds.map(String).filter(Boolean);
}

function hasContextSources(body: Record<string, unknown>): boolean {
  return normalizeContextSources(body.contextSources).length > 0;
}

function replyToFromBody(body: Record<string, unknown>): string | MessageReplyTo | undefined {
  const raw = body.replyTo;
  if (typeof raw === 'string') return raw;
  if (raw == null) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as MessageReplyTo;
  throw new ValidationError('Invalid replyTo');
}

/** Same rule as PATCH /api/bots/:id: a junk level is a 400 and null drops the key. */
function normalizeThinkingEffortMetadata(extra: Record<string, unknown>): void {
  if (!('thinkingEffort' in extra)) return;
  const pin = normalizeBotThinkingEffort(extra.thinkingEffort);
  if (pin) extra.thinkingEffort = pin;
  else delete extra.thinkingEffort;
}

/** Model and thinking effort pins sent as create-time metadata on a Bot chat. */
function botPinPatchFromMetadata(rawMeta: unknown): UpdateBotInput {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {};
  return readBotPinInput(rawMeta as Record<string, unknown>);
}

function sessionMetadataFromBody(
  runtime: RawAgentRuntime,
  body: Record<string, unknown>,
  auth: RequestAuth
): Record<string, unknown> {
  const extra =
    body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
      ? { ...(body.metadata as Record<string, unknown>) }
      : {};
  guardBotTaggedMetadata(runtime, auth, extra);
  if (Array.isArray(body.enabledOptionalToolGroups)) {
    extra.enabledOptionalToolGroups = body.enabledOptionalToolGroups.map(String).filter(Boolean);
  }
  Object.assign(extra, ptcMetadataPatchFromInput(body));
  if ('maxTurns' in extra) {
    extra.maxTurns = parseSessionMaxTurns(extra.maxTurns);
  }
  if ('modelOverride' in extra) {
    const pin = parseModelOverrideInput(extra.modelOverride);
    if (pin) extra.modelOverride = pin;
    else delete extra.modelOverride;
  }
  normalizeThinkingEffortMetadata(extra);
  if (!parseTaskMode(extra.taskRunMode)) {
    extra.taskRunMode = readLoopSettings(runtime.store).defaultTaskMode;
  }
  if (typeof extra.skillScope !== 'string') {
    extra.skillScope = readLoopSettings(runtime.store).defaultSkillScope;
  }
  const binding = parseWorkspaceBinding(body.workspaceBinding ?? extra.workspaceBinding);
  if (binding) {
    assertWorkspaceBindingRefs(runtime, binding);
    extra.workspaceBinding = binding;
  }
  return stampOwnerMetadata(mergeModelRefMetadata(runtime.store, extra, body), auth);
}

function maybeMergeOptionalGroupsFromBody(
  runtime: RawAgentRuntime,
  sessionId: string,
  body: Record<string, unknown>
): void {
  if (Array.isArray(body.enabledOptionalToolGroups)) {
    runtime.mergeSessionMetadata(sessionId, {
      enabledOptionalToolGroups: body.enabledOptionalToolGroups.map(String).filter(Boolean)
    });
  }
  const ptcPatch = ptcMetadataPatchFromInput(body);
  if (Object.keys(ptcPatch).length > 0) {
    const session = runtime.getSession(sessionId);
    const incomingMode = parseTaskMode(ptcPatch.taskRunMode);
    const bind = applyUnboundTaskModePatch(session?.metadata, incomingMode);
    if (bind.ok) {
      const { taskRunMode: _ignored, ...rest } = ptcPatch;
      runtime.mergeSessionMetadata(sessionId, { ...rest, ...bind.patch });
    }
  }
  const modelRef = parseModelRef(body.modelRef) ?? parseModelRef(body);
  if (modelRef || body.modelRef === null) {
    runtime.mergeSessionMetadata(sessionId, { modelRef: modelRef ?? null });
  }
}

const BOT_POLICY_METADATA_KEYS = ['permissionMode', 'allowedTools', 'allowedSkills'] as const;

/**
 * Bot permission / tool / skill policy has dedicated, validated write paths. A create-time
 * `metadata` blob must not reach the canonical chat and bypass them.
 */
function assertNoBotPolicyInMetadata(body: Record<string, unknown>): void {
  const meta = body.metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return;
  const present = BOT_POLICY_METADATA_KEYS.filter((key) => key in (meta as Record<string, unknown>));
  if (present.length === 0) return;
  throw new ValidationError(
    `metadata.${present.join(', metadata.')} cannot be set when opening a Bot chat via botId. ` +
      'Use PATCH /api/bots/:id for allowedTools / allowedSkills and PATCH /api/sessions/:id for permissionMode.'
  );
}

/** Moving a session into bypass needs an explicit `confirmBypass: true` from the caller. */
function assertBypassConfirmed(
  runtime: RawAgentRuntime,
  sessionId: string,
  input: { mode?: unknown; shift?: unknown },
  confirmBypass: unknown
): void {
  let target;
  if (input.shift === 'elevate' || input.shift === 'demote') {
    target = shiftPermissionMode(runtime.getPermissionMode(sessionId), input.shift);
  } else if (typeof input.mode === 'string') {
    target = parsePermissionMode(input.mode);
  }
  if (target === 'bypass' && confirmBypass !== true) {
    throw new ValidationError('Setting permissionMode to bypass requires confirmBypass: true');
  }
}

/** Open canonical Bot Chat and apply session metadata from the request body. */
function openBotFromBody(
  runtime: RawAgentRuntime,
  body: Record<string, unknown>,
  auth: RequestAuth
): { sessionId: string } | undefined {
  const botId = resolveBotIdFromBody(body);
  if (!botId) return undefined;
  assertNoBotPolicyInMetadata(body);
  const pins = guardBotPins(runtime, auth, botId, botPinPatchFromMetadata(body.metadata));
  const extra = sessionMetadataFromBody(runtime, body, auth);
  if (Object.keys(pins).length > 0) {
    // Same rules as PATCH /api/bots/:id (model in the picker list, a known effort level; 400
    // otherwise), applied to every chat of the bot, before openBot so a freshly created
    // per-user chat inherits them.
    runtime.updateBot(botId, pins);
  }
  const opened = runtime.openBot(
    botId,
    auth.user ? { userId: auth.user.id, tenantId: auth.user.tenantId } : undefined
  );
  if (Object.keys(extra).length > 0) {
    runtime.mergeSessionMetadata(opened.sessionId, extra);
  }
  return { sessionId: opened.sessionId };
}

function plainCommandText(body: Record<string, unknown>): string | undefined {
  if (
    imageAssetIdsFromBody(body).length > 0 ||
    attachmentIdsFromBody(body).length > 0 ||
    hasContextSources(body)
  ) {
    return undefined;
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  return message || undefined;
}

async function replyBotChatCommand(
  runtime: RawAgentRuntime,
  sessionId: string,
  text: string,
  response: ServerResponse,
  auth: RequestAuth
): Promise<boolean> {
  guardBotChatCommand(runtime, auth, sessionId, text);
  const command = await runtime.handleBotChatCommand(sessionId, text);
  if (!command) return false;
  json(response, 200, {
    command,
    session: runtime.getSession(sessionId),
    latestAssistant: command.reply,
    messages: runtime.getSessionMessages(sessionId)
  });
  return true;
}

function hasUserContent(body: Record<string, unknown>): boolean {
  const message = typeof body.message === 'string' && body.message.trim();
  return (
    Boolean(message) ||
    imageAssetIdsFromBody(body).length > 0 ||
    attachmentIdsFromBody(body).length > 0 ||
    hasContextSources(body)
  );
}

function sendBodyContentToSession(
  runtime: RawAgentRuntime,
  sessionId: string,
  body: Record<string, unknown>
): void {
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const imgIds = imageAssetIdsFromBody(body);
  const attIds = attachmentIdsFromBody(body);
  maybeMergeOptionalGroupsFromBody(runtime, sessionId, body);
  runtime.sendUserMessage(sessionId, message || (imgIds.length ? '(image)' : '(attachment)'), {
    replyTo: replyToFromBody(body),
    imageAssetIds: imgIds,
    attachmentIds: attIds,
    contextSources: body.contextSources,
    autoRun: body.autoRun !== false
  });
}

function teamLinksAndRoots(sessions: SessionRecord[]): {
  roots: SessionRecord[];
  links: Array<{ parentId: string; childId: string }>;
} {
  const ids = new Set(sessions.map((s) => s.id));
  const links = sessions
    .filter((s) => s.parentSessionId && ids.has(s.parentSessionId))
    .map((s) => ({ parentId: s.parentSessionId as string, childId: s.id }));
  const roots = sessions.filter((s) => !s.parentSessionId || !ids.has(s.parentSessionId));
  return { roots, links };
}

function collectDescendants(sessions: SessionRecord[], rootId: string): SessionRecord[] {
  const byParent = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    if (!s.parentSessionId) continue;
    const arr = byParent.get(s.parentSessionId) ?? [];
    arr.push(s);
    byParent.set(s.parentSessionId, arr);
  }
  const out: SessionRecord[] = [];
  const stack = [...(byParent.get(rootId) ?? [])];
  while (stack.length) {
    const s = stack.pop()!;
    out.push(s);
    for (const c of byParent.get(s.id) ?? []) stack.push(c);
  }
  return out;
}

/** Compact counts for terminals / dashboards (long-running team + mailbox backlog). */
function buildTeamOverviewPulse(
  sessions: SessionRecord[],
  pendingMailbox: { total: number; byRecipientAgentId: Record<string, number> }
): {
  sessionCount: number;
  byStatus: Partial<Record<SessionRecord['status'], number>>;
  byMode: Partial<Record<SessionRecord['mode'], number>>;
  pendingMailboxTotal: number;
  sessionIdsWithPendingMailbox: string[];
  pendingMailboxByRecipientAgentId: Record<string, number>;
} {
  const byStatus: Partial<Record<SessionRecord['status'], number>> = {};
  const byMode: Partial<Record<SessionRecord['mode'], number>> = {};
  for (const s of sessions) {
    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    byMode[s.mode] = (byMode[s.mode] ?? 0) + 1;
  }
  const sessionIdsWithPendingMailbox = sessions
    .filter((s) => (pendingMailbox.byRecipientAgentId[s.agentId] ?? 0) > 0)
    .map((s) => s.id);
  return {
    sessionCount: sessions.length,
    byStatus,
    byMode,
    pendingMailboxTotal: pendingMailbox.total,
    sessionIdsWithPendingMailbox,
    pendingMailboxByRecipientAgentId: pendingMailbox.byRecipientAgentId
  };
}

function endSse(response: ServerResponse<IncomingMessage>): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    response.end();
  } catch {
    /* The browser already went away. That is not a user stop. */
  }
}

async function streamRun(
  runtime: RawAgentRuntime,
  response: ServerResponse<IncomingMessage>,
  sessionId: string
) {
  sseInit(response);
  sseSend(response, 'ready', { ok: true, durableAssistantIds: true });
  sseSend(response, 'session', { session: runtime.getSession(sessionId) });
  // Refresh, hot reload, and a dropped socket are not a user stop. The run keeps
  // going so a later visit can follow it, and the finished turn stays in history.
  // Explicit stop is POST /cancel, which calls cancelSession on its own.
  response.on('error', () => undefined);
  try {
    await runtime.runHumanSession(sessionId, {
      onModelStreamChunk: (chunk: ModelStreamChunk) => sseSend(response, 'model', chunk),
      steerDrainPolicy: appliedLoopEngine(readLoopSettings(runtime.store)).steerDrainPolicy
    });
    sseSend(response, 'result', {
      session: runtime.getSession(sessionId),
      latestAssistant: runtime.getLatestAssistantText(sessionId)
    });
  } catch (error) {
    sseSend(response, 'error', { message: error instanceof Error ? error.message : String(error) });
  }
  endSse(response);
}

const FOLLOW_RUN_WAIT_MS = 20_000;

/**
 * Watch a session run that someone else starts (approval resume). Subscribing
 * does not start a run, and hanging up does not cancel it.
 */
async function followSessionStream(
  runtime: RawAgentRuntime,
  response: ServerResponse<IncomingMessage>,
  sessionId: string
) {
  sseInit(response);
  response.on('error', () => undefined);
  const detach = runtime.subscribeModelStream(sessionId, (chunk: ModelStreamChunk) => {
    sseSend(response, 'model', chunk);
  });
  const detachView = runtime.subscribeSessionView(sessionId, (view) => {
    sseSend(response, 'session', view);
  });
  sseSend(response, 'ready', { ok: true, durableAssistantIds: true });
  const clientGone = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) clientGone.abort();
  };
  response.on('close', onClose);
  try {
    await runtime.waitForSessionRun(sessionId, {
      signal: clientGone.signal,
      timeoutMs: FOLLOW_RUN_WAIT_MS
    });
    if (!clientGone.signal.aborted) {
      sseSend(response, 'result', {
        session: runtime.getSession(sessionId),
        latestAssistant: runtime.getLatestAssistantText(sessionId)
      });
    }
  } catch (error) {
    if (!clientGone.signal.aborted) {
      sseSend(response, 'error', { message: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    detach();
    detachView();
    response.removeListener('close', onClose);
    endSse(response);
  }
}

function goalPatchFromBody(body: Record<string, unknown>): Record<string, unknown> {
  const goalPatch: Record<string, unknown> = {};
  assignGoalCondition(body, goalPatch);
  assignGoalEnabled(body, goalPatch);
  assignGoalMaxTurns(body, goalPatch);
  return goalPatch;
}

function assignGoalCondition(body: Record<string, unknown>, goalPatch: Record<string, unknown>): void {
  if (typeof body.goalCondition !== 'string') return;
  const cond = body.goalCondition.trim();
  goalPatch.goalCondition = cond;
  goalPatch.goalEnabled = cond.length > 0;
}

function assignGoalEnabled(body: Record<string, unknown>, goalPatch: Record<string, unknown>): void {
  if (typeof body.goalEnabled !== 'boolean') return;
  goalPatch.goalEnabled = body.goalEnabled;
  if (!body.goalEnabled) goalPatch.goalCondition = '';
}

function assignGoalMaxTurns(body: Record<string, unknown>, goalPatch: Record<string, unknown>): void {
  const turns = body.goalMaxTurns;
  if (typeof turns !== 'number' || !Number.isFinite(turns)) return;
  goalPatch.goalMaxTurns = Math.max(1, Math.min(100, Math.floor(turns)));
}

function rejectBotGoalShadow(runtime: RawAgentRuntime, id: string, goalPatch: Record<string, unknown>): void {
  if (Object.keys(goalPatch).length === 0 || !goalScope(runtime.store, runtime.getSession(id)!)) return;
  throw new ConflictError('Bot goals are managed through Bot messages and goal actions');
}

function rejectClearedPermissionMode(body: Record<string, unknown>): void {
  if (body.permissionMode !== null) return;
  throw new ValidationError('permissionMode cannot be cleared; set one of plan|ask|acceptEdits|auto|bypass');
}

function permissionChangeRequested(body: Record<string, unknown>): boolean {
  return typeof body.permissionMode === 'string'
    || body.shiftPermission === 'elevate'
    || body.shiftPermission === 'demote';
}

function permissionModeInput(body: Record<string, unknown>): { mode?: string; shift?: 'elevate' | 'demote' } {
  return {
    mode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
    shift: permissionShift(body.shiftPermission)
  };
}

function permissionShift(shift: unknown): 'elevate' | 'demote' | undefined {
  if (shift === 'elevate' || shift === 'demote') return shift;
  return undefined;
}

function applyOptionalToolGroups(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  if (!Array.isArray(body.enabledOptionalToolGroups)) return;
  runtime.mergeSessionMetadata(id, {
    enabledOptionalToolGroups: body.enabledOptionalToolGroups.map(String).filter(Boolean)
  });
}

function applySessionToolGrants(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const patch = sessionToolGrantPatch(body);
  if (!patch) return;
  runtime.mergeSessionMetadata(id, patch);
}

function applyTaskModeMetadata(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const ptcPatch = ptcMetadataPatchFromInput(body);
  if (Object.keys(ptcPatch).length === 0) return;
  mergeUnboundTaskMode(runtime, id, ptcPatch);
}

function mergeUnboundTaskMode(runtime: RawAgentRuntime, id: string, ptcPatch: Record<string, unknown>): void {
  const session = runtime.getSession(id);
  const incomingMode = parseTaskMode(ptcPatch.taskRunMode);
  const bind = applyUnboundTaskModePatch(session?.metadata, incomingMode);
  if (!bind.ok) {
    throw new ConflictError(`taskRunMode is write-once; session bound to ${bind.bound}`);
  }
  const { taskRunMode: _ignored, ...rest } = ptcPatch;
  runtime.mergeSessionMetadata(id, { ...rest, ...bind.patch });
}

function applyGoalMetadata(runtime: RawAgentRuntime, id: string, goalPatch: Record<string, unknown>): void {
  if (Object.keys(goalPatch).length === 0) return;
  runtime.mergeSessionMetadata(id, goalPatch);
  rememberGoalCondition(runtime, id, goalPatch);
}

function rememberGoalCondition(runtime: RawAgentRuntime, id: string, goalPatch: Record<string, unknown>): void {
  const cond = goalConditionText(goalPatch);
  if (!cond) return;
  try {
    upsertGoalFromApi(runtime.store.goal(), {
      sessionId: id,
      condition: cond,
      maxTurns: goalMaxTurnsOrUndefined(goalPatch)
    });
  } catch {
    /* fail-soft */
  }
}

function goalConditionText(goalPatch: Record<string, unknown>): string {
  if (typeof goalPatch.goalCondition !== 'string') return '';
  return goalPatch.goalCondition.trim();
}

function goalMaxTurnsOrUndefined(goalPatch: Record<string, unknown>): number | undefined {
  if (typeof goalPatch.goalMaxTurns !== 'number') return undefined;
  return goalPatch.goalMaxTurns;
}

function applyWorkspaceBindingPatch(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const incoming = incomingWorkspaceBinding(body);
  if (!incoming) return;
  bindWorkspace(runtime, id, incoming);
}

function incomingWorkspaceBinding(body: Record<string, unknown>) {
  if (body.workspaceBinding === undefined) return undefined;
  if (body.workspaceBinding === null) return { kind: 'default' as const };
  const parsed = parseWorkspaceBinding(body.workspaceBinding);
  if (!parsed) throw new ValidationError('Invalid workspaceBinding');
  return parsed;
}

function bindWorkspace(
  runtime: RawAgentRuntime,
  id: string,
  incoming: NonNullable<ReturnType<typeof incomingWorkspaceBinding>>
): void {
  if (incoming.kind !== 'default') assertWorkspaceBindingRefs(runtime, incoming);
  const session = runtime.getSession(id);
  const bind = applyUnboundWorkspaceBindingPatch(session?.metadata, incoming);
  if (!bind.ok) {
    throw new ConflictError(`workspaceBinding is write-once; session bound to ${bind.bound.kind}`);
  }
  runtime.mergeSessionMetadata(id, bind.patch);
}

function applyModelRefPatch(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const modelRef = parseModelRef(body.modelRef) ?? parseModelRef(body);
  if (modelRef || body.modelRef === null) {
    runtime.mergeSessionMetadata(id, { modelRef: modelRef ?? null });
  }
}

function applySessionRecordPatch(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const sessionPatch = sessionRecordPatch(body);
  if (Object.keys(sessionPatch).length === 0) return;
  runtime.store.updateSession(id, sessionPatch);
}

function sessionRecordPatch(body: Record<string, unknown>): Partial<Omit<SessionRecord, 'id' | 'createdAt'>> {
  const sessionPatch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>> = {};
  assignAgentId(body, sessionPatch);
  assignSessionMode(body, sessionPatch);
  return sessionPatch;
}

function assignAgentId(
  body: Record<string, unknown>,
  patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>
): void {
  if (typeof body.agentId !== 'string') return;
  const agentId = body.agentId.trim();
  if (!agentId) return;
  patch.agentId = agentId;
}

function assignSessionMode(
  body: Record<string, unknown>,
  patch: Partial<Omit<SessionRecord, 'id' | 'createdAt'>>
): void {
  const mode = sessionModeFromBody(body.mode);
  if (!mode) return;
  patch.mode = mode;
}

function sessionModeFromBody(mode: unknown): SessionRecord['mode'] | undefined {
  if (mode === 'chat' || mode === 'task' || mode === 'subagent' || mode === 'teammate') return mode;
  return undefined;
}

function requireSession(runtime: RawAgentRuntime, id: string): SessionRecord {
  const session = runtime.getSession(id);
  if (!session) throw new NotFoundError('Session');
  return session;
}

/** Metadata and record fields for PATCH /api/sessions/:id. Favorite stays in applySessionFavorite. */
function applySessionPatch(runtime: RawAgentRuntime, id: string, body: Record<string, unknown>): void {
  const goalPatch = goalPatchFromBody(body);
  rejectBotGoalShadow(runtime, id, goalPatch);
  rejectClearedPermissionMode(body);
  assertBypassConfirmed(
    runtime,
    id,
    { mode: body.permissionMode, shift: body.shiftPermission },
    body.confirmBypass
  );
  applyOptionalToolGroups(runtime, id, body);
  applyTaskModeMetadata(runtime, id, body);
  applyGoalMetadata(runtime, id, goalPatch);
  applyWorkspaceBindingPatch(runtime, id, body);
  applyModelRefPatch(runtime, id, body);
  applySessionRecordPatch(runtime, id, body);
  applySessionToolGrants(runtime, id, body);
}

function a2uiDraftInput(body: Record<string, unknown>): {
  surfaceId: string;
  dataRevision: number;
  generation?: number;
  dataModel: Record<string, unknown>;
} {
  const dm = body.dataModel;
  if (!dm || typeof dm !== 'object' || Array.isArray(dm)) {
    throw new ValidationError('dataModel must be a plain object');
  }
  const generation = body.generation === undefined ? undefined : Number(body.generation);
  return {
    surfaceId: String(body.surfaceId ?? '').trim(),
    dataRevision: Number(body.dataRevision),
    ...(generation !== undefined ? { generation } : {}),
    dataModel: dm as Record<string, unknown>
  };
}

function withSessionA2uiTx<T>(
  runtime: RawAgentRuntime,
  id: string,
  fn: (latest: SessionRecord) => {
    nextMetadata: Record<string, unknown>;
    afterUpdate?: () => void;
    result: T;
  }
): T {
  runtime.store.db.exec('SAVEPOINT a2ui_session_meta');
  try {
    const latest = runtime.getSession(id);
    if (!latest) throw new NotFoundError('Session');
    const { nextMetadata, afterUpdate, result } = fn(latest);
    runtime.store.updateSession(id, { metadata: nextMetadata });
    afterUpdate?.();
    runtime.store.db.exec('RELEASE SAVEPOINT a2ui_session_meta');
    return result;
  } catch (error) {
    try {
      runtime.store.db.exec('ROLLBACK TO SAVEPOINT a2ui_session_meta');
      runtime.store.db.exec('RELEASE SAVEPOINT a2ui_session_meta');
    } catch {
      /* ignore rollback cleanup failure */
    }
    throw error;
  }
}

function a2uiOrderedMessages(runtime: RawAgentRuntime, id: string, metadata: Record<string, unknown>) {
  const cursor = metadata.a2uiSurfaceCursor as { seq?: number } | undefined;
  const folded = runtime.store.foldMessages(id);
  return resolveA2uiSourceMessages(folded, {
    afterSeq: cursor?.seq ?? 0,
    readHistoryById: (messageId) => runtime.store.readHistoryById(id, messageId),
    listSurfaceNodes: () => runtime.store.listSurfaceNodes(id)
  });
}

function readA2uiDraftResponse(
  runtime: RawAgentRuntime,
  session: SessionRecord,
  rawSurfaceId: string | null
): Record<string, unknown> {
  const meta = session.metadata ?? {};
  const synced = replaySessionA2uiMetadata(meta, a2uiOrderedMessages(runtime, session.id, meta));
  const drafts =
    synced.a2uiDrafts && typeof synced.a2uiDrafts === 'object' && !Array.isArray(synced.a2uiDrafts)
      ? (synced.a2uiDrafts as Record<string, unknown>)
      : {};
  const surfaces =
    synced.a2uiSurfaces && typeof synced.a2uiSurfaces === 'object' && !Array.isArray(synced.a2uiSurfaces)
      ? (synced.a2uiSurfaces as Record<string, Record<string, unknown>>)
      : {};
  const surfaceId = (rawSurfaceId ?? '').trim();
  if (!surfaceId) return { sessionId: session.id, drafts };
  const rawSurf = surfaces[surfaceId];
  const surface = rawSurf
    ? {
        surfaceId,
        dataRevision: typeof rawSurf.dataRevision === 'number' ? rawSurf.dataRevision : 0,
        ...(typeof rawSurf.assistantRevision === 'number' ? { assistantRevision: rawSurf.assistantRevision } : {}),
        generation: typeof rawSurf.generation === 'number' ? rawSurf.generation : 0,
        dataModel:
          rawSurf.dataModel && typeof rawSurf.dataModel === 'object'
            ? rawSurf.dataModel
            : {}
      }
    : null;
  return { sessionId: session.id, surfaceId, draft: drafts[surfaceId] ?? null, surface, drafts };
}

function recordA2uiDraftOrThrow(
  runtime: RawAgentRuntime,
  id: string,
  metadata: Record<string, unknown>,
  input: ReturnType<typeof a2uiDraftInput>
): Record<string, unknown> {
  try {
    return recordSessionA2uiDraft(metadata, input, a2uiOrderedMessages(runtime, id, metadata));
  } catch (error) {
    if (error instanceof A2uiActionValidationError) throw new ValidationError(error.message);
    throw error;
  }
}

function extractSurfaceSnapshotEntry(
  metadata: Record<string, unknown>,
  surfaceId: string
): Record<string, unknown> | undefined {
  const surfaces =
    metadata.a2uiSurfaces && typeof metadata.a2uiSurfaces === 'object' && !Array.isArray(metadata.a2uiSurfaces)
      ? (metadata.a2uiSurfaces as Record<string, Record<string, unknown>>)
      : {};
  const rawSurf = surfaces[surfaceId];
  if (!rawSurf) return undefined;
  return {
    surfaceId,
    dataRevision: typeof rawSurf.dataRevision === 'number' ? rawSurf.dataRevision : 0,
    ...(typeof rawSurf.assistantRevision === 'number' ? { assistantRevision: rawSurf.assistantRevision } : {}),
    generation: typeof rawSurf.generation === 'number' ? rawSurf.generation : 0,
    dataModel:
      rawSurf.dataModel && typeof rawSurf.dataModel === 'object'
        ? rawSurf.dataModel
        : {}
  };
}

function validateA2uiActionOrThrow(
  runtime: RawAgentRuntime,
  session: SessionRecord,
  id: string,
  body: Record<string, unknown>
): ReturnType<typeof validateAndBoundA2uiAction> {
  try {
    const meta = session.metadata ?? {};
    return validateAndBoundA2uiAction({ session, messages: a2uiOrderedMessages(runtime, id, meta), body });
  } catch (error) {
    if (error instanceof A2uiActionValidationError) throw new ValidationError(error.message);
    throw error;
  }
}

export function sessionsRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  return wrapSessionIdRoutes(runtime, [
    ...messageSearchRoutes(runtime),
    // GET /api/sessions  (ETag-conditional for cheap polling)
    {
      method: 'GET',
      pattern: '/api/sessions',
      handler: (ctx) => {
        const q = ctx.url.searchParams.get('q') ?? '';
        const sessions = filterSessionsByQuery(listedSessions(runtime, ctx.auth), q);
        sendSessionList(ctx, sessions, runtime.getStateVersion());
      }
    },

    // POST /api/sessions/cancel-all — must be registered before /:id
    {
      method: 'POST',
      pattern: '/api/sessions/cancel-all',
      handler: ({ response, auth }) => {
        const allowed =
          auth.isolate && auth.user
            ? new Set(listedSessions(runtime, auth).map((session) => session.id))
            : undefined;
        const { sessionIds } = runtime.cancelAllSessions(allowed);
        json(response, 200, { ok: true, sessionIds });
      }
    },

    // POST /api/sessions/bulk-delete — must be registered before /:id
    {
      method: 'POST',
      pattern: '/api/sessions/bulk-delete',
      handler: async ({ readBody, response, auth }) => {
        const body = ((await readBody()) ?? {}) as Record<string, unknown>;
        const raw = Array.isArray(body.ids) ? body.ids : [];
        const ids = [...new Set(raw.map((v) => String(v).trim()).filter(Boolean))];
        if (!ids.length) throw new ValidationError('ids is required');
        const allowed = ids.filter((id) => {
          const session = runtime.getSession(id);
          return Boolean(session && canAccessSession(session, auth));
        });
        for (const id of allowed) cancelInputSuggestion(id);
        json(response, 200, runtime.deleteSessions(allowed));
      }
    },

    // POST /api/sessions
    {
      method: 'POST',
      pattern: '/api/sessions',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const mode = body.mode === 'task' ? 'task' : 'chat';
        if (mode === 'task') {
          const result = runtime.createTaskSession({
            title: String(body.title ?? body.message ?? 'Task Session'),
            description: typeof body.description === 'string' ? body.description : undefined,
            message: typeof body.message === 'string' ? body.message : undefined,
            imageAssetIds: imageAssetIdsFromBody(body),
            attachmentIds: attachmentIdsFromBody(body),
            contextSources: body.contextSources,
            agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
            blockedBy: Array.isArray(body.blockedBy) ? body.blockedBy.map(String) : undefined,
            background: body.background !== false,
            metadata: sessionMetadataFromBody(runtime, body, auth)
          });
          if (body.autoRun !== false) await runtime.runHumanSession(result.session.id);
          json(response, 201, {
            session: runtime.getSession(result.session.id),
            task: runtime.getTask(result.task.id),
            latestAssistant: runtime.getLatestAssistantText(result.session.id)
          });
          return;
        }
        const openedBot = openBotFromBody(runtime, body, auth);
        if (openedBot) {
          const commandText = plainCommandText(body);
          if (commandText && (await replyBotChatCommand(runtime, openedBot.sessionId, commandText, response, auth))) {
            return;
          }
          const hasContent = hasUserContent(body);
          if (hasContent) {
            sendBodyContentToSession(runtime, openedBot.sessionId, body);
          }
          if (body.autoRun !== false && hasContent) await runtime.runHumanSession(openedBot.sessionId);
          json(response, 201, {
            session: runtime.getSession(openedBot.sessionId),
            latestAssistant: runtime.getLatestAssistantText(openedBot.sessionId)
          });
          return;
        }
        const session = runtime.createChatSession({
          title: typeof body.title === 'string' ? body.title : 'Chat Session',
          message: typeof body.message === 'string' ? body.message : undefined,
          imageAssetIds: imageAssetIdsFromBody(body),
          attachmentIds: attachmentIdsFromBody(body),
          contextSources: body.contextSources,
          agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
          background: body.background === true,
          metadata: sessionMetadataFromBody(runtime, body, auth)
        });
        const hasContent = hasUserContent(body);
        if (body.autoRun !== false && hasContent) await runtime.runHumanSession(session.id);
        json(response, 201, {
          session: runtime.getSession(session.id),
          latestAssistant: runtime.getLatestAssistantText(session.id)
        });
      }
    },

    // GET /api/sessions/team-overview — read-only forest for terminals / plugins
    {
      method: 'GET',
      pattern: '/api/sessions/team-overview',
      handler: ({ request, response, auth }) => {
        if (sendIfNotModified(request, response, etagFromState(runtime.getStateVersion()))) return;
        const sessions = listedSessions(runtime, auth);
        const { roots, links } = teamLinksAndRoots(sessions);
        const pendingMailbox = runtime.countPendingMailboxByRecipient();
        json(response, 200, {
          sessions,
          rootIds: roots.map((r) => r.id),
          links,
          pulse: buildTeamOverviewPulse(sessions, pendingMailbox)
        });
      }
    },

    // GET /api/sessions/:id/team — subtree under a session (teammates / subagents)
    {
      method: 'GET',
      pattern: '/api/sessions/:id/team',
      handler: ({ requireParam, response, auth, url }) => {
        const id = requireParam('id');
        const root = runtime.getSession(id);
        if (!root) throw new NotFoundError('Session');
        const all = listedSessions(runtime, auth);
        const direct = all.filter((s) => s.parentSessionId === id);
        const descendants = collectDescendants(all, id);
        if (url.searchParams.get('view') === 'flow') {
          json(response, 200, { root: flowSessionView(root), descendants: descendants.map(flowSessionView) });
          return;
        }
        json(response, 200, {
          root,
          directChildren: direct,
          descendants
        });
      }
    },

    // GET /api/sessions/:id/activity — in-flight routines and background work
    {
      method: 'GET',
      pattern: '/api/sessions/:id/activity',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        const session = runtime.getSession(id);
        if (!session) throw new NotFoundError('Session', id);
        response.setHeader('cache-control', 'no-store');
        json(response, 200, { items: listSessionBotActivity(runtime.store, session) });
      }
    },

    // GET /api/sessions/:id/model-view — read-only micro-compact preview (no writes)
    {
      method: 'GET',
      pattern: '/api/sessions/:id/model-view',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        const session = runtime.getSession(id);
        if (!session) throw new NotFoundError('Session');
        const stored = runtime.getSessionMessages(session.id);
        json(
          response,
          200,
          buildSessionModelView({
            messages: stored,
            store: runtime.store,
            env: process.env
          })
        );
      }
    },

    // GET /api/sessions/:id/context-stack — read-only prepared model context
    {
      method: 'GET',
      pattern: '/api/sessions/:id/context-stack',
      handler: async ({ requireParam, response }) => {
        const id = requireParam('id');
        json(response, 200, await runtime.previewContextStack(id));
      }
    },

    // GET /api/sessions/:id/context-snapshots — stored prepares; replay does not write
    {
      method: 'GET',
      pattern: '/api/sessions/:id/context-snapshots',
      handler: ({ requireParam, response, url }) => {
        const id = requireParam('id');
        json(response, 200, { sessionId: id, snapshots: url.searchParams.get('latestOnly') === '1' ? [] : runtime.listContextSnapshots(id), latestRequest: runtime.store.getDaemonControl(`session.latestRequest:${id}`) ?? null });
      }
    },

    // GET /api/sessions/:id/tool-results/:messageId — stored tool_result (not the model-view stub)
    {
      method: 'GET',
      pattern: '/api/sessions/:id/tool-results/:messageId',
      handler: ({ requireParam, url, response }) => {
        const sessionId = requireParam('id');
        const messageId = requireParam('messageId');
        const partRaw = url.searchParams.get('part');
        const seqRaw = url.searchParams.get('seq');
        const partIndex =
          partRaw !== null && partRaw !== ''
            ? Number.parseInt(partRaw, 10)
            : undefined;
        const seq = seqRaw !== null && seqRaw !== '' ? Number.parseInt(seqRaw, 10) : undefined;
        if (partRaw && (partIndex === undefined || !Number.isFinite(partIndex))) {
          throw new ValidationError('part must be an integer');
        }
        if (seqRaw && (seq === undefined || !Number.isFinite(seq))) {
          throw new ValidationError('seq must be an integer');
        }
        const row = retrieveSessionToolResult(runtime.store, sessionId, {
          messageId,
          partIndex,
          seq
        });
        json(response, 200, storedToolResultToJson(row));
      }
    },

    // DELETE /api/sessions/:id
    {
      method: 'DELETE',
      pattern: '/api/sessions/:id',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        if (!runtime.deleteSession(id)) throw new NotFoundError('Session');
        cancelInputSuggestion(id);
        json(response, 200, { ok: true, id });
      }
    },

    // GET /api/sessions/:id
    {
      method: 'GET',
      pattern: '/api/sessions/:id',
      handler: ({ requireParam, response, url }) => {
        const id = requireParam('id');
        const session = runtime.getSession(id);
        if (!session) throw new NotFoundError('Session');
        const task = session.taskId ? runtime.getTask(session.taskId) : undefined;
        const includeMessages = url.searchParams.get('includeMessages') !== 'false';
        const bounded = url.searchParams.has('messageLimit');
        let page;
        try {
          page = includeMessages && bounded ? runtime.store.listVisibleMessagesPage(id, {
            limit: Number(url.searchParams.get('messageLimit')),
            beforeSeq: url.searchParams.has('beforeSeq') ? Number(url.searchParams.get('beforeSeq')) : undefined
          }) : undefined;
        } catch (error) { json(response, 400, {error: error instanceof Error ? error.message : String(error)}); return; }
        const messages = !includeMessages ? [] : page?.messages ?? runtime.getSessionMessages(id);
        // Historical results are identified by server-owned links, never by matching user text.
        if (messages.length && runtime.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='bot_routine_summary_links'").get()) {
          const links = new Map(runtime.store.db.prepare('SELECT message_id,run_id FROM bot_routine_summary_links WHERE main_session_id=?').all(id).map(row => [String(row.message_id), String(row.run_id)]));
          for (const message of messages) {
            if (message.role === 'assistant' && !message.key && links.has(message.id)) message.key = `routine-result:${links.get(message.id)}`;
          }
        }
        const latestAssistant = page || !includeMessages
          ? [...messages].reverse().find(message => message.role === 'assistant')?.parts.filter(part => part.type === 'text').map(part => part.text).join('')
          : runtime.getLatestAssistantText(id);
        json(response, 200, {
          session: withoutRunLogs(session),
          task,
          messages,
          latestAssistant,
          ...(page ? {hasMore: page.hasMore, nextCursor: page.nextCursor} : {}),
          inbox: runtime.store.listUnclaimedInbox(session.id)
        });
      }
    },

    // PATCH /api/sessions/:id — merge metadata (e.g. enabledOptionalToolGroups, permissionMode, goal*)
    {
      method: 'PATCH',
      pattern: '/api/sessions/:id',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        applySessionFavorite(runtime, id, body);
        applySessionPatch(runtime, id, body);
        if (!permissionChangeRequested(body)) {
          json(response, 200, { session: requireSession(runtime, id) });
          return;
        }
        const result = runtime.setPermissionMode(id, permissionModeInput(body));
        json(response, 200, {
          session: runtime.getSession(id),
          permission: result
        });
      }
    },

    // GET /api/sessions/:id/permission — explain current mode
    {
      method: 'GET',
      pattern: '/api/sessions/:id/permission',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        const mode = runtime.getPermissionMode(id);
        json(response, 200, {
          sessionId: id,
          mode,
          description: describePermissionMode(mode)
        });
      }
    },

    // POST /api/sessions/:id/permission — set or elevate/demote
    {
      method: 'POST',
      pattern: '/api/sessions/:id/permission',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        assertBypassConfirmed(runtime, id, { mode: body.mode, shift: body.shift }, body.confirmBypass);
        const result = runtime.setPermissionMode(id, {
          mode: typeof body.mode === 'string' ? body.mode : undefined,
          shift: body.shift === 'elevate' || body.shift === 'demote' ? body.shift : undefined
        });
        json(response, 200, { permission: result, session: runtime.getSession(id) });
      }
    },

    // POST /api/sessions/:id/messages
    {
      method: 'POST',
      pattern: '/api/sessions/:id/messages',
      handler: async ({ readBody, requireParam, response, auth }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const message = String(body.message ?? '').trim();
        const imgIds = imageAssetIdsFromBody(body);
        const attIds = attachmentIdsFromBody(body);
        if (!message && imgIds.length === 0 && attIds.length === 0 && !hasContextSources(body)) {
          throw new ValidationError('Missing message, imageAssetIds, attachmentIds, or contextSources');
        }
        const commandText = plainCommandText(body);
        if (commandText && (await replyBotChatCommand(runtime, id, commandText, response, auth))) return;
        maybeMergeOptionalGroupsFromBody(runtime, id, body);
        runtime.sendUserMessage(id, message || (imgIds.length ? '(image)' : '(attachment)'), {
          replyTo: replyToFromBody(body),
          imageAssetIds: imgIds,
          attachmentIds: attIds,
          contextSources: body.contextSources,
    autoRun: body.autoRun !== false
        });
        if (body.autoRun !== false) await runtime.runHumanSession(id);
        json(response, 200, {
          session: runtime.getSession(id),
          latestAssistant: runtime.getLatestAssistantText(id),
          messages: runtime.getSessionMessages(id)
        });
      }
    },

    // POST /api/sessions/:id/run
    {
      method: 'POST',
      pattern: '/api/sessions/:id/run',
      handler: async ({ requireParam, response }) => {
        const id = requireParam('id');
        const session = await runtime.runHumanSession(id, {
          steerDrainPolicy: appliedLoopEngine(readLoopSettings(runtime.store)).steerDrainPolicy
        });
        json(response, 200, {
          session,
          latestAssistant: runtime.getLatestAssistantText(id),
          messages: runtime.getSessionMessages(id)
        });
      }
    },

    // POST /api/sessions/:id/stream
    {
      method: 'POST',
      pattern: '/api/sessions/:id/stream',
      handler: async ({ requireParam, readBody, response, auth }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        if (body.follow === true) {
          if (!runtime.getSession(id)) throw new NotFoundError('Session', id);
          await followSessionStream(runtime, response, id);
          return;
        }
        const msg = typeof body.message === 'string' ? body.message.trim() : '';
        const imgIds = imageAssetIdsFromBody(body);
        const attIds = attachmentIdsFromBody(body);
        const commandText = plainCommandText(body);
        if (commandText && (await replyBotChatCommand(runtime, id, commandText, response, auth))) return;
        maybeMergeOptionalGroupsFromBody(runtime, id, body);
        if (msg || imgIds.length > 0 || attIds.length > 0 || hasContextSources(body)) {
          runtime.sendUserMessage(id, msg || (imgIds.length ? '(image)' : '(attachment)'), {
            replyTo: replyToFromBody(body),
            imageAssetIds: imgIds,
            attachmentIds: attIds,
            contextSources: body.contextSources,
    autoRun: body.autoRun !== false
          });
        }
        await streamRun(runtime, response, id);
      }
    },

    // POST /api/sessions/:id/cancel
    {
      method: 'POST',
      pattern: '/api/sessions/:id/cancel',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        runtime.cancelSession(id);
        json(response, 200, { ok: true, sessionId: id });
      }
    },

    // POST /api/sessions/:id/fork — copy closed WAL prefix; open turn → 409
    {
      method: 'POST',
      pattern: '/api/sessions/:id/fork',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = ((await readBody()) ?? {}) as Record<string, unknown>;
        const boundarySeq =
          typeof body.boundarySeq === 'number' && Number.isFinite(body.boundarySeq)
            ? body.boundarySeq
            : undefined;
        const title = typeof body.title === 'string' ? body.title : undefined;
        const result = runtime.forkSession(id, { boundarySeq, title });
        json(response, 201, {
          session: result.session,
          seedSeq: result.seedSeq,
          copied: result.copied
        });
      }
    },

    // POST /api/sessions/:id/steer — next-shot inbox; does not mutate in-flight request
    {
      method: 'POST',
      pattern: '/api/sessions/:id/steer',
      allowMissingSession: true,
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const sources = normalizeContextSources(body.contextSources);
        const attachmentIds = attachmentIdsFromBody(body);
        const imageAssetIds = imageAssetIdsFromBody(body);
        const text = String(body.text ?? body.message ?? '').trim() || steerPlaceholder(sources.length + attachmentIds.length, imageAssetIds.length);
        if (!text) throw new ValidationError('Missing steer text');
        const contextParts = [
          ...applyContextSources([], sources) as import('@ppeng/api-types').TextPart[],
          ...runtime.steerAssetContext(id, { attachmentIds, imageAssetIds })
        ];
        const replyTo = replyToFromBody(body);
        if (typeof replyTo === 'string') throw new ValidationError('Quoted steering requires a message pointer');
        const clientRequestId = steerClientRequestId(body.clientRequestId);
        const admission = runtime.admitHumanSteer(id, text, { ...steerRequestOptions(body), contextParts, replyTo, clientRequestId });
        json(response, 200, steerHttpFromAdmission(admission, runtime.getSession(id)));
      }
    },

    // PATCH /api/sessions/:id/steer/:itemId — edit unclaimed text or promote to SubAgent
    {
      method: 'PATCH',
      pattern: '/api/sessions/:id/steer/:itemId',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const itemId = requireParam('itemId');
        const body = (await readBody()) as Record<string, unknown>;
        const steerMode = body.mode === 'subagent' || body.steerMode === 'subagent' ? 'subagent' : undefined;
        const text = typeof body.text === 'string' ? body.text : undefined;
        if (text !== undefined) {
          runtime.updateSteerItem(id, itemId, text);
        }
        if (steerMode === 'subagent') {
          const result = runtime.promoteSteerToSubagent(
            id,
            itemId,
            typeof body.subagentRole === 'string' ? body.subagentRole : undefined
          );
          json(response, 200, {
            ok: true,
            spawned: true,
            childSessionId: result.childSessionId,
            item: result.item,
            inbox: runtime.store.listUnclaimedInbox(id)
          });
          return;
        }
        const item = runtime.store.getUnclaimedInbox(id, itemId);
        if (!item) throw new NotFoundError('Steer', itemId);
        json(response, 200, { ok: true, item, inbox: runtime.store.listUnclaimedInbox(id) });
      }
    },

    // DELETE /api/sessions/:id/steer/:itemId — drop unclaimed follow-up
    {
      method: 'DELETE',
      pattern: '/api/sessions/:id/steer/:itemId',
      handler: async ({ requireParam, response }) => {
        const id = requireParam('id');
        const itemId = requireParam('itemId');
        const ok = runtime.dropSteerItem(id, itemId);
        if (!ok) throw new NotFoundError('Steer', itemId);
        json(response, 200, { ok: true, inbox: runtime.store.listUnclaimedInbox(id) });
      }
    },

    // GET /api/sessions/:id/a2ui/draft
    // Read persisted form drafts and authoritative surface snapshot for refresh hydration.
    {
      method: 'GET',
      pattern: '/api/sessions/:id/a2ui/draft',
      handler: ({ requireParam, url, response }) => {
        const id = requireParam('id');
        const session = runtime.getSession(id);
        if (!session) throw new NotFoundError('Session');
        response.setHeader('cache-control', 'no-store');
        json(response, 200, readA2uiDraftResponse(runtime, session, url.searchParams.get('surfaceId')));
      }
    },

    // PUT /api/sessions/:id/a2ui/draft
    // Persist unsubmitted form values so a refresh does not lose them.
    {
      method: 'PUT',
      pattern: '/api/sessions/:id/a2ui/draft',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        if (!runtime.getSession(id)) throw new NotFoundError('Session');
        const body = (await readBody()) as Record<string, unknown>;
        const input = a2uiDraftInput(body);
        if (!input.surfaceId || !Number.isInteger(input.dataRevision)) {
          throw new ValidationError('surfaceId and integer dataRevision are required');
        }
        withSessionA2uiTx(runtime, id, (latest) => ({
          nextMetadata: recordA2uiDraftOrThrow(runtime, id, latest.metadata ?? {}, input),
          result: undefined
        }));
        json(response, 200, { ok: true, surfaceId: input.surfaceId, dataRevision: input.dataRevision });
      }
    },

    // POST /api/sessions/:id/a2ui/action
    // The renderer hits this when the user interacts with an A2UI surface
    // (button click, form submit, etc.). We turn the action into a synthetic
    // user message so the agent can reason about it on its next turn.
    {
      method: 'POST',
      pattern: '/api/sessions/:id/a2ui/action',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        if (!runtime.getSession(id)) throw new NotFoundError('Session');
        const body = (await readBody()) as Record<string, unknown>;
        const committed = withSessionA2uiTx(runtime, id, (latest) => {
          const validated = validateA2uiActionOrThrow(runtime, latest, id, body);
          const payload = validated.payload;
          const committedSurface = extractSurfaceSnapshotEntry(validated.nextMetadata, payload.surfaceId);
          // Plain-text framing the agent already understands; no schema gymnastics.
          const message = `[a2ui:action ${payload.name}] ${JSON.stringify(payload)}`;
          return {
            nextMetadata: validated.nextMetadata,
            afterUpdate: () => {
              runtime.sendUserMessage(id, message, {
                replyTo: replyToFromBody(body),
                autoRun: body.autoRun !== false
              });
            },
            result: { payload, committedSurface }
          };
        });
        if (body.autoRun !== false) {
          await runtime.runHumanSession(id);
        }
        const postRunSession = runtime.getSession(id);
        const latestSurface = postRunSession
          ? (readA2uiDraftResponse(runtime, postRunSession, committed.payload.surfaceId).surface ?? undefined)
          : undefined;
        json(response, 200, {
          session: postRunSession,
          latestAssistant: runtime.getLatestAssistantText(id),
          ...(committed.committedSurface ? { committedSurface: committed.committedSurface } : {}),
          ...(latestSurface ? { latestSurface } : {})
        });
      }
    },

    // POST /api/sessions/:id/images/ingest-base64
    {
      method: 'POST',
      pattern: '/api/sessions/:id/images/ingest-base64',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        try {
          const asset = await runtime.ingestImageBase64(id, {
            dataBase64: String(body.dataBase64 ?? ''),
            mimeType: String(body.mimeType ?? 'image/png'),
            sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined
          });
          json(response, 201, { asset });
        } catch (error) {
          throw error instanceof AppError ? error : new ValidationError(errorMessage(error));
        }
      }
    },

    // POST /api/sessions/:id/images/fetch-url
    {
      method: 'POST',
      pattern: '/api/sessions/:id/images/fetch-url',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const imageUrl = String(body.url ?? '').trim();
        if (!imageUrl) throw new ValidationError('Missing url');
        try {
          const asset = await runtime.ingestImageFromUrl(id, imageUrl);
          json(response, 201, { asset });
        } catch (error) {
          throw error instanceof AppError ? error : new ValidationError(errorMessage(error));
        }
      }
    },

    // GET /api/sessions/:id/images/:assetId — inline bytes for chat thumbnails
    {
      method: 'GET',
      pattern: '/api/sessions/:id/images/:assetId',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        const assetId = requireParam('assetId');
        const file = resolveSessionImagePath(runtime.stateDir, runtime.store.getImageAsset(assetId), id);
        if (!file) throw new NotFoundError('Image', assetId);
        response.statusCode = 200;
        response.setHeader('content-type', file.mimeType);
        response.setHeader('content-disposition', 'inline');
        response.setHeader('cache-control', 'private, max-age=3600');
        response.end(readFileSync(file.absPath));
      }
    },

    // POST /api/chat — start or continue a chat (non-streaming)
    {
      method: 'POST',
      pattern: '/api/chat',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const message = String(body.message ?? '').trim();
        const imgIds = imageAssetIdsFromBody(body);
        const attIds = attachmentIdsFromBody(body);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
        if (!message && imgIds.length === 0 && attIds.length === 0 && !hasContextSources(body)) {
          throw new ValidationError('Missing message, imageAssetIds, attachmentIds, or contextSources');
        }
        let session;
        const openedBot = openBotFromBody(runtime, body, auth);
        const sendOpts = {
          autoRun: true,
          replyTo: replyToFromBody(body),
          imageAssetIds: imgIds,
          attachmentIds: attIds,
          contextSources: body.contextSources
        };
        const commandText = plainCommandText(body);
        if (openedBot) {
          if (commandText && (await replyBotChatCommand(runtime, openedBot.sessionId, commandText, response, auth))) return;
          maybeMergeOptionalGroupsFromBody(runtime, openedBot.sessionId, body);
          session = runtime.sendUserMessage(openedBot.sessionId, message || '(attachment)', sendOpts);
        } else if (sessionId) {
          guardSession(runtime, sessionId, auth);
          if (commandText && (await replyBotChatCommand(runtime, sessionId, commandText, response, auth))) return;
          maybeMergeOptionalGroupsFromBody(runtime, sessionId, body);
          session = runtime.sendUserMessage(sessionId, message || '(attachment)', sendOpts);
        } else {
          session = runtime.createChatSession({
            title: typeof body.title === 'string' ? body.title : 'Chat Session',
            message: message || undefined,
            imageAssetIds: imgIds.length ? imgIds : undefined,
            attachmentIds: attIds.length ? attIds : undefined,
            contextSources: body.contextSources,
            agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
            background: false,
            metadata: sessionMetadataFromBody(runtime, body, auth)
          });
        }
        await runtime.runHumanSession(session.id);
        json(response, 200, {
          session: runtime.getSession(session.id),
          latestAssistant: runtime.getLatestAssistantText(session.id),
          messages: runtime.getSessionMessages(session.id)
        });
      }
    },

    // POST /api/chat/stream
    {
      method: 'POST',
      pattern: '/api/chat/stream',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const message = String(body.message ?? '').trim();
        const imgIds = imageAssetIdsFromBody(body);
        const attIds = attachmentIdsFromBody(body);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
        if (!message && imgIds.length === 0 && attIds.length === 0 && !hasContextSources(body)) {
          throw new ValidationError('Missing message, imageAssetIds, attachmentIds, or contextSources');
        }
        let session;
        const openedBot = openBotFromBody(runtime, body, auth);
        const sendOpts = {
          autoRun: true,
          replyTo: replyToFromBody(body),
          imageAssetIds: imgIds,
          attachmentIds: attIds,
          contextSources: body.contextSources
        };
        const commandText = plainCommandText(body);
        if (openedBot) {
          if (commandText && (await replyBotChatCommand(runtime, openedBot.sessionId, commandText, response, auth))) return;
          maybeMergeOptionalGroupsFromBody(runtime, openedBot.sessionId, body);
          session = runtime.sendUserMessage(openedBot.sessionId, message || '(attachment)', sendOpts);
        } else if (sessionId) {
          guardSession(runtime, sessionId, auth);
          if (commandText && (await replyBotChatCommand(runtime, sessionId, commandText, response, auth))) return;
          maybeMergeOptionalGroupsFromBody(runtime, sessionId, body);
          session = runtime.sendUserMessage(sessionId, message || '(attachment)', sendOpts);
        } else {
          session = runtime.createChatSession({
            title: typeof body.title === 'string' ? body.title : 'Chat Session',
            message: message || undefined,
            imageAssetIds: imgIds.length ? imgIds : undefined,
            attachmentIds: attIds.length ? attIds : undefined,
            contextSources: body.contextSources,
            agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
            background: false,
            metadata: sessionMetadataFromBody(runtime, body, auth)
          });
        }
        await streamRun(runtime, response, session.id);
      }
    }
  ]);
}
