import { coachingBotId } from './bots/coaching-scope.js';
import { coachingInstructions } from './bots/bot-coaching.js';
import { BOT_COMPRESSION_TIMEOUT_MS } from './session/compact-summary-deadline.js';
import { WriterClaimError } from './session/writer-claim.js';
import { DaydreamHost } from './runtime/daydream-host.js';
import { reconcileBypassApprovals } from './runtime/bypass-approvals.js';
import {createWaitForTool} from './waits/tool.js';
import { mergeDomainBundles, type DomainBundle } from './domain.js';
import { isLabModuleActive, resolveEditionProfile, writeEditionProfile, type ResolvedEditionProfile } from './config/edition-profile.js';
import { registerDomainCatalog, domainCatalog, readRuntimeCapabilities, writeRuntimeCapabilities, runtimeCapabilityCheck, guardRuntimeCapability } from './config/runtime-capabilities.js';
import { ExternalAgentConnections } from './external-agents/connections.js';
import { invalidateSteerToolDecision, steerRunningTools } from './runtime/steer-tools.js';
import { createGoalFactoryDevelopmentTool, createGoalSelfHealTool, specialtyStatus, cancelSpecialty } from './bots/goals/specialty-services.js';
import { FactoryService } from './factory/service.js';
import { createFactoryTools } from './factory/tools.js';
import { createProductAdminTools } from './tools/product-admin-tools.js';
import { BotRoomService } from './rooms/index.js';
import { recoverBotWork, tickBotWork, createBotManagementTools, expireOverdueBotWork, isBotWorkSessionBlocked, type BotWorkHost } from './bots/bot-work.js';
import { applyConcurrentBotForks, clearActiveWorkPiece } from './bots/concurrent-fork.js';
import { cleanupForkCopiedFiles, forkOpeningMessage, inheritForkRetrievalMetadata } from './bots/fork-inheritance.js';
import { createSubagentHelpTool } from './runtime/subagent-help.js';
import { createHistoryTools } from './session/history/tools.js';
import { createRoomRetrievalTools } from './rooms/room-retrieval-tools.js';
import { recordRetrieved } from './rooms/touched-memory.js';
import { prepareGoalIntake, goalExecutionTask, bindGoalExecution, settleGoalExecution, createGoalCheckpointTool, foregroundGoal, goalScope, goalWorkKind, stopSupersededGoalWorkers, workspaceResources, lookupGoalTrigger, type GoalRuntimeHost, type GoalTriggerLookup, type GoalTriggerMessage } from './bots/goals/runtime-host.js';
import { sharedMessageVisible } from './bots/shared-context-isolation.js';
import {
  applyRunningGoalControl, classifyRunningHumanMessage, readRunningGoalControlReceipt, sessionAcceptsGoalControl,
  type AdmitHumanSteerOptions, type HumanSteerAdmission
} from './bots/goals/running-control.js';
import { createGoalStackTool } from './bots/goals/stack-tool.js';
import { BotGoalService } from './bots/goals/service.js';
import type { BotGoal } from './bots/goals/types.js';
import { clearQueryOutputReview } from './bots/strict-output.js';
import { clearFinishRun, noteFinishRunStart } from './bots/goals/finish-check.js';
import { tickFinishWakes } from './bots/goals/finish-wake.js';
import { tickBotGoals } from './bots/goals/scheduler.js';
import { createRuntimeGoalDispatchTool } from './bots/goals/runtime-dispatch.js';
import { observeGoalBudget } from './bots/goals/budget.js';
/**
 * L5 runtime host façade: MCP / mailbox / approvals / scheduler / public API.
 * The session turn loop lives in `turn/kernel.ts` (`runSessionKernel`).
 */

import { join } from 'node:path';
import { LibraryIndexWatcher } from './ingestion/library-index.js';
import { acquireRuntimeProcessOwnership, recoverInterruptedSessions } from './runtime/restart-recovery.js';
import { sweepOrphanBackgroundJobs } from './runtime/background-job-recovery.js';
import { randomUUID } from 'node:crypto';
import { LcuComputerUseProvider, type LcuDeps } from './computer-use/lcu-provider.js';
import { createLcuApprovalHandler, lcuGrantPolicy } from './computer-use/approval.js';
import { SourceLedger } from './learning/sources.js';
import { readLcuSettings } from './computer-use/settings.js';
import { createAppControlTools } from './app-control/tools.js';
import { readAppControlSettings } from './app-control/settings.js';
import { createLogger } from './logger.js';
import { emitAdmitPhase } from './observability/admit-trace.js';
import { foldStartupPhase, logStartupPhase, resetStartupPhaseFold, setStartupPhaseEmitter } from './observability/startup-phase.js';
import { NotFoundError, ValidationError } from './errors.js';
import type { AgentSandbox } from './sandbox/agent-sandbox-types.js';
import { SelfHealScheduler } from './self-heal/self-heal-scheduler.js';
import { attachServedByToTrace } from './model/fallback-chain.js';
import { PromptBuilder } from './model/prompt-builder.js';
import { normalizeCompactSettings, type CompactSettings } from './session/compact-settings.js';
import { assertStartupInvariants } from './session/startup-invariants.js';
import { previewSessionContextStack } from './session/context-stack.js';
import type { ContextSnapshot } from './session/context-snapshots.js';
import type { ApprovalPolicy } from './approval/approval-policy.js';
import { expireDueUnattendedApprovals } from './approval/unattended-approval.js';
import {
  loadPolicyFromRepo,
  mergeApprovalPolicies,
  type FileApprovalPolicy
} from './approval/policy-loader.js';
import {
  createExtensionRegistry,
  type ExtensionRegistry,
  type ExtensionSpec
} from './extensions/extension-registry.js';
import type { PermissionMode } from './approval/permission-mode.js';
import { runDoctor, formatDoctorReport, type DoctorReport } from './doctor/doctor.js';
import { CronJobStore } from './cron/cron-store.js';
import { builtinAgents } from './builtin-agents.js';
import {
  createModelAdapterFromEnvOrHeuristic,
  resolveSessionModelAdapter,
  pickerOptions,
  readModelCatalog
} from './model/provider-catalog.js';
import { SqliteStateStore } from './storage.js';
import { CompositeWorkspaceTxManager } from './durable/workspace-tx-manager.js';
import { readSessionTracePage, type SessionTracePage } from './stores/read-traces.js';
import { childSessionTrace } from './stores/trace-visible.js';
import { appendTraceEvent } from './stores/trace.js';
import type { TraceEvent } from './stores/trace.js';
import { createBuiltinTools } from './tools/builtin-tools.js';
import { EXTERNAL_AI_TOOL_NAMES, resolveExternalAiSettings } from './tools/external-ai-settings.js';
import { createExternalAiTools } from './tools/external-ai-tools.js';
import { createMessageAgentTool } from './tools/message-agent.js';
import type {
  AgentSpec,
  ApprovalRecord,
  DaemonRestartRequest,
  MailRecord,
  ModelAdapter,
  ModelStreamChunk,
  SelfHealEventRecord,
  SelfHealPolicy,
  SelfHealRunRecord,
  MessagePart,
  MessageReplyTo,
  SessionMessage,
  SessionRecord,
  ImageAssetRecord,
  SkillSpec,
  TaskRecord,
  ToolContract
} from './types.js';
import { AutonomousScheduler } from './services/autonomous-scheduler.js';
import { SwarmExecutor } from './swarm/executor.js';
import { TeamDagExecutor } from './teams/executor.js';
import type { TeamGateName, TeamPlan } from './teams/types.js';
import { loadRuntimeEnvConfig } from './runtime-env.js';
import { OrchestrationEngine } from './orchestrator/engine.js';
import { createPtcExecTool, createStoreScratchPersist } from '@ppeng/agent-loop/ptc';
import { createPtcJevHooks } from './jev/points/ptc-decide.js';
import { runWithJevTrace } from './jev/client.js';
import { chainHas, resolveJevChain } from './jev/settings.js';
import { mirrorTraceToLangfuse } from './langfuse/export.js';
import { createDynMetaTools, tryCreateDynToolStore } from './dyn-tools/index.js';
import { SkillManagementService, createSkillManageTool, createSkillProposeTool, SkillCaptureService, captureEvidenceFromMessages } from './skill-proposals/index.js';
import { authorizeRuntimeSkillWrite } from './skill-proposals/authorize-skill.js';
import { inheritBotIdentityMetadata } from './memory/bot-memory-scope.js';
import { botTeammatePermission, childPermissionMode, inheritBotAllowlists, inheritModelOverride } from './runtime/spawn-policy.js';
import { scratchKeyFilterFromInherit } from './memory/ptc-meta.js';
import { runGoalVerify } from './goal/run-verify.js';
import { filterToolsForSession, hiddenDeferredToolsForSession } from './turn/resolve-turn-tools.js';
import { markInterruptedSubagentsUnknown } from './runtime/subagent-policy.js';
import { ImageIngestService } from './services/image-ingest-service.js';
import { AttachmentIngestService } from './ingestion/attachment-ingest-service.js';
import type { AttachmentRecord } from './ingestion/attachment-ingest-service.js';
import type { AttachmentStatus } from './ingestion/status.js';
import type { ArtifactIndexRecord } from './stores/artifact-store.js';
import { WorkspaceManager } from './workspaces.js';
import { McpManager } from './mcp/mcp-manager.js';
import { discoverPlugins, mergePlugins, pluginDirsFromEnv } from './plugins/plugin-loader.js';
import { pluginMcpConnectPlan } from './plugins/plugin-mcp.js';
import { ensureRepoTrust, filterUntrustedRepoHooks, isRepoTrusted, repoOwnedPath } from './trust/repo-trust.js';
import type { LoadedPlugin } from './plugins/plugin-loader.js';
import { ConnectorRegistry, mergeGrantedConnectorTools, pluginConnectorId } from './connectors/registry.js';
import type { AssetStorage, EventBufferRepository } from './storage/interfaces.js';
import { defaultTenantIdFromEnv, defaultUserIdFromEnv } from './storage/provider-config.js';
import { AgentLoopHandle, type AgentLoopLatch } from './runtime/agent-loop.js';
import type { EnqueueSteerOptions } from './session/step-inbox.js';
import { decideSteerAdmission, type SteerAck } from './session/steer-ack.js';
import { resolveSteerInterruptPolicy } from './session/steer-interrupt.js';
import { beginSkillTask } from './skills/skill-task-scope.js';
import { resolveExplicitSkillInvocation } from './skills/explicit-invocation.js';
import { requestHumanRun, requestSteerContinuation, dropHumanSteerContinuation, withHumanContinuationAdmission, createHumanContinuationObserver, drainHumanContinuations, blockHumanContinuations, releaseHumanModelInput, runAnsweredHumanSession } from './session/human-continuation.js';
import { type SteerDrainPolicy } from './session/steer-drain.js';
import { runSessionKernel as runSessionKernelPpeng } from './turn/kernel.js';
import {
  createAssembledLoop,
  createKernelHookRegistry,
  parseLoopPreset,
  registerKernelHooks as subscribeKernelHooks
} from '@ppeng/agent-loop';
import type { KernelHookListener, KernelHookRegistry, LoopPreset } from '@ppeng/agent-loop';
import { assembleOptionalTools } from './runtime/tool-assembly.js';
import { attachFileCompensation } from './session/file-compensation.js';
import { forkSession } from './session/session-fork.js';
import { cloneForkAssets } from './session/fork-assets.js';
import { removeSessionFiles, removeUnreferencedImageFiles } from './services/image-ingest-service.js';
import {
  mergeSteeringChild,
  startSteeringSubagent,
  resolveSubagentAgentId
} from './session/steering-subagent.js';
import { bindSecretVault, SecretVault } from './secrets/secret-vault.js';
import { bindUserVault, UserVault } from './secrets/user-vault.js';
import {
  bindSandboxSettingsStore,
  resolveCloudflareComputer,
  resolveCloudflareComputerToken
} from './sandbox/sandbox-settings.js';
import { probeCloudflareComputerHealth } from './sandbox/cloudflare-computer-client.js';
import { createId } from './id.js';
import { normalizeContextSources } from './ingestion/context-sources.js';
import { textPart } from './runtime/session-facade.js';
import {
  approve as approveDecision,
  createChatSession as createChatSessionFn,
  createTaskSession as createTaskSessionFn,
  createTeammateSession as createTeammateSessionFn,
  enqueueSteer as enqueueSteerFn,
  getLatestAssistantText as latestAssistantText,
  getPermissionMode as getPermissionModeFn,
  mergeSessionMetadata as mergeSessionMetadataFn,
  sendMailboxMessage as sendMailboxMessageFn,
  sendUserMessage as sendUserMessageFn,
  setPermissionMode as setPermissionModeFn
} from './runtime/session-facade.js';
import {
  createBot as createBotFn,
  getBot as getBotFn,
  listBots as listBotsFn,
  openBot as openBotFn,
  ensureInterviewBot,
  syncBotAgentSpecs,
  updateBot as updateBotFn
} from './bots/bot-facade.js';
import { applyBotChatCommand, type BotChatCommandResult } from './bots/bot-chat-commands.js';
import { botPolicyWarnings as botPolicyWarningsFn, type BotPolicyWarning } from './bots/bot-policy.js';
import { resolveSessionMaxTurns } from './runtime/session-max-turns.js';
import type { BotRecord, CreateBotInput, ListBotsOptions, OpenBotResult, UpdateBotInput } from './bots/types.js';
import {
  runScheduler as runSchedulerFn,
  shouldStartDaydream,
  tickCronJobs as tickCronJobsFn
} from './runtime/scheduler-host.js';
import { cancelAllSessions as cancelAllSessionsFn, cancelSession as cancelSessionFn, destroyRuntime } from './runtime/session-control.js';
import { ensureWorkspaceRoot as ensureWorkspaceRootFn } from './runtime/spawn-host.js';
import { createRuntimeCollaborators } from './runtime/collaborators.js';
import { flushPreparedContextSnapshots,
  bindTurnKernelHost,
  compactFrom,
  createRuntimeToolServices,
  cronFacadeFrom,
  fanoutKernelLatch,
  l5ToAssembledIo,
  mergeKernelHookRegistries,
  schedulerFrom,
  sessionFacadeFrom,
  spawnFrom,
  toolLoopDepsFrom,
  toolsStoppingThisTurn,
  type L5Bindable
} from './runtime/l5-bindings.js';
import { createSessionGitCheckpointHooks } from './git-checkpoints/index.js';
import { autoCompactSession, type CompactTurnShape } from './runtime/compact-host.js';
import { cancelBotSummary, scheduleSummaryAfterTurn, stopBotSummaries } from './runtime/bot-summary-background.js';
import { preemptSummaryLease, releaseSummaryLease, renewSummaryLease, summaryLeaseCurrent } from './runtime/bot-summary-lease.js';
import {
  createCronJob as createCronJobFn,
  deleteCronJob as deleteCronJobFn,
  getCronJob as getCronJobFn,
  listCronJobs as listCronJobsFn,
  updateCronJob as updateCronJobFn,
  type CreateCronJobInput,
  type ListCronJobsFilter,
  type UpdateCronJobInput
} from './cron/cron-facade.js';
import type { CronJobRecord } from './cron/cron-store.js';

