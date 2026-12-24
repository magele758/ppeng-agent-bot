/**
 * Agent-facing IM/BBS/thread channel tools (`im_*`).
 *
 * Security invariants enforced by every tool:
 * - Participant identity is bound from the active RunContext (or trusted resolver),
 *   never from tool arguments or `session.metadata.userId`.
 * - Only active `'bot'` or `'agent'` channel participants may invoke these tools;
 *   `'human'` and `'external'` identities are rejected.
 * - `provenance`, `causal`, and `senderKind` cannot be spoofed by callers.
 * - Peer/external event bodies are fenced identically to `context-mount.ts`.
 * - Write tools (`im_post_event`, `im_write_memory`, `im_resolve_topic`, `im_mark_read`,
 *   and `im_read_events` with `markRead: true`) fail closed in `plan` permission mode
 *   (from session metadata or `RAW_AGENT_PERMISSION_MODE`) and writes fail closed for
 *   `'observer'` members.
 */

import type { DatabaseSync } from 'node:sqlite';
import { resolvePermissionMode } from '../approval/permission-mode.js';
import { AppError, AuthorizationError, ConflictError, ValidationError } from '../errors.js';
import {
  createImChannelService,
  getImEventBus,
  ImCausalGuardError,
  ImChannelService,
  type ImEventBus
} from '../im/index.js';
import type {
  ImCausalEnvelope,
  ImChannelKind,
  ImChannelRecord,
  ImEventInput,
  ImEventKind,
  ImEventPage,
  ImEventRecord,
  ImEventVisibility,
  ImEvidenceRef,
  ImParticipantRecord,
  ImSharedMemoryInput,
  ImSharedMemoryRecord,
  ImTopicStatus
} from '../im/types.js';
import { channelContextGraphId } from '../session/context-graph-client.js';
import type { RunContext, ToolContract, ToolExecutionResult } from '../types.js';

export const IM_TOOL_NAMES = [
  'im_list_channels',
  'im_read_events',
  'im_post_event',
  'im_read_memories',
  'im_write_memory',
  'im_resolve_topic',
  'im_mark_read'
] as const;

export type ImToolName = (typeof IM_TOOL_NAMES)[number];

export const CLIENT_FORBIDDEN_IM_METADATA_KEYS = [
  'imParticipantId',
  'imParticipantKind',
  'imChannelId',
  'imTriggerEventId',
  'imMembershipEpoch',
  'imCausal',
  'imCausalRootId',
  'imCorrelationId',
  'imHopCount',
  'imMaxHops',
  'imActiveCallStack'
] as const;

/** Drop caller-controlled IM participant, channel-binding, and causal metadata keys from HTTP requests. */
export function stripClientImMetadata(metadata: Record<string, unknown>): void {
  for (const key of CLIENT_FORBIDDEN_IM_METADATA_KEYS) delete metadata[key];
}

export interface ImToolParticipant {
  participantId: string;
  participantKind: 'bot' | 'agent';
}

export interface ImEventPostedContext {
  channel: ImChannelRecord;
  event: ImEventRecord;
  deduped: boolean;
  participantId: string;
}

export interface ImTopicResolvedContext {
  channel: ImChannelRecord;
  previousStatus: ImTopicStatus;
  participantId: string;
  acceptedEventId?: string;
}

export interface ImMemoryUpdatedContext {
  channel: ImChannelRecord;
  memory: ImSharedMemoryRecord;
  participantId: string;
}

export interface ImToolsOptions {
  store?: { db: DatabaseSync };
  db?: DatabaseSync;
  service?: ImChannelService;
  eventBus?: ImEventBus;
  onEventPosted?: (ctx: ImEventPostedContext) => void | Promise<void>;
  onTopicResolved?: (ctx: ImTopicResolvedContext) => void | Promise<void>;
  onMemoryUpdated?: (ctx: ImMemoryUpdatedContext) => void | Promise<void>;
  resolveParticipant?: (context: RunContext) => ImToolParticipant | undefined;
  authorizeChannelAccess?: (ctx: {
    context: RunContext;
    participant: ImToolParticipant;
    channelId: string;
    service: ImChannelService;
  }) => void;
}

export type ImToolsInput =
  | { db: DatabaseSync }
  | DatabaseSync
  | ImChannelService
  | ImToolsOptions
  | undefined;

type AgentOrBotParticipantRecord = ImParticipantRecord & {
  participantKind: 'bot' | 'agent';
};

interface ResolvedImToolEnv {
  service: ImChannelService;
  eventBus: ImEventBus;
  options: ImToolsOptions;
}

const OPTIONS_KEYS = [
  'store',
  'service',
  'eventBus',
  'onEventPosted',
  'onTopicResolved',
  'onMemoryUpdated',
  'resolveParticipant',
  'authorizeChannelAccess'
] as const;

const IDENTITY_ARG_KEYS = [
  'senderId',
  'participantId',
  'viewerParticipantId',
  'authorId'
] as const;

const CAUSAL_ARG_KEYS = [
  'causal',
  'causalRootId',
  'correlationId',
  'hopCount',
  'maxHops',
  'activeCallStack'
] as const;

const MAX_SANITIZE_DEPTH = 16;
const MAX_OWNER_PAGE_ITERATIONS = 256;

const CHANNEL_KINDS = new Set<ImChannelKind>([
  'dm',
  'group',
  'bbs_topic',
  'thread',
  'bot_link'
]);

const TOPIC_STATUSES = new Set<ImTopicStatus>(['open', 'resolved', 'archived']);

const AGENT_POST_EVENT_KINDS = new Set<ImEventKind>([
  'text',
  'artifact_ref',
  'fact_proposal',
  'task_receipt',
  'approval_request',
  'conflict_alert'
]);

const EVENT_VISIBILITIES = new Set<ImEventVisibility>(['public', 'private_receipt']);

const EVIDENCE_REF_KINDS = new Set<ImEvidenceRef['kind']>([
  'eakb_span',
  'im_event',
  'file',
  'url'
]);

const MEMORY_SCOPE_KINDS = new Set<ImSharedMemoryRecord['scopeKind']>([
  'thread',
  'channel',
  'space',
  'global'
]);

const MEMORY_VERIFICATION_STATES = new Set<ImSharedMemoryRecord['verificationState']>([
  'unverified',
  'verified',
  'pinned'
]);

const EVIDENCE_REFS_SCHEMA: Record<string, unknown> = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['eakb_span', 'im_event', 'file', 'url'] },
      ref: { type: 'string' },
      digest: { type: 'string' },
      label: { type: 'string' }
    },
    required: ['kind', 'ref']
  }
};

