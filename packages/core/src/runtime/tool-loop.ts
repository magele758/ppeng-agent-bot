import {SourceLedger} from '../learning/sources.js';
import { executeLoadsBeforeEffects, runWithSkillManifest } from '../skills/skill-manifest-gate.js';
import type {SqliteStateStore} from '../storage.js';
import { SOURCE_SCOPE_APPROVAL_PREFIX, planSourceScopeHold, scopeDenialReason, sourceScopeVerdict } from '../learning/source-scope-approval.js';
import { getBoundSandboxSettingsStore, resolveSandboxMode } from '../sandbox/sandbox-settings.js';
import { highlightLatestSteer, registerSteerToolWave, steerRunningTools } from './steer-tools.js';
import { resolveSessionModelAdapter } from '../model/provider-catalog.js';
/**
 * Product adapter: ToolLoopDeps → A's ToolLoopHost.
 * Agent semantics (filter / approve / execute / persist / retry) live in A.
 */

import {
  filePolicyRequiresBashApproval,
  filePolicyRequiresPathApproval,
  type FileApprovalPolicy
} from '../approval/policy-loader.js';
import { lifecycleBlocks, runLifecycleHook } from '../hooks/lifecycle-hooks.js';
import { maybeExportOtelSpan } from '../otel.js';
import {
  HARDLINE_ERROR_CODE,
  HARDLINE_SIBLING_SKIPPED_CODE,
  formatCommandHardlineContent,
  hardlineCommandOfToolCall,
  matchCommandHardline,
  type CommandHardlineMatch
} from '../sandbox/command-hardline.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import { agentSandboxKindFromEnv } from '../sandbox/create-agent-sandbox.js';
import { resolvePermissionMode } from '../approval/permission-mode.js';
import { planDirectIsolationHold, shellIsolationAvailability } from '../sandbox/model-isolation.js';
import { stableJsonHash } from './helpers.js';
import { toolInfraProblem } from '../model/tool-result-problem.js';
import { maybeArchiveToolResult } from '../artifact/archive-tool-result.js';
import type { IngestionSettingsStore } from '../ingestion/settings.js';
import type { PagedArtifactManifest } from '../artifact/paged-artifact.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  HttpProblemDetails,
  MessagePart,
  ModelAdapter,
  ModelStreamChunk,
  ModelTurnInput,
  ModelTurnResult,
  RunContext,
  SessionRecord,
  TaskArtifact,
  TaskRecord,
  ToolContract
} from '../types.js';
import {
  compensateCompletedLifo,
  createCompensationTx,
  runWithCompensation,
  type CompletedWaveItem,
  checkToolApprovals as checkToolApprovalsA,
  executeSingleTool as executeSingleToolA,
  executeToolCalls as executeToolCallsA,
  filterValidToolCalls as filterValidToolCallsA,
  pairedToolCallIdsFromMessages,
  processToolResults as processToolResultsA,
  readDurableSettings,
  resolveToolEffectClass,
  runTurnWithRetries as runTurnWithRetriesA,
  callsNotCoveredBySessionGrant,
  stripAutoReviewFlags,
  type DurableJournalPort,
  type DurableSettingsStore,
  type DurableToolLoopContext,
  type FileApprovalPolicy as LoopFilePolicy,
  type ToolLoopHost,
  type ToolLoopResult,
  turnAbortSignal
} from '@ppeng/agent-loop';
import {
  getBoundSecretVault,
  parseSecretRefs,
  runWithSecretRefs
} from '../secrets/secret-vault.js';
import { stripSubagentDeniedTools } from './subagent-policy.js';

type ToolCallPart = Extract<MessagePart, { type: 'tool_call' }>;

export type ToolExecResult = {
  toolCallId: string;
  name: string;
  ok: boolean;
  content: string;
  isExternal?: boolean;
  artifacts?: TaskArtifact[];
  metadata?: Record<string, unknown>;
  problem?: HttpProblemDetails;
};

export type { FileApprovalPolicy };

