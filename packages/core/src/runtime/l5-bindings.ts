import { botConversationRequest, deliverConversationTurn } from '../bots/conversation-reply.js';
import { classifySupervisorWork, isSlowUserFacingTool, preToolAckForToolCall, supervisorModelView } from '../bots/conversational-preface.js';
import { recordWireShape } from '../session/request-wire-diagnostics.js';
import { cleanRequestContext, prepareRequestContext } from '../session/request-context-events.js';
import { restoreTaskContract, type TaskContract } from '../session/task-contract.js';
import { diagnosePrompt, type CacheDiagnostic } from '../session/cache-diagnostics.js';
import { usesDurableBotGoals, reviewDirectGoalBeforeEnd, type GoalRuntimeHost } from '../bots/goals/runtime-host.js';
import { completionModelView, reviewQueryOutput } from '../bots/strict-output.js';
import { reviewUnboundFinish } from '../bots/goals/finish-check.js';
import { observeModelRequests } from './request-metrics.js';
import {
  commitPrepareSnapshot,
  createPrepareSlot,
  linkPrepareSlot,
  type PrepareSlot
} from './snapshot-request-metrics.js';
import {
  adapterForWindowBudget,
  clearUndocumentedUpstreamOverflow,
  extractUpstreamContextLimit,
  noteUndocumentedUpstreamOverflow,
  recordObservedUpstreamContextLimit,
  resolveBotWindowBudget
} from '../session/history/window.js';
import { isContextOverflowError } from '../session/auto-compact.js';
import { BotFunctionalGroupService } from '../bots/functional-groups.js';
import { hasRevokedSharedContext, sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { noteHumanModelInput } from '../session/human-continuation.js';
import { resolveConversationTimezone, stampWrittenAt } from '../session/conversation-clock.js';
import { isCanonicalBotChat, shouldRecordContextBudgetSkip } from '../session/bot-compact-policy.js';
import { estimateMessageTokens } from '../model/token-estimate.js';
/**
 * L5 host adapters: session/scheduler/spawn/compact/kernel bindings for RawAgentRuntime.
 */

import type { ApprovalPolicy } from '../approval/approval-policy.js';
import {
  armUnattendedApprovalExpiry,
  expireDueUnattendedApprovals
} from '../approval/unattended-approval.js';
import type { FileApprovalPolicy } from '../approval/policy-loader.js';
import type { ExtensionRegistry } from '../extensions/extension-registry.js';
import type { Logger } from '../logger.js';
import type { PromptBuilder, PromptContext } from '../model/prompt-builder.js';
import type { AgentSandbox } from '../sandbox/agent-sandbox-types.js';
import type { AutonomousScheduler } from '../services/autonomous-scheduler.js';
import type { ImageIngestService } from '../services/image-ingest-service.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import type { MediaPart, SessionMessage } from '../types.js';
import { artifactIndexFromManifest } from '../artifact/durable-artifact-port.js';
import { envInt } from '../env.js';
import { checkToolBindingPin, markBindingNeedsReverify } from '../discovery/cbom.js';
import { resolveDiscoveryPinChecksEnabled } from '../discovery/settings.js';
import {
  mediaDescriptorForAdapter, readModelCatalog, resolveModelMediaDescriptor, resolveSessionModelAdapter,
  type ModelMediaDescriptor, type ModelRef
} from '../model/provider-catalog.js';
import type { ModelInputModality } from '@ppeng/api-types';
import type { ImageCompatibilityOptions } from '../model/image-compatibility.js';
import { ImageIntegrityRejectedError, normalizeImageForModel } from '../media/image-normalizer.js';
import { resolveDefaultSttFallbackEndpoint, sttCacheFingerprint } from '../media/audio-stt.js';
import { hasPersistedMediaSettings, readMediaSettings } from '../media/settings.js';
import { uploadOrReuseGeminiFile } from '../media/gemini-files.js';
import {
  canSendMediaNatively, maxInlineMediaBytes, mediaDescriptorForView, mediaPartStaysNative, nativeMediaRequirements,
  projectMediaForModel, projectRejectedAudio
} from '../turn/media-projection.js';
import { applyThinkingEffortToTurn } from '../model/thinking-effort-settings.js';
import { readBotThinkingEffort } from '../bots/bot-thinking-effort.js';
import { planModelFallback, rememberServedBy, runWithFallbackChain } from '../model/fallback-chain.js';
import { resolveModelRoute, withProviderFallback } from '../model/registry-router.js';
import { handoffOriginalPinDue, handoffRoleRequest, resolvePinnedRoleAdapter, selectOriginalModelPin } from '../model/role-pinning.js';
import { waitSteeringChildrenIdle } from '../session/steering-subagent.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { hostname } from 'node:os';
import { runCaseGovernance } from '../evolving/case-governance.js';
import { evolvingMasterEnabled, scheduleBackgroundCaseReview } from '../evolving/index.js';
import { FileRejectionLedger } from '../guard/rejection-ledger.js';
import { buildSkillProposeReminder } from '../skill-proposals/reminder.js';
import { skillRejectionLedgerPath } from '../skill-proposals/store.js';
import { readWorkingLogAppendix } from '../session/working-log.js';
import { buildBotGoalStackAppendix } from '../bots/goals/stack-tool.js';
import { buildBotDefaultSkillsAppendix } from '../skills/bot-preload.js';
import { explicitSkillAppendix } from '../skills/explicit-invocation.js';
import { readBotSkillSelection } from '../skills/bot-selection.js';
import { sessionBotId } from '../skills/bot-scope.js';
import { imageBufferToDataUrl, touchImageAccess } from '../image-assets.js';
import { embedReplyQuotes } from '../reply-quote.js';
import type {
  AgentSpec,
  ModelAdapter,
  ModelStreamChunk,
  ModelTurnResult,
  SessionRecord,
  ToolContract
} from '../types.js';
import { hydrateTurnDynTools, mergeDynToolsUsed, readDynToolsUsed } from '../dyn-tools/hydrate.js';
import { tryCreateDynToolStore } from '../dyn-tools/store.js';
import { foldGoalJudgeSnapshot } from '../turn/goal-snapshot.js';
import {
  filterToolsForSession,
  resolveTurnTools as selectTurnTools
} from '../turn/resolve-turn-tools.js';
import { runLifecycleHook as runEnvLifecycleHook } from '../hooks/lifecycle-hooks.js';
import { createGoalGateFromMetadata, resolveGoalCondition } from '../goal/goal-gate.js';
import { attachGoalText } from '../stores/trace-visible.js';
import {
  ensureGoalEntityFromMetadata,
  markGoalWaitingUser,
  persistGoalAfterEval
} from '../goal/entity.js';
import { runGoalVerify } from '../goal/run-verify.js';
import { readGoalSettings } from '../goal/settings.js';
import { tryGoalStore } from '../goal/goal-store.js';
import {
  createKernelHookRegistry,
  createStreamResetTracker,
  readDurableSettings,
  recoveryPolicyEnabled,
  reasoningSpinWatchdogEnabled,
  registerKernelHooks
} from '@ppeng/agent-loop';
import type { KernelHookListener, KernelHookRegistry } from '@ppeng/agent-loop';
import { runProfileFromSession } from '../runtime/run-profile.js';
import { lastUserQueryFromMessages, workingLogAppendixOptions } from '../session/context-compiler.js';
import { latestCheckpoint, rewindUncommittedTail } from '../session/checkpoint.js';
import { createEventLogStepTx } from '../session/event-log-saga.js';
import { resolveEffectiveWorkspace } from '../workspace/effective.js';
import { defaultWorkspaceRoots } from '../workspace/resolve.js';
import { AUTO_FORK_USED_KEY } from '../session/auto-fork.js';
import type { WorkspaceManager } from '../workspaces.js';
import type { CronJobStore } from '../cron/cron-store.js';
import type { CronFacadeHost } from '../cron/cron-facade.js';
import {
  filePolicyRequiresBashApproval,
  filePolicyRequiresPathApproval
} from '../approval/policy-loader.js';
import { lifecycleBlocks, runLifecycleHook } from '../hooks/lifecycle-hooks.js';
import { maybeExportOtelSpan } from '../otel.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import {
  getBoundSecretVault,
  parseSecretRefs,
  runWithSecretRefs
} from '../secrets/secret-vault.js';
import { resolveWorkspacePath } from '../workspace/resolve.js';
import type { AssembledLoopIo } from '@ppeng/agent-loop';
import type { FileApprovalPolicy as LoopFilePolicy } from '@ppeng/agent-loop';
import {
  checkToolApprovals as toolLoopCheckApprovals,
  checkToolApprovalsForLoop,
  executeToolCalls as toolLoopExecuteCalls,
  filterValidToolCalls as toolLoopFilterValid,
  processToolResults as toolLoopProcessResults,
  runTurnWithRetries as toolLoopRunTurn,
  toolsForTurn,
  type ToolLoopDeps
} from './tool-loop.js';
import {
  applyJevCompactView,
  applyJevContextSelect,
  applyJevPreTurn,
  applyJevRecoveryChoice,
  applyJevRoute,
  applyJevToolGate,
  applyJevToolSelect,
  selectGoalJudge
} from '../jev/apply.js';
import { chainHas, resolveJevChain } from '../jev/settings.js';
import { noteRoutineChild } from '../waits/default-park.js';
import { createToolServices as buildToolServices } from './tool-services.js';
import {
  applyOptionalFoldBudget as applyOptionalFoldBudgetView,
  nativeMediaProjectionDescriptor,
  prepareMessagesForModel as prepareMessagesForModelView,
  type PrepareViewHost
} from '../turn/prepare-view.js';
import type { TurnKernelHost } from '../turn/host.js';
import { autoCompactSession } from './compact-host.js';
import { BOT_COMPRESSION_TIMEOUT_MS } from '../session/compact-summary-deadline.js';
import { autoCompactForTurn, waitForBotSummary } from './bot-summary-background.js';
import { applyNormalSessionRequestBudget } from './normal-request-guard.js';
import { resolveSessionContextWindowTokens } from './context-window-resolve.js';
import { resolveMaxContextTokens } from '../session/session-budget.js';
import {
  preparedContextSnapshotBlocksFor,
  type ContextSnapshotBlock
} from '../session/context-snapshots.js';
import { autoClaimTask, ingestMailbox, unblockDependentTasks } from './scheduler-host.js';
import {
  bindTurnMessages,
  handleTurnCompletion,
  injectEvolvingCoachBeforeRecovery,
  memoryFieldsFromSessionOutcome,
  scheduleKernelTerminalMemory,
  type KernelTurnOutcome,
  type TurnCompletionFields
} from './session-complete.js';
import { resolveSkillLoad, resolveSkillSearch } from './skill-load.js';
import {
  ensureWorkspaceRoot,
  spawnSubagent,
  spawnSubagentOutcome,
  spawnTeammate,
  spawnTeammateOutcome,
  startBackgroundJob,
  type SpawnHost
} from './spawn-host.js';
import type { SessionFacadeHost } from './session-facade.js';
import type { CompactHost, CompactTurnShape } from './compact-host.js';
import type { SessionCompleteHost } from './session-complete.js';
import type { SchedulerTickHost } from './scheduler-host.js';

declare module '../turn/host.js' {
  interface TurnKernelHost {
    prepareViewCacheTag?: (session: SessionRecord, messages: readonly SessionMessage[]) => string;
  }
}

export interface L5Bindable {
  goalRuntimeHost?(): GoalRuntimeHost;
  store: SqliteStateStore;
  workspaceTx?: import('../durable/workspace-tx-manager.js').CompositeWorkspaceTxManager;
  repoRoot: string;
  stateDir: string;
  tools: ToolContract<any>[];
  /** Refresh granted plugin tools onto `tools` before a turn. Domain mounts stay put. */
  syncConnectorTools?(): void;
  filterSoftwareTools?(tools: ToolContract<any>[], session: SessionRecord): ToolContract<any>[];
  modelAdapter: ModelAdapter;
  promptBuilder: PromptBuilder;
  prepareViewCacheTag?: (session: SessionRecord, messages: readonly SessionMessage[]) => string;
  mcpManager: { ensureLoaded(sessionId: string): Promise<void> };
  extensionRegistry: ExtensionRegistry;
  hasRegisteredExtensions?(): boolean;
  maxTurnsPerRun: number;
  maxParallelToolCalls: number;
  envApprovalPolicy: ApprovalPolicy | undefined;
  turnShapeBySession: Map<string, CompactTurnShape>;
  cumulativeInputTokensBySession: Map<string, { cumulative: number; sticky: boolean }>;
  sessionAbortControllers: Map<string, AbortController>;
  workspaceManager: WorkspaceManager;
  sandbox: AgentSandbox | undefined;
  setSandbox(sandbox: AgentSandbox): void;
  backgroundJobAborts: Map<string, AbortController>;
  cronStore: CronJobStore | undefined;
  setCronStore(store: CronJobStore): void;
  selfHeal: { processRuns(): Promise<void> };
  swarmExecutor: { tick(): Promise<unknown> };
  teamDagExecutor?: { tick(): Promise<unknown> };
  orchestrationEngine: { tick(): Promise<unknown> };
  autonomousScheduler: AutonomousScheduler;
  imageIngest: Pick<ImageIngestService, 'runRetention'>;
  log: Logger;
  emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
  mergeSessionMetadata(sessionId: string, patch: Record<string, unknown>): SessionRecord;
  mergedFilePolicy(): Promise<FileApprovalPolicy | undefined>;
  runSession(sessionId: string): Promise<SessionRecord>;
  cancelSession(sessionId: string): void;
  isSessionRunning?(sessionId: string): boolean;
  hasUnconfirmedEffects?(sessionId: string, startedAt: string): boolean;
  hooks?: KernelHookRegistry;
}