type ImToolReadEvent = Omit<ImEventRecord, 'idempotencyKey'> & { fenced: boolean };
type ImToolReadMemory = ImSharedMemoryRecord & { fenced: boolean };
type ResolvedWriteMemoryInput = ImSharedMemoryInput & {
  principalId: string;
  scopeId: string;
};

interface VisibleEventPage {
  events: ImEventRecord[];
  nextSeq: number;
  hasMore: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isAgentOrBotKind(value: unknown): value is 'bot' | 'agent' {
  return value === 'bot' || value === 'agent';
}

function setIfDefined<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined
): void {
  if (value !== undefined) target[key] = value;
}

function validateCustomParticipant(resolved: ImToolParticipant): ImToolParticipant {
  const participantId = nonEmptyString(resolved?.participantId);
  if (!participantId || !isAgentOrBotKind(resolved?.participantKind)) {
    throw new AuthorizationError('IM participant identity required');
  }
  return { participantId, participantKind: resolved.participantKind };
}

function assertAllowedMetadataParticipantKind(rawKind: unknown): void {
  if (rawKind != null && !isAgentOrBotKind(rawKind)) {
    throw new AuthorizationError('IM agent tools cannot act as a human or external participant');
  }
}

function resolveMetadataParticipantKind(
  metadata: Record<string, unknown>
): 'bot' | 'agent' {
  assertAllowedMetadataParticipantKind(metadata.imParticipantKind);
  if (isAgentOrBotKind(metadata.imParticipantKind)) return metadata.imParticipantKind;
  return nonEmptyString(metadata.botId) ? 'bot' : 'agent';
}

function resolveMetadataParticipant(
  metadata: Record<string, unknown> | undefined
): ImToolParticipant | undefined {
  if (!metadata) return undefined;
  assertAllowedMetadataParticipantKind(metadata.imParticipantKind);
  const imParticipantId = nonEmptyString(metadata.imParticipantId);
  if (imParticipantId) {
    return {
      participantId: imParticipantId,
      participantKind: resolveMetadataParticipantKind(metadata)
    };
  }
  const botId = nonEmptyString(metadata.botId);
  if (botId) return { participantId: botId, participantKind: 'bot' };
  return undefined;
}

function resolveAgentFallback(context: RunContext): ImToolParticipant | undefined {
  const agentId = nonEmptyString(context.agent?.id) ?? nonEmptyString(context.session?.agentId);
  if (!agentId) return undefined;
  return { participantId: agentId, participantKind: 'agent' };
}

export function resolveImToolParticipant(
  context: RunContext,
  customResolver?: (context: RunContext) => ImToolParticipant | undefined
): ImToolParticipant {
  const custom = customResolver ? customResolver(context) : undefined;
  if (custom !== undefined) return validateCustomParticipant(custom);
  const fromMeta = resolveMetadataParticipant(context.session?.metadata);
  if (fromMeta) return fromMeta;
  const fromAgent = resolveAgentFallback(context);
  if (fromAgent) return fromAgent;
  throw new AuthorizationError('IM participant identity required');
}

function isImToolsOptions(value: Record<string, unknown>): boolean {
  return OPTIONS_KEYS.some((key) => key in value);
}

function isDatabaseSync(value: unknown): value is DatabaseSync {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { prepare?: unknown; exec?: unknown };
  return typeof candidate.prepare === 'function' && typeof candidate.exec === 'function';
}

function isStoreHost(value: unknown): value is { db: DatabaseSync } {
  if (typeof value !== 'object' || value === null) return false;
  return 'db' in value && isDatabaseSync((value as { db?: unknown }).db);
}

function resolveServiceFromOptions(options: ImToolsOptions): ImChannelService | undefined {
  if (options.service) return options.service;
  if (options.store) return createImChannelService(options.store);
  if (options.db) return createImChannelService(options.db);
  return undefined;
}

function resolveOptionsEnv(options: ImToolsOptions): ResolvedImToolEnv | undefined {
  const service = resolveServiceFromOptions(options);
  if (!service) return undefined;
  const eventBus = options.eventBus ?? getImEventBus(options.store ?? service.db);
  return { service, eventBus, options };
}

function resolveDirectInputEnv(input: object): ResolvedImToolEnv | undefined {
  if (isStoreHost(input)) {
    return {
      service: createImChannelService(input),
      eventBus: getImEventBus(input),
      options: {}
    };
  }
  if (isDatabaseSync(input)) {
    const service = createImChannelService(input);
    return { service, eventBus: getImEventBus(service.db), options: {} };
  }
  return undefined;
}

function resolveImToolEnv(input: ImToolsInput): ResolvedImToolEnv | undefined {
  if (!input || typeof input !== 'object') return undefined;
  if (input instanceof ImChannelService) {
    return { service: input, eventBus: getImEventBus(input.db), options: {} };
  }
  if (isImToolsOptions(input as Record<string, unknown>)) {
    return resolveOptionsEnv(input as ImToolsOptions);
  }
  return resolveDirectInputEnv(input);
}

function formatToolError(err: unknown): ToolExecutionResult {
  if (err instanceof AppError) {
    return { ok: false, content: JSON.stringify({ error: err.code, message: err.message }) };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, content: JSON.stringify({ error: 'ERROR', message }) };
}

function okResult(payload: Record<string, unknown>): ToolExecutionResult {
  return { ok: true, content: JSON.stringify(payload) };
}

async function runTool(
  fn: () => Promise<ToolExecutionResult> | ToolExecutionResult
): Promise<ToolExecutionResult> {
  try {
    return await fn();
  } catch (err) {
    return formatToolError(err);
  }
}

async function invokeHookFailOpen<T>(
  hook: ((ctx: T) => void | Promise<void>) | undefined,
  ctx: T
): Promise<void> {
  if (!hook) return;
  try {
    await hook(ctx);
  } catch {
    /* fail-open: committed IM write must still succeed */
  }
}

function assertWritableMode(context: RunContext): void {
  if (resolvePermissionMode(context.session?.metadata, process.env) === 'plan') {
    throw new AppError('PLAN_MODE_READ_ONLY', 'IM write tools are disabled in plan mode', 403);
  }
}

function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (!isPlainObject(raw)) throw new ValidationError('Tool arguments must be an object');
  return raw;
}

function assertClaimedIdentityMatches(value: unknown, expectedId: string): void {
  if (value == null) return;
  if (typeof value !== 'string') throw new AuthorizationError('IM participant identity required');
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === expectedId) return;
  throw new AuthorizationError('IM participant identity required');
}