export interface ToolLoopStore {
  assertCurrentWriter?(sessionId: string): void;
  appendMessage: (
    sessionId: string,
    role: 'tool' | 'user' | 'assistant' | 'system',
    parts: MessagePart[],
    opts?: { key?: string }
  ) => unknown;
  listApprovals: (filter?: { status?: ApprovalStatus }) => ApprovalRecord[];
  createApproval: (input: {
    sessionId: string;
    toolName: string;
    reason: string;
    args: Record<string, unknown>;
    idempotencyKey?: string;
    /** Audit citation copied onto the receipt. Omitted when the caller cited nothing. */
    authorizedBy?: string[];
  }) => ApprovalRecord;
  deleteApproval: (id: string) => void;
  getTask: (taskId: string) => TaskRecord | undefined;
  updateTask: (taskId: string, patch: { artifacts: TaskArtifact[] }) => unknown;
  foldMessages?(sessionId: string): Array<{ parts: MessagePart[] }>;
  getSession?(sessionId: string): SessionRecord | undefined;
}

export interface ToolLoopDeps {
  governanceStore?: SqliteStateStore;
  tools: ToolContract<any>[];
  store: ToolLoopStore;
  envApprovalPolicy: import('../approval/approval-policy.js').ApprovalPolicy | undefined;
  maxParallelToolCalls: number;
  modelAdapter: ModelAdapter;
  stateDir: string;
  emitTrace: (sessionId: string, event: { kind: string; payload?: Record<string, unknown> }) => void;
  runAfterToolExtension?: (ctx: {
    sessionId: string;
    tool: string;
    input?: unknown;
    ok: boolean;
    content: string;
  }) => Promise<{ systemMessage?: string } | void>;
  checkCapabilityPin?: (toolName: string, inputSchema: unknown) => {
    ok: boolean;
    reason?: string;
    expected?: string;
    actual?: string;
  };
  settingsStore?: IngestionSettingsStore;
  durableJournal?: DurableJournalPort;
  durableSettingsStore?: DurableSettingsStore;
  workspaceTx?: import('../durable/workspace-tx-manager.js').CompositeWorkspaceTxManager;
  onArtifactCreated?: (manifest: PagedArtifactManifest) => void;
  /** Arm the unattended-wake deny timer when a deadline was stored. */
  armUnattendedApproval?: (approval: ApprovalRecord) => void;
  /** Abort this run's controller. A newer writer owns a different signal and is left alone. */
  abortTurn?: (sessionId: string, signal?: AbortSignal) => void;
}

const SOURCE_UNAVAILABLE = 'Source unavailable.';
const SOURCE_UNAVAILABLE_STOPPED = 'Source unavailable. Stopped this turn. Do not call this tool again.';
const SOURCE_UNAVAILABLE_TOOLS = new Set(['memory_read', 'history_search', 'history_read']);
const unavailableBySignal = new WeakMap<AbortSignal, Set<string>>();
const unavailableByWriter = new Map<string, Set<string>>();

function turnSignal(context: RunContext): AbortSignal | undefined {
  return turnAbortSignal(context.abortSignal) ?? context.abortSignal;
}

const SOURCE_UNAVAILABLE_CODE = 'SOURCE_UNAVAILABLE';

function argumentRef(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const ref = (args as { ref?: unknown }).ref;
  return typeof ref === 'string' && ref.length > 0 ? ref : undefined;
}

function jsonUnavailableRef(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { error_code?: unknown; ref?: unknown };
    if (parsed.error_code !== SOURCE_UNAVAILABLE_CODE) return undefined;
    return typeof parsed.ref === 'string' ? parsed.ref : '';
  } catch {
    return undefined;
  }
}

function jsonUnavailableKey(name: string, ref: string): string {
  return `json\0${name}\0${ref}`;
}

