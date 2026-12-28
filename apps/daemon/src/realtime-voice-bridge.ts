import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BotGoalService,
  canonicalBotIdFromSession,
  goalAlias,
  applyPermissionModeGate,
  contextHasApprovalPolicy,
  deriveRealtimeHealthUrl,
  filePolicyRequiresPathApproval,
  hasRevokedSharedContext,
  inspectToolExposure,
  loadPolicyFromRepo,
  mergeApprovalPolicies,
  NotFoundError,
  parseApprovalPolicyFromEnv,
  policyRequiresApproval,
  compileVoiceBrainContext,
  buildVoiceMediaSummary,
  resolveRealtimeVoiceAgentOptions,
  encodePcm16ToWav,
  transcribeAudioBuffer,
  resolveProjectionSttFallback,
  runVoicePostCallHooks,
  redactToolContent,
  resolveEffectiveWorkspace,
  scopeDenialReason,
  sessionOwnerId,
  sharedMessageVisible,
  SourceLedger,
  sourceScopeVerdict,
  toWireAudioFormat,
  validateRealtimeEndpointUrl,
  ValidationError,
  workspaceBindingFromMetadata,
  workspaceBindingsEqual,
  type ApprovalPolicy,
  type ApprovalRecord,
  type FileApprovalPolicy,
  type RawAgentRuntime,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceCallPhase,
  type RealtimeVoiceControl as CoreRealtimeVoiceControl,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceWireFormat,
  type RunContext,
  type SessionRecord,
  type ToolContract,
  type ToolExecutionResult,
  type VoiceAnnouncementItem,
  type BotGoal
} from '@ppeng/agent-core';
import { createVoiceDualBrainTools, VOICE_GATEWAY_TOOL_NAMES, type VoiceGoalChangedEvent } from './realtime-voice-gateway.js';
import { VoiceFloorArbiter, type VoiceAnnouncementTransition, type VoiceFloorOptions } from './realtime-voice-floor.js';
import {
  classifyVoiceToolTier,
  evaluateVoiceToolExecution,
  formatVoiceToolOutput,
  normalizeApprovalPath,
  resolveHotPluggableToolsFromSearch,
  selectInitialVoiceTools,
  isPureFillerTranscript,
  type VoiceToolExecutionDecision
} from './realtime-voice-tool-policy.js';


export type RealtimeWebSocketLike = Pick<WebSocket, 'readyState' | 'addEventListener' | 'removeEventListener' | 'send' | 'close'> & {
  readonly bufferedAmount?: number;
};
export type WebSocketFactory = (url: string) => RealtimeWebSocketLike;
export type ProbeDnsLookup = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family?: number }>>;

export interface RealtimeVoiceBridgeOptions {
  webSocketFactory?: WebSocketFactory;
  idleTimeoutMs?: number;
  disconnectGraceMs?: number;
  approvalTimeoutMs?: number;
  announcementTimeoutMs?: number;
  monitorIntervalMs?: number;
  floorOptions?: VoiceFloorOptions;
  wakeGoalScheduler?: () => void;
  fetchFn?: typeof fetch;
  writeRetryDelaysMs?: readonly number[];
}

export interface RealtimeVoiceStartOptions {
  instructions?: string;
  voiceLabel?: string;
}

export interface RealtimeVoiceCallInfo {
  callId: string;
  sessionId: string;
  audioFormat: RealtimeVoiceAudioFormat;
  voiceLabel: string;
}

export type RealtimeVoiceControl = CoreRealtimeVoiceControl | { action: 'playout_drained'; responseId?: string };

const MAX_BUFFERED_AUDIO_FRAMES = 25;
const MAX_UPSTREAM_AUDIO_BUFFERED_BYTES = 512 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_ANNOUNCEMENT_TIMEOUT_MS = 15_000;
const OPEN = 1;

const SAFE_TOOL_NAMES = new Set([
  'memory_get', 'memory_search', 'read_file', 'glob_files', 'grep_files', 'list_files',
  'read_chat_attachment', 'search_chat_attachment', 'quote_get', 'fundamentals_get', 'news_search'
]);

type VoiceToolPolicy = Pick<ToolContract, 'name' | 'needsApproval'>
  & Partial<Pick<ToolContract, 'approvalMode' | 'sideEffectLevel' | 'access'>>
  & { readOnly?: boolean };

function decodeMuLaw(raw: Buffer): Buffer {
  const pcm = Buffer.allocUnsafe(raw.length * 2);
  for (let i = 0; i < raw.length; i++) {
    const code = ~raw[i]! & 0xff;
    const magnitude = ((8 * (code & 15) + 132) << ((code >> 4) & 7)) - 132;
    pcm.writeInt16LE(code & 128 ? -magnitude : magnitude, i * 2);
  }
  return pcm;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

const MAX_HEALTH_BODY_BYTES = 65_536;

const BLOCKED_PROBE_IP_RE = /^(?:169\.254\.|0\.|fe[89ab][0-9a-f]:|::$|::ffff:(?:169\.254\.|0\.|a9fe:|[0-9a-f]{1,2}:[0-9a-f]{1,4}$))/i;

const defaultProbeDnsLookup: ProbeDnsLookup = (hostname, options) => dnsLookup(hostname, options);

function canonicalizeIpHost(host: string): string {
  if (isIP(host) !== 6) return host;
  try {
    return new URL(`http://[${host}]/`).hostname.slice(1, -1);
  } catch {
    return host;
  }
}

function normalizeProbeHost(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  return canonicalizeIpHost(cleaned);
}

function isBlockedProbeIp(ip: string): boolean {
  return BLOCKED_PROBE_IP_RE.test(normalizeProbeHost(ip));
}

function resolveProbeDnsLookup(fetchFn: typeof fetch, lookupFn?: ProbeDnsLookup): ProbeDnsLookup | undefined {
  if (lookupFn) return lookupFn;
  return fetchFn === fetch ? defaultProbeDnsLookup : undefined;
}

async function assertResolvedProbeAddresses(host: string, resolveDns: ProbeDnsLookup): Promise<void> {
  const records = await resolveDns(host, { all: true });
  if (!records.length) throw new Error('Realtime voice health host could not be resolved');
  if (records.some(record => isBlockedProbeIp(record.address))) {
    throw new Error('Realtime voice health probe blocks link-local metadata hosts');
  }
}

function assertProbeLiteralAllowed(healthUrl: string): string {
  const host = normalizeProbeHost(new URL(healthUrl).hostname);
  if (isBlockedProbeIp(host)) {
    throw new Error('Realtime voice health probe blocks link-local metadata hosts');
  }
  return host;
}

async function readStreamBounded(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    total += value.byteLength;
    if (total > MAX_HEALTH_BODY_BYTES) {
      await reader.cancel();
      throw new Error('Realtime voice health response exceeded size limit');
    }
    chunks.push(value);
  }
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_HEALTH_BODY_BYTES) {
      throw new Error('Realtime voice health response exceeded size limit');
    }
    return text;
  }
  const reader = response.body.getReader();
  try {
    return await readStreamBounded(reader);
  } finally {
    reader.releaseLock();
  }
}

async function readHealth(response: Response): Promise<Pick<RealtimeVoiceHealthResult, 'sessions' | 'capacity'>> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = objectValue(JSON.parse(await readBoundedText(response)));
  if (body?.ok !== true) throw new Error('Realtime voice upstream reported unhealthy');
  const sessions = numberValue(body.sessions);
  const capacity = numberValue(body.capacity);
  return {
    ...(sessions === undefined ? {} : { sessions }),
    ...(capacity === undefined ? {} : { capacity })
  };
}

export async function probeRealtimeVoiceHealth(
  endpointUrl: string,
  fetchFn: typeof fetch = fetch,
  lookupFn?: ProbeDnsLookup
): Promise<RealtimeVoiceHealthResult> {
  const started = performance.now();
  let healthUrl = '';
  const latencyMs = () => Math.round(performance.now() - started);
  const signal = AbortSignal.timeout(4000);
  try {
    healthUrl = deriveRealtimeHealthUrl(endpointUrl);
    if (!healthUrl) throw new Error('Realtime voice endpoint is not configured');
    const host = assertProbeLiteralAllowed(healthUrl);
    const resolveDns = resolveProbeDnsLookup(fetchFn, lookupFn);
    if (isIP(host) === 0 && resolveDns) {
      await assertResolvedProbeAddresses(host, resolveDns);
    }
    signal.throwIfAborted();
    const counts = await readHealth(await fetchFn(healthUrl, { signal, redirect: 'error' }));
    return { ok: true, healthUrl, latencyMs: latencyMs(), ...counts };
  } catch (error) {
    return {
      ok: false, healthUrl, latencyMs: latencyMs(),
      error: signal.aborted ? 'Realtime voice health check timed out after 4 seconds' : errorDetail(error)
    };
  }
}

function recentVoiceContext(runtime: RawAgentRuntime, sessionId: string): string {
  const history = visibleVoiceMessages(runtime, sessionId)
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .slice(-12)
    .flatMap(message => {
      const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ').trim();
      return text ? [`${message.role}: ${redactToolContent(text).slice(0, 500)}`] : [];
    });
  return history.length ? `Recent conversation for context only:\n${history.join('\n')}` : '';
}

function visibleVoiceMessages(runtime: RawAgentRuntime, sessionId: string) {
  const folded = runtime.store.foldMessages(sessionId);
  if (!hasRevokedSharedContext(runtime.store, sessionId)) return folded;
  // Folded messages omit replacement spans. In sessions with revoked shared
  // context, send only visible append rows whose source is still authorized.
  const allowed = new Set(runtime.store.listSurfaceNodes(sessionId)
    .filter(node => node.surfaceOp === 'append' && sharedMessageVisible(runtime.store, sessionId, node))
    .map(node => node.id));
  return folded.filter(message => allowed.has(message.id));
}

function voicePersona(runtime: RawAgentRuntime, session: SessionRecord): string {
  const agent = runtime.store.getAgent(session.agentId);
  return [
    `You are ${agent?.name ?? 'the assistant'} in a live voice call.`,
    agent?.instructions
  ].filter(Boolean).join('\n');
}

export function buildVoiceSessionInstructions(
  runtime: RawAgentRuntime,
  sessionId: string,
  settings: RealtimeVoiceSettings,
  overrideInstructions?: string
): string {
  const session = runtime.getSession(sessionId);
  if (!session) throw new NotFoundError('Session');
  return redactToolContent([
    voicePersona(runtime, session),
    'Reply in the user’s language. Keep spoken replies concise and natural. Avoid Markdown and other formatting meant for reading.',
    (overrideInstructions ?? settings.instructions).trim(),
    recentVoiceContext(runtime, sessionId)
  ].filter(Boolean).join('\n\n'), process.env);
}

export function isReadOnlyVoiceTool(tool: VoiceToolPolicy): boolean {
  return !tool.needsApproval
    && tool.approvalMode !== 'always'
    && hasReadOnlyEffects(tool)
    && isDeclaredReadOnly(tool);
}