function isAllowedMemoryPrincipal(trimmed: string, expectedId: string): boolean {
  return trimmed === '' || trimmed === '*' || trimmed === expectedId;
}

function assertMemoryPrincipalArg(value: unknown, expectedId: string): void {
  if (value == null) return;
  if (typeof value !== 'string') {
    throw new AuthorizationError('IM shared memory principal required');
  }
  if (!isAllowedMemoryPrincipal(value.trim(), expectedId)) {
    throw new AuthorizationError('IM shared memory principal required');
  }
}

function assertNoSpoofedIdentity(
  args: Record<string, unknown>,
  expectedId: string,
  allowWildcardPrincipal = false
): void {
  for (const key of IDENTITY_ARG_KEYS) {
    assertClaimedIdentityMatches(args[key], expectedId);
  }
  if (allowWildcardPrincipal) {
    assertMemoryPrincipalArg(args.principalId, expectedId);
    return;
  }
  assertClaimedIdentityMatches(args.principalId, expectedId);
}

function assertNoCausalOverrideArgs(args: Record<string, unknown>): void {
  if (CAUSAL_ARG_KEYS.some((key) => args[key] != null)) {
    throw new AuthorizationError('IM causal envelope is system-controlled');
  }
}

function assertPostEventSystemFields(
  args: Record<string, unknown>,
  memberKind: 'bot' | 'agent'
): void {
  if (args.senderKind != null && args.senderKind !== memberKind) {
    throw new AuthorizationError('IM senderKind cannot be overridden');
  }
  if (args.provenance != null) {
    throw new AuthorizationError('IM provenance is system-controlled');
  }
  assertNoCausalOverrideArgs(args);
}

function assertExpectedMembershipEpoch(
  member: ImParticipantRecord,
  expectedEpoch: number | undefined
): void {
  if (expectedEpoch !== undefined && member.membershipEpoch !== expectedEpoch) {
    throw new ConflictError('MEMBERSHIP_EPOCH_MISMATCH');
  }
}

function isChannelAuthorized(
  env: ResolvedImToolEnv,
  context: RunContext,
  bound: ImToolParticipant,
  channelId: string
): boolean {
  if (!env.options.authorizeChannelAccess) return true;
  try {
    env.options.authorizeChannelAccess({ context, participant: bound, channelId, service: env.service });
    return true;
  } catch {
    return false;
  }
}

function assertBoundParticipant(
  env: ResolvedImToolEnv,
  context: RunContext,
  bound: ImToolParticipant,
  channelId: string,
  options: { requireWrite?: boolean; expectedEpoch?: number } = {}
): { channel: ImChannelRecord; member: AgentOrBotParticipantRecord } {
  const channel = env.service.getChannel(bound.participantId, channelId);
  const member = env.service.assertActiveMember(channel.id, bound.participantId);
  if (!isAgentOrBotKind(member.participantKind)) {
    throw new AuthorizationError('IM agent tools cannot act as a human or external participant');
  }
  env.options.authorizeChannelAccess?.({
    context,
    participant: bound,
    channelId: channel.id,
    service: env.service
  });
  if (options.requireWrite && member.role === 'observer') {
    throw new AuthorizationError('IM channel is read-only');
  }
  assertExpectedMembershipEpoch(member, options.expectedEpoch);
  return { channel, member: member as AgentOrBotParticipantRecord };
}

function assertCanManageChannel(
  channel: ImChannelRecord,
  member: AgentOrBotParticipantRecord
): void {
  const canManage =
    channel.ownerId === member.participantId ||
    member.role === 'owner' ||
    member.role === 'host';
  if (!canManage) {
    throw new AuthorizationError('IM channel management required');
  }
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  const trimmed = nonEmptyString(value);
  if (!trimmed) throw new ValidationError(`${fieldName} is required`);
  return trimmed;
}

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') throw new ValidationError(`${fieldName} must be a string`);
  return value;
}

function optionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${fieldName} must be a string`);
  return value;
}

function optionalTrimmedString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${fieldName} must be a string`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalNonEmptyString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = nonEmptyString(value);
  if (!trimmed) throw new ValidationError(`${fieldName} must be a non-empty string`);
  return trimmed;
}

function optionalPlainObject(
  value: unknown,
  fieldName: string
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new ValidationError(`${fieldName} must be an object`);
  return value;
}

function parseOptionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ValidationError(`${fieldName} must be a boolean`);
  return value;
}

function isIntAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseOptionalIntAtLeast(
  value: unknown,
  min: number,
  message: string
): number | undefined {
  if (value === undefined) return undefined;
  if (!isIntAtLeast(value, min)) throw new ValidationError(message);
  return value;
}

function requireNonNegativeInt(value: unknown, fieldName: string): number {
  if (!isIntAtLeast(value, 0)) {
    throw new ValidationError(`${fieldName} must be a non-negative integer`);
  }
  return value;
}

function parseOptionalEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  label: string
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw new ValidationError(`Invalid ${label}`);
  }
  return value as T;
}

function parsePostEventKind(value: unknown): ImEventKind | undefined {
  if (value === undefined) return undefined;
  if (value === 'kb_pr_submitted') {
    throw new AuthorizationError('kb_pr_submitted events are system-generated');
  }
  if (typeof value !== 'string' || !AGENT_POST_EVENT_KINDS.has(value as ImEventKind)) {
    throw new ValidationError('Invalid event kind');
  }
  return value as ImEventKind;
}

function parseEvidenceRef(item: unknown): ImEvidenceRef {
  if (!isPlainObject(item)) throw new ValidationError('evidenceRefs items must be objects');
  const kind = item.kind;
  if (typeof kind !== 'string' || !EVIDENCE_REF_KINDS.has(kind as ImEvidenceRef['kind'])) {
    throw new ValidationError('Invalid evidenceRef kind');
  }
  const parsed: ImEvidenceRef = {
    kind: kind as ImEvidenceRef['kind'],
    ref: requireNonEmptyString(item.ref, 'evidenceRef.ref')
  };
  setIfDefined(parsed, 'digest', optionalTrimmedString(item.digest, 'evidenceRef.digest'));
  setIfDefined(parsed, 'label', optionalTrimmedString(item.label, 'evidenceRef.label'));
  return parsed;
}

function parseEvidenceRefs(value: unknown): ImEvidenceRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ValidationError('evidenceRefs must be an array');
  return value.map(parseEvidenceRef);
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function stringArrayOrEmpty(value: string[] | undefined): string[] {
  return value ?? [];
}