/** Same source already returned JSON SOURCE_UNAVAILABLE. Do not execute again. Stop the turn. */
function repeatedJsonUnavailable(
  deps: ToolLoopDeps,
  context: RunContext,
  name: string,
  args: unknown
): { ok: false; content: string } | undefined {
  if (!SOURCE_UNAVAILABLE_TOOLS.has(name)) return undefined;
  const ref = argumentRef(args);
  if (!ref || !unavailableSeen(context).has(jsonUnavailableKey(name, ref))) return undefined;
  endTurn(deps, context, context.session.id, { reason: 'source_unavailable', tool: name });
  return { ok: false, content: SOURCE_UNAVAILABLE_STOPPED };
}

function noteJsonUnavailable(context: RunContext, name: string, args: unknown, content: string): void {
  if (!SOURCE_UNAVAILABLE_TOOLS.has(name)) return;
  const fromBody = jsonUnavailableRef(content);
  if (fromBody === undefined) return;
  const ref = argumentRef(args) || fromBody;
  if (!ref) return;
  unavailableSeen(context).add(jsonUnavailableKey(name, ref));
}

function unavailableSeen(context: RunContext): Set<string> {
  const signal = turnSignal(context);
  if (signal) {
    let seen = unavailableBySignal.get(signal);
    if (!seen) {
      seen = new Set();
      unavailableBySignal.set(signal, seen);
    }
    return seen;
  }
  const key = `${context.session.id}\0${context.session.activeWriterRunId ?? ''}`;
  let seen = unavailableByWriter.get(key);
  if (!seen) {
    if (unavailableByWriter.size > 200) unavailableByWriter.clear();
    seen = new Set();
    unavailableByWriter.set(key, seen);
  }
  return seen;
}

function endTurn(deps: ToolLoopDeps, context: RunContext, sessionId: string, recovery?: { reason: string; tool: string }): void {
  if (recovery) {
    deps.emitTrace(sessionId, {
      kind: 'recovery_abort',
      payload: { reason: recovery.reason, tool: recovery.tool, trigger: recovery.reason }
    });
  }
  deps.abortTurn?.(sessionId, turnSignal(context));
}

function finishToolResult(
  deps: ToolLoopDeps,
  context: RunContext,
  name: string,
  result: { ok: boolean; content: string }
): { ok: boolean; content: string } {
  const content = result.content ?? '';
  if (SOURCE_UNAVAILABLE_TOOLS.has(name) && content === SOURCE_UNAVAILABLE) {
    const seen = unavailableSeen(context);
    if (seen.has(name)) {
      endTurn(deps, context, context.session.id, { reason: 'source_unavailable', tool: name });
      return { ...result, ok: false, content: SOURCE_UNAVAILABLE_STOPPED };
    }
    seen.add(name);
    return result;
  }
  if (content.includes('not in skill manifest allowTools')) {
    endTurn(deps, context, context.session.id);
    return { ...result, ok: false, content: 'Stopped: skill manifest rejected this tool. Do not retry it this turn.' };
  }
  if (
    name === 'load_skill' &&
    result.ok === false &&
    content.endsWith("is not enabled for this turn's allowedSkills. Stop. Do not load another name.")
  ) {
    endTurn(deps, context, context.session.id);
    return { ...result, ok: false, content: 'Stopped. This load_skill name is outside this turn. Do not load another name.' };
  }
  return result;
}

function wrapSkillManifestTools(
  tools: ToolContract<Record<string, unknown>>[]
): ToolContract<Record<string, unknown>>[] {
  return tools.map((tool) => ({
    ...tool,
    execute: (context, args) => runWithSkillManifest(context, tool.name, args, () => tool.execute(context, args))
  }));
}

function withTurnStops(
  deps: ToolLoopDeps,
  tools: ToolContract<Record<string, unknown>>[]
): ToolContract<Record<string, unknown>>[] {
  return tools.map((tool) => ({
    ...tool,
    execute: async (context, args) => {
      const repeated = repeatedJsonUnavailable(deps, context, tool.name, args);
      if (repeated) return repeated;
      const result = finishToolResult(deps, context, tool.name, await tool.execute(context, args));
      noteJsonUnavailable(context, tool.name, args, result.content);
      return result;
    }
  }));
}

