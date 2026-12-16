/**
 * Subagent / teammate / background-job / orchestration spawn helpers.
 */

import { builtinAgents } from '../builtin-agents.js';
import { NotFoundError } from '../errors.js';
import { fenceShellOutput } from '../safety/external-content.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import { inheritBotIdentityMetadata } from '../memory/bot-memory-scope.js';
import { resolvePermissionMode } from '../approval/permission-mode.js';
import { CommandHardlineDeniedError, matchCommandHardline } from '../sandbox/command-hardline.js';
import { createAgentSandboxFromEnv } from '../sandbox/create-agent-sandbox.js';
import type { AgentSandbox } from '../sandbox/agent-sandbox-types.js';
import {
  DIRECT_ISOLATION_REFUSAL,
  decideShellIsolation,
  approvalGrantsDirectIsolation,
  shellIsolationAvailability
} from '../sandbox/model-isolation.js';
import {
  formatSubagentSummary,
  resolveSubagentAgentId,
  type SubagentSpawnArgs
} from '../session/subagent-contract.js';
import type { SqliteStateStore } from '../storage.js';
import type { WorkspaceManager } from '../workspaces.js';
import type {
  BackgroundJobRecord,
  BackgroundJobStatus,
  RunContext,
  SessionRecord,
  TaskRecord
} from '../types.js';
import { cleanupForkCopiedFiles, forkOpeningMessage, inheritForkRetrievalMetadata, latestUserTriggerParts } from '../bots/fork-inheritance.js';
import { sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { inheritWorkspaceBinding, resolveEffectiveWorkspace, workspaceBindingFromMetadata } from '../workspace/index.js';
import {
  botTeammatePermission,
  childModelInheritance,
  childPermissionMode,
  handoffChildCeiling,
  inheritBotAllowlists,
  copyScratchOnSpawn
} from './spawn-policy.js';
import {
  createTeammateSession,
  ensureAgent,
  getLatestAssistantText,
  textPart,
  type SessionFacadeHost
} from './session-facade.js';

export interface SpawnHost extends SessionFacadeHost {
  store: SqliteStateStore;
  repoRoot: string;
  stateDir: string;
  workspaceManager: WorkspaceManager;
  sandbox: AgentSandbox | undefined;
  setSandbox(sandbox: AgentSandbox): void;
  backgroundJobAborts: Map<string, AbortController>;
  runSession(sessionId: string): Promise<SessionRecord>;
  cancelSession?(sessionId: string): void;
}

export async function ensureWorkspaceRoot(
  host: SpawnHost,
  session: SessionRecord,
  task?: TaskRecord
): Promise<string | undefined> {
  const binding = workspaceBindingFromMetadata(session.metadata);
  if (binding.kind === 'project' || binding.kind === 'cloud_folder') {
    const effective = await resolveEffectiveWorkspace({
      store: host.store,
      session,
      repoRoot: host.repoRoot,
      stateDir: host.stateDir
    });
    return effective.workspaceRoot;
  }

  if (!task) {
    return undefined;
  }

  if (task.workspaceId) {
    return host.store.getWorkspace(task.workspaceId)?.rootPath;
  }

  const workspace = await host.workspaceManager.createForTask(task.id, task.title);
  host.store.createWorkspace(workspace);
  host.store.updateTask(task.id, { workspaceId: workspace.id });
  host.store.updateSession(session.id, { workspaceId: workspace.id });
  host.store.appendEvent({
    taskId: task.id,
    kind: 'workspace.bound',
    actor: 'system',
    payload: {
      workspaceId: workspace.id,
      rootPath: workspace.rootPath
    }
  });
  return workspace.rootPath;
}

export { checkOrchestrationStage as runOrchestrationSubagentStage } from './quality-gates.js';

export interface SubagentOutcome {
  ok: boolean;
  content: string;
  metadata?: Record<string, unknown>;
}

function withChildSession(
  outcome: SubagentOutcome,
  childSessionId: string,
  key: 'childSessionId' | 'teammateSessionId' = 'childSessionId'
): SubagentOutcome {
  return { ...outcome, metadata: { ...outcome.metadata, [key]: childSessionId } };
}

/** Goal scope stays on this bot's own children. A delegated task id is the only link back. */
function inheritedExecutionMetadata(metadata: Record<string, unknown> | undefined, sessionId: string): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  const goalId = metadata?.botGoalId;
  if (typeof goalId === 'string' && goalId) {
    inherited.botGoalId = goalId;
    const scope = metadata?.botGoalScopeSessionId;
    inherited.botGoalScopeSessionId = typeof scope === 'string' && scope ? scope : metadata?.canonicalBotChat === true ? sessionId : undefined;
    if (metadata?.botGoalWorker === true) {
      inherited.botGoalWorker = true;
      inherited.botGoalWorkerRevision = metadata.botGoalWorkerRevision;
      inherited.botGoalWorkerExecutionId = metadata.botGoalWorkerExecutionId;
      inherited.botGoalWorkerFence = metadata.botGoalWorkerFence;
    }
  }
  const taskId = metadata?.botWorkTaskId;
  if (typeof taskId === 'string' && taskId) {
    delete inherited.botGoalId;delete inherited.botGoalScopeSessionId;
    inherited.botWorkTaskId = taskId;
    inherited.botWorkTaskAttempt = metadata?.botWorkTaskAttempt;
    inherited.botDelegatedGoal = metadata?.botDelegatedGoal;
  }
  return inherited;
}

