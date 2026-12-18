import { createHash } from 'node:crypto';
import {
  BotGoalService,
  canonicalBotIdFromSession,
  contextHasApprovalPolicy,
  createLogger,
  deliverLiveGoalSteer,
  filePolicyRequiresPathApproval,
  goalAlias,
  loadPolicyFromRepo,
  mergeApprovalPolicies,
  parseApprovalPolicyFromEnv,
  policyRequiresApproval,
  redactToolContent,
  retargetGoal,
  sessionOwnerId,
  type ApprovalPolicy,
  type ApprovalRecord,
  type BotGoal,
  type RawAgentRuntime,
  type RunContext,
  type SessionRecord,
  type ToolContract,
  type ToolExecutionResult
} from '@ppeng/agent-core';
import { normalizeApprovalPath } from './realtime-voice-tool-policy.js';

export const VOICE_GATEWAY_TOOL_NAMES = [
  'inspect_goals', 'dispatch_agent_task', 'steer_or_cancel_goal', 'get_task_result', 'respond_approval'
] as const;

export interface VoiceGoalChangedEvent {
  botId: string;
  goalId: string;
  alias?: string;
  revision: number;
  status: string;
  title?: string;
  summary?: string;
}

export interface VoiceDualBrainToolDeps {
  runtime: RawAgentRuntime;
  sessionId: string;
  callId: string;
  onGoalChanged?: (event: VoiceGoalChangedEvent) => void;
  wakeGoalScheduler?: () => void;
}

type Args = Record<string, unknown>;
type BotScope = { botId: string; service: BotGoalService };
type GoalCommand = { action: 'steer' | 'retarget'; instruction: string } | { action: 'pause' | 'resume' | 'cancel' };
type GoalAction = GoalCommand['action'];
type ApprovalDecision = 'status' | 'approve' | 'reject';

const log = createLogger('realtime-voice-gateway');
const MAX_TASK_LENGTH = 2000;
const MAX_REF_LENGTH = 160;
const MAX_CRITERIA = 8;
const MAX_CRITERION_LENGTH = 300;
const MAX_GOALS = 10;
const MAX_PENDING_APPROVALS = 10;
const MAX_DEDUP_ENTRIES = 128;
const GOAL_ACTIONS: readonly GoalAction[] = ['steer', 'retarget', 'pause', 'resume', 'cancel'];
const APPROVAL_DECISIONS: readonly ApprovalDecision[] = ['status', 'approve', 'reject'];
const APPROVAL_STATUS_BY_DECISION = { approve: 'approved', reject: 'rejected' } as const;
const APPROVABLE_READ_TOOLS = new Set(['read_file', 'grep_files', 'glob_files', 'read_chat_attachment', 'search_chat_attachment']);
const VOICE_INITIATED_REASON = /voiceInitiated|voice_approval:/iu;
const POLICY_MANDATED_REASON = /policyMandated|policy[- ]mandated|path_policy|tool_policy|path[- ]?restrict|protected path|auto-review|high[- ]risk|bypass|pretooluse|\bhook\b|钩子|高风险|高危|绕过|路径受限|策略强制/iu;
const EVIDENCE_REF = /^(?:session_[a-z0-9_-]+:(?:\d+|msg_[a-z0-9_-]+):\d+|artifact:[a-z0-9._/-]+)(?=\s|$)/iu;

class VoiceInputError extends Error {}

function response(payload: Args & { ok: boolean }): ToolExecutionResult {
  return { ok: payload.ok, content: JSON.stringify(payload) };
}

function failure(code: string, spokenHint: string): ToolExecutionResult {
  return response({ ok: false, code, spokenHint });
}

function shortText(value: string, max: number): string {
  return redactToolContent(value).replace(/\s+/gu, ' ').trim().slice(0, max);
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new VoiceInputError(`Invalid ${field}. 请核对参数后重试。`);
  }
  return value.trim();
}

function requiredText(value: unknown, field: string, max: number): string {
  const text = optionalText(value, field, max);
  if (text === undefined) throw new VoiceInputError(`${field} is required. 请提供对应内容。`);
  return text;
}

function integerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function optionalInteger(value: unknown, field: string, minimum = Number.MIN_SAFE_INTEGER, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined) return undefined;
  if (!integerInRange(value, minimum, maximum)) {
    throw new VoiceInputError(`Invalid ${field}. 请提供范围内的整数。`);
  }
  return value;
}

function readCriteria(input: unknown): string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.length || input.length > MAX_CRITERIA) {
    throw new VoiceInputError('Supply a short list of completion criteria. 请提供简短的验收条件列表。');
  }
  return input.map(criterion => requiredText(criterion, 'criterion', MAX_CRITERION_LENGTH));
}

function samePrincipal(a: SessionRecord, b: SessionRecord): boolean {
  return sessionOwnerId(a) === sessionOwnerId(b) && a.metadata.tenantId === b.metadata.tenantId;
}

function isOwnedChild(parent: SessionRecord, child: SessionRecord | undefined): child is SessionRecord {
  return child !== undefined && samePrincipal(parent, child) && child.metadata.canonicalBotChat !== true;
}

function scopedBot(runtime: RawAgentRuntime, session: SessionRecord): BotScope | undefined {
  const botId = canonicalBotIdFromSession(session);
  if (!botId || session.mode !== 'chat' || !runtime.store.getBot(botId)) return undefined;
  return { botId, service: new BotGoalService(runtime.store, Date.now, session.id) };
}

/** A scoped child must have a durable parent chain and the same user and tenant. */
function scopedChildChain(runtime: RawAgentRuntime, parent: SessionRecord, childId: string): SessionRecord[] {
  const seen = new Set<string>();
  const chain: SessionRecord[] = [];
  let id: string | undefined = childId;
  while (id && !seen.has(id)) {
    if (id === parent.id) return chain;
    seen.add(id);
    const child = runtime.getSession(id);
    if (!isOwnedChild(parent, child)) break;
    chain.push(child);
    id = child.parentSessionId;
  }
  return [];
}

function approvalView(approval: ApprovalRecord) {
  return { approvalId: approval.id, toolName: approval.toolName, status: approval.status };
}

function goalIdentity(goal: BotGoal) {
  return { goalId: goal.id, alias: goalAlias(goal.seq), revision: goal.revision, status: goal.status };
}

function goalTitle(goal: BotGoal): string {
  return shortText(goal.title, 120);
}

function linkedExecutionSessions(execution: { sessionId?: string; runRef?: string }): string[] {
  const ids = execution.sessionId ? [execution.sessionId] : [];
  if (execution.runRef?.startsWith('session:')) ids.push(execution.runRef.slice('session:'.length));
  return ids;
}

function belongsToGoal(chain: SessionRecord[], goal: BotGoal, linkedSessions: Set<string>): boolean {
  const boundGoal = chain.find(child => child.metadata.botGoalScopeSessionId === goal.sessionId)?.metadata.botGoalId;
  if (boundGoal !== undefined) return boundGoal === goal.id;
  return chain.some(child => linkedSessions.has(child.id));
}

function goalExecutionSessions(scope: BotScope, goal: BotGoal): Set<string> {
  return new Set(scope.service.executions(scope.botId, goal.id).flatMap(linkedExecutionSessions));
}

function goalView(
  scope: BotScope,
  goal: BotGoal,
  scopedApprovals: ReadonlyArray<{ approval: ApprovalRecord; chain: SessionRecord[] }>
) {
  const linkedSessions = goalExecutionSessions(scope, goal);
  const pendingApprovals = scopedApprovals.filter(({ chain }) => belongsToGoal(chain, goal, linkedSessions));
  return {
    ...goalIdentity(goal), title: goalTitle(goal), progress: shortText(goal.progress, 420),
    pendingApprovals: pendingApprovals.slice(0, MAX_PENDING_APPROVALS).map(({ approval }) => approvalView(approval))
  };
}

