/**
 * Fail-open Node HTTP client for EAKB Knowledge PR APIs.
 * Uses `node:http` / `node:https`. Disabled or unconfigured runtimes make no network calls.
 */

import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import {
  describeEakbConnection,
  readEakbSettings,
  resolveEakbConfig,
  type EakbSettingsStore,
  type ResolvedEakbConfig
} from './settings.js';
import type {
  CreateProposalRequest,
  CreateProposalResponse,
  EakbCallFailure,
  EakbCallResult,
  EakbConflictDetails,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  EakbReadSpanRequest,
  EakbReadSpanResponse,
  EakbSearchHybridRequest,
  EakbSearchHybridResponse,
  ListEakbProposalsQuery,
  ListEakbProposalsResponse,
  ReviewProposalRequest,
  ReviewProposalResponse
} from './types.js';

const SAFE_ERRNO_CODE_RE = /^[A-Z0-9_]{2,32}$/;
const FORBIDDEN_ID_RE = /[/\\?#\s\u0000-\u001f\u007f]/;

export interface EakbClientOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  store?: Pick<EakbSettingsStore, 'getDaemonControl'>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

type EnvMap = NodeJS.ProcessEnv | Record<string, string | undefined>;

interface HttpSuccess {
  ok: true;
  statusCode: number;
  body: Record<string, unknown>;
}

type HttpResult = HttpSuccess | EakbCallFailure;

interface RequestRuntime {
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  activeRes?: IncomingMessage;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const EAKB_SECRET_FIELD_RE = /^(api[_-]?key|token|authorization|secret)$/i;
const EAKB_REDACT_DEPTH = 8;

function redactEakbWalk(value: unknown, apiKey: string, depth = 0): unknown {
  if (depth > EAKB_REDACT_DEPTH) return value;
  if (typeof value === 'string') return apiKey ? value.split(apiKey).join('[REDACTED]') : value;
  if (Array.isArray(value)) return value.map((item) => redactEakbWalk(item, apiKey, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (EAKB_SECRET_FIELD_RE.test(key) && typeof item === 'string') out[key] = '[REDACTED]';
    else out[key] = redactEakbWalk(item, apiKey, depth + 1);
  }
  return out;
}

function redactEakbSecrets<T>(value: T, apiKey?: string): T {
  if (!apiKey) return value;
  return redactEakbWalk(value, apiKey) as T;
}

function clientEnv(options?: EakbClientOptions): EnvMap {
  return options?.env ?? process.env;
}

function fail(reason: string, statusCode?: number, conflict?: EakbConflictDetails): EakbCallFailure {
  const result: EakbCallFailure = { ok: false, reason };
  if (statusCode !== undefined) result.statusCode = statusCode;
  if (conflict) result.conflict = conflict;
  return result;
}

function missingConfigReason(options?: EakbClientOptions): string {
  return readEakbSettings(options?.store).enabled ? 'unconfigured' : 'disabled';
}

function resolveRuntimeConfig(options?: EakbClientOptions): ResolvedEakbConfig | null {
  return resolveEakbConfig(clientEnv(options), {
    store: options?.store,
    timeoutMs: options?.timeoutMs
  });
}

function resolveProbeConfig(options?: EakbClientOptions): ResolvedEakbConfig | null {
  return resolveEakbConfig(clientEnv(options), {
    store: options?.store,
    timeoutMs: options?.timeoutMs,
    ignoreEnabled: true
  });
}

function safeNetworkReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && SAFE_ERRNO_CODE_RE.test(code)) {
    return `network_${code.toLowerCase()}`;
  }
  return 'network_error';
}

function usableProposalId(raw: string): string | null {
  const id = raw.trim();
  if (!id) return null;
  if (id === '.' || id === '..') return null;
  if (FORBIDDEN_ID_RE.test(id)) return null;
  return id;
}

function joinEakbUrl(baseUrl: string, path: string): URL {
  const normalizedBase = `${baseUrl.replace(/\/+$/, '')}/`;
  return new URL(path.replace(/^\/+/, ''), normalizedBase);
}

function targetUrlFor(config: ResolvedEakbConfig, path: string): URL | null {
  try {
    return joinEakbUrl(config.baseUrl, path);
  } catch {
    return null;
  }
}

let sharedHttpAgent: HttpAgent | undefined;
let sharedHttpsAgent: HttpsAgent | undefined;

function getKeepAliveAgent(isHttps: boolean): HttpAgent | HttpsAgent {
  if (isHttps) {
    sharedHttpsAgent ??= new HttpsAgent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 8
    });
    return sharedHttpsAgent;
  }
  sharedHttpAgent ??= new HttpAgent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 8
  });
  return sharedHttpAgent;
}

