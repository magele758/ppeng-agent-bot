/**
 * Opt-in, fail-open HTTP client for Context Graph artifact compaction, Bot graph sync,
 * focused recall, and read-only previews.
 *
 * Uses Node's built-in HTTP transports and adds no model tool schema.
 */

import { createHash } from 'node:crypto';
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { gzipSync } from 'node:zlib';
import { currentSecretOverrides, getBoundSecretVault } from '../secrets/secret-vault.js';
import type { MessagePart, SessionMessage, ToolCallPart, ToolResultPart } from '../types.js';

export const CONTEXT_GRAPH_ARTIFACT_HEADING = '## Active Artifact State (Context Graph)';
export const DEFAULT_CONTEXT_GRAPH_TIMEOUT_MS = 3_000;
export const MIN_CONTEXT_GRAPH_TIMEOUT_MS = 200;
export const MAX_CONTEXT_GRAPH_TIMEOUT_MS = 15_000;
export const MAX_CONTEXT_GRAPH_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_TOOL_EVENTS_PER_BATCH = 2_000;
export const GZIP_REQUEST_MIN_BYTES = 2_048;
export const DEFAULT_CG_MAX_OUTPUT_CHARS = 720;
export const MIN_CG_BODY_ROOM_CHARS = 320;
export const MIN_CG_PROSE_RESERVE_CHARS = 120;

/** Rejects CR, LF, NUL, and non-tab ASCII control characters. */
const FORBIDDEN_CTRL_RE = /[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/;
/** Printable ASCII non-whitespace token bytes (`0x21..0x7e`). */
const PRINTABLE_ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;
const SAFE_ERRNO_CODE_RE = /^[A-Z0-9_]{2,32}$/;
const BOT_SECTION_BULLET_RE = /^- (?:Goal|Constraints|Progress|Decisions|Files|Next steps)(?:\s*:|\s*$)/;
const HISTORY_SOURCE_PREFIX = 'History source:';
const ARCHIVE_FOOTER_PREFIX = 'Compacted original transcript:';

export interface ResolvedContextGraphConfig {
  baseUrl: string;
  token?: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface ContextGraphBodyBudget {
  bodyRoom: number;
  maxOutputChars: number | undefined;
}

export interface ContextGraphToolEvent {
  callId: string;
  tool: string;
  args?: Record<string, unknown>;
  ok: boolean;
  output: string;
  seq?: number;
}

export interface ContextGraphPrunedEvent {
  callId: string;
  tool?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  output?: string;
  seq?: number;
}

export interface ContextGraphCompactionApplied {
  applied: true;
  graphId: string;
  artifactBlock: string;
  prunedEvents: ContextGraphPrunedEvent[];
  prunedCount: number;
  charsSaved: number;
  durationMs: number;
  fallbackReason?: undefined;
}

export interface ContextGraphCompactionFallback {
  applied: false;
  fallbackReason: string;
  durationMs: number;
  graphId?: undefined;
  artifactBlock?: undefined;
  prunedEvents?: undefined;
  prunedCount?: undefined;
  charsSaved?: undefined;
}

export type ContextGraphCompactionOutcome =
  | ContextGraphCompactionApplied
  | ContextGraphCompactionFallback;

export interface IngestAndCompileSessionArtifactsInput {
  sessionId: string;
  messages: readonly SessionMessage[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  maxOutputChars?: number;
  timeoutMs?: number;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
}

export const CONTEXT_GRAPH_NODE_KINDS = [
  'system',
  'goal',
  'constraint',
  'decision',
  'task_frame',
  'artifact',
  'fact',
  'observation',
  'summary'
] as const;

export type ContextGraphNodeKind = (typeof CONTEXT_GRAPH_NODE_KINDS)[number];

export const CONTEXT_GRAPH_TIERS = [
  'pinned_prefix',
  'stable_frame',
  'working_subgraph',
  'ephemeral_leaf'
] as const;

export type ContextGraphTier = (typeof CONTEXT_GRAPH_TIERS)[number];

export const CONTEXT_GRAPH_NODE_STATUSES = [
  'active',
  'superseded',
  'retracted'
] as const;

export type ContextGraphNodeStatus = (typeof CONTEXT_GRAPH_NODE_STATUSES)[number];

export const CONTEXT_GRAPH_NODE_AUTHORITIES = [
  'human_pinned',
  'kb_verified',
  'agent_proposal'
] as const;

export type ContextGraphNodeAuthority = (typeof CONTEXT_GRAPH_NODE_AUTHORITIES)[number];

export const CONTEXT_GRAPH_EVIDENCE_REF_KINDS = [
  'eakb_span',
  'im_event',
  'file',
  'url'
] as const;

export type ContextGraphEvidenceRefKind = (typeof CONTEXT_GRAPH_EVIDENCE_REF_KINDS)[number];

export const CONTEXT_GRAPH_EDGE_KINDS = [
  'depends_on',
  'supersedes',
  'summarizes',
  'elaborates',
  'scoped_to',
  'conflicts_with'
] as const;

export type ContextGraphEdgeKind = (typeof CONTEXT_GRAPH_EDGE_KINDS)[number];

export type ContextGraphCasConflictPolicy = 'fork_conflict' | 'reject';
export type ContextGraphMessageRole = 'system' | 'user' | 'assistant' | 'tool';
export type ContextGraphCompileFormat = 'both' | 'messages' | 'prompt' | 'xml' | 'compact_markdown';

export interface ContextGraphEvidenceRef {
  kind: ContextGraphEvidenceRefKind;
  ref: string;
  digest?: string;
  label?: string;
}

export interface ContextGraphNode {
  id: string;
  graphId: string;
  seq: number;
  turn: number;
  kind: ContextGraphNodeKind;
  role: ContextGraphMessageRole;
  scope: string;
  tier: ContextGraphTier;
  content: string;
  summary: string;
  stub: string;
  tokens?: number;
  summaryTokens?: number;
  stubTokens?: number;
  salience: number;
  status: ContextGraphNodeStatus;
  resourceKey: string | null;
  version: number;
  supersededBy: string | null;
  metadata: Record<string, unknown>;
  authorId: string | null;
  authority: ContextGraphNodeAuthority;
  aclScopes: string[];
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  invalidatedAt: string | null;
  evidenceRefs: ContextGraphEvidenceRef[];
  createdAt: string;
  updatedAt: string;
}

export interface ContextGraphExpandedNode {
  nodeId: string;
  content: string;
  version: number;
  status: ContextGraphNodeStatus;
  resourceKey: string | null;
}

export interface ContextGraphEdge {
  id: string;
  graphId: string;
  sourceId: string;
  targetId: string;
  kind: ContextGraphEdgeKind;
  weight: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ContextGraphCasConflictDetail {
  code: 'CAS_CONFLICT';
  message?: string;
  resourceKey: string;
  actualHeadNodeId: string;
  expectedParentNodeId?: string;
}

export interface ContextGraphConflictWarning {
  edgeId: string;
  sourceNodeId: string;
  targetNodeId: string;
  sourceExcerpt: string;
  targetExcerpt: string;
  includedInContext: boolean;
}

export interface ContextGraphCompileDiagnostics {
  totalGraphNodes?: number;
  activeCandidates?: number;
  supersededOccluded?: number;
  retractedPruned?: number;
  closureAdditions?: number;
  compressionRatioVsFullLinear?: number;
  aclFilteredCount?: number;
  temporalFilteredCount?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function plainObjectOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function clampTimeoutMs(value: number): number {
  return Math.min(
    MAX_CONTEXT_GRAPH_TIMEOUT_MS,
    Math.max(MIN_CONTEXT_GRAPH_TIMEOUT_MS, Math.floor(value))
  );
}

function resolveTimeoutMs(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  explicitTimeoutMs?: number
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs)) {
    return clampTimeoutMs(explicitTimeoutMs);
  }
  for (const candidate of [env.RAW_AGENT_CONTEXT_GRAPH_TIMEOUT_MS, env.CONTEXT_GRAPH_TIMEOUT_MS]) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0
      ? clampTimeoutMs(parsed)
      : DEFAULT_CONTEXT_GRAPH_TIMEOUT_MS;
  }
  return DEFAULT_CONTEXT_GRAPH_TIMEOUT_MS;
}

function validateTokenCandidate(
  candidate: string
): { status: 'empty' } | { status: 'invalid' } | { status: 'ok'; token: string } {
  if (FORBIDDEN_CTRL_RE.test(candidate)) {
    return { status: 'invalid' };
  }
  const trimmed = candidate.trim();
  if (!trimmed) {
    return { status: 'empty' };
  }
  if (!PRINTABLE_ASCII_TOKEN_RE.test(trimmed)) {
    return { status: 'invalid' };
  }
  return { status: 'ok', token: trimmed };
}

function resolveAuthToken(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
): { valid: true; token?: string } | { valid: false } {
  const als = currentSecretOverrides();
  const vault = getBoundSecretVault();
  const keys = [
    'RAW_AGENT_CONTEXT_GRAPH_TOKEN',
    'CONTEXT_GRAPH_TOKEN',
    'CG_AUTH_TOKEN'
  ] as const;

  for (const key of keys) {
    for (const candidate of [als[key], vault?.get(key), env[key]]) {
      if (candidate === undefined) continue;
      const checked = validateTokenCandidate(candidate);
      if (checked.status === 'invalid') return { valid: false };
      if (checked.status === 'ok') return { valid: true, token: checked.token };
    }
  }
  return { valid: true, token: undefined };
}

function extractRawBaseUrl(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
): string | null {
  for (const candidate of [env.RAW_AGENT_CONTEXT_GRAPH_URL, env.CONTEXT_GRAPH_URL]) {
    if (candidate === undefined) continue;
    if (FORBIDDEN_CTRL_RE.test(candidate)) return null;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function parseValidatedBaseUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Resolves opt-in Context Graph configuration from env, ALS overrides, and bound SecretVault.
 * Returns `null` immediately when unset or invalid (`http:`/`https:` only, no control chars,
 * no embedded credentials, no query/hash, printable ASCII tokens only).
 */
export function resolveContextGraphConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  explicitTimeoutMs?: number
): ResolvedContextGraphConfig | null {
  const rawUrl = extractRawBaseUrl(env);
  if (!rawUrl) return null;

  const baseUrl = parseValidatedBaseUrl(rawUrl);
  if (!baseUrl) return null;

  const auth = resolveAuthToken(env);
  if (!auth.valid) return null;

  return {
    baseUrl,
    token: auth.token,
    timeoutMs: resolveTimeoutMs(env, explicitTimeoutMs),
    maxResponseBytes: MAX_CONTEXT_GRAPH_RESPONSE_BYTES
  };
}

/**
 * Deterministic URL-safe graph ID for a session (`sess_<24 hex chars>`).
 */
export function sessionContextGraphId(sessionId: string): string {
  return `sess_${createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`;
}

/**
 * Computes the exact post-suffix body room matching `boundedSourceSummary`, plus a bounded
 * `maxOutputChars` (`<= 720`, scaling down under tight caps; `undefined` when `< 320c`).
 */
export function computeContextGraphBodyBudget(
  maxChars: number,
  sourceNavigation: string
): ContextGraphBodyBudget {
  const limit = Math.max(0, Math.floor(maxChars));
  const suffixLen =
    sourceNavigation && limit >= sourceNavigation.length + 66 ? sourceNavigation.length + 2 : 0;
  const bodyRoom = Math.max(0, limit - suffixLen);
  if (bodyRoom < MIN_CG_BODY_ROOM_CHARS) {
    return { bodyRoom, maxOutputChars: undefined };
  }
  return {
    bodyRoom,
    maxOutputChars: Math.min(DEFAULT_CG_MAX_OUTPUT_CHARS, Math.floor(bodyRoom * 0.4))
  };
}

function isStripStopLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('## ') ||
    trimmed.startsWith(HISTORY_SOURCE_PREFIX) ||
    trimmed.startsWith(ARCHIVE_FOOTER_PREFIX) ||
    BOT_SECTION_BULLET_RE.test(trimmed)
  );
}

function normalizeKeptBeforeResume(kept: string[], hasNonBlank: boolean): void {
  if (!hasNonBlank) {
    kept.length = 0;
    return;
  }
  while (
    kept.length >= 2 &&
    kept[kept.length - 1]!.trim() === '' &&
    kept[kept.length - 2]!.trim() === ''
  ) {
    kept.pop();
  }
}

/**
 * Strictly linear O(N) line-scan that removes any `## Active Artifact State (Context Graph)`
 * section up to the next non-CG `## ` heading, trailing summary footer (`History source:` /
 * `Compacted original transcript:`), canonical bot section bullet, or end-of-string.
 */
export function stripContextGraphArtifactBlock(text: string): string {
  if (!text || !text.includes(CONTEXT_GRAPH_ARTIFACT_HEADING)) {
    return text;
  }
  const lines = text.split('\n');
  const kept: string[] = [];
  let skipping = false;
  let strippedAny = false;
  let hasNonBlank = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === CONTEXT_GRAPH_ARTIFACT_HEADING) {
      skipping = true;
      strippedAny = true;
      continue;
    }
    if (skipping) {
      if (!isStripStopLine(trimmed)) continue;
      skipping = false;
      normalizeKeptBeforeResume(kept, hasNonBlank);
    }
    kept.push(line);
    if (trimmed.length > 0) hasNonBlank = true;
  }

  if (!strippedAny) return text;
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') {
    kept.pop();
  }
  return kept.join('\n');
}