function inspectBotGoals(
  runtime: RawAgentRuntime, session: SessionRecord, scope: BotScope, approvals: ApprovalRecord[], limit: number, ref?: string
) {
  const selected = ref ? scope.service.get(scope.botId, ref) : undefined;
  if (ref && !selected) return undefined;
  const scopedApprovals = approvals.flatMap(approval => {
    const chain = scopedChildChain(runtime, session, approval.sessionId);
    return chain.length ? [{ approval, chain }] : [];
  });
  const goals = selected ? [selected] : scope.service.list(scope.botId).slice(0, limit);
  return goals.map(goal => goalView(scope, goal, scopedApprovals));
}

function inspectGoals(runtime: RawAgentRuntime, session: SessionRecord, args: Args): ToolExecutionResult {
  const ref = optionalText(args.ref, 'ref', MAX_REF_LENGTH);
  const limit = optionalInteger(args.limit, 'limit', 1, MAX_GOALS) ?? 5;
  const scope = scopedBot(runtime, session);
  const approvals = runtime.listApprovals('pending');
  const goals = scope ? inspectBotGoals(runtime, session, scope, approvals, limit, ref) : [];
  if (!goals) return goalNotFound();
  const pendingApprovals = approvals.filter(approval => approval.sessionId === session.id);
  return response({
    ok: true, goals, pendingApprovals: pendingApprovals.slice(0, MAX_PENDING_APPROVALS).map(approvalView),
    sessionStatus: session.status
  });
}

function goalNotFound(): ToolExecutionResult {
  return failure('goal_not_found', 'Goal not found in this conversation. 当前会话没有这个目标。');
}

function publishGoalChange(deps: VoiceDualBrainToolDeps, goal: BotGoal): void {
  try {
    deps.onGoalChanged?.({
      botId: goal.botId, ...goalIdentity(goal), title: goalTitle(goal),
      summary: shortText(goal.progress, 420) || undefined
    });
  } catch {
    log.warn('Voice goal listener failed', { callId: deps.callId, goalId: goal.id });
  }
}

function wakeScheduler(deps: VoiceDualBrainToolDeps): void {
  if (deps.wakeGoalScheduler) {
    try {
      deps.wakeGoalScheduler();
      return;
    } catch {
      log.warn('Voice goal wake callback failed', { callId: deps.callId });
    }
  }
  setImmediate(async () => {
    try {
      if (deps.runtime.store.db.isOpen) await deps.runtime.runScheduler({ background: true });
    } catch {
      log.warn('Voice goal scheduler wake failed', { callId: deps.callId });
    }
  });
}

function dispatchSource(sessionId: string, objective: string, requestId: string | undefined): string {
  const implicitKey = objective.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  const key = requestId === undefined ? ['objective', implicitKey] : ['request', requestId];
  return 'voice-dispatch:' + createHash('sha256').update(JSON.stringify([sessionId, ...key])).digest('hex');
}

function rememberDispatch(cache: Map<string, string>, sourceMessageId: string, goalId: string): void {
  if (cache.size >= MAX_DEDUP_ENTRIES && !cache.has(sourceMessageId)) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(sourceMessageId, goalId);
}

function dispatchReceipt(goal: BotGoal, deduplicated: boolean): ToolExecutionResult {
  return response({
    ok: true, ...goalIdentity(goal), ...(deduplicated ? { deduplicated: true } : {}),
    spokenHint: deduplicated ? 'This task is already recorded. 这项任务已受理。'
      : 'Task queued for the background agent. 任务已排队，我会在有进展时告诉你。'
  });
}

