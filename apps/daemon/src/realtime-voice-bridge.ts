import { randomUUID } from 'node:crypto';
import {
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
  redactToolContent,
  resolveEffectiveWorkspace,
  sharedMessageVisible,
  toWireAudioFormat,
  validateRealtimeEndpointUrl,
  ValidationError,
  workspaceBindingFromMetadata,
  workspaceBindingsEqual,
  type ApprovalPolicy,
  type FileApprovalPolicy,
  type RawAgentRuntime,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceCallPhase,
  type RealtimeVoiceHealthResult,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSseEvent,
  type RealtimeVoiceWireFormat,
  type RunContext,
  type SessionRecord,
  type ToolContract,
  type ToolExecutionResult
} from '@ppeng/agent-core';

export type RealtimeWebSocketLike = Pick<WebSocket, 'readyState' | 'addEventListener' | 'removeEventListener' | 'send' | 'close'>;
export type WebSocketFactory = (url: string) => RealtimeWebSocketLike;

export interface RealtimeVoiceBridgeOptions {
  webSocketFactory?: WebSocketFactory;
  idleTimeoutMs?: number;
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

export interface RealtimeVoiceControl {
  action: 'cancel' | 'greet' | 'prompt';
  text?: string;
}

const MAX_BUFFERED_AUDIO_FRAMES = 25;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const OPEN = 1;

const SAFE_TOOL_NAMES = new Set([
  'memory_get', 'memory_search', 'read_file', 'glob_files', 'grep_files', 'list_files',
  'read_chat_attachment', 'search_chat_attachment', 'quote_get', 'fundamentals_get', 'news_search'
]);

type VoiceToolPolicy = Pick<ToolContract, 'name' | 'needsApproval'>
  & Partial<Pick<ToolContract, 'approvalMode' | 'sideEffectLevel' | 'access'>>
  & { readOnly?: boolean };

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

const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]:/i;
const IPV4_MAPPED_LINK_LOCAL_RE = /^::ffff:(169\.254\.|a9fe:)/i;

