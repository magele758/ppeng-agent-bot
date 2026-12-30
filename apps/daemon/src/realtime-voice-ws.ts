import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { RealtimeVoiceAudioFormat, RealtimeVoiceSseEvent, RealtimeVoiceWsTicket } from '@ppeng/agent-core';
import type { DrainableResource } from './graceful-shutdown.js';

const WS_PATH = '/ws/realtime-voice';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_BACKLOG_BYTES = 256 * 1024;
const AUDIO_HEADER_BYTES = 4;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const WS_KEY = /^[A-Za-z0-9+/]{21}[AQgw]==$/;
const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

type TicketState = {
  callId: string;
  sessionId: string;
  userId?: string;
  allowedOrigin?: string;
  expiresAt: number;
};
type UpgradeQueryParams = { callId: string; ticket: string; userId?: string };
type Fragment = { opcode: number; chunks: Buffer[]; length: number };

function validFrameBits(first: number, second: number, opcode: number): boolean {
  if ((first & 0x70) !== 0 || (second & 0x80) === 0) return false;
  return opcode <= 2 || (opcode >= 8 && opcode <= 10);
}

// Negative results carry the close code for an invalid length.
function widePayloadLength(input: Buffer): number {
  const length = input.readBigInt64BE(2);
  if (length <= 0xffffn) return -1002;
  return length > BigInt(MAX_FRAME_BYTES) ? -1009 : Number(length);
}

function payloadLength(input: Buffer, marker: number): number {
  if (marker === 127) return widePayloadLength(input);
  if (marker !== 126) return marker;
  const length = input.readUInt16BE(2);
  return length < 126 ? -1002 : length;
}

function validControlBits(first: number, marker: number): boolean {
  return (first & 0x80) !== 0 && marker <= 125;
}

export type RealtimeVoiceWsServerEvent =
  | RealtimeVoiceSseEvent
  | {
      type: 'audio_meta';
      callId: string;
      responseId: string;
      itemId: string;
      format: RealtimeVoiceAudioFormat;
    }
  | { type: 'draining'; callId: string; reason: string; graceMs: number };

export interface RealtimeVoiceWsTicketParams {
  callId: string;
  sessionId: string;
  userId?: string;
  allowedOrigin?: string;
  /** Public authority, including a port if needed, for a proxy forwarding WS_PATH. */
  requestHost?: string;
  /** Advertise wss for TLS terminated by the reverse proxy. */
  secure?: boolean;
  ttlMs?: number;
}

export interface RealtimeVoiceAudioFrame {
  frameType: 1;
  flags: 0 | 1;
  seq: number;
  format: RealtimeVoiceAudioFormat;
  data: Buffer;
}

export interface RealtimeVoiceWsConnection {
  readonly callId: string;
  readonly sessionId: string;
  readonly userId?: string;
  sendEvent(event: RealtimeVoiceWsServerEvent): void;
  /** False if the frame was not queued (closed, oversized, or backed up). */
  sendAudioBinary(pcmOrUlaw: Buffer, format: RealtimeVoiceAudioFormat, seq: number): boolean;
  onAudioFrame(handler: (frame: RealtimeVoiceAudioFrame) => void): () => void;
  onControl(handler: (control: unknown) => void): () => void;
  onClose(handler: () => void): () => void;
  close(code?: number, reason?: string): void;
}

export interface RealtimeVoiceWsServerOptions {
  onConnection?: (connection: RealtimeVoiceWsConnection) => void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.length > MAX_FRAME_BYTES) throw new Error('WebSocket frame exceeds the maximum size');
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function audioFormat(flags: number): RealtimeVoiceAudioFormat | undefined {
  if (flags === 0) return 'pcm_24khz';
  if (flags === 1) return 'g711_ulaw_8khz';
  return undefined;
}

function upgradeKey(request: IncomingMessage): string | undefined {
  if (request.headers.upgrade?.toLowerCase() !== 'websocket' || request.headers['sec-websocket-version'] !== '13') return;
  const key = request.headers['sec-websocket-key'];
  if (typeof key === 'string' && WS_KEY.test(key)) return key;
}

function parseHttpOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return HTTP_PROTOCOLS.has(parsed.protocol) ? parsed.origin.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === 'null') return 'null';
  return parseHttpOrigin(trimmed);
}

function ticketAllowedOrigin(params: RealtimeVoiceWsTicketParams): string | undefined {
  if (params.allowedOrigin === undefined) return undefined;
  const normalized = normalizeOrigin(params.allowedOrigin);
  if (!normalized) throw new TypeError('Invalid WebSocket allowedOrigin');
  return normalized;
}