function dispatchTask(deps: VoiceDualBrainToolDeps, cache: Map<string, string>, session: SessionRecord, args: Args): ToolExecutionResult {
  const objective = requiredText(args.objective, 'objective', MAX_TASK_LENGTH);
  const criteria = readCriteria(args.criteria);
  const priority = optionalInteger(args.priority, 'priority');
  const requestId = optionalText(args.requestId, 'requestId', MAX_REF_LENGTH);
  const scope = scopedBot(deps.runtime, session);
  if (!scope) {
    return response({
      ok: false, code: 'bot_session_required', sessionStatus: session.status,
      spokenHint: 'Open a Bot conversation to queue this task. 请在 Bot 会话中派发后台任务。'
    });
  }

  const { botId, service } = scope;
  const sourceMessageId = dispatchSource(session.id, objective, requestId);
  const cachedGoalId = cache.get(sourceMessageId);
  const { goal, deduplicated } = deps.runtime.store.transaction(() => {
    const cached = cachedGoalId && service.get(botId, cachedGoalId);
    const existing = cached || service.findBySource(botId, sourceMessageId);
    if (existing) return { goal: existing, deduplicated: true };
    const goal = service.create({
      botId, sessionId: session.id, title: objective.slice(0, 120), objective, sourceMessageId,
      completionCriteria: criteria, priority, resumeRequested: true
    });
    return { goal, deduplicated: false };
  });
  rememberDispatch(cache, sourceMessageId, goal.id);
  if (!deduplicated) {
    publishGoalChange(deps, goal);
    wakeScheduler(deps);
  }

  return dispatchReceipt(goal, deduplicated);
}

function controlConflict(goal: BotGoal): ToolExecutionResult {
  return response({
    ok: false, code: 'revision_conflict', httpStatus: 409, ...goalIdentity(goal),
    spokenHint: 'The goal changed. Confirm the action against the latest revision. 目标已更新，请确认是否按最新版本操作。'
  });
}

function retargetPatch(goal: BotGoal, action: 'steer' | 'retarget', instruction: string) {
  if (action === 'steer') return { steer: instruction };
  const updateDefaultCriterion = goal.completionCriteria.length === 1 && goal.completionCriteria[0] === goal.objective;
  return { objective: instruction, ...(updateDefaultCriterion ? { completionCriteria: [instruction] } : {}) };
}

function runningChildIds(scope: BotScope, goal: BotGoal): string[] {
  const running = scope.service.executions(scope.botId, goal.id).filter(item => item.status === 'running');
  const waitedSessionId = goal.wait?.source === 'session' ? goal.wait.correlationId : undefined;
  return [...running.flatMap(linkedExecutionSessions), ...(waitedSessionId ? [waitedSessionId] : [])];
}

function goalControlSideEffect(deps: VoiceDualBrainToolDeps, goalId: string, action: () => void): void {
  try {
    action();
  } catch {
    log.warn('Voice goal control delivery failed', { callId: deps.callId, goalId });
  }
}

function isGoalChild(runtime: RawAgentRuntime, parent: SessionRecord, goal: BotGoal, childId: string): boolean {
  const chain = scopedChildChain(runtime, parent, childId);
  if (!chain.length) return false;
  const boundGoal = chain.find(child => child.metadata.botGoalScopeSessionId === parent.id)?.metadata.botGoalId;
  return boundGoal === undefined || boundGoal === goal.id;
}

function applyGoalAction(
  scope: BotScope, goal: BotGoal, command: GoalCommand, expectedRevision: number | undefined
) {
  const { service, botId } = scope;
  const { action } = command;
  if (action === 'steer' || action === 'retarget') {
    const retarget = retargetGoal(service, botId, goal.id, retargetPatch(goal, action, command.instruction), { expectedRevision });
    return { goal: retarget.goal, cancelIds: retarget.cancelSessionIds, retarget };
  }
  const cancelIds = action === 'resume' ? [] : runningChildIds(scope, goal);
  return { goal: service.control(botId, goal.id, action), cancelIds };
}

function readGoalCommand(args: Args): GoalCommand {
  const action = args.action as GoalAction;
  if (!GOAL_ACTIONS.includes(action)) throw new VoiceInputError('Choose a valid goal action. 请选择有效的目标操作。');
  if (action === 'steer' || action === 'retarget') {
    return { action, instruction: requiredText(args.instruction, 'instruction', MAX_TASK_LENGTH) };
  }
  return { action };
}