export function mergeKernelHookRegistries(
  ...registries: Array<KernelHookRegistry | undefined>
): KernelHookRegistry {
  const merged = createKernelHookRegistry();
  for (const registry of registries) {
    if (!registry) continue;
    registerKernelHooks(merged, (event) => {
      void registry.onEvent(event);
    });
  }
  return merged;
}

export function fanoutKernelLatch<TEvent>(
  latch: { emit(event: TEvent): Promise<void> } | undefined,
  hooks: KernelHookRegistry,
  onEvent?: KernelHookListener
): { emit(event: TEvent): Promise<void> } {
  return {
    async emit(event) {
      if (latch) await latch.emit(event);
      await hooks.onEvent(event as Parameters<KernelHookListener>[0]);
      if (onEvent) await onEvent(event as Parameters<KernelHookListener>[0]);
    }
  };
}

function promptHostFor(
  store: { getDaemonControl?<T>(key: string): T | undefined } | undefined,
  session: { metadata?: Record<string, unknown> | null }
): string {
  const botId = typeof session.metadata?.botId === 'string' ? session.metadata.botId.trim() : '';
  if (botId && store?.getDaemonControl) {
    const row = store.getDaemonControl<{ profile?: { host?: string } }>(`bot_coaching:${botId}`);
    const profileHost = row?.profile?.host;
    if (typeof profileHost === 'string' && profileHost.trim()) return profileHost.trim();
  }
  const metaHost = session.metadata?.host;
  if (typeof metaHost === 'string' && metaHost.trim()) return metaHost.trim();
  try {
    const name = hostname();
    if (name.trim()) return name.trim();
  } catch {
    /* fall through */
  }
  return 'local';
}

function exposedToolNames(
  rt: Partial<Pick<L5Bindable, 'store' | 'tools'>>,
  session: SessionRecord,
  agent: AgentSpec
): string[] {
  const catalog = rt.tools ?? [];
  try {
    if (!rt.store) return catalog.map((tool) => tool.name);
    return filterToolsForSession({
      env: process.env,
      tools: catalog,
      agent,
      session,
      settingsStore: rt.store
    }).tools.map((tool) => tool.name);
  } catch {
    return catalog.map((tool) => tool.name);
  }
}

export function recentSkillRejections(
  stateDir: string,
  session: { metadata?: Record<string, unknown> | null }
): ReturnType<FileRejectionLedger['list']> {
  try {
    const botId = typeof session.metadata?.botId === 'string' ? session.metadata.botId.trim() : '';
    return new FileRejectionLedger(skillRejectionLedgerPath(stateDir), 12).list(`skill:${botId || 'global'}`, 12);
  } catch {
    return [];
  }
}

function systemPromptCtx<T extends {
  session: SessionRecord;
  agent?: AgentSpec;
  visibleTools?: readonly string[];
  host?: string;
}>(
  rt: Partial<Pick<L5Bindable, 'store' | 'tools'>>,
  ctx: T
): T {
  const session = rt.store && hasRevokedSharedContext(rt.store, ctx.session.id)
    ? { ...ctx.session, summary: undefined, todo: [] }
    : ctx.session;
  const exposed = ctx.agent ? exposedToolNames(rt, session, ctx.agent) : [];
  const visibleTools = Array.isArray(ctx.visibleTools) ? [...ctx.visibleTools] : exposed;
  const host = typeof ctx.host === 'string' && ctx.host.trim() ? ctx.host.trim() : promptHostFor(rt.store, session);
  return { ...ctx, session, visibleTools, host };
}

type AppendixBindable = Pick<L5Bindable, 'promptBuilder' | 'stateDir'> & Partial<Pick<L5Bindable, 'store' | 'emitTrace' | 'tools'>>;

/** Default-loaded skills, then the skill this turn's message explicitly invokes. */
async function botSkillAppendix(rt: AppendixBindable, store: SqliteStateStore, session: SessionRecord, query?: string): Promise<string[]> {
  const host = { store, promptBuilder: rt.promptBuilder, emitTrace: rt.emitTrace?.bind(rt) };
  const parts: string[] = [];
  let loadedIds: string[] = [];
  try {
    const preload = await buildBotDefaultSkillsAppendix(host, session);
    parts.push(preload.appendix);
    loadedIds = preload.loadedIds;
  } catch { /* a broken pin must not fail the turn */ }
  try {
    const invocation = await rt.promptBuilder.explicitSkillInvocation?.(session.id, query);
    parts.push(explicitSkillAppendix(host, session, invocation, loadedIds));
  } catch { /* an unreadable invocation must not fail the turn */ }
  return parts;
}

/** Per-turn Bot context that rides beside the user turn: task stack, default-loaded skills, then the explicitly invoked skill. Never fails the turn. */
async function botTurnAppendix(rt: AppendixBindable, session: SessionRecord, query?: string): Promise<string> {
  if (!rt.store || typeof session.metadata?.botId !== 'string') return '';
  const parts: string[] = [];
  try { parts.push(buildBotGoalStackAppendix(rt.store, session)); } catch { /* stack context is best effort */ }
  parts.push(...await botSkillAppendix(rt, rt.store, session, query));
  return parts.filter(Boolean).join('\n\n');
}

/** A nonempty appendix suppresses the kernels' working-log fallback, so carry the log forward explicitly. */
function withBotAppendix(rt: AppendixBindable, session: SessionRecord, base: string, extra: string, skipMemory = false): string {
  if (!extra) return base;
  const carried = base || (rt.store && !skipMemory ? readWorkingLogAppendix(rt.stateDir, session.id, process.env, workingLogAppendixOptions(rt.store, session)) : '');
  return [carried, extra].filter(Boolean).join('\n\n');
}

/** Prepare-cache scope for Bot turn context: saved skill selection, allowlist, and catalog generation. Empty outside Bot sessions. */
function botAppendixCacheTag(rt: AppendixBindable, session: SessionRecord): string {
  const botId = sessionBotId(session.metadata);
  if (!rt.store || !botId) return '';
  const allowed = Array.isArray(session.metadata?.allowedSkills) ? session.metadata.allowedSkills : null;
  return `${rt.promptBuilder.skillCatalogGeneration?.() ?? 0}:${JSON.stringify(readBotSkillSelection(rt.store, botId))}:${JSON.stringify(allowed)}`;
}

function collectMessageImageIds(
  store: Pick<L5Bindable['store'], 'getAttachment'>,
  parts: readonly SessionMessage['parts'][number][],
  imageIds: Set<string>
): void {
  for (const part of parts) {
    if (part.type === 'image') imageIds.add(part.assetId);
    if (part.type !== 'text') continue;
    for (const ref of part.attachmentRefs ?? []) {
      const attachment = store.getAttachment(ref.id);
      if (attachment?.imageAssetId) imageIds.add(attachment.imageAssetId);
    }
  }
}

/** Fingerprint external inputs that can change image and sharing projections of the model view. */
export function buildImageViewCacheTag(
  store: Pick<L5Bindable['store'], 'getAttachment' | 'getImageAsset' | 'getDaemonControl'> & {
    readHistoryById?(sessionId: string, messageId: string): SessionMessage | undefined;
  },
  session: SessionRecord,
  messages: readonly SessionMessage[]
): string {
  const metadata = session.metadata ?? {};
  const imageIds = new Set<string>();
  for (const message of messages) {
    collectMessageImageIds(store, message.parts, imageIds);
    const quotedId = message.replyTo?.messageId;
    if (quotedId && store.readHistoryById) {
      const original = store.readHistoryById(session.id, quotedId);
      if (original) collectMessageImageIds(store, original.parts, imageIds);
    }
  }
  const images = [...imageIds].sort().map((id) => {
    const tier = store.getImageAsset(id)?.retentionTier ?? 'missing';
    return `${id}:${tier}`;
  });
  const exposure = store.getDaemonControl(`bot.sharedExposure:${session.id}`);
  return JSON.stringify([
    metadata.imageWarmContactAssetId ?? '',
    images,
    exposure ?? null
  ]);
}

function mediaSettingsStamp(store: Pick<L5Bindable['store'], 'getDaemonControl'>): string {
  if (!hasPersistedMediaSettings(store)) return '';
  return readMediaSettings(store).updatedAt;
}

function hasAudioVideo(modalities: readonly ModelInputModality[]): boolean {
  return modalities.includes('audio') || modalities.includes('video');
}

function mediaProjectionCacheTag(
  store: Parameters<typeof buildImageViewCacheTag>[0],
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv,
  descriptor: ModelMediaDescriptor
) {
  const hasQuotes = messages.some(message => message.replyTo);
  if (!hasQuotes && !hasAudioVideo(nativeMediaRequirements(messages))) return undefined;
  const scoped = hasRevokedSharedContext(store, session.id)
    ? messages.filter(message => sharedMessageVisible(store, session.id, message))
    : messages;
  const quoted = scoped.some(message => message.replyTo) ? embedReplyQuotes(scoped, id => {
    const original = store.readHistoryById?.(session.id, id);
    return original && sharedMessageVisible(store, session.id, original) ? original : undefined;
  }) : scoped;
  if (!hasAudioVideo(nativeMediaRequirements(quoted))) return undefined;
  return [
    Boolean(nativeMediaProjectionDescriptor(store, session, quoted, env, descriptor)),
    sttCacheFingerprint(
      readMediaSettings(store),
      resolveDefaultSttFallbackEndpoint(store as unknown as Parameters<typeof resolveDefaultSttFallbackEndpoint>[0])
    )
  ];
}

/** L3 view cache: image retention plus the active media route and derivation revision. */
export function buildPreparedViewCacheTag(
  store: Parameters<typeof buildImageViewCacheTag>[0] & {
    mediaDerivationRevisionForSession?(sessionId: string): string;
  },
  session: SessionRecord,
  messages: readonly SessionMessage[],
  env: NodeJS.ProcessEnv = process.env
): string {
  const image = buildImageViewCacheTag(store, session, messages);
  let modelId = '';
  let providerKind = '';
  let mediaProfile = '';
  let inputModalities: string[] = [];
  let httpKind = '';
  let vlInputModalities: string[] = [];
  let vlWire: ModelMediaDescriptor['vlWire'];
  let projection: ReturnType<typeof mediaProjectionCacheTag>;
  if (typeof store.getDaemonControl === 'function') {
    const descriptor = resolveModelMediaDescriptor(store as unknown as Parameters<typeof resolveModelMediaDescriptor>[0], session, env);
    modelId = descriptor.modelId;
    providerKind = descriptor.providerKind;
    mediaProfile = descriptor.mediaProfile;
    httpKind = descriptor.httpKind ?? '';
    inputModalities = descriptor.inputModalities;
    vlInputModalities = descriptor.vlInputModalities;
    vlWire = descriptor.vlWire;
    projection = mediaProjectionCacheTag(store, session, messages, env, descriptor);
  }
  const revision = store.mediaDerivationRevisionForSession?.(session.id) ?? '';
  return JSON.stringify([image, modelId, providerKind, httpKind, mediaProfile, inputModalities, vlInputModalities, vlWire, mediaSettingsStamp(store), revision, projection]);
}

/** Normalize through the L2 cache. Tiny legacy fixtures stay on their original data URL; truncated poison images do not. */
export async function resolveStoredImageDataUrl(
  rt: Pick<L5Bindable, 'store' | 'stateDir'>,
  assetId: string,
  sessionId: string
): Promise<string | undefined> {
  const asset = rt.store.getImageAsset(assetId);
  if (!asset || asset.sessionId !== sessionId) return undefined;
  await touchImageAccess(rt.store, assetId);
  const raw = await imageBufferToDataUrl(rt.store, rt.stateDir, assetId);
  if (!raw.startsWith('data:')) return raw || undefined;
  try {
    const settings = readMediaSettings(rt.store);
    const comma = raw.indexOf(',');
    const normalized = await normalizeImageForModel({
      store: rt.store,
      stateDir: rt.stateDir,
      sessionId,
      buffer: Buffer.from(raw.slice(comma + 1), 'base64'),
      mimeType: asset.mimeType,
      sha256: asset.sha256,
      maxDim: settings.imageNormalizeMaxDim,
      maxBytes: settings.imageNormalizeMaxBytes
    });
    return normalized.dataUrl;
  } catch (error) {
    if (error instanceof ImageIntegrityRejectedError && error.integrity.code !== 'too_small') return undefined;
    return raw;
  }
}

function inlineMediaSizeError(maxBytes: number): Error {
  return new Error(`Media exceeds the inline size limit of ${maxBytes} bytes`);
}

async function readInlineMedia(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  // The inclusive end bounds the read even if the file grows after stat.
  for await (const chunk of createReadStream(filePath, { end: maxBytes, signal })) {
    size += chunk.length;
    if (size > maxBytes) throw inlineMediaSizeError(maxBytes);
    chunks.push(chunk);
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks, size);
}