function demoteArtifactLevel2Headings(block: string): string {
  if (!block.includes('## ')) return block;
  return block
    .split('\n')
    .map((line) => {
      const trimmedStart = line.trimStart();
      if (!trimmedStart.startsWith('## ')) return line;
      const indent = line.slice(0, line.length - trimmedStart.length);
      return `${indent}### ${trimmedStart.slice(3)}`;
    })
    .join('\n');
}

function sanitizeArtifactBlock(artifactBlock: string): string {
  let trimmed = artifactBlock.trim();
  if (trimmed === CONTEXT_GRAPH_ARTIFACT_HEADING) return '';
  if (
    trimmed.startsWith(`${CONTEXT_GRAPH_ARTIFACT_HEADING}\n`) ||
    trimmed.startsWith(`${CONTEXT_GRAPH_ARTIFACT_HEADING}\r\n`)
  ) {
    trimmed = trimmed.slice(CONTEXT_GRAPH_ARTIFACT_HEADING.length).trim();
  }
  if (!trimmed) return '';
  return demoteArtifactLevel2Headings(trimmed);
}

function trimProseHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  const budget = maxChars - 1;
  const slice = text.slice(0, budget);
  const minBoundary = Math.floor(budget * 0.5);
  const lastNewline = slice.lastIndexOf('\n');
  if (lastNewline >= minBoundary) {
    return `${slice.slice(0, lastNewline).trimEnd()}…`;
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= minBoundary) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

/**
 * Strips any echoed Context Graph artifact heading from `summary`, demotes internal `## `
 * headings inside `artifactBlock` to `### `, and appends the artifact section cleanly.
 * When `maxBodyRoom` is finite, omits attachment if `< section.length + 120`, otherwise trims
 * the prose head at a line/word boundary so `trimmedBase + "\n\n" + section <= maxBodyRoom`
 * always holds (preventing `boundedSourceSummary` from slicing prose or the CG heading).
 */
export function attachContextGraphArtifactBlock(
  summary: string,
  artifactBlock: string,
  maxBodyRoom?: number
): string {
  const cleanedSummary = stripContextGraphArtifactBlock(summary);
  const sanitized = sanitizeArtifactBlock(artifactBlock);
  if (!sanitized) return cleanedSummary;

  const section = `${CONTEXT_GRAPH_ARTIFACT_HEADING}\n${sanitized}`;
  const hasCap = typeof maxBodyRoom === 'number' && Number.isFinite(maxBodyRoom);
  if (hasCap && maxBodyRoom < section.length + MIN_CG_PROSE_RESERVE_CHARS) {
    return cleanedSummary;
  }

  const base = cleanedSummary.trimEnd();
  if (!base) return section;

  const fittedBase = hasCap ? trimProseHead(base, maxBodyRoom - section.length - 2) : base;
  return `${fittedBase}\n\n${section}`;
}

function isCarriedSummaryMessage(message: SessionMessage): boolean {
  return message.key === 'compact-summary' || message.id === 'compact-prior-summary';
}

function indexToolCalls(
  messages: readonly SessionMessage[]
): Map<string, { name: string; input?: Record<string, unknown> }> {
  const callsById = new Map<string, { name: string; input?: Record<string, unknown> }>();
  for (const message of messages) {
    if (isCarriedSummaryMessage(message)) continue;
    for (const part of message.parts) {
      if (part.type === 'tool_call' && part.toolCallId) {
        callsById.set(part.toolCallId, {
          name: part.name,
          input: plainObjectOrUndefined(part.input)
        });
      }
    }
  }
  return callsById;
}

function buildToolTrajectoryEvent(
  part: ToolResultPart,
  call: { name: string; input?: Record<string, unknown> } | undefined,
  seq: number | undefined
): ContextGraphToolEvent {
  const event: ContextGraphToolEvent = {
    callId: part.toolCallId,
    tool: part.name || call?.name || 'unknown',
    ok: part.ok !== false,
    output: part.content ?? ''
  };
  if (call?.input !== undefined) event.args = call.input;
  if (seq !== undefined) event.seq = seq;
  return event;
}

/**
 * Pure extraction of tool call/result events from session messages.
 * Skips replacement/summary messages and returns `[]` for pure chat histories.
 */
export function extractToolTrajectoryEvents(
  messages: readonly SessionMessage[]
): ContextGraphToolEvent[] {
  const callsById = indexToolCalls(messages);
  const events: ContextGraphToolEvent[] = [];

  for (const message of messages) {
    if (isCarriedSummaryMessage(message)) continue;
    const seq = typeof message.seq === 'number' && Number.isFinite(message.seq) ? message.seq : undefined;
    for (const part of message.parts) {
      if (part.type !== 'tool_result' || !part.toolCallId) continue;
      events.push(buildToolTrajectoryEvent(part, callsById.get(part.toolCallId), seq));
    }
  }
  return events;
}

function indexPrunedEvents(
  prunedEvents: readonly ContextGraphPrunedEvent[]
): Map<string, ContextGraphPrunedEvent> {
  const byId = new Map<string, ContextGraphPrunedEvent>();
  for (const ev of prunedEvents) {
    if (ev && typeof ev.callId === 'string' && ev.callId.length > 0) {
      byId.set(ev.callId, ev);
    }
  }
  return byId;
}

function applyPrunedToolCallPart(
  part: ToolCallPart,
  prunedByCallId: Map<string, ContextGraphPrunedEvent>
): ToolCallPart {
  const prunedEv = prunedByCallId.get(part.toolCallId);
  const nextInput = prunedEv?.args !== undefined ? plainObjectOrUndefined(prunedEv.args) : undefined;
  if (nextInput === undefined) return part;
  const prevJson = safeJsonStringify(part.input);
  const nextJson = safeJsonStringify(nextInput);
  if (prevJson !== undefined && nextJson !== undefined && prevJson === nextJson) {
    return part;
  }
  return { ...part, input: { ...nextInput } };
}

function applyPrunedToolResultPart(
  part: ToolResultPart,
  prunedByCallId: Map<string, ContextGraphPrunedEvent>
): ToolResultPart {
  const prunedEv = prunedByCallId.get(part.toolCallId);
  if (!prunedEv || typeof prunedEv.output !== 'string' || prunedEv.output === part.content) {
    return part;
  }
  return { ...part, content: prunedEv.output };
}

function applyPrunedPart(
  part: MessagePart,
  carriedSummary: boolean,
  prunedByCallId: Map<string, ContextGraphPrunedEvent>
): MessagePart {
  if (carriedSummary && part.type === 'text') {
    const stripped = stripContextGraphArtifactBlock(part.text);
    return stripped === part.text ? part : { ...part, text: stripped };
  }
  if (part.type === 'tool_call') {
    return applyPrunedToolCallPart(part, prunedByCallId);
  }
  if (part.type === 'tool_result') {
    return applyPrunedToolResultPart(part, prunedByCallId);
  }
  return part;
}

/**
 * Pure, non-mutating application of server-pruned tool events onto `SessionMessage[]`.
 * Updates matching `tool_call.input` and `tool_result.content`, and strips any carried-over
 * `## Active Artifact State (Context Graph)` section from `compact-summary` messages.
 */
export function applyPrunedEventsToMessages(
  messages: readonly SessionMessage[],
  prunedEvents: readonly ContextGraphPrunedEvent[]
): SessionMessage[] {
  const prunedByCallId = indexPrunedEvents(prunedEvents);
  return messages.map((message) => {
    const carriedSummary = isCarriedSummaryMessage(message);
    let changed = false;
    const nextParts = message.parts.map((part) => {
      const next = applyPrunedPart(part, carriedSummary, prunedByCallId);
      if (next !== part) changed = true;
      return next;
    });
    return changed ? { ...message, parts: nextParts } : message;
  });
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

type HttpResult<T> =
  | { ok: true; statusCode: number; body: T }
  | { ok: false; statusCode?: number; reason: string; errorBody?: Record<string, unknown> };

type HttpJsonResult = HttpResult<Record<string, unknown>>;

function safeNetworkReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && SAFE_ERRNO_CODE_RE.test(code)) {
    return `network_${code.toLowerCase()}`;
  }
  return 'network_error';
}

function parseJsonObjectResponse(chunks: Buffer[], statusCode: number): HttpJsonResult {
  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    return { ok: false, statusCode, reason: 'invalid_json' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, statusCode, reason: 'invalid_response' };
  }
  return { ok: true, statusCode, body: parsed };
}

function exceedsDeclaredContentLength(
  res: IncomingMessage,
  maxBytes: number
): boolean {
  const declaredLen = res.headers['content-length'];
  if (typeof declaredLen !== 'string') return false;
  const parsedLen = Number(declaredLen);
  return Number.isFinite(parsedLen) && parsedLen > maxBytes;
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

function encodeRequestPayload(
  payload: unknown
): { body: Buffer; contentEncoding?: 'gzip' } | null {
  const serialized = safeJsonStringify(payload);
  if (serialized === undefined) return null;
  const raw = Buffer.from(serialized, 'utf8');
  if (raw.length < GZIP_REQUEST_MIN_BYTES) {
    return { body: raw };
  }
  const compressed = gzipSync(raw, { level: 1 });
  return compressed.length < raw.length
    ? { body: compressed, contentEncoding: 'gzip' }
    : { body: raw };
}

function buildPostHeaders(
  bodyLength: number,
  token?: string,
  contentEncoding?: 'gzip'
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bodyLength)
  };
  if (contentEncoding) headers['content-encoding'] = contentEncoding;
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function sendJsonRequest(
  config: ResolvedContextGraphConfig,
  method: 'POST' | 'PATCH',
  path: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  readErrorBody = false
): Promise<HttpJsonResult> {
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve({ ok: false, reason: 'timeout' });
  }
  const encoded = encodeRequestPayload(payload);
  if (!encoded) {
    return Promise.resolve({ ok: false, reason: 'serialize_error' });
  }

  return requestContextGraph(config, path, {
    method,
    headers: buildPostHeaders(encoded.body.length, config.token, encoded.contentEncoding),
    body: encoded.body,
    timeoutMs,
    signal,
    readErrorBody
  }, parseJsonObjectResponse);
}