function firstNonEmptyString(a: unknown, b: unknown): string | undefined {
  return nonEmptyString(a) ?? nonEmptyString(b);
}

function parseCausalHopCount(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (!isIntAtLeast(value, 0)) {
    throw new ImCausalGuardError('CAUSAL_INVALID', 'CAUSAL_INVALID');
  }
  return value;
}

function parseCausalMaxHops(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ImCausalGuardError('CAUSAL_INVALID', 'CAUSAL_INVALID');
  }
  return value;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a !== undefined && b !== undefined) return Math.min(a, b);
  return a ?? b;
}

function mergeCausalHopCount(nested: unknown, flat: unknown): number | undefined {
  const a = parseCausalHopCount(nested);
  const b = parseCausalHopCount(flat);
  if (a !== undefined && b !== undefined) return Math.max(a, b);
  return a ?? b;
}

function mergeCausalMaxHops(nested: unknown, flat: unknown): number | undefined {
  const merged = minDefined(parseCausalMaxHops(nested), parseCausalMaxHops(flat));
  if (merged !== undefined && merged < 1) {
    throw new ImCausalGuardError('HOP_LIMIT', 'HOP_LIMIT');
  }
  return merged;
}

function mergeCausalCallStack(nested: unknown, flat: unknown): string[] | undefined {
  const a = optionalStringArray(nested);
  const b = optionalStringArray(flat);
  if (!a && !b) return undefined;
  return [...new Set([...stringArrayOrEmpty(a), ...stringArrayOrEmpty(b)])];
}

function readTrustedCausalEnvelope(context: RunContext): Partial<ImCausalEnvelope> | undefined {
  const meta = context.session?.metadata;
  if (!meta) return undefined;
  const nested = isPlainObject(meta.imCausal) ? meta.imCausal : undefined;
  const causal: Partial<ImCausalEnvelope> = {};
  setIfDefined(causal, 'causalRootId', firstNonEmptyString(nested?.causalRootId, meta.imCausalRootId));
  setIfDefined(causal, 'correlationId', firstNonEmptyString(nested?.correlationId, meta.imCorrelationId));
  setIfDefined(causal, 'hopCount', mergeCausalHopCount(nested?.hopCount, meta.imHopCount));
  setIfDefined(causal, 'maxHops', mergeCausalMaxHops(nested?.maxHops, meta.imMaxHops));
  setIfDefined(causal, 'activeCallStack', mergeCausalCallStack(nested?.activeCallStack, meta.imActiveCallStack));
  return Object.keys(causal).length > 0 ? causal : undefined;
}

function neutralizeDelimiters(text: string): string {
  return text.replace(/[«»]/g, (char) => (char === '«' ? '‹' : '›'));
}

function safeText(value: unknown): string {
  return neutralizeDelimiters(String(value ?? ''))
    .replace(/\r?\n/g, '\n')
    .trim();
}

function safeHeaderToken(value: unknown): string {
  return neutralizeDelimiters(String(value ?? ''))
    .replace(/[\r\n]+/g, '')
    .trim();
}

function isDirectHumanEvent(event: ImEventRecord): boolean {
  return (
    event.senderKind === 'human' &&
    event.provenance?.authority === 'human_direct' &&
    !event.provenance?.mustFenceAsData
  );
}

function sanitizeUntrustedObject(
  record: Record<string, unknown>,
  depth: number
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    out[neutralizeDelimiters(key)] = sanitizeUntrustedValue(val, depth + 1);
  }
  return out;
}

function sanitizeUntrustedContainer(value: unknown, depth: number): unknown {
  if (depth >= MAX_SANITIZE_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUntrustedValue(item, depth + 1));
  }
  if (isPlainObject(value)) return sanitizeUntrustedObject(value, depth);
  return value;
}

function sanitizeUntrustedValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return neutralizeDelimiters(value);
  if (value === null || typeof value !== 'object') return value;
  return sanitizeUntrustedContainer(value, depth);
}

function sanitizeEvidenceRef(ref: ImEvidenceRef): ImEvidenceRef {
  const sanitized: ImEvidenceRef = {
    kind: ref.kind,
    ref: neutralizeDelimiters(String(ref.ref ?? ''))
  };
  if (ref.digest !== undefined) sanitized.digest = neutralizeDelimiters(String(ref.digest));
  if (ref.label !== undefined) sanitized.label = neutralizeDelimiters(String(ref.label));
  return sanitized;
}

function sanitizeEvidenceRefs(refs: ImEvidenceRef[] | undefined): ImEvidenceRef[] {
  if (!Array.isArray(refs)) return [];
  return refs.map(sanitizeEvidenceRef);
}

function stripIdempotencyKey(event: ImEventRecord): Omit<ImEventRecord, 'idempotencyKey'> {
  const { idempotencyKey: _omitted, ...rest } = event;
  return rest;
}

function formatEventTaintHeader(event: ImEventRecord): string {
  const flags = Array.isArray(event.provenance?.taintFlags) ? event.provenance.taintFlags : [];
  return safeHeaderToken(flags.join(','));
}

function buildFencedEventContent(
  rawBody: string,
  sanitizedStructuredData: Record<string, unknown>
): string {
  const body = safeText(rawBody);
  if (body) return body;
  return Object.keys(sanitizedStructuredData).length > 0
    ? JSON.stringify(sanitizedStructuredData)
    : '';
}

function fenceEventForTool(event: ImEventRecord): ImToolReadEvent {
  const base = stripIdempotencyKey(event);
  if (isDirectHumanEvent(event)) {
    return { ...base, fenced: false };
  }
  const structuredData = sanitizeUntrustedObject(
    isPlainObject(base.structuredData) ? base.structuredData : {},
    0
  );
  const authority = safeHeaderToken(event.provenance?.authority);
  const taint = formatEventTaintHeader(event);
  const content = buildFencedEventContent(base.body, structuredData);
  const fencedEvent: ImToolReadEvent = {
    ...base,
    body: `«peer-event authority=${authority} taint=${taint}»${content}«end peer-event»`,
    structuredData,
    evidenceRefs: sanitizeEvidenceRefs(base.evidenceRefs),
    fenced: true
  };
  if (base.replyToEventId !== undefined) {
    fencedEvent.replyToEventId = neutralizeDelimiters(base.replyToEventId);
  }
  return fencedEvent;
}