function commitGoalAction(
  runtime: RawAgentRuntime, scope: BotScope, ref: string, command: GoalCommand, expectedRevision?: number
) {
  return runtime.store.transaction(() => {
    const goal = scope.service.get(scope.botId, ref);
    if (!goal) return { error: goalNotFound() };
    if (expectedRevision !== undefined && goal.revision !== expectedRevision) return { error: controlConflict(goal) };
    return applyGoalAction(scope, goal, command, expectedRevision);
  });
}

type GoalChange = ReturnType<typeof applyGoalAction>;

function retargetIssue({ goal, retarget }: GoalChange): ToolExecutionResult | undefined {
  if (retarget?.reason === 'revision_conflict') return controlConflict(goal);
  if (retarget?.applied === 'rejected') {
    return failure(retarget.reason ?? 'goal_action_rejected', 'The goal could not be updated. 请重新查询目标状态。');
  }
  return undefined;
}

function cancelGoalChildren(deps: VoiceDualBrainToolDeps, session: SessionRecord, change: GoalChange): void {
  const { goal, cancelIds } = change;
  for (const childId of new Set(cancelIds)) {
    if (isGoalChild(deps.runtime, session, goal, childId)) {
      goalControlSideEffect(deps, goal.id, () => deps.runtime.cancelSession(childId));
    }
  }
}

function forwardGoalSteer(deps: VoiceDualBrainToolDeps, session: SessionRecord, { goal, retarget }: GoalChange): void {
  if (!retarget) return;
  const steerTo = retarget.childSessionId;
  if (steerTo && (steerTo === session.id || isGoalChild(deps.runtime, session, goal, steerTo))) {
    goalControlSideEffect(deps, goal.id, () => deliverLiveGoalSteer(deps.runtime.store, goal.botId, retarget));
  }
}

function finishGoalAction(deps: VoiceDualBrainToolDeps, session: SessionRecord, action: GoalAction, change: GoalChange): ToolExecutionResult {
  const issue = retargetIssue(change);
  if (issue) return issue;
  cancelGoalChildren(deps, session, change);
  forwardGoalSteer(deps, session, change);
  publishGoalChange(deps, change.goal);
  if (action !== 'pause' && action !== 'cancel') wakeScheduler(deps);
  return response({ ok: true, ...goalIdentity(change.goal), action, applied: change.retarget?.applied });
}

function steerOrCancel(deps: VoiceDualBrainToolDeps, session: SessionRecord, args: Args): ToolExecutionResult {
  const command = readGoalCommand(args);
  const ref = requiredText(args.ref, 'ref', MAX_REF_LENGTH);
  const expectedRevision = optionalInteger(args.expectedRevision, 'expectedRevision', 1);
  const scope = scopedBot(deps.runtime, session);
  if (!scope) return goalNotFound();

  let outcome;
  try {
    outcome = commitGoalAction(deps.runtime, scope, ref, command, expectedRevision);
  } catch (error) {
    return failure('goal_action_rejected', shortText(error instanceof Error ? error.message : 'Goal action rejected', 180));
  }
  if ('error' in outcome) return outcome.error;
  return finishGoalAction(deps, session, command.action, outcome);
}

function evidenceReferences(goal: BotGoal): string[] {
  const refs = new Set<string>();
  for (const item of goal.evidence) {
    // The completion judge stores a reference plus a raw tool preview on the same line.
    const ref = item.trimStart().match(EVIDENCE_REF)?.[0];
    if (ref && ref.length <= MAX_REF_LENGTH) refs.add(redactToolContent(ref));
  }
  return [...refs].slice(-8);
}

function getTaskResult(runtime: RawAgentRuntime, session: SessionRecord, args: Args): ToolExecutionResult {
  const ref = requiredText(args.ref, 'ref', MAX_REF_LENGTH);
  const scope = scopedBot(runtime, session);
  const goal = scope?.service.get(scope.botId, ref);
  if (!goal) return goalNotFound();
  const identity = goalIdentity(goal);
  const needsVerification = ['candidate_completed', 'pending_review'].includes(identity.status);
  return response({
    ok: true, ...identity, title: goalTitle(goal), summary: shortText(goal.progress, 600),
    evidence: evidenceReferences(goal),
    needsVerification, ...(needsVerification ? { spokenHint: 'Result awaiting verification. 结果待核验。' } : {})
  });
}