/** Image, audio, or video bytes for the active provider. A foreign session id returns undefined. */
export async function resolveStoredMediaDataUrl(
  rt: Pick<L5Bindable, 'store' | 'stateDir'>,
  part: MediaPart,
  sessionId: string,
  signal?: AbortSignal,
  candidate?: ModelMediaDescriptor
): Promise<string | undefined> {
  if (part.type === 'image') return resolveStoredImageDataUrl(rt, part.assetId, sessionId);
  const attachment = rt.store.getAttachment(part.assetId);
  if (!attachment || attachment.sessionId !== sessionId || attachment.kind !== part.type || !attachment.localRelPath) {
    return undefined;
  }
  const root = resolve(rt.stateDir);
  const filePath = resolve(root, attachment.localRelPath);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    return undefined;
  }
  const descriptor = candidate ?? resolveModelMediaDescriptor(rt.store, rt.store.getSession(sessionId), process.env);
  const settings = readMediaSettings(rt.store);
  const gemini = descriptor.providerKind === 'gemini-native';
  const inlineMaxBytes = gemini ? settings.geminiInlineMaxBytes : maxInlineMediaBytes(settings);
  if (!gemini && attachment.sizeBytes > inlineMaxBytes) throw inlineMediaSizeError(inlineMaxBytes);
  signal?.throwIfAborted();
  const sizeBytes = Math.max(attachment.sizeBytes, (await stat(filePath)).size);
  if (sizeBytes > inlineMaxBytes) {
    if (!gemini) throw inlineMediaSizeError(inlineMaxBytes);
    if (!attachment.sha256 || !descriptor.apiKey.trim()) return undefined;
    const uploaded = await uploadOrReuseGeminiFile({
      store: rt.store,
      filePath,
      mimeType: part.mimeType || attachment.mimeType || `${part.type}/octet-stream`,
      sha256: attachment.sha256,
      apiKey: descriptor.apiKey,
      baseUrl: descriptor.baseUrl,
      signal,
      sessionId
    });
    return uploaded.derivation.fileUri;
  }
  const bytes = await readInlineMedia(filePath, inlineMaxBytes, signal);
  const mime = part.mimeType || attachment.mimeType || 'application/octet-stream';
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function mediaCompatibility(rt: Pick<L5Bindable, 'store' | 'stateDir'>): ImageCompatibilityOptions {
  return {
    onAudioRejected: async (input) => {
      if (!input.sessionId) return undefined;
      const session = rt.store.getSession(input.sessionId);
      if (!session) return undefined;
      const messages = await projectRejectedAudio(
        { store: rt.store, stateDir: rt.stateDir }, session, input.messages, process.env, { signal: input.signal }
      );
      const changed = messages.some((message, index) => message !== input.messages[index]);
      return changed ? { ...input, messages } : undefined;
    }
  };
}

export function bindMemoryAppendixPrompt(rt: AppendixBindable): TurnKernelHost['promptBuilder'] {
  const prompt = rt.promptBuilder;
  const sharedContext = rt.store ? new BotFunctionalGroupService(rt.store) : undefined;
  const recalled = async (ctx: PromptContext, opts?: { query?: string; stateDir?: string }): Promise<string> => {
    const memory = await prompt.buildMemoryAppendixAsync(ctx, {
      query: opts?.query,
      stateDir: opts?.stateDir ?? rt.stateDir
    });
    return memory + (sharedContext?.appendix(ctx.session, opts?.query) ?? '');
  };
  return {
    get lastCognitivePhaseBySession() {
      return prompt.lastCognitivePhaseBySession;
    },
    getRouting: (sessionId) => prompt.getRouting(sessionId),
    buildStablePrefix: (ctx) => prompt.buildStablePrefix(ctx),
    buildSystemPrompt: (ctx, messages) => prompt.buildSystemPrompt(systemPromptCtx(rt, ctx), messages),
    buildSystemPromptParts: (ctx, messages) => prompt.buildSystemPromptParts(systemPromptCtx(rt, ctx), messages),
    buildMemoryAppendix: async (ctx, opts) => {
      // Fast mode skips persistent recall only; Bot turn context below still rides along.
      const skipMemory = opts?.skipMemory === true;
      const appendix = skipMemory ? '' : await recalled(ctx, opts);
      // A nonempty boundary also prevents either kernel's working-log fallback
      // from reintroducing unproven summaries of a departed group's context.
      const base = appendix || (rt.store && hasRevokedSharedContext(rt.store,ctx.session.id)
        ? '[sharing-domain-changed] Previous group-derived context is unavailable. Use only currently authorized shared facts and unrevoked sources.'
        : '');
      return withBotAppendix(rt, ctx.session, base, await botTurnAppendix(rt, ctx.session, opts?.query), skipMemory);
    },
    appendixCacheTag: (session) => botAppendixCacheTag(rt, session)
  };
}

export function sessionFacadeFrom(rt: L5Bindable): SessionFacadeHost {
  return {
    store: rt.store,
    runImageRetention: (sessionId) => rt.imageIngest.runRetention(sessionId),
    wakeAllAutonomousSessions: (reason) => rt.autonomousScheduler.wakeAll(reason),
    wakeAgentSessions: (agentId, reason) => rt.autonomousScheduler.wakeAgent(agentId, reason)
  };
}

export function cronFacadeFrom(rt: L5Bindable): CronFacadeHost {
  return {
    ...sessionFacadeFrom(rt),
    stateDir: rt.stateDir,
    cronStore: rt.cronStore,
    setCronStore: (store) => rt.setCronStore(store)
  };
}

export function schedulerFrom(rt: L5Bindable): SchedulerTickHost {
  return {
    loadRoutineSkill: (name,sessionId) => {rt.promptBuilder.invalidateSkillsCache();return resolveSkillLoad({promptBuilder:rt.promptBuilder,emitTrace:(sid,event)=>rt.emitTrace(sid,event)},name,sessionId);},
    store: rt.store,
    stateDir: rt.stateDir,
    repoRoot: rt.repoRoot,
    tools: rt.tools,
    workspaceTx: rt.workspaceTx,
    log: rt.log,
    cronStore: rt.cronStore,
    setCronStore: (store) => rt.setCronStore(store),
    selfHeal: rt.selfHeal,
    swarmExecutor: rt.swarmExecutor,
    teamDagExecutor: rt.teamDagExecutor,
    orchestrationEngine: rt.orchestrationEngine,
    autonomousScheduler: rt.autonomousScheduler,
    runSession: (sid) => rt.runSession(sid),
    isSessionRunning: (sid) => rt.isSessionRunning?.(sid) ?? false,
    hasUnconfirmedEffects: (sid, since) => rt.hasUnconfirmedEffects?.(sid, since) ?? false,
    cancelSession: (sid) => rt.cancelSession(sid)
  };
}

export function spawnFrom(rt: L5Bindable): SpawnHost {
  return {
    ...sessionFacadeFrom(rt),
    repoRoot: rt.repoRoot,
    stateDir: rt.stateDir,
    workspaceManager: rt.workspaceManager,
    sandbox: rt.sandbox,
    setSandbox: (sandbox) => rt.setSandbox(sandbox),
    backgroundJobAborts: rt.backgroundJobAborts,
    runSession: (sid) => rt.runSession(sid),
    cancelSession: (sid) => rt.cancelSession(sid)
  };
}

const activeContextAdapters = new WeakMap<object, Map<string, ModelAdapter>>();
function activeAdapters(rt: L5Bindable): Map<string, ModelAdapter> {
  let map = activeContextAdapters.get(rt);
  if (!map) { map = new Map(); activeContextAdapters.set(rt, map); }
  return map;
}

function nativeMediaInUserMessages(messages: SessionMessage[]): SessionMessage[] {
  return messages.map(message => {
    if (message.role === 'user') return message;
    const parts = message.parts.map(part => part.type === 'audio' || part.type === 'video'
      ? { type: 'text' as const, text: `[archived ${part.type} ${part.assetId}]` }
      : part);
    return parts.every((part, index) => part === message.parts[index]) ? message : { ...message, parts };
  });
}

async function projectCandidateMessages(
  rt: L5Bindable, session: SessionRecord, messages: SessionMessage[], candidate: ModelMediaDescriptor, signal?: AbortSignal
): Promise<SessionMessage[]> {
  const inlineMaxBytes = maxInlineMediaBytes(readMediaSettings(rt.store));
  let view = messages;
  // A projection can change which hybrid leg will receive the request. Each pass
  // removes unsupported raw media; video projection may also add frame images.
  for (;;) {
    signal?.throwIfAborted();
    const descriptor = mediaDescriptorForView(candidate, view);
    const needsProjection = view.some(message => message.parts.some(part =>
      (part.type === 'audio' || part.type === 'video') &&
      !mediaPartStaysNative(rt.store, session.id, part, descriptor, inlineMaxBytes)
    ));
    if (needsProjection) {
      const projected = await projectMediaForModel(
        { store: rt.store, stateDir: rt.stateDir }, session, view, process.env, { descriptor, signal }
      );
      if (projected.every((message, index) => message === view[index])) {
        throw new Error('Media projection could not prepare input for the selected model');
      }
      view = projected;
      continue;
    }
    const modalities = nativeMediaRequirements(view);
    if (descriptor.inputModalities.includes('image') || !modalities.includes('image')) {
      // The native wire accepts audio/video in user observations, including quoted copies.
      return hasAudioVideo(modalities) ? nativeMediaInUserMessages(view) : view;
    }
    view = view.map(message => message.parts.some(part => part.type === 'image') ? {
      ...message,
      parts: message.parts.map(part => part.type === 'image'
        ? { type: 'text', text: `[image assetId=${part.assetId} unavailable on this model]` }
        : part)
    } : message);
  }
}

/** Repack against the actual candidate, including smaller fallback windows. */
async function invokeContextModel(
  rt: L5Bindable, adapter: ModelAdapter,
  request: Parameters<TurnKernelHost['runTurnWithRetries']>[0],
  onStream: Parameters<TurnKernelHost['runTurnWithRetries']>[1],
  retries?: { maxRetries: number }
): Promise<ModelTurnResult> {
  const session = request.sessionId ? rt.store.getSession(request.sessionId) : undefined;
  const descriptor = mediaDescriptorForAdapter(adapter);
  const input = session && descriptor ? {
    ...request,
    messages: nativeMediaRequirements(request.messages).length
      ? await projectCandidateMessages(rt, session, request.messages, descriptor, request.signal)
      : request.messages,
    resolveMediaDataUrl: (part: MediaPart, signal?: AbortSignal) => part.type === 'image' && request.resolveMediaDataUrl
      ? request.resolveMediaDataUrl(part, signal ?? request.signal)
      : resolveStoredMediaDataUrl(rt, part, session.id, signal ?? request.signal, descriptor)
  } : request;
  if (!session || !isCanonicalBotChat(session)) {
    if (input.sessionId) noteHumanModelInput(rt.store, input.sessionId, input.messages);
    return toolLoopRunTurn(observeModelRequests(rt.store, adapter, rt.cumulativeInputTokensBySession), input, onStream, retries);
  }
  activeAdapters(rt).set(session.id, adapter);
  try {
    const shape = {systemPromptChars: input.systemPrompt.length, toolSchemaTokens: Math.ceil(JSON.stringify(input.tools.map(tool=>({name:tool.name,description:tool.description,inputSchema:tool.inputSchema}))).length/4)};
    // Compaction must size history against the same prompt overhead as this send check.
    rt.turnShapeBySession.set(session.id, { ...shape, toolCount: input.tools.length });
    const budget = resolveBotWindowBudget(rt.store, adapterForWindowBudget(rt.store, session.id, adapter), shape);
    let messages = completionModelView(input.messages);
    let compacted = false;
    const estimated = estimateMessageTokens(messages);
    const foldBefore = rt.store.foldMessages(session.id);
    const foldBeforeIds = foldBefore.map(m => m.id).join();
    const foldBeforeIdSet = new Set(foldBefore.map(m => m.id));
    // Only WAL-backed rows (numeric seq) track staleness; synthetic turn-local messages
    // such as `handoff-context-*`, contact sheets, or `request-context-notice` are never stored in WAL.
    const inputWalMessages = input.messages.filter(m => typeof m.seq === 'number');
    const inputWalIdSet = new Set(inputWalMessages.map(m => m.id));
    const maxInputWalSeq = inputWalMessages.reduce((max, m) => Math.max(max, m.seq!), 0);
    const preExistingWalChange =
      inputWalMessages.some(m => !foldBeforeIdSet.has(m.id)) ||
      foldBefore.some(m => m.key === 'compact-summary' && !inputWalIdSet.has(m.id));
    const host = compactFrom(rt);
    const context = {session, agent:input.agent, repoRoot:rt.repoRoot, stateDir:rt.stateDir};
    const rebuildFromWal = async () => {
      const prepared = await host.prepareMessagesForModel(session, rt.store.foldMessages(session.id));
      // Preserve Jev contextSelect omissions (old WAL rows <= maxInputWalSeq already dropped by Jev)
      // plus turn-local user memory/image parts & Jev tool stubs, while including newly written WAL rows
      // (new compact-summary / pruned replacements) and turn-kernel handoff-context-*.
      const cleanedInput = cleanRequestContext(input.messages);
      const oldById = new Map(cleanedInput
        .filter(message => typeof message.seq === 'number')
        .map(message => [message.id, message]));
      const surviving = prepared
        .filter(message =>
          typeof message.seq !== 'number' ||
          message.key === 'compact-summary' ||
          inputWalMessages.length === 0 ||
          message.seq > maxInputWalSeq ||
          inputWalIdSet.has(message.id)
        )
        .map(message => oldById.get(message.id) ?? message);
      const syntheticTail = cleanedInput.filter(
        message =>
          typeof message.seq !== 'number' &&
          message.id.startsWith('handoff-context-') &&
          !surviving.some(p => p.id === message.id)
      );
      const rebuilt = completionModelView(
        prepareRequestContext(rt.store, session.id, [...surviving, ...syntheticTail], Date.now(), resolveConversationTimezone(session.metadata))
      );
      return descriptor ? projectCandidateMessages(rt, session, rebuilt, descriptor, input.signal) : rebuilt;
    };
    if (preExistingWalChange) {
      compacted = true;
      messages = await rebuildFromWal();
    }
    const postSyncEstimated = estimateMessageTokens(messages);
    // Overhead can put the send ceiling under the 50% tier. Compact first, then apply it.
    if (postSyncEstimated >= budget.structuredTokens || postSyncEstimated > budget.historyTokens) {
      const foldBeforeCompactIds = rt.store.foldMessages(session.id).map(m => m.id).join();
      // A hard overflow cannot be sent safely. Ordinary threshold maintenance never blocks.
      if (postSyncEstimated > budget.historyTokens) {
        const preparedBase = await host.prepareMessagesForModel(session, rt.store.foldMessages(session.id));
        const preparedBaseById = new Map(
          preparedBase.filter((m) => typeof m.seq === 'number').map((m) => [m.id, m])
        );
        const baseHasWarmImageSheet = preparedBase.some(
          (m) => typeof m.seq !== 'number' && m.parts.some((p) => p.type === 'image')
        );
        // Compute turn-local overhead per surviving message (memory appendices attached to the latest
        // user turn, request-context-notice, handoff-context-*) without letting Jev-dropped old WAL
        // rows cancel out that overhead.
        let turnLocalOverhead = 0;
        for (const m of messages) {
          if (typeof m.seq === 'number') {
            const base = preparedBaseById.get(m.id);
            if (base) {
              turnLocalOverhead += Math.max(0, estimateMessageTokens([m]) - estimateMessageTokens([base]));
            }
          } else if (!preparedBase.some((b) => b.id === m.id)) {
            const isWarmContactSheet = baseHasWarmImageSheet && m.parts.some((p) => p.type === 'image');
            if (!isWarmContactSheet) turnLocalOverhead += estimateMessageTokens([m]);
          }
        }
        const fitTarget = Math.max(1, budget.historyTokens - turnLocalOverhead);
        await autoCompactForTurn(host, context, { force: true, fitHistoryTokens: fitTarget });
        await waitForBotSummary(rt.store, session.id);
      }
      const refreshedIds = rt.store.foldMessages(session.id).map(m => m.id).join();
      const changedInTurn = refreshedIds !== foldBeforeCompactIds || (!preExistingWalChange && refreshedIds !== foldBeforeIds);
      const result = changedInTurn ? { replaced: true } : await autoCompactForTurn(host, context);
      if (result.replaced) {
        compacted = true;
        messages = await rebuildFromWal();
      }
    }
    if (estimateMessageTokens(messages) > budget.historyTokens) {
      throw new Error(`Context length exceeded: actual model window ${budget.contextTokens}, available history ${budget.historyTokens}. Closed tool waves cannot be truncated.`);
    }
    if (shouldRecordContextBudgetSkip(estimated, budget, compacted)) {
      rt.emitTrace(session.id,{kind:'compact_skipped',payload:{reason:'context_budget',...budget,adapter:adapter.name}});
    }
    noteHumanModelInput(rt.store, session.id, messages);
    try {
      const turnResult = await toolLoopRunTurn(
        observeModelRequests(rt.store, adapter, rt.cumulativeInputTokensBySession),
        { ...input, messages },
        onStream,
        retries
      );
      clearUndocumentedUpstreamOverflow(rt.store, session.id);
      return turnResult;
    } catch (error) {
      const reportedLimit = extractUpstreamContextLimit(error);
      if (reportedLimit !== undefined) {
        recordObservedUpstreamContextLimit(rt.store, session.id, adapter, reportedLimit);
        clearUndocumentedUpstreamOverflow(rt.store, session.id);
      } else if (isContextOverflowError(error)) {
        noteUndocumentedUpstreamOverflow(rt.store, session.id);
      }
      throw error;
    }
  } finally { activeAdapters(rt).delete(session.id); }
}