function formatMemoryForTool(
  memory: ImSharedMemoryRecord,
  participantId: string
): ImToolReadMemory {
  const evidenceRefs = sanitizeEvidenceRefs(memory.evidenceRefs);
  if (memory.verificationState === 'unverified' && memory.authorId !== participantId) {
    const author = safeHeaderToken(memory.authorId);
    const state = safeHeaderToken(memory.verificationState);
    const value = safeText(memory.value);
    return {
      ...memory,
      value: `«peer-memory author=${author} state=${state}»${value}«end peer-memory»`,
      evidenceRefs,
      fenced: true
    };
  }
  return { ...memory, evidenceRefs, fenced: false };
}

function readFormattedMemories(
  service: ImChannelService,
  participantId: string,
  channelId: string
): ImToolReadMemory[] {
  return service
    .listVisibleMemories(participantId, participantId, channelId)
    .map((memory) => formatMemoryForTool(memory, participantId));
}

function isEventVisibleToParticipant(event: ImEventRecord, participantId: string): boolean {
  return event.visibility !== 'private_receipt' || event.senderId === participantId;
}

function findActiveAgentMember(
  service: ImChannelService,
  channelId: string,
  participantId: string
): AgentOrBotParticipantRecord | undefined {
  const member = service
    .listParticipants(participantId, channelId)
    .find((item) => item.participantId === participantId);
  if (!member?.active || !isAgentOrBotKind(member.participantKind)) return undefined;
  return member as AgentOrBotParticipantRecord;
}

function enrichChannelForAgent(
  service: ImChannelService,
  channel: ImChannelRecord,
  participantId: string
): Record<string, unknown> | undefined {
  const member = findActiveAgentMember(service, channel.id, participantId);
  if (!member) return undefined;
  return {
    ...channel,
    contextGraphId: channelContextGraphId(channel.id),
    membership: {
      role: member.role,
      participantKind: member.participantKind,
      membershipEpoch: member.membershipEpoch,
      lastReadSeq: member.lastReadSeq,
      mutePolicy: member.mutePolicy
    }
  };
}

function parseListChannelFilters(args: Record<string, unknown>): {
  kind?: ImChannelKind;
  spaceId?: string;
  topicStatus?: ImTopicStatus;
  parentChannelId?: string;
} {
  const filters: {
    kind?: ImChannelKind;
    spaceId?: string;
    topicStatus?: ImTopicStatus;
    parentChannelId?: string;
  } = {};
  setIfDefined(filters, 'kind', parseOptionalEnum(args.kind, CHANNEL_KINDS, 'channel kind'));
  setIfDefined(filters, 'spaceId', optionalTrimmedString(args.spaceId, 'spaceId'));
  setIfDefined(filters, 'topicStatus', parseOptionalEnum(args.topicStatus, TOPIC_STATUSES, 'topicStatus'));
  setIfDefined(filters, 'parentChannelId', optionalTrimmedString(args.parentChannelId, 'parentChannelId'));
  return filters;
}

function parseReadLimit(value: unknown): number {
  if (value === undefined) return 50;
  if (!isIntInRange(value, 1, 200)) {
    throw new ValidationError('limit must be an integer between 1 and 200');
  }
  return value;
}

function resolveReadAfterSeq(args: Record<string, unknown>, memberLastReadSeq: number): number {
  const explicit = parseOptionalIntAtLeast(
    args.afterSeq,
    0,
    'afterSeq must be a non-negative integer'
  );
  const sinceLastRead = parseOptionalBoolean(args.sinceLastRead, 'sinceLastRead');
  if (explicit !== undefined) return explicit;
  return sinceLastRead ? memberLastReadSeq : 0;
}

function pageEventsNextSeq(events: ImEventRecord[], afterSeq: number): number {
  return events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
}

function shouldStopOwnerPageScan(page: ImEventPage, cursor: number): boolean {
  return !page.hasMore || page.events.length === 0 || page.nextSeq <= cursor;
}

function buildVisibleEventPage(
  visible: ImEventRecord[],
  limit: number,
  afterSeq: number,
  lastHasMore: boolean
): VisibleEventPage {
  const events = visible.slice(0, limit);
  return {
    events,
    nextSeq: pageEventsNextSeq(events, afterSeq),
    hasMore: visible.length > limit || lastHasMore
  };
}

function readOwnerVisibleEventsPage(
  service: ImChannelService,
  participantId: string,
  channelId: string,
  afterSeq: number,
  beforeSeq: number | undefined,
  limit: number
): VisibleEventPage {
  const visible: ImEventRecord[] = [];
  const batchLimit = Math.min(500, Math.max(limit + 1, 50));
  let cursor = afterSeq;
  let lastHasMore = false;
  for (let i = 0; i < MAX_OWNER_PAGE_ITERATIONS && visible.length < limit + 1; i += 1) {
    const page = service.listEventsPage(participantId, channelId, {
      afterSeq: cursor,
      beforeSeq,
      limit: batchLimit,
      viewerParticipantId: participantId
    });
    visible.push(...page.events.filter((ev) => isEventVisibleToParticipant(ev, participantId)));
    lastHasMore = page.hasMore;
    if (shouldStopOwnerPageScan(page, cursor)) break;
    cursor = page.nextSeq;
  }
  return buildVisibleEventPage(visible, limit, afterSeq, lastHasMore);
}

function readVisibleEventsPage(
  service: ImChannelService,
  channel: ImChannelRecord,
  participantId: string,
  afterSeq: number,
  beforeSeq: number | undefined,
  limit: number
): VisibleEventPage {
  if (channel.ownerId === participantId) {
    return readOwnerVisibleEventsPage(service, participantId, channel.id, afterSeq, beforeSeq, limit);
  }
  const page = service.listEventsPage(participantId, channel.id, {
    afterSeq,
    beforeSeq,
    limit,
    viewerParticipantId: participantId
  });
  const events = page.events.filter((ev) => isEventVisibleToParticipant(ev, participantId));
  return {
    events,
    nextSeq: pageEventsNextSeq(events, afterSeq),
    hasMore: page.hasMore
  };
}

function maybeAdvanceReadCursor(
  service: ImChannelService,
  participantId: string,
  channelId: string,
  currentLastReadSeq: number,
  events: ImEventRecord[],
  markRead: boolean
): number {
  if (!markRead || events.length === 0) return currentLastReadSeq;
  const maxEventSeq = events[events.length - 1]!.seq;
  if (maxEventSeq <= currentLastReadSeq) return currentLastReadSeq;
  return service.markRead(participantId, channelId, participantId, maxEventSeq).lastReadSeq;
}

