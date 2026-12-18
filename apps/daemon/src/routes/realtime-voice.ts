/**
 * Daemon HTTP & SSE routes for full-duplex realtime voice (OpenAI Realtime GA / fish-realtime).
 *
 * Settings persist in `daemon_control` KV (`realtime_voice_settings`) with zero new env switches.
 * Bridge lifecycle is owned here (with SIGTERM/SIGINT cleanup + idle call GC) so `server.ts`
 * remains untouched.
 */

import {
  AppError,
  DEFAULT_REALTIME_VOICE_SETTINGS,
  NotFoundError,
  PayloadTooLargeError,
  ValidationError,
  deriveRealtimeHealthUrl,
  readRealtimeVoiceSettings,
  resolveRealtimeVoiceAgentOptions,
  validateRealtimeEndpointUrl,
  writeRealtimeVoiceSettings,
  type RawAgentRuntime,
  type RealtimeVoiceSettings
} from '@ppeng/agent-core';
import { json, sseInit, sseSend } from '../http-utils.js';
import {
  RealtimeVoiceBridgeManager,
  probeRealtimeVoiceHealth,
  type RealtimeVoiceControl,
  type RealtimeVoiceStartOptions,
  type WebSocketFactory
} from '../realtime-voice-bridge.js';
import type { RouteContext, RouteSpec } from '../routing.js';
import { RealtimeVoiceWsServer, type RealtimeVoiceWsConnection } from '../realtime-voice-ws.js';
import { wrapSessionIdRoutes } from '../session-guard.js';

export const MAX_REALTIME_VOICE_AUDIO_BYTES = 256 * 1024;
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;

const MAX_INSTRUCTIONS_LENGTH = 8000;
const MAX_VOICE_LABEL_LENGTH = 120;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface RealtimeVoiceRoutesOptions {
  bridge?: RealtimeVoiceBridgeManager;
  webSocketFactory?: WebSocketFactory;
  idleTimeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Interval for SSE keepalive comments (`: keepalive\n\n`); 0 disables. Defaults to 20s. */
  sseKeepaliveMs?: number;
  /** Enable the browser WebSocket transport; defaults to the persisted setting. */
  enableWsServer?: boolean;
  /** Injected servers own their onConnection callback; otherwise route wiring is installed. */
  wsServer?: RealtimeVoiceWsServer;
}

const activeBridgeRefs = new Set<WeakRef<RealtimeVoiceBridgeManager>>();
const trackedBridges = new WeakSet<RealtimeVoiceBridgeManager>();
const activeWsServerRefs = new Set<WeakRef<RealtimeVoiceWsServer>>();
const trackedWsServers = new WeakSet<RealtimeVoiceWsServer>();
const bridgeCleanupRegistry = new FinalizationRegistry<WeakRef<RealtimeVoiceBridgeManager>>((ref) => {
  activeBridgeRefs.delete(ref);
});
const wsCleanupRegistry = new FinalizationRegistry<WeakRef<RealtimeVoiceWsServer>>((ref) => {
  activeWsServerRefs.delete(ref);
});
let signalCleanupAttached = false;

function destroyTrackedRef(ref: WeakRef<RealtimeVoiceBridgeManager>): void {
  activeBridgeRefs.delete(ref);
  const bridge = ref.deref();
  if (!bridge) return;
  trackedBridges.delete(bridge);
  bridgeCleanupRegistry.unregister(bridge);
  bridge.destroy();
}

function destroyActiveBridges(signal?: NodeJS.Signals): void {
  signalCleanupAttached = false;
  process.off('SIGTERM', destroyActiveBridges);
  process.off('SIGINT', destroyActiveBridges);
  for (const ref of [...activeBridgeRefs]) destroyTrackedRef(ref);
  for (const ref of [...activeWsServerRefs]) {
    activeWsServerRefs.delete(ref);
    const server = ref.deref();
    if (server) {
      trackedWsServers.delete(server);
      wsCleanupRegistry.unregister(server);
      void server.destroy();
    }
  }
  if (signal && process.listenerCount(signal) === 0) {
    process.kill(process.pid, signal);
  }
}

function attachSignalCleanup(): void {
  if (!signalCleanupAttached) {
    signalCleanupAttached = true;
    process.once('SIGTERM', destroyActiveBridges);
    process.once('SIGINT', destroyActiveBridges);
  }
}