function applyApiKeyHeaders(headers: Record<string, string>, apiKey?: string): void {
  if (!apiKey) return;
  // EAKB treats Authorization as authoritative: Bearer is JWT-only and will not
  // fall back to X-API-Key. Scoped API keys must be sent as X-API-Key alone.
  headers['X-API-Key'] = apiKey;
}

function buildGetHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  applyApiKeyHeaders(headers, apiKey);
  return headers;
}

function buildPostHeaders(bodyLength: number, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bodyLength)
  };
  applyApiKeyHeaders(headers, apiKey);
  return headers;
}

function serializeJsonBody(payload: unknown): Buffer | null {
  try {
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) return null;
    return Buffer.from(serialized, 'utf8');
  } catch {
    return null;
  }
}

function parseJsonObject(chunks: Buffer[], statusCode: number): HttpResult {
  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    return fail('invalid_json', statusCode);
  }
  if (!isPlainObject(parsed)) return fail('invalid_response', statusCode);
  return { ok: true, statusCode, body: parsed };
}

function conflictDetails(body: Record<string, unknown> | undefined, apiKey?: string): EakbConflictDetails {
  const details: EakbConflictDetails = {};
  if (!body) return details;
  const redacted = redactEakbSecrets(body, apiKey);
  details.body = redacted;
  if (typeof redacted.code === 'string') details.code = redacted.code;
  if (typeof redacted.message === 'string') details.message = redacted.message;
  if (typeof redacted.request_id === 'string') details.requestId = redacted.request_id;
  return details;
}

function conflictFailure(chunks: Buffer[], statusCode: number, apiKey?: string): EakbCallFailure {
  const parsed = parseJsonObject(chunks, statusCode);
  return fail('http_409', statusCode, conflictDetails(parsed.ok ? parsed.body : undefined, apiKey));
}

function interpretHttpBody(chunks: Buffer[], statusCode: number, apiKey?: string): HttpResult {
  if (statusCode >= 200 && statusCode < 300) {
    const parsed = parseJsonObject(chunks, statusCode);
    if (!parsed.ok) return parsed;
    return { ...parsed, body: redactEakbSecrets(parsed.body, apiKey) };
  }
  if (statusCode === 409) return conflictFailure(chunks, statusCode, apiKey);
  return fail(`http_${statusCode}`, statusCode);
}

function exceedsDeclaredContentLength(res: IncomingMessage, maxBytes: number): boolean {
  const declaredLen = res.headers['content-length'];
  if (typeof declaredLen !== 'string') return false;
  const parsedLen = Number(declaredLen);
  return Number.isFinite(parsedLen) && parsedLen > maxBytes;
}

function destroyQuietly(target: { destroy: () => void } | undefined): void {
  try {
    target?.destroy();
  } catch {
    /* fail-open */
  }
}

function asProposal(value: unknown): EakbKnowledgeProposal | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.proposal_id !== 'string' || value.proposal_id.length === 0) return null;
  if (typeof value.title !== 'string') return null;
  return value as unknown as EakbKnowledgeProposal;
}

function mapCreateResponse(body: Record<string, unknown>): CreateProposalResponse | null {
  const proposal = asProposal(body.proposal);
  if (!proposal) return null;
  return { proposal, deduped: body.deduped === true };
}

function mapListResponse(body: Record<string, unknown>): ListEakbProposalsResponse | null {
  if (!Array.isArray(body.proposals)) return null;
  const proposals: EakbKnowledgeProposal[] = [];
  for (const item of body.proposals) {
    const proposal = asProposal(item);
    if (!proposal) return null;
    proposals.push(proposal);
  }
  return { proposals };
}

function mapReviewResponse(body: Record<string, unknown>): ReviewProposalResponse | null {
  const proposal = asProposal(body.proposal) ?? asProposal(body);
  return proposal ? { proposal } : null;
}

function mapPassthrough<T>(body: Record<string, unknown>): T {
  return body as T;
}

function setQueryString(params: URLSearchParams, key: string, value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed) return;
  params.set(key, trimmed);
}

function setQueryLimit(params: URLSearchParams, value: unknown): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return;
    params.set('limit', String(Math.floor(value)));
    return;
  }
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed) return;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return;
  params.set('limit', String(Math.floor(parsed)));
}

function listProposalsPath(query?: ListEakbProposalsQuery): string {
  const params = new URLSearchParams();
  setQueryString(params, 'status', query?.status);
  setQueryString(params, 'corpus_id', query?.corpus_id);
  setQueryString(params, 'source_graph_id', query?.source_graph_id);
  setQueryLimit(params, query?.limit);
  const qs = params.toString();
  return qs ? `/v1/proposals?${qs}` : '/v1/proposals';
}