export function compactFrom(rt: L5Bindable): CompactHost {
  return {
    store: rt.store,
    stateDir: rt.stateDir,
    modelAdapter: rt.modelAdapter,
    resolveModelAdapter: (session) => resolveL5TurnModel(rt, session),
    resolveContextAdapter: (session) => activeAdapters(rt).get(session.id) ?? resolveL5TurnModel(rt, session),
    extensionRegistry: rt.extensionRegistry,
    turnShapeBySession: rt.turnShapeBySession,
    emitTrace: (sessionId, event) => rt.emitTrace(sessionId, event),
    prepareMessagesForModel: (session, messages) =>
      prepareMessagesForModelView(prepareViewFrom(rt), session, messages)
  };
}

export function sessionCompleteFrom(rt: L5Bindable): SessionCompleteHost {
  return {
    store: rt.store,
    stateDir: rt.stateDir,
    emitTrace: (sessionId, event) => rt.emitTrace(sessionId, event),
    mergeSessionMetadata: (sessionId, patch) => rt.mergeSessionMetadata(sessionId, patch),
    completeText: (session, input) => {
      const adapter = activeAdapters(rt).get(session.id) ?? resolveL5TurnModel(rt, session);
      if (adapter.name === 'heuristic') return undefined;
      return adapter.completeText?.(input);
    }
  };
}

export function prepareViewFrom(rt: L5Bindable): PrepareViewHost {
  return {
    store: rt.store,
    emitTrace: (sessionId, event) => {
      rt.emitTrace(sessionId, event as Parameters<TurnKernelHost['emitTrace']>[1]);
    },
    turnShapeBySession: rt.turnShapeBySession,
    modelAdapter: rt.modelAdapter,
    resolveModelAdapter: (session) => resolveL5TurnModel(rt, session),
    resolveContextAdapter: (session) => activeAdapters(rt).get(session.id) ?? resolveL5TurnModel(rt, session),
    promptBuilder: rt.promptBuilder,
    stateDir: rt.stateDir,
    mediaSignal: (sessionId) => rt.sessionAbortControllers.get(sessionId)?.signal
  };
}

function prepareCapabilityPinChecks(store: SqliteStateStore) {
  resolveDiscoveryPinChecksEnabled(store);
  const capabilities = store.capabilities();
  capabilities.warmToolBindingPins();
  return capabilities;
}

function hasRegisteredExtensions(rt: L5Bindable): boolean {
  return rt.hasRegisteredExtensions?.() ?? Boolean(rt.extensionRegistry?.list().length);
}

const skippedAfterToolExtension = Promise.resolve(undefined);

export function toolLoopDepsFrom(rt: L5Bindable): ToolLoopDeps {
  const capabilityPins = prepareCapabilityPinChecks(rt.store);
  return {
    tools: rt.tools,
    store: rt.store,
    governanceStore: rt.store,
    envApprovalPolicy: rt.envApprovalPolicy,
    maxParallelToolCalls: rt.maxParallelToolCalls,
    modelAdapter: rt.modelAdapter,
    stateDir: rt.stateDir,
    emitTrace: (sessionId, event) => {
      void rt.emitTrace(sessionId, {
        kind: event.kind as TraceEvent['kind'],
        payload: event.payload
      });
    },
    runAfterToolExtension: (ctx) => {
      if (!hasRegisteredExtensions(rt)) return skippedAfterToolExtension;
      return rt.extensionRegistry.run('after_tool', {
        sessionId: ctx.sessionId,
        tool: ctx.tool,
        input: ctx.input,
        ok: ctx.ok,
        content: ctx.content
      }).then((result) => result.systemMessage ? { systemMessage: result.systemMessage } : undefined);
    },
    settingsStore: rt.store,
    durableJournal: rt.store.durableJournal,
    durableSettingsStore: rt.store,
    workspaceTx: rt.workspaceTx,
    armUnattendedApproval: (approval) => {
      armUnattendedApprovalExpiry(approval, () => {
        expireDueUnattendedApprovals(rt.store);
      });
    },
    onArtifactCreated: (manifest) => {
      try {
        rt.store.createArtifactIndex(artifactIndexFromManifest(manifest));
      } catch {
        /* index is best-effort; files remain readable */
      }
    },
    abortTurn: (sessionId, signal) => {
      const controller = rt.sessionAbortControllers.get(sessionId);
      if (!controller || controller.signal.aborted) return;
      if (signal && controller.signal !== signal) return;
      controller.abort();
    },
    checkCapabilityPin: (toolName, inputSchema) => {
      if (!resolveDiscoveryPinChecksEnabled(rt.store)) {
        return { ok: true };
      }
      const result = checkToolBindingPin(capabilityPins, toolName, inputSchema);
      if (!result.ok && result.bindingId && capabilityPins.getToolBindingPin(toolName)?.status === 'active') {
        try {
          markBindingNeedsReverify(capabilityPins, result.bindingId);
        } catch {
          /* best-effort */
        }
      }
      return result;
    }
  };
}

/** Cell tools bypass executeToolCalls. Wrap them so a stop still aborts this turn. */
export function toolsStoppingThisTurn(rt: L5Bindable, tools: ToolContract<any>[]): ToolContract<any>[] {
  return toolsForTurn(toolLoopDepsFrom(rt), tools);
}

export function createRuntimeToolServices(rt: L5Bindable) {
  prepareCapabilityPinChecks(rt.store);
  return buildToolServices({
    store: rt.store,
    stateDir: rt.stateDir,
    resolveSkillLoad: (name, sessionId) => resolveSkillLoad({
      promptBuilder: rt.promptBuilder,
      emitTrace: (id, event) => rt.emitTrace(id, event)
    }, name, sessionId),
    resolveSkillSearch: (query, sessionId, limit) => resolveSkillSearch({
      promptBuilder: rt.promptBuilder,
      emitTrace: (id, event) => rt.emitTrace(id, event)
    }, query, sessionId, limit),
    unblockDependentTasks: (taskId) => unblockDependentTasks(rt.store, taskId),
    spawnSubagent: (context, prompt, role, opts) =>
      spawnSubagent(spawnFrom(rt), context, prompt, role, opts),
    spawnSubagentOutcome: (context, prompt, role, opts) =>
      spawnSubagentOutcome(spawnFrom(rt), context, prompt, role, opts),
    spawnTeammate: (context, input) => spawnTeammate(spawnFrom(rt), context, input),
    spawnTeammateOutcome: (context, input) => spawnTeammateOutcome(spawnFrom(rt), context, input),
    startBackgroundJob: (sessionId, command, options) =>
      startBackgroundJob(spawnFrom(rt), sessionId, command, options),
    compactContext: async (context, opts) => {
      const compacted = await autoCompactSession(compactFrom(rt), context, { ...opts, summaryTimeoutMs: BOT_COMPRESSION_TIMEOUT_MS });
      if (compacted.replaced) {
        return `Compacted seq ${compacted.replaced.startSeq}–${compacted.replaced.endSeq}.`;
      }
      return 'No compaction applied (under threshold or open tool wave).';
    }
  });
}

/**
 * Global fallback chain (Lab "模型备选"). Returns `undefined` when the chain is
 * empty / unusable so callers keep their legacy model routing unchanged.
 */
function runTurnViaFallbackChain(
  rt: L5Bindable,
  input: Parameters<TurnKernelHost['runTurnWithRetries']>[0],
  onStream: Parameters<TurnKernelHost['runTurnWithRetries']>[1],
  primary: ModelAdapter,
  primaryRef: ModelRef | null,
  requiredModalities: readonly ModelInputModality[]
): Promise<ModelTurnResult> | undefined {
  const sessionId = input.sessionId;
  const session = sessionId ? rt.store.getSession(sessionId) : undefined;
  const options = {
    store: rt.store,
    session,
    primary,
    primaryRef,
    env: process.env,
    compatibility: mediaCompatibility(rt)
  };
  const nativePlan = planModelFallback({ ...options, requiredModalities });
  const relaxedPlan = requiredModalities.length ? planModelFallback(options) : undefined;
  if (sessionId) rememberServedBy(sessionId, undefined);
  const candidates = preferNativeMediaCandidates(uniqueModelCandidates([
    ...(nativePlan?.candidates ?? []), ...(relaxedPlan?.candidates ?? [])
  ]), rt.store, session, input.messages, requiredModalities);
  if (!candidates.length) return undefined;
  const stream = fallbackStream(onStream);
  return runWithFallbackChain({
    candidates,
    signal: input.signal,
    onServed: (served) => {
      if (sessionId) rememberServedBy(sessionId, served);
    },
    emitTrace: (event) => {
      if (sessionId) rt.emitTrace(sessionId, event as Parameters<L5Bindable['emitTrace']>[1]);
    },
    // The primary uses the configured retry budget; backups get at most one retry.
    invoke: (adapter, index) =>
      invokeContextModel(rt, adapter, input, stream.forAttempt(index, adapter), index === 0 ? undefined : { maxRetries: 1 })
  });
}

type ModelTurnCall = TurnKernelHost['runTurnWithRetries'];

/** Blocks are captured at queue time. Only the SQLite write waits. */
interface QueuedPreparedSnapshot {
  sessionId: string;
  blocks: ContextSnapshotBlock[];
  slot: PrepareSlot;
}

interface PreparedSnapshotQueue extends Array<QueuedPreparedSnapshot> {
  /** Set while a drain macrotask is waiting, so a second one is not armed. */
  scheduled?: NodeJS.Immediate;
  /** Set while a failed write is waiting to be retried. unref'd. */
  retry?: NodeJS.Timeout;
}

const pendingPreparedSnapshots = new WeakMap<L5Bindable['store'], PreparedSnapshotQueue>();

/**
 * Write one queued snapshot. A closed store or a thrown append leaves the item
 * queued so the next flush or drain can retry it. Ordering is per session, so
 * a failure blocks only that session.
 */