function assertProbeHostAllowed(healthUrl: string): void {
  const host = new URL(healthUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.startsWith('169.254.') || IPV6_LINK_LOCAL_RE.test(host) || IPV4_MAPPED_LINK_LOCAL_RE.test(host)) {
    throw new Error('Realtime voice health probe blocks link-local metadata hosts');
  }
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
  fetchFn: typeof fetch = fetch
): Promise<RealtimeVoiceHealthResult> {
  const started = performance.now();
  let healthUrl = '';
  const latencyMs = () => Math.round(performance.now() - started);
  const signal = AbortSignal.timeout(4000);
  try {
    healthUrl = deriveRealtimeHealthUrl(endpointUrl);
    if (!healthUrl) throw new Error('Realtime voice endpoint is not configured');
    assertProbeHostAllowed(healthUrl);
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
  if (!session || !agent) return [];
  runtime.syncConnectorTools();
  const tools = runtime.availableTools();
  const exposure = inspectToolExposure({ env: process.env, tools, session, agent, settingsStore: runtime.store });
  const visibleNames = new Set(exposure.items.filter(item => item.state !== 'unavailable').map(item => item.name));
  const permission = runtime.getPermissionMode(sessionId);
  return tools.filter(tool => {
    if (!visibleNames.has(tool.name) || !isReadOnlyVoiceTool(tool)) return false;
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
  const path = stringValue(args.path);
  if (requiresApproval(policy, tool) || requiresApproval(contextHasApprovalPolicy(context), tool)
    || filePolicyRequiresPathApproval(policy, tool.name, path)) {
    throw new Error('Tool is not authorized for realtime voice');
  }
}

function toolOutput(result: ToolExecutionResult): string {
  const content = redactToolContent(result.content);
  return result.ok ? content : JSON.stringify({ error: content });
}

function controlMessages(body: RealtimeVoiceControl): Record<string, unknown>[] {
  switch (body.action) {
    case 'cancel': return [{ type: 'response.cancel' }];
    case 'greet': return [{ type: 'response.create' }];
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

interface ActiveCall {
  info: RealtimeVoiceCallInfo;
  settings: RealtimeVoiceSettings;
  socket: RealtimeWebSocketLike;
  phase: RealtimeVoiceCallPhase;
  handshake: 'awaiting_create' | 'awaiting_update' | 'ready';
  audioQueue: string[];
  controlQueue: Array<Record<string, unknown>[]>;
  subscribers: Set<Subscriber>;
  persistedItems: Set<string>;
  advertisedTools: Set<string>;
  seenToolCalls: Set<string>;
  abort: AbortController;
  idleTimer?: NodeJS.Timeout;
  detachSocket: () => void;
}

function closeSubscriber(subscriber: Subscriber): void {
  try {
    subscriber.onClose?.();
  } catch {
    // A disconnected subscriber cannot prevent cleanup of the others.
  }
}

export class RealtimeVoiceBridgeManager {
  private readonly calls = new Map<string, ActiveCall>();
  private readonly webSocketFactory: WebSocketFactory;
  private readonly idleTimeoutMs: number;
  private destroyed = false;

  constructor(private readonly runtime: RawAgentRuntime, options: RealtimeVoiceBridgeOptions = {}) {
    this.webSocketFactory = options.webSocketFactory ?? (url => new WebSocket(url));
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  start(sessionId: string, settings: RealtimeVoiceSettings, options: RealtimeVoiceStartOptions = {}): RealtimeVoiceCallInfo {
    if (this.destroyed) throw new Error('Realtime voice bridge has shut down');
    const url = validateStartEndpoint(settings);
    const format = toWireAudioFormat(settings.audioFormat);
    const instructions = buildVoiceSessionInstructions(this.runtime, sessionId, settings, options.instructions);
    const info: RealtimeVoiceCallInfo = {
      callId: randomUUID(), sessionId, audioFormat: settings.audioFormat,
      voiceLabel: options.voiceLabel ?? settings.voiceLabel
    };
    const previous = this.calls.get(sessionId);
    if (previous) this.closeCall(previous);

    const socket = this.webSocketFactory(url);
    const onMessage = (event: MessageEvent) => this.receive(call, event.data, instructions, format);
    const onError = () => this.closeCall(call, 'Realtime voice WebSocket connection error');
    const onClose = () => this.closeCall(call);
    const call: ActiveCall = {
      info, settings: { ...settings }, socket, phase: 'connecting', handshake: 'awaiting_create',
      audioQueue: [], controlQueue: [], subscribers: new Set(), persistedItems: new Set(),
      advertisedTools: new Set(), seenToolCalls: new Set(), abort: new AbortController(),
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

  private receive(call: ActiveCall, data: unknown, instructions: string, format: RealtimeVoiceWireFormat): void {
    if (!this.isActive(call)) return;
    const packet = parseJsonObject(data);
    if (!packet) return;
    try {
      if (packet.type === 'session.created') this.configure(call, instructions, format);
      else this.handlePacket(call, packet);
    } catch {
      this.closeCall(call, 'Realtime voice upstream message could not be processed');
    }
  }

  private configure(call: ActiveCall, instructions: string, format: RealtimeVoiceWireFormat): void {
    if (call.handshake !== 'awaiting_create') return;
    const tools = call.settings.enableTools ? voiceTools(this.runtime, call.info.sessionId) : [];
    call.advertisedTools = new Set(tools.map(tool => tool.name));
    call.handshake = 'awaiting_update';
    this.send(call, {
      type: 'session.update',
      session: {
        type: 'realtime', instructions,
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

  subscribe(
    sessionId: string,
    callId: string,
    onEvent: Subscriber['onEvent'],
    onClose?: Subscriber['onClose']
  ): (() => void) | undefined {
    const call = this.getCall(sessionId, callId);
    if (!call) return undefined;
    const subscriber = { onEvent, onClose };
    call.subscribers.add(subscriber);
    this.notify(call, subscriber, { type: 'voice_state', callId, phase: call.phase });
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
    return this.send(call, { type: 'input_audio_buffer.append', audio: base64Audio });
  }

  control(sessionId: string, callId: string, body: RealtimeVoiceControl): boolean {
    const call = this.getCall(sessionId, callId);
    if (!call) return false;
    const messages = controlMessages(body);
    if (call.handshake !== 'ready') {
      if (call.controlQueue.length === MAX_BUFFERED_AUDIO_FRAMES) {
        throw new ValidationError('Too many controls queued while realtime voice is connecting');
      }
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
    for (const call of this.calls.values()) this.closeCall(call);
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
    if (call.subscribers.size === 0) this.closeCall(call);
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
    call.idleTimer = undefined;
    call.abort.abort();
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

  private upstreamError(call: ActiveCall, payload: unknown): void {
    const detail = objectValue(payload)?.message;
    const message = redactToolContent(stringValue(detail, 'Realtime voice upstream error'));
    if (call.handshake === 'ready') {
      this.emit(call, { type: 'error', callId: call.info.callId, message });
    } else {
      this.closeCall(call, message);
    }
  }

  private finishHandshake(call: ActiveCall): void {
    if (call.handshake !== 'awaiting_update') return;
    call.handshake = 'ready';
    call.idleTimer?.refresh();
    if (!this.flushStartupAudio(call)) return;
    const controls = call.controlQueue.splice(0);
    if (!controls.every(messages => this.sendControlMessages(call, messages))) return;
    this.phase(call, 'listening');
  }

  private flushStartupAudio(call: ActiveCall): boolean {
    for (const audio of call.audioQueue.splice(0)) {
      if (!this.send(call, { type: 'input_audio_buffer.append', audio })) return false;
    }
    return true;
  }

  private sendControlMessages(call: ActiveCall, messages: Record<string, unknown>[]): boolean {
    return messages.every(message => this.send(call, message));
  }

  private readonly liveEvents = new Map<string, (call: ActiveCall, packet: Record<string, unknown>) => void>([
    ['input_audio_buffer.speech_started', (call, packet) => {
      this.emit(call, {
        type: 'speech_started', callId: call.info.callId, audioStartMs: numberValue(packet.audio_start_ms) ?? 0
      });
      this.phase(call, 'listening');
    }],
    ['input_audio_buffer.speech_stopped', (call, packet) => {
      this.emit(call, {
        type: 'speech_stopped', callId: call.info.callId, audioEndMs: numberValue(packet.audio_end_ms) ?? 0
      });
    }],
    ['response.created', call => this.phase(call, 'speaking')],
    ['response.output_audio.delta', (call, packet) => {
      if (typeof packet.delta !== 'string') return;
      this.emit(call, {
        type: 'audio_delta', ...this.voiceChunkIds(call, packet),
        delta: packet.delta, audioFormat: call.info.audioFormat
      });
    }],
    ['response.output_audio_transcript.delta', (call, packet) => {
      if (typeof packet.delta !== 'string') return;
      this.emit(call, { type: 'transcript_delta', ...this.voiceChunkIds(call, packet), delta: packet.delta });
    }],
    ['response.output_audio_transcript.done', (call, packet) => {
      if (typeof packet.transcript !== 'string') return;
      const ids = this.voiceChunkIds(call, packet);
      const text = packet.transcript.trim();
      const persisted = Boolean(ids.itemId && text && this.persistTranscript(call, ids.itemId, text));
      this.emit(call, { type: 'transcript_done', ...ids, transcript: packet.transcript, persisted });
    }],
    ['response.function_call_arguments.done', (call, packet) => {
      const toolCallId = stringValue(packet.call_id);
      if (toolCallId) void this.runTool(call, toolCallId, stringValue(packet.name), packet.arguments);
    }],
    ['response.done', (call, packet) => this.finishResponse(call, packet)]
  ]);

  private voiceChunkIds(call: ActiveCall, packet: Record<string, unknown>) {
    return {
      callId: call.info.callId, responseId: stringValue(packet.response_id), itemId: stringValue(packet.item_id)
    };
  }

  private finishResponse(call: ActiveCall, packet: Record<string, unknown>): void {
    const response = objectValue(packet.response);
    const reason = objectValue(response?.status_details)?.reason;
    this.emit(call, {
      type: 'response_done', callId: call.info.callId,
      responseId: stringValue(response?.id, stringValue(packet.response_id)),
      status: stringValue(response?.status, 'unknown'),
      ...(typeof reason === 'string' ? { reason } : {})
    });
    this.phase(call, 'listening');
  }

  private persistTranscript(call: ActiveCall, itemId: string, text: string): boolean {
    if (!call.settings.persistTranscript || call.persistedItems.has(itemId)) return false;
    const { sessionId, callId } = call.info;
    try {
      this.runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'text', text }], {
        key: `realtime-voice:${callId}:${itemId}`
      });
      call.persistedItems.add(itemId);
      return true;
    } catch {
      this.emit(call, { type: 'error', callId, message: 'Could not save the realtime voice transcript' });
      return false;
    }
  }

  private async runTool(call: ActiveCall, toolCallId: string, name: string, rawArgs: unknown): Promise<void> {
    if (call.seenToolCalls.has(toolCallId)) return;
    call.seenToolCalls.add(toolCallId);
    const { callId } = call.info;
    let result: ToolExecutionResult;
    try {
      result = await this.executeVoiceTool(call, toolCallId, name, rawArgs);
    } catch (error) {
      result = { ok: false, content: errorDetail(error) };
    }
    const item = { type: 'function_call_output', call_id: toolCallId, output: toolOutput(result) };
    if (this.send(call, { type: 'conversation.item.create', item })) {
      this.emit(call, { type: 'tool_call', callId, toolCallId, name, status: result.ok ? 'done' : 'error' });
    }
  }

  private async executeVoiceTool(call: ActiveCall, toolCallId: string, name: string, rawArgs: unknown): Promise<ToolExecutionResult> {
    if (!call.advertisedTools.has(name)) throw new Error('Tool is not authorized for realtime voice');
    const args = parseJsonObject(rawArgs);
    if (!args) throw new Error('Tool arguments must be a JSON object');
    const { callId, sessionId } = call.info;
    const policy = mergeApprovalPolicies(await loadPolicyFromRepo(this.runtime.repoRoot), parseApprovalPolicyFromEnv(process.env));
    const signal = call.abort.signal;
    signal.throwIfAborted();
    const context = await voiceToolContext(this.runtime, sessionId, signal);
    signal.throwIfAborted();
    const tool = voiceTools(this.runtime, sessionId).find(candidate => candidate.name === name);
    if (!tool) throw new Error('Tool is not authorized for realtime voice');
    verifyVoiceToolApproval(tool, context, policy, args);
    this.emit(call, { type: 'tool_call', callId, toolCallId, name, status: 'running' });
    signal.throwIfAborted();
    return tool.execute(context, args);
  }
}