function registerWsServerShutdown(server: RealtimeVoiceWsServer): void {
  if (!trackedWsServers.has(server)) {
    trackedWsServers.add(server);
    const ref = new WeakRef(server);
    activeWsServerRefs.add(ref);
    wsCleanupRegistry.register(server, ref, server);
  }
  attachSignalCleanup();
}

function registerBridgeShutdown(bridge: RealtimeVoiceBridgeManager): void {
  if (!trackedBridges.has(bridge)) {
    trackedBridges.add(bridge);
    const ref = new WeakRef(bridge);
    activeBridgeRefs.add(ref);
    bridgeCleanupRegistry.register(bridge, ref, bridge);
  }
  attachSignalCleanup();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObjectRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeHealthUrl(endpointUrl: string): string {
  try {
    return deriveRealtimeHealthUrl(endpointUrl);
  } catch {
    return '';
  }
}

function settingsPayload(settings: RealtimeVoiceSettings) {
  return {
    settings,
    defaults: DEFAULT_REALTIME_VOICE_SETTINGS,
    healthUrl: safeHealthUrl(settings.endpointUrl)
  };
}

function assertOwnSettingKeys(body: Record<string, unknown>): void {
  const optionalKeys = new Set(['enableUserStt', 'enableDualBrain', 'enableWsTransport']);
  for (const key of Object.keys(body)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_REALTIME_VOICE_SETTINGS, key) && !optionalKeys.has(key)) {
      throw new ValidationError(`Unknown setting ${key}`);
    }
  }
}

function parseSettingsPatch(body: unknown): Partial<RealtimeVoiceSettings> {
  if (body === undefined) return {};
  if (!isPlainObject(body)) throw new ValidationError('Invalid realtime voice settings patch');
  assertOwnSettingKeys(body);
  return body as Partial<RealtimeVoiceSettings>;
}

function readProbeEndpointField(body: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'endpointUrl')) return undefined;
  if (body.endpointUrl === undefined) return undefined;
  if (typeof body.endpointUrl !== 'string') {
    throw new ValidationError('Invalid endpointUrl: expected a ws:// or wss:// URL');
  }
  return body.endpointUrl;
}

function extractProbeCandidate(body: unknown, savedEndpointUrl: string): string {
  if (body === undefined) return savedEndpointUrl;
  if (!isPlainObject(body)) throw new ValidationError('Invalid realtime voice probe body');
  return readProbeEndpointField(body) ?? savedEndpointUrl;
}

function parseProbeEndpoint(body: unknown, savedEndpointUrl: string): string {
  const candidate = extractProbeCandidate(body, savedEndpointUrl);
  try {
    return validateRealtimeEndpointUrl(candidate);
  } catch (error) {
    throw new ValidationError(errorMessage(error));
  }
}

function optionalTrimmedString(
  body: Record<string, unknown>,
  field: 'instructions' | 'voiceLabel',
  maxLength: number
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`Invalid ${field}`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ValidationError(`Invalid ${field}: expected at most ${maxLength} characters`);
  }
  return trimmed || undefined;
}

function parseStartOptions(body: unknown): RealtimeVoiceStartOptions {
  if (body === undefined) return {};
  if (!isPlainObject(body)) throw new ValidationError('Invalid realtime voice start body');
  for (const key of Object.keys(body)) {
    if (key !== 'instructions' && key !== 'voiceLabel') throw new ValidationError(`Unknown start option ${key}`);
  }
  const instructions = optionalTrimmedString(body, 'instructions', MAX_INSTRUCTIONS_LENGTH);
  const voiceLabel = optionalTrimmedString(body, 'voiceLabel', MAX_VOICE_LABEL_LENGTH);
  return {
    ...(instructions === undefined ? {} : { instructions }),
    ...(voiceLabel === undefined ? {} : { voiceLabel })
  };
}

function assertValidBase64Audio(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_REALTIME_VOICE_AUDIO_BYTES) {
    throw new PayloadTooLargeError(MAX_REALTIME_VOICE_AUDIO_BYTES);
  }
  const audio = raw.trim();
  if (!audio) throw new ValidationError('Audio payload is required');
  if (audio.length % 4 !== 0 || !BASE64_PATTERN.test(audio)) {
    throw new ValidationError('Audio payload must be valid base64');
  }
  return audio;
}

function parseAudioPayload(body: unknown): string {
  if (!isPlainObject(body) || typeof body.audio !== 'string') {
    throw new ValidationError('Audio payload is required');
  }
  return assertValidBase64Audio(body.audio);
}