function hasReadOnlyEffects(tool: VoiceToolPolicy): boolean {
  return (tool.sideEffectLevel ?? 'none') === 'none'
    && ['read', 'network'].includes(tool.access ?? 'read');
}

function isDeclaredReadOnly(tool: VoiceToolPolicy): boolean {
  return tool.readOnly === true || SAFE_TOOL_NAMES.has(tool.name);
}

function voiceTools(runtime: RawAgentRuntime, sessionId: string): ToolContract[] {
  const session = runtime.getSession(sessionId);
  const agent = session && runtime.store.getAgent(session.agentId);
  if (!session || !agent || session.metadata.permissionMode === 'deny') return [];
  runtime.syncConnectorTools();
  const tools = runtime.availableTools();
  const exposure = inspectToolExposure({ env: process.env, tools, session, agent, settingsStore: runtime.store });
  const visibleNames = new Set(exposure.items.filter(item => item.state !== 'unavailable').map(item => item.name));
  const permission = runtime.getPermissionMode(sessionId);
  return tools.filter(tool => {
    if (!visibleNames.has(tool.name) || !isReadOnlyVoiceTool(tool) || classifyVoiceToolTier(tool) === 'L3_delegate') return false;
    const gate = applyPermissionModeGate(permission, tool.name, tool.approvalMode);
    return !gate || gate.action === 'proceed';
  });
}

async function voiceToolContext(
  runtime: RawAgentRuntime,
  sessionId: string,
  abortSignal: AbortSignal
): Promise<RunContext> {
  const before = runtime.getSession(sessionId);
  if (!before) throw new NotFoundError('Session');
  const task = before.taskId ? runtime.store.getTask(before.taskId) : undefined;
  const effective = await resolveVoiceWorkspace(runtime, before, task);
  const session = currentVoiceSession(runtime, before);
  const agent = runtime.store.getAgent(session.agentId);
  if (!agent) throw new NotFoundError('Agent');
  return {
    repoRoot: runtime.repoRoot, stateDir: runtime.stateDir, session, agent, task, abortSignal,
    workspaceRoot: effective.workspaceRoot, workspaceRoots: effective.workspaceRoots
  };
}

function currentVoiceSession(runtime: RawAgentRuntime, before: SessionRecord): SessionRecord {
  const session = runtime.getSession(before.id);
  if (!session || !sameVoiceScope(before, session)) throw new Error('Session scope changed during tool preparation');
  return session;
}

function sameVoiceScope(before: SessionRecord, after: SessionRecord): boolean {
  return before.agentId === after.agentId && before.taskId === after.taskId
    && before.workspaceId === after.workspaceId
    && workspaceBindingsEqual(workspaceBindingFromMetadata(before.metadata), workspaceBindingFromMetadata(after.metadata));
}

async function resolveVoiceWorkspace(runtime: RawAgentRuntime, session: SessionRecord, task: RunContext['task']) {
  const workspaceId = session.workspaceId ?? task?.workspaceId;
  const workspace = lookupVoiceWorkspace(runtime, workspaceId);
  const effective = await resolveEffectiveWorkspace({
    store: runtime.store, session, repoRoot: runtime.repoRoot, stateDir: runtime.stateDir,
    isolatedWorkspaceRoot: workspace?.rootPath,
    // Voice tool invocations use an existing cloud cache without hydrating it.
    env: {}
  });
  if (effective.kind === 'default' && session.taskId && !workspace) {
    throw new Error('Session workspace is unavailable');
  }
  return effective;
}

function lookupVoiceWorkspace(runtime: RawAgentRuntime, workspaceId: string | undefined) {
  if (!workspaceId) return undefined;
  const workspace = runtime.store.getWorkspace(workspaceId);
  if (!workspace) throw new Error('Session workspace is unavailable');
  return workspace;
}

function validateStartEndpoint(settings: RealtimeVoiceSettings): string {
  if (!settings.enabled || !settings.endpointUrl.trim()) {
    throw new ValidationError('Realtime voice is disabled or has no endpoint configured');
  }
  return validateRealtimeEndpointUrl(settings.endpointUrl);
}

function requiresApproval(policy: ApprovalPolicy | undefined, tool: ToolContract): boolean {
  return policyRequiresApproval(policy, tool.name) || (tool.approvalMode === 'auto' && policy?.defaultRisky === true);
}

function verifyVoiceToolApproval(tool: ToolContract, context: RunContext, policy: FileApprovalPolicy | undefined, args: Record<string, unknown>): void {
  const path = normalizeApprovalPath(stringValue(args.path), context.workspaceRoot ?? context.repoRoot);
  if (requiresApproval(policy, tool) || requiresApproval(contextHasApprovalPolicy(context), tool)
    || filePolicyRequiresPathApproval(policy, tool.name, path)) {
    throw new Error('Tool is not authorized for realtime voice');
  }
}

function formatVoiceApprovalTags(decision: VoiceToolExecutionDecision): string {
  return decision.policyMandated ? 'voiceInitiated,policyMandated' : 'voiceInitiated';
}

function formatVoiceApprovalCauses(decision: VoiceToolExecutionDecision, base: string): string {
  const causes = decision.approvalCauses;
  if (!causes?.length) return '';
  const suffix = `(${causes.join(', ')})`;
  return base.includes(suffix) ? '' : ` ${suffix}`;
}

function formatVoiceApprovalReason(decision: VoiceToolExecutionDecision): string {
  const base = decision.reason ?? 'Realtime voice tool approval';
  const tags = formatVoiceApprovalTags(decision);
  const causes = formatVoiceApprovalCauses(decision, base);
  return `[voice_approval:${tags}] ${base}${causes}`;
}

function denialError(reason: string | undefined): Error {
  return new Error(reason ?? 'Tool is not authorized for realtime voice');
}

function makeSourceScopeDenied(
  session: SessionRecord,
  toolName: string,
  verdict: 'pending' | 'rejected' | 'missing'
): ToolExecutionResult {
  return {
    ok: false,
    content: JSON.stringify({
      error: 'source_scope_denied',
      tool: toolName,
      approval: verdict,
      terminal: true,
      reason: `${scopeDenialReason(session, verdict)} Do not rewrite the command and run it again.`
    })
  };
}

function hasRejectedSourceScopeApproval(
  runtime: RawAgentRuntime,
  sessionId: string,
  toolName: string,
  floor: string
): boolean {
  return runtime.store.listApprovals({ status: 'rejected' }).some(approval =>
    approval.sessionId === sessionId
    && approval.toolName === toolName
    && approval.createdAt >= floor
    && approval.idempotencyKey?.startsWith('source-scope:')
  );
}

function canReopenCleanApproval(
  runtime: RawAgentRuntime,
  ledger: SourceLedger,
  sessionId: string,
  tool: ToolContract,
  args: Record<string, unknown>,
  verdict: 'pending' | 'rejected' | 'missing'
): boolean {
  if (verdict !== 'rejected' || tool.sideEffectLevel !== 'none') return false;
  if (hasRejectedSourceScopeApproval(runtime, sessionId, tool.name, ledger.approvalFloor(sessionId))) return false;
  return ledger.allowed(sessionId, tool.name, tool.sideEffectLevel, args);
}

function checkVoiceSourceScope(
  runtime: RawAgentRuntime,
  context: RunContext,
  tool: ToolContract,
  args: Record<string, unknown>,
  allowPriorRejection = false
): { denied?: ToolExecutionResult; ledger: SourceLedger } {
  const ledger = new SourceLedger(runtime.store);
  ledger.observe(context.session.id);
  const verdict = sourceScopeVerdict(runtime.store, ledger, context.session.id, tool, args);
  if (verdict === 'allowed' || verdict === 'approved') return { ledger };
  if (allowPriorRejection && canReopenCleanApproval(runtime, ledger, context.session.id, tool, args, verdict)) {
    return { ledger };
  }
  return { ledger, denied: makeSourceScopeDenied(context.session, tool.name, verdict) };
}