function writeQueuedPreparedSnapshot(store: L5Bindable['store'], item: QueuedPreparedSnapshot): boolean {
  if (!store.db.isOpen) return false;
  try {
    const snapshot = store.appendContextSnapshot(item.sessionId, item.blocks);
    if (snapshot?.id) commitPrepareSnapshot(store, item.slot, snapshot.id);
    return true;
  } catch {
    return false;
  }
}

function cancelPreparedSnapshotSchedule(queue: PreparedSnapshotQueue | undefined): void {
  if (!queue) return;
  if (queue.scheduled) clearImmediate(queue.scheduled);
  if (queue.retry) clearTimeout(queue.retry);
  delete queue.scheduled;
  delete queue.retry;
}

/**
 * Write queued replay snapshots now, in prepare order within each session.
 * Readers call this first so a listed history always includes every prepare
 * that already happened. A session whose write fails keeps that item and every
 * later item of the same session queued; other sessions keep being written.
 */
export function flushPreparedContextSnapshots(store: L5Bindable['store'], sessionId?: string): void {
  const queue = pendingPreparedSnapshots.get(store);
  if (!queue?.length) return;
  cancelPreparedSnapshotSchedule(queue);
  const blocked = new Set<string>();
  const keep: QueuedPreparedSnapshot[] = [];
  for (const item of queue.splice(0)) {
    const selected = sessionId === undefined || item.sessionId === sessionId;
    if (!selected || blocked.has(item.sessionId) || !writeQueuedPreparedSnapshot(store, item)) {
      keep.push(item);
      if (selected) blocked.add(item.sessionId);
    }
  }
  queue.push(...keep);
  // Flush cancels the scheduled drain, so anything still queued (a write that
  // failed, or another session a per-session flush skipped) has to be re-armed
  // or it sits in memory until exit. A drain that writes nothing falls back to
  // the unref'd retry.
  if (queue.length && store.db.isOpen) schedulePreparedSnapshotDrain(store, queue);
}

/**
 * Storing a prepared-view snapshot copies the whole context (block text, JSON).
 * Doing that inline on every prepared model request made back-to-back bot turns
 * one long synchronous burst that starved HTTP handlers. Blocks are built when
 * the request is prepared; only the SQLite write waits for the next macrotask.
 * The request itself is unchanged.
 */
function drainOnePreparedSnapshot(store: L5Bindable['store']): void {
  const queue = pendingPreparedSnapshots.get(store);
  if (!queue?.length) return;
  // One successful write per macrotask. A failed session stays queued, in
  // order, and is skipped for the rest of this pass so other sessions proceed.
  const blocked = new Set<string>();
  let wrote = false;
  for (let index = 0; index < queue.length && !wrote;) {
    const next = queue[index];
    if (!next || blocked.has(next.sessionId)) {
      index += 1;
      continue;
    }
    if (writeQueuedPreparedSnapshot(store, next)) {
      queue.splice(index, 1);
      wrote = true;
      continue;
    }
    blocked.add(next.sessionId);
    index += 1;
  }
  if (!queue.length || !store.db.isOpen) return;
  // Healthy items keep the one-per-macrotask pace. Only a leftover failure waits.
  if (wrote) schedulePreparedSnapshotDrain(store, queue);
  else schedulePreparedSnapshotRetry(store, queue);
}

/** True while either the next macrotask or a failure retry is already waiting. */
function snapshotDrainPending(queue: PreparedSnapshotQueue): boolean {
  return queue.scheduled !== undefined || queue.retry !== undefined;
}

function schedulePreparedSnapshotDrain(store: L5Bindable['store'], queue: PreparedSnapshotQueue): void {
  if (snapshotDrainPending(queue)) return;
  queue.scheduled = setImmediate(() => {
    delete queue.scheduled;
    drainOnePreparedSnapshot(store);
  });
}

/** Retry after a failed write. unref so a stuck snapshot cannot hold the process open. */
function schedulePreparedSnapshotRetry(store: L5Bindable['store'], queue: PreparedSnapshotQueue): void {
  if (snapshotDrainPending(queue) || !store.db.isOpen) return;
  const timer = setTimeout(() => {
    delete queue.retry;
    if (!store.db.isOpen) return;
    drainOnePreparedSnapshot(store);
  }, 1000);
  timer.unref();
  queue.retry = timer;
}

export function queuePreparedContextSnapshot(
  store: L5Bindable['store'],
  sessionId: string,
  blocks: ContextSnapshotBlock[]
): PrepareSlot {
  let queue = pendingPreparedSnapshots.get(store);
  if (!queue) {
    queue = [];
    pendingPreparedSnapshots.set(store, queue);
  }
  const slot = createPrepareSlot(sessionId);
  queue.push({ sessionId, blocks, slot });
  if (!snapshotDrainPending(queue)) schedulePreparedSnapshotDrain(store, queue);
  return slot;
}

/**
 * Ordinary chats are capped here, after micro-compact has already shaped
 * `messages` and the kernel has attached the system prompt and tool schemas.
 * Canonical bot chats are left untouched.
 */
function fitProductModelRequest(
  rt: L5Bindable,
  input: Parameters<ModelTurnCall>[0]
): Promise<Parameters<ModelTurnCall>[0]> {
  const session = input.sessionId ? rt.store.getSession(input.sessionId) : undefined;
  const adapter = session
    ? resolveSessionModelAdapter(rt.store, session, process.env, rt.modelAdapter, mediaCompatibility(rt))
    : rt.modelAdapter;
  const contract = session?.metadata?.taskContract as TaskContract|undefined;
  if(contract){
    const restored=restoreTaskContract(input.messages,contract);
    input={...input,messages:restored.messages};
    try {rt.store.updateSession(session!.id,{metadata:{...session!.metadata,taskContractAudit:restored.audit}});}catch { /* The contract is still present in this request. */ }
  }
  const timezone = resolveConversationTimezone(session?.metadata);
  const now = Date.now();
  const sourceMessages = input.messages;
  const withContext = (messages: typeof sourceMessages) => session
    ? prepareRequestContext(rt.store, session.id, messages, now, timezone)
    : messages;
  input = { ...input, messages: withContext(sourceMessages),
    observeRequestBody: session ? body => {
      const firstDifference = recordWireShape(rt.store, session.id, body);
      if (firstDifference) rt.emitTrace(session.id, { kind: 'request_prefix', payload: { firstDifference } });
    } : undefined };
  let slot: PrepareSlot | undefined;
  if (session) {
    try {
      const blocks = preparedContextSnapshotBlocksFor(rt.store, {
        session,
        systemPrompt: input.systemPrompt,
        tools: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema
        })),
        messages: [...input.messages],
        adapter,
        env: process.env
      });
      slot = queuePreparedContextSnapshot(rt.store, session.id, blocks);
    } catch {
      /* Replay history must not change the turn or write a summary. */
    }
  }
  input = { ...input, messages: stampWrittenAt(input.messages, timezone) };
  return applyNormalSessionRequestBudget(input, {
    session,
    store: rt.store,
    stateDir: rt.stateDir,
    maxContextTokens: resolveSessionContextWindowTokens(
      adapter as ModelAdapter & { contextWindow?: number },
      process.env,
      resolveMaxContextTokens(process.env)
    ),
    emitTrace: (event) => {
      if (!input.sessionId) return;
      rt.emitTrace(input.sessionId, {
        kind: event.kind,
        payload: event.payload
      });
      if (event.kind !== 'request_over_budget' || event.payload?.reason !== 'unresolved' || !session) return;
      const folding = session;
      void autoCompactForTurn(compactFrom(rt), {
        session: folding,
        agent: input.agent,
        repoRoot: rt.repoRoot,
        stateDir: rt.stateDir
      }, { force: true }).catch((error: unknown) => {
        rt.emitTrace(input.sessionId!, {
          kind: 'compact_skipped',
          payload: {
            reason: 'summary_failed',
            message: error instanceof Error ? error.message : String(error)
          }
        });
      });
    },
    summarize: (messages) =>
      adapter.summarizeMessages({
        agent: input.agent,
        messages,
        reason: `compact session ${input.sessionId ?? session?.id ?? ''}`
      })
  }).then(fitted => {
    // A budget fold can discard the anchor or an event used to project current policy.
    const anchor = sourceMessages.findLast(message => message.role === 'user') ?? sourceMessages.at(-1);
    const retained = new Set(fitted.messages.map(message => message.id));
    const droppedNotice = input.messages.some(message => message.key === 'request-context-notice' && !retained.has(message.id));
    if ((anchor && !retained.has(anchor.id)) || droppedNotice) {
      fitted.messages = withContext(cleanRequestContext(fitted.messages));
    }
    if (fitted.sessionId) noteHumanModelInput(rt.store, fitted.sessionId, fitted.messages);
    if (slot && fitted.sessionId && fitted.messages) {
      linkPrepareSlot(rt.store, fitted.sessionId, fitted.messages, slot);
    }
    return applyThinkingEffortToTurn(fitted, rt.store, readBotThinkingEffort(session?.metadata));
  });
}

function conversationRequestForInput(rt: L5Bindable, input: Parameters<ModelTurnCall>[0]) {
  const session = input.sessionId && rt.store.getSession(input.sessionId);
  if (!session || !isCanonicalBotChat(session)) return undefined;
  const user = input.messages.findLast(message => message.role === 'user');
  if (!user) return undefined;
  const original = rt.store.readHistoryById(session.id,user.id);
  if (!original || original.role !== 'user' || !original.parts.every(part => part.type === 'text')) return undefined;
  const text = original.parts.map(part => part.text).join('\n');
  const request = botConversationRequest(text);
  return session.metadata?.botGoalExecutionId && request !== 'format-receipt' ? undefined : { request, text };
}

const preToolAckIds = new WeakMap<object, Set<string>>();
const PRE_TOOL_ACK_CAP = 256;

interface PreToolAckState {
  sawText: boolean;
  ack: string;
}

function preToolAckIdsFor(rt: object): Set<string> {
  let ids = preToolAckIds.get(rt);
  if (!ids) {
    ids = new Set();
    preToolAckIds.set(rt, ids);
  }
  return ids;
}

function alreadyPreToolAcked(rt: object, messageId: string): boolean {
  return preToolAckIds.get(rt)?.has(messageId) === true;
}

function rememberPreToolAck(rt: object, messageId: string): void {
  if (!messageId) return;
  const ids = preToolAckIdsFor(rt);
  if (ids.has(messageId)) return;
  if (ids.size >= PRE_TOOL_ACK_CAP) ids.delete(ids.values().next().value ?? '');
  ids.add(messageId);
}

function userTextFrom(message: { parts: readonly { type: string; text?: string }[] } | undefined): string {
  if (!message) return '';
  return message.parts.flatMap((part) => part.type === 'text' && part.text ? [part.text] : []).join('\n');
}

function hasAssistantAfterLastUser(messages: readonly { role: string }[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === 'assistant') return true;
    if (role === 'user') return false;
  }
  return false;
}

function shouldInjectPreToolAck(input: {
  canonical: boolean;
  request: string | undefined;
  userText: string;
  messageId: string;
  already: boolean;
  replied: boolean;
}): boolean {
  if (!input.canonical || input.request || input.already || input.replied || !input.messageId) return false;
  return classifySupervisorWork(input.userText, true) !== 'exact';
}

function ackContext(
  rt: L5Bindable,
  fitted: Parameters<ModelTurnCall>[0],
  conversation: ReturnType<typeof conversationRequestForInput>
) {
  const session = fitted.sessionId ? rt.store.getSession(fitted.sessionId) : undefined;
  const user = fitted.messages.findLast((message) => message.role === 'user');
  const messageId = user?.id ?? '';
  const userText = conversation?.text ?? userTextFrom(user);
  return {
    messageId,
    userText,
    eligible: shouldInjectPreToolAck({
      canonical: Boolean(session && isCanonicalBotChat(session)),
      request: conversation?.request,
      userText,
      messageId,
      already: messageId ? alreadyPreToolAcked(rt, messageId) : true,
      replied: hasAssistantAfterLastUser(fitted.messages)
    })
  };
}

function prefaceFitted<T extends { messages: readonly { key?: string }[] }>(fitted: T): T {
  const viewed = supervisorModelView(fitted.messages);
  if (viewed === fitted.messages) return fitted;
  return { ...fitted, messages: viewed as T['messages'] };
}

function resetAckOnStreamReset(state: PreToolAckState, chunk: ModelStreamChunk): void {
  if (chunk.type !== 'stream_reset') return;
  state.sawText = false;
  state.ack = '';
}

function noteAckText(state: PreToolAckState, chunk: ModelStreamChunk): void {
  if (chunk.type === 'text_delta' && chunk.text.trim()) state.sawText = true;
}

function slowStreamTool(chunk: ModelStreamChunk): string {
  if (chunk.type !== 'tool_call_start') return '';
  return isSlowUserFacingTool(chunk.name) ? chunk.name : '';
}

function ackForSlowChunk(state: PreToolAckState, chunk: ModelStreamChunk, userText: string): string {
  const name = slowStreamTool(chunk);
  if (state.ack || state.sawText || !name) return '';
  state.ack = preToolAckForToolCall(name, userText);
  return state.ack;
}

function wrapPreToolAckStream(
  onStream: Parameters<ModelTurnCall>[1],
  userText: string,
  state: PreToolAckState,
  eligible: boolean
): Parameters<ModelTurnCall>[1] {
  if (!onStream || !eligible) return onStream;
  const emit = onStream;
  return (chunk) => {
    resetAckOnStreamReset(state, chunk);
    noteAckText(state, chunk);
    const ack = ackForSlowChunk(state, chunk, userText);
    if (ack) emit({ type: 'text_delta', text: `${ack}\n\n` });
    emit(chunk);
  };
}