/** Text form for callers that only need a string (PTC cells, dyn tools). */
export async function spawnSubagent(
  host: SpawnHost,
  context: RunContext,
  prompt: string,
  role?: string,
  opts?: Omit<SubagentSpawnArgs, 'prompt' | 'role'>
): Promise<string> {
  return (await spawnSubagentOutcome(host, context, prompt, role, opts)).content;
}

/**
 * The child ended parked on approval (or failed) while the parent waited for it.
 * Reporting that as a normal result hides the stall, so it is `ok: false` with a
 * structured body the parent model can act on. The pending approval stays open.
 */
function pendingApprovalsOf(host: SpawnHost, child: SessionRecord) {
  const pending = host.store
    .listApprovals({ status: 'pending' })
    .filter((approval) => approval.sessionId === child.id);
  return {
    blockedTools: [...new Set(pending.map((approval) => approval.toolName))],
    approvalIds: pending.map((approval) => approval.id),
    approvals: pending.map((approval) => ({
      id: approval.id,
      tool: approval.toolName,
      reason: approval.reason
    }))
  };
}

function unfinishedSubagentOutcome(
  host: SpawnHost,
  child: SessionRecord | undefined
): SubagentOutcome | undefined {
  if (!child) return undefined;
  if (child.status === 'waiting_approval') {
    return withChildSession({
      ok: false,
      content: JSON.stringify({
        blocked: true,
        status: 'waiting_approval',
        childSessionId: child.id,
        ...pendingApprovalsOf(host, child),
        remediation:
          'The subagent is waiting for human approval and did not finish. Ask the user to approve it on the approvals page (POST /api/approvals/:id/approve), or continue without this subagent using steps that need no approval.'
      })
    }, child.id);
  }
  if (child.status === 'failed') {
    return withChildSession({
      ok: false,
      content: JSON.stringify({
        blocked: false,
        status: 'failed',
        childSessionId: child.id,
        remediation:
          'The subagent run failed or was aborted and produced no final answer. Retry with a narrower task, or continue without it.'
      })
    }, child.id);
  }
  return undefined;
}

function attachDurableParentMeta(childMeta: Record<string, unknown>, context: RunContext): void {
  if (!context.durableRunId) return;
  childMeta.parentDurableRunId = context.durableRunId;
  childMeta.durableAbandonOnRestart = true;
}

function visibleParentTriggerParts(store: SqliteStateStore, parentSessionId: string) {
  const visible = store
    .foldMessages(parentSessionId)
    .filter((message) => sharedMessageVisible(store, parentSessionId, message));
  return latestUserTriggerParts(visible);
}