function controlMessages(body: CoreRealtimeVoiceControl): Record<string, unknown>[] {
  switch (body.action) {
    case 'cancel': return [{ type: 'response.cancel' }];
    case 'greet': return [{ type: 'response.create' }];
    case 'truncate': {
      if (!body.itemId || typeof body.audioEndMs !== 'number' || !Number.isFinite(body.audioEndMs) || body.audioEndMs < 0) {
        throw new ValidationError('itemId and audioEndMs are required');
      }
      return [
        { type: 'conversation.item.truncate', item_id: body.itemId, content_index: 0, audio_end_ms: Math.round(body.audioEndMs) },
        { type: 'response.cancel' }
      ];
    }
    case 'context_sync': {
      const text = body.text?.trim();
      if (!text) throw new ValidationError('Context text is required');
      return [{ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }];
    }
    case 'prompt': {
      const text = body.text?.trim();
      if (!text) throw new ValidationError('Prompt text is required');
      return [
        { type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
        { type: 'response.create' }
      ];
    }
    default: throw new ValidationError('Invalid realtime voice control action');
  }
}

interface Subscriber {
  onEvent: (event: RealtimeVoiceSseEvent) => void;
  onClose?: () => void;
}

type VoicePostCallTurn = { role: 'user' | 'assistant'; text: string; isPlaceholder?: boolean };

interface ResponsePlayoutState {
  startedAtMs?: number;
  audioBytes: number;
  drainTimer?: NodeJS.Timeout;
}

interface UserVoiceTurn {
  durationMs?: number;
  messageId?: string;
  slotSeq?: number;
  assistantCountAtCreate?: number;
  lateAfterAssistant?: boolean;
  source?: 'upstream' | 'shadow_stt' | 'fallback';
  finalizedSource?: 'upstream' | 'shadow_stt' | 'fallback';
  transcript?: string;
  hookTurn?: VoicePostCallTurn;
}

interface ActiveCall {
  info: RealtimeVoiceCallInfo;
  settings: RealtimeVoiceSettings;
  socket: RealtimeWebSocketLike;
  phase: RealtimeVoiceCallPhase;
  handshake: 'awaiting_create' | 'compiling' | 'awaiting_update' | 'ready';
  audioQueue: string[];
  controlQueue: Array<Record<string, unknown>[]>;
  subscribers: Set<Subscriber>;
  overrideInstructions?: string;
  seedMessages: Array<{ role: 'user' | 'assistant'; text: string }>;
  persistedItems: Set<string>;
  persistedAssistantCount: number;
  lastPersistedAssistantSeq?: number;
  droppedUpstreamAudioFrames: number;
  audioChunks: Buffer[];
  audioBytes: number;
  writeQueue?: Promise<void>;
  shadowJobs: Set<Promise<void>>;
  speechStartMs?: number;
  speechEndMs?: number;
  userTurns: Map<string, UserVoiceTurn>;
  turns: VoicePostCallTurn[];
  toolAbort: AbortController;
  completedResponses: Set<string>;
  interruptedResponses: Set<string>;
  interruptedItems: Set<string>;
  truncatedItems: Set<string>;
  responsePlayout: Map<string, ResponsePlayoutState>;
  pendingApprovals: number;
  announcementTimer?: NodeJS.Timeout;
  announcementTimeoutTimer?: NodeJS.Timeout;
  monitorTimer?: NodeJS.Timeout;
  announcementRequested: boolean;
  goals: Map<string, string>;
  approvals: Set<string>;
  floorEpoch: number;
  activeResponseId?: string;
  lastTurnResponseId?: string;
  activeAnnouncementResponseId?: string;
  floor: VoiceFloorArbiter;
  advertisedTools: Set<string>;
  toolMap: Map<string, ToolContract>;
  metaTools: ToolContract[];
  seenToolCalls: Set<string>;
  abort: AbortController;
  idleTimer?: NodeJS.Timeout;
  disconnectTimer?: NodeJS.Timeout;
  detachSocket: () => void;
}

function closeSubscriber(subscriber: Subscriber): void {
  try {
    subscriber.onClose?.();
  } catch {
    // A disconnected subscriber cannot prevent cleanup of the others.
  }
}

function sameSessionPrincipal(a: SessionRecord, b: SessionRecord): boolean {
  return sessionOwnerId(a) === sessionOwnerId(b) && a.metadata.tenantId === b.metadata.tenantId;
}

function isOwnedChildSession(parent: SessionRecord, child: SessionRecord | undefined): child is SessionRecord {
  return Boolean(child && sameSessionPrincipal(parent, child) && child.metadata.canonicalBotChat !== true);
}

function ownedDescendantChain(runtime: RawAgentRuntime, parent: SessionRecord, childId: string): SessionRecord[] {
  const seen = new Set<string>();
  const chain: SessionRecord[] = [];
  let id: string | undefined = childId;
  while (id && !seen.has(id)) {
    if (id === parent.id) return chain;
    seen.add(id);
    const child = runtime.getSession(id);
    if (!isOwnedChildSession(parent, child)) break;
    chain.push(child);
    id = child.parentSessionId;
  }
  return [];
}

function goalExecutionSessionIds(service: BotGoalService, botId: string, goalId: string): Set<string> {
  const linked = new Set<string>();
  for (const execution of service.executions(botId, goalId)) {
    if (execution.sessionId) linked.add(execution.sessionId);
    if (execution.runRef?.startsWith('session:')) linked.add(execution.runRef.slice('session:'.length));
  }
  return linked;
}

function findGoalByLinkedExecution(
  chain: SessionRecord[],
  goals: readonly BotGoal[],
  service: BotGoalService,
  botId: string
): string | undefined {
  for (const goal of goals) {
    const linked = goalExecutionSessionIds(service, botId, goal.id);
    if (chain.some(child => linked.has(child.id))) return goal.id;
  }
  return undefined;
}

function findMatchingGoalIdForChain(
  chain: SessionRecord[],
  parentSessionId: string,
  goals: readonly BotGoal[],
  service: BotGoalService | undefined,
  botId: string | undefined
): string | undefined {
  const boundGoal = chain.find(child => child.metadata.botGoalScopeSessionId === parentSessionId)?.metadata.botGoalId;
  if (typeof boundGoal === 'string') return goals.some(goal => goal.id === boundGoal) ? boundGoal : undefined;
  if (!service || !botId) return undefined;
  return findGoalByLinkedExecution(chain, goals, service, botId);
}

function isWriteContentionError(error: unknown): boolean {
  const details = objectValue(error);
  return details?.statusCode === 409
    || details?.code === 'WRITER_CLAIM_MISMATCH'
    || /writer claim|SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(errorDetail(error));
}

function audioBufferConfig(call: ActiveCall): { isPcm: boolean; limit: number } {
  const isPcm = call.info.audioFormat === 'pcm_24khz';
  const rate = isPcm ? 48_000 : 8_000;
  const limit = call.speechStartMs === undefined ? Math.floor(rate * 0.4) : rate * 60;
  return { isPcm, limit };
}

function alignAudioOffset(offset: number, isPcm: boolean): number {
  return isPcm ? offset + (offset & 1) : offset;
}

function trimAudioChunks(call: ActiveCall, limit: number, isPcm: boolean): void {
  while (call.audioBytes > limit) {
    const first = call.audioChunks[0]!;
    const rawExcess = call.audioBytes - limit;
    const excess = rawExcess < first.length ? alignAudioOffset(rawExcess, isPcm) : rawExcess;
    if (first.length <= excess) {
      call.audioChunks.shift();
      call.audioBytes -= first.length;
    } else {
      call.audioChunks[0] = first.subarray(excess);
      call.audioBytes -= excess;
    }
  }
}

function formatFallbackSpeechText(durationMs: number | undefined): string {
  return `[用户语音 ${((durationMs ?? 0) / 1000).toFixed(1)}s]`;
}

function resetCapturedAudio(call: ActiveCall): void {
  call.audioChunks = [];
  call.audioBytes = 0;
  call.speechStartMs = undefined;
  call.speechEndMs = undefined;
}

function drainCapturedSpeech(call: ActiveCall, audioEndMs?: number) {
  const rate = call.info.audioFormat === 'pcm_24khz' ? 48_000 : 8_000;
  const endMs = audioEndMs ?? call.speechEndMs;
  const durationMs = endMs === undefined || call.speechStartMs === undefined
    ? Math.round(call.audioBytes * 1000 / rate)
    : Math.max(0, endMs - call.speechStartMs);
  const captured = { chunks: call.audioChunks, bytes: call.audioBytes, durationMs };
  resetCapturedAudio(call);
  return captured;
}

function canSendUpstreamAudio(call: ActiveCall): boolean {
  return (call.socket.bufferedAmount ?? 0) <= MAX_UPSTREAM_AUDIO_BUFFERED_BYTES;
}

function hasNewerAssistantCount(call: ActiveCall, turn: UserVoiceTurn): boolean {
  return turn.assistantCountAtCreate !== undefined && call.persistedAssistantCount > turn.assistantCountAtCreate;
}

function hasAssistantAtOrAfterSlot(call: ActiveCall, turn: UserVoiceTurn): boolean {
  return turn.slotSeq !== undefined && call.lastPersistedAssistantSeq !== undefined
    && call.lastPersistedAssistantSeq >= turn.slotSeq;
}

function hasAssistantAfterUserTurn(call: ActiveCall, turn: UserVoiceTurn): boolean {
  return hasNewerAssistantCount(call, turn) || hasAssistantAtOrAfterSlot(call, turn);
}

type TruncateDisposition = 'active' | 'truncate_only' | 'ignore';

function isKnownEndedResponse(call: ActiveCall, responseId: string): boolean {
  return call.completedResponses.has(responseId) || call.interruptedResponses.has(responseId);
}

function canForwardTargetedTruncate(call: ActiveCall, responseId: string, itemId: string): boolean {
  if (call.truncatedItems.has(itemId)) return false;
  return responseId === call.lastTurnResponseId || call.responsePlayout.has(responseId);
}

function classifyEndedTruncate(call: ActiveCall, responseId: string, itemId: string): TruncateDisposition {
  if (!isKnownEndedResponse(call, responseId)) return 'active';
  return canForwardTargetedTruncate(call, responseId, itemId) ? 'truncate_only' : 'ignore';
}

function classifyTruncate(call: ActiveCall, body: CoreRealtimeVoiceControl): TruncateDisposition {
  const responseId = body.responseId;
  if (!responseId) return 'active';
  if (call.activeResponseId !== undefined) return responseId === call.activeResponseId ? 'active' : 'ignore';
  return classifyEndedTruncate(call, responseId, body.itemId!);
}

function voiceBytesPerSecond(format: RealtimeVoiceAudioFormat): number {
  return format === 'pcm_24khz' ? 48_000 : 8_000;
}

function playoutElapsedMs(startedAtMs: number | undefined): number {
  return startedAtMs === undefined ? 0 : Math.max(0, Date.now() - startedAtMs);
}

function remainingPlayoutMs(call: ActiveCall, responseId: string): number {
  const state = call.responsePlayout.get(responseId);
  if (!state || state.audioBytes <= 0) return 0;
  const estimatedMs = Math.ceil((state.audioBytes * 1000) / voiceBytesPerSecond(call.info.audioFormat));
  return Math.max(0, estimatedMs - playoutElapsedMs(state.startedAtMs));
}

function firstPendingPlayoutId(call: ActiveCall): string | undefined {
  return call.responsePlayout.keys().next().value;
}

function shouldAppendUserHookTurn(turn: UserVoiceTurn, filler: boolean): boolean {
  return !filler && !turn.lateAfterAssistant;
}

function updateUserHookTurn(hookTurn: VoicePostCallTurn, text: string, filler: boolean, isPlaceholder: boolean): void {
  hookTurn.text = filler ? '' : text;
  hookTurn.isPlaceholder = isPlaceholder;
}

function recordUserHookTurn(
  call: ActiveCall,
  turn: UserVoiceTurn,
  text: string,
  filler: boolean,
  source: NonNullable<UserVoiceTurn['source']>
): void {
  const isPlaceholder = filler || source === 'fallback';
  if (turn.hookTurn) {
    updateUserHookTurn(turn.hookTurn, text, filler, isPlaceholder);
  } else if (shouldAppendUserHookTurn(turn, filler)) {
    turn.hookTurn = { role: 'user', text, isPlaceholder };
    call.turns.push(turn.hookTurn);
  }
}

function encodeCapturedSpeechToWav(chunks: Buffer[], bytes: number, audioFormat: RealtimeVoiceAudioFormat): Buffer {
  const raw = Buffer.concat(chunks, bytes);
  const pcm = audioFormat === 'pcm_24khz' ? raw : decodeMuLaw(raw);
  return encodePcm16ToWav(pcm, audioFormat === 'pcm_24khz' ? 16_000 : 8_000);
}

const WRITE_RETRY_DELAYS_MS: readonly number[] = [40, 60, 80, 100, ...Array<number>(23).fill(120)];

export class RealtimeVoiceBridgeManager {
  private readonly calls = new Map<string, ActiveCall>();
  private readonly webSocketFactory: WebSocketFactory;
  private readonly idleTimeoutMs: number;
  private readonly disconnectGraceMs: number;
  private readonly approvalTimeoutMs: number;
  private readonly announcementTimeoutMs: number;
  private readonly monitorIntervalMs: number;
  private readonly floorOptions?: VoiceFloorOptions;
  private readonly wakeGoalScheduler?: () => void;
  private readonly fetchFn: typeof fetch;
  private readonly writeRetryDelaysMs: readonly number[];
  private readonly destroyAbort = new AbortController();
  private readonly destroyListeners = new Set<() => void>();
  private destroyed = false;

  constructor(private readonly runtime: RawAgentRuntime, options: RealtimeVoiceBridgeOptions = {}) {
    this.webSocketFactory = options.webSocketFactory ?? (url => new WebSocket(url));
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.disconnectGraceMs = Math.max(0, options.disconnectGraceMs ?? 0);
    this.approvalTimeoutMs = Math.max(10, options.approvalTimeoutMs ?? 60_000);
    this.announcementTimeoutMs = Math.max(10, options.announcementTimeoutMs ?? DEFAULT_ANNOUNCEMENT_TIMEOUT_MS);
    this.monitorIntervalMs = Math.max(20, options.monitorIntervalMs ?? 500);
    this.floorOptions = options.floorOptions;
    this.wakeGoalScheduler = options.wakeGoalScheduler;
    this.fetchFn = options.fetchFn ?? fetch;
    this.writeRetryDelaysMs = options.writeRetryDelaysMs ?? WRITE_RETRY_DELAYS_MS;
  }

  onDestroy(listener: () => void): () => void {
    if (this.destroyed) {
      try { listener(); } catch { /* ignore cleanup errors */ }
      return () => {};
    }
    this.destroyListeners.add(listener);
    return () => { this.destroyListeners.delete(listener); };
  }

  start(sessionId: string, settings: RealtimeVoiceSettings, options: RealtimeVoiceStartOptions = {}): RealtimeVoiceCallInfo {
    if (this.destroyed) throw new Error('Realtime voice bridge has shut down');
    const url = validateStartEndpoint(settings);
    const format = toWireAudioFormat(settings.audioFormat);
    if (!this.runtime.getSession(sessionId)) throw new NotFoundError('Session', sessionId);
    const info: RealtimeVoiceCallInfo = {
      callId: randomUUID(), sessionId, audioFormat: settings.audioFormat,
      voiceLabel: options.voiceLabel ?? settings.voiceLabel
    };
    const previous = this.calls.get(sessionId);
    if (previous) this.closeCall(previous);

    const socket = this.webSocketFactory(url);
    const onMessage = (event: MessageEvent) => this.receive(call, event.data, format);
    const onError = () => this.closeCall(call, 'Realtime voice WebSocket connection error');
    const onClose = () => this.closeCall(call);
    const call: ActiveCall = {
      info, settings: { ...settings }, socket, phase: 'connecting', handshake: 'awaiting_create',
      audioQueue: [], controlQueue: [], subscribers: new Set(), overrideInstructions: options.instructions,
      seedMessages: [], persistedItems: new Set(), persistedAssistantCount: 0, droppedUpstreamAudioFrames: 0,
      audioChunks: [], audioBytes: 0, shadowJobs: new Set(), floorEpoch: 0,
      userTurns: new Map(), turns: [], toolAbort: new AbortController(),
      completedResponses: new Set(), interruptedResponses: new Set(), interruptedItems: new Set(), truncatedItems: new Set(),
      responsePlayout: new Map(),
      pendingApprovals: 0, announcementRequested: false, goals: new Map(), approvals: new Set(),
      floor: new VoiceFloorArbiter(this.floorOptions), advertisedTools: new Set(), toolMap: new Map(), metaTools: [], seenToolCalls: new Set(), abort: new AbortController(),
      detachSocket: () => {
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      }
    };
    this.calls.set(sessionId, call);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    call.idleTimer = setTimeout(() => this.closeCall(call), this.idleTimeoutMs);
    call.idleTimer.unref();
    return { ...info };
  }

  private receive(call: ActiveCall, data: unknown, format: RealtimeVoiceWireFormat): void {
    if (!this.isActive(call)) return;
    const packet = parseJsonObject(data);
    if (!packet) return;
    try {
      if (packet.type === 'session.created') {
        void this.configure(call, format).catch(() => this.closeCall(call, 'Realtime voice context could not be compiled'));
      }
      else this.handlePacket(call, packet);
    } catch {
      this.closeCall(call, 'Realtime voice upstream message could not be processed');
    }
  }

  private initialTools(call: ActiveCall): ToolContract[] {
    if (!call.settings.enableTools) return [];
    if (!resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) return voiceTools(this.runtime, call.info.sessionId);
    return selectInitialVoiceTools(this.runtime, call.info.sessionId, { extraMetaTools: call.metaTools });
  }

  private async configure(call: ActiveCall, format: RealtimeVoiceWireFormat): Promise<void> {
    if (call.handshake !== 'awaiting_create') return;
    if (call.settings.enableTools && resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) {
      call.metaTools = createVoiceDualBrainTools({
        runtime: this.runtime, sessionId: call.info.sessionId, callId: call.info.callId,
        onGoalChanged: (event) => this.handleDirectGoalChange(call, event),
        wakeGoalScheduler: this.wakeGoalScheduler
      });
    }
    const tools = this.initialTools(call);
    call.toolMap = new Map(tools.map(tool => [tool.name, tool]));
    call.advertisedTools = new Set(tools.map(tool => tool.name));
    call.handshake = 'compiling';
    const brain = await compileVoiceBrainContext(this.runtime, call.info.sessionId, {
      settings: call.settings,
      overrideInstructions: call.overrideInstructions,
      maxSeedMessages: 32,
      effectiveToolNames: [...call.advertisedTools],
      mediaSummary: buildVoiceMediaSummary(this.runtime, call.info.sessionId)
    });
    if (!this.isActive(call)) return;
    call.seedMessages = brain.seedMessages;
    call.handshake = 'awaiting_update';
    this.send(call, {
      type: 'session.update',
      session: {
        type: 'realtime', instructions: brain.instructions,
        audio: { input: { format }, output: { format } },
        tools: tools.map(tool => ({
          type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema
        }))
      }
    });
  }

  hasCall(sessionId: string, callId: string): boolean {
    return this.getCall(sessionId, callId) !== undefined;
  }

  getCallInfo(sessionId: string, callId: string): RealtimeVoiceCallInfo | undefined {
    const call = this.getCall(sessionId, callId);
    return call ? { ...call.info } : undefined;
  }

  getDroppedUpstreamAudioFrames(sessionId: string, callId: string): number {
    return this.getCall(sessionId, callId)?.droppedUpstreamAudioFrames ?? 0;
  }

  subscribe(
    sessionId: string,
    callId: string,
    onEvent: Subscriber['onEvent'],
    onClose?: Subscriber['onClose']
  ): (() => void) | undefined {
    const call = this.getCall(sessionId, callId);
    if (!call) return undefined;
    const subscriber = { onEvent, onClose };
    clearTimeout(call.disconnectTimer);
    call.disconnectTimer = undefined;
    call.subscribers.add(subscriber);
    this.notify(call, subscriber, { type: 'voice_state', callId, phase: call.phase });
    this.scheduleAnnouncement(call);
    return () => this.unsubscribe(call, subscriber);
  }

  appendAudio(sessionId: string, callId: string, base64Audio: string): boolean {
    const call = this.getCall(sessionId, callId);
    if (!call) return false;
    if (call.handshake !== 'ready') {
      if (call.audioQueue.length === MAX_BUFFERED_AUDIO_FRAMES) call.audioQueue.shift();
      call.audioQueue.push(base64Audio);
      return true;
    }
    call.idleTimer?.refresh();
    if (!canSendUpstreamAudio(call)) {
      call.droppedUpstreamAudioFrames += 1;
      return true;
    }
    const sent = this.send(call, { type: 'input_audio_buffer.append', audio: base64Audio });
    if (sent) this.captureAudio(call, base64Audio);
    return sent;
  }

  private handlePlayoutDrained(call: ActiveCall, responseId: string | undefined): void {
    const trimmed = responseId?.trim();
    const targetId = trimmed || call.activeResponseId || firstPendingPlayoutId(call);
    if (targetId) this.completeResponsePlayout(call, targetId);
  }

  private markControlInterruption(call: ActiveCall, body: CoreRealtimeVoiceControl): void {
    if (body.itemId) {
      call.interruptedItems.add(body.itemId);
      if (body.action === 'truncate') call.truncatedItems.add(body.itemId);
    }
    this.interruptTurn(call, false, body.responseId);
  }

  private enqueuePromptMessage(call: ActiveCall, sessionId: string, text: string): void {
    void this.enqueueWrite(call, (writerRunId) => {
      if (call.settings.persistTranscript) {
        this.runtime.store.appendMessage(sessionId, 'user', [{ type: 'text', text }], { expectedWriterRunId: writerRunId });
      }
      call.turns.push({ role: 'user', text });
    });
  }

  private sendTargetedTruncate(call: ActiveCall, body: CoreRealtimeVoiceControl): boolean {
    call.truncatedItems.add(body.itemId!);
    if (body.responseId && call.responsePlayout.has(body.responseId)) {
      this.completeResponsePlayout(call, body.responseId);
    }
    const truncateMessage = controlMessages(body)[0]!;
    if (call.handshake !== 'ready') {
      call.controlQueue.push([truncateMessage]);
      return true;
    }
    call.idleTimer?.refresh();
    return this.sendControlMessages(call, [truncateMessage]);
  }

  control(sessionId: string, callId: string, body: RealtimeVoiceControl): boolean {
    const call = this.getCall(sessionId, callId);
    if (!call) return false;
    if (body.action === 'playout_drained') {
      this.handlePlayoutDrained(call, body.responseId);
      return true;
    }
    const messages = controlMessages(body);
    if (body.action === 'truncate') {
      const disposition = classifyTruncate(call, body);
      if (disposition === 'ignore') return true;
      if (disposition === 'truncate_only') return this.sendTargetedTruncate(call, body);
    }
    if (call.handshake !== 'ready' && call.controlQueue.length === MAX_BUFFERED_AUDIO_FRAMES) {
      throw new ValidationError('Too many controls queued while realtime voice is connecting');
    }
    if (body.action === 'cancel' || body.action === 'truncate') this.markControlInterruption(call, body);
    // context_sync mirrors text already written by the text-chat path.
    if (body.action === 'prompt') this.enqueuePromptMessage(call, sessionId, body.text!.trim());
    if (call.handshake !== 'ready') {
      call.controlQueue.push(messages);
      return true;
    }
    call.idleTimer?.refresh();
    return this.sendControlMessages(call, messages);
  }

  hangup(sessionId: string, callId: string): boolean {
    const call = this.getCall(sessionId, callId);
    if (!call) return false;
    this.closeCall(call);
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.destroyAbort.abort();
    for (const call of [...this.calls.values()]) this.closeCall(call);
    const listeners = [...this.destroyListeners];
    this.destroyListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* ignore cleanup errors */ }
    }
  }

  private getCall(sessionId: string, callId: string): ActiveCall | undefined {
    const call = this.calls.get(sessionId);
    return call?.info.callId === callId ? call : undefined;
  }

  private isActive(call: ActiveCall): boolean {
    return this.calls.get(call.info.sessionId) === call;
  }

  private send(call: ActiveCall, message: Record<string, unknown>): boolean {
    if (!this.isActive(call) || call.socket.readyState !== OPEN) return false;
    try {
      call.socket.send(JSON.stringify(message));
      return true;
    } catch {
      this.closeCall(call, 'Realtime voice WebSocket send failed');
      return false;
    }
  }

  private notify(call: ActiveCall, subscriber: Subscriber, event: RealtimeVoiceSseEvent): void {
    try {
      subscriber.onEvent(event);
    } catch {
      if (this.unsubscribe(call, subscriber)) closeSubscriber(subscriber);
    }
  }

  private unsubscribe(call: ActiveCall, subscriber: Subscriber): boolean {
    if (!call.subscribers.delete(subscriber)) return false;
    if (call.subscribers.size === 0) {
      if (this.disconnectGraceMs === 0) this.closeCall(call);
      else {
        clearTimeout(call.announcementTimer);
        call.announcementTimer = undefined;
        clearTimeout(call.disconnectTimer);
        call.disconnectTimer = setTimeout(() => this.closeCall(call), this.disconnectGraceMs);
        call.disconnectTimer.unref();
      }
    }
    return true;
  }

  private emit(call: ActiveCall, event: RealtimeVoiceSseEvent): void {
    for (const subscriber of [...call.subscribers]) {
      if (call.subscribers.has(subscriber)) this.notify(call, subscriber, event);
    }
  }

  private phase(call: ActiveCall, phase: RealtimeVoiceCallPhase): void {
    call.phase = phase;
    this.emit(call, { type: 'voice_state', callId: call.info.callId, phase });
  }

  private closeCall(call: ActiveCall, error?: string): void {
    if (!this.isActive(call)) return;
    this.calls.delete(call.info.sessionId);
    clearTimeout(call.idleTimer);
    clearTimeout(call.disconnectTimer);
    call.idleTimer = undefined;
    call.disconnectTimer = undefined;
    call.abort.abort();
    call.toolAbort.abort();
    clearTimeout(call.announcementTimer);
    call.announcementTimer = undefined;
    this.clearAnnouncementTimeout(call);
    this.clearAllPlayoutTimers(call);
    clearInterval(call.monitorTimer);
    call.monitorTimer = undefined;
    call.audioChunks.length = 0;
    call.audioBytes = 0;
    if (!this.destroyed && this.runtime.store.isOpen) {
      void Promise.allSettled(call.shadowJobs).then(async () => {
        await call.writeQueue;
        if (this.destroyed || !this.runtime.store.isOpen) return;
        const hooks = await runVoicePostCallHooks(this.runtime, call.info.sessionId, call.info.callId, { turns: call.turns });
        if (this.destroyed || !this.runtime.store.isOpen) return;
        this.runtime.emitTraceEvent(call.info.sessionId, { kind: 'turn_end', payload: { source: 'realtime_voice', callId: call.info.callId, ...hooks } });
      }).catch(() => undefined);
    }
    call.audioQueue.length = 0;
    call.controlQueue.length = 0;
    call.detachSocket();
    try {
      call.socket.close();
    } catch {
      // Finish closing SSE even if the upstream transport is already broken.
    }
    if (error) this.emit(call, { type: 'error', callId: call.info.callId, message: error });
    this.phase(call, 'closed');
    for (const subscriber of call.subscribers) closeSubscriber(subscriber);
    call.subscribers.clear();
  }

  private handlePacket(call: ActiveCall, packet: Record<string, unknown>): void {
    if (packet.type === 'error') {
      this.upstreamError(call, packet.error);
      return;
    }
    if (packet.type === 'session.updated') {
      this.finishHandshake(call);
      return;
    }
    if (call.handshake !== 'ready') return;
    const handle = this.liveEvents.get(stringValue(packet.type));
    if (!handle) return;
    handle(call, packet);
    call.idleTimer?.refresh();
  }

  private releaseAnnouncementOnError(call: ActiveCall): void {
    if (call.announcementRequested) {
      this.releaseAnnouncementSlot(call);
    } else if (call.activeAnnouncementResponseId !== undefined) {
      this.releaseAnnouncementSlot(call, call.activeAnnouncementResponseId);
    }
  }

  private upstreamError(call: ActiveCall, payload: unknown): void {
    const detail = objectValue(payload)?.message;
    const message = redactToolContent(stringValue(detail, 'Realtime voice upstream error'));
    if (call.handshake === 'ready') {
      this.emit(call, { type: 'error', callId: call.info.callId, message });
      this.releaseAnnouncementOnError(call);
    } else {
      this.closeCall(call, message);
    }
  }

  private finishHandshake(call: ActiveCall): void {
    if (call.handshake !== 'awaiting_update') return;
    call.handshake = 'ready';
    call.idleTimer?.refresh();
    if (!this.flushSeeds(call)) return;
    if (!this.flushStartupAudio(call)) return;
    const controls = call.controlQueue.splice(0);
    if (!controls.every(messages => this.sendControlMessages(call, messages))) return;
    this.phase(call, 'listening');
    if (this.isActive(call) && resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) {
      this.monitorBackground(call, true);
      call.monitorTimer = setInterval(() => this.monitorBackground(call, false), this.monitorIntervalMs);
      call.monitorTimer.unref();
    }
  }

  private captureAudio(call: ActiveCall, base64Audio: string): void {
    if (!resolveRealtimeVoiceAgentOptions(call.settings).enableUserStt) return;
    const { isPcm, limit } = audioBufferConfig(call);
    const raw = Buffer.from(base64Audio, 'base64');
    const chunk = raw.subarray(alignAudioOffset(Math.max(0, raw.length - limit), isPcm));
    if (!chunk.length) return;
    call.audioChunks.push(chunk);
    call.audioBytes += chunk.length;
    trimAudioChunks(call, limit, isPcm);
  }

  private canAccessStore(): boolean {
    return !this.destroyed && this.runtime.store.isOpen;
  }

  private writeWithClaim(sessionId: string, writerRunId: string, write: (writerRunId: string) => void): void {
    this.runtime.store.claimWriter(sessionId, writerRunId);
    try {
      write(writerRunId);
    } finally {
      if (this.runtime.store.isOpen) this.runtime.store.releaseWriter(sessionId, writerRunId);
    }
  }

  private nextWriteRetryDelay(attempt: number, error: unknown): number | undefined {
    const waitMs = this.writeRetryDelaysMs[attempt];
    if (waitMs === undefined || !isWriteContentionError(error) || !this.canAccessStore()) return undefined;
    return waitMs;
  }

  private async runWriteWithRetry(call: ActiveCall, write: (writerRunId: string) => void): Promise<void> {
    const writerRunId = `realtime-voice:${call.info.callId}`;
    for (let attempt = 0; ; attempt++) {
      if (!this.canAccessStore()) return;
      try {
        this.writeWithClaim(call.info.sessionId, writerRunId, write);
        return;
      } catch (error) {
        const waitMs = this.nextWriteRetryDelay(attempt, error);
        if (waitMs === undefined) throw error;
        await delay(waitMs, undefined, { signal: this.destroyAbort.signal });
      }
    }
  }

  private enqueueWrite(call: ActiveCall, write: (writerRunId: string) => void): Promise<void> {
    const previous = call.writeQueue;
    call.writeQueue = (previous ?? Promise.resolve())
      .then(() => this.runWriteWithRetry(call, write))
      .catch(() => this.reportWriteFailure(call));
    return call.writeQueue;
  }

  private reportWriteFailure(call: ActiveCall): void {
    if (!this.canAccessStore()) return;
    this.emit(call, { type: 'error', callId: call.info.callId, message: 'Could not save the realtime voice transcript' });
    this.runtime.emitTraceEvent(call.info.sessionId, { kind: 'turn_end', payload: { source: 'realtime_voice', callId: call.info.callId, writeFailed: true } });
  }

  private reserveOrCommitUserSlot(call: ActiveCall, itemId: string, turn: UserVoiceTurn, writerRunId: string): void {
    if (turn.source) {
      this.commitFinalUserTurn(call, itemId, turn, turn.source, writerRunId);
      return;
    }
    const message = call.settings.persistTranscript
      ? this.runtime.store.appendMessage(call.info.sessionId, 'user', [{ type: 'text', text: '[语音转写中…]' }], {
        key: `realtime-voice:${call.info.callId}:user:${itemId}`,
        expectedWriterRunId: writerRunId
      }) : undefined;
    turn.messageId = message?.id;
    turn.slotSeq = message?.seq;
    turn.assistantCountAtCreate = call.persistedAssistantCount;
    this.emit(call, { type: 'user_transcript_placeholder', callId: call.info.callId, itemId, messageId: message?.id, seq: message?.seq });
  }

  private scheduleShadowJob(call: ActiveCall, itemId: string, turn: UserVoiceTurn, chunks: Buffer[], bytes: number): void {
    if (call.shadowJobs.size >= 4) {
      this.finalizeUserTranscript(call, itemId, turn, formatFallbackSpeechText(turn.durationMs), 'fallback');
      return;
    }
    const job = this.finishShadowTranscript(call, itemId, turn, chunks, bytes).catch(() => {
      this.finalizeUserTranscript(call, itemId, turn, formatFallbackSpeechText(turn.durationMs), 'fallback');
    }).finally(() => { call.shadowJobs.delete(job); });
    call.shadowJobs.add(job);
  }

  private startShadowTranscript(call: ActiveCall, itemId: string, audioEndMs?: number): void {
    if (!itemId || call.userTurns.has(itemId)) return;
    if (!resolveRealtimeVoiceAgentOptions(call.settings).enableUserStt) {
      resetCapturedAudio(call);
      call.userTurns.set(itemId, { assistantCountAtCreate: call.persistedAssistantCount });
      return;
    }
    const { chunks, bytes, durationMs } = drainCapturedSpeech(call, audioEndMs);
    const turn: UserVoiceTurn = { durationMs, assistantCountAtCreate: call.persistedAssistantCount };
    call.userTurns.set(itemId, turn);
    void this.enqueueWrite(call, (writerRunId) => this.reserveOrCommitUserSlot(call, itemId, turn, writerRunId));
    this.scheduleShadowJob(call, itemId, turn, chunks, bytes);
  }

  private canRunShadowStt(call: ActiveCall, bytes: number): boolean {
    return bytes > 0 && !call.abort.signal.aborted && this.canAccessStore()
      && resolveRealtimeVoiceAgentOptions(call.settings).enableUserStt;
  }

  private readShadowSttConfig() {
    const settings = this.runtime.store.getDaemonControl<Parameters<typeof transcribeAudioBuffer>[1]['settings']>('media_settings');
    const fallbackProvider = resolveProjectionSttFallback(this.runtime.store, settings?.sttBaseUrl ?? '');
    if (!settings?.sttBaseUrl && !fallbackProvider) return undefined;
    return { settings, fallbackProvider };
  }

  private async transcribeShadowChunks(call: ActiveCall, chunks: Buffer[], bytes: number): Promise<string | undefined> {
    const config = this.readShadowSttConfig();
    if (!config) return undefined;
    const wav = encodeCapturedSpeechToWav(chunks, bytes, call.info.audioFormat);
    const result = await transcribeAudioBuffer(wav, { signal: call.abort.signal, ...config, fetchFn: this.fetchFn });
    return result.ok && result.text ? result.text : undefined;
  }

  private async finishShadowTranscript(call: ActiveCall, itemId: string, turn: UserVoiceTurn, chunks: Buffer[], bytes: number): Promise<void> {
    // Leave the upstream event loop free before assembling or encoding the slice.
    await delay(0, undefined, { signal: call.abort.signal });
    if (turn.source === 'upstream') return;
    const transcribed = this.canRunShadowStt(call, bytes) ? await this.transcribeShadowChunks(call, chunks, bytes) : undefined;
    if (transcribed) this.finalizeUserTranscript(call, itemId, turn, transcribed, 'shadow_stt');
    else this.finalizeUserTranscript(call, itemId, turn, formatFallbackSpeechText(turn.durationMs), 'fallback');
  }

  private rewriteReservedUserMessage(sessionId: string, turn: UserVoiceTurn, text: string, filler: boolean): boolean {
    const parts = filler ? [] : [{ type: 'text' as const, text }];
    const changed = this.runtime.store.rewriteMessageParts(sessionId, turn.messageId!, parts);
    if (changed && filler) turn.messageId = undefined;
    return changed && !filler;
  }

  private persistFinalUserMessage(
    call: ActiveCall,
    itemId: string,
    turn: UserVoiceTurn,
    text: string,
    filler: boolean,
    writerRunId: string
  ): boolean {
    if (turn.messageId) return this.rewriteReservedUserMessage(call.info.sessionId, turn, text, filler);
    if (filler || !call.settings.persistTranscript) return false;
    if (hasAssistantAfterUserTurn(call, turn)) {
      turn.lateAfterAssistant = true;
      return false;
    }
    const msg = this.runtime.store.appendMessage(call.info.sessionId, 'user', [{ type: 'text', text }], {
      key: `realtime-voice:${call.info.callId}:user:${itemId}`,
      expectedWriterRunId: writerRunId
    });
    turn.messageId = msg.id;
    turn.slotSeq = msg.seq;
    return true;
  }

  private emitUserTranscriptDone(
    call: ActiveCall,
    itemId: string,
    turn: UserVoiceTurn,
    transcript: string,
    source: NonNullable<UserVoiceTurn['source']>,
    persisted: boolean
  ): void {
    const duration = turn.durationMs === undefined ? {} : { durationMs: turn.durationMs };
    this.emit(call, { type: 'user_transcript_done', callId: call.info.callId, itemId, transcript, source, persisted, ...duration });
  }

  private commitFinalUserTurn(
    call: ActiveCall,
    itemId: string,
    turn: UserVoiceTurn,
    source: NonNullable<UserVoiceTurn['source']>,
    writerRunId: string
  ): void {
    if (turn.source !== source || turn.finalizedSource === source) return;
    turn.finalizedSource = source;
    const text = stringValue(turn.transcript).trim();
    const filler = !text || isPureFillerTranscript(text);
    const persisted = this.persistFinalUserMessage(call, itemId, turn, text, filler, writerRunId);
    recordUserHookTurn(call, turn, text, filler, source);
    this.emitUserTranscriptDone(call, itemId, turn, filler ? '' : text, source, persisted);
  }

  private finalizeUserTranscript(call: ActiveCall, itemId: string, turn: UserVoiceTurn, text: string, source: NonNullable<UserVoiceTurn['source']>): void {
    if (turn.source === 'upstream' || (turn.source && source !== 'upstream')) return;
    turn.source = source;
    turn.transcript = text;
    void this.enqueueWrite(call, (writerRunId) => {
      this.commitFinalUserTurn(call, itemId, turn, source, writerRunId);
    });
  }

  private flushSeeds(call: ActiveCall): boolean {
    for (const seed of call.seedMessages.splice(0)) {
      if (!this.send(call, { type: 'conversation.item.create', item: {
        type: 'message', role: seed.role, content: [{ type: seed.role === 'user' ? 'input_text' : 'text', text: seed.text }]
      } })) return false;
    }
    return true;
  }

  private flushStartupAudio(call: ActiveCall): boolean {
    for (const audio of call.audioQueue.splice(0)) {
      if (!canSendUpstreamAudio(call)) {
        call.droppedUpstreamAudioFrames += 1;
        continue;
      }
      if (!this.send(call, { type: 'input_audio_buffer.append', audio })) return false;
      this.captureAudio(call, audio);
    }
    return true;
  }

  private sendControlMessages(call: ActiveCall, messages: Record<string, unknown>[]): boolean {
    return messages.every(message => this.send(call, message));
  }

  private readonly liveEvents = new Map<string, (call: ActiveCall, packet: Record<string, unknown>) => void>([
    ['input_audio_buffer.speech_started', (call, packet) => {
      this.interruptTurn(call, true);
      call.speechStartMs = numberValue(packet.audio_start_ms) ?? 0;
      call.speechEndMs = undefined;
      this.emit(call, {
        type: 'speech_started', callId: call.info.callId, audioStartMs: numberValue(packet.audio_start_ms) ?? 0
      });
      this.phase(call, 'listening');
    }],
    ['input_audio_buffer.speech_stopped', (call, packet) => {
      const endMs = numberValue(packet.audio_end_ms);
      call.speechEndMs = endMs;
      const itemId = stringValue(packet.item_id);
      if (itemId) this.startShadowTranscript(call, itemId, endMs);
      call.floor.onSpeechStopped();
      this.scheduleAnnouncement(call);
      this.emit(call, { type: 'speech_stopped', callId: call.info.callId, audioEndMs: endMs ?? 0 });
    }],
    ['input_audio_buffer.committed', (call, packet) => {
      this.startShadowTranscript(call, stringValue(packet.item_id), call.speechEndMs);
      call.floor.onSpeechStopped();
      this.scheduleAnnouncement(call);
    }],
    ['conversation.item.input_audio_transcription.completed', (call, packet) => {
      const itemId = stringValue(packet.item_id);
      const text = stringValue(packet.transcript).trim();
      if (!itemId || !text) return;
      const turn = call.userTurns.get(itemId) ?? {};
      call.userTurns.set(itemId, turn);
      this.finalizeUserTranscript(call, itemId, turn, text, 'upstream');
    }],
    ['response.created', (call, packet) => {
      const responseId = stringValue(objectValue(packet.response)?.id, stringValue(packet.response_id));
      if (responseId) this.handleResponseCreated(call, responseId);
      this.phase(call, 'speaking');
    }],
    ['response.output_audio.delta', (call, packet) => {
      if (typeof packet.delta !== 'string' || this.isInterrupted(call, packet)) return;
      const ids = this.voiceChunkIds(call, packet);
      this.recordAudioPlayout(call, ids.responseId, packet.delta);
      this.emit(call, {
        type: 'audio_delta', ...ids,
        delta: packet.delta, audioFormat: call.info.audioFormat
      });
    }],
    ['response.output_audio_transcript.delta', (call, packet) => {
      if (typeof packet.delta !== 'string' || this.isInterrupted(call, packet)) return;
      this.emit(call, { type: 'transcript_delta', ...this.voiceChunkIds(call, packet), delta: packet.delta });
    }],
    ['response.output_audio_transcript.done', (call, packet) => {
      if (typeof packet.transcript !== 'string') return;
      const ids = this.voiceChunkIds(call, packet);
      const transcript = packet.transcript;
      void this.enqueueWrite(call, (writerRunId) => this.persistAssistantTranscript(call, ids, transcript, packet, writerRunId));
    }],
    ['response.function_call_arguments.done', (call, packet) => {
      const toolCallId = stringValue(packet.call_id);
      if (toolCallId && !this.isInterrupted(call, packet)) void this.runTool(call, toolCallId, stringValue(packet.name), packet.arguments);
    }],
    ['response.done', (call, packet) => this.finishResponse(call, packet)]
  ]);

  private isRecordableAssistantTurn(call: ActiveCall, itemId: string, text: string): boolean {
    return Boolean(itemId && text && !call.persistedItems.has(itemId) && !isPureFillerTranscript(text));
  }

  private recordAssistantTurn(call: ActiveCall, itemId: string, text: string, writerRunId: string): boolean {
    if (!this.isRecordableAssistantTurn(call, itemId, text)) return false;
    call.persistedItems.add(itemId);
    call.turns.push({ role: 'assistant', text });
    if (!call.settings.persistTranscript) return false;
    const saved = this.runtime.store.appendMessage(call.info.sessionId, 'assistant', [{ type: 'text', text }], {
      key: `realtime-voice:${call.info.callId}:${itemId}`,
      expectedWriterRunId: writerRunId
    });
    call.persistedAssistantCount += 1;
    call.lastPersistedAssistantSeq = saved.seq;
    return true;
  }

  private persistAssistantTranscript(
    call: ActiveCall,
    ids: { callId: string; responseId: string; itemId: string },
    transcript: string,
    packet: Record<string, unknown>,
    writerRunId: string
  ): void {
    const persisted = this.recordAssistantTurn(call, ids.itemId, transcript.trim(), writerRunId);
    const interrupted = this.isInterrupted(call, packet);
    const truncated = Boolean(ids.itemId && call.truncatedItems.has(ids.itemId));
    this.emit(call, {
      type: 'transcript_done', ...ids, transcript, persisted,
      ...(interrupted ? { interrupted: true } : {}),
      ...(truncated ? { truncated: true } : {})
    });
  }

  private isInterrupted(call: ActiveCall, packet: Record<string, unknown>): boolean {
    return call.interruptedResponses.has(stringValue(packet.response_id)) || call.interruptedItems.has(stringValue(packet.item_id));
  }

  private handleResponseCreated(call: ActiveCall, responseId: string): void {
    this.clearAnnouncementTimeout(call);
    call.activeResponseId = responseId;
    call.lastTurnResponseId = responseId;
    if (!call.responsePlayout.has(responseId)) call.responsePlayout.set(responseId, { audioBytes: 0 });
    const transition = call.floor.onResponseCreated(responseId, call.announcementRequested);
    if (transition?.status === 'playing') call.activeAnnouncementResponseId = responseId;
    this.announceTransition(call, transition);
    call.announcementRequested = false;
  }

  private recordAudioPlayout(call: ActiveCall, responseId: string, base64Delta: string): void {
    if (!responseId) return;
    let state = call.responsePlayout.get(responseId);
    if (!state) {
      state = { audioBytes: 0 };
      call.responsePlayout.set(responseId, state);
    }
    state.startedAtMs ??= Date.now();
    state.audioBytes += Buffer.byteLength(base64Delta, 'base64');
  }

  private clearResponsePlayout(call: ActiveCall, responseId: string): void {
    const state = call.responsePlayout.get(responseId);
    if (!state) return;
    clearTimeout(state.drainTimer);
    call.responsePlayout.delete(responseId);
  }

  private clearAllPlayoutTimers(call: ActiveCall): void {
    for (const state of call.responsePlayout.values()) clearTimeout(state.drainTimer);
    call.responsePlayout.clear();
  }

  private completeResponsePlayout(call: ActiveCall, responseId: string): void {
    if (!responseId) return;
    this.clearResponsePlayout(call, responseId);
    if (responseId === call.activeAnnouncementResponseId) call.activeAnnouncementResponseId = undefined;
    this.announceTransition(call, call.floor.onPlayoutDrained(responseId));
    this.scheduleAnnouncement(call);
  }

  private schedulePlayoutDrain(call: ActiveCall, responseId: string): void {
    const remainingMs = remainingPlayoutMs(call, responseId);
    if (remainingMs <= 0) {
      this.completeResponsePlayout(call, responseId);
      return;
    }
    const state = call.responsePlayout.get(responseId);
    if (!state) return;
    clearTimeout(state.drainTimer);
    state.drainTimer = setTimeout(() => {
      if (this.isActive(call)) this.completeResponsePlayout(call, responseId);
    }, remainingMs);
    state.drainTimer.unref();
  }

  private clearInterruptedResponse(call: ActiveCall, responseId: string): void {
    this.clearResponsePlayout(call, responseId);
    call.interruptedResponses.add(responseId);
    call.floor.onResponseDone(responseId);
    call.floor.onPlayoutDrained(responseId);
    if (responseId === call.activeResponseId) call.activeResponseId = undefined;
  }

  private drainRemainingPlayouts(call: ActiveCall): void {
    for (const id of [...call.responsePlayout.keys()]) {
      this.clearResponsePlayout(call, id);
      call.floor.onPlayoutDrained(id);
    }
  }

  private interruptTurn(call: ActiveCall, userSpeaking: boolean, responseId = call.activeResponseId): void {
    call.floorEpoch++;
    call.toolAbort.abort();
    call.toolAbort = new AbortController();
    this.clearAnnouncementTimeout(call);
    call.announcementRequested = false;
    call.activeAnnouncementResponseId = undefined;
    this.announceTransition(call, call.floor.onSpeechStarted());
    if (responseId) this.clearInterruptedResponse(call, responseId);
    if (userSpeaking) this.drainRemainingPlayouts(call);
    if (!userSpeaking && call.speechStartMs === undefined) call.floor.onSpeechStopped();
    this.scheduleAnnouncement(call);
  }

  private voiceChunkIds(call: ActiveCall, packet: Record<string, unknown>) {
    return {
      callId: call.info.callId, responseId: stringValue(packet.response_id), itemId: stringValue(packet.item_id)
    };
  }

  private finishResponse(call: ActiveCall, packet: Record<string, unknown>): void {
    const response = objectValue(packet.response);
    const reason = objectValue(response?.status_details)?.reason;
    const responseId = stringValue(response?.id, stringValue(packet.response_id));
    if (responseId) call.completedResponses.add(responseId);
    this.announceTransition(call, call.floor.onResponseDone(responseId));
    if (responseId === call.activeResponseId) call.activeResponseId = undefined;
    this.emit(call, {
      type: 'response_done', callId: call.info.callId,
      responseId,
      status: stringValue(response?.status, 'unknown'),
      ...(typeof reason === 'string' ? { reason } : {})
    });
    if (!call.activeResponseId) this.phase(call, 'listening');
    this.schedulePlayoutDrain(call, responseId);
    this.scheduleAnnouncement(call);
  }

  private handleDirectGoalChange(call: ActiveCall, event: VoiceGoalChangedEvent): void {
    if (!this.isActive(call) || !this.runtime.store.isOpen) return;
    const { sessionId, callId } = call.info;
    try {
      const service = new BotGoalService(this.runtime.store, Date.now, sessionId);
      const goal = service.get(event.botId, event.goalId);
      if (goal) {
        call.goals.set(goal.id, `${goal.revision}:${goal.status}:${goal.updatedAt}`);
      }
      this.emit(call, {
        type: 'goal_update',
        callId,
        botId: event.botId,
        goalId: event.goalId,
        alias: event.alias,
        revision: event.revision,
        status: event.status,
        title: event.title,
        summary: event.summary
      });
    } catch {
      this.runtime.emitTraceEvent(sessionId, { kind: 'turn_end', payload: { source: 'realtime_voice', callId, monitorFailed: true } });
    }
  }

  private resolveBotMonitorScope(session: SessionRecord): { botId: string; service: BotGoalService; goals: BotGoal[] } | undefined {
    const botId = canonicalBotIdFromSession(session);
    if (session.mode !== 'chat' || !botId || !this.runtime.store.getBot(botId)) return undefined;
    const service = new BotGoalService(this.runtime.store, Date.now, session.id);
    return { botId, service, goals: service.list(botId) };
  }

  private scanMonitorSnapshot(call: ActiveCall, session: SessionRecord, initial: boolean): void {
    const botScope = this.resolveBotMonitorScope(session);
    if (botScope) {
      for (const goal of botScope.goals) this.publishGoal(call, botScope.botId, goal, initial);
    }
    for (const approval of this.runtime.store.listApprovals({ status: 'pending' })) {
      this.publishApprovalIfScoped(call, session, approval, botScope, initial);
    }
  }

  private monitorBackground(call: ActiveCall, initial: boolean): void {
    if (!this.isActive(call) || !this.canAccessStore()) return;
    const { sessionId, callId } = call.info;
    try {
      const session = this.runtime.getSession(sessionId);
      if (session) this.scanMonitorSnapshot(call, session, initial);
    } catch {
      this.runtime.emitTraceEvent(sessionId, { kind: 'turn_end', payload: { source: 'realtime_voice', callId, monitorFailed: true } });
    }
  }

  private matchApprovalScope(
    session: SessionRecord,
    approval: ApprovalRecord,
    botScope: { botId: string; service: BotGoalService; goals: BotGoal[] } | undefined
  ): { matched: boolean; goalId?: string } {
    if (approval.sessionId === session.id) return { matched: true };
    const chain = ownedDescendantChain(this.runtime, session, approval.sessionId);
    if (!chain.length) return { matched: false };
    if (!botScope) return { matched: true };
    const goalId = findMatchingGoalIdForChain(chain, session.id, botScope.goals, botScope.service, botScope.botId);
    return goalId ? { matched: true, goalId } : { matched: false };
  }

  private emitScopedApproval(call: ActiveCall, approval: ApprovalRecord, goalId: string | undefined): void {
    const summary = `Approval required for ${approval.toolName}`;
    const goalField = goalId ? { goalId } : {};
    this.emit(call, { type: 'approval_required', callId: call.info.callId, approvalId: approval.id, toolName: approval.toolName, summary, ...goalField });
    this.queueAnnouncement(call, { eventId: `approval:${approval.id}`, priority: 'approval', approvalId: approval.id, ...goalField, summary });
  }

  private publishApprovalIfScoped(
    call: ActiveCall,
    session: SessionRecord,
    approval: ApprovalRecord,
    botScope: { botId: string; service: BotGoalService; goals: BotGoal[] } | undefined,
    initial: boolean
  ): void {
    if (call.approvals.has(approval.id)) return;
    const scope = this.matchApprovalScope(session, approval, botScope);
    if (!scope.matched) return;
    call.approvals.add(approval.id);
    if (!initial) this.emitScopedApproval(call, approval, scope.goalId);
  }

  private publishGoal(call: ActiveCall, botId: string, goal: BotGoal, initial: boolean): void {
    const fingerprint = `${goal.revision}:${goal.status}:${goal.updatedAt}`;
    if (call.goals.get(goal.id) === fingerprint) return;
    call.goals.set(goal.id, fingerprint);
    if (initial) return;
    const alias = goalAlias(goal.seq);
    const title = redactToolContent(goal.title).slice(0, 120);
    const summary = `${alias} ${title}: ${goal.status}`;
    this.emit(call, { type: 'goal_update', callId: call.info.callId, botId, goalId: goal.id, alias, revision: goal.revision, status: goal.status, title, summary });
    const priority = ['completed', 'failed', 'cancelled', 'archived'].includes(goal.status) ? 'terminal'
      : goal.status === 'pending_review' ? 'pending_review' : 'milestone';
    this.queueAnnouncement(call, { eventId: `goal:${goal.id}:${fingerprint}`, priority, goalId: goal.id, alias, revision: goal.revision, summary });
  }

  private queueAnnouncement(call: ActiveCall, update: Omit<VoiceAnnouncementItem, 'createdAtMs' | 'expiresAtMs'>): void {
    const createdAtMs = Date.now();
    const item = { ...update, createdAtMs, expiresAtMs: createdAtMs + 60_000 };
    call.floor.enqueue(item);
    this.emit(call, { type: 'announcement', callId: call.info.callId, eventId: item.eventId, priority: item.priority, summary: item.summary, status: 'queued' });
    this.scheduleAnnouncement(call);
  }

  private announceTransition(call: ActiveCall, transition?: VoiceAnnouncementTransition): void {
    if (!transition) return;
    const { eventId, priority, summary } = transition.item;
    this.emit(call, { type: 'announcement', callId: call.info.callId, eventId, priority, summary, status: transition.status });
  }

  private clearAnnouncementTimeout(call: ActiveCall): void {
    clearTimeout(call.announcementTimeoutTimer);
    call.announcementTimeoutTimer = undefined;
  }

  private armAnnouncementTimeout(call: ActiveCall): void {
    this.clearAnnouncementTimeout(call);
    call.announcementTimeoutTimer = setTimeout(() => {
      if (this.isActive(call)) this.releaseAnnouncementSlot(call);
    }, this.announcementTimeoutMs);
    call.announcementTimeoutTimer.unref();
  }

  private clearFailedResponse(call: ActiveCall, responseId: string | undefined): void {
    if (!responseId) return;
    this.clearResponsePlayout(call, responseId);
    if (responseId === call.activeResponseId) call.activeResponseId = undefined;
    if (responseId === call.activeAnnouncementResponseId) call.activeAnnouncementResponseId = undefined;
  }

  private releaseAnnouncementSlot(call: ActiveCall, responseId?: string): void {
    this.clearAnnouncementTimeout(call);
    call.announcementRequested = false;
    if (!responseId) call.activeAnnouncementResponseId = undefined;
    this.clearFailedResponse(call, responseId);
    this.announceTransition(call, call.floor.onAnnouncementFailed(responseId));
    if (!call.activeResponseId && this.isActive(call) && call.phase === 'speaking') {
      this.phase(call, 'listening');
    }
    this.scheduleAnnouncement(call);
  }

  private canDispatchAnnouncement(call: ActiveCall, epoch: number): boolean {
    return this.isActive(call) && epoch === call.floorEpoch && call.subscribers.size > 0;
  }

  private dispatchNextAnnouncement(call: ActiveCall, epoch: number): void {
    if (!this.canDispatchAnnouncement(call, epoch)) return;
    const next = call.floor.tryAcquireNext();
    if (!next) {
      this.scheduleAnnouncement(call);
      return;
    }
    call.announcementRequested = true;
    if (!this.sendControlMessages(call, next.wireMessages)) {
      this.releaseAnnouncementSlot(call);
      return;
    }
    this.armAnnouncementTimeout(call);
  }

  private scheduleAnnouncement(call: ActiveCall): void {
    clearTimeout(call.announcementTimer);
    call.announcementTimer = undefined;
    if (!this.isActive(call) || call.handshake !== 'ready' || call.subscribers.size === 0) return;
    const ms = call.floor.nextRetryDelayMs();
    if (ms === undefined) return;
    const epoch = call.floorEpoch;
    call.announcementTimer = setTimeout(() => {
      call.announcementTimer = undefined;
      this.dispatchNextAnnouncement(call, epoch);
    }, ms);
    call.announcementTimer.unref();
  }

  private async runTool(call: ActiveCall, toolCallId: string, name: string, rawArgs: unknown): Promise<void> {
    if (call.seenToolCalls.has(toolCallId)) return;
    call.seenToolCalls.add(toolCallId);
    const floorEpoch = call.floorEpoch;
    const { callId, sessionId } = call.info;
    const signal = call.toolAbort.signal;
    const args = parseJsonObject(rawArgs);
    let result: ToolExecutionResult;
    call.floor.onToolBatchStart();
    try {
      try {
        if (!call.advertisedTools.has(name)) throw new Error('Tool is not authorized for realtime voice');
        if (!args) throw new Error('Tool arguments must be a JSON object');
        result = await this.executeVoiceTool(call, toolCallId, name, args, signal);
      } catch (error) {
        result = { ok: false, content: errorDetail(error) };
      }
      if (!this.isActive(call) || floorEpoch !== call.floorEpoch) return;
      const formatted = formatVoiceToolOutput(name, result, process.env);
      if (result.ok && name === 'tool_search' && resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) {
        this.hotPlugTools(call, result.content);
      }
      const item = { type: 'function_call_output', call_id: toolCallId, output: formatted.modelOutput };
      if (!this.send(call, { type: 'conversation.item.create', item })) return;
      this.emit(call, { type: 'tool_call', callId, toolCallId, name, status: result.ok ? 'done' : 'error', summary: formatted.summary });
      if (call.settings.persistTranscript && call.settings.enableTools && call.advertisedTools.has(name) && args) {
        const key = `realtime-voice:${callId}:tool:${toolCallId}`;
        void this.enqueueWrite(call, (writerRunId) => {
          if (floorEpoch !== call.floorEpoch) return;
          this.runtime.store.transaction(() => {
            // Keep the exact input on the approval record only; transcript cards retain the tool identity and sanitized output.
            this.runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'tool_call', toolCallId, name, input: {} }], {
              key: `${key}:call`, expectedWriterRunId: writerRunId
            });
            this.runtime.store.appendMessage(sessionId, 'tool', [{ type: 'tool_result', toolCallId, name, ok: result.ok, content: formatted.chatContent }], {
              key: `${key}:result`, expectedWriterRunId: writerRunId
            });
          });
        });
      }
    } finally {
      call.floor.onToolOutputSent();
      this.scheduleAnnouncement(call);
    }
  }

  private hotPlugTools(call: ActiveCall, rawResult: string): void {
    const tools = resolveHotPluggableToolsFromSearch(this.runtime, call.info.sessionId, rawResult, call.advertisedTools);
    if (!tools.length) return;
    for (const tool of tools) {
      call.toolMap.set(tool.name, tool);
      call.advertisedTools.add(tool.name);
    }
    this.send(call, {
      type: 'session.update',
      session: {
        type: 'realtime',
        tools: [...call.toolMap.values()].map(tool => ({
          type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema
        }))
      }
    });
  }

  private liveTool(call: ActiveCall, name: string): ToolContract | undefined {
    const sessionId = call.info.sessionId;
    if (!resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) {
      return voiceTools(this.runtime, sessionId).find(tool => tool.name === name);
    }
    const selected = this.initialTools(call).find(tool => tool.name === name);
    if (selected || VOICE_GATEWAY_TOOL_NAMES.some(gatewayName => gatewayName === name)) return selected;
    return resolveHotPluggableToolsFromSearch(this.runtime, sessionId, JSON.stringify([name]), new Set())[0];
  }

  private async loadVoiceApprovalPolicy(): Promise<FileApprovalPolicy | undefined> {
    return mergeApprovalPolicies(await loadPolicyFromRepo(this.runtime.repoRoot), parseApprovalPolicyFromEnv(process.env));
  }

  private voicePermissionMode(sessionId: string) {
    return this.runtime.getSession(sessionId)?.metadata.permissionMode === 'deny'
      ? 'deny' as const
      : this.runtime.getPermissionMode(sessionId);
  }

  private async revalidateApprovedTool(
    call: ActiveCall,
    name: string,
    priorSession: SessionRecord,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ context: RunContext; tool: ToolContract }> {
    currentVoiceSession(this.runtime, priorSession);
    const context = await voiceToolContext(this.runtime, call.info.sessionId, signal);
    const tool = this.liveTool(call, name);
    const policy = await this.loadVoiceApprovalPolicy();
    if (!tool || (await evaluateVoiceToolExecution(tool, context, policy, args, this.voicePermissionMode(call.info.sessionId))).decision === 'deny') {
      throw new Error('Tool is not authorized for realtime voice');
    }
    return { context, tool };
  }

  private async approveAndRecheckTool(
    call: ActiveCall,
    toolCallId: string,
    name: string,
    priorSession: SessionRecord,
    args: Record<string, unknown>,
    decision: VoiceToolExecutionDecision,
    signal: AbortSignal
  ): Promise<{ context: RunContext; tool: ToolContract; ledger: SourceLedger } | { denied: ToolExecutionResult }> {
    await this.awaitApproval(call, toolCallId, name, args, decision, signal);
    const refreshed = await this.revalidateApprovedTool(call, name, priorSession, args, signal);
    const postScope = checkVoiceSourceScope(this.runtime, refreshed.context, refreshed.tool, args);
    if (postScope.denied) return { denied: postScope.denied };
    return { ...refreshed, ledger: postScope.ledger };
  }

  private async authorizeDualBrainTool(
    call: ActiveCall,
    toolCallId: string,
    tool: ToolContract,
    context: RunContext,
    policy: FileApprovalPolicy | undefined,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ context: RunContext; tool: ToolContract; ledger: SourceLedger } | { denied: ToolExecutionResult }> {
    const decision = await evaluateVoiceToolExecution(tool, context, policy, args, this.voicePermissionMode(call.info.sessionId));
    signal.throwIfAborted();
    if (decision.decision === 'deny') throw denialError(decision.reason);
    const initialScope = checkVoiceSourceScope(
      this.runtime, context, tool, args, decision.decision === 'require_approval'
    );
    if (initialScope.denied) return { denied: initialScope.denied };
    if (decision.decision !== 'require_approval') return { context, tool, ledger: initialScope.ledger };
    return this.approveAndRecheckTool(call, toolCallId, tool.name, context.session, args, decision, signal);
  }

  private async resolveAuthorizedTool(
    call: ActiveCall,
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ context: RunContext; tool: ToolContract; ledger: SourceLedger } | { denied: ToolExecutionResult }> {
    const { sessionId } = call.info;
    const policy = await this.loadVoiceApprovalPolicy();
    signal.throwIfAborted();
    const context = await voiceToolContext(this.runtime, sessionId, signal);
    const tool = this.liveTool(call, name);
    if (!tool) throw new Error('Tool is not authorized for realtime voice');
    if (!resolveRealtimeVoiceAgentOptions(call.settings).enableDualBrain) {
      verifyVoiceToolApproval(tool, context, policy, args);
      const scope = checkVoiceSourceScope(this.runtime, context, tool, args);
      return scope.denied ? { denied: scope.denied } : { context, tool, ledger: scope.ledger };
    }
    return this.authorizeDualBrainTool(call, toolCallId, tool, context, policy, args, signal);
  }

  private async executeVoiceTool(call: ActiveCall, toolCallId: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolExecutionResult> {
    const { callId, sessionId } = call.info;
    const resolved = await this.resolveAuthorizedTool(call, toolCallId, name, args, signal);
    if ('denied' in resolved) return resolved.denied;
    signal.throwIfAborted();
    currentVoiceSession(this.runtime, resolved.context.session);
    this.emit(call, { type: 'tool_call', callId, toolCallId, name, status: 'running' });
    signal.throwIfAborted();
    const result = await resolved.tool.execute(resolved.context, args);
    if (result.content.includes('«external')) {
      resolved.ledger.record(sessionId, { kind: 'tool', ref: `${resolved.tool.name}:${Date.now()}`, label: resolved.tool.name });
    }
    return result;
  }

  private async pollApprovalStatus(approvalId: string, name: string, deadline: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      if (!this.canAccessStore()) throw new Error(`Approval for ${name} was cancelled.`);
      const approval = this.runtime.store.getApproval(approvalId);
      // A poll can straddle the deadline. Use the recorded decision time.
      if (approval?.status === 'approved' && Date.parse(approval.updatedAt) < deadline) return;
      if (approval?.status !== 'pending') break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await delay(Math.min(100, remainingMs), undefined, { signal });
    }
    throw new Error(`Approval for ${name} was rejected.`);
  }

  private expirePendingApproval(approvalId: string, signal: AbortSignal): void {
    if (!this.runtime.store.isOpen) return;
    if (this.runtime.store.getApproval(approvalId)?.status !== 'pending') return;
    const reason = signal.aborted ? 'Realtime voice turn interrupted' : 'Realtime voice approval timed out';
    this.runtime.store.markApprovalExpired(approvalId, reason);
  }

  private finishApprovalWait(call: ActiveCall, approvalId: string, signal: AbortSignal): void {
    call.pendingApprovals--;
    if (this.isActive(call) && call.pendingApprovals === 0) {
      clearTimeout(call.idleTimer);
      call.idleTimer = setTimeout(() => this.closeCall(call), this.idleTimeoutMs);
      call.idleTimer.unref();
    }
    this.expirePendingApproval(approvalId, signal);
  }

  private async awaitApproval(
    call: ActiveCall,
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    decision: VoiceToolExecutionDecision,
    signal: AbortSignal
  ): Promise<void> {
    const { sessionId, callId } = call.info;
    const deadline = Date.now() + this.approvalTimeoutMs;
    const approval = this.runtime.store.createApproval({
      sessionId, toolName: name, reason: formatVoiceApprovalReason(decision), args,
      idempotencyKey: `voice_approval:${callId}:${toolCallId}`, expiresAt: new Date(deadline).toISOString()
    });
    call.pendingApprovals++;
    clearTimeout(call.idleTimer);
    call.idleTimer = undefined;
    call.approvals.add(approval.id);
    const summary = `Approval required for ${name}`;
    try {
      this.emit(call, { type: 'tool_call', callId, toolCallId, name, status: 'pending', approvalId: approval.id, summary });
      this.emit(call, { type: 'approval_required', callId, approvalId: approval.id, toolName: name, summary });
      await this.pollApprovalStatus(approval.id, name, deadline, signal);
    } finally {
      this.finishApprovalWait(call, approval.id, signal);
    }
  }
}