function visibleAssistantText(parts: readonly { type: string; text?: string }[]): boolean {
  return parts.some((part) => part.type === 'text' && Boolean(part.text?.trim()));
}

function firstSlowToolName(parts: readonly { type: string; name?: string }[]): string {
  const found = parts.find((part) => part.type === 'tool_call' && !!part.name && isSlowUserFacingTool(part.name));
  return found?.name ?? '';
}

function persistedPreToolAck(
  state: PreToolAckState,
  parts: ModelTurnResult['assistantParts'],
  userText: string,
  eligible: boolean
): string {
  if (state.ack) return state.ack;
  if (!eligible || visibleAssistantText(parts)) return '';
  const name = firstSlowToolName(parts);
  return name ? preToolAckForToolCall(name, userText) : '';
}

function attachPreToolAckPart(result: ModelTurnResult, ack: string): ModelTurnResult {
  if (!ack) return result;
  if (result.assistantParts.some((part) => part.type === 'text' && part.text?.includes(ack))) return result;
  return { ...result, assistantParts: [{ type: 'text', text: ack }, ...result.assistantParts] };
}

function finishPreToolAck(
  rt: L5Bindable,
  messageId: string,
  state: PreToolAckState,
  result: ModelTurnResult,
  userText: string,
  eligible: boolean
): ModelTurnResult {
  const text = persistedPreToolAck(state, result.assistantParts, userText, eligible);
  if (text || (eligible && (state.sawText || visibleAssistantText(result.assistantParts)))) {
    rememberPreToolAck(rt, messageId);
  }
  return attachPreToolAckPart(result, text);
}

function writeCacheDiagnostic(
  rt: L5Bindable,
  session: SessionRecord,
  fitted: Parameters<ModelTurnCall>[0],
  result: ModelTurnResult
): void {
  const previous = session.metadata?.cacheDiagnostics;
  const history: CacheDiagnostic[] = Array.isArray(previous) ? previous : [];
  const stable = JSON.stringify({
    model: session.metadata?.modelOverride ?? null,
    messages: fitted.messages.filter((message) => message.role === 'system').map((message) => message.parts)
  });
  const record = diagnosePrompt(history.at(-1), {
    system: fitted.systemPrompt,
    tools: fitted.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    stable
  }, result.usage?.cachedInputTokens, result.usage?.inputTokens);
  rt.store.updateSession(session.id, { metadata: { ...session.metadata, cacheDiagnostics: [...history.slice(-29), record] } });
}

function rememberCacheDiagnostics(
  rt: L5Bindable,
  fitted: Parameters<ModelTurnCall>[0],
  result: ModelTurnResult
): ModelTurnResult {
  try {
    const session = fitted.sessionId && rt.store.getSession(fitted.sessionId);
    if (session) writeCacheDiagnostic(rt, session, fitted, result);
  } catch { /* Diagnostics are best effort after a successful response. */ }
  return result;
}

async function deliverPreparedTurn(
  rt: L5Bindable,
  fitted: Parameters<ModelTurnCall>[0],
  onStream: Parameters<ModelTurnCall>[1]
): Promise<ModelTurnResult> {
  const conversation = conversationRequestForInput(rt, fitted);
  const ack = ackContext(rt, fitted, conversation);
  const state: PreToolAckState = { sawText: false, ack: '' };
  const result = await deliverConversationTurn(
    conversation?.request,
    prefaceFitted(fitted),
    wrapPreToolAckStream(onStream, ack.userText, state, ack.eligible),
    (request, stream) => routePreparedTurn(rt, request, stream),
    conversation?.text
  );
  return rememberCacheDiagnostics(
    rt,
    fitted,
    finishPreToolAck(rt, ack.messageId, state, result, ack.userText, ack.eligible)
  );
}


function existingSessionPin(session: SessionRecord): string {
  return typeof session.metadata?.pinnedSessionModel === 'string' ? session.metadata.pinnedSessionModel.trim() : '';
}

/** Stamp the original-session pin once when a handoff role is due and none exists. */
function ensureHandoffOriginalPin(rt: L5Bindable, session: SessionRecord): SessionRecord {
  if (existingSessionPin(session) || !handoffOriginalPinDue(session)) return session;
  const pin = selectOriginalModelPin({
    catalog: readModelCatalog(rt.store),
    metadata: session.metadata,
    env: process.env,
  });
  if (!pin) return session;
  rt.store.updateSession(session.id, { metadata: { ...session.metadata, pinnedSessionModel: pin } });
  return rt.store.getSession(session.id) ?? session;
}

/**
 * Role-pinned adapter, or null to use ordinary session routing.
 * When auto policy names a role but no catalog pin could be established, the
 * bound host adapter is the original session model. An explicit invalid role
 * ref still fail-closes if the pin is also missing or unresolvable.
 */
function resolvePinnedTurnAdapter(rt: L5Bindable, session: SessionRecord): ModelAdapter | null {
  const current = ensureHandoffOriginalPin(rt, session);
  const pinned = resolvePinnedRoleAdapter({
    session: current,
    catalog: readModelCatalog(rt.store),
    env: process.env,
    compatibility: mediaCompatibility(rt),
  });
  if (!pinned.handled) return null;
  if (pinned.adapter) return pinned.adapter;
  const request = handoffRoleRequest(current);
  if (request && !request.roleModel?.trim() && !existingSessionPin(current)) {
    return rt.modelAdapter;
  }
  throw new Error(pinned.reason || 'trajectory handoff role pin failed closed');
}