function createSubagentWithOpening(
  host: SpawnHost,
  context: RunContext,
  input: {
    title: string;
    agentId: string;
    childMeta: Record<string, unknown>;
    scratchCopy: ReturnType<typeof copyScratchOnSpawn>;
    scratchKeyFilter?: (key: string) => boolean;
    taskText: string;
  }
): SessionRecord {
  const copiedFiles: string[] = [];
  const runTx = <T>(fn: () => T): T =>
    typeof host.store.transaction === 'function' ? host.store.transaction(fn) : fn();
  try {
    return runTx(() => {
      const subagent = host.store.createSession({
        title: input.title,
        mode: 'subagent',
        agentId: input.agentId,
        taskId: context.task?.id,
        parentSessionId: context.session.id,
        background: false,
        metadata: input.childMeta
      });
      if (input.scratchCopy === 'all') {
        host.store.copySessionMemory(context.session.id, subagent.id, 'scratch');
      } else if (input.scratchCopy === 'filter') {
        host.store.copySessionMemory(context.session.id, subagent.id, 'scratch', input.scratchKeyFilter);
      }
      const opening = forkOpeningMessage({
        store: host.store,
        parentSessionId: context.session.id,
        childSessionId: subagent.id,
        taskText: input.taskText,
        triggerParts: visibleParentTriggerParts(host.store, context.session.id),
        copiedFiles
      });
      host.store.appendMessage(subagent.id, 'user', opening);
      return subagent;
    });
  } catch (err) {
    cleanupForkCopiedFiles(copiedFiles);
    throw err;
  }
}

export async function spawnSubagentOutcome(
  host: SpawnHost,
  context: RunContext,
  prompt: string,
  role?: string,
  opts?: Omit<SubagentSpawnArgs, 'prompt' | 'role'>
): Promise<SubagentOutcome> {
  const parentAgent = context.agent;
  const agentId = resolveSubagentAgentId(role, parentAgent.id);
  const childMeta: Record<string, unknown> = {
    parentSessionId: context.session.id,
    subagentRole: role ?? parentAgent.role
  };
  if (opts?.allowedTools?.length) {
    childMeta.allowedTools = opts.allowedTools;
  }
  const liveParent = host.store.getSession(context.session.id) ?? context.session;
  Object.assign(
    childMeta,
    inheritBotAllowlists(liveParent.metadata, {
      agentAllowedTools: host.store.getAgent(agentId)?.allowedTools,
      requestedTools: opts?.allowedTools
    })
  );
  Object.assign(childMeta, childModelInheritance(liveParent.metadata));
  const plannerChild = handoffChildCeiling(liveParent.metadata).handoffRole === 'planner';
  if (opts?.model && !plannerChild) {
    childMeta.modelOverride = opts.model;
  }
  Object.assign(childMeta, handoffChildCeiling(liveParent.metadata));
  if (opts?.minConfidence != null) {
    childMeta.minConfidence = opts.minConfidence;
  }

  const inheritedMode = childPermissionMode(liveParent.metadata);
  if (inheritedMode) {
    childMeta.permissionMode = inheritedMode;
  }
  Object.assign(childMeta, inheritForkRetrievalMetadata(liveParent.metadata));
  Object.assign(childMeta, inheritBotIdentityMetadata(liveParent, host.store));
  Object.assign(childMeta, inheritedExecutionMetadata(liveParent.metadata, liveParent.id));
  attachDurableParentMeta(childMeta, context);

  const scratchCopy = copyScratchOnSpawn(context.session.metadata, opts?.scratchKeyFilter);
  const reviewHint =
    role === 'review' || role === 'evaluator' || role === 'reviewer'
      ? `\n\nWhen finished, include a line: confidence: <0-100>`
      : '';
  const taskText = `${prompt}${reviewHint}`;
  const subagent = createSubagentWithOpening(host, context, {
    title: `Subagent: ${role ?? parentAgent.role}`,
    agentId,
    childMeta,
    scratchCopy,
    scratchKeyFilter: opts?.scratchKeyFilter,
    taskText
  });
  const cancelChild = () => host.cancelSession?.(subagent.id);
  if (opts?.signal?.aborted) throw new Error('Subagent spawn aborted');
  opts?.signal?.addEventListener('abort', cancelChild, { once: true });
  try {
    await host.runSession(subagent.id);
  } finally {
    opts?.signal?.removeEventListener('abort', cancelChild);
  }
  if (opts?.signal?.aborted) throw new Error('Subagent run aborted');
  const unfinished = unfinishedSubagentOutcome(host, host.store.getSession(subagent.id));
  if (unfinished) return unfinished;
  const raw = getLatestAssistantText(host.store, subagent.id) ?? '(subagent returned no text)';
  const summary = formatSubagentSummary({
    text: raw,
    sessionId: subagent.id,
    role,
    minConfidence: opts?.minConfidence ?? (role === 'review' || role === 'evaluator' ? 80 : undefined),
    summaryMaxChars: opts?.summaryMaxChars
  });
  return withChildSession({ ok: true, content: summary.text }, subagent.id);
}