function originMatches(allowedOrigin: string | undefined, rawOrigin: unknown): boolean {
  if (allowedOrigin === undefined) return true;
  const reqOrigin = normalizeOrigin(rawOrigin);
  return reqOrigin !== undefined && reqOrigin === allowedOrigin;
}

function singleQueryParam(search: URLSearchParams, name: string): string | undefined {
  const values = search.getAll(name);
  return values.length === 1 && values[0] ? values[0] : undefined;
}

function optionalQueryParam(search: URLSearchParams, name: string): { ok: true; value?: string } | { ok: false } {
  const values = search.getAll(name);
  if (values.length === 0) return { ok: true };
  if (values.length > 1 || !values[0]) return { ok: false };
  return { ok: true, value: values[0] };
}

function upgradeParams(query: string | undefined): UpgradeQueryParams | undefined {
  const search = new URLSearchParams(query);
  const callId = singleQueryParam(search, 'callId');
  const ticket = singleQueryParam(search, 'ticket');
  const userId = optionalQueryParam(search, 'userId');
  if (!callId || !ticket || !userId.ok) return;
  return { callId, ticket, userId: userId.value };
}

function ticketBindingsMatch(state: TicketState, params: UpgradeQueryParams): boolean {
  if (state.callId !== params.callId) return false;
  if (params.userId !== undefined && state.userId !== params.userId) return false;
  return true;
}

function ticketUrl(params: RealtimeVoiceWsTicketParams, port: number): URL {
  const scheme = params.secure ? 'wss' : 'ws';
  const host = params.requestHost ?? `127.0.0.1:${port}`;
  if (!/^(?:\[[\da-f:.]+\]|[a-z\d._-]+)(?::\d+)?$/i.test(host)) throw new TypeError('Invalid WebSocket requestHost');
  return new URL(`${scheme}://${host}${WS_PATH}`);
}

function ticketExpiry(params: RealtimeVoiceWsTicketParams): number {
  const ttlMs = params.ttlMs ?? 30_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new RangeError('Invalid ticket TTL');
  return Date.now() + ttlMs;
}

const UPGRADE_REJECT_REASONS: Record<401 | 403 | 503, string> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  503: 'Service Unavailable'
};

function rejectUpgrade(socket: Socket, status: 401 | 403 | 503): void {
  const reason = UPGRADE_REJECT_REASONS[status];
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

function drainNotice(callId: string, info: { reason?: string; graceMs?: number }): RealtimeVoiceWsServerEvent {
  return {
    type: 'draining',
    callId,
    reason: info.reason ?? 'server_shutdown',
    graceMs: info.graceMs ?? 0
  };
}

function upgradePathAndQuery(url: string | undefined): { path: string; query?: string } {
  const [path, query] = (url ?? '').split('?', 2);
  return { path: path ?? '', query };
}

function validCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
}

function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason);
  let end = Math.min(text.length, 123);
  while (end < text.length && (text[end]! & 0xc0) === 0x80) end--;
  const payload = Buffer.allocUnsafe(2 + end);
  payload.writeUInt16BE(validCloseCode(code) ? code : 1000, 0);
  text.copy(payload, 2, 0, end);
  return payload;
}

class VoiceConnection implements RealtimeVoiceWsConnection {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private fragment?: Fragment;
  private closing = false;
  private closed = false;
  private readonly audioHandlers = new Set<(frame: RealtimeVoiceAudioFrame) => void>();
  private readonly controlHandlers = new Set<(control: unknown) => void>();
  private readonly closeHandlers = new Set<() => void>();

  constructor(private readonly socket: Socket, readonly callId: string, readonly sessionId: string, readonly userId?: string) {
    socket.on('data', chunk => this.consume(chunk));
    socket.once('close', () => this.finish());
  }

  sendEvent(event: RealtimeVoiceWsServerEvent): void {
    if (this.socket.writableLength > MAX_BACKLOG_BYTES) this.close(1008, 'Slow consumer');
    else this.write(1, Buffer.from(JSON.stringify(event)));
  }