type ExtendedApproval = ApprovalRecord & {
  toolCallId?: unknown;
  details?: { voiceInitiated?: boolean; policyMandated?: boolean };
};

function approvalCardRequired(): ToolExecutionResult {
  return failure(
    'approval_card_required',
    'Confirm the exact request on the page ApprovalBanner card. 请在页面审批卡（ApprovalBanner）上点击确认。'
  );
}

function hasVoiceApprovalKey(approval: ExtendedApproval): boolean {
  const key = approval.idempotencyKey;
  if (key?.startsWith('voice_approval:') || key?.startsWith('realtime-voice:')) return true;
  return typeof approval.toolCallId === 'string' && approval.toolCallId.startsWith('voice_approval:');
}

function isVoiceInitiatedApproval(approval: ApprovalRecord): boolean {
  const ext = approval as ExtendedApproval;
  return hasVoiceApprovalKey(ext)
    || VOICE_INITIATED_REASON.test(approval.reason)
    || ext.details?.voiceInitiated === true;
}

function hasPolicyApprovalKey(approval: ApprovalRecord): boolean {
  const key = approval.idempotencyKey;
  return Boolean(key?.startsWith('ar:') || key?.startsWith('source-scope:'));
}

function isPolicyMandatedApproval(approval: ApprovalRecord): boolean {
  const ext = approval as ExtendedApproval;
  return hasPolicyApprovalKey(approval)
    || POLICY_MANDATED_REASON.test(approval.reason)
    || ext.details?.policyMandated === true;
}

function isSafeLocalReadApproval(approval: ApprovalRecord): boolean {
  return APPROVABLE_READ_TOOLS.has(approval.toolName) && !approval.args?.machineId;
}

function approvalArgPath(approval: ApprovalRecord, workspaceRoot: string): string {
  if (typeof approval.args?.path !== 'string') return '';
  return normalizeApprovalPath(approval.args.path, workspaceRoot);
}

function toolApprovalMode(runtime: RawAgentRuntime, toolName: string): ToolContract['approvalMode'] | undefined {
  return runtime.availableTools().find(tool => tool.name === toolName)?.approvalMode;
}

function policyRequiresCardForTool(
  policy: ApprovalPolicy | undefined,
  toolName: string,
  approvalMode: ToolContract['approvalMode'] | undefined
): boolean {
  if (policyRequiresApproval(policy, toolName)) return true;
  return (approvalMode ?? 'auto') === 'auto' && policy?.defaultRisky === true;
}

function sessionApprovalPolicy(runtime: RawAgentRuntime, sessionId: string): ApprovalPolicy | undefined {
  const session = runtime.getSession(sessionId);
  if (!session) return undefined;
  return contextHasApprovalPolicy({ session } as RunContext);
}

async function policyMandatesCard(runtime: RawAgentRuntime, approval: ApprovalRecord): Promise<boolean> {
  try {
    const file = await loadPolicyFromRepo(runtime.repoRoot);
    const policy = mergeApprovalPolicies(file, parseApprovalPolicyFromEnv(process.env));
    const mode = toolApprovalMode(runtime, approval.toolName);
    if (mode === 'always') return true;
    const sessionPolicy = sessionApprovalPolicy(runtime, approval.sessionId);
    const normalizedPath = approvalArgPath(approval, runtime.repoRoot);
    return policyRequiresCardForTool(policy, approval.toolName, mode)
      || policyRequiresCardForTool(sessionPolicy, approval.toolName, mode)
      || filePolicyRequiresPathApproval(policy, approval.toolName, normalizedPath);
  } catch {
    return true;
  }
}

async function canApproveByVoice(runtime: RawAgentRuntime, approval: ApprovalRecord): Promise<boolean> {
  // Unknown, mutating, voice-initiated, and policy-escalated reads stay on the approval card.
  if (!isSafeLocalReadApproval(approval)) return false;
  if (isVoiceInitiatedApproval(approval) || isPolicyMandatedApproval(approval)) return false;
  return !(await policyMandatesCard(runtime, approval));
}