function assertValidMemoryScopeChannel(
  scopeKind: ImSharedMemoryRecord['scopeKind'],
  channel: ImChannelRecord
): void {
  if (scopeKind === 'thread' && channel.kind !== 'thread') {
    throw new ValidationError('thread memories require a thread channel');
  }
  if (scopeKind === 'space' && !channel.spaceId) {
    throw new ValidationError('space memories require a channel space');
  }
}

function deriveMemoryScopeId(
  scopeKind: ImSharedMemoryRecord['scopeKind'],
  channel: ImChannelRecord
): string {
  assertValidMemoryScopeChannel(scopeKind, channel);
  if (scopeKind === 'global') return '';
  if (scopeKind === 'space') return channel.spaceId!;
  return channel.id;
}

function resolveMemoryScopeId(
  scopeKind: ImSharedMemoryRecord['scopeKind'],
  channel: ImChannelRecord,
  requested: unknown
): string {
  const derived = deriveMemoryScopeId(scopeKind, channel);
  if (requested == null || requested === '') return derived;
  if (typeof requested !== 'string') throw new ValidationError('scopeId must be a string');
  if (requested.trim() === derived) return derived;
  throw new AuthorizationError('IM shared memory scope required');
}

function assertSourceChannelMatches(value: unknown, channelId: string): void {
  if (value == null) return;
  const trimmed = optionalTrimmedString(value, 'sourceChannelId');
  if (trimmed && trimmed !== channelId) {
    throw new AuthorizationError('IM shared memory sourceChannelId must match channelId');
  }
}

function assertMemoryPrincipalNotContradictory(
  requested: string | undefined,
  shared: boolean | undefined
): void {
  if (requested === '*' && shared === false) {
    throw new ValidationError('shared=false conflicts with principalId=*');
  }
}

function resolveMemoryPrincipalId(args: Record<string, unknown>, participantId: string): string {
  const shared = parseOptionalBoolean(args.shared, 'shared');
  const requested = nonEmptyString(args.principalId);
  assertMemoryPrincipalNotContradictory(requested, shared);
  if (requested === '*') return '*';
  if (requested) return participantId;
  return shared === false ? participantId : '*';
}

function parseAgentMemoryVerificationState(
  value: unknown
): ImSharedMemoryRecord['verificationState'] {
  const parsed =
    parseOptionalEnum(value, MEMORY_VERIFICATION_STATES, 'verificationState') ?? 'unverified';
  if (parsed !== 'unverified') {
    throw new AuthorizationError('IM agent tools cannot mark shared memory as verified or pinned');
  }
  return parsed;
}

function assertMemoryOverwriteAllowed(
  service: ImChannelService,
  input: ResolvedWriteMemoryInput,
  participantId: string
): void {
  const row = service.db
    .prepare(
      'SELECT verification_state, author_id FROM im_shared_memories WHERE principal_id=? AND scope_kind=? AND scope_id=? AND mem_key=?'
    )
    .get(input.principalId, input.scopeKind, input.scopeId, input.key) as
    | { verification_state?: unknown; author_id?: unknown }
    | undefined;
  if (!row) return;
  if (String(row.verification_state) !== 'unverified' && String(row.author_id) !== participantId) {
    throw new AuthorizationError('Cannot overwrite verified or pinned shared memory');
  }
}

function assertPostEventHasContent(
  body: string | undefined,
  structuredData: Record<string, unknown> | undefined
): void {
  const hasBody = Boolean(nonEmptyString(body));
  const hasStructured = Boolean(structuredData && Object.keys(structuredData).length > 0);
  if (!hasBody && !hasStructured) {
    throw new ValidationError('event body or non-empty structuredData is required');
  }
}

function isReplyRowVisible(
  row: { channel_id?: unknown; visibility?: unknown; sender_id?: unknown } | undefined,
  channelId: string,
  participantId: string
): boolean {
  if (!row || String(row.channel_id) !== channelId) return false;
  return String(row.visibility) !== 'private_receipt' || String(row.sender_id) === participantId;
}

function assertReplyToEventValid(
  service: ImChannelService,
  channelId: string,
  participantId: string,
  replyToEventId: string | undefined
): void {
  if (replyToEventId === undefined) return;
  const row = service.db
    .prepare('SELECT channel_id, visibility, sender_id FROM im_events WHERE id = ?')
    .get(replyToEventId) as
    | { channel_id?: unknown; visibility?: unknown; sender_id?: unknown }
    | undefined;
  if (!isReplyRowVisible(row, channelId, participantId)) {
    throw new ValidationError('replyToEventId must reference a visible event in this channel');
  }
}

function assertAcceptedEventValid(
  service: ImChannelService,
  channel: ImChannelRecord,
  acceptedEventId: string | undefined
): void {
  if (acceptedEventId === undefined) return;
  const row = service.db
    .prepare('SELECT channel_id, visibility FROM im_events WHERE id = ?')
    .get(acceptedEventId) as { channel_id?: unknown; visibility?: unknown } | undefined;
  if (!row || String(row.channel_id) !== channel.id) {
    throw new ValidationError('acceptedEventId must belong to the channel');
  }
  if (String(row.visibility) === 'private_receipt') {
    throw new ValidationError('acceptedEventId must reference a public event');
  }
}

function buildPostEventInput(
  args: Record<string, unknown>,
  bound: ImToolParticipant,
  memberKind: 'bot' | 'agent',
  expectedEpoch: number | undefined,
  causal: Partial<ImCausalEnvelope> | undefined
): ImEventInput {
  const body = optionalString(args.body, 'body');
  const structuredData = optionalPlainObject(args.structuredData, 'structuredData');
  assertPostEventHasContent(body, structuredData);
  const input: ImEventInput = {
    senderId: bound.participantId,
    senderKind: memberKind
  };
  setIfDefined(input, 'kind', parsePostEventKind(args.kind));
  setIfDefined(
    input,
    'visibility',
    parseOptionalEnum(args.visibility, EVENT_VISIBILITIES, 'event visibility')
  );
  setIfDefined(input, 'body', body);
  setIfDefined(
    input,
    'replyToEventId',
    parseOptionalNonEmptyString(args.replyToEventId, 'replyToEventId')
  );
  const idempotencyKey = optionalTrimmedString(args.idempotencyKey, 'idempotencyKey');
  if (idempotencyKey?.startsWith('imbot:')) {
    throw new ValidationError('idempotencyKey prefix imbot: is reserved');
  }
  setIfDefined(input, 'idempotencyKey', idempotencyKey);
  setIfDefined(input, 'structuredData', structuredData);
  setIfDefined(input, 'evidenceRefs', parseEvidenceRefs(args.evidenceRefs));
  setIfDefined(input, 'expectedEpoch', expectedEpoch);
  setIfDefined(input, 'causal', causal);
  return input;
}