export interface RuntimeOptions {
  /** Desktop updater validation: prohibit task execution until this process exits. */
  updateValidation?: boolean;
  /** Optional native transport seam for embedders and isolated protocol tests. */
  computerUseClientFactory?: LcuDeps['clientFactory'];
  repoRoot: string;
  stateDir: string;
  modelAdapter?: ModelAdapter;
  agents?: AgentSpec[];
  tools?: ToolContract<any>[];
  /**
   * Append on top of `builtinAgents` (or the explicit `agents` list) without
   * replacing them. Use this to mount domain personas alongside the core.
   */
  extraAgents?: AgentSpec[];
  /** Installed domain bundles, with availability controlled live through Lab settings. */
  domainBundles?: DomainBundle[];
  /**
   * Append on top of the builtin tool set (or the explicit `tools` list)
   * without replacing it. Used to mount domain-specific tools.
   */
  extraTools?: ToolContract<any>[];
  /**
   * Append on top of the discovered SkillSpecs (workspace + ~/.agents).
   * Used by domain bundles to ship runbooks alongside the core agent.
   */
  extraSkills?: SkillSpec[];
  /** Optional PG-backed trace/event buffer (multi-replica daemon). */
  eventBufferRepository?: EventBufferRepository;
  /** Optional cloud catalog skills merged after workspace/~.agents discovery. */
  cloudSkillsLoader?: () => Promise<SkillSpec[]>;
  /** Optional tiered asset store (emptyDir hot + MinIO cold). */
  tieredAssetStorage?: AssetStorage;
  /** Max tool calls executed in parallel when none need approval (default 8). */
  maxParallelToolCalls?: number;
  /** In-process extension handlers (pi-style phases). */
  extensions?: ExtensionSpec[];
}

/** Physical image paths under images/<sessionId>/ still referenced by another live session. */
function retainedSessionImagePaths(store: SqliteStateStore, sessionId: string): Set<string> {
  const prefix = `images/${sessionId}/`;
  try {
    const rows = store.db
      .prepare(`SELECT local_rel_path FROM image_assets WHERE substr(local_rel_path, 1, ?) = ?`)
      .all(prefix.length, prefix) as Array<{ local_rel_path?: string }>;
    return new Set(rows.map((r) => r.local_rel_path).filter((p): p is string => Boolean(p)));
  } catch {
    return new Set();
  }
}

/** Inherited image paths outside images/<sessionId>/ that no longer have any live DB reference. */
function unreferencedInheritedImagePaths(
  store: SqliteStateStore,
  sessionId: string,
  ownedPaths: readonly string[]
): string[] {
  const ownPrefix = `images/${sessionId}/`;
  const external = [...new Set(ownedPaths.filter((p) => p && !p.startsWith(ownPrefix)))];
  const dead: string[] = [];
  for (const rel of external) {
    try {
      const row = store.db
        .prepare(`SELECT 1 FROM image_assets WHERE local_rel_path = ? LIMIT 1`)
        .get(rel);
      if (!row) dead.push(rel);
    } catch {
      /* skip */
    }
  }
  return dead;
}

function roomTouchScope(session: { metadata?: Record<string, unknown> | null } | undefined, store: SqliteStateStore): { roomId: string; botId: string; turnId: string } | undefined {
  const meta = session?.metadata;
  const roomId = typeof meta?.roomId === 'string' ? meta.roomId.trim() : '';
  const botId = typeof meta?.botId === 'string' ? meta.botId.trim() : '';
  if (!roomId || !botId) return undefined;
  const stamped = typeof meta?.roomTurnId === 'string' ? meta.roomTurnId.trim() : '';
  if (stamped) return { roomId, botId, turnId: stamped };
  try {
    const row = store.db.prepare(
      "SELECT id FROM bot_room_turns WHERE room_id=? AND status='running' ORDER BY rowid DESC LIMIT 1"
    ).get(roomId) as { id?: string } | undefined;
    return typeof row?.id === 'string' && row.id ? { roomId, botId, turnId: row.id } : undefined;
  } catch {
    return undefined;
  }
}

/** Record only the messages or attachment body a room read tool actually returned. */
function noteRoomRetrieval(store: SqliteStateStore, toolName: string, session: { metadata?: Record<string, unknown> | null } | undefined, content: string): void {
  const scope = roomTouchScope(session, store);
  if (!scope) return;
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return; }
  if (!parsed || typeof parsed !== 'object') return;
  const body = parsed as Record<string, unknown>;
  try {
    if (toolName === 'room_history_read' && Array.isArray(body.messages)) {
      for (const item of body.messages) {
        if (!item || typeof item !== 'object') continue;
        const message = item as Record<string, unknown>;
        const id = typeof message.messageId === 'string' ? message.messageId : '';
        const text = typeof message.text === 'string' ? message.text : '';
        if (!id || !text.trim()) continue;
        const attachmentIds = Array.isArray(message.attachmentIds)
          ? message.attachmentIds.filter((value): value is string => typeof value === 'string')
          : undefined;
        recordRetrieved(store.db, {
          ...scope,
          message: { id, seq: typeof message.seq === 'number' ? message.seq : undefined, text, attachmentIds }
        });
      }
      return;
    }
    if (toolName === 'room_material_read') {
      const id = typeof body.materialId === 'string' ? body.materialId : '';
      const text = typeof body.text === 'string' ? body.text : '';
      if (!id || !text.trim()) return;
      recordRetrieved(store.db, {
        ...scope,
        attachment: { id, name: typeof body.name === 'string' ? body.name : undefined, text }
      });
    }
  } catch {
    // The read already succeeded. A ledger miss must not hide that text.
  }
}

function withRoomRetrievalTouch(store: SqliteStateStore, tool: ToolContract): ToolContract {
  if (tool.name !== 'room_history_read' && tool.name !== 'room_material_read') return tool;
  const run = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(context, args) {
      const result = await run(context, args);
      if (result.ok) noteRoomRetrieval(store, tool.name, context.session, result.content);
      return result;
    }
  };
}

function assertFreshSessionAttachments(input: {attachmentIds?: string[]; imageAssetIds?: string[]}) {
  if (input.attachmentIds?.length || input.imageAssetIds?.length) {
    throw new ValidationError('Send uploaded assets to the existing session that owns them');
  }
}

function workerTaskRunMode(goal: { desiredTaskMode?: string }, requested: string): string {
  return goal.desiredTaskMode ?? requested;
}

function stackActionWakes(action: unknown): boolean {
  return action === 'create' || action === 'resume';
}

function wakeGoalStackTool(tool: ToolContract<Record<string, unknown>>, wake: () => void): ToolContract<Record<string, unknown>> {
  const execute = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(context, args) {
      const result = await execute(context, args);
      if (result.ok && stackActionWakes(args.action)) wake();
      return result;
    }
  };
}

interface LiveRetarget { childSessionId: string; text: string; nonce: string; goalId: string; revision: number }
interface RetargetShape {
  childSessionId?: string;
  revision?: number;
  goalId?: string;
  pendingSteer?: { text?: string; nonce?: string };
  goal?: { id?: string; revision?: number; pendingSteer?: { text?: string; nonce?: string } };
}

function steerTextOf(value: { text?: string; nonce?: string } | undefined): { text: string; nonce: string } | undefined {
  if (!value?.text || !value.nonce) return undefined;
  return { text: value.text, nonce: value.nonce };
}

function retargetSteerPayload(retarget: RetargetShape): { text: string; nonce: string } | undefined {
  return steerTextOf(retarget.pendingSteer) ?? steerTextOf(retarget.goal?.pendingSteer);
}

function retargetGoalId(retarget: RetargetShape): string {
  return retarget.goalId || retarget.goal?.id || '';
}

function retargetRevision(retarget: RetargetShape): number {
  if (typeof retarget.revision === 'number') return retarget.revision;
  if (typeof retarget.goal?.revision === 'number') return retarget.goal.revision;
  return 0;
}

function liveRetarget(receipt: { retarget?: RetargetShape }): LiveRetarget | undefined {
  const retarget = receipt.retarget;
  if (!retarget) return undefined;
  const steer = retargetSteerPayload(retarget);
  if (!retarget.childSessionId || !steer) return undefined;
  return { childSessionId: retarget.childSessionId, text: steer.text, nonce: steer.nonce, goalId: retargetGoalId(retarget), revision: retargetRevision(retarget) };
}

function sessionHasPendingSteer(store: SqliteStateStore, session: SessionRecord): boolean {
  const scope = goalScope(store, session);
  if (!scope) return false;
  return scope.service.list(scope.botId).some(goal => goal.pendingSteer !== undefined);
}

function writeSteerNote(store: SqliteStateStore, sessionId: string, nonce: string): void {
  const text = '[goal update] Steering the running worker now.';
  try {
    store.appendMessage(sessionId, 'system', [{ type: 'text', text }], { key: `goal-steer-note:${nonce}` });
  } catch (error) {
    if (!(error instanceof WriterClaimError)) throw error;
  }
}

const TOOL_MEDIA_OBSERVATION = '[Tool observations: media returned by tools';