function ownsApproval(runtime: RawAgentRuntime, session: SessionRecord, approvalSessionId: string): boolean {
  if (approvalSessionId === session.id) return true;
  const chain = scopedChildChain(runtime, session, approvalSessionId);
  if (!chain.length) return false;
  const scope = scopedBot(runtime, session);
  if (!scope) return canonicalBotIdFromSession(session) === undefined;
  return scope.service.list(scope.botId).some(goal => belongsToGoal(chain, goal, goalExecutionSessions(scope, goal)));
}

function loadScopedApproval(deps: VoiceDualBrainToolDeps, session: SessionRecord, id: string): ApprovalRecord | undefined {
  const approval = deps.runtime.store.getApproval(id);
  return approval && ownsApproval(deps.runtime, session, approval.sessionId) ? approval : undefined;
}

function isPendingApproval(approval: ApprovalRecord): boolean {
  return approval.status === 'pending' && (approval.expiresAt === undefined || Date.parse(approval.expiresAt) > Date.now());
}

function settledApproval(approval: ApprovalRecord): ToolExecutionResult {
  return response({ ok: false, code: 'approval_not_pending', ...approvalView(approval),
    spokenHint: 'This approval is no longer pending. 这条请求已不在待审批状态。' });
}

async function applyApprovalDecision(
  deps: VoiceDualBrainToolDeps, approval: ApprovalRecord, decision: ApprovalDecision
): Promise<ToolExecutionResult> {
  if (decision === 'status') return response({ ok: true, ...approvalView(approval) });
  if (decision === 'approve' && !(await canApproveByVoice(deps.runtime, approval))) return approvalCardRequired();
  const status = APPROVAL_STATUS_BY_DECISION[decision];
  const updated = await deps.runtime.approve(approval.id, status);
  if (updated.status !== status) return settledApproval(updated);
  wakeScheduler(deps);
  return response({ ok: true, ...approvalView(updated) });
}

function explicitApprovalId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return requiredText(value, 'approvalId', MAX_REF_LENGTH);
}

function respondApproval(deps: VoiceDualBrainToolDeps, session: SessionRecord, args: Args): ToolExecutionResult | Promise<ToolExecutionResult> {
  const decision = args.decision as ApprovalDecision;
  const id = explicitApprovalId(args.approvalId);
  if (!id || !APPROVAL_DECISIONS.includes(decision)) return approvalCardRequired();
  const approval = loadScopedApproval(deps, session, id);
  if (!approval) {
    return failure('approval_not_found', 'No matching approval in this conversation. 请在审批卡确认对应请求。');
  }
  if (!isPendingApproval(approval)) return settledApproval(approval);
  return applyApprovalDecision(deps, approval, decision);
}

type GatewayHandler = (session: SessionRecord, args: Args) => ToolExecutionResult | Promise<ToolExecutionResult>;

function sessionForVoiceCall(deps: VoiceDualBrainToolDeps, boundSession: SessionRecord | undefined): SessionRecord | undefined {
  const session = deps.runtime.getSession(deps.sessionId);
  if (!session || !boundSession || !samePrincipal(session, boundSession)) return undefined;
  if (canonicalBotIdFromSession(session) !== canonicalBotIdFromSession(boundSession)) return undefined;
  return session;
}

function contextMatchesCall(context: RunContext, session: SessionRecord): boolean {
  return context.session.id === session.id && samePrincipal(context.session, session) && !context.abortSignal?.aborted;
}

function allowedArguments(args: Args, properties: Args): boolean {
  return !!args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).every(key => Object.hasOwn(properties, key));
}

function gatewayFailure(deps: VoiceDualBrainToolDeps, name: string, error: unknown): ToolExecutionResult {
  if (error instanceof VoiceInputError) return failure('invalid_arguments', error.message);
  log.warn('Voice gateway tool failed', { name, callId: deps.callId });
  return failure('gateway_error', 'The action could not be confirmed. 请先查询状态再重试。');
}