function buildWriteMemoryInput(
  args: Record<string, unknown>,
  channel: ImChannelRecord,
  participantId: string
): ResolvedWriteMemoryInput {
  const scopeKind = parseOptionalEnum(args.scopeKind, MEMORY_SCOPE_KINDS, 'shared memory scope') ?? 'channel';
  const principalId = resolveMemoryPrincipalId(args, participantId);
  if (scopeKind === 'global' && principalId === '*') {
    throw new AuthorizationError('IM agent tools cannot write shared global memories');
  }
  const verificationState = parseAgentMemoryVerificationState(args.verificationState);
  const input: ResolvedWriteMemoryInput = {
    principalId,
    scopeKind,
    scopeId: resolveMemoryScopeId(scopeKind, channel, args.scopeId),
    key: requireNonEmptyString(args.key, 'key'),
    value: requireString(args.value, 'value'),
    verificationState,
    sourceChannelId: channel.id,
    authorId: participantId
  };
  setIfDefined(
    input,
    'sourceEventSeq',
    parseOptionalIntAtLeast(args.sourceEventSeq, 1, 'sourceEventSeq must be a positive integer')
  );
  setIfDefined(input, 'evidenceRefs', parseEvidenceRefs(args.evidenceRefs));
  return input;
}

function shouldNotifyTopicResolved(
  previousStatus: ImTopicStatus,
  acceptedEventId: string | undefined,
  previousAcceptedEventId: string | undefined
): boolean {
  if (previousStatus !== 'resolved') return true;
  return Boolean(acceptedEventId && acceptedEventId !== previousAcceptedEventId);
}

function createListChannelsTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_list_channels',
    description: 'List active IM/BBS/thread channels visible to the bound bot or agent participant.',
    access: 'read',
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    effectClass: 'read',
    replay: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['dm', 'group', 'bbs_topic', 'thread', 'bot_link'] },
        spaceId: { type: 'string' },
        topicStatus: { type: 'string', enum: ['open', 'resolved', 'archived'] },
        parentChannelId: { type: 'string' }
      }
    },
    execute: (context, rawArgs) =>
      runTool(() => {
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const filters = parseListChannelFilters(args);
        const rawChannels = env.service.listChannels(bound.participantId, filters);
        const channels = rawChannels
          .filter((ch) => isChannelAuthorized(env, context, bound, ch.id))
          .map((ch) => enrichChannelForAgent(env.service, ch, bound.participantId))
          .filter((item): item is Record<string, unknown> => item !== undefined);
        return okResult({ participantId: bound.participantId, channels });
      })
  };
}

function createReadEventsTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_read_events',
    description: 'Read paginated events from an IM channel with peer/external content fencing.',
    access: 'read',
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    effectClass: 'read',
    replay: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        afterSeq: { type: 'integer', minimum: 0 },
        beforeSeq: { type: 'integer', minimum: 1 },
        sinceLastRead: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        markRead: { type: 'boolean' },
        includeMemories: { type: 'boolean' }
      },
      required: ['channelId']
    },
    execute: (context, rawArgs) =>
      runTool(() => {
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const { channel, member } = assertBoundParticipant(env, context, bound, channelId);
        const afterSeq = resolveReadAfterSeq(args, member.lastReadSeq);
        const beforeSeq = parseOptionalIntAtLeast(
          args.beforeSeq,
          1,
          'beforeSeq must be a positive integer'
        );
        const limit = parseReadLimit(args.limit);
        const markRead = parseOptionalBoolean(args.markRead, 'markRead') === true;
        if (markRead) assertWritableMode(context);
        const includeMemories = parseOptionalBoolean(args.includeMemories, 'includeMemories') === true;
        const page = readVisibleEventsPage(
          env.service,
          channel,
          bound.participantId,
          afterSeq,
          beforeSeq,
          limit
        );
        const events = page.events.map(fenceEventForTool);
        const lastReadSeq = maybeAdvanceReadCursor(
          env.service,
          bound.participantId,
          channel.id,
          member.lastReadSeq,
          page.events,
          markRead
        );
        const payload: Record<string, unknown> = {
          channelId: channel.id,
          participantId: bound.participantId,
          events,
          nextSeq: page.nextSeq,
          hasMore: page.hasMore,
          lastReadSeq
        };
        if (includeMemories) {
          payload.memories = readFormattedMemories(env.service, bound.participantId, channel.id);
        }
        return okResult(payload);
      })
  };
}

function createPostEventTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_post_event',
    description: 'Post a new event to an IM/BBS/thread channel as the bound bot or agent participant.',
    access: 'edit',
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    ptc: { kind: 'write' },
    effectClass: 'internal',
    replay: 'unsafe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        body: { type: 'string' },
        kind: {
          type: 'string',
          enum: [
            'text',
            'artifact_ref',
            'fact_proposal',
            'task_receipt',
            'approval_request',
            'conflict_alert'
          ]
        },
        visibility: { type: 'string', enum: ['public', 'private_receipt'] },
        replyToEventId: { type: 'string' },
        idempotencyKey: { type: 'string' },
        structuredData: { type: 'object' },
        evidenceRefs: EVIDENCE_REFS_SCHEMA,
        expectedEpoch: { type: 'integer', minimum: 1 }
      },
      required: ['channelId']
    },
    execute: (context, rawArgs) =>
      runTool(async () => {
        assertWritableMode(context);
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const expectedEpoch = parseOptionalIntAtLeast(
          args.expectedEpoch,
          1,
          'expectedEpoch must be a positive integer'
        );
        const { channel, member } = assertBoundParticipant(env, context, bound, channelId, {
          requireWrite: true,
          expectedEpoch
        });
        assertPostEventSystemFields(args, member.participantKind);
        const causal = readTrustedCausalEnvelope(context);
        const input = buildPostEventInput(args, bound, member.participantKind, expectedEpoch, causal);
        assertReplyToEventValid(env.service, channel.id, bound.participantId, input.replyToEventId);
        const result = env.service.postEvent(bound.participantId, channel.id, input);
        if (!result.deduped) {
          env.eventBus.emit({ type: 'im_event', channelId: channel.id, event: result.event });
          await invokeHookFailOpen(env.options.onEventPosted, {
            channel,
            event: result.event,
            deduped: result.deduped,
            participantId: bound.participantId
          });
        }
        return okResult({
          channelId: channel.id,
          participantId: bound.participantId,
          event: result.event,
          deduped: result.deduped
        });
      })
  };
}

function createReadMemoriesTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_read_memories',
    description: 'Read shared memories visible to the bound participant in an IM channel.',
    access: 'read',
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    effectClass: 'read',
    replay: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' }
      },
      required: ['channelId']
    },
    execute: (context, rawArgs) =>
      runTool(() => {
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const { channel } = assertBoundParticipant(env, context, bound, channelId);
        const memories = readFormattedMemories(env.service, bound.participantId, channel.id);
        return okResult({
          channelId: channel.id,
          participantId: bound.participantId,
          memories
        });
      })
  };
}

function createWriteMemoryTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_write_memory',
    description: 'Upsert a scoped shared or private memory anchored to an IM channel.',
    access: 'edit',
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    ptc: { kind: 'write' },
    effectClass: 'internal',
    replay: 'unsafe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        key: { type: 'string' },
        value: { type: 'string' },
        scopeKind: { type: 'string', enum: ['thread', 'channel', 'space', 'global'] },
        scopeId: { type: 'string' },
        shared: { type: 'boolean' },
        verificationState: { type: 'string', enum: ['unverified'] },
        sourceEventSeq: { type: 'integer', minimum: 1 },
        evidenceRefs: EVIDENCE_REFS_SCHEMA
      },
      required: ['channelId', 'key', 'value']
    },
    execute: (context, rawArgs) =>
      runTool(async () => {
        assertWritableMode(context);
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId, true);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const { channel } = assertBoundParticipant(env, context, bound, channelId, {
          requireWrite: true
        });
        assertSourceChannelMatches(args.sourceChannelId, channel.id);
        const input = buildWriteMemoryInput(args, channel, bound.participantId);
        assertMemoryOverwriteAllowed(env.service, input, bound.participantId);
        const memory = env.service.upsertSharedMemory(bound.participantId, input);
        env.eventBus.emit({ type: 'im_memory_updated', channelId: channel.id, memory });
        await invokeHookFailOpen(env.options.onMemoryUpdated, {
          channel,
          memory,
          participantId: bound.participantId
        });
        return okResult({
          channelId: channel.id,
          participantId: bound.participantId,
          memory
        });
      })
  };
}

function createResolveTopicTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_resolve_topic',
    description: 'Mark an IM/BBS topic channel as resolved, optionally recording an accepted event.',
    access: 'edit',
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    ptc: { kind: 'write' },
    effectClass: 'internal',
    replay: 'unsafe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        acceptedEventId: { type: 'string' }
      },
      required: ['channelId']
    },
    execute: (context, rawArgs) =>
      runTool(async () => {
        assertWritableMode(context);
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const { channel, member } = assertBoundParticipant(env, context, bound, channelId, {
          requireWrite: true
        });
        assertCanManageChannel(channel, member);
        if (channel.topicStatus === 'archived') {
          throw new ValidationError('Archived channel cannot be resolved');
        }
        const previousStatus = channel.topicStatus;
        const previousAcceptedEventId = channel.acceptedEventId;
        const acceptedEventId = parseOptionalNonEmptyString(args.acceptedEventId, 'acceptedEventId');
        assertAcceptedEventValid(env.service, channel, acceptedEventId);
        const patch: Partial<ImChannelRecord> & { resolve: boolean } = { resolve: true };
        setIfDefined(patch, 'acceptedEventId', acceptedEventId);
        const updated = env.service.updateChannel(bound.participantId, channel.id, patch);
        const channelWithGraph = { ...updated, contextGraphId: channelContextGraphId(updated.id) };
        env.eventBus.emit({
          type: 'im_channel_updated',
          channelId: channel.id,
          channel: channelWithGraph
        });
        if (shouldNotifyTopicResolved(previousStatus, acceptedEventId, previousAcceptedEventId)) {
          const hookCtx: ImTopicResolvedContext = {
            channel: updated,
            previousStatus,
            participantId: bound.participantId
          };
          setIfDefined(hookCtx, 'acceptedEventId', updated.acceptedEventId);
          await invokeHookFailOpen(env.options.onTopicResolved, hookCtx);
        }
        return okResult({
          channelId: channel.id,
          participantId: bound.participantId,
          channel: channelWithGraph,
          previousStatus,
          alreadyResolved: previousStatus === 'resolved'
        });
      })
  };
}

function clampLastReadSeq(service: ImChannelService, channelId: string, requested: number): number {
  const row = service.db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM im_events WHERE channel_id = ?')
    .get(channelId) as { max_seq?: number } | undefined;
  const maxSeq = typeof row?.max_seq === 'number' && Number.isFinite(row.max_seq) ? row.max_seq : 0;
  return Math.min(requested, maxSeq);
}

function createMarkReadTool(env: ResolvedImToolEnv): ToolContract<Record<string, unknown>> {
  return {
    name: 'im_mark_read',
    description: 'Advance the bound participant read cursor on an IM channel.',
    access: 'edit',
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'write' },
    effectClass: 'internal',
    replay: 'safe',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        lastReadSeq: { type: 'integer', minimum: 0 }
      },
      required: ['channelId', 'lastReadSeq']
    },
    execute: (context, rawArgs) =>
      runTool(() => {
        assertWritableMode(context);
        const args = normalizeArgs(rawArgs);
        const bound = resolveImToolParticipant(context, env.options.resolveParticipant);
        assertNoSpoofedIdentity(args, bound.participantId);
        const channelId = requireNonEmptyString(args.channelId, 'channelId');
        const requestedSeq = requireNonNegativeInt(args.lastReadSeq, 'lastReadSeq');
        const { channel } = assertBoundParticipant(env, context, bound, channelId);
        const lastReadSeq = clampLastReadSeq(env.service, channel.id, requestedSeq);
        const participant = env.service.markRead(
          bound.participantId,
          channel.id,
          bound.participantId,
          lastReadSeq
        );
        return okResult({
          channelId: channel.id,
          participantId: bound.participantId,
          participant
        });
      })
  };
}

export function createImTools(input: ImToolsInput): ToolContract<Record<string, unknown>>[] {
  const env = resolveImToolEnv(input);
  if (!env) return [];
  return [
    createListChannelsTool(env),
    createReadEventsTool(env),
    createPostEventTool(env),
    createReadMemoriesTool(env),
    createWriteMemoryTool(env),
    createResolveTopicTool(env),
    createMarkReadTool(env)
  ];
}