const MAX_REALTIME_VOICE_PROMPT_CHARS = 4000;

function parsePromptText(body: Record<string, unknown>): string {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new ValidationError('Prompt text is required');
  if (text.length > MAX_REALTIME_VOICE_PROMPT_CHARS) {
    throw new ValidationError(`Prompt text exceeds ${MAX_REALTIME_VOICE_PROMPT_CHARS} characters`);
  }
  return text;
}

function parseControlBody(body: unknown): RealtimeVoiceControl {
  if (!isPlainObject(body)) throw new ValidationError('Invalid realtime voice control body');
  if (body.action === 'cancel' || body.action === 'greet') return { action: body.action };
  if (body.action === 'prompt') return { action: 'prompt', text: parsePromptText(body) };
  if (body.action === 'context_sync') return { action: 'context_sync', text: parsePromptText(body) };
  if (body.action === 'truncate') {
    if (typeof body.itemId !== 'string' || !body.itemId || typeof body.audioEndMs !== 'number' || !Number.isFinite(body.audioEndMs) || body.audioEndMs < 0) {
      throw new ValidationError('itemId and audioEndMs are required');
    }
    return { action: 'truncate', itemId: body.itemId, ...(typeof body.responseId === 'string' ? { responseId: body.responseId } : {}), audioEndMs: body.audioEndMs };
  }
  throw new ValidationError('Invalid realtime voice control action');
}

function startCallOrThrow(
  bridge: RealtimeVoiceBridgeManager,
  runtime: RawAgentRuntime,
  sessionId: string,
  options: RealtimeVoiceStartOptions
) {
  const settings = readRealtimeVoiceSettings(runtime.store);
  try {
    return bridge.start(sessionId, settings, options);
  } catch (error) {
    if (error instanceof AppError) throw error;
    const message = errorMessage(error);
    if (message.startsWith('Invalid ')) throw new ValidationError(message);
    throw error;
  }
}

function isResponseClosed(response: RouteContext['response']): boolean {
  return response.destroyed || response.writableEnded;
}

function startSseKeepalive(
  response: RouteContext['response'],
  keepaliveMs: number,
  isClosed: () => boolean,
  onDisconnect: () => void
): NodeJS.Timeout | undefined {
  if (keepaliveMs <= 0) return undefined;
  const timer = setInterval(() => {
    if (isClosed() || isResponseClosed(response)) {
      onDisconnect();
      return;
    }
    try {
      response.write(': keepalive\n\n');
    } catch {
      onDisconnect();
    }
  }, keepaliveMs);
  timer.unref();
  return timer;
}

function streamCallEvents(
  bridge: RealtimeVoiceBridgeManager,
  ctx: RouteContext,
  keepaliveMs: number
): void {
  const sessionId = ctx.requireParam('id');
  const callId = ctx.requireParam('callId');
  if (!bridge.hasCall(sessionId, callId)) {
    throw new NotFoundError('Realtime voice call', callId);
  }

  const { request, response } = ctx;
  const socket = request.socket;
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let keepaliveTimer: NodeJS.Timeout | undefined;

  const detach = () => {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
    response.off('close', onDisconnect);
    response.off('error', onDisconnect);
    request.off('aborted', onDisconnect);
    socket?.off('close', onDisconnect);
  };
  const finish = (shouldUnsubscribe: boolean) => {
    if (closed) return;
    closed = true;
    detach();
    if (shouldUnsubscribe) unsubscribe?.();
    if (!isResponseClosed(response)) response.end();
  };
  const onBridgeClose = () => finish(false);
  const onDisconnect = () => finish(true);

  response.on('close', onDisconnect);
  response.on('error', onDisconnect);
  request.on('aborted', onDisconnect);
  socket?.on('close', onDisconnect);

  sseInit(response);

  unsubscribe = bridge.subscribe(
    sessionId,
    callId,
    (event) => {
      if (closed || isResponseClosed(response)) {
        onDisconnect();
        return;
      }
      sseSend(response, event.type, event);
    },
    onBridgeClose
  );

  if (!unsubscribe) {
    onBridgeClose();
    return;
  }
  if (closed) {
    unsubscribe();
    return;
  }
  keepaliveTimer = startSseKeepalive(response, keepaliveMs, () => closed, onDisconnect);
}