function proposalItemPath(proposalId: string, suffix = ''): string {
  return `/v1/proposals/${encodeURIComponent(proposalId)}${suffix}`;
}

function finishRequest(
  runtime: RequestRuntime,
  signal: AbortSignal | undefined,
  onAbort: () => void,
  resolve: (result: HttpResult) => void,
  result: HttpResult
): void {
  if (runtime.settled) return;
  runtime.settled = true;
  if (runtime.timer) clearTimeout(runtime.timer);
  if (signal) signal.removeEventListener('abort', onAbort);
  resolve(result);
}

function collectResponseBody(
  res: IncomingMessage,
  req: ReturnType<typeof httpRequest>,
  maxBytes: number,
  statusCode: number,
  runtime: RequestRuntime,
  done: (result: HttpResult) => void,
  apiKey?: string
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  const onData = (chunk: Buffer | string): void => {
    if (runtime.settled) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      destroyQuietly(res);
      destroyQuietly(req);
      done(fail('response_too_large', statusCode));
      return;
    }
    chunks.push(buf);
  };

  res.on('data', onData);
  res.on('end', () => {
    if (!runtime.settled) done(interpretHttpBody(chunks, statusCode, apiKey));
  });
  res.on('close', () => {
    if (!runtime.settled && !res.complete) done(fail('network_aborted', statusCode));
  });
}

function onEakbResponse(
  res: IncomingMessage,
  req: ReturnType<typeof httpRequest>,
  config: ResolvedEakbConfig,
  runtime: RequestRuntime,
  done: (result: HttpResult) => void
): void {
  runtime.activeRes = res;
  const statusCode = res.statusCode ?? 0;
  res.on('error', (err) => done(fail(safeNetworkReason(err), statusCode)));
  if (exceedsDeclaredContentLength(res, config.maxResponseBytes)) {
    destroyQuietly(res);
    destroyQuietly(req);
    done(fail('response_too_large', statusCode));
    return;
  }
  collectResponseBody(res, req, config.maxResponseBytes, statusCode, runtime, done, config.apiKey);
}

function executeEakbRequest(
  config: ResolvedEakbConfig,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal?: AbortSignal
): Promise<HttpResult> {
  const targetUrl = targetUrlFor(config, path);
  if (!targetUrl) return Promise.resolve(fail('unexpected_error'));

  const isHttps = targetUrl.protocol === 'https:';
  const reqOptions: RequestOptions = {
    method,
    agent: getKeepAliveAgent(isHttps),
    headers
  };
  const transport = isHttps ? httpsRequest : httpRequest;

  return new Promise<HttpResult>((resolve) => {
    const runtime: RequestRuntime = { settled: false };
    const req = transport(targetUrl, reqOptions, (res) => {
      onEakbResponse(res, req, config, runtime, done);
    });

    const done = (result: HttpResult): void => {
      finishRequest(runtime, signal, onAbort, resolve, result);
    };

    const onAbort = (): void => {
      destroyQuietly(runtime.activeRes);
      destroyQuietly(req);
      done(fail('aborted'));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    runtime.timer = setTimeout(() => {
      destroyQuietly(runtime.activeRes);
      destroyQuietly(req);
      done(fail('timeout'));
    }, config.timeoutMs);
    req.on('error', (err) => done(fail(safeNetworkReason(err))));

    try {
      if (body) req.write(body);
      req.end();
    } catch (err) {
      destroyQuietly(req);
      done(fail(safeNetworkReason(err)));
    }
  });
}

function requestEakb(
  config: ResolvedEakbConfig,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal?: AbortSignal
): Promise<HttpResult> {
  if (signal?.aborted) return Promise.resolve(fail('aborted'));
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    return Promise.resolve(fail('timeout'));
  }
  return executeEakbRequest(config, method, path, headers, body, signal);
}

function getJson(
  config: ResolvedEakbConfig,
  path: string,
  signal?: AbortSignal
): Promise<HttpResult> {
  return requestEakb(config, 'GET', path, buildGetHeaders(config.apiKey), undefined, signal);
}

function postJson(
  config: ResolvedEakbConfig,
  path: string,
  payload: unknown,
  signal?: AbortSignal
): Promise<HttpResult> {
  const encoded = serializeJsonBody(payload);
  if (!encoded) return Promise.resolve(fail('serialize_error'));
  return requestEakb(
    config,
    'POST',
    path,
    buildPostHeaders(encoded.length, config.apiKey),
    encoded,
    signal
  );
}