export async function spawnTeammate(
  host: SpawnHost,
  context: RunContext,
  input: { name: string; role: string; prompt: string }
): Promise<string> {
  return (await spawnTeammateOutcome(host, context, input)).content;
}

/**
 * The teammate is a persistent background session, so a run that parks on approval is not a
 * failed spawn: the outcome stays `ok: true` (re-spawning would only duplicate it) but the body
 * names the blocked tool, approval ids and session so the parent can surface it to the user.
 */
export async function spawnTeammateOutcome(
  host: SpawnHost,
  context: RunContext,
  input: { name: string; role: string; prompt: string }
): Promise<SubagentOutcome> {
  const session = createTeammateSession(host, {
    name: input.name,
    role: input.role,
    prompt: input.prompt,
    taskId: context.task?.id,
    parentSessionId: context.session.id,
    background: true,
    metadata: {
      ...inheritWorkspaceBinding(context.session.metadata),
      ...childModelInheritance(context.session.metadata),
      ...handoffChildCeiling(context.session.metadata),
      ...botTeammatePermission(context.session.metadata),
      ...inheritBotAllowlists(context.session.metadata, {
        agentAllowedTools: host.store.getAgent(input.name)?.allowedTools
      }),
      ...inheritBotIdentityMetadata(context.session, host.store),
      ...inheritedExecutionMetadata(context.session.metadata, context.session.id)
    }
  });
  if (copyScratchOnSpawn(context.session.metadata, undefined) === 'all') {
    host.store.copySessionMemory(context.session.id, session.id, 'scratch');
  }
  await host.runSession(session.id);
  const spawned = `Spawned teammate ${input.name} in session ${session.id}`;
  const after = host.store.getSession(session.id);
  if (after?.status === 'waiting_approval') {
    const pending = pendingApprovalsOf(host, after);
    return withChildSession({
      ok: true,
      content: JSON.stringify({
        spawned: true,
        blocked: true,
        status: 'waiting_approval',
        message: spawned,
        teammateName: input.name,
        teammateSessionId: after.id,
        ...pending,
        remediation:
          'The teammate exists but is waiting for human approval and is not making progress. Ask the user to approve it on the approvals page (POST /api/approvals/:id/approve). Do not spawn a duplicate teammate; continue with steps that need no approval in the meantime.'
      })
    }, after.id, 'teammateSessionId');
  }
  return withChildSession({ ok: true, content: spawned }, session.id, 'teammateSessionId');
}

function recordBackgroundReceipt(host: SpawnHost, job: BackgroundJobRecord): void {
  const output = redactToolContent(job.result ?? '(no output)');
  const text = `[background-job] ${job.id} ${job.status}; finished_at=${job.updatedAt}\n${fenceShellOutput('background job output', output.slice(0, 4000))}`;
  host.store.runWithoutWriterScope(() => {
    const item = host.store.enqueueSteer(job.sessionId, text, {
      role: 'system', source: 'event', key: `background-job:${job.id}`
    });
    // Inbox application preserves this receipt's ID and completion timestamp.
    host.store.appendMessage(job.sessionId, 'system', [textPart(text)], { key: receiptKey(item, job.id) });
  });
}