function userPartText(parts: readonly MessagePart[] | undefined): string {
  return (parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

function isToolMediaRow(message: { parts?: readonly MessagePart[] }): boolean {
  return userPartText(message.parts).trimStart().startsWith(TOOL_MEDIA_OBSERVATION);
}

type GoalTriggerStore = GoalTriggerLookup & {
  foldMessages(sessionId: string): Array<GoalTriggerMessage & { role: string; parts: MessagePart[] }>;
};

/** Parent user parts that opened this goal. Tool-observation rows are not triggers. */
export function resolveGoalTriggerParts(
  store: GoalTriggerStore,
  sessionId: string,
  sourceMessageId?: string,
  scopeSessionId?: string
): MessagePart[] | undefined {
  if (sourceMessageId) return explicitGoalTriggerParts(store, sessionId, sourceMessageId, scopeSessionId);
  return latestVisibleUserTrigger(store, sessionId);
}

function explicitGoalTriggerParts(
  store: GoalTriggerStore,
  sessionId: string,
  sourceMessageId: string,
  scopeSessionId?: string
): MessagePart[] | undefined {
  const hit = lookupGoalTrigger(store, sessionId, sourceMessageId);
  if (hit.status === 'found') return hit.parts.length > 0 ? hit.parts : undefined;
  if (hit.status === 'revoked') return undefined;
  return continuationGoalTriggerParts(store, sessionId, sourceMessageId, scopeSessionId);
}

function continuationGoalTriggerParts(
  store: GoalTriggerStore,
  sessionId: string,
  sourceMessageId: string,
  scopeSessionId?: string
): MessagePart[] | undefined {
  if (!scopeSessionId || scopeSessionId === sessionId) return undefined;
  if (lookupGoalTrigger(store, scopeSessionId, sourceMessageId).status === 'revoked') return undefined;
  return openingVisibleUserTrigger(store, sessionId);
}

function openingVisibleUserTrigger(store: GoalTriggerStore, sessionId: string): MessagePart[] | undefined {
  const folded = store.foldMessages(sessionId);
  const keyed = folded.find((message) => message.key === 'goal-continuation-opening');
  if (keyed) return sharedMessageVisible(store, sessionId, keyed) ? keyed.parts : undefined;
  const listed = store.listMessages?.(sessionId);
  const firstStored = listed?.find((message) => message.role === 'user' && !isToolMediaRow(message));
  if (firstStored) {
    const active = folded.find((message) => message.id === firstStored.id);
    return active && sharedMessageVisible(store, sessionId, active) ? active.parts : undefined;
  }
  const firstFolded = folded[0];
  if (!firstFolded || firstFolded.role !== 'user' || isToolMediaRow(firstFolded)) return undefined;
  return sharedMessageVisible(store, sessionId, firstFolded) ? firstFolded.parts : undefined;
}

function latestVisibleUserTrigger(store: GoalTriggerStore, sessionId: string): MessagePart[] | undefined {
  const messages = store.foldMessages(sessionId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user' || isToolMediaRow(message)) continue;
    if (!sharedMessageVisible(store, sessionId, message)) continue;
    return message.parts;
  }
  return undefined;
}

export class RawAgentRuntime {
  private readonly log = createLogger('runtime');
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly store: SqliteStateStore;
  /** Optional L2/L3 asset facade when `ASSET_STORAGE_PROVIDER=tiered`. */
  readonly tieredAssetStorage?: AssetStorage;
  readonly workspaceManager: WorkspaceManager;
  readonly modelAdapter: ModelAdapter;
  readonly selfHeal: SelfHealScheduler;
  readonly promptBuilder: PromptBuilder;
  private readonly interviewBotId: string;
  private daydreamHost?: DaydreamHost;
  get daydream(): DaydreamHost { return this.daydreamHost ??= new DaydreamHost(this); }
  readonly skillCaptures: SkillCaptureService;
  readonly skillManagement: SkillManagementService;
  tools: ToolContract<any>[];
  readonly connectors: ConnectorRegistry;
  readonly externalAgents: ExternalAgentConnections;
  readonly rooms: BotRoomService;
  private libraryIndex?: LibraryIndexWatcher;
  private libraryIndexKick?: NodeJS.Immediate;
  private factoryService?: FactoryService;
  private factorySchemaInTransaction?: string;
  get factory(): FactoryService {
    if (!this.factoryService || this.factorySchemaRolledBack()) {
      this.factoryService = new FactoryService({ store: this.store, rooms: this.rooms });
      this.factorySchemaInTransaction = this.store.db.isTransaction ? this.factoryTableSchema() : undefined;
    }
    return this.factoryService;
  }
  private loadedPlugins: LoadedPlugin[] = [];
  private connectorToolNames = new Set<string>();
  readonly secretVault: SecretVault;
  readonly userVault: UserVault;
  readonly workspaceTx: CompositeWorkspaceTxManager;
  /** Product-facing kernel event registry. `runSession` always fans out here. */
  readonly hooks: KernelHookRegistry;

  private readonly maxParallelToolCalls: number;
  private readonly maxTurnsPerRun: number;
  /** AbortControllers for sandbox-managed background jobs (only path actually used; legacy spawn-tracker removed). */
  private readonly backgroundJobAborts = new Map<string, AbortController>();
  private sandbox: AgentSandbox | undefined;
  private readonly sessionAbortControllers = new Map<string, AbortController>();
  /** In-flight per-session upload AbortControllers, aborted immediately when deleteSession runs. */
  private readonly activeUploadControllers = new Map<string, Set<AbortController>>();
  /** Tracks sessions currently in runSession() to prevent concurrent runs on the same session. */
  private readonly runningSessions = new Map<string, Promise<SessionRecord>>();
  private destroyed = false;
  private readonly pendingTraceWrites = new Map<string, Set<Promise<void>>>();
  /** Late subscribers (Lab follow after ask_user) receive chunks from the in-flight run. */
  private readonly modelStreamListeners = new Map<string, Set<(chunk: ModelStreamChunk) => void>>();
  /** Old model streams already stopped after a newer writer took the session. */
  private readonly staleModelStreams = new WeakSet<AbortController>();
  private readonly sessionViewListeners = new Map<string, Set<(view: { session: SessionRecord }) => void>>();
  private readonly sessionRunWaiters = new Map<string, Set<(run: Promise<SessionRecord>) => void>>();
  /**
   * Last turn's system-prompt size and tool count per session, used to derive the
   * history token budget. Populated after the first turn assembles its prompt;
   * before that the budget falls back to the input-free defaults.
   */
  private readonly turnShapeBySession = new Map<string, CompactTurnShape>();
  /**
   * Sticky cumulative-input-token detector: some gateways report prompt_tokens as a
   * running total. We remember the last cumulative value so we can split it.
   */
  private readonly cumulativeInputTokensBySession = new Map<
    string,
    { cumulative: number; sticky: boolean }
  >();
  private readonly envApprovalPolicy: ApprovalPolicy | undefined;
  private readonly mcpManager: McpManager;
  readonly computerUse: LcuComputerUseProvider;
  private filePolicyCache: FileApprovalPolicy | undefined | null = null;
  private readonly autonomousScheduler: AutonomousScheduler;
  private readonly swarmExecutor: SwarmExecutor;
  private readonly teamDagExecutor: TeamDagExecutor;
  private readonly orchestrationEngine: OrchestrationEngine;
  private readonly imageIngest: ImageIngestService;
  private readonly attachmentIngest: AttachmentIngestService;
  private cronStore: CronJobStore | undefined;
  private readonly extensionRegistry: ExtensionRegistry;
  private extensionsRegistered: boolean;
  private readonly traceCloudOptions: {
    eventBuffer: EventBufferRepository;
    tenantId: string;
    userId: string;
  } | undefined;

  private releaseProcessOwnership: () => void = () => {};
  private ownsRuntimeLock = false;
  private loggedUnownedScheduler = false;

  private desktopUpdateSuspended = false;
  private pendingSessionAdmissions = 0;
  private readonly customToolsProvided: boolean;
  private pendingDomainAgents: AgentSpec[];

  get activeExecutionCount(): number {
    return this.runningSessions.size + this.backgroundJobAborts.size + this.pendingSessionAdmissions;
  }

  suspendForDesktopUpdate(): void { this.desktopUpdateSuspended = true; }
  resumeAfterDesktopUpdateCancelled(): void { this.desktopUpdateSuspended = false; }

  constructor(options: RuntimeOptions) {
    const domains = mergeDomainBundles(options.domainBundles ?? []);
    setStartupPhaseEmitter((sessionId, event) => {
      this.emitTrace(sessionId, { kind: event.kind, payload: { ...event.payload } });
    });
    this.desktopUpdateSuspended = options.updateValidation === true;
    this.repoRoot = options.repoRoot;
    this.stateDir = options.stateDir;
    this.hooks = createKernelHookRegistry();
    this.tieredAssetStorage = options.tieredAssetStorage;
    this.traceCloudOptions = options.eventBufferRepository
      ? {
          eventBuffer: options.eventBufferRepository,
          tenantId: defaultTenantIdFromEnv(process.env),
          userId: defaultUserIdFromEnv(process.env),
        }
      : undefined;
    const sqliteStarted = Date.now();
    try {
      this.store = new SqliteStateStore(join(this.stateDir, 'runtime.sqlite'));
      this.workspaceTx = new CompositeWorkspaceTxManager(this.stateDir);
      registerDomainCatalog(this.store, options.domainBundles ?? []);
    } finally {
      logStartupPhase(undefined, { phase: 'sqlite_open', scope: 'boot', durationMs: Date.now() - sqliteStarted });
    }
    let interruptedSubagents: SessionRecord[] = [];
    const ownershipStarted = Date.now();
    try {
      try {
        const ownership = acquireRuntimeProcessOwnership(this.store);
        if (ownership) {
          this.ownsRuntimeLock = true;
          this.releaseProcessOwnership = ownership.release;
          recoverInterruptedSessions(this.store);
          recoverBotWork(this.store);
          sweepOrphanBackgroundJobs(this.store, new Set<string>());
          interruptedSubagents = markInterruptedSubagentsUnknown(this.store);
        }
      } catch (error) {
        this.releaseProcessOwnership();
        this.store.db.close();
        throw error;
      }
    } finally {
      logStartupPhase(undefined, { phase: 'ownership_recover', scope: 'boot', durationMs: Date.now() - ownershipStarted });
    }
    if (interruptedSubagents.length > 0) {
      this.log.warn('in-flight subagents marked unknown after restart', {
        count: interruptedSubagents.length,
        sessionIds: interruptedSubagents.map((session) => session.id)
      });
    }
    this.workspaceManager = new WorkspaceManager(join(this.stateDir, 'workspaces'), this.repoRoot);
    this.modelAdapter = options.modelAdapter ?? createModelAdapterFromEnvOrHeuristic(process.env);
    const runtimeEnv = loadRuntimeEnvConfig(process.env);
    this.maxParallelToolCalls = options.maxParallelToolCalls ?? runtimeEnv.maxParallelToolCalls;
    this.maxTurnsPerRun = runtimeEnv.maxTurnsPerRun;
    this.envApprovalPolicy = runtimeEnv.approvalPolicy;
    this.extensionRegistry = createExtensionRegistry(options.extensions);
    this.extensionsRegistered = Boolean(options.extensions?.length);

    const pluginStarted = Date.now();
    this.loadedPlugins = discoverPlugins(pluginDirsFromEnv(process.env));
    const repoTrust = ensureRepoTrust(this.stateDir, this.repoRoot);
    const mergedPlugins = mergePlugins(this.loadedPlugins);
    const visiblePluginSkills = mergePlugins(
      repoTrust.trusted ? this.loadedPlugins : this.loadedPlugins.filter((plugin) => !repoOwnedPath(this.repoRoot, plugin.root))
    ).skills;
    for (const [k, v] of Object.entries(filterUntrustedRepoHooks(mergedPlugins.hookEnv, this.repoRoot, repoTrust.trusted))) {
      if (!process.env[k]?.trim()) process.env[k] = v;
    }
    logStartupPhase(undefined, { phase: 'plugin_discover', scope: 'boot', durationMs: Date.now() - pluginStarted });
    this.connectors = new ConnectorRegistry({
      store: this.store,
      getPlugins: () => this.loadedPlugins,
      getDomains: () => domainCatalog(this.store).filter(d=>readRuntimeCapabilities(this.store).domains.includes(d.id)).map(d=>({id:d.id,title:d.label})),
      getCapabilities: () => this.store.capabilities().list({ limit: 500 })
    });

    this.promptBuilder = new PromptBuilder({
      store: this.store,
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      extraSkills: [...(options.extraSkills ?? []), ...domains.skills, ...visiblePluginSkills],
      cloudSkillsLoader: options.cloudSkillsLoader,
      sharedSkills: id => this.daydream.sharedSkills(id),
      sharedMemory: (id, query) => this.daydream.sharedMemory(id, query),
      runtimeInstructions: (sessionId, turn) =>
        [coachingInstructions(this.store, coachingBotId(this.store, this.store.getSession(sessionId)), turn), this.computerUse?.instructionsForSession(sessionId) ?? '', this.connectors.instructionsForGranted(process.env)]
          .filter(Boolean)
          .join('\n\n'),
    });
    // Compact policy, stable prefix, and repeatGuard must be defined before
    // the first tool round. Invalid persisted values are repaired and logged.
    const builtin = (options.agents ?? builtinAgents).find(
      (agent) => agent.name.trim() && agent.role.trim()
    );
    assertStartupInvariants({
      store: this.store,
      normalizeCompact: (raw) =>
        normalizeCompactSettings(raw as Partial<CompactSettings> | null | undefined),
      identity: {
        agentName: builtin?.name ?? '',
        agentRole: builtin?.role ?? '',
        repoRoot: this.repoRoot
      },
      log: this.log
    });

    const collab = createRuntimeCollaborators({
      store: this.store,
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      log: this.log,
      createTaskSession: (input) => this.createTaskSession(input),
      createTeammateSession: (input) => this.createTeammateSession(input),
      runSession: (sid) => this.runSession(sid).then(() => {}),
      bindWorkspaceForTask: (tid) => this.bindWorkspaceForTask(tid),
      workspaceManager: this.workspaceManager,
      completeText: (input) =>
        typeof this.modelAdapter.completeText === 'function'
          ? this.modelAdapter.completeText(input)
          : Promise.resolve(''),
      spawnHost: () => spawnFrom(this.l5()),
      emitTrace: (sessionId, event) => this.emitTrace(sessionId, event)
    });
    this.selfHeal = collab.selfHeal;
    this.autonomousScheduler = collab.autonomousScheduler;
    this.swarmExecutor = collab.swarmExecutor;
    this.teamDagExecutor = collab.teamDagExecutor;
    this.orchestrationEngine = collab.orchestrationEngine;
    this.imageIngest = collab.imageIngest;
    this.attachmentIngest = collab.attachmentIngest;

    for (const agent of options.agents ?? builtinAgents) {
      this.store.upsertAgent(agent);
    }
    for (const agent of options.extraAgents ?? []) {
      this.store.upsertAgent(agent);
    }
    for (const agent of mergedPlugins.agents) {
      this.store.upsertAgent(agent);
    }
    const pluginAgentIds = new Set(mergedPlugins.agents.map(agent => agent.id));
    this.pendingDomainAgents = domains.agents.filter(agent => !pluginAgentIds.has(agent.id));
    this.syncEnabledDomainAgents(runtimeCapabilityCheck(this.store));

    this.secretVault = new SecretVault(this.store);
    bindSecretVault(this.secretVault);
    this.userVault = new UserVault(this.store);
    bindUserVault(this.userVault);
    bindSandboxSettingsStore(this.store);
    const toolAssembleStarted = Date.now();
    const toolServices = createRuntimeToolServices(this.l5());
    this.customToolsProvided = Boolean(options.tools);
    const baseTools = attachFileCompensation(
      options.tools ?? createBuiltinTools(toolServices, { includeDormantCapabilities: true })
    );
    let catalog: ToolContract<any>[] = [];
    const optionalExtras = assembleOptionalTools({
      routineHost: {
        store:this.store, stateDir:this.stateDir, log:this.log,
        loadRoutineSkill:(name,id)=>this.loadRoutineSkill(name,id),
        runSession:(id)=>this.runSession(id),
        isSessionRunning:(id)=>this.isSessionRunning(id),
        hasUnconfirmedEffects:(id,startedAt)=>this.connectors.software.unconfirmedForSession(id,startedAt).length>0,
        cancelSession:(id)=>this.cancelSession(id),
      },
      env: process.env,
      store: this.store,
      stateDir: this.stateDir,
      getUserVault: () => this.userVault,
      getCronStore: () => {
        if (!this.cronStore) this.cronStore = new CronJobStore(this.stateDir);
        return this.cronStore;
      },
      getCatalog: () => catalog
    });
    this.externalAgents = new ExternalAgentConnections(this.store, (id, principal) => { this.openBot(id, principal); }, this.secretVault);
    const messageAgentTool = createMessageAgentTool({
      store: this.store,
      runSession: (sessionId) => this.runSession(sessionId),
      isSessionRunning: (sessionId) => this.runningSessions.has(sessionId),
      log: this.log
    });
    const toolsWithoutPtc = [
      ...baseTools.filter(tool => tool.name !== 'history_search' && tool.name !== 'history_read'),
      ...optionalExtras,
      messageAgentTool,
      ...this.externalAgents.tools(),
      ...createHistoryTools(this.store),
      ...createRoomRetrievalTools(this.store).map(tool => withRoomRetrievalTouch(this.store, tool)),
      createSubagentHelpTool(this.store),
      ...createBotManagementTools({ store: this.store, runSession: (id) => this.runSession(id),
        isSessionRunning: (id) => this.runningSessions.has(id), cancelSession: (id) => this.cancelSession(id),
        hasUnconfirmedEffects: (id, since) => this.hasUnconfirmedEffects(id, since), log: this.log }),
      ...(options.extraTools ?? []),
      ...domains.tools
    ].map(tool => guardRuntimeCapability(this.store, tool));
    const ptcExec = createPtcExecTool({
      getAuthorizedTools: (context) =>
        toolsStoppingThisTurn(this.l5(), filterToolsForSession({
          env: process.env,
          tools: toolsWithoutPtc,
          agent: context.agent,
          session: context.session,
          settingsStore: this.store
        }).tools),
      spawnSubagent: (context, spec, signal) =>
        toolServices.spawnSubagent(
          context,
          spec.task,
          spec.role ?? spec.agent,
          {
            allowedTools: spec.allowed_tools,
            model: spec.model,
            signal,
            summaryMaxChars: spec.summaryMaxChars,
            scratchKeyFilter: scratchKeyFilterFromInherit(spec.inheritScratch)
          }
        ),
      createScratchPersist: (context) => createStoreScratchPersist(this.store, context.session.id),
      goalSettingsStore: this.store,
      runGoalVerify,
      resolveJevHooks: ({ signal }) => {
        const chain = resolveJevChain(this.store);
        if (!chainHas(chain, 'ptcDecide') || !chain) return undefined;
        return createPtcJevHooks(chain, signal);
      },
      emitTrace: (sessionId, event) => {
        void this.emitTrace(sessionId, event);
      },
      saveProgram: (sessionId, patch) => {
        this.mergeSessionMetadata(sessionId, patch);
      }
    });
    this.tools = [...toolsWithoutPtc, ptcExec];
    catalog = this.tools;
    this.tools.push(
      ...createDynMetaTools({
        getStore: (context) => tryCreateDynToolStore(this.store) ?? undefined,
        settingsStore: this.store,
        getProcessTools: () => this.tools,
        getAuthorizedTools: (context) =>
          toolsStoppingThisTurn(this.l5(), filterToolsForSession({
            env: process.env,
            tools: toolsWithoutPtc,
            agent: context.agent,
            session: context.session,
            settingsStore: this.store
          }).tools),
        spawnSubagent: (context, spec, signal) =>
          toolServices.spawnSubagent(context, spec.task, spec.role ?? spec.agent, {
            allowedTools: spec.allowed_tools,
            model: spec.model,
            signal,
            summaryMaxChars: spec.summaryMaxChars
          }),
        createScratchPersist: (context) => createStoreScratchPersist(this.store, context.session.id),
        goalSettingsStore: this.store,
        emitTrace: (sessionId, event) => {
          void this.emitTrace(sessionId, event as Omit<TraceEvent, 'ts' | 'sessionId'>);
        }
      })
    );
    this.syncExternalAiTools();
    this.skillCaptures = new SkillCaptureService({
      stateDir: this.stateDir,
      settingsStore: this.store,
      listSkills: () => this.promptBuilder.allSkills(),
      getBotId: sessionId => {
        const botId = this.store.getSession(sessionId)?.metadata?.botId;
        return typeof botId === 'string' ? botId : undefined;
      },
      validateSharing: (owner, recipients) => {
        if ([owner, ...recipients].some(id => !this.store.getBot(id))) throw new Error('Unknown Bot in sharing scope');
      },
      getEvidence: (sessionId) => captureEvidenceFromMessages(this.store.listMessages(sessionId)),
      complete: async (sessionId, input) => {
        const session = this.store.getSession(sessionId);
        if (!session) throw new NotFoundError('Session');
        const adapter = resolveSessionModelAdapter(this.store, session, process.env, this.modelAdapter);
        if (!adapter.completeText) throw new Error('The selected model does not support skill distillation');
        return adapter.completeText(input);
      },
      reloadSkills: () => this.reloadWorkspaceSkills().catch(error => {
        this.promptBuilder.invalidateSkillsCache();
        throw error;
      })
    });
    this.skillManagement = new SkillManagementService({
      stateDir: this.stateDir, captures: this.skillCaptures,
      settingsStore: this.store,
      listSkills: () => this.promptBuilder.allSkills(),
      getBotId: id => { const bot = this.store.getSession(id)?.metadata?.botId; return typeof bot === 'string' ? bot : undefined; },
      validateSharing: (owner, ids) => { if ([owner,...ids].some(id => !this.store.getBot(id))) throw new Error('Unknown Bot in sharing scope'); },
      reloadSkills: () => this.reloadWorkspaceSkills(),
      listBots: () => this.listBots().map(b=>({id:b.id,name:b.name})),
      requestKey: id => this.store.listMessages(id).filter(m => m.role === 'user').at(-1)?.id ?? '',
      authorize: (id, operation) => authorizeRuntimeSkillWrite({
        getSession: (sid) => this.store.getSession(sid),
        listMessages: (sid) => this.store.listMessages(sid),
        listBots: () => this.listBots().map((bot) => ({ id: bot.id, name: bot.name })),
        completeText: (session, input) => resolveSessionModelAdapter(this.store, session, process.env, this.modelAdapter).completeText?.(input)
      }, id, operation, process.env)
    });
    this.tools.push(createSkillManageTool(this.skillManagement));
    this.tools.push(
      createSkillProposeTool({
        captures: this.skillCaptures,
        management: this.skillManagement,
        emitTrace: (sessionId, event) => {
          void this.emitTrace(sessionId, event as Omit<TraceEvent, 'ts' | 'sessionId'>);
        }
      })
    );
    this.mcpManager = new McpManager({
      stateDir: this.stateDir,
      tools: this.tools,
      env: process.env,
      log: this.log,
      pluginMcpConfigs: () => {
        const granted = new Set(
          this.connectors.listConnectors().filter((row) => row.source === 'plugin' && row.granted).map((row) => row.id)
        );
        return pluginMcpConnectPlan(this.loadedPlugins, {
          granted: (plugin) => granted.has(pluginConnectorId(plugin.manifest.id)),
          repoRoot: this.repoRoot,
          repoTrusted: isRepoTrusted(this.stateDir, this.repoRoot)
        });
      }
    });
    this.connectors.setMcpInvoker(async (name, args, ctx) => {
      await this.mcpManager.ensureLoaded(ctx.session.id);
      const tool = this.tools.find((candidate) => candidate.name === name && (name === 'mcp_invoke' || name.startsWith('mcp_')));
      if (!tool) return { ok: false, content: 'MCP tool is unavailable: ' + name };
      return tool.execute(ctx, args);
    });
    this.rooms = new BotRoomService({ store: this.store,
      createChatSession: (input) => this.createChatSession(input),
      runSession: (id, options) => this.runSession(id, options), cancelSession: (id) => this.cancelSession(id),
      isSessionRunning: (id) => this.runningSessions.has(id),
      hasUnconfirmedEffects: (id, since) => this.hasUnconfirmedEffects(id, since) });
    this.tools.push(...createFactoryTools(this.store, this.rooms, this.factoryToolService()));
    this.tools.push(...createProductAdminTools({
      store: this.store,
      facade: sessionFacadeFrom(this.l5()),
      rooms: this.rooms,
      toolNames: () => this.tools.map((tool) => tool.name),
      skillNames: async () => (await this.listSkills()).map((skill) => skill.name),
      createTeamPlan: (input) => this.createTeamPlan(input),
      startTeamPlan: (id) => this.startTeamPlan(id),
      resumeTeamPlan: (id) => this.resumeTeamPlan(id),
      startSwarmRun: (id, tasks) => this.startSwarmRun(id, tasks),
      cancelSession: (id) => this.cancelSession(id),
      deleteSession: (id) => this.deleteSession(id)
    }));
    this.tools.push(createGoalCheckpointTool(this.store));
    this.tools.push(wakeGoalStackTool(createGoalStackTool({ store: this.store, cancelSession: id => this.cancelSession(id) }), () => this.scheduleRunningGoalTick()));
    this.tools.push(createWaitForTool(this.store));
    this.tools.push(createGoalSelfHealTool({store:this.store,selfHeal:this.selfHeal}));
    this.tools.push(createGoalFactoryDevelopmentTool(this.goalSpecialtyHost()));
    this.tools.push(createRuntimeGoalDispatchTool({
      store: this.store, goalHost: this.goalRuntimeHost(), deps: () => toolLoopDepsFrom(this.l5()),
      filePolicy: () => this.mergedFilePolicy(),
      authorizedTools: (context,request) => {
        const kind=request?.workKind ?? goalWorkKind(request?.task ?? '');
        const taskRunMode=kind==='research'?'deep_research':kind==='browser'?'browser':kind==='computer'?'computer':kind==='batch'||request?.preferredStrategy==='ptc'?'dynamic_workflow':'auto';
        const session=request?{...context.session,metadata:{...context.session.metadata,taskRunMode,orchestrationEngine:taskRunMode==='dynamic_workflow'?'ptc':'legacy'}}:context.session;
        const executionTools=this.toolsForGoal(context.agent,session);
        // Execution profiles constrain workers, not the Bot's ability to dispatch those workers.
        const coordinator={...context.session,metadata:{...context.session.metadata,taskRunMode:'auto',orchestrationEngine:'legacy'}};
        const controls=new Set(['spawn_subagent','bot_delegate','lab_team_plan_create','lab_team_plan_start','lab_swarm_run_create','lab_swarm_run_start']);
        const controlTools=this.toolsForGoal(context.agent,coordinator).filter(tool=>controls.has(tool.name));
        return [...new Map([...executionTools,...controlTools].map(tool=>[tool.name,tool])).values()];
      },
      runWorker: async (context, request) => {
        const scope=goalScope(this.store,context.session);
        if(!scope)return {status:'blocked',content:'Goal scope is unavailable'};
        const goal=scope.service.get(scope.botId,request.goalId);
        const execution=scope.service.executions(scope.botId,request.goalId).find(item=>item.id===request.executionId);
        if(!goal||goal.status!=='running'||goal.activeExecutionId!==execution?.id||goal.revision!==request.revision||!execution||execution.status!=='running'||execution.goalRevision!==request.revision||execution.sessionId!==context.session.id||execution.leaseUntil<=Date.now())return {status:'blocked',content:'Goal execution changed before worker creation'};
        const workerAgentId = request.role ?? context.agent.id;
        const workerAgent = this.store.getAgent(workerAgentId);
        if (!workerAgent) return {status:'blocked',content:`Specialist ${workerAgentId} is unavailable`};
        const child = this.createGoalWorkerSession(context, request, scope, goal, execution, workerAgentId, workerAgent);
        this.emitTrace(context.session.id, childSessionTrace(child.id, 'bot-goal-worker'));
        void this.runSession(child.id).catch(error=>this.log.warn('Goal worker failed',{sessionId:child.id,error:String(error)}));
        return {status:'waiting',reference:`session:${child.id}`,content:'Isolated execution started; await and verify its result.'};
      }
    }));
    this.interviewBotId = ensureInterviewBot(sessionFacadeFrom(this.l5())).id;
    syncBotAgentSpecs(this.store);
    this.computerUse = new LcuComputerUseProvider({
      clientFactory: options.computerUseClientFactory,
      enabled: () => readLcuSettings(this.store).enabled,
      command: () => readLcuSettings(this.store).command,
      saveImage: async (sessionId, image) => {
        if (!image.data || !image.mimeType) throw new Error('LCU returned an incomplete image');
        const asset = await this.ingestImageBase64(sessionId, { dataBase64: image.data, mimeType: image.mimeType });
        return { type: 'image', assetId: asset.id, mimeType: asset.mimeType, alt: 'LCU desktop observation' };
      },
      requestApproval: createLcuApprovalHandler(this.store, lcuGrantPolicy(new SourceLedger(this.store))),
    });
    this.tools.push(...createAppControlTools({
      enabled: () => readAppControlSettings(this.store).enabled,
      approvals: this.store
    }));
    logStartupPhase(undefined, { phase: 'tool_assemble', scope: 'boot', durationMs: Date.now() - toolAssembleStarted });
    this.libraryIndex = new LibraryIndexWatcher(this.store);
    this.refreshLibraryIndex();
  }

  private createGoalWorkerSession(
    context: { session: SessionRecord },
    request: { goalId: string; revision: number; executionId: string; task: string; taskMode: string; strategy?: string },
    scope: { botId: string; sessionId: string },
    goal: { sourceMessageId?: string; desiredTaskMode?: string },
    execution: { fence: number },
    workerAgentId: string,
    workerAgent: AgentSpec
  ): SessionRecord {
    const copiedFiles: string[] = [];
    try {
      return this.store.transaction(() => {
        const child = this.store.createSession({
          title: request.task.slice(0, 100),
          mode: 'subagent',
          agentId: workerAgentId,
          parentSessionId: context.session.id,
          background: true,
          metadata: {
            ...inheritBotAllowlists(context.session.metadata, { agentAllowedTools: workerAgent.allowedTools }),
            ...inheritModelOverride(context.session.metadata),
            ...inheritBotIdentityMetadata(context.session, this.store),
            ...inheritForkRetrievalMetadata(context.session.metadata),
            permissionMode: childPermissionMode(context.session.metadata),
            botId: scope.botId,
            botGoalId: request.goalId,
            botGoalScopeSessionId: scope.sessionId,
            botGoalWorker: true,
            botGoalWorkerRevision: request.revision,
            botGoalWorkerExecutionId: request.executionId,
            botGoalWorkerFence: execution.fence,
            taskRunMode: workerTaskRunMode(goal, request.taskMode),
            ...(request.strategy === 'ptc' ? { orchestrationEngine: 'ptc' } : {})
          }
        });
        const triggerParts = resolveGoalTriggerParts(
          this.store,
          context.session.id,
          goal.sourceMessageId,
          scope.sessionId
        );
        const opening = forkOpeningMessage({
          store: this.store,
          parentSessionId: context.session.id,
          childSessionId: child.id,
          taskText: request.task,
          triggerParts,
          copiedFiles
        });
        this.store.appendMessage(child.id, 'user', opening);
        this.store.enqueueSteer(
          child.id,
          '[goal worker] You are the isolated executor already launched for this objective. The parent has fulfilled the request to delegate to an independent subtask. Perform the concrete deliverable and verify it yourself; do not delegate the same objective again. Preserve every artifact, constraint and completion condition in the task.',
          { role: 'system', key: 'goal-worker-role' }
        );
        return child;
      });
    } catch (err) {
      cleanupForkCopiedFiles(copiedFiles);
      throw err;
    }
  }

  /** Drop a not-yet-started index so shutdown cannot scan after the store closes. */
  private cancelLibraryIndexKick(): void {
    if (!this.libraryIndexKick) return;
    clearImmediate(this.libraryIndexKick);
    this.libraryIndexKick = undefined;
  }

  /**
   * Reindex saved knowledge folders and watch them.
   * Returns before any directory is walked so a settings save and process
   * startup can answer requests while the index continues in the background.
   */
  refreshLibraryIndex(): void {
    const watcher = this.libraryIndex;
    if (!watcher || this.libraryIndexKick) return;
    this.libraryIndexKick = setImmediate(() => {
      this.libraryIndexKick = undefined;
      if (this.libraryIndex !== watcher) return;
      void watcher.start().catch((error: unknown) => {
        this.log.warn('library index refresh failed', {
          error: error instanceof Error ? error.message : String(error)
        });
      });
    });
    this.libraryIndexKick.unref();
  }

  /** Tick due cron jobs: append prompt to owning session and enqueue a run. */
  async tickCronJobs(): Promise<number> {
    if (this.desktopUpdateSuspended) return 0;
    return tickCronJobsFn(schedulerFrom(this.l5()));
  }

  private sessionControlHost() {
    return {
      store: this.store,
      sessionAbortControllers: this.sessionAbortControllers,
      backgroundJobAborts: this.backgroundJobAborts,
      emitTrace: (id: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>) => this.emitTrace(id, event)
    };
  }

  /** Abort in-flight model/tool work for a session (best-effort). Closes any open tool wave. */
  isSessionRunning(sessionId: string): boolean {
    return this.runningSessions.has(sessionId);
  }

  /** Process-local ownership excludes orphaned durable jobs after a restart. */
  isBackgroundJobRunning(jobId: string): boolean {
    const controller = this.backgroundJobAborts.get(jobId);
    return Boolean(controller && !controller.signal.aborted);
  }

  private liveBackgroundJobIds(): ReadonlySet<string> {
    const live = new Set<string>();
    for (const jobId of this.backgroundJobAborts.keys()) {
      if (this.isBackgroundJobRunning(jobId)) live.add(jobId);
    }
    return live;
  }

  hasUnconfirmedEffects(sessionId: string, startedAt: string): boolean {
    return this.connectors.software.unconfirmedForSession(sessionId, startedAt).length > 0;
  }

  /** Human-driven replace/amend of a stack goal; a new revision stops the superseded workers. */
  reviseBotGoal(botId: string, sessionId: string, goalRef: string, change: { kind: 'replace' | 'amend'; text: string }): BotGoal {
    const session = this.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    const service = new BotGoalService(this.store, Date.now, sessionId);
    const before = service.get(botId, goalRef);
    if (!before) throw new Error('Goal not found in the current task stack');
    const text = change.text.trim();
    if (!text) throw new Error('Goal text is required');
    const goal = change.kind === 'replace'
      ? service.replace(botId, before.id, text, workspaceResources(session, text))
      : service.amend(botId, before.id, text);
    if (goal.revision !== before.revision) stopSupersededGoalWorkers(this.store, service, goal, id => this.cancelSession(id));
    return goal;
  }

  cancelSession(sessionId: string, options?: { expectedWriterRunId?: string }): void {
    this.store.transaction(() => {
      if (options?.expectedWriterRunId !== undefined && !this.store.isWriterCurrent(sessionId, options.expectedWriterRunId)) {
        this.emitTrace(sessionId, { kind: 'stale_writer_rejected', payload: { expectedWriterRunId: options.expectedWriterRunId } });
        return;
      }
      blockHumanContinuations(this.store, sessionId);
      cancelSessionFn(this.sessionControlHost(), sessionId, options?.expectedWriterRunId);
    });
  }

  /**
   * Abort every live session and every background job.
   * When `allowedSessionIds` is set, only those sessions (and their jobs) stop.
   * Does not close the database or tear down MCP.
   */
  cancelAllSessions(allowedSessionIds?: ReadonlySet<string>): { sessionIds: string[] } {
    return cancelAllSessionsFn(this.sessionControlHost(), allowedSessionIds);
  }

  availableTools() {
    this.syncExternalAiTools();
    const enabled = runtimeCapabilityCheck(this.store);
    return this.tools.filter(tool => enabled('tools', tool.name));
  }

  getEditionProfile(): ResolvedEditionProfile {
    return resolveEditionProfile(this.store);
  }

  setEditionProfile(patch: Record<string, unknown>): ResolvedEditionProfile {
    return writeEditionProfile(this.store, patch);
  }

  listAgents(): AgentSpec[] {
    const enabled = runtimeCapabilityCheck(this.store);
    this.syncEnabledDomainAgents(enabled);
    return this.store.listAgents().filter(agent => enabled('agents', agent.id));
  }

  updateRuntimeCapabilities(patch: Record<string, unknown>): void {
    this.mountDomainAgents(() => {
      writeRuntimeCapabilities(this.store, patch);
      return this.enabledPendingDomainAgents(runtimeCapabilityCheck(this.store));
    });
  }

  private enabledPendingDomainAgents(enabled: ReturnType<typeof runtimeCapabilityCheck>): AgentSpec[] {
    return this.pendingDomainAgents.filter(agent => enabled('agents', agent.id));
  }

  private syncEnabledDomainAgents(enabled: ReturnType<typeof runtimeCapabilityCheck>): void {
    const agents = this.enabledPendingDomainAgents(enabled);
    if (agents.length > 0) this.mountDomainAgents(() => agents);
  }

  private mountDomainAgents(select: () => AgentSpec[]): void {
    const mounted = this.store.transaction(() => {
      const agents = select();
      for (const agent of agents) this.store.upsertAgent(agent);
      return agents;
    });
    // Keep persisted personas available for existing sessions when a pack is disabled.
    this.pendingDomainAgents = this.pendingDomainAgents.filter(agent => !mounted.includes(agent));
  }

  /**
   * Upsert 当前包内的内置 Agent 列表（幂等）。升级后若 SQLite 里缺新 id，调一次即可补齐；
   * daemon 在 GET /api/agents 前会调用，避免只编了 apps/daemon、未重编 core 时长期缺条目。
   */
  ensureBuiltinAgentsSynced(): void {
    for (const agent of builtinAgents) {
      this.store.upsertAgent(agent);
    }
  }

  /** Re-scan repo skills/ 与 ~/.agents 下的 SKILL.md（合并；同名时 ~/.agents 覆盖）。 */
  reloadWorkspaceSkills(): Promise<SkillSpec[]> {
    this.promptBuilder.invalidateSkillsCache();
    this.filePolicyCache = null;
    return this.promptBuilder.allSkills();
  }

  /** 列出当前加载的所有技能（用于 HTTP /api/skills 展示）。 */
  listSkills(): Promise<SkillSpec[]> {
    return this.promptBuilder.allSkills();
  }

  /**
   * Process-local monotonic version of mutable state. Daemon emits this as
   * `ETag: W/"<n>"` on poll-friendly list endpoints so the web-console can
   * short-circuit unchanged refreshes with HTTP 304.
   */
  getStateVersion(): number {
    return this.store.stateVersion;
  }

  listSessions(): SessionRecord[] {
    return this.store.listSessions();
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.store.getSession(sessionId);
  }

  private abortSessionUploads(sessionId: string): void {
    const set = this.activeUploadControllers.get(sessionId);
    if (!set) return;
    for (const ctrl of set) ctrl.abort();
    this.activeUploadControllers.delete(sessionId);
  }

  private async trackSessionUpload<T>(
    sessionId: string,
    externalSignal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
    if (externalSignal?.aborted) ctrl.abort(externalSignal.reason);
    else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    let set = this.activeUploadControllers.get(sessionId);
    if (!set) {
      set = new Set();
      this.activeUploadControllers.set(sessionId, set);
    }
    set.add(ctrl);
    try {
      return await run(ctrl.signal);
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      set.delete(ctrl);
      if (set.size === 0 && this.activeUploadControllers.get(sessionId) === set) {
        this.activeUploadControllers.delete(sessionId);
      }
    }
  }

  deleteSession(sessionId: string): boolean {
    this.abortSessionUploads(sessionId);
    try {
      this.cancelSession(sessionId);
    } catch {
      /* idle / already gone */
    }
    const ownedImages = this.store.listImageAssetsForSession(sessionId).map((a) => a.localRelPath);
    const deleted = this.store.deleteSession(sessionId);
    if (deleted) {
      removeSessionFiles(this.stateDir, sessionId, retainedSessionImagePaths(this.store, sessionId));
      const deadInherited = unreferencedInheritedImagePaths(this.store, sessionId, ownedImages);
      if (deadInherited.length) removeUnreferencedImageFiles(this.stateDir, deadInherited);
    }
    this.promptBuilder.evictSession(sessionId);
    return deleted;
  }

  deleteSessions(sessionIds: string[]): { deleted: string[]; missing: string[] } {
    const deleted: string[] = [];
    const missing: string[] = [];
    for (const id of sessionIds) {
      if (this.deleteSession(id)) deleted.push(id);
      else missing.push(id);
    }
    return { deleted, missing };
  }

  getSessionMessages(sessionId: string): SessionMessage[] {
    return this.store.listMessages(sessionId);
  }

  /** Stored prepared views, oldest first. Read-only. */
  listContextSnapshots(sessionId: string): ContextSnapshot[] {
    const session = this.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    flushPreparedContextSnapshots(this.store, sessionId);
    return this.store.listContextSnapshots(sessionId);
  }

  /** Read-only prepared model context. Does not compact, claim inbox, or persist a summary. */
  previewContextStack(sessionId: string) {
    return previewSessionContextStack(
      {
        store: this.store,
        repoRoot: this.repoRoot,
        stateDir: this.stateDir,
        tools: this.tools,
        promptBuilder: this.promptBuilder,
        modelAdapter: this.modelAdapter,
        turnShapeBySession: this.turnShapeBySession,
        syncConnectorTools: () => this.syncConnectorTools(),
        env: process.env
      },
      sessionId
    );
  }

  /** Shallow-merge keys into session.metadata (daemon PATCH / UI toggles). */
  mergeSessionMetadata(sessionId: string, patch: Record<string, unknown>): SessionRecord {
    return mergeSessionMetadataFn(this.store, sessionId, patch);
  }

  /** Current effective permission mode for a session. */
  getPermissionMode(sessionId: string): PermissionMode {
    return getPermissionModeFn(this.store, sessionId);
  }

  /**
   * Set or shift session permissionMode (Lab temporary elevate/demote).
   * Returns previous + next mode with human-readable descriptions.
   */
  setPermissionMode(
    sessionId: string,
    input: { mode?: PermissionMode | string; shift?: 'elevate' | 'demote' }
  ): {
    sessionId: string;
    previous: PermissionMode;
    mode: PermissionMode;
    description: string;
  } {
    return setPermissionModeFn(this.store, sessionId, input);
  }

  registerKernelHooks(listener: KernelHookListener): () => void {
    return subscribeKernelHooks(this.hooks, listener);
  }

  registerExtension(ext: ExtensionSpec): void {
    this.extensionRegistry.register(ext);
    this.extensionsRegistered = true;
  }

  listExtensions(): Array<{ id: string; name?: string; phases: string[] }> {
    return this.extensionRegistry.list();
  }

  runDoctorCheck(): DoctorReport {
    return runDoctor({
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      store: this.store,
      secretVault: this.secretVault
    });
  }

  /** GET /health only — never POST /exec. */
  async runDoctorCheckAsync(): Promise<DoctorReport> {
    const cf = resolveCloudflareComputer(this.store, process.env, this.secretVault);
    const tok = resolveCloudflareComputerToken(cf, this.secretVault, process.env);
    const cloudflareProbe = cf.endpoint
      ? await probeCloudflareComputerHealth({
          endpoint: cf.endpoint,
          token: tok.token,
          timeoutMs: 800
        })
      : undefined;
    return runDoctor({
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      store: this.store,
      secretVault: this.secretVault,
      cloudflareProbe
    });
  }

  formatDoctorCheck(): string {
    return formatDoctorReport(this.runDoctorCheck());
  }

  listTasks(status?: TaskRecord['status']): TaskRecord[] {
    return this.store.listTasks(status ? { status } : undefined);
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.store.getTask(taskId);
  }

  getTaskEvents(taskId: string) {
    return this.store.listEvents(taskId);
  }

  listApprovals(status?: ApprovalRecord['status']): ApprovalRecord[] {
    return this.store.listApprovals(status ? { status } : undefined);
  }

  listWorkspaces() {
    return this.store.listWorkspaces();
  }

  listBackgroundJobs(sessionId?: string) {
    return this.store.listBackgroundJobs(sessionId);
  }

  listMailbox(agentId: string, onlyPending = false): MailRecord[] {
    return this.store.listMailbox(agentId, onlyPending);
  }

  listAllMailbox(limit?: number): MailRecord[] {
    return this.store.listAllMailbox({ limit });
  }

  /** Pending inter-agent mail grouped by recipient agent id (dashboards / team-overview). */
  countPendingMailboxByRecipient(): { total: number; byRecipientAgentId: Record<string, number> } {
    return this.store.countPendingMailboxByRecipient();
  }

  async listTracePage(sessionId: string, limit?: number): Promise<SessionTracePage> {
    // Trace emission remains non-blocking for model/tool execution. Readers must
    // nevertheless see the writes that were already emitted when they asked.
    await Promise.all(this.pendingTraceWrites.get(sessionId) ?? []);
    return readSessionTracePage(this.stateDir, sessionId, limit ?? 500);
  }

  async listTraceEvents(sessionId: string, limit?: number): Promise<TraceEvent[]> {
    return (await this.listTracePage(sessionId, limit)).events;
  }

  createChatSession(input: {
    title?: string;
    message?: string;
    imageAssetIds?: string[];
    attachmentIds?: string[];
    contextSources?: unknown;
    agentId?: string;
    background?: boolean;
    metadata?: Record<string, unknown>;
  }): SessionRecord {
    assertFreshSessionAttachments(input);
    const session = createChatSessionFn(sessionFacadeFrom(this.l5()), {
      ...input,
      message: undefined,
      imageAssetIds: undefined
    });
    const sources = normalizeContextSources(input.contextSources);
    if (input.message?.trim() || sources.length) {
      return this.sendUserMessage(session.id, input.message ?? '', {...input, contextSources: sources});
    }
    return session;
  }

  createTaskSession(input: {
    title: string;
    description?: string;
    message?: string;
    imageAssetIds?: string[];
    attachmentIds?: string[];
    contextSources?: unknown;
    agentId?: string;
    blockedBy?: string[];
    background?: boolean;
    metadata?: Record<string, unknown>;
  }): { task: TaskRecord; session: SessionRecord } {
    assertFreshSessionAttachments(input);
    const sources = normalizeContextSources(input.contextSources);
    const hasAtt = sources.length > 0;
    const result = createTaskSessionFn(sessionFacadeFrom(this.l5()), {
      ...input,
      message: hasAtt ? undefined : input.message,
      imageAssetIds: hasAtt ? undefined : input.imageAssetIds
    });
    if (!hasAtt) return result;
    this.sendUserMessage(result.session.id, input.message ?? '', {...input, contextSources: sources});
    return { task: result.task, session: this.store.getSession(result.session.id) ?? result.session };
  }

  createTeammateSession(input: {
    name: string;
    role: string;
    prompt: string;
    taskId?: string;
    parentSessionId?: string;
    background?: boolean;
    metadata?: Record<string, unknown>;
  }): SessionRecord {
    return createTeammateSessionFn(sessionFacadeFrom(this.l5()), input);
  }

  listBots(opts?: ListBotsOptions): BotRecord[] {
    return listBotsFn(this.store, opts);
  }

  getBot(id: string): BotRecord {
    return getBotFn(this.store, id);
  }

  createBot(input: CreateBotInput): BotRecord {
    return createBotFn(sessionFacadeFrom(this.l5()), input);
  }

  updateBot(
    id: string,
    patch: UpdateBotInput,
    opts?: { skillCatalog?: readonly { name: string }[] }
  ): BotRecord {
    return updateBotFn(sessionFacadeFrom(this.l5()), id, patch, {
      toolCatalog: this.tools,
      dynToolNames: patch.allowedTools !== undefined ? this.listBotDynToolNames(id) : undefined,
      skillCatalog: opts?.skillCatalog,
      modelOptions: pickerOptions(readModelCatalog(this.store), process.env)
    });
  }

  /** Stored policy warnings for a bot, checked against the live tool catalog and saved dynamic tools. */
  getBotPolicyWarnings(id: string): BotPolicyWarning[] {
    const bot = this.store.getBot(id);
    if (!bot) return [];
    const dyn = tryCreateDynToolStore(this.store);
    return botPolicyWarningsFn(this.store.getSession(bot.canonicalSessionId)?.metadata, {
      registeredToolNames: this.tools.map((tool) => tool.name),
      dynToolNames: dyn
        ? dyn
            .list({ sessionId: bot.canonicalSessionId })
            .filter((record) => record.status !== 'retired')
            .map((record) => record.name)
        : undefined
    });
  }

  private listBotDynToolNames(id: string): string[] {
    const bot = this.store.getBot(id);
    const dyn = tryCreateDynToolStore(this.store);
    if (!bot || !dyn) return [];
    return dyn.list({ sessionId: bot.canonicalSessionId }).map((record) => record.name);
  }

  openBot(id: string, opts?: { userId?: string; tenantId?: string }): OpenBotResult {
    return openBotFn(sessionFacadeFrom(this.l5()), id, opts);
  }

  /**
   * Forever-chat command on a Bot's canonical session.
   * Returns null when the text is not `/new`, `/stop`, or `/model`, or the session is not that chat.
   */
  handleBotChatCommand(sessionId: string, text: string): Promise<BotChatCommandResult | null> {
    return applyBotChatCommand(
      {
        getSession: (id) => this.getSession(id),
        appendSystemNote: (id, note) => {
          this.store.appendMessage(id, 'system', [{ type: 'text', text: note }]);
        },
        cancelSession: (id) => this.cancelSession(id),
        updateBot: (id, patch) => {
          this.updateBot(id, patch);
        },
        modelOptions: () =>
          pickerOptions(readModelCatalog(this.store), process.env).map((option) => ({
            providerId: option.providerId,
            modelId: option.modelId,
            source: option.source
          })),
        // A short chat still folds into one summary: keep only the last two messages verbatim.
        compactSession: (id) => this.compactCanonicalSession(id, { keepRecent: 2 })
      },
      sessionId,
      text
    );
  }

  private async compactCanonicalSession(
    sessionId: string,
    opts?: { keepRecent?: number }
  ): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new NotFoundError('Session', sessionId);
    const agent = this.store.getAgent(session.agentId);
    if (!agent) throw new NotFoundError('Agent', session.agentId);
    // An in-flight background summary (in this process or another runtime sharing the SQLite DB)
    // would otherwise fight `/new` for the lease and the source range.
    await cancelBotSummary(this.store, sessionId);
    const lease = preemptSummaryLease(this.store, sessionId);
    try {
      return await autoCompactSession(
        compactFrom(this.l5()),
        { repoRoot: this.repoRoot, stateDir: this.stateDir, session, agent },
        {
          force: true,
          summaryTimeoutMs: BOT_COMPRESSION_TIMEOUT_MS,
          keepRecent: opts?.keepRecent,
          summaryIsCurrent: () => summaryLeaseCurrent(this.store, sessionId, lease),
          renewSummaryLease: () => renewSummaryLease(this.store, sessionId, lease)
        }
      );
    } finally {
      try { releaseSummaryLease(this.store, sessionId, lease); } catch { /* Store may have closed. */ }
    }
  }

  findBotBySessionId(sessionId: string): BotRecord | undefined {
    return this.store.getBotByCanonicalSessionId(sessionId);
  }

  listCronJobs(filter?: ListCronJobsFilter): CronJobRecord[] {
    return listCronJobsFn(cronFacadeFrom(this.l5()), filter);
  }

  getCronJob(id: string): CronJobRecord {
    return getCronJobFn(cronFacadeFrom(this.l5()), id);
  }

  createCronJob(input: CreateCronJobInput): CronJobRecord {
    return createCronJobFn(cronFacadeFrom(this.l5()), input);
  }

  updateCronJob(id: string, patch: UpdateCronJobInput): CronJobRecord {
    return updateCronJobFn(cronFacadeFrom(this.l5()), id, patch);
  }

  deleteCronJob(id: string): void {
    deleteCronJobFn(cronFacadeFrom(this.l5()), id);
  }

  sendUserMessage(
    sessionId: string,
    message: string,
    options?: {
      imageAssetIds?: string[];
      attachmentIds?: string[];
      contextSources?: unknown;
      autoRun?: boolean;
      replyTo?: string | MessageReplyTo;
    }
  ): SessionRecord {
    const extra = this.attachmentIngest.expandForMessage(sessionId, options?.attachmentIds);
    const imageAssetIds = [...new Set([...(options?.imageAssetIds ?? []), ...extra.imageAssetIds])];
    for (const id of imageAssetIds) {
      if (this.store.getImageAsset(id)?.sessionId !== sessionId) throw new ValidationError('Image unavailable in this session');
    }
    const append = () => {
      const session = sendUserMessageFn(sessionFacadeFrom(this.l5()), sessionId, message, {
        imageAssetIds,
        attachmentRefs: extra.refs,
        replyTo: options?.replyTo,
        contextSources: options?.contextSources
      });
      if (options?.autoRun) requestHumanRun(this.store, sessionId);
      return session;
    };
    return options?.autoRun ? withHumanContinuationAdmission(this.store, sessionId, append) : append();
  }

  attachmentContext(sessionId: string, ids: string[]): import('@ppeng/api-types').TextPart[] {
    if (!ids.length) return [];
    const { refs } = this.attachmentIngest.expandForMessage(sessionId, ids);
    return [{type: 'text', text: '', attachmentRefs: refs}];
  }

  /** Steer context for attachments and image assets (images become same-session ready attachments). */
  steerAssetContext(
    sessionId: string,
    input: { attachmentIds?: string[]; imageAssetIds?: string[] }
  ): import('@ppeng/api-types').TextPart[] {
    const images = this.imageIngest.imageAttachmentIds(sessionId, input.imageAssetIds ?? []);
    return this.attachmentContext(sessionId, [...(input.attachmentIds ?? []), ...images]);
  }

  admitHumanSteer(sessionId: string, text: string, opts?: AdmitHumanSteerOptions): HumanSteerAdmission {
    const session = this.store.getSession(sessionId);
    if (!sessionAcceptsGoalControl(session, opts)) return { route: 'steer', ack: this.enqueueSteer(sessionId, text, opts) };
    const scope = goalScope(this.store, session);
    if (!scope) return { route: 'steer', ack: this.enqueueSteer(sessionId, text, opts) };
    const duplicate = readRunningGoalControlReceipt(this.store, sessionId, opts?.clientRequestId);
    if (duplicate) return { route: 'goal_control', receipt: duplicate };
    const classified = classifyRunningHumanMessage(text, scope.service.list(scope.botId), foregroundGoal(this.store, session)?.id);
    if (classified.route === 'steer') return { route: 'steer', ack: this.enqueueSteer(sessionId, classified.text, opts) };

    const options = opts?.replyTo ? { ...opts, replyTo: this.store.validateMessageQuote(sessionId, 'user', opts.replyTo) } : opts;
    return this.applyHumanGoalControl(session, { ...classified, text, options });
  }

  private confirmRetargetSteer(session: SessionRecord, receipt: { retarget?: RetargetShape }): void {
    const retarget = liveRetarget(receipt);
    if (retarget) this.deliverSupervisorDirective(session, retarget);
    else if (sessionHasPendingSteer(this.store, session)) this.scheduleRunningGoalTick();
  }

  private deliverSupervisorDirective(session: SessionRecord, retarget: LiveRetarget): void {
    this.enqueueSteer(retarget.childSessionId, `[supervisor directive] ${retarget.text}`, {
      role: 'system',
      key: `goal-steer:${retarget.goalId}:${retarget.revision}:${retarget.nonce}`
    });
    writeSteerNote(this.store, session.id, retarget.nonce);
    this.scheduleRunningGoalTick();
  }

  private applyHumanGoalControl(session: SessionRecord, input: Parameters<typeof applyRunningGoalControl>[2]): HumanSteerAdmission {
    const receipt = applyRunningGoalControl({
      ...this.goalRuntimeHost(),
      publishSessionView: id => this.publishSessionView(id),
      scheduleHumanContinuations: () => this.scheduleHumanContinuations(),
      scheduleGoalTick: () => this.scheduleRunningGoalTick()
    }, session, input);
    this.confirmRetargetSteer(session, receipt as { retarget?: RetargetShape });
    if (receipt.duplicate || !input.residualSteerText) return { route: 'goal_control', receipt };
    const residualAck = this.enqueueSteer(session.id, input.residualSteerText, input.options);
    return { route: 'goal_control', receipt, residualAck };
  }

  private scheduleRunningGoalTick(): void {
    setImmediate(() => {
      if (!this.store.db.isOpen || !this.ownsRuntimeLock || this.desktopUpdateSuspended) return;
      void tickBotGoals(this.goalRuntimeHost()).catch(error => this.log.warn('Goal control scheduler failed', { error: String(error) }));
    });
  }

  enqueueSteer(sessionId: string, text: string, opts?: EnqueueSteerOptions): SteerAck {
    if (opts?.replyTo) {
      if (opts.steerMode === 'subagent') throw new ValidationError('Quoted steering must target the current conversation');
      opts = { ...opts, replyTo: this.store.validateMessageQuote(sessionId, opts.role ?? 'user', opts.replyTo) };
    }
    const admit = () => {
      const ack = enqueueSteerFn(this.store, sessionId, text, opts);
      if (ack.status !== 'not_submitted' && opts?.steerMode !== 'subagent') {
        requestSteerContinuation(this.store, sessionId, ack.item);
        if (ack.item.target === 'next-step') {
          if (ack.item.key) this.store.hideByKey(sessionId, ack.item.key);
          this.store.appendMessage(sessionId, ack.item.role,
            [{ type: 'text', text: ack.item.text }, ...(ack.item.contextParts ?? [])],
            { key: ack.item.key, replyTo: ack.item.replyTo });
        }
      }
      return ack;
    };
    const session = this.store.getSession(sessionId);
    const policy = resolveSteerInterruptPolicy({ option: opts?.interruptPolicy, sessionMetadata: session?.metadata, store: this.store });
    const decision = decideSteerAdmission({ session, text, interruptPolicy: policy });
    const ack = opts?.steerMode === 'subagent' || !decision.admit
      ? admit()
      : withHumanContinuationAdmission(this.store, sessionId, admit);
    if (ack.status !== 'not_submitted' && opts?.steerMode === 'subagent') {
      this.startSteeringSubagent(sessionId, text, opts.subagentRole, ack.item.id, opts.contextParts);
      // SubAgent is a parallel child — do not also drain the same text as a parent steer.
      this.store.removeUnclaimedInbox(sessionId, ack.item.id);
    }
    if (ack.status !== 'not_submitted' && opts?.steerMode !== 'subagent') {
      if (ack.item.target === 'next-step' && ack.item.role === 'user') {
        steerRunningTools({ owner: this.store, sessionId, text: ack.item.text,
          messages: this.store.foldMessages(sessionId),
          model: () => resolveSessionModelAdapter(this.store, this.store.getSession(sessionId)!, process.env, this.modelAdapter),
          trace: event => { void this.emitTrace(sessionId, event as Parameters<RawAgentRuntime['emitTrace']>[1]); } });
      }
      this.publishSessionView(sessionId);
      this.scheduleHumanContinuations();
    }
    return ack;
  }

  updateSteerItem(sessionId: string, itemId: string, text: string) {
    const next = text.trim();
    if (!next) throw new ValidationError('Missing steer text');
    return this.store.transaction(() => {
      const item = this.store.updateUnclaimedInbox(sessionId, itemId, next);
      if (!item) throw new NotFoundError('Steer', itemId);
      requestSteerContinuation(this.store, sessionId, item);
      invalidateSteerToolDecision(this.store, sessionId);
      if (item.target === 'next-step') {
        if (item.key) this.store.hideByKey(sessionId, item.key);
        this.store.appendMessage(sessionId, item.role,
          [{ type: 'text', text: item.text }, ...(item.contextParts ?? [])],
          { key: item.key, replyTo: item.replyTo });
      }
      return item;
    });
  }

  dropSteerItem(sessionId: string, itemId: string): boolean {
    return this.store.transaction(() => {
      const item = this.store.getUnclaimedInbox(sessionId, itemId);
      const removed = this.store.removeUnclaimedInbox(sessionId, itemId);
      if (removed) {
        dropHumanSteerContinuation(this.store, sessionId, itemId);
        invalidateSteerToolDecision(this.store, sessionId);
        if (item?.target === 'next-step' && item.key) this.store.hideByKey(sessionId, item.key);
      }
      return removed;
    });
  }

  /** Spawn a queued inbox item as a steering subagent and drop it from the parent inbox. */
  promoteSteerToSubagent(sessionId: string, itemId: string, role?: string) {
    const item = this.store.getUnclaimedInbox(sessionId, itemId);
    if (!item) throw new NotFoundError('Steer', itemId);
    if (item.replyTo) throw new ValidationError('Quoted steering must target the current conversation');
    const spawned = this.startSteeringSubagent(sessionId, item.text, role, item.id, item.contextParts);
    this.store.removeUnclaimedInbox(sessionId, itemId);
    dropHumanSteerContinuation(this.store, sessionId, itemId);
    return { spawned: true as const, childSessionId: spawned?.sessionId, item };
  }

  startSteeringSubagent(
    parentSessionId: string,
    prompt: string,
    role?: string,
    steerId?: string,
    contextParts?: MessagePart[]
  ): { sessionId: string } | undefined {
    const parent = this.store.getSession(parentSessionId);
    if (!parent) return undefined;
    const agentId = resolveSubagentAgentId(role, parent.agentId);
    const { child } = startSteeringSubagent({
      parent,
      prompt,
      steerId: steerId ?? createId('steer'),
      role,
      spawn: ({ parentSessionId: pid, prompt: childPrompt, role: childRole }) => {
        const childSession = this.store.createSession({
          title: `Steer: ${(childRole ?? role ?? 'subagent').slice(0, 40)}`,
          mode: 'subagent',
          agentId,
          taskId: parent.taskId,
          parentSessionId: pid,
          background: true,
          metadata: {
            parentSessionId: pid,
            subagentRole: childRole ?? role ?? parent.agentId,
            spawnSource: 'steering',
            ...botTeammatePermission(parent.metadata),
            ...inheritBotAllowlists(parent.metadata, {
              agentAllowedTools: this.store.getAgent(agentId)?.allowedTools
            }),
            ...inheritModelOverride(parent.metadata),
            ...inheritBotIdentityMetadata(parent, this.store),
            ...inheritForkRetrievalMetadata(parent.metadata)
          }
        });
        this.store.appendMessage(
          childSession.id,
          'user',
          forkOpeningMessage({
            store: this.store,
            parentSessionId: pid,
            childSessionId: childSession.id,
            taskText: childPrompt,
            triggerParts: contextParts
          })
        );
        const done = this.runSession(childSession.id).then(() => undefined);
        return { sessionId: childSession.id, done };
      }
    });
    this.mergeSessionMetadata(parentSessionId, mergeSteeringChild(parent.metadata ?? {}, child));
    return { sessionId: child.sessionId };
  }

  forkSession(sourceSessionId: string, opts?: { boundarySeq?: number; title?: string }) {
    const result = forkSession(this.store, {
      sourceSessionId,
      boundarySeq: opts?.boundarySeq,
      title: opts?.title
    });
    try {
      cloneForkAssets({ store: this.store, stateDir: this.stateDir }, sourceSessionId, result.session.id);
    } catch (err) {
      this.store.deleteSession(result.session.id);
      throw err;
    }
    return result;
  }

  createAgentLoop(
    sessionId: string,
    options?: { steerDrainPolicy?: SteerDrainPolicy }
  ): AgentLoopHandle {
    if (!this.store.getSession(sessionId)) {
      throw new NotFoundError('Session', sessionId);
    }
    return new AgentLoopHandle(
      {
        getSession: (id) => this.getSession(id),
        foldMessages: (id) => this.store.foldMessages(id),
        enqueueSteer: (id, text, opts) => this.enqueueSteer(id, text, opts),
        abortSession: (id) => this.cancelSession(id),
        startRun: (id, latch, opts) =>
          this.runSession(id, {
            onModelStreamChunk: opts?.onModelStreamChunk as ((chunk: ModelStreamChunk) => void) | undefined,
            latch,
            steerDrainPolicy: opts?.steerDrainPolicy
          })
      },
      sessionId,
      options
    );
  }

  /** Resolves after every queued image-retention sweep for the session (they run one at a time). */
  flushImageRetention(sessionId: string): Promise<void> {
    return this.imageIngest.runRetention(sessionId);
  }

  /** Ingest base64 image bytes into session image store. */
  async ingestImageBase64(
    sessionId: string,
    input: { dataBase64: string; mimeType: string; sourceUrl?: string }
  ): Promise<ImageAssetRecord> {
    return this.imageIngest.ingestBase64(sessionId, input);
  }

  /** Download image from URL into session store (server-side fetch). */
  async ingestImageFromUrl(sessionId: string, imageUrl: string, signal?: AbortSignal): Promise<ImageAssetRecord> {
    return this.trackSessionUpload(sessionId, signal, (tracked) =>
      this.imageIngest.ingestFromUrl(sessionId, imageUrl, tracked)
    );
  }

  async ingestAttachmentBase64(
    sessionId: string,
    input: { dataBase64: string; mimeType?: string; fileName?: string }
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    return this.attachmentIngest.ingestBase64(sessionId, input);
  }

  async ingestAttachmentFromUrl(
    sessionId: string,
    input: { url: string; fileName?: string; mimeType?: string },
    signal?: AbortSignal
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    return this.trackSessionUpload(sessionId, signal, (tracked) =>
      this.attachmentIngest.ingestFromUrl(sessionId, input, tracked)
    );
  }

  async ingestAttachmentStream(
    sessionId: string,
    request: import('node:http').IncomingMessage | NodeJS.ReadableStream,
    meta?: { fileName?: string; mimeType?: string; declaredSize?: number; expectedSha256?: string; signal?: AbortSignal }
  ): Promise<{ attachment: AttachmentRecord; imageAsset?: ImageAssetRecord; statuses: AttachmentStatus[] }> {
    return this.trackSessionUpload(sessionId, meta?.signal, (tracked) =>
      this.attachmentIngest.ingestStream(sessionId, request, { ...meta, signal: tracked })
    );
  }

  listSessionAttachments(sessionId: string): AttachmentRecord[] {
    return this.store.listAttachmentsForSession(sessionId);
  }

  listSessionArtifacts(sessionId: string): ArtifactIndexRecord[] {
    return this.store.listArtifactsForSession(sessionId);
  }

  getArtifactIndex(id: string): ArtifactIndexRecord | undefined {
    return this.store.getArtifactIndex(id);
  }

  sendMailboxMessage(input: {
    fromAgentId: string;
    toAgentId: string;
    content: string;
    type?: string;
    correlationId?: string;
    sessionId?: string;
    taskId?: string;
  }): MailRecord {
    return sendMailboxMessageFn(sessionFacadeFrom(this.l5()), input);
  }

  getLatestAssistantText(sessionId: string): string | undefined {
    return latestAssistantText(this.store, sessionId);
  }

  async approve(approvalId: string, decision: 'approved' | 'rejected'): Promise<ApprovalRecord> {
    const approval = this.store.getApproval(approvalId);
    if (decision === 'approved' && approval) {
      const expired = expireOverdueBotWork(this.botWorkRuntimeHost(), approval.sessionId);
      if (expired || isBotWorkSessionBlocked(this.store, approval.sessionId)) {
        throw new ValidationError('Delegated task stopped; verify its effects before retrying');
      }
    }
    return approveDecision(this.store, approvalId, decision, {
      emitTrace: (sessionId, event) => {
        this.emitTrace(sessionId, event as Omit<TraceEvent, 'ts' | 'sessionId'>);
      }
    });
  }

  /** Lab / daemon lifecycle traces (dyn-tool retire/promote, etc.). */
  emitTraceEvent(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void {
    this.emitTrace(sessionId, event);
  }

  async runScheduler(options?: { background?: boolean }): Promise<void> {
    if (this.desktopUpdateSuspended) return;
    if (!this.ownsRuntimeLock) {
      if (!this.loggedUnownedScheduler) {
        this.loggedUnownedScheduler = true;
        this.log.warn('scheduler skipped; another runtime owns this state directory');
      }
      return;
    }
    const edition = this.getEditionProfile();
    sweepOrphanBackgroundJobs(this.store, this.liveBackgroundJobIds());
    this.tickDaydream();
    await reconcileBypassApprovals(this);
    await this.tickFactory(edition);
    await tickBotWork(this.botWorkRuntimeHost());
    await tickBotGoals(this.goalRuntimeHost());
    tickFinishWakes(this.goalRuntimeHost());
    await this.rooms.tick().catch((error) => this.log.warn('Room scheduler failed', { error: String(error) }));
    await runSchedulerFn(schedulerFrom(this.l5()), { edition, background: options?.background });
    await this.drainHumanContinuations();
  }

  private tickDaydream(): void {
    if (!this.daydreamHost && !this.hasDaydreamWork()) return;
    void this.daydream.tick().catch(error => this.log.warn('Daydream failed', { error: String(error) }));
  }

  private hasDaydreamWork(): boolean {
    // A fresh installation seeds the interview Bot. Wake it when there is work due.
    const otherBot = this.store.db.prepare('SELECT 1 FROM bots WHERE id <> ? LIMIT 1').get(this.interviewBotId);
    return Boolean(otherBot) || shouldStartDaydream(this.store);
  }

  private async tickFactory(edition: ResolvedEditionProfile): Promise<void> {
    if (!this.factoryService && !isLabModuleActive(edition, 'factory')) return;
    await this.factory.tick().catch(error => this.log.warn('Factory scheduler failed', { error: String(error) }));
  }

  private botWorkRuntimeHost(): BotWorkHost {
    return { store: this.store, runSession: (id: string) => this.runSession(id),
      isSessionRunning: (id) => this.runningSessions.has(id), cancelSession: (id) => this.cancelSession(id),
      hasUnconfirmedEffects: (id, since) => this.hasUnconfirmedEffects(id, since), log: this.log };
  }

  startSwarmRun(
    runId: string,
    seedTasks?: Array<{ title: string; description?: string; requiredRole?: string; blockedBy?: string[] }>
  ) {
    return this.swarmExecutor.startRun(
      runId,
      seedTasks?.map((t) => ({
        ...t,
        requiredRole: t.requiredRole as import('./swarm/types.js').SwarmRole | undefined
      }))
    );
  }

  createTeamPlan(input: { objective: string; sessionId?: string; tasks?: unknown }): Promise<{
    plan?: TeamPlan;
    error?: string;
  }> {
    return this.teamDagExecutor.createPlan(input);
  }

  decideTeamGate(
    planId: string,
    gateName: TeamGateName,
    passed: boolean,
    feedback?: string
  ): TeamPlan | null {
    return this.teamDagExecutor.decideGate(planId, gateName, passed, feedback);
  }

  listTeamMailbox(planId: string, limit?: number) {
    return this.teamDagExecutor.listMailbox(planId, limit);
  }

  startTeamPlan(planId: string): TeamPlan | null {
    return this.teamDagExecutor.start(planId);
  }

  resumeTeamPlan(planId: string): TeamPlan | null {
    return this.teamDagExecutor.resume(planId);
  }

  startSelfHealRun(policy?: Partial<SelfHealPolicy>): SelfHealRunRecord {
    return this.selfHeal.startRun(policy);
  }

  stopSelfHealRun(id: string): SelfHealRunRecord {
    return this.selfHeal.stopRun(id);
  }

  resumeSelfHealRun(id: string): SelfHealRunRecord {
    return this.selfHeal.resumeRun(id);
  }

  getSelfHealRun(id: string): SelfHealRunRecord | undefined {
    return this.selfHeal.getRun(id);
  }

  listSelfHealRuns(limit?: number): SelfHealRunRecord[] {
    return this.selfHeal.listRuns(limit);
  }

  listActiveSelfHealRuns(): SelfHealRunRecord[] {
    return this.selfHeal.listActiveRuns();
  }

  listSelfHealEvents(runId: string, limit?: number): SelfHealEventRecord[] {
    return this.selfHeal.listEvents(runId, limit);
  }

  getDaemonRestartRequest(): DaemonRestartRequest | undefined {
    return this.selfHeal.getDaemonRestartRequest();
  }

  acknowledgeDaemonRestart(): void {
    this.selfHeal.acknowledgeDaemonRestart();
  }

  /** Ensure task workspace exists; returns workspace root. */
  async bindWorkspaceForTask(taskId: string): Promise<string | undefined> {
    const task = this.store.getTask(taskId);
    if (!task?.sessionId) {
      return undefined;
    }
    const session = this.store.getSession(task.sessionId);
    if (!session) {
      return undefined;
    }
    return ensureWorkspaceRootFn(spawnFrom(this.l5()), session, task);
  }

  /** Subscribe to model chunks for a session. Safe to call before the run starts. */
  subscribeModelStream(sessionId: string, listener: (chunk: ModelStreamChunk) => void): () => void {
    const set = this.modelStreamListeners.get(sessionId) ?? new Set<(chunk: ModelStreamChunk) => void>();
    set.add(listener);
    this.modelStreamListeners.set(sessionId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.modelStreamListeners.delete(sessionId);
    };
  }

  /**
   * Page-state fan-out for every open view of one session.
   * A view that arrives while the session is running gets the current page once,
   * then later changes. Closing one view does not affect the others.
   */
  subscribeSessionView(
    sessionId: string,
    listener: (view: { session: SessionRecord }) => void
  ): () => void {
    const set = this.sessionViewListeners.get(sessionId) ?? new Set<(view: { session: SessionRecord }) => void>();
    set.add(listener);
    this.sessionViewListeners.set(sessionId, set);
    const current = this.store.getSession(sessionId);
    if (current?.status === 'running') {
      try { listener({ session: current }); } catch { /* one closed page must not stop the others */ }
    }
    return () => {
      set.delete(listener);
      if (set.size === 0) this.sessionViewListeners.delete(sessionId);
    };
  }

  /** Apply a visible session change and tell every open page. Does not start a run. */
  patchSessionView(
    sessionId: string,
    patch: Partial<Pick<SessionRecord, 'title' | 'status'>>
  ): SessionRecord | undefined {
    const existing = this.store.getSession(sessionId);
    if (!existing) return undefined;
    const next = this.store.updateSession(sessionId, patch);
    this.publishSessionView(sessionId);
    return next;
  }

  private publishSessionView(sessionId: string): void {
    const session = this.store.getSession(sessionId);
    const listeners = this.sessionViewListeners.get(sessionId);
    if (!session || !listeners) return;
    for (const listener of [...listeners]) {
      try { listener({ session }); }
      catch (error) { this.log.warn('session view listener failed', { sessionId, error: String(error) }); }
    }
  }

  /**
   * Settle when the in-flight run ends, or when the next run starts and then ends.
   * Does not start a run. Aborting `signal` stops waiting and leaves the run going.
   */
  waitForSessionRun(
    sessionId: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<SessionRecord | undefined> {
    const watch = (run: Promise<SessionRecord>) => this.observeSessionRun(run, opts?.signal);
    const existing = this.runningSessions.get(sessionId);
    if (existing) return watch(existing);
    const timeoutMs = opts?.timeoutMs ?? 20_000;
    return new Promise((resolve) => {
      let settled = false;
      const set = this.sessionRunWaiters.get(sessionId) ?? new Set<(run: Promise<SessionRecord>) => void>();
      this.sessionRunWaiters.set(sessionId, set);
      const stopWaiting = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        set.delete(onStart);
        if (set.size === 0) this.sessionRunWaiters.delete(sessionId);
      };
      const onStart = (run: Promise<SessionRecord>) => {
        stopWaiting();
        void watch(run).then(resolve);
      };
      const onAbort = () => {
        stopWaiting();
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        stopWaiting();
        resolve(undefined);
      }, timeoutMs);
      set.add(onStart);
      if (opts?.signal?.aborted) {
        onAbort();
        return;
      }
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      const again = this.runningSessions.get(sessionId);
      if (again) onStart(again);
    });
  }

  private observeSessionRun(
    run: Promise<SessionRecord>,
    signal?: AbortSignal
  ): Promise<SessionRecord | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const onAbort = () => resolve(undefined);
      signal?.addEventListener('abort', onAbort, { once: true });
      run.then(
        (record) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(signal?.aborted ? undefined : record);
        },
        () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(undefined);
        }
      );
    });
  }

  private notifySessionRunStarted(sessionId: string, run: Promise<SessionRecord>): void {
    const waiters = this.sessionRunWaiters.get(sessionId);
    if (!waiters || waiters.size === 0) return;
    for (const waiter of [...waiters]) waiter(run);
  }

  private deliverModelStreamChunk(
    sessionId: string,
    chunk: ModelStreamChunk,
    direct?: (chunk: ModelStreamChunk) => void,
    owner?: AbortController
  ): void {
    try { this.store.assertCurrentWriter(sessionId); }
    catch (error) {
      if (!(error instanceof WriterClaimError)) throw error;
      if (!owner || !this.staleModelStreams.has(owner)) {
        this.emitTrace(sessionId, { kind: 'stale_writer_rejected', payload: { channel: 'model_stream' } });
        if (owner) this.staleModelStreams.add(owner);
      }
      owner?.abort();
      return;
    }
    try {
      direct?.(chunk);
    } catch (error) {
      this.log.warn('model stream direct listener failed', { sessionId, error: String(error) });
    }
    const listeners = this.modelStreamListeners.get(sessionId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(chunk);
      } catch (error) {
        this.log.warn('model stream listener failed', { sessionId, error: String(error) });
      }
    }
  }

  private forkConcurrentBotWork(session: SessionRecord | undefined, inFlight: boolean): void {
    if (!session || session.mode !== 'chat' || session.metadata?.canonicalBotChat !== true) return;
    try {
      applyConcurrentBotForks(
        {
          store: this.store,
          runSession: (id) => this.runSession(id),
          log: this.log,
          emitTrace: (sessionId, event) => this.emitTrace(sessionId, event),
          goalHost: () => this.goalRuntimeHost()
        },
        session.id,
        inFlight
      );
    } catch (error) {
      this.log.warn('Concurrent bot fork failed', { sessionId: session.id, error: String(error) });
    }
  }

  private toolsForGoal(agent:AgentSpec,session:SessionRecord) {
    const input={env:process.env,tools:this.tools,agent,session,settingsStore:this.store};
    return [...filterToolsForSession(input).tools,...hiddenDeferredToolsForSession(input)];
  }

  private factoryToolService(): FactoryService {
    // The tool catalog needs its bindings at startup, but uses Factory only at execution.
    return new Proxy({} as FactoryService, {
      get: (_target, key) => {
        const service = this.factory;
        const value: unknown = Reflect.get(service, key);
        return typeof value === 'function' ? value.bind(service) : value;
      }
    });
  }

  private factorySchemaRolledBack(): boolean {
    // Room commands can first access Factory inside their acceptance transaction.
    if (this.factorySchemaInTransaction === undefined) return false;
    if (this.factorySchemaInTransaction !== this.factoryTableSchema()) return true;
    if (!this.store.db.isTransaction) this.factorySchemaInTransaction = undefined;
    return false;
  }

  private factoryTableSchema(): string {
    const row = this.store.db.prepare(`
      SELECT group_concat(sql ORDER BY name) AS schema
      FROM sqlite_schema WHERE type = 'table' AND name GLOB 'factory_*'
    `).get() as { schema: string | null };
    return row.schema ?? '';
  }

  private goalSpecialtyHost() {
    const runtime = this;
    return {
      store: this.store,
      selfHeal: this.selfHeal,
      get factory() { return runtime.factory; },
      cancelSession: (id: string) => this.cancelSession(id),
      isRunning: (id: string) => this.runningSessions.has(id)
    };
  }

  goalRuntimeHost(): GoalRuntimeHost {
    return {
      store: this.store,
      isRunning: id => this.runningSessions.has(id),
      executionInterrupted: id => { const session = this.store.getSession(id); return !session || (!this.runningSessions.has(id) && !this.store.isSessionWriterLive(id) && (session.status === 'running' || session.status === 'unknown')); },
      hasUnconfirmedEffects: (id, since) => this.hasUnconfirmedEffects(id, since),
      isPureSkillInvocation: async (session, text) => (await resolveExplicitSkillInvocation(this.promptBuilder, session, text))?.pure === true,
      cancel: id => this.cancelSession(id),
      run: id => this.runSession(id),
      judge: this.modelAdapter.completeText?.bind(this.modelAdapter),
      judgeForSession: session => {
        const adapter = resolveSessionModelAdapter(this.store, session, process.env, this.modelAdapter);
        return adapter.completeText?.bind(adapter);
      },
      emitTrace: (sessionId, event) => this.emitTrace(sessionId, event),
      inspectSpecialty: (parent,goal) => specialtyStatus(this.goalSpecialtyHost(),parent,goal),
      cancelSpecialty: (parent,goal) => cancelSpecialty(this.goalSpecialtyHost(),parent,goal),
      capabilities: (session, goal) => {
        const agent = this.store.getAgent(session.agentId);
        const preference = goalScope(this.store, session)?.service.readSettings().preferredStrategy;
        const candidate = goalWorkKind(goalExecutionTask(goal)) === 'batch' || preference === 'ptc'
          ? { ...session, metadata: { ...session.metadata, taskRunMode: 'dynamic_workflow', orchestrationEngine: 'ptc' } } : session;
        const selected = agent ? this.toolsForGoal(agent,candidate) : [];
        return { registeredTools: this.tools.map(t => t.name), allowedTools: selected.map(t => t.name),
          enabledStrategies: ['direct','subagent','bot_delegate','ptc','team_dag','swarm','orchestrator','self_heal','factory'],
          ptcEnabled: selected.some(t => t.name === 'ptc_exec'), hasWorkspace: Boolean(session.workspaceId || this.repoRoot),
          budgetRemaining: goal.budgetUsd - goal.costUsd };
      }
    };
  }

  /** Explicit human run request; subsystem runs keep their own original result promise. */
  runHumanSession(sessionId: string, options?: Parameters<RawAgentRuntime['runSession']>[1]): Promise<SessionRecord> {
    requestHumanRun(this.store, sessionId);
    return runAnsweredHumanSession({
      store: this.store,
      isRunning: (id) => this.runningSessions.has(id),
      runSession: (id, runOptions) => this.runSession(id, runOptions)
    }, sessionId, options);
  }

  private drainHumanContinuations(): Promise<void> {
    if (this.desktopUpdateSuspended) return Promise.resolve();
    return drainHumanContinuations({ store: this.store, runSession: (id) => this.runSession(id),
      isSessionRunning: (id) => this.runningSessions.has(id),
      hasUnconfirmedEffects: (id) => this.hasUnconfirmedEffects(id, '1970-01-01T00:00:00.000Z'), log: this.log });
  }

  private scheduleHumanContinuations(): void {
    setImmediate(() => { if (!this.store.db.isOpen) return; void this.drainHumanContinuations().catch(error => this.log.warn('Human continuation scheduler failed', { error: String(error) })); });
  }

  /** Session trace only. `emitTrace` logs `startup_phase` once. */
  private traceAdmit(sessionId: string, phase: string, started: number): void {
    emitAdmitPhase((event) => this.emitTrace(sessionId, event), phase, started);
  }

  loadRoutineSkill(name:string,sessionId:string):Promise<{content?:string;error?:string}> {
    this.promptBuilder.invalidateSkillsCache();
    return createRuntimeToolServices(this.l5()).loadSkill(name,sessionId);
  }

  private resolveSessionCheckpointDir(sessionId: string): string {
    const session = this.store.getSession(sessionId);
    if (session?.workspaceId) {
      return this.sessionWorkspaceRootPath(session.workspaceId) ?? this.repoRoot;
    }
    return this.repoRoot;
  }

  private sessionWorkspaceRootPath(workspaceId: string): string | undefined {
    const manager = this.workspaceManager as {
      get?(id: string): { rootPath?: string } | undefined;
    };
    return manager.get?.(workspaceId)?.rootPath ?? this.store.getWorkspace(workspaceId)?.rootPath;
  }

  private sessionGitCheckpointHooks(sessionId: string) {
    return createSessionGitCheckpointHooks({
      sessionId,
      store: this.store,
      resolveWorkDir: () => this.resolveSessionCheckpointDir(sessionId),
      emitTrace: (sid, ev) => this.emitTrace(sid, ev)
    });
  }

  async runSession(
    sessionId: string,
    options?: {
      onModelStreamChunk?: (chunk: ModelStreamChunk) => void;
      latch?: AgentLoopLatch;
      steerDrainPolicy?: SteerDrainPolicy;
      hooks?: KernelHookRegistry;
      onEvent?: KernelHookListener;
      /**
       * Cancels the run (same as `cancelSession`) when aborted. Only an explicit
       * stop should pass this. A dropped SSE connection is not a user cancel.
       * Ignored when the call joins a run that is already in flight.
       */
      signal?: AbortSignal;
    }
  ): Promise<SessionRecord> {
    if (this.desktopUpdateSuspended) throw new ValidationError("Desktop update in progress");
    if (!this.runningSessions.has(sessionId)) resetStartupPhaseFold(sessionId);
    const admitStarted = Date.now();
    this.pendingSessionAdmissions++;
    try {
      const expireStarted = Date.now();
      try {
        expireOverdueBotWork(this.botWorkRuntimeHost(), sessionId);
      } finally {
        this.traceAdmit(sessionId, 'expire_bot_work', expireStarted);
      }
      if (isBotWorkSessionBlocked(this.store, sessionId)) {
        const stopped = this.store.getSession(sessionId);
        if (!stopped) throw new NotFoundError('Session', sessionId);
        return stopped;
      }
      const parked = this.store.getSession(sessionId);
      if (typeof parked?.metadata?.roomId === 'string') {
        const roomStarted = Date.now();
        try {
          this.rooms.prepareSession(sessionId);
        } finally {
          this.traceAdmit(sessionId, 'prepare_room', roomStarted);
        }
      }
      if (typeof parked?.metadata?.roomId === 'string' && !options?.onEvent) {
        const budgetHook = this.rooms.budgetHookForSession(sessionId);
        if (budgetHook) options = { ...options, onEvent: budgetHook };
      }
      if (parked?.mode === 'subagent' && parked.status === 'unknown') {
        return parked;
      }
      if (parked?.metadata.canonicalBotChat === true) {
        const intakeStarted = Date.now();
        try {
          await prepareGoalIntake(this.goalRuntimeHost(), parked);
        } finally {
          this.traceAdmit(sessionId, 'goal_intake', intakeStarted);
        }
      }
      const existing = this.runningSessions.get(sessionId);
      if (existing && !options?.latch) {
        beginSkillTask(this.store, sessionId);
        this.forkConcurrentBotWork(parked, true);
        const late = options?.onModelStreamChunk;
        if (late) {
          const detach = this.subscribeModelStream(sessionId, late);
          void existing.finally(() => detach());
        }
        return existing;
      }
      if (existing && options?.latch) {
        await existing.catch(() => undefined);
      }
      beginSkillTask(this.store, sessionId);
      const goalSession = this.store.getSession(sessionId);
      if (goalSession) {
        const bindStarted = Date.now();
        let bound = true;
        try {
          bound = bindGoalExecution(this.goalRuntimeHost(), goalSession);
        } finally {
          this.traceAdmit(sessionId, 'bind_goal', bindStarted);
        }
        if (!bound) return goalSession;
      }
      this.forkConcurrentBotWork(parked, false);
      const observeHuman = createHumanContinuationObserver(this.store, sessionId);
      const observeBudget = observeGoalBudget(this.goalRuntimeHost(), sessionId);
      const callerEvent = options?.onEvent;
      options = { ...options, onEvent: async event => { await observeHuman(event); await observeBudget(event); await callerEvent?.(event); } };
      const runController = new AbortController();
      this.sessionAbortControllers.set(sessionId, runController);
      const directChunk = options?.onModelStreamChunk;
      // Background runs must retain stream watchdogs and accept followers that join later.
      options = {
        ...options,
        onModelStreamChunk: (chunk) => this.deliverModelStreamChunk(sessionId, chunk, directChunk, runController)
      };
      const { signal: callerSignal, ...runOptions } = options ?? {};
      expireDueUnattendedApprovals(this.store);

      // Kernel selection: `loop_settings.kernelVariant` (Lab UI). Default is
      // `@ppeng/agent-loop` (`agent-loop`). Explicit `ppeng` keeps the local
      // packages/core kernel as a reference path.
      const loopKv = this.store.getDaemonControl<{
        kernelVariant?: string;
        assemblyPreset?: string;
        engineEnabled?: boolean;
      }>('loop_settings');
      const engineOn = loopKv?.engineEnabled !== false;
      const kernelVariant = engineOn ? (loopKv?.kernelVariant ?? 'agent-loop') : 'agent-loop';
      const assemblyPreset: LoopPreset = engineOn ? (parseLoopPreset(loopKv?.assemblyPreset) ?? 'max') : 'max';
      this.log.info(`runSession kernel=${kernelVariant} assembly=${assemblyPreset}`);
      if (parked?.metadata.canonicalBotChat === true) noteFinishRunStart(this.store, sessionId);
      const unlinkCallerSignal = this.cancelOnAbort(sessionId, callerSignal);
      const coreHost = bindTurnKernelHost(this.l5());
      const sessionMaxTurns = resolveSessionMaxTurns(
        this.store.getSession(sessionId)?.metadata,
        this.maxTurnsPerRun
      );
      const hooks = mergeKernelHookRegistries(this.hooks, options?.hooks, this.sessionGitCheckpointHooks(sessionId));
      const agentLoopOptions = {
        ...runOptions,
        hooks,
        onEvent: options?.onEvent,
        config: {
          ...coreHost.loopConfig,
          maxTurns: sessionMaxTurns
        }
      };
      const ppengOptions = {
        ...runOptions,
        latch: fanoutKernelLatch(options?.latch, hooks, options?.onEvent) as AgentLoopLatch
      };
      const promise = runWithJevTrace(
        {
          sessionId,
          emit: (event) => this.emitTrace(sessionId, event)
        },
        () =>
          (async () => {
            try {
              const computerStarted = Date.now();
              try {
                await this.computerUse.beginTurn(sessionId, randomUUID());
              } finally {
                this.traceAdmit(sessionId, 'computer_use_begin', computerStarted);
              }
              this.computerUse.registerTools(this.tools);
              if (kernelVariant === 'ppeng') {
                this.traceAdmit(sessionId, 'admit', admitStarted);
                return await runSessionKernelPpeng(coreHost, sessionId, ppengOptions);
              }
              const assembleStarted = Date.now();
              const assembled = await (async () => {
                try {
                  return await createAssembledLoop({
                    preset: assemblyPreset,
                    io: l5ToAssembledIo(this.l5(), sessionId),
                    hooks,
                    config: coreHost.loopConfig
                  });
                } finally {
                  this.traceAdmit(sessionId, 'assemble_loop', assembleStarted);
                }
              })();
              this.traceAdmit(sessionId, 'admit', admitStarted);
              return await assembled.run(sessionId, agentLoopOptions);
            } finally {
              await this.computerUse.endTurn(sessionId, this.sessionAbortControllers.get(sessionId)?.signal.aborted ? 'Interrupt' : 'Stop');
            }
          })()
      )
        .then(async result => { await settleGoalExecution(this.goalRuntimeHost(), sessionId); return result; })
        .catch(async (err: unknown) => {
          await settleGoalExecution(this.goalRuntimeHost(), sessionId, err);
          if (err instanceof NotFoundError) throw err;
          if (err && typeof err === 'object' && (err as { name?: string }).name === 'NotFoundError') {
            const msg = err instanceof Error ? err.message : String(err);
            if (/Agent not found/i.test(msg)) {
              throw new NotFoundError('Agent', sessionId);
            }
            throw new NotFoundError('Session', sessionId);
          }
          throw err;
        })
        .finally(() => {
        unlinkCallerSignal();
        if (this.sessionAbortControllers.get(sessionId) === runController) {
          this.sessionAbortControllers.delete(sessionId);
          clearQueryOutputReview(this.store, sessionId);
          clearFinishRun(this.store, sessionId);
        }
        this.runningSessions.delete(sessionId);
        clearActiveWorkPiece(sessionId);
        releaseHumanModelInput(this.store, sessionId);
        this.publishSessionView(sessionId);
        this.scheduleHumanContinuations();
      });
      this.runningSessions.set(sessionId, promise);
      this.notifySessionRunStarted(sessionId, promise);
      return promise;
    } finally {
      this.pendingSessionAdmissions--;
    }
  }

  /** Cancel `sessionId` when `signal` aborts; returns the unlink function. */
  private cancelOnAbort(sessionId: string, signal: AbortSignal | undefined): () => void {
    if (!signal) return () => undefined;
    const controller = this.sessionAbortControllers.get(sessionId);
    const cancel = () => {
      if (controller !== this.sessionAbortControllers.get(sessionId) || controller?.signal.aborted) return;
      const writerRunId = this.store.getLocalWriterId(sessionId);
      // Admission is asynchronous. An aborted contender has no authority over
      // a writer owned by another runtime, but must stop its own pending run.
      if (writerRunId === undefined) { controller?.abort(); return; }
      this.cancelSession(sessionId, { expectedWriterRunId: writerRunId });
    };
    if (signal.aborted) {
      cancel();
      return () => undefined;
    }
    signal.addEventListener('abort', cancel, { once: true });
    return () => signal.removeEventListener('abort', cancel);
  }

  /** Open configured HTTP MCP sessions. Safe to call before the first turn; does not throw. */
  warmMcp(): Promise<void> {
    return this.mcpManager.warmHttp();
  }

  mcpHttpConnectedCount(): number {
    return this.mcpManager.httpConnectedCount();
  }

  /** Gracefully shut down all in-flight work, MCP sessions, and release SQLite. */
  async destroy(): Promise<void> {
    this.cancelLibraryIndexKick();
    this.libraryIndex?.stop();
    await stopBotSummaries(this.store);
    await this.daydreamHost?.close();
    await this.skillCaptures.close();
    await this.skillManagement.close();
    await this.factoryService?.close();
    await this.computerUse.close();
    this.destroyed = true;
    // Writes still queued must land before the store closes, or replay loses them.
    // Turns aborted below can queue one more prepare; beforeClose flushes that too.
    flushPreparedContextSnapshots(this.store);
    await destroyRuntime({
      sessionAbortControllers: this.sessionAbortControllers,
      backgroundJobAborts: this.backgroundJobAborts,
      mcpManager: this.mcpManager,
      store: this.store,
      beforeClose: () => {
        try {
          flushPreparedContextSnapshots(this.store);
        } finally {
          this.releaseProcessOwnership();
        }
      }
    });
    await this.drainPendingTraceWrites();
  }

  private async drainPendingTraceWrites(): Promise<void> {
    while (this.pendingTraceWrites.size > 0) {
      const writes = [...this.pendingTraceWrites.values()].flatMap((pending) => [...pending]);
      await Promise.allSettled(writes);
    }
  }

  /** Trace JSONL on disk; optional PG fan-out when `EVENT_BUFFER_PROVIDER=redis_postgres`. */
  private emitTrace(sessionId: string, rawEvent: Omit<TraceEvent, 'ts' | 'sessionId'>): void {
    if (this.destroyed) return;
    if (rawEvent.kind === 'startup_phase' && rawEvent.payload && foldStartupPhase(sessionId, rawEvent.payload)) return;
    if (rawEvent.kind === 'turn_end') {
      const session = this.store.getSession(sessionId);
      const agent = session && this.store.getAgent(session.agentId);
      if (session && agent) scheduleSummaryAfterTurn(compactFrom(this.l5()), { session, agent, repoRoot: this.repoRoot, stateDir: this.stateDir }, rawEvent);
    }
    const event = attachServedByToTrace(sessionId, rawEvent);
    const write = appendTraceEvent(this.stateDir, sessionId, event, this.traceCloudOptions);
    const pending = this.pendingTraceWrites.get(sessionId) ?? new Set<Promise<void>>();
    this.pendingTraceWrites.set(sessionId, pending);
    pending.add(write);
    const settled = () => {
      pending.delete(write);
      if (pending.size === 0) this.pendingTraceWrites.delete(sessionId);
    };
    void write.then(settled, (error) => {
      settled();
      console.warn('[runtime] trace write failed', error);
    });
    void mirrorTraceToLangfuse(this.store, sessionId, event).catch(() => {});
  }

  private async mergedFilePolicy(): Promise<FileApprovalPolicy | undefined> {
    if (this.filePolicyCache === null) {
      const file = await loadPolicyFromRepo(this.repoRoot);
      this.filePolicyCache = mergeApprovalPolicies(file, this.envApprovalPolicy) ?? undefined;
    }
    return this.filePolicyCache;
  }

  /** Hot-mount or remove local coding-agent CLI tools from Lab settings / env fallback without restart. */
  syncExternalAiTools(): void {
    if (this.customToolsProvided) return;
    const enabled = resolveExternalAiSettings(this.store, process.env).enabled;
    const extNames = new Set<string>(EXTERNAL_AI_TOOL_NAMES);
    if (!enabled) {
      for (let i = this.tools.length - 1; i >= 0; i -= 1) {
        if (extNames.has(this.tools[i]!.name)) this.tools.splice(i, 1);
      }
      return;
    }
    const present = new Set(this.tools.map((t) => t.name));
    for (const tool of createExternalAiTools({ settingsStore: this.store })) {
      if (!present.has(tool.name)) {
        this.tools.push(guardRuntimeCapability(this.store, tool));
      }
    }
  }

  /** Put granted plugin tools on the shared catalog. Domain tools stay mounted. */
  syncConnectorTools(): void {
    this.syncExternalAiTools();
    this.connectorToolNames = mergeGrantedConnectorTools(
      this.tools,
      this.connectors.toolsForGranted(process.env),
      this.connectorToolNames
    );
  }

  private l5(): L5Bindable {
    return {
      goalRuntimeHost: () => this.goalRuntimeHost(),
      store: this.store,
      workspaceTx: this.workspaceTx,
      repoRoot: this.repoRoot,
      stateDir: this.stateDir,
      tools: this.tools,
      syncConnectorTools: () => this.syncConnectorTools(),
      filterSoftwareTools: (tools, session) =>
        this.connectors.software.filterForSession(this.computerUse.toolsForSession(tools, session.id), session),
      hasUnconfirmedEffects: (id, since) => this.hasUnconfirmedEffects(id, since),
      isSessionRunning: (id) => this.runningSessions.has(id),
      modelAdapter: this.modelAdapter,
      promptBuilder: this.promptBuilder,
      mcpManager: this.mcpManager,
      extensionRegistry: this.extensionRegistry,
      hasRegisteredExtensions: () => this.extensionsRegistered,
      maxTurnsPerRun: this.maxTurnsPerRun,
      maxParallelToolCalls: this.maxParallelToolCalls,
      envApprovalPolicy: this.envApprovalPolicy,
      turnShapeBySession: this.turnShapeBySession,
      cumulativeInputTokensBySession: this.cumulativeInputTokensBySession,
      sessionAbortControllers: this.sessionAbortControllers,
      workspaceManager: this.workspaceManager,
      sandbox: this.sandbox,
      setSandbox: (sandbox) => {
        this.sandbox = sandbox;
      },
      backgroundJobAborts: this.backgroundJobAborts,
      cronStore: this.cronStore,
      setCronStore: (store) => {
        this.cronStore = store;
      },
      selfHeal: this.selfHeal,
      swarmExecutor: this.swarmExecutor,
      teamDagExecutor: this.teamDagExecutor,
      orchestrationEngine: this.orchestrationEngine,
      autonomousScheduler: this.autonomousScheduler,
      imageIngest: this.imageIngest,
      log: this.log,
      emitTrace: (sessionId, event) => this.emitTrace(sessionId, event),
      mergeSessionMetadata: (sessionId, patch) => this.mergeSessionMetadata(sessionId, patch),
      mergedFilePolicy: () => this.mergedFilePolicy(),
      runSession: (sessionId) => this.runSession(sessionId),
      cancelSession: (sessionId) => this.cancelSession(sessionId),
      hooks: this.hooks
    };
  }
}

/** Compact, stable prefix, and repeatGuard before the first tool round. */