async function withRuntimeConfig<T>(
  options: EakbClientOptions | undefined,
  run: (config: ResolvedEakbConfig) => Promise<EakbCallResult<T>>
): Promise<EakbCallResult<T>> {
  try {
    const config = resolveRuntimeConfig(options);
    if (!config) return fail(missingConfigReason(options));
    return await run(config);
  } catch {
    return fail('unexpected_error');
  }
}

async function callMapped<T>(
  httpPromise: Promise<HttpResult>,
  map: (body: Record<string, unknown>) => T | null
): Promise<EakbCallResult<T>> {
  const http = await httpPromise;
  if (!http.ok) return http;
  const mapped = map(http.body);
  if (mapped === null) return fail('invalid_response', http.statusCode);
  return { ok: true, statusCode: http.statusCode, data: mapped };
}

function emptyHealth(options?: EakbClientOptions): EakbHealthStatus {
  const settings = readEakbSettings(options?.store);
  const connection = describeEakbConnection(clientEnv(options), options?.store);
  return {
    configured: connection.configured,
    enabled: settings.enabled,
    reachable: false,
    endpointHost: connection.endpointHost,
    status: null,
    latencyMs: null
  };
}

function healthStatusLabel(body: Record<string, unknown>): string | null {
  return typeof body.status === 'string' ? body.status : null;
}

async function probeEakbHealthInner(
  health: EakbHealthStatus,
  options?: EakbClientOptions
): Promise<EakbHealthStatus> {
  const config = resolveProbeConfig(options);
  if (!config) return { ...health, error: 'unconfigured' };
  const startedAt = Date.now();
  const response = await getJson(config, '/healthz', options?.signal);
  const latencyMs = Math.max(0, Date.now() - startedAt);
  if (!response.ok) return { ...health, latencyMs, error: response.reason };
  const status = healthStatusLabel(response.body);
  return {
    ...health,
    reachable: true,
    latencyMs,
    status: status ? redactEakbSecrets(status, config.apiKey) : null
  };
}

export async function probeEakbHealth(options?: EakbClientOptions): Promise<EakbHealthStatus> {
  const health = emptyHealth(options);
  try {
    return await probeEakbHealthInner(health, options);
  } catch {
    return { ...health, error: 'unexpected_error' };
  }
}

export async function searchEakbHybrid(
  request: EakbSearchHybridRequest,
  options?: EakbClientOptions
): Promise<EakbCallResult<EakbSearchHybridResponse>> {
  return withRuntimeConfig(options, (config) =>
    callMapped(postJson(config, '/v1/search/hybrid', request, options?.signal), (body) =>
      mapPassthrough<EakbSearchHybridResponse>(body)
    )
  );
}

export async function readEakbSpan(
  request: EakbReadSpanRequest,
  options?: EakbClientOptions
): Promise<EakbCallResult<EakbReadSpanResponse>> {
  return withRuntimeConfig(options, (config) =>
    callMapped(postJson(config, '/v1/docs/read-span', request, options?.signal), (body) =>
      mapPassthrough<EakbReadSpanResponse>(body)
    )
  );
}

export async function createEakbProposal(
  request: CreateProposalRequest,
  options?: EakbClientOptions
): Promise<EakbCallResult<CreateProposalResponse>> {
  return withRuntimeConfig(options, (config) =>
    callMapped(postJson(config, '/v1/proposals', request, options?.signal), mapCreateResponse)
  );
}

export async function listEakbProposals(
  query?: ListEakbProposalsQuery,
  options?: EakbClientOptions
): Promise<EakbCallResult<ListEakbProposalsResponse>> {
  return withRuntimeConfig(options, (config) =>
    callMapped(getJson(config, listProposalsPath(query), options?.signal), mapListResponse)
  );
}

export async function getEakbProposal(
  proposalId: string,
  options?: EakbClientOptions
): Promise<EakbCallResult<EakbKnowledgeProposal>> {
  const id = usableProposalId(proposalId);
  if (!id) return fail('invalid_proposal_id');
  return withRuntimeConfig(options, (config) =>
    callMapped(getJson(config, proposalItemPath(id), options?.signal), asProposal)
  );
}

export async function reviewEakbProposal(
  proposalId: string,
  request: ReviewProposalRequest,
  options?: EakbClientOptions
): Promise<EakbCallResult<ReviewProposalResponse>> {
  const id = usableProposalId(proposalId);
  if (!id) return fail('invalid_proposal_id');
  return withRuntimeConfig(options, (config) =>
    callMapped(
      postJson(config, proposalItemPath(id, '/review'), request, options?.signal),
      mapReviewResponse
    )
  );
}