function toolContract(
  deps: VoiceDualBrainToolDeps, name: typeof VOICE_GATEWAY_TOOL_NAMES[number], description: string,
  properties: Args, required: string[], access: ToolContract['access'], handler: GatewayHandler,
  boundSession: SessionRecord | undefined
): ToolContract {
  return {
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    approvalMode: 'never', sideEffectLevel: access === 'read' ? 'none' : 'workspace', access,
    async execute(context: RunContext, args: Args): Promise<ToolExecutionResult> {
      const session = sessionForVoiceCall(deps, boundSession);
      if (!session || !contextMatchesCall(context, session)) {
        return failure('session_unavailable', 'The voice session is unavailable. 当前语音会话不可用。');
      }
      if (!allowedArguments(args, properties)) {
        return failure('invalid_arguments', 'Check the tool arguments. 请核对工具参数。');
      }
      try {
        return await handler(session, args);
      } catch (error) {
        return gatewayFailure(deps, name, error);
      }
    }
  };
}

const goalRefSchema = { type: 'string', maxLength: MAX_REF_LENGTH, description: 'Exact goal ID or alias such as g2 / 目标 ID 或别名' };

export function createVoiceDualBrainTools(deps: VoiceDualBrainToolDeps): ToolContract[] {
  const cache = new Map<string, string>();
  const boundSession = deps.runtime.getSession(deps.sessionId);
  const tool = (
    name: typeof VOICE_GATEWAY_TOOL_NAMES[number], description: string, properties: Args, required: string[],
    access: ToolContract['access'], execute: GatewayHandler
  ) => toolContract(deps, name, description, properties, required, access, execute, boundSession);
  return [
    tool('inspect_goals', 'Read current conversation goals and pending approvals / 查看当前目标进展与待审批', {
      ref: goalRefSchema, limit: { type: 'integer', minimum: 1, maximum: MAX_GOALS }
    }, [], 'read', (session, args) => inspectGoals(deps.runtime, session, args)),
    tool('dispatch_agent_task', 'Queue complex work for the main agent / 将复杂工作交给主智能体后台执行', {
      objective: { type: 'string', minLength: 1, maxLength: MAX_TASK_LENGTH },
      criteria: { type: 'array', minItems: 1, maxItems: MAX_CRITERIA, items: { type: 'string', minLength: 1, maxLength: MAX_CRITERION_LENGTH } },
      requestId: { type: 'string', maxLength: MAX_REF_LENGTH, description: 'Stable across retries / 同一请求重试时复用' },
      priority: { type: 'integer', description: 'Higher runs first / 数值越大越优先' }
    }, ['objective'], 'delegate', (session, args) => dispatchTask(deps, cache, session, args)),
    tool('steer_or_cancel_goal', 'Change or stop one goal; confirm again after a revision conflict / 纠偏或停止单个目标，版本冲突时复核', {
      ref: goalRefSchema,
      action: { type: 'string', enum: GOAL_ACTIONS },
      expectedRevision: { type: 'integer', minimum: 1 },
      instruction: { type: 'string', maxLength: MAX_TASK_LENGTH, description: 'Steer directive or full new objective for retarget / 纠偏指令或完整新目标' }
    }, ['ref', 'action'], 'other', (session, args) => steerOrCancel(deps, session, args)),
    tool('get_task_result', 'Read result summary and evidence; pending review is unverified / 查询结论与证据，待核验结果需明确说明', {
      ref: goalRefSchema
    }, ['ref'], 'read', (session, args) => getTaskResult(deps.runtime, session, args)),
    tool('respond_approval', 'Check or decide an exact pending approval the user identifies; high-risk requests require the approval card / 仅处理用户明确确认的审批，高风险操作需使用审批卡', {
      approvalId: { type: 'string', maxLength: MAX_REF_LENGTH },
      decision: { type: 'string', enum: APPROVAL_DECISIONS }
    }, ['approvalId', 'decision'], 'other', (session, args) => respondApproval(deps, session, args))
  ];
}