export function toolsForTurn(deps: ToolLoopDeps, turnTools?: ToolContract<any>[]): ToolContract<Record<string, unknown>>[] {
  const tools=wrapSkillManifestTools((turnTools ?? deps.tools) as ToolContract<Record<string, unknown>>[]);
  if(!deps.governanceStore)return withTurnStops(deps, tools);
  const ledger=new SourceLedger(deps.governanceStore);
  return withTurnStops(deps, tools.map(tool=>({...tool,execute:async(context,args)=>{
    ledger.observe(context.session.id);
    const verdict=sourceScopeVerdict(deps.store,ledger,context.session.id,tool,args);
    if(verdict!=='allowed'&&verdict!=='approved'){
      endTurn(deps, context, context.session.id);
      return {ok:false,content:JSON.stringify({error:'source_scope_denied',tool:tool.name,approval:verdict,terminal:true,reason:`${scopeDenialReason(context.session,verdict)} Do not rewrite the command and run it again.`})};
    }
    const result=await tool.execute(context,args);
    if(result.content.includes('«external'))ledger.record(context.session.id,{kind:'tool',ref:tool.name+':'+Date.now(),label:tool.name});
    return result;
  }})));
}

/** PTC and harvested cells call tool.execute directly. Bind the same turn stops. */
export function toolsForCellExecution(
  input: {
    tools: ToolContract<any>[];
    store: ToolLoopStore;
    modelAdapter: ModelAdapter;
    stateDir: string;
    emitTrace: ToolLoopDeps['emitTrace'];
    sessionAbortControllers: Map<string, AbortController>;
    governanceStore?: SqliteStateStore;
  },
  cellTools: ToolContract<any>[]
): ToolContract<Record<string, unknown>>[] {
  return toolsForTurn({
    tools: input.tools,
    store: input.store,
    governanceStore: input.governanceStore,
    envApprovalPolicy: undefined,
    maxParallelToolCalls: 1,
    modelAdapter: input.modelAdapter,
    stateDir: input.stateDir,
    emitTrace: input.emitTrace,
    abortTurn(sessionId, signal) {
      const controller = input.sessionAbortControllers.get(sessionId);
      if (!controller || controller.signal.aborted) return;
      if (signal && controller.signal !== signal) return;
      controller.abort();
    }
  }, cellTools);
}

function adaptFilePolicy(policy: FileApprovalPolicy | undefined): LoopFilePolicy | undefined {
  if (!policy) return undefined;
  return {
    requireApprovalForBash: Boolean(policy.bashCommandPatterns?.length),
    requiresBashApproval: (cmd) => filePolicyRequiresBashApproval(policy, cmd),
    requiresPathApproval: (toolName, path) => filePolicyRequiresPathApproval(policy, toolName, path)
  };
}