  sendAudioBinary(data: Buffer, format: RealtimeVoiceAudioFormat, seq: number): boolean {
    if (!this.socket.writable || this.socket.writableLength > MAX_BACKLOG_BYTES || data.length + AUDIO_HEADER_BYTES > MAX_FRAME_BYTES) return false;
    const payload = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + data.length);
    payload[0] = 2;
    payload[1] = format === 'pcm_24khz' ? 0 : 1;
    payload.writeUInt16BE(seq & 0xffff, 2);
    data.copy(payload, AUDIO_HEADER_BYTES);
    return this.write(2, payload);
  }

  onAudioFrame(handler: (frame: RealtimeVoiceAudioFrame) => void): () => void {
    this.audioHandlers.add(handler);
    return () => this.audioHandlers.delete(handler);
  }

  onControl(handler: (control: unknown) => void): () => void {
    this.controlHandlers.add(handler);
    return () => this.controlHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  close(code = 1000, reason = ''): void {
    this.end(closePayload(code, reason));
  }

  private end(payload: Buffer): void {
    if (this.closing || this.closed) return;
    this.closing = true;
    // Give a responsive client the close frame, but never wait indefinitely on a slow one.
    this.socket.setTimeout(1_000, () => this.socket.destroy());
    this.socket.end(encodeFrame(8, payload), () => this.socket.destroy());
  }

  private write(opcode: number, payload: Buffer): boolean {
    if (this.closing || this.closed || !this.socket.writable || payload.length > MAX_FRAME_BYTES) return false;
    this.socket.write(encodeFrame(opcode, payload));
    return true;
  }

  consume(chunk: Buffer): void {
    if (this.closing || !chunk.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.parseOne()) { /* parse all complete frames */ }
  }

  private parseOne(): boolean {
    const input = this.buffer;
    if (input.length < 2) return false;
    const first = input[0]!;
    const second = input[1]!;
    const opcode = first & 0x0f;
    const marker = second & 0x7f;
    if (!validFrameBits(first, second, opcode)) return this.protocolError(1002);
    if (opcode >= 8 && !validControlBits(first, marker)) return this.protocolError(1002);
    return this.parsePayload(first, opcode, marker);
  }

  private parsePayload(first: number, opcode: number, marker: number): boolean {
    const offset = marker === 127 ? 10 : marker === 126 ? 4 : 2;
    if (this.buffer.length < offset) return false;
    const length = payloadLength(this.buffer, marker);
    return this.consumePayload(first, opcode, offset, length);
  }

  private consumePayload(first: number, opcode: number, offset: number, length: number): boolean {
    if (length < 0) return this.protocolError(-length);
    const status = this.fragmentStatus(opcode, length);
    if (status) return this.protocolError(status);
    if (this.buffer.length < offset + 4 + length) return false;
    const payload = this.unmask(offset, length);
    this.dispatch(opcode, Boolean(first & 0x80), payload);
    return !this.closing;
  }

  private fragmentStatus(opcode: number, length: number): number {
    if (opcode >= 8) return 0;
    const fragment = this.fragment;
    if ((opcode === 0) !== Boolean(fragment)) return 1002;
    return (fragment?.length ?? 0) + length > MAX_FRAME_BYTES ? 1009 : 0;
  }

  private unmask(offset: number, length: number): Buffer {
    const input = this.buffer;
    const body = offset + 4;
    const payload = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index++) payload[index] = input[body + index]! ^ input[offset + (index & 3)]!;
    this.buffer = input.subarray(body + length);
    return payload;
  }

  private dispatch(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode === 8) { this.receiveClose(payload); return; }
    if (opcode === 9) { this.pong(payload); return; }
    if (opcode === 10) return;
    this.acceptDataFrame(opcode, fin, payload);
  }

  private pong(payload: Buffer): void {
    if (this.socket.writableLength > MAX_BACKLOG_BYTES) this.close(1008, 'Slow consumer');
    else this.write(10, payload);
  }

  private acceptDataFrame(opcode: number, fin: boolean, payload: Buffer): void {
    const fragment = this.fragment;
    if (!fragment) {
      if (fin) this.message(opcode, payload);
      else this.fragment = { opcode, chunks: [payload], length: payload.length };
      return;
    }
    if (payload.length) fragment.chunks.push(payload);
    fragment.length += payload.length;
    if (!fin) return;
    this.fragment = undefined;
    this.message(fragment.opcode, Buffer.concat(fragment.chunks, fragment.length));
  }

  private receiveClose(payload: Buffer): void {
    if (payload.length === 1 || (payload.length >= 2 && !validCloseCode(payload.readUInt16BE()))) {
      this.protocolError(1002);
      return;
    }
    try { UTF8.decode(payload.subarray(2)); }
    catch { this.protocolError(1007); return; }
    this.end(payload);
  }

  private message(opcode: number, payload: Buffer): void {
    if (opcode === 1) {
      let control: unknown;
      try { control = JSON.parse(UTF8.decode(payload)); }
      catch { this.protocolError(1007); return; }
      this.notify(this.controlHandlers, control);
      return;
    }
    this.audioMessage(payload);
  }

  private audioMessage(payload: Buffer): void {
    const frameType = payload[0];
    const format = audioFormat(payload[1]!);
    if (payload.length < AUDIO_HEADER_BYTES || frameType !== 1 || !format) { this.protocolError(1003); return; }
    const frame: RealtimeVoiceAudioFrame = {
      frameType,
      flags: payload[1]! as 0 | 1,
      seq: payload.readUInt16BE(2),
      format,
      data: payload.subarray(AUDIO_HEADER_BYTES)
    };
    this.notify(this.audioHandlers, frame);
  }

  private notify<T>(handlers: Set<(value: T) => void>, value: T): void {
    try {
      for (const handler of handlers) handler(value);
    } catch {
      this.close(1011, 'Connection handler failed');
    }
  }

  private protocolError(code: number): false {
    this.close(code, 'Protocol error');
    return false;
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragment = undefined;
    const handlers = [...this.closeHandlers];
    this.closeHandlers.clear();
    for (const handler of handlers) {
      try { handler(); }
      catch { /* One consumer cannot suppress later close notifications. */ }
    }
    this.audioHandlers.clear();
    this.controlHandlers.clear();
  }
}