function parseWsControlMessage(rawControl: unknown): RealtimeVoiceControl {
  if (isPlainObject(rawControl) && rawControl.type !== undefined && rawControl.type !== 'control') {
    throw new ValidationError('Invalid realtime voice control message');
  }
  return parseControlBody(rawControl);
}

function dispatchWsControl(
  bridge: RealtimeVoiceBridgeManager,
  connection: RealtimeVoiceWsConnection,
  rawControl: unknown
): void {
  try {
    const parsed = parseWsControlMessage(rawControl);
    if (!bridge.control(connection.sessionId, connection.callId, parsed)) {
      connection.close(1008, 'Unknown call');
    }
  } catch (error) {
    connection.sendEvent({ type: 'error', callId: connection.callId, message: errorMessage(error) });
  }
}

function formatLocalWsHost(rawAddress: string | undefined): string {
  if (!rawAddress) throw new ValidationError('Cannot determine local WebSocket listener address');
  const address = rawAddress.startsWith('::ffff:') ? rawAddress.slice(7) : rawAddress;
  return address.includes(':') ? `[${address}]` : address;
}

function httpSseFallbackTicket(callId: string) {
  return {
    callId,
    ticket: '',
    wsUrl: '',
    expiresAt: new Date().toISOString(),
    transport: 'http_sse' as const
  };
}