function hostFromDeps(deps: ToolLoopDeps): ToolLoopHost {
  return {
    env: process.env,
    savedShellIsolation: () => resolveSandboxMode(getBoundSandboxSettingsStore(), process.env),
    assertSessionWritable: (sessionId) => deps.store.assertCurrentWriter?.(sessionId),
    readSession: (sessionId) => deps.store.getSession?.(sessionId),
    gateDirtyInput: true,
    appendMessage: (sessionId, role, parts, opts) => {
      deps.store.appendMessage(sessionId, role, parts, opts);
    },
    listApprovals: (filter) => deps.store.listApprovals(filter),
    createApproval: (input) => {
      const approval = deps.store.createApproval(input);
      deps.armUnattendedApproval?.(approval);
      return approval;
    },
    deleteApproval: (id) => deps.store.deleteApproval(id),
    getTask: (taskId) => deps.store.getTask(taskId),
    updateTask: (taskId, patch) => {
      deps.store.updateTask(taskId, patch);
    },
    emitTrace: deps.emitTrace,
    abortTurn: deps.abortTurn,
    exportToolSpan: ({ sessionId, toolName, ok }) => {
      void maybeExportOtelSpan(process.env, deps.stateDir, sessionId, `tool.${toolName}`, {
        ok: String(ok)
      });
    },
    runLifecycleHook: async (input) => {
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
    runAfterToolExtension: deps.runAfterToolExtension,
    checkCapabilityPin: deps.checkCapabilityPin,
    archiveToolResult: ({ sessionId, toolName, content }) =>
      maybeArchiveToolResult({
        stateDir: deps.stateDir,
        sessionId,
        toolName,
        content,
        settingsStore: deps.settingsStore,
        onCreated: deps.onArtifactCreated
      }),
    redactSecrets: (content) => redactToolContent(content, process.env),
    compensate: (items) => compensateCompletedLifo(items),
    pairedToolCallIds: (sessionId) => pairedToolCallIdsFromMessages(foldMessagesOf(deps.store, sessionId))
  };
}

function foldMessagesOf(
  store: ToolLoopStore,
  sessionId: string
): Array<{ parts: MessagePart[] }> {
  if (!store.foldMessages) return [];
  return store.foldMessages(sessionId);
}

function envHost(): ToolLoopHost {
  return {
    env: process.env,
    appendMessage() {},
    listApprovals() {
      return [];
    },
    createApproval() {
      throw new Error('runTurnWithRetries host does not persist approvals');
    },
    deleteApproval() {},
    getTask() {
      return undefined;
    },
    updateTask() {},
    emitTrace() {}
  };
}

export function filterValidToolCalls(
  deps: ToolLoopDeps,
  toolCalls: ToolCallPart[],
  allowExternalAiTools: boolean,
  sessionId: string,
  turnTools?: ToolContract<any>[]
): ToolCallPart[] {
  return filterValidToolCallsA(
    hostFromDeps(deps),
    toolsForTurn(deps, turnTools),
    toolCalls,
    allowExternalAiTools,
    sessionId
  );
}

/**
 * Hardline commands are refused before any approval is considered, in every
 * permission mode. Sibling calls in the same wave get a paired "not executed"
 * result so tool_call/tool_result stay balanced. The gate inside execute stays
 * as the second line for approvals created before this check existed.
 */
function refuseHardlineToolCalls(
  deps: ToolLoopDeps,
  validToolCalls: ToolCallPart[],
  session: SessionRecord
): boolean {
  const hits = new Map<string, CommandHardlineMatch>();
  for (const call of validToolCalls) {
    const command = hardlineCommandOfToolCall(call.name, call.input);
    if (command === undefined) continue;
    const match = matchCommandHardline(command);
    if (match) hits.set(call.toolCallId, match);
  }
  if (hits.size === 0) return false;

  deps.store.appendMessage(
    session.id,
    'tool',
    validToolCalls.map((call): MessagePart => {
      const match = hits.get(call.toolCallId);
      if (match) {
        const content = formatCommandHardlineContent(match);
        return {
          type: 'tool_result',
          toolCallId: call.toolCallId,
          name: call.name,
          ok: false,
          content,
          problem: toolInfraProblem(call.name, call.toolCallId, HARDLINE_ERROR_CODE, match.reason, {
            title: 'Blocked by command hardline',
            status: 403
          })
        };
      }
      return {
        type: 'tool_result',
        toolCallId: call.toolCallId,
        name: call.name,
        ok: false,
        content: JSON.stringify({
          error: 'not executed: another tool call in this wave was refused by the command hardline',
          error_code: HARDLINE_SIBLING_SKIPPED_CODE
        })
      };
    })
  );
  for (const [toolCallId, match] of hits) {
    const call = validToolCalls.find((c) => c.toolCallId === toolCallId);
    deps.emitTrace(session.id, {
      kind: 'command_hardline_denied',
      payload: { tool: call?.name, ruleId: match.ruleId, toolCallId }
    });
  }
  return true;
}

export function checkToolApprovals(
  deps: ToolLoopDeps,
  validToolCalls: ToolCallPart[],
  context: RunContext,
  filePolicy: FileApprovalPolicy | undefined,
  session: SessionRecord,
  turnTools?: ToolContract<any>[],
  closure?: { reported: boolean; ids: string[] }
): 'waiting' | 'skip' | 'proceed' {
  if (closure) closure.reported = true;
  if (refuseHardlineToolCalls(deps, validToolCalls, session)) return 'skip';
  const decision = checkToolApprovalsA(
    hostFromDeps(deps),
    toolsForTurn(deps, turnTools),
    validToolCalls,
    context,
    adaptFilePolicy(filePolicy),
    session,
    deps.envApprovalPolicy,
    closure
  );
  if (decision !== 'proceed') return decision;
  if (holdDirectIsolation(deps, validToolCalls, session) === 'waiting') return 'waiting';
  return holdSourceScope(deps, validToolCalls, session, turnTools ?? deps.tools);
}

/** Assembled-loop path: file policy is already the loop shape. */
export function checkToolApprovalsForLoop(
  deps: ToolLoopDeps,
  validToolCalls: ToolCallPart[],
  context: RunContext,
  filePolicy: LoopFilePolicy | undefined,
  session: SessionRecord,
  turnTools: ToolContract<any>[] | undefined,
  envApprovalPolicy: ToolLoopDeps['envApprovalPolicy'],
  closure?: { reported: boolean; ids: string[] }
): 'waiting' | 'skip' | 'proceed' {
  if (closure) closure.reported = true;
  if (refuseHardlineToolCalls(deps, validToolCalls, session)) return 'skip';
  const decision = checkToolApprovalsA(
    hostFromDeps(deps),
    toolsForTurn(deps, turnTools),
    validToolCalls,
    context,
    filePolicy,
    session,
    envApprovalPolicy,
    closure
  );
  if (decision !== 'proceed') return decision;
  if (holdDirectIsolation(deps, validToolCalls, session) === 'waiting') return 'waiting';
  return holdSourceScope(deps, validToolCalls, session, turnTools ?? deps.tools);
}

function holdSourceScope(
  deps: ToolLoopDeps,
  calls: ToolCallPart[],
  session: SessionRecord,
  tools: ToolContract<any>[]
): 'waiting' | 'proceed' {
  if (!deps.governanceStore) return 'proceed';
  const ledger = new SourceLedger(deps.governanceStore);
  ledger.observe(session.id);
  const plan = planSourceScopeHold(deps.store, ledger, session, tools, callsNotCoveredBySessionGrant(calls, session.metadata));
  for (const item of plan.create) {
    const args = stripAutoReviewFlags(item.input);
    hostFromDeps(deps).createApproval({
      sessionId: session.id,
      toolName: item.name,
      reason: `Approval required: ${item.name} would act on content from outside this chat (source scope)`,
      args,
      idempotencyKey: `${SOURCE_SCOPE_APPROVAL_PREFIX}${item.name}:${ledger.approvalFloor(session.id)}:${stableJsonHash(item.name, args)}`
    });
  }
  return plan.wait ? 'waiting' : 'proceed';
}

function holdDirectIsolation(
  deps: ToolLoopDeps,
  calls: ToolCallPart[],
  session: SessionRecord
): 'waiting' | 'proceed' {
  if (resolvePermissionMode(session.metadata, process.env) === 'bypass') return 'proceed';
  const plan = planDirectIsolationHold(
    callsNotCoveredBySessionGrant(calls, session.metadata),
    deps.store.listApprovals(),
    session.id,
    shellIsolationAvailability(agentSandboxKindFromEnv(process.env))
  );
  for (const item of plan.create) {
    hostFromDeps(deps).createApproval({
      sessionId: session.id,
      toolName: item.toolName,
      reason: `Approval required to run ${item.toolName} without OS isolation`,
      args: item.args,
      idempotencyKey: `direct-isolation:${item.toolName}:${stableJsonHash(item.toolName, item.args)}`
    });
  }
  return plan.wait ? 'waiting' : 'proceed';
}

export async function executeSingleTool(
  deps: ToolLoopDeps,
  toolCall: ToolCallPart,
  context: RunContext,
  allowExternalAiTools: boolean,
  sessionId: string,
  completed?: CompletedWaveItem[]
): Promise<ToolExecResult> {
  return executeSingleToolA(
    hostFromDeps(deps),
    toolsForTurn(deps),
    toolCall,
    context,
    allowExternalAiTools,
    sessionId,
    completed
  );
}

function findCommittedFoldedResult(
  store: ToolLoopStore,
  sessionId: string,
  toolCallId: string
): { ok: boolean; content: string; name: string } | undefined {
  const folded = foldMessagesOf(store, sessionId);
  for (let i = folded.length - 1; i >= 0; i -= 1) {
    for (const part of folded[i]!.parts) {
      if (part.type === 'tool_result' && part.toolCallId === toolCallId) {
        return { ok: part.ok, content: part.content, name: part.name };
      }
    }
  }
  return undefined;
}

function hasDeferredWaveMedia(result: { images?: unknown[]; media?: unknown[]; metadata?: Record<string, unknown> }): boolean {
  if (result.images?.length || result.media?.length) return true;
  const a2ui = result.metadata?.a2uiMessages;
  return Array.isArray(a2ui) && a2ui.length > 0;
}

function buildLazySavepointHooks(
  deps: ToolLoopDeps,
  context: RunContext,
  sessionId: string,
  settings: ReturnType<typeof readDurableSettings>
): Pick<DurableToolLoopContext, 'ensureWaveSavepoint' | 'onWaveSettled'> {
  const tx = deps.workspaceTx;
  const journal = deps.durableJournal;
  const runId = context.durableRunId;
  if (settings.mode !== 'atomic_workspace' || !tx || !journal || !runId) return {};
  let waveScopeId: string | undefined;
  let waveSavepointId: string | undefined;
  let pending: Promise<string | undefined> | undefined;
  const ensureScopeId = async (): Promise<string> => {
    const existing = journal.getRun(runId)?.txScopeId;
    if (existing && tx.loadScope(existing)) return existing;
    const workspaceRoot = context.workspaceRoot ?? context.repoRoot;
    const handle = await tx.beginScope({
      sessionId,
      runId,
      workspaceRoot,
      mode: 'in_place',
      backend: settings.workspaceBackend,
      savepointTimeoutMs: settings.savepointTimeoutMs,
    });
    journal.updateRun(runId, { txScopeId: handle.scopeId });
    return handle.scopeId;
  };
  return {
    ensureWaveSavepoint: async (tool) => {
      if (resolveToolEffectClass(tool) !== 'workspace_fs') return undefined;
      if (waveSavepointId) return waveSavepointId;
      pending ??= (async () => {
        waveScopeId = await ensureScopeId();
        const sp = await tx.savepoint(waveScopeId, `turn-${context.durableTurn ?? 0}`);
        waveSavepointId = sp.id;
        return sp.id;
      })();
      return pending;
    },
    onWaveSettled: async () => {
      if (!waveScopeId) return;
      await tx.capturePostState(waveScopeId);
    },
  };
}

function attachCoreDurableHost(
  baseHost: ToolLoopHost,
  deps: ToolLoopDeps,
  context: RunContext,
  sessionId: string
): ToolLoopHost {
  if (!deps.durableJournal || !context.durableRunId) return baseHost;
  const settings = readDurableSettings(deps.durableSettingsStore);
  if (settings.mode === 'off') return baseHost;
  const savepointHooks = buildLazySavepointHooks(deps, context, sessionId, settings);
  const durable: DurableToolLoopContext = {
    journal: deps.durableJournal,
    runId: context.durableRunId,
    sessionId,
    turn: context.durableTurn ?? 0,
    waveIndex: 0,
    fencingEpoch: context.durableFencingEpoch ?? 1,
    restartLimit: settings.restartLimit,
    getCommittedToolResult: (toolCallId) => findCommittedFoldedResult(deps.store, sessionId, toolCallId),
    persistSingleToolResult: (result, call) => {
      if (result.hold === 'approval' || hasDeferredWaveMedia(result)) return undefined;
      const task = context.session.taskId ? deps.store.getTask(context.session.taskId) : undefined;
      processToolResultsA(baseHost, [result as ToolLoopResult], [call], context.session, task, sessionId);
      const folded = foldMessagesOf(deps.store, sessionId);
      const last = folded.at(-1) as { seq?: number } | undefined;
      return typeof last?.seq === 'number' ? last.seq : undefined;
    },
    ...savepointHooks,
  };
  return {
    ...baseHost,
    durable,
    waveRollbackPolicy: settings.waveRollbackPolicy,
  };
}

export async function executeToolCalls(
  deps: ToolLoopDeps,
  validToolCalls: ToolCallPart[],
  context: RunContext,
  allowExternalAiTools: boolean,
  sessionId: string,
  turnTools?: ToolContract<any>[]
): Promise<ToolExecResult[]> {
  const visible = stripSubagentDeniedTools(context.session, turnTools ?? deps.tools);
  const execDeps = { ...deps, tools: visible };
  const vault = getBoundSecretVault();
  const secretValues = vault ? vault.resolveNamed(parseSecretRefs(context.session.metadata)) : {};
  const tx = createCompensationTx();
  const wave = registerSteerToolWave(deps.store, sessionId, validToolCalls, context);
  const baseHost: ToolLoopHost = { ...hostFromDeps(execDeps), toolExecutionScope: call => wave.scope(call) };
  const execHost = attachCoreDurableHost(baseHost, execDeps, context, sessionId);
  const run = () =>
    executeLoadsBeforeEffects(validToolCalls, (batch) =>
      executeToolCallsA(
        execHost,
        toolsForTurn(execDeps),
        batch,
        context,
        allowExternalAiTools,
        sessionId,
        deps.maxParallelToolCalls
      )
    );
  try {
    await reviewUnreadSteerBeforeLaunch(deps, context, sessionId);
    return await runWithSecretRefs(secretValues, () => runWithCompensation(tx, run));
  }
  finally { wave.close(); }
}

/** An interjection may arrive during generation, before a live tool wave exists. */
async function reviewUnreadSteerBeforeLaunch(deps: ToolLoopDeps, context: RunContext, sessionId: string): Promise<void> {
  const store = deps.governanceStore;
  const item = store?.listUnclaimedInbox(sessionId).findLast(item =>
    item.target === 'next-step' && item.role === 'user' && item.key?.startsWith('human-steer:'));
  if (!store || !item) return;
  await steerRunningTools({
    owner: deps.store, sessionId, text: item.text, messages: store.foldMessages(sessionId),
    model: () => resolveSessionModelAdapter(store, store.getSession(sessionId) ?? context.session, process.env, deps.modelAdapter),
    trace: event => deps.emitTrace(sessionId, event)
  });
}

export function processToolResults(
  deps: ToolLoopDeps,
  results: ToolExecResult[],
  validToolCalls: ToolCallPart[],
  session: SessionRecord,
  task: TaskRecord | undefined,
  sessionId: string,
  onModelStreamChunk?: (chunk: ModelStreamChunk) => void
): void {
  processToolResultsA(
    hostFromDeps(deps),
    results as ToolLoopResult[],
    validToolCalls,
    session,
    task,
    sessionId,
    onModelStreamChunk
  );
}

export async function runTurnWithRetries(
  modelAdapter: ModelAdapter,
  input: ModelTurnInput & { signal?: AbortSignal },
  onStream?: (chunk: ModelStreamChunk) => void,
  opts?: { maxRetries?: number }
): Promise<ModelTurnResult> {
  return runTurnWithRetriesA(envHost(), modelAdapter, { ...input, messages: highlightLatestSteer(input.messages) }, onStream, opts);
}