function uniqueModelCandidates<T extends { adapter: ModelAdapter }>(candidates: readonly T[]): T[] {
  const seen = new Set<string | ModelAdapter>();
  return candidates.filter(({ adapter }) => {
    const descriptor = mediaDescriptorForAdapter(adapter);
    const key = descriptor ? JSON.stringify([descriptor.providerId, descriptor.modelId]) : adapter;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function acceptsNativeMedia(
  store: L5Bindable['store'], sessionId: string, messages: readonly SessionMessage[], adapter: ModelAdapter
): boolean {
  const descriptor = mediaDescriptorForAdapter(adapter);
  return descriptor !== undefined && canSendMediaNatively(store, sessionId, messages, descriptor);
}

function preferNativeMediaCandidates<T extends { adapter: ModelAdapter }>(
  candidates: T[], store: L5Bindable['store'], session: SessionRecord | undefined,
  messages: readonly SessionMessage[], requiredModalities: readonly ModelInputModality[]
): T[] {
  if (!session || !hasAudioVideo(requiredModalities)) return candidates;
  const native: T[] = [];
  const projected: T[] = [];
  for (const candidate of candidates) {
    const group = acceptsNativeMedia(store, session.id, messages, candidate.adapter) ? native : projected;
    group.push(candidate);
  }
  return [...native, ...projected];
}

function routePreparedTurn(rt: L5Bindable, fitted: Parameters<ModelTurnCall>[0], stream: Parameters<ModelTurnCall>[1]) {
  let session = fitted.sessionId ? rt.store.getSession(fitted.sessionId) : undefined;
  if (session) {
    const pinnedAdapter = resolvePinnedTurnAdapter(rt, session);
    session = rt.store.getSession(session.id) ?? session;
    if (pinnedAdapter) return invokeContextModel(rt, pinnedAdapter, fitted, stream);
  }
  const options = {
    store: rt.store,
    session,
    env: process.env,
    fallbackAdapter: rt.modelAdapter,
    compatibility: mediaCompatibility(rt)
  };
  const requiredModalities = nativeMediaRequirements(fitted.messages);
  const nativeRoute = resolveModelRoute({ ...options, requiredModalities });
  const relaxedRoute = requiredModalities.length && !nativeRoute.rolePinFailed ? resolveModelRoute(options) : undefined;
  const route = nativeRoute.candidates.length ? nativeRoute : relaxedRoute ?? nativeRoute;
  if (route.rolePinFailed) {
    throw new Error(route.decisions[0]?.message ?? 'trajectory handoff role pin failed closed');
  }
  const nativePrimary = session && hasAudioVideo(requiredModalities)
    ? nativeRoute.candidates.find(adapter => acceptsNativeMedia(rt.store, session.id, fitted.messages, adapter))
    : undefined;
  const primary = nativePrimary ?? route.primary;
  const primaryRef = primary === route.primary ? route.primaryRef : mediaDescriptorForAdapter(primary);
  const chained = runTurnViaFallbackChain(rt, fitted, stream, primary, primaryRef ?? null, requiredModalities);
  if (chained) return chained;
  // Prefer candidates that accept the native view before trying candidates that need a projection.
  const candidates = preferNativeMediaCandidates(uniqueModelCandidates([
    ...nativeRoute.candidates, ...(relaxedRoute?.candidates ?? [])
  ].map(adapter => ({ adapter }))), rt.store, session, fitted.messages, requiredModalities);
  if (candidates.length <= 1) {
    const adapter = route.primary ?? (session
      ? resolveSessionModelAdapter(rt.store, session, process.env, rt.modelAdapter, mediaCompatibility(rt))
      : rt.modelAdapter);
    return invokeContextModel(rt, adapter, fitted, stream);
  }
  const reset = fallbackStream(stream);
  return withProviderFallback(candidates, (adapter, index) =>
    invokeContextModel(rt, adapter, fitted, reset.forAttempt(index, adapter), index === 0 ? undefined : { maxRetries: 1 })
  );
}

/**
 * A fallback candidate re-streams the whole turn. Before it starts, tell the client
 * to drop what the failed candidate already streamed (`stream_reset`), the same
 * contract retries use. Only the winning attempt reaches the transcript.
 */
function fallbackStream(onStream: Parameters<TurnKernelHost['runTurnWithRetries']>[1]) {
  let priorRequests = 0;
  let currentRequests = 0;
  let lastFailure: Extract<ModelStreamChunk, { type: 'model_retry' }> | undefined;
  const tracker = onStream ? createStreamResetTracker(onStream) : undefined;
  return {
    forAttempt(index: number, adapter: ModelAdapter) {
      if (index > 0) {
        priorRequests += currentRequests;
        currentRequests = 0;
        tracker?.resetIfDirty('fallback');
        if (lastFailure) onStream?.({ ...lastFailure, phase: 'switching', model: adapter.modelName ?? adapter.name,
          retry: 0, maxRetries: 1, requests: priorRequests });
      }
      return onStream ? (chunk: ModelStreamChunk) => {
        if (chunk.type === 'model_retry') {
          currentRequests = chunk.requests;
          if (chunk.phase === 'failed') lastFailure = chunk;
          tracker!.onChunk({ ...chunk, requests: priorRequests + currentRequests });
        } else tracker!.onChunk(chunk);
      } : undefined;
    }
  };
}

function jevToolGateForCalls(
  store: Parameters<typeof applyJevToolGate>[0],
  sessionId: string,
  calls: Parameters<typeof applyJevToolGate>[2],
  closure: { reported: boolean; ids: string[] } | undefined,
  settledApprovalIds?: readonly string[]
) {
  return applyJevToolGate(store, sessionId, calls, {
    settledApprovalIds,
    alreadyClosedIds: closure?.ids,
    markClosed(ids) {
      if (!closure) return;
      closure.reported = true;
      for (const id of ids) {
        if (!closure.ids.includes(id)) closure.ids.push(id);
      }
    }
  });
}

function resolveL5TurnModel(rt: L5Bindable, session: SessionRecord | undefined): ModelAdapter {
  if (session) {
    const pinnedAdapter = resolvePinnedTurnAdapter(rt, session);
    if (pinnedAdapter) return pinnedAdapter;
  }
  return resolveSessionModelAdapter(rt.store, session, process.env, rt.modelAdapter, mediaCompatibility(rt));
}

function readParentDurableRunId(store: SqliteStateStore, sessionId: string): string | undefined {
  const raw = store.getSession(sessionId)?.metadata?.parentDurableRunId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function buildDurableKernelConfig(rt: L5Bindable): TurnKernelHost['durable'] {
  const settings = readDurableSettings(rt.store);
  if (settings.mode === 'off') return undefined;
  return {
    journal: rt.store.durableJournal,
    restartLimit: settings.restartLimit,
    waveRollbackPolicy: settings.waveRollbackPolicy,
    resolveParentRunId: (sid) => readParentDurableRunId(rt.store, sid),
  };
}

export function bindTurnKernelHost(rt: L5Bindable): TurnKernelHost {
  return {
    store: rt.store,
    repoRoot: rt.repoRoot,
    stateDir: rt.stateDir,
    tools: rt.tools,
    ...(rt.syncConnectorTools ? { syncConnectorTools: () => rt.syncConnectorTools!() } : {}),
    modelAdapter: rt.modelAdapter,
    resolveModelAdapter: (session) => resolveL5TurnModel(rt, session),
    promptBuilder: bindMemoryAppendixPrompt(rt),
    prepareViewCacheTag: (session, messages) => buildPreparedViewCacheTag(rt.store, session, messages),
    mcpManager: rt.mcpManager,
    extensionRegistry: rt.extensionRegistry,
    maxTurnsPerRun: rt.maxTurnsPerRun,
    turnShapeBySession: rt.turnShapeBySession,
    cumulativeInputTokensBySession: rt.cumulativeInputTokensBySession,
    sessionAbortControllers: rt.sessionAbortControllers,
    emitTrace: (sessionId, event) => rt.emitTrace(sessionId, event),
    mergeSessionMetadata: (sessionId, patch) => rt.mergeSessionMetadata(sessionId, patch),
    ensureWorkspaceRoot: (session, task) => ensureWorkspaceRoot(spawnFrom(rt), session, task),
    ingestMailbox: (session) => ingestMailbox(rt.store, session),
    autoClaimTask: (session) => autoClaimTask(rt.store, session),
    applyFoldBudget: (session, folded) =>
      applyOptionalFoldBudgetView(prepareViewFrom(rt), session, folded),
    loopConfig: {
      unchangedLookupTools: ['bot_get'],
      stopAtToolNames: ['wait_for', 'bg_run'],
      maxTurns: rt.maxTurnsPerRun,
      compactEveryTurn: true,
      foldBudgetClamp: true,
      recoveryEnabled: recoveryPolicyEnabled(process.env),
      spinWatchdog: reasoningSpinWatchdogEnabled(process.env),
      forceAnswerOnLastTurn: true,
      overflowSkipAppendix: true,
      budgetTokens: envInt(process.env, 'RAW_AGENT_TOKEN_BUDGET', 0) || undefined
    },
    env: process.env,
    hooks: rt.hooks,
    resolveRunProfile: (session) => runProfileFromSession(session),
    resolveTask: (session) => (session.taskId ? rt.store.getTask(session.taskId) : undefined),
    recordToolUse: ({ name, sessionId, turn, ok }) => {
      if (!ok) return;
      const dynStore = tryCreateDynToolStore(rt.store);
      const rec = dynStore?.recordUse(name, sessionId, turn);
      if (!rec) return;
      const current = rt.store.getSession(sessionId);
      const prev = readDynToolsUsed(current ?? { metadata: {} });
      rt.mergeSessionMetadata(sessionId, { dynToolsUsed: mergeDynToolsUsed(prev, [name]) });
    },
    noteGoalWaitingUser: (sessionId, toolCalls) => {
      if (!toolCalls.some((c) => c.name === 'ask_user')) return;
      markGoalWaitingUser(tryGoalStore(rt.store), sessionId);
    },
    mergedFilePolicy: () => rt.mergedFilePolicy(),
    autoCompact: (context, opts) => autoCompactForTurn(compactFrom(rt), context, opts),
    prepareMessagesForModel: async (session, messages) => {
      const prepared = await prepareMessagesForModelView(prepareViewFrom(rt), session, messages);
      const taskText = lastUserQueryFromMessages(messages);
      const selected = await applyJevContextSelect(rt.store, prepared, taskText);
      return applyJevCompactView(rt.store, selected ?? prepared);
    },
    applyOptionalFoldBudget: (session, folded) =>
      applyOptionalFoldBudgetView(prepareViewFrom(rt), session, folded),
    resolveImageDataUrl: (assetId, sessionId) => resolveStoredImageDataUrl(rt, assetId, sessionId),
    resolveMediaDataUrl: (part, sessionId, signal) => resolveStoredMediaDataUrl(rt, part, sessionId, signal),
    runTurnWithRetries: (input, onStream) =>
      fitProductModelRequest(rt, input).then(fitted => deliverPreparedTurn(rt, fitted, onStream)),
    waitSteeringChildrenIdle: (sessionId) => waitSteeringChildrenIdle(sessionId),

    ensureMcpLoaded: (sessionId) => rt.mcpManager.ensureLoaded(sessionId),
    resolveFilePolicy: () => rt.mergedFilePolicy(),
    resolveWorkspaceRoots: async (session) => {
      const task = session.taskId ? rt.store.getTask(session.taskId) : undefined;
      const isolated = await ensureWorkspaceRoot(spawnFrom(rt), session, task);
      if (typeof rt.store.projects === 'function' && typeof rt.store.cloudFolders === 'function') {
        const effective = await resolveEffectiveWorkspace({
          store: rt.store,
          session,
          repoRoot: rt.repoRoot,
          stateDir: rt.stateDir,
          isolatedWorkspaceRoot: isolated
        });
        return effective.workspaceRoots;
      }
      return defaultWorkspaceRoots(isolated, rt.repoRoot);
    },
    resolveTurnTools: async ({ session, agent, messages, systemPromptChars }) => {
      rt.syncConnectorTools?.();
      const query = lastUserQueryFromMessages(messages);
      const routineEnabled = (rt.store.getDaemonControl<{dialogToolsEnabled?:boolean}>('routine.settings')?.dialogToolsEnabled ?? true);
      const botSession = isCanonicalBotChat(session);
      const selectedSession = botSession && routineEnabled ? {...session,metadata:{...session.metadata,enabledOptionalToolGroups:[...new Set([...(Array.isArray(session.metadata?.enabledOptionalToolGroups) ? session.metadata.enabledOptionalToolGroups.map(String) : []),'cron'])]}} : session;
      let catalogTools = rt.filterSoftwareTools?.(rt.tools, session) ?? rt.tools;
      if (botSession && !routineEnabled) catalogTools = catalogTools.filter(tool=>!['cron_create','cron_list','cron_remove','cron_delete','cron_run_now','cron_runs'].includes(tool.name));
      const dynHydrated = hydrateTurnDynTools({
        store: rt.store,
        session,
        query,
        materializeDeps: {
          getAuthorizedTools: (ctx) =>
            toolsForTurn(toolLoopDepsFrom(rt), filterToolsForSession({
              env: process.env,
              tools: catalogTools,
              agent: ctx.agent,
              session: ctx.session,
              settingsStore: rt.store
            }).tools),
          previewAuthorizedTools: filterToolsForSession({
            env: process.env,
            tools: catalogTools,
            agent,
            session,
            settingsStore: rt.store
          }).tools,
          emitTrace: (sessionId, event) => {
            void rt.emitTrace(sessionId, event as Parameters<TurnKernelHost['emitTrace']>[1]);
          }
        }
      });
      const selected = selectTurnTools({
        env: process.env,
        tools: catalogTools,
        agent,
        session: selectedSession,
        sessionId: session.id,
        systemPromptChars,
        settingsStore: rt.store,
        dynTools: dynHydrated.tools
      });
      let turnTools = selected.turnTools;
      const names = await applyJevToolSelect(
        rt.store,
        query,
        turnTools.map((t) => ({ name: t.name, description: t.description })),
    { preserveExposure: true }
      );
      if (names) {
        const keep = new Set(names);
        turnTools = turnTools.filter((t) => keep.has(t.name));
      }
      return {
        tools: turnTools,
        allowExternalAiTools: selected.allowExternalAiTools,
        promptCacheKey: selected.promptCacheKey,
        metadataPatch: selected.metadataPatch,
        trace:
          dynHydrated.names.length > 0 || dynHydrated.skipped.length > 0
            ? {
                kind: 'dyn_tool_hydrate',
                payload: {
                  names: dynHydrated.names,
                  suggestRetired: dynHydrated.suggestRetired,
                  ...(dynHydrated.skipped.length > 0 ? { skipped: dynHydrated.skipped } : {})
                }
              }
            : undefined
      };
    },
    beforeModelTurn: async ({ session, hasPendingToolCalls }) => {
      if (hasPendingToolCalls) return 'proceed';
      const gate = usesDurableBotGoals(rt.store, session) ? undefined : createGoalGateFromMetadata(session.metadata, process.env);
      const hasGoal = Boolean(gate?.isActive());
      const taskText =
        typeof session.metadata?.goalCondition === 'string'
          ? String(session.metadata.goalCondition)
          : lastUserQueryFromMessages(rt.store.foldMessages(session.id));
      const decision = await applyJevPreTurn(rt.store, taskText, hasGoal);
      if (decision === 'skip_done' && hasGoal) return 'skip_goal_done';
      return 'proceed';
    },
    chooseRecovery: async ({ situation, options, defaultId }) => {
      const picked = await applyJevRecoveryChoice(rt.store, situation, options);
      return picked ?? defaultId;
    },
    evaluateGoalGate: async ({ session, signal, workspaceRoot, finalTurn }) => {
      const snapshot = foldGoalJudgeSnapshot(rt.store, session.id);
      // Soft-stop boundary: one Jev route fan-out before goal / deep-model judge.
      const route = await applyJevRoute(rt.store, { state: snapshot, signal });
      if (route.kind === 'continue') {
        return {
          met: false,
          action: 'continue',
          reason: route.reason,
          systemMessage: `[jev-route] ${route.reason}. Continue working.`
        };
      }

      if (usesDurableBotGoals(rt.store, session) && rt.goalRuntimeHost) {
        const review = await reviewDirectGoalBeforeEnd(rt.goalRuntimeHost(), session.id, signal, finalTurn === true);
        if (review) return review;
      }
      if (isCanonicalBotChat(session)) {
        const formatReview = finalTurn ? undefined : reviewQueryOutput(rt.store, session.id, signal);
        if (formatReview) return formatReview;
        // No goal owns this turn, so nothing else checks whether it stopped early.
        const finishReview = rt.goalRuntimeHost
          ? await reviewUnboundFinish(rt.goalRuntimeHost(), session, signal, finalTurn === true)
          : undefined;
        if (finishReview) return finishReview;
      }
      const gate = usesDurableBotGoals(rt.store, session) ? undefined : createGoalGateFromMetadata(session.metadata, process.env);
      if (!gate?.isActive()) return { met: true };

      // route.done only fires when goalGate point is off (see applyJevRoute).
      // Skip another deep-model completeText round for completion.
      if (route.kind === 'done') {
        recordJevAchievement(rt, session, route.reason, gate.getTurnsUsed());
        return {
          met: true,
          action: 'achieved',
          reason: route.reason,
          systemMessage: `[jev-route] Achieved: ${route.reason}`
        };
      }

      const goalStore = tryGoalStore(rt.store);
      if (goalStore) {
        try {
          ensureGoalEntityFromMetadata(goalStore, session.id, session.metadata, {
            getDaemonControl: <T>(key: string) => rt.store.getDaemonControl?.(key) as T | undefined
          });
        } catch {
          /* fail-soft */
        }
      }
      const adapter = resolveSessionModelAdapter(rt.store, session, process.env, rt.modelAdapter);
      const fallbackJudge =
        typeof adapter.completeText === 'function'
          ? (input: { system: string; user: string; signal?: AbortSignal }) =>
              adapter.completeText!({ ...input, jsonMode: true })
          : async () => JSON.stringify({ met: true, reason: 'no completeText; fail-open' });
      const judge = selectGoalJudge(rt.store, fallbackJudge);
      const rec = goalStore?.findLatestBySession(session.id);
      const verifySpec = rec?.spec.verify;
      const { evalResult, decision } = await gate.evaluate({
        snapshot,
        judge,
        signal,
        verify: verifySpec
          ? () =>
              runGoalVerify(verifySpec, {
                workspaceRoot: workspaceRoot ?? rt.repoRoot,
                settings: readGoalSettings({
                  getDaemonControl: <T>(key: string) =>
                    rt.store.getDaemonControl?.(key) as T | undefined
                }),
                signal
              })
          : undefined
      });
      rt.mergeSessionMetadata(session.id, gate.metadataPatch());
      if (goalStore) {
        persistGoalAfterEval({
          store: goalStore,
          sessionId: session.id,
          metadata: rt.store.getSession(session.id)?.metadata ?? session.metadata,
          evalResult,
          decision,
          gate
        });
      }
      const judgedSession = rt.store.getSession(session.id) ?? session;
      const judgedGoal = goalStore?.findLatestBySession(session.id);
      void rt.emitTrace(session.id, {
        kind: 'goal_eval',
        payload: attachGoalText({
          met: evalResult.met,
          reason: evalResult.reason,
          source: evalResult.source,
          decision: decision.kind,
          turnsUsed: gate.getTurnsUsed(),
          jevGoalGate: chainHas(resolveJevChain(rt.store), 'goalGate')
        }, {
          goal: resolveGoalCondition(judgedSession.metadata) ?? judgedGoal?.condition,
          title: judgedGoal?.spec.goal
        })
      });
      if (decision.kind === 'continue') {
        return {
          met: false,
          action: 'continue',
          reason: evalResult.reason,
          systemMessage:
            decision.unattendedInstruction ??
            `[goal] Condition not met yet: ${evalResult.reason}. Continue working toward the goal.`
        };
      }
      if (decision.kind === 'close') {
        return {
          met: true,
          action: 'close',
          reason: decision.reason,
          systemMessage: `[goal] Closed (${decision.event}): ${decision.reason}`
        };
      }
      return {
        met: true,
        action: 'achieved',
        reason: evalResult.reason,
        systemMessage: `[goal] Achieved: ${evalResult.reason}`
      };
    },
    runLifecycleHook: async ({ phase, sessionId, agentId, turn, meta }) => {
      const scriptPhase = phase === 'subagent_stop' ? 'stop' : phase;
      let systemMessage: string | undefined;
      if (scriptPhase === 'session_start' || scriptPhase === 'stop') {
        const script = await runEnvLifecycleHook(process.env, {
          phase: scriptPhase,
          sessionId,
          context: { agentId, turn, ...meta }
        });
        if (script.block || script.permissionDecision === 'deny') {
          return { block: true, message: script.message, systemMessage: script.systemMessage };
        }
        systemMessage = script.systemMessage;
      }
      if (!hasRegisteredExtensions(rt)) return { systemMessage };
      if (scriptPhase === 'session_start' || scriptPhase === 'before_turn' || scriptPhase === 'stop') {
        const ext = await rt.extensionRegistry.run(scriptPhase, {
          sessionId,
          agentId,
          meta: { turn, ...meta }
        });
        if (ext.block) {
          return {
            block: true,
            message: ext.message,
            systemMessage: ext.systemMessage ?? systemMessage
          };
        }
        if (ext.systemMessage) {
          systemMessage = [systemMessage, ext.systemMessage].filter(Boolean).join('\n');
        }
      }
      return { systemMessage };
    },
    latestClosedCheckpoint: (sessionId) => latestCheckpoint(rt.store.getSession(sessionId)?.metadata),
    applyAutoFork: ({ session, trigger, checkpointSeq, guidance }) => {
      rewindUncommittedTail(rt.store, session.id, { reason: trigger, toSeq: checkpointSeq });
      rt.mergeSessionMetadata(session.id, { [AUTO_FORK_USED_KEY]: true });
      rt.store.appendMessage(session.id, 'system', [{ type: 'text', text: guidance }]);
      return { applied: true };
    },
    stepTx: createRuntimeStepTx(rt),
    durable: buildDurableKernelConfig(rt),
    filterValidToolCalls: (toolCalls, allowExternalAiTools, sessionId, turnTools) =>
      toolLoopFilterValid(toolLoopDepsFrom(rt), toolCalls, allowExternalAiTools, sessionId, turnTools),
    checkToolApprovals: async (
      validToolCalls,
      context,
      filePolicy,
      session,
      turnTools,
      closure,
      settledApprovalIds
    ) => {
      const decision = toolLoopCheckApprovals(
        toolLoopDepsFrom(rt),
        validToolCalls,
        context,
        filePolicy,
        session,
        turnTools,
        closure
      );
      if (decision !== 'proceed') return decision;
      return jevToolGateForCalls(rt.store, session.id, validToolCalls, closure, settledApprovalIds);
    },
    executeToolCalls: (validToolCalls, context, allowExternalAiTools, sessionId, turnTools) =>
      toolLoopExecuteCalls(
        toolLoopDepsFrom(rt),
        validToolCalls,
        context,
        allowExternalAiTools,
        sessionId,
        turnTools
      ),
    processToolResults: (results, validToolCalls, session, task, sessionId, onModelStreamChunk) => {
      toolLoopProcessResults(
        toolLoopDepsFrom(rt),
        results,
        validToolCalls,
        session,
        task,
        sessionId,
        onModelStreamChunk
      );
      for (const result of results) {
        if (result.name === 'spawn_subagent' && result.ok) noteRoutineChild(rt.store, sessionId, result.content, result.metadata);
      }
    },
    handleTurnCompletion: (session, agent, task, fields?: TurnCompletionFields) =>
      handleTurnCompletion(sessionCompleteFrom(rt), session, agent, task, fields),
    injectEvolvingCoachBeforeRecovery: (session, agent, trigger, reason) =>
      injectEvolvingCoachBeforeRecovery(sessionCompleteFrom(rt), session, agent, trigger, reason),
    runCaseGovernance: () => {
      if (!evolvingMasterEnabled(process.env)) return;
      runCaseGovernance(rt.store.getAgentCaseStore(), process.env);
    },
    scheduleBackgroundCaseReview: (input: KernelTurnOutcome & { sessionId: string; agentId: string }) => {
      scheduleBackgroundCaseReview(rt.store, process.env, { ...input, stateDir: rt.stateDir });
    }
  };
}

/**
 * EventLog saga + closed-step checkpoints. `SqliteStateStore` satisfies the
 * package's `CheckpointStore` duck-type, so the shared `createEventLogStepTx`
 * writes checkpoints and rewinds the uncommitted tail for us.
 */
export function createRuntimeStepTx(rt: Pick<L5Bindable, 'store'>): NonNullable<TurnKernelHost['stepTx']> {
  return createEventLogStepTx(rt.store);
}

function adaptFilePolicyForLoop(
  policy: Awaited<ReturnType<L5Bindable['mergedFilePolicy']>>
): LoopFilePolicy | undefined {
  if (!policy) return undefined;
  return {
    requireApprovalForBash: Boolean(policy.bashCommandPatterns?.length),
    requiresBashApproval: (cmd) => filePolicyRequiresBashApproval(policy, cmd),
    requiresPathApproval: (toolName, path) => filePolicyRequiresPathApproval(policy, toolName, path)
  };
}

/** Product I/O for `createAssembledLoop`. Does not copy A's tool-loop / EventLog / compact. */
export function l5ToAssembledIo(rt: L5Bindable, sessionId?: string): AssembledLoopIo {
  const host = bindTurnKernelHost(rt);
  const toolDeps = toolLoopDepsFrom(rt);
  const controller = sessionId ? rt.sessionAbortControllers.get(sessionId) : undefined;
  if (sessionId && controller) bindTurnMessages(rt.store, sessionId, controller);
  let completionFields: TurnCompletionFields | undefined;
  const toolIterations = new Set<number>();
  let lastReminderIteration = -1;
  const chainActive = planModelFallback({ store: rt.store, primary: rt.modelAdapter, env: process.env, compatibility: mediaCompatibility(rt) }) !== undefined;
  return {
    model: rt.modelAdapter,
    tools: rt.tools,
    store: rt.store,
    repoRoot: rt.repoRoot,
    stateDir: rt.stateDir,
    env: process.env,
    loopConfig: host.loopConfig,
    maxTurns: rt.maxTurnsPerRun,
    maxParallelToolCalls: rt.maxParallelToolCalls,
    envApprovalPolicy: rt.envApprovalPolicy,
    sessionAbortControllers: rt.sessionAbortControllers,
    emitTrace: (sessionId, event) => {
      rt.emitTrace(sessionId, {
        kind: event.kind as TraceEvent['kind'],
        payload: event.payload ?? event.data
      });
    },
    promptBuilder: {
      ...host.promptBuilder,
      buildMemoryAppendix: async (ctx, opts) => {
        const memory = await host.promptBuilder.buildMemoryAppendix(ctx, opts);
        const reminder = buildSkillProposeReminder({
          settingsStore: rt.store,
          turn: toolIterations.size,
          agent: ctx.agent,
          session: ctx.session,
          recentRejections: recentSkillRejections(rt.stateDir, ctx.session)
        });
        if (reminder && lastReminderIteration !== toolIterations.size) {
          lastReminderIteration = toolIterations.size;
          void rt.emitTrace(ctx.sessionId, { kind: 'skill_propose_reminder', payload: { turn: toolIterations.size } });
        }
        const appendix =
          memory ||
          (reminder && !opts?.skipMemory
            ? readWorkingLogAppendix(
                rt.stateDir,
                ctx.sessionId,
                process.env,
                workingLogAppendixOptions(rt.store, ctx.session)
              )
            : '');
        return [appendix, reminder].filter(Boolean).join('\n\n');
      }
    },
    mergeSessionMetadata: (sessionId, patch) => rt.mergeSessionMetadata(sessionId, patch),
    ensureMcpLoaded: (sessionId) => rt.mcpManager.ensureLoaded(sessionId),
    ensureWorkspaceRoot: (session, task) => host.ensureWorkspaceRoot(session, task),
    resolveWorkspaceRoots: host.resolveWorkspaceRoots,
    resolveFilePolicy: async () => adaptFilePolicyForLoop(await rt.mergedFilePolicy()),
    resolveImageDataUrl: host.resolveImageDataUrl,
    resolveMediaDataUrl: async (part, sessionId, signal) => {
      if (host.resolveMediaDataUrl) return host.resolveMediaDataUrl(part, sessionId, signal);
      if (part.type !== 'image') return undefined;
      return host.resolveImageDataUrl?.(part.assetId, sessionId);
    },
    resolveModelAdapter: session => observeModelRequests(rt.store, host.resolveModelAdapter?.(session) ?? rt.modelAdapter, rt.cumulativeInputTokensBySession),
    runTurnWithRetries: chainActive || (sessionId && isCanonicalBotChat(rt.store.getSession(sessionId) ?? {}))
      ? (fitted, stream) => deliverPreparedTurn(rt, fitted, stream)
      : (input, stream) => {
        if (nativeMediaRequirements(input.messages).length) return routePreparedTurn(rt, input, stream);
        const session = input.sessionId ? rt.store.getSession(input.sessionId) : undefined;
        const adapter = session ? host.resolveModelAdapter?.(session) ?? rt.modelAdapter : rt.modelAdapter;
        return invokeContextModel(rt, adapter, input, stream);
      },
    fitModelRequest: (input) => fitProductModelRequest(rt, input),
    resolveTurnTools: host.resolveTurnTools,
    resolveRunProfile: host.resolveRunProfile,
    evaluateGoalGate: host.evaluateGoalGate,
    beforeModelTurn: host.beforeModelTurn,
    chooseRecovery: host.chooseRecovery,
    runLifecycleHook: host.runLifecycleHook,
    handleTurnCompletion: (session, agent) => {
      const fields = completionFields;
      completionFields = undefined;
      return handleTurnCompletion(sessionCompleteFrom(rt), session, agent, host.resolveTask?.(session), fields);
    },
    injectRecoveryCoach: ({ session, agent, trigger, reason }) =>
      host.injectEvolvingCoachBeforeRecovery(session, { id: agent.id }, trigger, reason),
    onSessionOutcome: (input: KernelTurnOutcome & { sessionId: string; agentId: string }) => {
      try { rt.store.assertCurrentWriter(input.sessionId); } catch { return; }
      const fields = memoryFieldsFromSessionOutcome(input);
      const completes = input.outcome === 'success' || (input.outcome === 'partial' && input.signals?.answered === true);
      if (completes) completionFields = fields;
      try { host.runCaseGovernance(); } catch { /* fail-soft */ }
      if (completes) return;
      try {
        if (!input.memoryOnly) host.scheduleBackgroundCaseReview(input);
      } catch {
        /* Review is best-effort. */
      }
      try {
        if (input.memoryOnly || input.outcome === 'partial') {
          const session = rt.store.getSession(input.sessionId);
          if (session) scheduleKernelTerminalMemory(sessionCompleteFrom(rt), session, input.agentId, fields);
        }
      } catch {
        /* Memory is best-effort. */
      }
    },
    waitSteeringChildrenIdle: host.waitSteeringChildrenIdle,
    ingestMailbox: host.ingestMailbox,
    autoClaimTask: host.autoClaimTask,
    applyFoldBudget: (session, folded) => host.applyOptionalFoldBudget(session, folded),
    viewCacheTag: (session, messages) => buildPreparedViewCacheTag(rt.store, session, messages),
    recordToolUse: (input) => {
      toolIterations.add(input.turn);
      host.recordToolUse?.(input);
    },
    noteGoalWaitingUser: host.noteGoalWaitingUser,
    shouldLatchBeforeTools: host.shouldLatchBeforeTools,
    applyAutoFork: host.applyAutoFork,
    latestClosedCheckpoint: host.latestClosedCheckpoint,
    autoCompact: (context, opts) => host.autoCompact(context, opts),
    prepareMessagesForModel: (session, messages) => host.prepareMessagesForModel(session, messages),
    checkToolApprovals: async (toolCalls, context, session, extras) => {
      const decision = checkToolApprovalsForLoop(
        toolLoopDepsFrom(rt),
        toolCalls as Parameters<typeof checkToolApprovalsForLoop>[1],
        context,
        extras?.filePolicy,
        session,
        extras?.turnTools,
        rt.envApprovalPolicy,
        extras?.closedByGate
      );
      if (decision !== 'proceed') return decision;
      return jevToolGateForCalls(
        rt.store,
        session.id,
        toolCalls,
        extras?.closedByGate,
        extras?.settledApprovalIds
      );
    },
    stepTx: host.stepTx,
    durable: host.durable,
    vault: {
      resolveNamed(refs) {
        return getBoundSecretVault()?.resolveNamed(refs as string[]) ?? {};
      },
      runWithSecretRefs: (values, fn) => runWithSecretRefs(values, fn)
    },
    parseSecretRefs: (metadata) => parseSecretRefs(metadata),
    otel: {
      exportSpan(sessionId, name, attrs) {
        void maybeExportOtelSpan(process.env, rt.stateDir, sessionId, name, attrs ?? {});
      }
    },
    cbom: toolDeps.checkCapabilityPin
      ? {
          checkPin: (toolName, schema) => toolDeps.checkCapabilityPin!(toolName, schema)
        }
      : undefined,
    redactSecrets: (content) => redactToolContent(content, process.env),
    // Product execution archives the complete, redacted result before any
    // preview truncation, and returns its real artifact handle to the model.
    executeToolCalls: host.executeToolCalls,
    processToolResults: host.processToolResults,
    resolveWorkspacePath: (context, rel) => resolveWorkspacePath(context, rel),
    getImageAsset: (id) => rt.store.getImageAsset(id),
    runToolLifecycleHook: async (input) => {
      const r = await runLifecycleHook(process.env, {
        phase: input.phase,
        sessionId: input.sessionId,
        tool: input.tool,
        input: input.input,
        ok: input.ok,
        content: input.content
      });
      return {
        permissionDecision: lifecycleBlocks(r)
          ? 'block'
          : r.permissionDecision === 'ask'
            ? 'ask'
            : r.permissionDecision === 'allow'
              ? 'proceed'
              : undefined,
        message: r.message,
        systemMessage: r.systemMessage,
        input: r.input ?? r.updatedInput
      };
    },
    runAfterToolExtension: toolDeps.runAfterToolExtension
  };
}

function recordJevAchievement(rt: L5Bindable, session: SessionRecord, reason: string, turnsUsed: number): void {
        const achievedGoal = tryGoalStore(rt.store)?.findLatestBySession(session.id);
        void rt.emitTrace(session.id, {
          kind: 'goal_eval',
          payload: attachGoalText({
            met: true,
            reason: reason,
            source: 'jev-route',
            decision: 'achieved',
            turnsUsed: turnsUsed
          }, {
            goal: resolveGoalCondition(session.metadata) ?? achievedGoal?.condition,
            title: achievedGoal?.spec.goal
          })
        });
}