export function realtimeVoiceRoutes(
  runtime: RawAgentRuntime,
  options: RealtimeVoiceRoutesOptions = {}
): RouteSpec[] {
  const bridge = options.bridge ?? new RealtimeVoiceBridgeManager(runtime, {
    webSocketFactory: options.webSocketFactory,
    idleTimeoutMs: options.idleTimeoutMs,
    disconnectGraceMs: 8_000
  });
  const fetchFn = options.fetchFn ?? fetch;
  const sseKeepaliveMs = options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
  const wsConnections = new Map<string, { connection: RealtimeVoiceWsConnection; detach: () => void }>();
  const handleWsConnection = (connection: RealtimeVoiceWsConnection) => {
    let audioSequence = 0;
    let droppedFrames = 0;
    const key = `${connection.sessionId}:${connection.callId}`;
    const previous = wsConnections.get(key);
    const unsubscribe = bridge.subscribe(connection.sessionId, connection.callId, (event) => {
      if (event.type === 'audio_delta') {
        const raw = Buffer.from(event.delta, 'base64');
        const seq = audioSequence;
        audioSequence = (audioSequence + 1) & 0xffff;
        if (!connection.sendAudioBinary(raw, event.audioFormat, seq)) {
          droppedFrames++;
          connection.sendEvent({ type: 'transport_state', callId: connection.callId, mode: 'ws', reconnecting: false, droppedFrames });
        }
        return;
      }
      connection.sendEvent(event);
    }, () => connection.close(1000, 'Call closed'));
    if (!unsubscribe) { connection.close(1008, 'Unknown call'); return; }
    connection.sendEvent({ type: 'transport_state', callId: connection.callId, mode: 'ws', reconnecting: false, droppedFrames: 0 });
    const offAudio = connection.onAudioFrame(frame => {
      if (!frame.data.length) return;
      if (!bridge.appendAudio(connection.sessionId, connection.callId, frame.data.toString('base64'))) {
        connection.close(1008, 'Unknown call');
      }
    });
    const offControl = connection.onControl(rawControl => dispatchWsControl(bridge, connection, rawControl));
    const detach = () => { unsubscribe(); offAudio(); offControl(); };
    wsConnections.set(key, { connection, detach });
    // Detach any replaced connection only after the new subscriber is attached so
    // disconnectGraceMs === 0 bridges never drop the call during a handoff.
    if (previous) {
      previous.detach();
      previous.connection.close(1000, 'Replaced');
    }
    connection.onClose(() => {
      if (wsConnections.get(key)?.connection === connection) {
        wsConnections.delete(key);
        detach();
      }
    });
  };
  let ownedWsServer: RealtimeVoiceWsServer | undefined;
  const resolveWsServer = (): RealtimeVoiceWsServer => {
    if (options.wsServer) {
      registerWsServerShutdown(options.wsServer);
      return options.wsServer;
    }
    if (!ownedWsServer) {
      const created = new RealtimeVoiceWsServer({ onConnection: handleWsConnection });
      ownedWsServer = created;
      registerWsServerShutdown(created);
      bridge.onDestroy(() => {
        if (ownedWsServer === created) ownedWsServer = undefined;
        void created.destroy();
      });
    }
    return ownedWsServer;
  };
  registerBridgeShutdown(bridge);
  if (options.wsServer) registerWsServerShutdown(options.wsServer);

  const globalRoutes: RouteSpec[] = [
    {
      method: 'GET',
      pattern: '/api/realtime-voice/settings',
      handler: ({ response }) => {
        json(response, 200, settingsPayload(readRealtimeVoiceSettings(runtime.store)));
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/realtime-voice/settings',
      handler: async ({ readBody, response }) => {
        const patch = parseSettingsPatch(await readBody());
        let saved: RealtimeVoiceSettings;
        try {
          saved = writeRealtimeVoiceSettings(runtime.store, patch);
        } catch (error) {
          throw new ValidationError(errorMessage(error));
        }
        json(response, 200, settingsPayload(saved));
      }
    },
    {
      method: 'GET',
      pattern: '/api/realtime-voice/health',
      handler: async ({ response }) => {
        const settings = readRealtimeVoiceSettings(runtime.store);
        const health = await probeRealtimeVoiceHealth(settings.endpointUrl, fetchFn);
        json(response, 200, { health });
      }
    },
    {
      method: 'POST',
      pattern: '/api/realtime-voice/probe',
      handler: async ({ readBody, response }) => {
        const saved = readRealtimeVoiceSettings(runtime.store);
        const endpointUrl = parseProbeEndpoint(await readBody(), saved.endpointUrl);
        const health = await probeRealtimeVoiceHealth(endpointUrl, fetchFn);
        json(response, 200, { health });
      }
    }
  ];

  const sessionRoutes = wrapSessionIdRoutes(runtime, [
    {
      method: 'POST',
      pattern: '/api/sessions/:id/realtime-voice/:callId/ws-ticket',
      handler: async (ctx: RouteContext) => {
        const { requireParam, request, response, auth } = ctx;
        const sessionId = requireParam('id');
        const callId = requireParam('callId');
        if (!bridge.hasCall(sessionId, callId)) throw new NotFoundError('Realtime voice call', callId);
        const wsEnabled = options.enableWsServer
          ?? resolveRealtimeVoiceAgentOptions(readRealtimeVoiceSettings(runtime.store)).enableWsTransport;
        if (!wsEnabled) {
          json(response, 200, httpSseFallbackTicket(callId));
          return;
        }
        const wsServer = resolveWsServer();
        const { port } = await wsServer.ensureListening();
        const host = formatLocalWsHost(request.socket.localAddress);
        const ticket = await wsServer.issueTicket({
          sessionId,
          callId,
          userId: auth?.user?.id,
          requestHost: `${host}:${port}`,
          secure: request.headers['x-forwarded-proto'] === 'https'
        });
        json(response, 201, ticket);
      }
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/realtime-voice/start',
      handler: async ({ requireParam, readBody, response }) => {
        const info = startCallOrThrow(bridge, runtime, requireParam('id'), parseStartOptions(await readBody()));
        json(response, 201, info);
      }
    },
    {
      method: 'GET',
      pattern: '/api/sessions/:id/realtime-voice/:callId/events',
      handler: (ctx) => streamCallEvents(bridge, ctx, sseKeepaliveMs)
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/realtime-voice/:callId/audio',
      handler: async ({ requireParam, readBody, response }) => {
        const sessionId = requireParam('id');
        const callId = requireParam('callId');
        const audio = parseAudioPayload(await readBody());
        if (!bridge.appendAudio(sessionId, callId, audio)) {
          throw new NotFoundError('Realtime voice call', callId);
        }
        response.statusCode = 204;
        response.end();
      }
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/realtime-voice/:callId/control',
      handler: async ({ requireParam, readBody, response }) => {
        const sessionId = requireParam('id');
        const callId = requireParam('callId');
        const control = parseControlBody(await readBody());
        if (!bridge.control(sessionId, callId, control)) {
          throw new NotFoundError('Realtime voice call', callId);
        }
        json(response, 200, { ok: true });
      }
    },
    {
      method: 'DELETE',
      pattern: '/api/sessions/:id/realtime-voice/:callId',
      handler: ({ requireParam, response }) => {
        const closed = bridge.hangup(requireParam('id'), requireParam('callId'));
        json(response, 200, { ok: true, closed });
      }
    }
  ]);

  return [...globalRoutes, ...sessionRoutes];
}