export class RealtimeVoiceWsDrainingError extends Error {
  constructor(message = 'WebSocket server is draining') {
    super(message);
    this.name = 'RealtimeVoiceWsDrainingError';
  }
}

export class RealtimeVoiceWsServer {
  private server?: Server;
  private listening?: Promise<{ port: number }>;
  private shutdown?: Promise<void>;
  private readonly tickets = new Map<string, TicketState>();
  private readonly connections = new Set<VoiceConnection>();
  private draining = false;
  private readonly countListeners = new Set<() => void>();
  private expiryTimer?: NodeJS.Timeout;

  constructor(private readonly options: RealtimeVoiceWsServerOptions = {}) {}

  async ensureListening(host = '0.0.0.0', port = 0): Promise<{ port: number }> {
    if (this.shutdown) throw new Error('WebSocket server destroyed');
    return this.listening ??= this.listen(host, port).catch(error => {
      this.listening = undefined;
      throw error;
    });
  }

  private async listen(host: string, port: number): Promise<{ port: number }> {
    const server = createServer((_request, response) => { response.writeHead(404); response.end(); });
    server.on('upgrade', (request, socket, head) => this.upgrade(request, socket as Socket, head));
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { server.off('listening', listening); reject(error); };
      const listening = () => { server.off('error', failed); resolve(); };
      server.listen(port, host, listening).once('error', failed);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing WebSocket listener address');
    this.server = server;
    this.expiryTimer = setInterval(() => this.pruneExpired(), 1000);
    this.expiryTimer.unref();
    return { port: address.port };
  }

  activeConnectionCount(): number {
    return this.connections.size;
  }

  isDraining(): boolean {
    return this.draining;
  }

  onConnectionCountChange(listener: () => void): () => void {
    this.countListeners.add(listener);
    return () => {
      this.countListeners.delete(listener);
    };
  }

  beginDrain(info: { reason?: string; graceMs?: number } = {}): void {
    this.draining = true;
    this.tickets.clear();
    this.notifyDraining(info);
  }

  asDrainableResource(onForceClose?: () => void | Promise<void>): DrainableResource {
    return {
      name: 'realtime-voice-ws',
      activeCount: () => this.activeConnectionCount(),
      beginDrain: (info) => this.beginDrain(info),
      onCountChange: (listener) => this.onConnectionCountChange(listener),
      forceClose: async () => {
        await this.destroy();
        await onForceClose?.();
      }
    };
  }