function receiptKey(item: { key?: string } | undefined, jobId: string): string {
  return item?.key ?? `source:event:background-job:${jobId}`;
}

function storedBackgroundJob(
  host: SpawnHost,
  job: BackgroundJobRecord,
  status: BackgroundJobStatus,
  resultText: string
): BackgroundJobRecord | undefined {
  try {
    return host.store.updateBackgroundJob(job.id, status, resultText) ?? {
      ...job,
      status,
      result: resultText,
      updatedAt: new Date().toISOString()
    };
  } catch {
    return undefined;
  }
}

function settleBackgroundJob(
  host: SpawnHost,
  job: BackgroundJobRecord,
  status: BackgroundJobStatus,
  resultText: string
): void {
  if (!host.store.db.isOpen) return;
  const record = storedBackgroundJob(host, job, status, resultText);
  if (!record) return;
  try {
    recordBackgroundReceipt(host, record);
  } catch {
    // The job row is already final. A notice failure must not reject the sandbox promise.
  }
}

export async function startBackgroundJob(
  host: SpawnHost,
  sessionId: string,
  command: string,
  options?: { isolation?: unknown }
): Promise<BackgroundJobRecord> {
  const denied = matchCommandHardline(command);
  if (denied) throw new CommandHardlineDeniedError(denied);

  const session = host.store.getSession(sessionId);
  if (!session) {
    throw new NotFoundError('Session', sessionId);
  }

  const workspaceRoot = session.workspaceId ? host.store.getWorkspace(session.workspaceId)?.rootPath : undefined;
  let cwd = workspaceRoot ?? host.repoRoot;
  let workspace: string | string[] = cwd;
  try {
    const effective = await resolveEffectiveWorkspace({
      store: host.store,
      session,
      repoRoot: host.repoRoot,
      stateDir: host.stateDir,
      isolatedWorkspaceRoot: workspaceRoot
    });
    cwd = effective.workspaceRoot;
    workspace = effective.workspaceRoots.map((r) => r.path);
  } catch {
    workspace = cwd;
  }
  let sandbox = host.sandbox;
  if (!sandbox) {
    sandbox = createAgentSandboxFromEnv();
    host.setSandbox(sandbox);
  }
  const decision = decideShellIsolation(options?.isolation, shellIsolationAvailability(sandbox.kind));
  if (!decision.ok) throw new Error(decision.message);
  if (
    decision.explicitDirect &&
    resolvePermissionMode(session.metadata, process.env) !== 'bypass' &&
    !bgRunDirectApproved(host, sessionId, command, options?.isolation)
  ) {
    throw new Error(DIRECT_ISOLATION_REFUSAL);
  }
  const job = host.store.createBackgroundJob({
    sessionId,
    command,
    status: 'running'
  });
  const ac = new AbortController();
  host.backgroundJobAborts.set(job.id, ac);
  sandbox
    .execute({
      command,
      cwd,
      workspace,
      signal: ac.signal,
      sessionId,
      allowNetwork: true,
      ...(decision.localMode === 'inherit' ? {} : { isolation: decision.localMode })
    })
    .then((result) => {
      host.backgroundJobAborts.delete(job.id);
      const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n') || '(no output)';
      const status = result.code === 0 && !result.signal ? 'completed' : 'error';
      settleBackgroundJob(host, job, status, `${output}\n[exit_code=${result.code ?? 'unknown'}; signal=${result.signal ?? 'none'}]`);
    }).catch((error) => {
      host.backgroundJobAborts.delete(job.id);
      settleBackgroundJob(host, job, 'error', String(error));
    });

  return job;
}

function bgRunDirectApproved(host: SpawnHost, sessionId: string, command: string, isolation: unknown): boolean {
  return approvalGrantsDirectIsolation(host.store.listApprovals(), sessionId, 'bg_run', { command, isolation });
}