function postJson(
  config: ResolvedContextGraphConfig,
  path: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  readErrorBody = false
): Promise<HttpJsonResult> {
  return sendJsonRequest(config, 'POST', path, payload, timeoutMs, signal, readErrorBody);
}

function patchJson(
  config: ResolvedContextGraphConfig,
  path: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  readErrorBody = false
): Promise<HttpJsonResult> {
  return sendJsonRequest(config, 'PATCH', path, payload, timeoutMs, signal, readErrorBody);
}

function buildGetHeaders(accept: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = { accept };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function getJson(
  config: ResolvedContextGraphConfig,
  path: string,
  signal?: AbortSignal
): Promise<HttpJsonResult> {
  return requestContextGraph(config, path, {
    method: 'GET',
    headers: buildGetHeaders('application/json', config.token),
    timeoutMs: config.timeoutMs,
    signal
  }, parseJsonObjectResponse);
}

function getText(
  config: ResolvedContextGraphConfig,
  path: string,
  signal?: AbortSignal
): Promise<HttpResult<string>> {
  return requestContextGraph(config, path, {
    method: 'GET',
    headers: buildGetHeaders('text/plain', config.token),
    timeoutMs: config.timeoutMs,
    signal
  }, (chunks, statusCode) => ({ ok: true, statusCode, body: Buffer.concat(chunks).toString('utf8') }));
}

function parseErrorJsonChunks(chunks: Buffer[]): Record<string, unknown> | undefined {
  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawText);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readBoundedErrorResponse(
  req: { destroy(): void },
  res: IncomingMessage,
  statusCode: number,
  maxBytes: number,
  finish: (result: HttpResult<never>) => void
): void {
  const limit = Math.min(maxBytes, MAX_ERROR_BODY_BYTES);
  if (exceedsDeclaredContentLength(res, limit)) {
    res.destroy();
    req.destroy();
    finish({ ok: false, statusCode, reason: `http_${statusCode}` });
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  res.on('data', (chunk: Buffer | string) => {
    if (overflow) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.length;
    if (total > limit) {
      overflow = true;
      chunks.length = 0;
      res.destroy();
      req.destroy();
      finish({ ok: false, statusCode, reason: `http_${statusCode}` });
      return;
    }
    chunks.push(buf);
  });
  res.on('end', () => {
    if (overflow) return;
    const errorBody = parseErrorJsonChunks(chunks);
    finish({ ok: false, statusCode, reason: `http_${statusCode}`, ...(errorBody ? { errorBody } : {}) });
  });
  res.on('close', () => {
    finish({ ok: false, statusCode, reason: `http_${statusCode}` });
  });
}

function requestContextGraph<T>(
  config: ResolvedContextGraphConfig,
  path: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH';
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs: number;
    signal?: AbortSignal;
    readErrorBody?: boolean;
  },
  parseResponse: (chunks: Buffer[], statusCode: number) => HttpResult<T>
): Promise<HttpResult<T>> {
  const { method, headers, body, timeoutMs, signal, readErrorBody } = options;
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });

  const targetUrl = new URL(path.replace(/^\/+/, ''), `${config.baseUrl.replace(/\/+$/, '')}/`);
  const isHttps = targetUrl.protocol === 'https:';
  const reqOptions: RequestOptions = {
    method,
    agent: getKeepAliveAgent(isHttps),
    headers
  };
  const transport = isHttps ? httpsRequest : httpRequest;

  return new Promise<HttpResult<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeRes: IncomingMessage | undefined;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (result: HttpResult<T>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const req = transport(targetUrl, reqOptions, (res) => {
      activeRes = res;
      const statusCode = res.statusCode ?? 0;
      res.on('error', (err) => finish({ ok: false, statusCode, reason: safeNetworkReason(err) }));
      if (statusCode < 200 || statusCode >= 300) {
        if (readErrorBody) {
          readBoundedErrorResponse(req, res, statusCode, config.maxResponseBytes, finish);
        } else {
          res.resume();
          finish({ ok: false, statusCode, reason: `http_${statusCode}` });
        }
        return;
      }
      if (exceedsDeclaredContentLength(res, config.maxResponseBytes)) {
        res.destroy();
        req.destroy();
        finish({ ok: false, statusCode, reason: 'response_too_large' });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        totalBytes += buf.length;
        if (totalBytes > config.maxResponseBytes) {
          res.destroy();
          req.destroy();
          finish({ ok: false, statusCode, reason: 'response_too_large' });
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (!settled) finish(parseResponse(chunks, statusCode));
      });
      res.on('close', () => {
        if (!settled && !res.complete) finish({ ok: false, statusCode, reason: 'network_aborted' });
      });
    });

    const onAbort = (): void => {
      activeRes?.destroy();
      req.destroy();
      finish({ ok: false, reason: 'aborted' });
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      activeRes?.destroy();
      req.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, timeoutMs);
    req.on('error', (err) => finish({ ok: false, reason: safeNetworkReason(err) }));

    try {
      if (body) req.write(body);
      req.end();
    } catch (err) {
      req.destroy();
      finish({ ok: false, reason: safeNetworkReason(err) });
    }
  });
}

function readFiniteNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractServerPruneStats(
  prunedObj: Record<string, unknown>
): { prunedCount?: number; charsSaved?: number } {
  const statsObj = isPlainObject(prunedObj.stats) ? prunedObj.stats : undefined;
  return {
    prunedCount: readFiniteNumber(prunedObj, 'prunedCount') ?? readFiniteNumber(statsObj, 'prunedCount'),
    charsSaved: readFiniteNumber(prunedObj, 'charsSaved') ?? readFiniteNumber(statsObj, 'charsSaved')
  };
}

function diffEventPruning(
  orig: ContextGraphToolEvent,
  next: ContextGraphPrunedEvent
): { changed: boolean; savedChars: number } {
  let changed = false;
  let savedChars = 0;

  if (typeof next.output === 'string' && next.output !== orig.output) {
    changed = true;
    savedChars += Math.max(0, orig.output.length - next.output.length);
  }
  if (next.args !== undefined && orig.args !== undefined) {
    const origJson = safeJsonStringify(orig.args);
    const nextJson = safeJsonStringify(next.args);
    if (origJson !== undefined && nextJson !== undefined && origJson !== nextJson) {
      changed = true;
      savedChars += Math.max(0, origJson.length - nextJson.length);
    }
  }
  return { changed, savedChars };
}

function estimateClientPruneStats(
  originalEvents: readonly ContextGraphToolEvent[],
  prunedEvents: readonly ContextGraphPrunedEvent[]
): { prunedCount: number; charsSaved: number } {
  const prunedById = indexPrunedEvents(prunedEvents);
  let prunedCount = 0;
  let charsSaved = 0;

  for (const orig of originalEvents) {
    const next = prunedById.get(orig.callId);
    if (!next) continue;
    const diff = diffEventPruning(orig, next);
    if (diff.changed) {
      prunedCount += 1;
      charsSaved += diff.savedChars;
    }
  }
  return { prunedCount, charsSaved };
}

function computePruneStats(
  originalEvents: readonly ContextGraphToolEvent[],
  prunedEvents: readonly ContextGraphPrunedEvent[],
  prunedObj: Record<string, unknown>
): { prunedCount: number; charsSaved: number } {
  const server = extractServerPruneStats(prunedObj);
  if (server.prunedCount !== undefined && server.charsSaved !== undefined) {
    return { prunedCount: server.prunedCount, charsSaved: server.charsSaved };
  }
  const estimated = estimateClientPruneStats(originalEvents, prunedEvents);
  return {
    prunedCount: server.prunedCount ?? estimated.prunedCount,
    charsSaved: server.charsSaved ?? estimated.charsSaved
  };
}

function parsePrunedEventItem(rawEv: unknown): ContextGraphPrunedEvent | null {
  if (!isPlainObject(rawEv) || typeof rawEv.callId !== 'string') return null;
  const ev: ContextGraphPrunedEvent = { callId: rawEv.callId };
  if (typeof rawEv.tool === 'string') ev.tool = rawEv.tool;
  if (isPlainObject(rawEv.args)) ev.args = rawEv.args;
  if (typeof rawEv.ok === 'boolean') ev.ok = rawEv.ok;
  if (typeof rawEv.output === 'string') ev.output = rawEv.output;
  if (typeof rawEv.seq === 'number' && Number.isFinite(rawEv.seq)) ev.seq = rawEv.seq;
  return ev;
}

function parsePrunedEvents(rawEvents: unknown[]): ContextGraphPrunedEvent[] | null {
  const prunedEvents: ContextGraphPrunedEvent[] = [];
  for (const rawEv of rawEvents) {
    const parsed = parsePrunedEventItem(rawEv);
    if (!parsed) return null;
    prunedEvents.push(parsed);
  }
  return prunedEvents;
}

function unwrapIngestPayload(body: Record<string, unknown>): Record<string, unknown> {
  if (body.compiled !== undefined || body.pruned !== undefined) return body;
  return isPlainObject(body.data) ? body.data : body;
}

function parseIngestResponse(
  body: Record<string, unknown>,
  originalEvents: readonly ContextGraphToolEvent[]
):
  | { ok: true; artifactBlock: string; prunedEvents: ContextGraphPrunedEvent[]; prunedCount: number; charsSaved: number }
  | { ok: false; reason: string } {
  if (body.ok === false) return { ok: false, reason: 'server_rejected' };

  const payload = unwrapIngestPayload(body);
  const compiledObj = isPlainObject(payload.compiled) ? payload.compiled : undefined;
  const prunedObj = isPlainObject(payload.pruned) ? payload.pruned : undefined;
  if (!compiledObj || typeof compiledObj.promptText !== 'string' || !prunedObj || !Array.isArray(prunedObj.events)) {
    return { ok: false, reason: 'invalid_response' };
  }

  const prunedEvents = parsePrunedEvents(prunedObj.events);
  if (!prunedEvents) return { ok: false, reason: 'invalid_response' };

  const stats = computePruneStats(originalEvents, prunedEvents, prunedObj);
  return {
    ok: true,
    artifactBlock: compiledObj.promptText,
    prunedEvents,
    prunedCount: stats.prunedCount,
    charsSaved: stats.charsSaved
  };
}