  async issueTicket(params: RealtimeVoiceWsTicketParams): Promise<RealtimeVoiceWsTicket> {
    if (!params.callId || !params.sessionId) throw new TypeError('callId and sessionId are required');
    const allowedOrigin = ticketAllowedOrigin(params);
    const { port } = await this.ensureListening();
    this.assertAcceptingTickets();
    const url = ticketUrl(params, port);
    const ticket = randomBytes(32).toString('hex');
    const expiresAt = ticketExpiry(params);
    const expiry = new Date(expiresAt).toISOString();
    url.searchParams.set('callId', params.callId);
    url.searchParams.set('ticket', ticket);
    this.tickets.set(ticket, {
      callId: params.callId,
      sessionId: params.sessionId,
      userId: params.userId,
      allowedOrigin,
      expiresAt,
    });
    return { callId: params.callId, ticket, wsUrl: url.href, expiresAt: expiry, transport: 'ws' };
  }

  destroy(): Promise<void> {
    return this.shutdown ??= this.stop();
  }

  private async stop(): Promise<void> {
    await this.listening?.catch(() => undefined);
    clearInterval(this.expiryTimer);
    this.expiryTimer = undefined;
    this.tickets.clear();
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      for (const connection of this.connections) connection.close(1001, 'Server shutting down');
      server.closeAllConnections();
    });
    this.server = undefined;
    this.listening = undefined;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [ticket, state] of this.tickets) if (state.expiresAt <= now) this.tickets.delete(ticket);
  }

  private upgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    if (this.rejectUpgradeIfClosed(request, socket)) return;
    const { query } = upgradePathAndQuery(request.url);
    this.authenticateUpgrade(request, socket, head, query);
  }

  private rejectUpgradeIfClosed(request: IncomingMessage, socket: Socket): boolean {
    if (this.draining) {
      rejectUpgrade(socket, 503);
      return true;
    }
    return this.rejectUpgradeIfInvalid(request, socket);
  }

  private rejectUpgradeIfInvalid(request: IncomingMessage, socket: Socket): boolean {
    if (!this.isInvalidUpgrade(request)) return false;
    rejectUpgrade(socket, 401);
    return true;
  }

  private isInvalidUpgrade(request: IncomingMessage): boolean {
    if (this.shutdown) return true;
    const { path } = upgradePathAndQuery(request.url);
    return path !== WS_PATH || request.method !== 'GET';
  }

  private assertAcceptingTickets(): void {
    if (this.shutdown) throw new Error('WebSocket server destroyed');
    if (this.draining) throw new RealtimeVoiceWsDrainingError();
  }

  private notifyDraining(info: { reason?: string; graceMs?: number }): void {
    for (const connection of this.connections) this.sendDrainingNotice(connection, info);
  }

  private sendDrainingNotice(connection: VoiceConnection, info: { reason?: string; graceMs?: number }): void {
    try {
      connection.sendEvent(drainNotice(connection.callId, info));
    } catch {
      /* One connection cannot block drain notices for the rest. */
    }
  }

  private addConnection(connection: VoiceConnection): void {
    this.connections.add(connection);
    this.notifyConnectionCountChange();
  }

  private removeConnection(connection: VoiceConnection): void {
    if (!this.connections.delete(connection)) return;
    this.notifyConnectionCountChange();
  }

  private notifyConnectionCountChange(): void {
    for (const listener of [...this.countListeners]) listener();
  }

  private authenticateUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, query?: string): void {
    // Node emits 'upgrade' only when the Connection header includes Upgrade.
    const key = upgradeKey(request);
    const params = upgradeParams(query);
    if (!key || !params) { rejectUpgrade(socket, 401); return; }
    const state = this.consumeTicket(params, request.headers.origin);
    if (!state) { rejectUpgrade(socket, 403); return; }
    this.acceptConnection(socket, head, key, state);
  }

  private lookupLiveTicket(ticket: string): TicketState | undefined {
    const state = this.tickets.get(ticket);
    if (!state) return;
    if (state.expiresAt <= Date.now()) {
      this.tickets.delete(ticket);
      return;
    }
    return state;
  }

  private consumeTicket(params: UpgradeQueryParams, rawOrigin: unknown): TicketState | undefined {
    const state = this.lookupLiveTicket(params.ticket);
    if (!state || !originMatches(state.allowedOrigin, rawOrigin)) return;
    this.tickets.delete(params.ticket);
    return ticketBindingsMatch(state, params) ? state : undefined;
  }

  private acceptConnection(socket: Socket, head: Buffer, key: string, state: TicketState): void {
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.setNoDelay();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection = new VoiceConnection(socket, state.callId, state.sessionId, state.userId);
    this.addConnection(connection);
    connection.onClose(() => this.removeConnection(connection));
    try {
      this.options.onConnection?.(connection);
      connection.consume(head);
    } catch {
      connection.close(1011, 'Connection handler failed');
    }
  }
}