function normalizeScopeList(scopes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of scopes) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function appendViewerScopesQuery(
  path: string,
  viewerScopes: readonly string[] | undefined
): string {
  if (viewerScopes === undefined) return path;
  const normalized = normalizeScopeList(viewerScopes);
  const encoded = normalized.map(encodeURIComponent).join(',');
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}viewerScopes=${encoded}`;
}

function trimOptionalNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildIngestRequestBody(
  events: readonly ContextGraphToolEvent[],
  maxOutputChars?: number,
  v03?: {
    viewerScopes?: readonly string[];
    asOfValidTime?: string;
    asOfRecordedTime?: string;
  }
): Record<string, unknown> {
  const compileOptions: Record<string, unknown> = { format: 'compact_markdown' };
  if (typeof maxOutputChars === 'number' && Number.isFinite(maxOutputChars) && maxOutputChars > 0) {
    compileOptions.maxOutputChars = Math.floor(maxOutputChars);
  }
  if (v03?.viewerScopes !== undefined) {
    compileOptions.viewerScopes = normalizeScopeList(v03.viewerScopes);
  }
  const asOfValidTime = trimOptionalNonEmpty(v03?.asOfValidTime);
  if (asOfValidTime) compileOptions.asOfValidTime = asOfValidTime;
  const asOfRecordedTime = trimOptionalNonEmpty(v03?.asOfRecordedTime);
  if (asOfRecordedTime) compileOptions.asOfRecordedTime = asOfRecordedTime;
  return {
    events,
    autoCreate: true,
    graphName: 'ppeng-session',
    responseMode: 'slim',
    prune: true,
    compile: true,
    compileOptions
  };
}

function createGraphFallbackReason(reason: string): string {
  return reason === 'timeout' || reason === 'aborted' ? reason : `create_graph_${reason}`;
}

async function postIngestWithAutoCreate(
  config: ResolvedContextGraphConfig,
  graphId: string,
  requestBody: Record<string, unknown>,
  deadlineMs: number,
  signal?: AbortSignal,
  target = { route: 'ingest-artifacts', graphName: 'ppeng-session' }
): Promise<HttpJsonResult> {
  const ingestPath = `/v1/graphs/${encodeURIComponent(graphId)}/${target.route}`;
  const first = await postJson(config, ingestPath, requestBody, deadlineMs - Date.now(), signal);
  if (first.ok || first.statusCode !== 404) return first;

  const createRes = await postJson(
    config,
    '/v1/graphs',
    { id: graphId, name: target.graphName },
    deadlineMs - Date.now(),
    signal
  );
  if (!createRes.ok && createRes.statusCode !== 409) {
    return { ok: false, statusCode: createRes.statusCode, reason: createGraphFallbackReason(createRes.reason) };
  }
  return postJson(config, ingestPath, requestBody, deadlineMs - Date.now(), signal);
}

/**
 * Ingests tool trajectory events for a session into Context Graph v0.2.4,
 * requests server-side trajectory pruning + `compact_markdown` compilation,
 * and returns a fail-open outcome.
 *
 * Returns `null` immediately (0 HTTP calls) when Context Graph is not configured
 * or when `messages` contain zero tool events (pure chat).
 */
export async function ingestAndCompileSessionArtifacts(
  input: IngestAndCompileSessionArtifactsInput
): Promise<ContextGraphCompactionOutcome | null> {
  const config = resolveContextGraphConfig(input.env ?? process.env, input.timeoutMs);
  if (!config) return null;

  const allEvents = extractToolTrajectoryEvents(input.messages);
  if (allEvents.length === 0) return null;

  const events =
    allEvents.length > MAX_TOOL_EVENTS_PER_BATCH
      ? allEvents.slice(-MAX_TOOL_EVENTS_PER_BATCH)
      : allEvents;

  const startedAt = Date.now();
  const deadlineMs = startedAt + config.timeoutMs;
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);

  try {
    const graphId = sessionContextGraphId(input.sessionId);
    const requestBody = buildIngestRequestBody(events, input.maxOutputChars, {
      viewerScopes: input.viewerScopes,
      asOfValidTime: input.asOfValidTime,
      asOfRecordedTime: input.asOfRecordedTime
    });
    const res = await postIngestWithAutoCreate(config, graphId, requestBody, deadlineMs, input.signal);
    if (!res.ok) {
      return { applied: false, fallbackReason: res.reason, durationMs: elapsed() };
    }
    const parsed = parseIngestResponse(res.body, events);
    if (!parsed.ok) {
      return { applied: false, fallbackReason: parsed.reason, durationMs: elapsed() };
    }
    return {
      applied: true,
      graphId,
      artifactBlock: parsed.artifactBlock,
      prunedEvents: parsed.prunedEvents,
      prunedCount: parsed.prunedCount,
      charsSaved: parsed.charsSaved,
      durationMs: elapsed()
    };
  } catch {
    return { applied: false, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

export interface ContextGraphIngestOnlyApplied {
  applied: true;
  graphId: string;
  ingestedCount: number;
  skippedCount: number;
  durationMs: number;
  fallbackReason?: undefined;
}

export interface ContextGraphIngestOnlyFallback {
  applied: false;
  fallbackReason: string;
  durationMs: number;
  graphId?: undefined;
  ingestedCount?: undefined;
  skippedCount?: undefined;
}

export type ContextGraphIngestOnlyOutcome =
  | ContextGraphIngestOnlyApplied
  | ContextGraphIngestOnlyFallback;

export interface IngestSessionArtifactsOnlyInput {
  sessionId: string;
  /** Optional explicit graphId (e.g. parent session graph on concurrent fork join). */
  graphId?: string;
  messages: readonly SessionMessage[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ContextGraphCompileApplied {
  applied: true;
  graphId: string;
  promptText: string;
  durationMs: number;
  diagnostics?: ContextGraphCompileDiagnostics;
  conflicts?: ContextGraphConflictWarning[];
  fallbackReason?: undefined;
}

export interface ContextGraphCompileFallback {
  applied: false;
  fallbackReason: string;
  durationMs: number;
  graphId?: undefined;
  promptText?: undefined;
  diagnostics?: undefined;
  conflicts?: undefined;
}

export type ContextGraphCompileOutcome =
  | ContextGraphCompileApplied
  | ContextGraphCompileFallback;

export interface CompileGraphContextInput {
  graphId: string;
  focusQuery?: string;
  activeScope?: string;
  maxOutputChars?: number;
  format?: ContextGraphCompileFormat;
  maxTokens?: number;
  recordCacheState?: boolean;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface IngestRoomSummaryTurnInput {
  roomId: string;
  turn: number;
  summaryMd: string;
  keyDecisions: readonly string[];
  recentExcerpts?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ContextGraphIngestTurnOutcome {
  applied: boolean;
  graphId?: string;
  durationMs: number;
  fallbackReason?: string;
}

export interface ContextGraphHealthStatus {
  configured: boolean;
  reachable: boolean;
  endpointHost: string | null;
  service: string | null;
  version: string | null;
  latencyMs: number | null;
  error?: string;
}

export interface ContextGraphPreview {
  configured: boolean;
  graphId: string;
  exists: boolean;
  nodeCount: number;
  edgeCount: number;
  mermaid: string | null;
  compiledPreview: string | null;
  error?: string;
}

/** Deterministic URL-safe graph ID for a bot room (`room_<24 hex chars>`). */
export function roomContextGraphId(roomId: string): string {
  return `room_${createHash('sha256').update(roomId).digest('hex').slice(0, 24)}`;
}

/** Deterministic URL-safe graph ID for a unified IM/BBS channel (`ch_<24 hex chars>`). */
export function channelContextGraphId(channelId: string): string {
  return `ch_${createHash('sha256').update(channelId).digest('hex').slice(0, 24)}`;
}

function requireAcceptedJson(response: HttpJsonResult): HttpJsonResult {
  if (response.ok && response.body.ok === false) {
    return { ok: false, statusCode: response.statusCode, reason: 'server_rejected' };
  }
  return response;
}

function readIngestCounts(body: Record<string, unknown>): { ingestedCount: number; skippedCount: number } | null {
  const payload = body.ingestedSummary === undefined && body.ingested === undefined
    ? plainObjectOrUndefined(body.data) ?? body
    : body;
  const stats = plainObjectOrUndefined(payload.ingestedSummary) ?? plainObjectOrUndefined(payload.ingested);
  const ingestedCount = readFiniteNumber(stats, 'ingestedCount');
  const skippedCount = readFiniteNumber(stats, 'skippedCount');
  if (ingestedCount === undefined || skippedCount === undefined || ingestedCount < 0 || skippedCount < 0) {
    return null;
  }
  return { ingestedCount, skippedCount };
}

export async function ingestSessionArtifactsOnly(
  input: IngestSessionArtifactsOnlyInput
): Promise<ContextGraphIngestOnlyOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  if (!config) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const events = extractToolTrajectoryEvents(input.messages).slice(-MAX_TOOL_EVENTS_PER_BATCH);
    if (events.length === 0) return null;

    const graphId = input.graphId ?? sessionContextGraphId(input.sessionId);
    const body = {
      events,
      autoCreate: true,
      graphName: 'ppeng-session',
      responseMode: 'slim',
      prune: false,
      compile: false
    };
    const response = requireAcceptedJson(await postIngestWithAutoCreate(
      config, graphId, body, startedAt + config.timeoutMs, input.signal
    ));
    if (!response.ok) return { applied: false, fallbackReason: response.reason, durationMs: elapsed() };
    const counts = readIngestCounts(response.body);
    if (!counts) return { applied: false, fallbackReason: 'invalid_response', durationMs: elapsed() };
    return { applied: true, graphId, ...counts, durationMs: elapsed() };
  } catch {
    return { applied: false, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function parseCompileDiagnostics(raw: unknown): ContextGraphCompileDiagnostics | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: ContextGraphCompileDiagnostics = {};
  const keys = [
    'totalGraphNodes',
    'activeCandidates',
    'supersededOccluded',
    'retractedPruned',
    'closureAdditions',
    'compressionRatioVsFullLinear',
    'aclFilteredCount',
    'temporalFilteredCount'
  ] as const;
  let found = false;
  for (const key of keys) {
    const num = readFiniteNumber(raw, key);
    if (num !== undefined) {
      out[key] = num;
      found = true;
    }
  }
  return found ? out : undefined;
}

function parseConflictWarning(raw: unknown, token?: string): ContextGraphConflictWarning | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.edgeId !== 'string' ||
    typeof raw.sourceNodeId !== 'string' ||
    typeof raw.targetNodeId !== 'string'
  ) {
    return null;
  }
  return {
    edgeId: redactPreviewToken(raw.edgeId, token),
    sourceNodeId: redactPreviewToken(raw.sourceNodeId, token),
    targetNodeId: redactPreviewToken(raw.targetNodeId, token),
    sourceExcerpt: typeof raw.sourceExcerpt === 'string' ? redactPreviewToken(raw.sourceExcerpt, token) : '',
    targetExcerpt: typeof raw.targetExcerpt === 'string' ? redactPreviewToken(raw.targetExcerpt, token) : '',
    includedInContext: raw.includedInContext === true
  };
}

function parseCompileConflicts(raw: unknown, token?: string): ContextGraphConflictWarning[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ContextGraphConflictWarning[] = [];
  for (const item of raw) {
    const parsed = parseConflictWarning(item, token);
    if (parsed) out.push(parsed);
  }
  return out;
}

function optionalPositiveInt(value: number | undefined, min = 1): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min ? Math.floor(value) : undefined;
}

function buildCompileRequestBody(input: CompileGraphContextInput): Record<string, unknown> {
  const focusQuery = trimOptionalNonEmpty(input.focusQuery);
  const activeScope = trimOptionalNonEmpty(input.activeScope);
  const asOfValidTime = trimOptionalNonEmpty(input.asOfValidTime);
  const asOfRecordedTime = trimOptionalNonEmpty(input.asOfRecordedTime);
  const maxOutputChars = optionalPositiveInt(input.maxOutputChars, 1);
  const maxTokens = optionalPositiveInt(input.maxTokens, 64);
  return {
    format: input.format ?? 'compact_markdown',
    ...(focusQuery ? { focusQuery: focusQuery.slice(0, 600) } : {}),
    ...(activeScope ? { activeScope } : {}),
    ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(typeof input.recordCacheState === 'boolean' ? { recordCacheState: input.recordCacheState } : {}),
    ...(input.viewerScopes !== undefined ? { viewerScopes: normalizeScopeList(input.viewerScopes) } : {}),
    ...(asOfValidTime ? { asOfValidTime } : {}),
    ...(asOfRecordedTime ? { asOfRecordedTime } : {})
  };
}

export async function compileGraphContext(
  input: CompileGraphContextInput
): Promise<ContextGraphCompileOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  if (!config || !input.graphId.trim()) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const body = buildCompileRequestBody(input);
    const response = requireAcceptedJson(await postJson(
      config, `/v1/graphs/${encodeURIComponent(input.graphId)}/compile`, body, config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, fallbackReason, durationMs: elapsed() };
    }
    const payload = typeof response.body.promptText === 'string'
      ? response.body
      : plainObjectOrUndefined(response.body.data) ?? response.body;
    const promptText = payload.promptText;
    if (typeof promptText !== 'string') {
      return { applied: false, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    const diagnostics = parseCompileDiagnostics(payload.diagnostics);
    const conflicts = parseCompileConflicts(payload.conflicts, config.token);
    return {
      applied: true,
      graphId: input.graphId,
      promptText: redactPreviewToken(promptText, config.token),
      durationMs: elapsed(),
      ...(diagnostics ? { diagnostics } : {}),
      ...(conflicts ? { conflicts } : {})
    };
  } catch {
    return { applied: false, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

export async function ingestRoomSummaryTurn(
  input: IngestRoomSummaryTurnInput
): Promise<ContextGraphIngestTurnOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  if (!config) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const graphId = roomContextGraphId(input.roomId);
    const excerpts = input.recentExcerpts?.slice(-8).map((text) => text.slice(0, 320)).join('\n').trim();
    const body = {
      turn: Math.max(1, Math.floor(input.turn)),
      scope: 'room',
      userMessage: excerpts || input.summaryMd.slice(0, 2_000),
      assistantMessage: input.summaryMd.slice(0, 4_000),
      decisions: input.keyDecisions.slice(0, 20).map((content, index) => ({
        id: `dec_${input.turn}_${index}`,
        content: content.slice(0, 320)
      }))
    };
    const response = requireAcceptedJson(await postIngestWithAutoCreate(
      config, graphId, body, startedAt + config.timeoutMs, input.signal,
      { route: 'ingest', graphName: 'ppeng-room' }
    ));
    if (!response.ok) return { applied: false, fallbackReason: response.reason, durationMs: elapsed() };
    if (response.body.ok !== true && response.body.graphId !== graphId) {
      return { applied: false, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    return { applied: true, graphId, durationMs: elapsed() };
  } catch {
    return { applied: false, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function readHealthLabel(value: unknown, token?: string): string | null {
  if (typeof value !== 'string' || (token && value.includes(token))) return null;
  return value;
}

export async function probeContextGraphHealth(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
  timeoutMs = 1_500
): Promise<ContextGraphHealthStatus> {
  const config = resolveContextGraphConfig(env, timeoutMs);
  const health: ContextGraphHealthStatus = {
    configured: config !== null,
    reachable: false,
    endpointHost: config ? new URL(config.baseUrl).host : null,
    service: null,
    version: null,
    latencyMs: null
  };
  if (!config) return health;

  const startedAt = Date.now();
  try {
    const response = requireAcceptedJson(await getJson(config, '/health'));
    health.latencyMs = Math.max(0, Date.now() - startedAt);
    if (!response.ok) return { ...health, error: response.reason };
    health.reachable = true;
    health.service = readHealthLabel(response.body.service, config.token);
    health.version = readHealthLabel(response.body.version, config.token);
    return health;
  } catch {
    return { ...health, latencyMs: Math.max(0, Date.now() - startedAt), error: 'unexpected_error' };
  }
}

function readGraphCounts(body: Record<string, unknown>): { nodeCount: number; edgeCount: number } | null {
  const snapshot = Array.isArray(body.nodes) ? body : plainObjectOrUndefined(body.data) ?? body;
  const graph = plainObjectOrUndefined(snapshot.graph);
  const nodes = snapshot.nodes ?? graph?.nodes;
  const edges = snapshot.edges ?? graph?.edges;
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return null;
  return { nodeCount: nodes.length, edgeCount: edges.length };
}

function redactPreviewToken(value: string, token?: string): string {
  return token ? value.replaceAll(token, '[REDACTED]') : value;
}

export async function fetchGraphPreview(
  input: {
    graphId: string;
    includeMermaid?: boolean;
    allowUnscopedMermaid?: boolean;
    includeCompiled?: boolean;
    maxOutputChars?: number;
    viewerScopes?: readonly string[];
    asOfValidTime?: string;
    asOfRecordedTime?: string;
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<ContextGraphPreview> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const preview: ContextGraphPreview = {
    configured: config !== null,
    graphId: input.graphId,
    exists: false,
    nodeCount: 0,
    edgeCount: 0,
    mermaid: null,
    compiledPreview: null
  };
  if (!config) return preview;

  try {
    const graphPath = `/v1/graphs/${encodeURIComponent(input.graphId)}`;
    const snapshotPath = appendViewerScopesQuery(graphPath, input.viewerScopes);
    const response = requireAcceptedJson(await getJson(config, snapshotPath, input.signal));
    if (!response.ok) {
      return response.statusCode === 404 ? preview : { ...preview, error: response.reason };
    }
    const counts = readGraphCounts(response.body);
    if (!counts) return { ...preview, error: 'invalid_response' };
    Object.assign(preview, counts, { exists: true });

    const requestedLimit = input.maxOutputChars;
    const maxOutputChars = typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
      ? Math.max(0, Math.floor(requestedLimit))
      : 800;
    // Mermaid export on Context Graph is not ACL-filtered; under scoped previews suppress it unless explicitly allowed.
    const wantMermaid = input.viewerScopes !== undefined
      ? input.allowUnscopedMermaid === true && input.includeMermaid !== false
      : input.includeMermaid !== false;
    const [mermaid, compiled] = await Promise.all([
      wantMermaid ? getText(config, `${graphPath}/mermaid?format=text`, input.signal) : undefined,
      input.includeCompiled === false ? undefined : compileGraphContext({
        graphId: input.graphId,
        maxOutputChars,
        viewerScopes: input.viewerScopes,
        asOfValidTime: input.asOfValidTime,
        asOfRecordedTime: input.asOfRecordedTime,
        env: input.env,
        signal: input.signal,
        timeoutMs: config.timeoutMs
      })
    ]);
    if (mermaid?.ok) preview.mermaid = redactPreviewToken(mermaid.body, config.token);
    else if (mermaid) preview.error = mermaid.reason;
    if (compiled?.applied) {
      preview.compiledPreview = redactPreviewToken(compiled.promptText, config.token).slice(0, maxOutputChars);
    } else if (compiled) {
      preview.error ??= compiled.fallbackReason;
    }
    return preview;
  } catch {
    return { ...preview, error: 'unexpected_error' };
  }
}

// ---------------------------------------------------------------------------
// Context Graph v0.3 Multi-Agent ACL, CAS, Bi-Temporal, Fork/Merge & Bundle
// ---------------------------------------------------------------------------

export interface AddContextGraphNodeInput {
  graphId: string;
  autoCreate?: boolean;
  graphName?: string;
  id?: string;
  turn?: number;
  kind: ContextGraphNodeKind;
  role?: ContextGraphMessageRole;
  scope?: string;
  tier?: ContextGraphTier;
  content: string;
  summary?: string;
  stub?: string;
  salience?: number;
  status?: ContextGraphNodeStatus;
  resourceKey?: string | null;
  metadata?: Record<string, unknown>;
  dependsOn?: readonly string[];
  scopedTo?: readonly string[];
  summarizes?: readonly string[];
  elaborates?: readonly string[];
  conflictsWith?: readonly string[];
  authorId?: string | null;
  authority?: ContextGraphNodeAuthority;
  aclScopes?: readonly string[];
  viewerScopes?: readonly string[];
  expectedParentNodeId?: string;
  expectedVersion?: number;
  onConflict?: ContextGraphCasConflictPolicy;
  validFrom?: string;
  validTo?: string | null;
  evidenceRefs?: readonly ContextGraphEvidenceRef[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ContextGraphAddNodeApplied {
  applied: true;
  graphId: string;
  node: ContextGraphNode;
  durationMs: number;
  conflict?: undefined;
  fallbackReason?: undefined;
}

export interface ContextGraphAddNodeConflict {
  applied: false;
  graphId: string;
  conflict: ContextGraphCasConflictDetail;
  fallbackReason: 'cas_conflict';
  durationMs: number;
  node?: undefined;
}

export interface ContextGraphAddNodeFallback {
  applied: false;
  fallbackReason: string;
  durationMs: number;
  graphId?: string;
  node?: undefined;
  conflict?: undefined;
}

export type ContextGraphAddNodeOutcome =
  | ContextGraphAddNodeApplied
  | ContextGraphAddNodeConflict
  | ContextGraphAddNodeFallback;

export interface UpdateContextGraphNodeInput {
  graphId: string;
  nodeId: string;
  content?: string;
  summary?: string;
  stub?: string;
  tier?: ContextGraphTier;
  scope?: string;
  salience?: number;
  status?: ContextGraphNodeStatus;
  metadata?: Record<string, unknown>;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphUpdateNodeOutcome =
  | { applied: true; graphId: string; node: ContextGraphNode; durationMs: number; fallbackReason?: undefined }
  | { applied: false; fallbackReason: string; durationMs: number; graphId?: string; node?: undefined };

export interface ListContextGraphNodesInput {
  graphId: string;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphListNodesOutcome =
  | {
      applied: true;
      graphId: string;
      nodes: ContextGraphNode[];
      conflicts?: ContextGraphEdge[];
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      fallbackReason: string;
      durationMs: number;
      graphId?: string;
      nodes?: undefined;
      conflicts?: undefined;
    };

export interface FetchContextGraphConflictEdgesOptions {
  viewerScopes?: readonly string[];
  signal?: AbortSignal;
}

export type ContextGraphConflictEdgesOutcome =
  | {
      applied: true;
      graphId: string;
      conflicts: ContextGraphEdge[];
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      graphId: string;
      conflicts: ContextGraphEdge[];
      fallbackReason: string;
      durationMs: number;
    };

export interface ExpandContextGraphNodeInput {
  graphId: string;
  nodeId: string;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphExpandNodeOutcome =
  | { applied: true; graphId: string; node: ContextGraphExpandedNode; durationMs: number; fallbackReason?: undefined }
  | { applied: false; fallbackReason: string; durationMs: number; graphId?: string; node?: undefined };

export interface ResolveContextGraphConflictInput {
  graphId: string;
  winnerNodeId: string;
  loserNodeId: string;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphResolveConflictOutcome =
  | {
      applied: true;
      graphId: string;
      winner: ContextGraphNode;
      loser: ContextGraphNode;
      supersedesEdge: ContextGraphEdge;
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      fallbackReason: string;
      durationMs: number;
      graphId?: string;
      winner?: undefined;
      loser?: undefined;
      supersedesEdge?: undefined;
    };

export interface QueryContextGraphTimelineInput {
  graphId: string;
  resourceKey?: string;
  viewerScopes?: readonly string[];
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphTimelineOutcome =
  | { applied: true; graphId: string; entries: ContextGraphNode[]; durationMs: number; fallbackReason?: undefined }
  | { applied: false; fallbackReason: string; durationMs: number; graphId?: string; entries?: undefined };

export interface ForkContextGraphInput {
  parentGraphId: string;
  childGraphId?: string;
  name?: string;
  description?: string;
  scope?: string;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphForkOutcome =
  | {
      applied: true;
      parentGraphId: string;
      childGraphId: string;
      nodeIdMap: Record<string, string>;
      copiedNodeIds: string[];
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      fallbackReason: string;
      durationMs: number;
      parentGraphId?: string;
      childGraphId?: undefined;
      nodeIdMap?: undefined;
      copiedNodeIds?: undefined;
    };

export interface MergeContextGraphInput {
  targetGraphId: string;
  sourceGraphId: string;
  viewerScopes?: readonly string[];
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ContextGraphMergeOutcome =
  | {
      applied: true;
      targetGraphId: string;
      sourceGraphId: string;
      addedNodes: ContextGraphNode[];
      mergedNodeIds: string[];
      skippedNodeIds: string[];
      conflicts: ContextGraphEdge[];
      addedEdges: ContextGraphEdge[];
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      fallbackReason: string;
      durationMs: number;
      targetGraphId?: string;
      sourceGraphId?: string;
      addedNodes?: undefined;
      mergedNodeIds?: undefined;
      skippedNodeIds?: undefined;
      conflicts?: undefined;
      addedEdges?: undefined;
    };

export interface ExportContextGraphKnowledgeBundleInput {
  graphId: string;
  viewerScopes?: readonly string[];
  kinds?: readonly ContextGraphNodeKind[];
  minAuthority?: ContextGraphNodeAuthority;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ContextGraphKnowledgeBundleItem {
  nodeId: string;
  content: string;
  summary: string;
  kind: ContextGraphNodeKind;
  authorId: string | null;
  authority: ContextGraphNodeAuthority;
  evidenceRefs: ContextGraphEvidenceRef[];
  dependsOn: string[];
  validFrom: string;
}

export type ContextGraphKnowledgeBundleOutcome =
  | {
      applied: true;
      graphId: string;
      generatedAt: string;
      items: ContextGraphKnowledgeBundleItem[];
      markdown: string;
      durationMs: number;
      fallbackReason?: undefined;
    }
  | {
      applied: false;
      fallbackReason: string;
      durationMs: number;
      graphId?: string;
      generatedAt?: undefined;
      items?: undefined;
      markdown?: undefined;
    };

const MAX_REDACT_DEPTH = 8;

function redactTokenDeep(value: unknown, token?: string, depth = 0): unknown {
  if (!token || depth > MAX_REDACT_DEPTH) return value;
  if (typeof value === 'string') return redactPreviewToken(value, token);
  if (Array.isArray(value)) return value.map((item) => redactTokenDeep(item, token, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactTokenDeep(v, token, depth + 1);
  }
  return out;
}

function redactMetadataObject(raw: unknown, token?: string): Record<string, unknown> {
  const obj = plainObjectOrUndefined(raw);
  if (!obj) return {};
  return token ? (redactTokenDeep(obj, token) as Record<string, unknown>) : obj;
}

function redactNullableString(value: unknown, token?: string): string | null {
  return typeof value === 'string' ? redactPreviewToken(value, token) : null;
}

function readStringArray(value: unknown, token?: string): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(redactPreviewToken(item, token));
  }
  return out;
}

function parseEvidenceRef(raw: unknown, token?: string): ContextGraphEvidenceRef | null {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string' || typeof raw.ref !== 'string') return null;
  if (!(CONTEXT_GRAPH_EVIDENCE_REF_KINDS as readonly string[]).includes(raw.kind)) return null;
  return {
    kind: raw.kind as ContextGraphEvidenceRefKind,
    ref: redactPreviewToken(raw.ref, token),
    ...(typeof raw.digest === 'string' ? { digest: redactPreviewToken(raw.digest, token) } : {}),
    ...(typeof raw.label === 'string' ? { label: redactPreviewToken(raw.label, token) } : {})
  };
}

function parseEvidenceRefs(raw: unknown, token?: string): ContextGraphEvidenceRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ContextGraphEvidenceRef[] = [];
  for (const item of raw) {
    const parsed = parseEvidenceRef(item, token);
    if (parsed) out.push(parsed);
  }
  return out;
}

function enumOrDefault<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function stringOrDefault(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseNodeTokenCounts(raw: Record<string, unknown>): Pick<ContextGraphNode, 'tokens' | 'summaryTokens' | 'stubTokens'> {
  const tokens = readFiniteNumber(raw, 'tokens');
  const summaryTokens = readFiniteNumber(raw, 'summaryTokens');
  const stubTokens = readFiniteNumber(raw, 'stubTokens');
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(summaryTokens !== undefined ? { summaryTokens } : {}),
    ...(stubTokens !== undefined ? { stubTokens } : {})
  };
}

function parseNodeV03Fields(raw: Record<string, unknown>, token?: string): Pick<
  ContextGraphNode,
  'authorId' | 'authority' | 'aclScopes' | 'validFrom' | 'validTo' | 'recordedAt' | 'invalidatedAt' | 'evidenceRefs' | 'createdAt' | 'updatedAt'
> {
  return {
    authorId: redactNullableString(raw.authorId, token),
    authority: enumOrDefault(raw.authority, CONTEXT_GRAPH_NODE_AUTHORITIES, 'agent_proposal'),
    aclScopes: readStringArray(raw.aclScopes, token),
    validFrom: redactPreviewToken(stringOrDefault(raw.validFrom), token),
    validTo: redactNullableString(raw.validTo, token),
    recordedAt: redactPreviewToken(stringOrDefault(raw.recordedAt), token),
    invalidatedAt: redactNullableString(raw.invalidatedAt, token),
    evidenceRefs: parseEvidenceRefs(raw.evidenceRefs, token),
    createdAt: redactPreviewToken(stringOrDefault(raw.createdAt), token),
    updatedAt: redactPreviewToken(stringOrDefault(raw.updatedAt), token)
  };
}

function parseContextGraphNode(raw: unknown, fallbackGraphId: string, token?: string): ContextGraphNode | null {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || typeof raw.content !== 'string') return null;
  return {
    id: redactPreviewToken(raw.id, token),
    graphId: redactPreviewToken(stringOrDefault(raw.graphId, fallbackGraphId), token),
    seq: readFiniteNumber(raw, 'seq') ?? 0,
    turn: readFiniteNumber(raw, 'turn') ?? 0,
    kind: enumOrDefault(raw.kind, CONTEXT_GRAPH_NODE_KINDS, 'fact'),
    role: enumOrDefault(raw.role, ['system', 'user', 'assistant', 'tool'] as const, 'assistant'),
    scope: redactPreviewToken(stringOrDefault(raw.scope, 'global'), token),
    tier: enumOrDefault(raw.tier, CONTEXT_GRAPH_TIERS, 'working_subgraph'),
    content: redactPreviewToken(raw.content, token),
    summary: redactPreviewToken(stringOrDefault(raw.summary), token),
    stub: redactPreviewToken(stringOrDefault(raw.stub), token),
    ...parseNodeTokenCounts(raw),
    salience: readFiniteNumber(raw, 'salience') ?? 0.5,
    status: enumOrDefault(raw.status, CONTEXT_GRAPH_NODE_STATUSES, 'active'),
    resourceKey: redactNullableString(raw.resourceKey, token),
    version: readFiniteNumber(raw, 'version') ?? 1,
    supersededBy: redactNullableString(raw.supersededBy, token),
    metadata: redactMetadataObject(raw.metadata, token),
    ...parseNodeV03Fields(raw, token)
  };
}

function parseContextGraphNodeArray(
  raw: unknown,
  fallbackGraphId: string,
  token?: string
): ContextGraphNode[] | null {
  if (!Array.isArray(raw)) return null;
  const nodes: ContextGraphNode[] = [];
  for (const item of raw) {
    const parsed = parseContextGraphNode(item, fallbackGraphId, token);
    if (!parsed) return null;
    nodes.push(parsed);
  }
  return nodes;
}

function parseContextGraphEdge(raw: unknown, fallbackGraphId: string, token?: string): ContextGraphEdge | null {
  if (!isPlainObject(raw) || typeof raw.sourceId !== 'string' || typeof raw.targetId !== 'string') return null;
  return {
    id: redactPreviewToken(stringOrDefault(raw.id), token),
    graphId: redactPreviewToken(stringOrDefault(raw.graphId, fallbackGraphId), token),
    sourceId: redactPreviewToken(raw.sourceId, token),
    targetId: redactPreviewToken(raw.targetId, token),
    kind: enumOrDefault(raw.kind, CONTEXT_GRAPH_EDGE_KINDS, 'depends_on'),
    weight: readFiniteNumber(raw, 'weight') ?? 1,
    metadata: redactMetadataObject(raw.metadata, token),
    createdAt: redactPreviewToken(stringOrDefault(raw.createdAt), token)
  };
}

function parseContextGraphEdgeArray(raw: unknown, fallbackGraphId: string, token?: string): ContextGraphEdge[] {
  if (!Array.isArray(raw)) return [];
  const edges: ContextGraphEdge[] = [];
  for (const item of raw) {
    const parsed = parseContextGraphEdge(item, fallbackGraphId, token);
    if (parsed) edges.push(parsed);
  }
  return edges;
}

function parseCasConflictDetail(
  errorBody: Record<string, unknown> | undefined,
  token?: string
): ContextGraphCasConflictDetail | null {
  const errObj = plainObjectOrUndefined(errorBody?.error);
  if (!errObj || errObj.code !== 'CAS_CONFLICT') return null;
  if (typeof errObj.resourceKey !== 'string' || typeof errObj.actualHeadNodeId !== 'string') return null;
  return {
    code: 'CAS_CONFLICT',
    ...(typeof errObj.message === 'string' ? { message: redactPreviewToken(errObj.message, token) } : {}),
    resourceKey: redactPreviewToken(errObj.resourceKey, token),
    actualHeadNodeId: redactPreviewToken(errObj.actualHeadNodeId, token),
    ...(typeof errObj.expectedParentNodeId === 'string'
      ? { expectedParentNodeId: redactPreviewToken(errObj.expectedParentNodeId, token) }
      : {})
  };
}

function parseServerErrorCode(errorBody: Record<string, unknown> | undefined): string | undefined {
  const code = plainObjectOrUndefined(errorBody?.error)?.code;
  return typeof code === 'string' ? code : undefined;
}

function assignNodeLinkArrays(body: Record<string, unknown>, input: AddContextGraphNodeInput): void {
  if (input.dependsOn?.length) body.dependsOn = [...input.dependsOn];
  if (input.scopedTo?.length) body.scopedTo = [...input.scopedTo];
  if (input.summarizes?.length) body.summarizes = [...input.summarizes];
  if (input.elaborates?.length) body.elaborates = [...input.elaborates];
  if (input.conflictsWith?.length) body.conflictsWith = [...input.conflictsWith];
}

function assignOptionalDefined(
  target: Record<string, unknown>,
  entries: ReadonlyArray<readonly [string, unknown]>
): void {
  for (const [key, value] of entries) {
    if (value !== undefined) target[key] = value;
  }
}

function assignNodeTemporalFields(body: Record<string, unknown>, input: AddContextGraphNodeInput): void {
  const validFrom = trimOptionalNonEmpty(input.validFrom);
  if (validFrom) body.validFrom = validFrom;
  if (input.validTo === null) body.validTo = null;
  else {
    const validTo = trimOptionalNonEmpty(input.validTo);
    if (validTo) body.validTo = validTo;
  }
}

function assignNodeV03Fields(body: Record<string, unknown>, input: AddContextGraphNodeInput): void {
  const expectedParent = trimOptionalNonEmpty(input.expectedParentNodeId);
  const expectedVersion =
    typeof input.expectedVersion === 'number' && Number.isInteger(input.expectedVersion)
      ? input.expectedVersion
      : undefined;
  assignOptionalDefined(body, [
    ['authorId', input.authorId],
    ['authority', input.authority],
    ['aclScopes', input.aclScopes !== undefined ? normalizeScopeList(input.aclScopes) : undefined],
    ['expectedParentNodeId', expectedParent],
    ['expectedVersion', expectedVersion],
    ['onConflict', input.onConflict],
    ['evidenceRefs', input.evidenceRefs !== undefined ? input.evidenceRefs.map((ref) => ({ ...ref })) : undefined]
  ]);
  assignNodeTemporalFields(body, input);
}

function buildAddNodeRequestBody(input: AddContextGraphNodeInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    kind: input.kind,
    content: input.content
  };
  const turn = optionalPositiveInt(input.turn, 1);
  const salience = typeof input.salience === 'number' && Number.isFinite(input.salience) ? input.salience : undefined;
  assignOptionalDefined(body, [
    ['id', trimOptionalNonEmpty(input.id)],
    ['turn', turn],
    ['role', input.role],
    ['scope', trimOptionalNonEmpty(input.scope)],
    ['tier', input.tier],
    ['summary', input.summary],
    ['stub', input.stub],
    ['salience', salience],
    ['status', input.status],
    ['resourceKey', input.resourceKey],
    ['metadata', input.metadata]
  ]);
  assignNodeLinkArrays(body, input);
  assignNodeV03Fields(body, input);
  if (input.viewerScopes !== undefined) body.viewerScopes = normalizeScopeList(input.viewerScopes);
  return body;
}

async function postAddNodeMaybeAutoCreate(
  config: ResolvedContextGraphConfig,
  graphId: string,
  payload: Record<string, unknown>,
  deadlineMs: number,
  options: { autoCreate?: boolean; graphName?: string; signal?: AbortSignal }
): Promise<HttpJsonResult> {
  const path = `/v1/graphs/${encodeURIComponent(graphId)}/nodes`;
  const first = await postJson(config, path, payload, deadlineMs - Date.now(), options.signal, true);
  if (first.ok || first.statusCode !== 404 || !options.autoCreate) return first;

  const createRes = await postJson(
    config,
    '/v1/graphs',
    { id: graphId, name: options.graphName ?? 'ppeng-session' },
    deadlineMs - Date.now(),
    options.signal
  );
  if (!createRes.ok && createRes.statusCode !== 409) {
    return { ok: false, statusCode: createRes.statusCode, reason: createGraphFallbackReason(createRes.reason) };
  }
  return postJson(config, path, payload, deadlineMs - Date.now(), options.signal, true);
}

function mapAddNodeError(
  response: Extract<HttpJsonResult, { ok: false }>,
  graphId: string,
  durationMs: number,
  token?: string
): ContextGraphAddNodeConflict | ContextGraphAddNodeFallback {
  if (response.statusCode === 409) {
    const conflict = parseCasConflictDetail(response.errorBody, token);
    if (conflict) {
      return { applied: false, graphId, conflict, fallbackReason: 'cas_conflict', durationMs };
    }
    if (parseServerErrorCode(response.errorBody) === 'ALREADY_EXISTS') {
      return { applied: false, graphId, fallbackReason: 'already_exists', durationMs };
    }
  }
  const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
  return { applied: false, graphId, fallbackReason, durationMs };
}

/**
 * Adds a node to Context Graph v0.3 with optional ACL scopes, provenance authority,
 * optimistic CAS (`expectedParentNodeId` / `expectedVersion` / `onConflict`), bi-temporal
 * validity (`validFrom` / `validTo`), and evidence links. Strictly fail-open.
 */
export async function addContextGraphNode(
  input: AddContextGraphNodeInput
): Promise<ContextGraphAddNodeOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  if (!config || !graphId || !trimOptionalNonEmpty(input.content)) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const payload = buildAddNodeRequestBody(input);
    const response = requireAcceptedJson(await postAddNodeMaybeAutoCreate(
      config,
      graphId,
      payload,
      startedAt + config.timeoutMs,
      { autoCreate: input.autoCreate, graphName: input.graphName, signal: input.signal }
    ));
    if (!response.ok) return mapAddNodeError(response, graphId, elapsed(), config.token);
    const rawNode = response.body.node ?? plainObjectOrUndefined(response.body.data)?.node;
    const node = parseContextGraphNode(rawNode, graphId, config.token);
    if (!node) return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    return { applied: true, graphId, node, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function buildUpdateNodePatch(input: UpdateContextGraphNodeInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (input.content !== undefined) patch.content = input.content;
  if (input.summary !== undefined) patch.summary = input.summary;
  if (input.stub !== undefined) patch.stub = input.stub;
  if (input.tier !== undefined) patch.tier = input.tier;
  const scope = trimOptionalNonEmpty(input.scope);
  if (scope) patch.scope = scope;
  if (typeof input.salience === 'number' && Number.isFinite(input.salience)) patch.salience = input.salience;
  if (input.status !== undefined) patch.status = input.status;
  if (input.metadata !== undefined) patch.metadata = input.metadata;
  if (input.viewerScopes !== undefined) patch.viewerScopes = normalizeScopeList(input.viewerScopes);
  return patch;
}

export async function updateContextGraphNode(
  input: UpdateContextGraphNodeInput
): Promise<ContextGraphUpdateNodeOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  const nodeId = trimOptionalNonEmpty(input.nodeId);
  if (!config || !graphId || !nodeId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}`;
    const response = requireAcceptedJson(await patchJson(
      config, path, buildUpdateNodePatch(input), config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'node_not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const rawNode = response.body.node ?? plainObjectOrUndefined(response.body.data)?.node;
    const node = parseContextGraphNode(rawNode, graphId, config.token);
    if (!node) return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    return { applied: true, graphId, node, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function unwrapGraphSnapshotPayload(body: Record<string, unknown>): Record<string, unknown> {
  if (
    Array.isArray(body.conflicts) ||
    Array.isArray(body.edges) ||
    Array.isArray(body.nodes) ||
    isPlainObject(body.graph)
  ) {
    return body;
  }
  return plainObjectOrUndefined(body.data) ?? body;
}

function pickRawConflictEdges(body: Record<string, unknown>): unknown[] | undefined {
  const snapshot = unwrapGraphSnapshotPayload(body);
  const graph = plainObjectOrUndefined(snapshot.graph);
  for (const candidate of [snapshot.conflicts, graph?.conflicts, snapshot.edges, graph?.edges]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return undefined;
}

function parseConflictEdgesFromBody(
  body: Record<string, unknown>,
  fallbackGraphId: string,
  token?: string
): ContextGraphEdge[] | undefined {
  const raw = pickRawConflictEdges(body);
  if (!raw) return undefined;
  return parseContextGraphEdgeArray(raw, fallbackGraphId, token).filter(
    (edge) => edge.kind === 'conflicts_with'
  );
}

export async function listContextGraphNodes(
  input: ListContextGraphNodesInput
): Promise<ContextGraphListNodesOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  if (!config || !graphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = appendViewerScopesQuery(
      `/v1/graphs/${encodeURIComponent(graphId)}/nodes`,
      input.viewerScopes
    );
    const response = requireAcceptedJson(await getJson(config, path, input.signal));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const rawNodes = response.body.nodes ?? plainObjectOrUndefined(response.body.data)?.nodes;
    const nodes = parseContextGraphNodeArray(rawNodes, graphId, config.token);
    if (!nodes) return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    const conflicts = parseConflictEdgesFromBody(response.body, graphId, config.token);
    return {
      applied: true,
      graphId,
      nodes,
      ...(conflicts !== undefined ? { conflicts } : {}),
      durationMs: elapsed()
    };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

export async function fetchContextGraphConflictEdges(
  config: ResolvedContextGraphConfig | null | undefined,
  graphId: string,
  options: FetchContextGraphConflictEdgesOptions = {}
): Promise<ContextGraphConflictEdgesOutcome | null> {
  const cleanGraphId = trimOptionalNonEmpty(graphId);
  if (!config || !cleanGraphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = appendViewerScopesQuery(
      `/v1/graphs/${encodeURIComponent(cleanGraphId)}`,
      options.viewerScopes
    );
    const response = requireAcceptedJson(await getJson(config, path, options.signal));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, graphId: cleanGraphId, conflicts: [], fallbackReason, durationMs: elapsed() };
    }
    const conflicts = parseConflictEdgesFromBody(response.body, cleanGraphId, config.token);
    if (!conflicts) {
      return {
        applied: false,
        graphId: cleanGraphId,
        conflicts: [],
        fallbackReason: 'invalid_response',
        durationMs: elapsed()
      };
    }
    return { applied: true, graphId: cleanGraphId, conflicts, durationMs: elapsed() };
  } catch {
    return {
      applied: false,
      graphId: cleanGraphId,
      conflicts: [],
      fallbackReason: 'unexpected_error',
      durationMs: elapsed()
    };
  }
}

export async function expandContextGraphNode(
  input: ExpandContextGraphNodeInput
): Promise<ContextGraphExpandNodeOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  const nodeId = trimOptionalNonEmpty(input.nodeId);
  if (!config || !graphId || !nodeId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = appendViewerScopesQuery(
      `/v1/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}`,
      input.viewerScopes
    );
    const response = requireAcceptedJson(await getJson(config, path, input.signal));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'node_not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const payload = typeof response.body.content === 'string'
      ? response.body
      : plainObjectOrUndefined(response.body.data) ?? response.body;
    if (typeof payload.content !== 'string') {
      return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    const node: ContextGraphExpandedNode = {
      nodeId: redactPreviewToken(typeof payload.nodeId === 'string' ? payload.nodeId : nodeId, config.token),
      content: redactPreviewToken(payload.content, config.token),
      version: readFiniteNumber(payload, 'version') ?? 1,
      status: enumOrDefault(payload.status, CONTEXT_GRAPH_NODE_STATUSES, 'active'),
      resourceKey: redactNullableString(payload.resourceKey, config.token)
    };
    return { applied: true, graphId, node, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

export async function resolveContextGraphConflict(
  input: ResolveContextGraphConflictInput
): Promise<ContextGraphResolveConflictOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  const winnerNodeId = trimOptionalNonEmpty(input.winnerNodeId);
  const loserNodeId = trimOptionalNonEmpty(input.loserNodeId);
  if (!config || !graphId || !winnerNodeId || !loserNodeId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(graphId)}/conflicts/resolve`;
    const requestBody: Record<string, unknown> = { winnerNodeId, loserNodeId };
    if (input.viewerScopes !== undefined) requestBody.viewerScopes = normalizeScopeList(input.viewerScopes);
    const response = requireAcceptedJson(await postJson(
      config, path, requestBody, config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const payload = response.body.winner !== undefined
      ? response.body
      : plainObjectOrUndefined(response.body.data) ?? response.body;
    const winner = parseContextGraphNode(payload.winner, graphId, config.token);
    const loser = parseContextGraphNode(payload.loser, graphId, config.token);
    const supersedesEdge = parseContextGraphEdge(payload.supersedesEdge, graphId, config.token);
    if (!winner || !loser || !supersedesEdge) {
      return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    return { applied: true, graphId, winner, loser, supersedesEdge, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function buildTimelineRequestBody(input: QueryContextGraphTimelineInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const resourceKey = trimOptionalNonEmpty(input.resourceKey);
  if (resourceKey) body.resourceKey = resourceKey;
  if (input.viewerScopes !== undefined) body.viewerScopes = normalizeScopeList(input.viewerScopes);
  const asOfValidTime = trimOptionalNonEmpty(input.asOfValidTime);
  if (asOfValidTime) body.asOfValidTime = asOfValidTime;
  const asOfRecordedTime = trimOptionalNonEmpty(input.asOfRecordedTime);
  if (asOfRecordedTime) body.asOfRecordedTime = asOfRecordedTime;
  return body;
}

export async function queryContextGraphTimeline(
  input: QueryContextGraphTimelineInput
): Promise<ContextGraphTimelineOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  if (!config || !graphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(graphId)}/timeline`;
    const response = requireAcceptedJson(await postJson(
      config, path, buildTimelineRequestBody(input), config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const rawEntries = response.body.entries ?? plainObjectOrUndefined(response.body.data)?.entries;
    const entries = parseContextGraphNodeArray(rawEntries, graphId, config.token);
    if (!entries) return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    return { applied: true, graphId, entries, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function buildForkRequestBody(input: ForkContextGraphInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const childGraphId = trimOptionalNonEmpty(input.childGraphId);
  if (childGraphId) body.childGraphId = childGraphId;
  const name = trimOptionalNonEmpty(input.name);
  if (name) body.name = name;
  const description = trimOptionalNonEmpty(input.description);
  if (description) body.description = description;
  const scope = trimOptionalNonEmpty(input.scope);
  if (scope) body.scope = scope;
  if (input.viewerScopes !== undefined) body.viewerScopes = normalizeScopeList(input.viewerScopes);
  return body;
}

function parseStringRecord(raw: unknown, token?: string): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[redactPreviewToken(k, token)] = redactPreviewToken(v, token);
  }
  return out;
}

function pickExplicitChildGraphId(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  if (typeof record.childGraphId === 'string') {
    const direct = trimOptionalNonEmpty(record.childGraphId);
    if (direct) return direct;
  }
  const childGraph = plainObjectOrUndefined(record.childGraph);
  return typeof childGraph?.id === 'string' ? trimOptionalNonEmpty(childGraph.id) : undefined;
}

function pickGenericGraphId(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  if (typeof record.graphId === 'string') {
    const direct = trimOptionalNonEmpty(record.graphId);
    if (direct) return direct;
  }
  const graph = plainObjectOrUndefined(record.graph);
  return typeof graph?.id === 'string' ? trimOptionalNonEmpty(graph.id) : undefined;
}

function resolveForkPayloadAndChildId(
  body: Record<string, unknown>,
  parentGraphId: string
): { payload: Record<string, unknown>; childGraphId: string } | null {
  const data = plainObjectOrUndefined(body.data);
  const candidates: Array<{ payload: Record<string, unknown>; id: string | undefined }> = [
    { payload: body, id: pickExplicitChildGraphId(body) },
    { payload: data ?? body, id: pickExplicitChildGraphId(data) },
    { payload: data ?? body, id: pickGenericGraphId(data) },
    { payload: body, id: pickGenericGraphId(body) }
  ];
  for (const candidate of candidates) {
    if (candidate.id && candidate.id !== parentGraphId) {
      return { payload: candidate.payload, childGraphId: candidate.id };
    }
  }
  return null;
}

export async function forkContextGraph(
  input: ForkContextGraphInput
): Promise<ContextGraphForkOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const parentGraphId = trimOptionalNonEmpty(input.parentGraphId);
  if (!config || !parentGraphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(parentGraphId)}/fork`;
    const response = requireAcceptedJson(await postJson(
      config, path, buildForkRequestBody(input), config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404
        ? 'graph_not_found'
        : response.statusCode === 409
          ? 'already_exists'
          : response.reason;
      return { applied: false, parentGraphId, fallbackReason, durationMs: elapsed() };
    }
    const resolved = resolveForkPayloadAndChildId(response.body, parentGraphId);
    if (!resolved) {
      return { applied: false, parentGraphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    const nodeIdMap = parseStringRecord(resolved.payload.nodeIdMap, config.token);
    const copiedNodeIds = Array.isArray(resolved.payload.copiedNodeIds)
      ? readStringArray(resolved.payload.copiedNodeIds, config.token)
      : Object.values(nodeIdMap);
    return {
      applied: true,
      parentGraphId,
      childGraphId: redactPreviewToken(resolved.childGraphId, config.token),
      nodeIdMap,
      copiedNodeIds,
      durationMs: elapsed()
    };
  } catch {
    return { applied: false, parentGraphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

export async function mergeContextGraph(
  input: MergeContextGraphInput
): Promise<ContextGraphMergeOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const targetGraphId = trimOptionalNonEmpty(input.targetGraphId);
  const sourceGraphId = trimOptionalNonEmpty(input.sourceGraphId);
  if (!config || !targetGraphId || !sourceGraphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(targetGraphId)}/merge`;
    const body: Record<string, unknown> = {
      sourceGraphId,
      ...(input.viewerScopes !== undefined ? { viewerScopes: normalizeScopeList(input.viewerScopes) } : {})
    };
    const response = requireAcceptedJson(await postJson(config, path, body, config.timeoutMs, input.signal));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, targetGraphId, sourceGraphId, fallbackReason, durationMs: elapsed() };
    }
    const payload = Array.isArray(response.body.addedNodes)
      ? response.body
      : plainObjectOrUndefined(response.body.data) ?? response.body;
    const addedNodes = parseContextGraphNodeArray(payload.addedNodes, targetGraphId, config.token);
    if (!addedNodes) {
      return { applied: false, targetGraphId, sourceGraphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    }
    const skippedNodeIds = readStringArray(payload.skippedNodeIds, config.token);
    const conflicts = parseContextGraphEdgeArray(payload.conflicts ?? payload.conflictEdges, targetGraphId, config.token);
    const addedEdges = parseContextGraphEdgeArray(payload.addedEdges, targetGraphId, config.token);
    const mergedNodeIds = Array.isArray(payload.mergedNodeIds)
      ? readStringArray(payload.mergedNodeIds, config.token)
      : addedNodes.map((node) => node.id);
    return {
      applied: true,
      targetGraphId,
      sourceGraphId,
      addedNodes,
      mergedNodeIds,
      skippedNodeIds,
      conflicts,
      addedEdges,
      durationMs: elapsed()
    };
  } catch {
    return { applied: false, targetGraphId, sourceGraphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}

function parseKnowledgeBundleItem(raw: unknown, token?: string): ContextGraphKnowledgeBundleItem | null {
  if (!isPlainObject(raw)) return null;
  const nodeId = typeof raw.nodeId === 'string' ? raw.nodeId : typeof raw.id === 'string' ? raw.id : null;
  if (!nodeId || typeof raw.content !== 'string') return null;
  return {
    nodeId: redactPreviewToken(nodeId, token),
    content: redactPreviewToken(raw.content, token),
    summary: typeof raw.summary === 'string' ? redactPreviewToken(raw.summary, token) : '',
    kind: enumOrDefault(raw.kind, CONTEXT_GRAPH_NODE_KINDS, 'fact'),
    authorId: redactNullableString(raw.authorId, token),
    authority: enumOrDefault(raw.authority, CONTEXT_GRAPH_NODE_AUTHORITIES, 'agent_proposal'),
    evidenceRefs: parseEvidenceRefs(raw.evidenceRefs, token),
    dependsOn: readStringArray(raw.dependsOn, token),
    validFrom: redactPreviewToken(stringOrDefault(raw.validFrom), token)
  };
}

function parseKnowledgeBundleItems(raw: unknown, token?: string): ContextGraphKnowledgeBundleItem[] | null {
  if (!Array.isArray(raw)) return null;
  const items: ContextGraphKnowledgeBundleItem[] = [];
  for (const item of raw) {
    const parsed = parseKnowledgeBundleItem(item, token);
    if (!parsed) return null;
    items.push(parsed);
  }
  return items;
}

function buildKnowledgeBundleRequestBody(input: ExportContextGraphKnowledgeBundleInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.viewerScopes !== undefined) body.viewerScopes = normalizeScopeList(input.viewerScopes);
  if (input.kinds !== undefined) body.kinds = [...input.kinds];
  if (input.minAuthority !== undefined) body.minAuthority = input.minAuthority;
  return body;
}

function parseKnowledgeBundlePayload(
  body: Record<string, unknown>,
  fallbackGraphId: string,
  token?: string
): { graphId: string; generatedAt: string; items: ContextGraphKnowledgeBundleItem[]; markdown: string } | null {
  const payload = Array.isArray(body.items) ? body : plainObjectOrUndefined(body.data) ?? body;
  const items = parseKnowledgeBundleItems(payload.items, token);
  const rawMarkdown = typeof payload.markdown === 'string'
    ? payload.markdown
    : typeof payload.summary === 'string'
      ? payload.summary
      : null;
  if (!items || rawMarkdown === null) return null;
  return {
    graphId: redactPreviewToken(stringOrDefault(payload.graphId, fallbackGraphId), token),
    generatedAt: redactPreviewToken(stringOrDefault(payload.generatedAt), token),
    items,
    markdown: redactPreviewToken(rawMarkdown, token)
  };
}

export async function exportContextGraphKnowledgeBundle(
  input: ExportContextGraphKnowledgeBundleInput
): Promise<ContextGraphKnowledgeBundleOutcome | null> {
  const config = resolveContextGraphConfig(input.env, input.timeoutMs);
  const graphId = trimOptionalNonEmpty(input.graphId);
  if (!config || !graphId) return null;

  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  try {
    const path = `/v1/graphs/${encodeURIComponent(graphId)}/knowledge-bundle`;
    const response = requireAcceptedJson(await postJson(
      config, path, buildKnowledgeBundleRequestBody(input), config.timeoutMs, input.signal
    ));
    if (!response.ok) {
      const fallbackReason = response.statusCode === 404 ? 'graph_not_found' : response.reason;
      return { applied: false, graphId, fallbackReason, durationMs: elapsed() };
    }
    const parsed = parseKnowledgeBundlePayload(response.body, graphId, config.token);
    if (!parsed) return { applied: false, graphId, fallbackReason: 'invalid_response', durationMs: elapsed() };
    return { applied: true, ...parsed, durationMs: elapsed() };
  } catch {
    return { applied: false, graphId, fallbackReason: 'unexpected_error', durationMs: elapsed() };
  }
}
