import type { DatabaseSync } from 'node:sqlite';
import { AppError, AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { createId, nowIso } from '../id.js';
import { ensureImSchema } from './schema.js';
import type {
  ImAuthorityTier, ImCausalEnvelope, ImChannelCreateInput, ImChannelKind, ImChannelRecord,
  ImEventInput, ImEventKind, ImEventPage, ImEventRecord, ImEventVisibility, ImEvidenceRef,
  ImListEventsOptions, ImMutePolicy, ImParticipantKind, ImParticipantRecord, ImParticipantRole,
  ImPostEventResult, ImProvenance, ImSharedMemoryInput, ImSharedMemoryRecord, ImTriageItem, ImTopicStatus
} from './types.js';

type DbHost = { db: DatabaseSync };
type ChannelFilters = {
  kind?: ImChannelKind;
  spaceId?: string;
  topicStatus?: ImTopicStatus;
  parentChannelId?: string;
};

const CHANNEL_KINDS = new Set<ImChannelKind>(['dm', 'group', 'bbs_topic', 'thread', 'bot_link']);
const PARTICIPANT_KINDS = new Set<ImParticipantKind>(['human', 'bot', 'agent', 'external']);
const EVENT_KINDS = new Set<ImEventKind>(['text', 'artifact_ref', 'fact_proposal', 'task_receipt', 'approval_request', 'conflict_alert', 'kb_pr_submitted']);
const ROLES = new Set<ImParticipantRole>(['owner', 'host', 'member', 'observer']);
const MUTES = new Set<ImMutePolicy>(['all', 'mentions_only', 'muted']);
const MEMORY_SCOPES = new Set(['thread', 'channel', 'space', 'global']);

function json<T>(value: unknown, fallback: T): T {
  try { return value === null || value === undefined ? fallback : JSON.parse(String(value)) as T; } catch { return fallback; }
}
function cleanId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(name + ' is required');
  return value.trim();
}
function finiteInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value) ? value : fallback;
}
function sameJson(a: unknown, b: unknown): boolean {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}
function normalizeKind(value: unknown, allowed: Set<string>, fallback: string, name: string): string {
  const result = typeof value === 'string' && allowed.has(value) ? value : fallback;
  if (!allowed.has(result)) throw new ValidationError('Invalid ' + name);
  return result;
}
function channelRow(row: Record<string, unknown>): ImChannelRecord {
  return {
    id: String(row.id), kind: String(row.kind) as ImChannelKind, title: String(row.title),
    ...(row.space_id ? { spaceId: String(row.space_id) } : {}),
    ...(row.parent_channel_id ? { parentChannelId: String(row.parent_channel_id) } : {}),
    ownerId: String(row.owner_id),
    topicStatus: String(row.topic_status) as ImTopicStatus,
    ...(row.accepted_event_id ? { acceptedEventId: String(row.accepted_event_id) } : {}),
    metadata: json<Record<string, unknown>>(row.metadata_json, {}),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at)
  };
}
function participantRow(row: Record<string, unknown>): ImParticipantRecord {
  return {
    channelId: String(row.channel_id), participantId: String(row.participant_id),
    participantKind: String(row.participant_kind) as ImParticipantKind,
    membershipEpoch: Number(row.membership_epoch), aclScopes: json<string[]>(row.acl_scopes, []),
    role: String(row.role) as ImParticipantRole, active: Number(row.active) === 1,
    lastReadSeq: Number(row.last_read_seq), mutePolicy: String(row.mute_policy) as ImMutePolicy,
    joinedAt: String(row.joined_at), updatedAt: String(row.updated_at)
  };
}
function eventRow(row: Record<string, unknown>): ImEventRecord {
  return {
    id: String(row.id), channelId: String(row.channel_id), seq: Number(row.seq),
    idempotencyKey: String(row.idempotency_key ?? ''), senderId: String(row.sender_id),
    senderKind: String(row.sender_kind) as ImParticipantKind, kind: String(row.kind) as ImEventKind,
    visibility: String(row.visibility) as ImEventVisibility, body: String(row.body),
    structuredData: json<Record<string, unknown>>(row.structured_data, {}),
    evidenceRefs: json<ImEvidenceRef[]>(row.evidence_refs, []),
    provenance: json<ImProvenance>(row.provenance, { authority: 'external_untrusted', taintFlags: ['external_im'], mustFenceAsData: true }),
    causal: json<ImCausalEnvelope>(row.causal, { causalRootId: String(row.id), hopCount: 0, maxHops: 8, activeCallStack: [] }),
    ...(row.reply_to_event_id ? { replyToEventId: String(row.reply_to_event_id) } : {}),
    createdAt: String(row.created_at)
  };
}
function memoryRow(row: Record<string, unknown>): ImSharedMemoryRecord {
  return {
    id: String(row.id), principalId: String(row.principal_id),
    scopeKind: String(row.scope_kind) as ImSharedMemoryRecord['scopeKind'], scopeId: String(row.scope_id),
    key: String(row.mem_key), value: String(row.value),
    verificationState: String(row.verification_state) as ImSharedMemoryRecord['verificationState'],
    ...(row.source_channel_id ? { sourceChannelId: String(row.source_channel_id) } : {}),
    ...(row.source_event_seq === null || row.source_event_seq === undefined ? {} : { sourceEventSeq: Number(row.source_event_seq) }),
    evidenceRefs: json<ImEvidenceRef[]>(row.evidence_refs, []), authorId: String(row.author_id), updatedAt: String(row.updated_at)
  };
}
function toDb(host: DbHost | DatabaseSync): DatabaseSync {
  return host && typeof (host as DbHost).db === 'object' ? (host as DbHost).db : host as DatabaseSync;
}

export class ImCausalGuardError extends AppError {
  constructor(code: 'HOP_LIMIT' | 'DELEGATION_CYCLE' | 'CAUSAL_INVALID', message: string) {
    super(code, message, 409);
  }
}

function defaultAuthority(senderKind: ImParticipantKind): ImAuthorityTier {
  if (senderKind === 'human') return 'human_direct';
  if (senderKind === 'external') return 'external_untrusted';
  if (senderKind === 'bot') return 'bot_relayed';
  return 'agent_worker';
}

function extraTaintFlags(provenance: Partial<ImProvenance>): string[] {
  if (!Array.isArray(provenance.taintFlags)) return [];
  return provenance.taintFlags.filter((flag): flag is string => typeof flag === 'string' && flag.trim().length > 0);
}

/** Applies the non-escalating authority and taint rules used for every event. */
export function applyTrustLattice(
  senderKind: ImParticipantKind,
  provenance: Partial<ImProvenance> = {}
): ImProvenance {
  const authority = defaultAuthority(senderKind);
  const taintFlags = [...new Set([
    ...extraTaintFlags(provenance),
    ...(senderKind === 'external' || authority === 'external_untrusted' ? ['external_im'] : senderKind === 'human' && authority === 'human_direct' ? [] : ['peer_bot'])
  ])];
  return {
    authority,
    taintFlags,
    mustFenceAsData: authority !== 'human_direct' || provenance.mustFenceAsData === true
  };
}
export const resolveImProvenance = applyTrustLattice;

interface NormalizedPostEvent {
  kind: ImEventKind;
  body: string;
  senderKind: ImParticipantKind;
  provenance: ImProvenance;
  id: string;
  causal: ImCausalEnvelope;
}

function normalizePostEvent(input: ImEventInput, sender: ImParticipantRecord, senderId: string): NormalizedPostEvent {
  const kind = normalizeKind(input.kind, EVENT_KINDS, 'text', 'event kind') as ImEventKind;
  const body = typeof input.body === 'string' ? input.body : '';
  if (!body && !input.structuredData) throw new ValidationError('event body or structuredData is required');
  if (input.senderKind !== undefined && input.senderKind !== sender.participantKind) {
    throw new ValidationError('IM sender kind required');
  }
  const senderKind = sender.participantKind;
  const provenance = applyTrustLattice(senderKind, input.provenance);
  const id = input.id?.trim() || createId('ime');
  const causal: ImCausalEnvelope = {
    causalRootId: input.causal?.causalRootId ?? id,
    correlationId: input.causal?.correlationId,
    hopCount: finiteInt(input.causal?.hopCount, 0),
    maxHops: Math.max(1, finiteInt(input.causal?.maxHops, 8)),
    activeCallStack: Array.isArray(input.causal?.activeCallStack)
      ? input.causal.activeCallStack.filter((x): x is string => typeof x === 'string')
      : []
  };
  return { kind, body, senderKind, provenance, id, causal };
}

function assertCausalAllowed(input: ImEventInput, causal: ImCausalEnvelope, senderId: string, principalId: string): void {
  if (causal.hopCount >= causal.maxHops) throw new ImCausalGuardError('HOP_LIMIT', 'HOP_LIMIT');
  const targets = [input.structuredData?.targetId, input.structuredData?.targetParticipantId, input.structuredData?.targetBotId]
    .filter((value): value is string => typeof value === 'string');
  const cycle = causal.activeCallStack.includes(senderId)
    || causal.activeCallStack.includes(principalId)
    || targets.some((target) => causal.activeCallStack.includes(target));
  if (cycle) throw new ImCausalGuardError('DELEGATION_CYCLE', 'DELEGATION_CYCLE');
}

function sameIdempotentEvent(old: ImEventRecord, input: ImEventInput, normalized: NormalizedPostEvent, senderId: string): boolean {
  const sameCausal = input.causal?.causalRootId
    ? sameJson(old.causal, normalized.causal)
    : old.causal.hopCount === normalized.causal.hopCount
      && old.causal.maxHops === normalized.causal.maxHops
      && sameJson(old.causal.activeCallStack, normalized.causal.activeCallStack)
      && old.causal.correlationId === normalized.causal.correlationId;
  return old.senderId === senderId
    && old.senderKind === normalized.senderKind
    && old.kind === normalized.kind
    && old.body === normalized.body
    && sameJson(old.structuredData, input.structuredData ?? {})
    && sameJson(old.evidenceRefs, input.evidenceRefs ?? [])
    && sameCausal;
}

export interface CausalGuardState {
  causalRootId?: string;
  nextSeq: number;
  lamport: number;
  seen: string[];
}

type CausalGuardCheckInput = { eventId?: string; causal?: Partial<ImCausalEnvelope>; senderId?: string } & Partial<ImCausalEnvelope>;

function resolveGuardCausal(input: CausalGuardCheckInput): Partial<ImCausalEnvelope> {
  return input.causal ?? (input.hopCount === undefined && input.maxHops === undefined ? {} : input);
}
function hopLimitRejected(hopCount: number, maxHops: number): boolean {
  return maxHops < 1 || hopCount >= maxHops;
}
function stringCallStack(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}
function delegationCycle(senderId: string | undefined, stack: string[]): boolean {
  return Boolean(senderId && stack.includes(senderId));
}

export class CausalGuard {
  private state: CausalGuardState;
  constructor(public readonly channelId = '', initial: Partial<CausalGuardState> = {}) {
    this.state = { nextSeq: initial.nextSeq ?? 1, lamport: initial.lamport ?? 0, seen: [...(initial.seen ?? [])], causalRootId: initial.causalRootId };
  }
  getState(): CausalGuardState { return { ...this.state, seen: [...this.state.seen] }; }
  check(input: { eventId?: string; causal?: Partial<ImCausalEnvelope>; senderId?: string }): { accepted: boolean; state: CausalGuardState; reason?: string } {
    const eventId = input.eventId ?? createId('ime');
    const causal = resolveGuardCausal(input);
    const hopCount = finiteInt(causal.hopCount, 0);
    const maxHops = finiteInt(causal.maxHops, 8);
    const stack = stringCallStack(causal.activeCallStack);
    if (hopLimitRejected(hopCount, maxHops)) return { accepted: false, state: this.getState(), reason: 'HOP_LIMIT' };
    if (delegationCycle(input.senderId, stack)) return { accepted: false, state: this.getState(), reason: 'DELEGATION_CYCLE' };
    if (this.state.seen.includes(eventId)) return { accepted: false, state: this.getState(), reason: 'DUPLICATE' };
    this.state.seen = [...this.state.seen.slice(-1023), eventId];
    this.state.nextSeq += 1;
    this.state.lamport = Math.max(this.state.lamport, finiteInt(causal.hopCount, 0)) + 1;
    this.state.causalRootId ??= causal.causalRootId;
    return { accepted: true, state: this.getState() };
  }
  validate(input: { eventId?: string; causal?: Partial<ImCausalEnvelope>; senderId?: string }): { accepted: boolean; state: CausalGuardState; reason?: string } {
    return this.check(input);
  }
  accept(input: { eventId?: string; causal?: Partial<ImCausalEnvelope>; senderId?: string }): CausalGuardState {
    this.assert(input);
    return this.getState();
  }
  assert(input: { eventId?: string; causal?: Partial<ImCausalEnvelope>; senderId?: string }): void {
    const result = this.check(input);
    if (!result.accepted && result.reason !== 'DUPLICATE') throw new ImCausalGuardError(result.reason as 'HOP_LIMIT' | 'DELEGATION_CYCLE', result.reason!);
  }
}

function resolveSharedMemoryCall(
  principalIdOrInput: string | ImSharedMemoryInput,
  maybeInput?: ImSharedMemoryInput
): { callerId: string; input: ImSharedMemoryInput } {
  const callerId = typeof principalIdOrInput === 'string' ? cleanId(principalIdOrInput, 'principalId') : cleanId(principalIdOrInput.principalId, 'principalId');
  const input = typeof principalIdOrInput === 'string' ? maybeInput : principalIdOrInput;
  if (!input) throw new ValidationError('shared memory input is required');
  if (!MEMORY_SCOPES.has(input.scopeKind)) throw new ValidationError('Invalid shared memory scope');
  return { callerId, input };
}
function resolveSharedMemoryPrincipal(callerId: string, input: ImSharedMemoryInput): string {
  const requestedPrincipal = typeof input.principalId === 'string' ? input.principalId.trim() : '';
  const principalId = requestedPrincipal || callerId;
  if (principalId !== callerId && principalId !== '*') throw new AuthorizationError('IM shared memory principal required');
  return principalId;
}
function assertSharedMemoryAuthor(callerId: string, input: ImSharedMemoryInput): void {
  if (typeof input.authorId === 'string' && input.authorId.trim() && input.authorId.trim() !== callerId) {
    throw new AuthorizationError('IM shared memory author required');
  }
}
function buildSharedMemoryRecord({ principalId, authorId, input, scopeId }: {
  principalId: string;
  authorId: string;
  input: ImSharedMemoryInput;
  scopeId: string;
}): ImSharedMemoryRecord {
  return {
    id: input.id?.trim() || createId('immem'),
    principalId,
    scopeKind: input.scopeKind,
    scopeId,
    key: cleanId(input.key, 'memory key'),
    value: String(input.value ?? ''),
    verificationState: input.verificationState ?? 'unverified',
    ...(input.sourceChannelId ? { sourceChannelId: input.sourceChannelId } : {}),
    ...(input.sourceEventSeq === undefined ? {} : { sourceEventSeq: input.sourceEventSeq }),
    evidenceRefs: input.evidenceRefs ?? [],
    authorId,
    updatedAt: nowIso()
  };
}

interface NormalizedChannelParticipant {
  id: string;
  kind?: ImParticipantKind;
  role?: ImParticipantRole;
  aclScopes?: string[];
  mutePolicy?: ImMutePolicy;
}

function normalizeParentChannelId(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ValidationError('parentChannelId must be a string');
  return value.trim();
}

function normalizeCreateParticipant(raw: unknown): NormalizedChannelParticipant {
  if (typeof raw === 'string') return { id: cleanId(raw, 'participantId') };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('participant entry must be a string or object');
  }
  const item = raw as {
    id?: unknown;
    participantId?: unknown;
    kind?: ImParticipantKind;
    participantKind?: ImParticipantKind;
    role?: ImParticipantRole;
    aclScopes?: string[];
    mutePolicy?: ImMutePolicy;
  };
  return {
    id: cleanId(item.id ?? item.participantId, 'participantId'),
    kind: item.kind ?? item.participantKind,
    role: item.role,
    aclScopes: item.aclScopes,
    mutePolicy: item.mutePolicy
  };
}

function normalizeCreateParticipants(input: ImChannelCreateInput): NormalizedChannelParticipant[] {
  if (input.participantIds !== undefined && !Array.isArray(input.participantIds)) {
    throw new ValidationError('participantIds must be an array');
  }
  if (input.participants !== undefined && !Array.isArray(input.participants)) {
    throw new ValidationError('participants must be an array');
  }
  return [...(input.participantIds ?? []), ...(input.participants ?? [])].map(normalizeCreateParticipant);
}

export class ImChannelService {
  readonly db: DatabaseSync;
  constructor(storeOrDb: DbHost | DatabaseSync) {
    this.db = toDb(storeOrDb);
    ensureImSchema(this.db);
  }

  private channel(channelId: string): ImChannelRecord {
    const row = this.db.prepare('SELECT * FROM im_channels WHERE id=?').get(channelId) as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError('IM channel', channelId);
    return channelRow(row);
  }
  getChannel(principalOrChannelId: string, maybeChannelId?: string): ImChannelRecord {
    const principal = maybeChannelId ? principalOrChannelId : undefined;
    const id = maybeChannelId ?? principalOrChannelId;
    const channel = this.channel(cleanId(id, 'channelId'));
    if (principal) this.assertCanAccess(principal, channel.id);
    return channel;
  }
  private participant(channelId: string, participantId: string): ImParticipantRecord | undefined {
    const row = this.db.prepare('SELECT * FROM im_participants WHERE channel_id=? AND participant_id=?').get(channelId, participantId) as Record<string, unknown> | undefined;
    return row ? participantRow(row) : undefined;
  }
  private canManage(principalId: string, channelId: string): boolean {
    const channel = this.channel(channelId);
    const p = this.participant(channelId, principalId);
    return channel.ownerId === principalId || Boolean(p?.active && (p.role === 'owner' || p.role === 'host'));
  }
  private assertCanAccess(principalId: string, channelId: string, write = false): ImParticipantRecord {
    const channel = this.channel(channelId);
    const p = this.participant(channelId, principalId);
    if (channel.ownerId === principalId) return p ?? { channelId, participantId: principalId, participantKind: 'human', membershipEpoch: 1, aclScopes: [], role: 'owner', active: true, lastReadSeq: 0, mutePolicy: 'all', joinedAt: channel.createdAt, updatedAt: channel.updatedAt };
    if (!p?.active) throw new AuthorizationError('IM channel membership required');
    if (write && p.role === 'observer') throw new AuthorizationError('IM channel is read-only');
    return p;
  }
  assertActiveMember(channelId: string, participantId: string, expectedEpoch?: number): ImParticipantRecord {
    const p = this.participant(channelId, cleanId(participantId, 'participantId'));
    if (!p?.active) throw new AuthorizationError('IM participant is not active');
    if (expectedEpoch !== undefined && p.membershipEpoch !== expectedEpoch) throw new ConflictError('MEMBERSHIP_EPOCH_MISMATCH');
    return p;
  }
  assertCanActAsParticipant(principalId: string, channelId: string, participantId: string): ImParticipantRecord {
    this.assertCanAccess(principalId, channelId);
    const target = this.assertActiveMember(channelId, participantId);
    if (principalId === participantId || this.canManage(principalId, channelId)) return target;
    throw new AuthorizationError('IM participant identity required');
  }
  private assertActiveInSpace(participantId: string, spaceId: string): void {
    const rows = this.db.prepare('SELECT id,owner_id FROM im_channels WHERE space_id=?').all(spaceId) as Array<{ id: string; owner_id: string }>;
    const active = rows.some((row) => row.owner_id === participantId || Boolean(this.participant(row.id, participantId)?.active));
    if (!active) throw new AuthorizationError('IM space membership required');
  }

  createChannel(principalOrInput: string | (ImChannelCreateInput & { principalId?: string }), maybeInput?: ImChannelCreateInput): ImChannelRecord {
    const principalId = typeof principalOrInput === 'string' ? cleanId(principalOrInput, 'principalId') : cleanId(principalOrInput.principalId, 'principalId');
    const input = (typeof principalOrInput === 'string' ? maybeInput : principalOrInput) as ImChannelCreateInput | undefined;
    if (!input) throw new ValidationError('channel input is required');
    const kind = normalizeKind(input.kind, CHANNEL_KINDS, '', 'channel kind') as ImChannelKind;
    const id = input.id?.trim() || createId('imch');
    const title = (input.title ?? kind).trim();
    if (!title) throw new ValidationError('channel title is required');
    const parentChannelId = normalizeParentChannelId(input.parentChannelId);
    if (parentChannelId) this.assertCanAccess(principalId, parentChannelId);
    const participants = normalizeCreateParticipants(input);
    const now = nowIso();
    const channel: ImChannelRecord = { id, kind, title, ...(input.spaceId ? { spaceId: input.spaceId } : {}), ...(parentChannelId ? { parentChannelId } : {}), ownerId: principalId, topicStatus: input.topicStatus ?? 'open', ...(input.metadata ? { metadata: { ...input.metadata } } : { metadata: {} }), createdAt: now, updatedAt: now };
    this.db.prepare('INSERT INTO im_channels(id,kind,title,space_id,parent_channel_id,owner_id,topic_status,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(channel.id, channel.kind, channel.title, channel.spaceId ?? null, channel.parentChannelId ?? null, channel.ownerId, channel.topicStatus, JSON.stringify(channel.metadata), now, now);
    this.db.prepare('INSERT INTO im_participants(channel_id,participant_id,participant_kind,membership_epoch,acl_scopes,role,active,last_read_seq,mute_policy,joined_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, principalId, 'human', 1, '[]', 'owner', 1, 0, 'all', now, now);
    for (const item of participants) {
      if (item.id !== principalId) this.addParticipant(principalId, id, item.id, { kind: item.kind, role: item.role, aclScopes: item.aclScopes, mutePolicy: item.mutePolicy });
    }
    return channel;
  }

  listChannels(principalIdOrFilters?: string | ChannelFilters, maybeFilters: ChannelFilters = {}): ImChannelRecord[] {
    const principalId = typeof principalIdOrFilters === 'string' ? principalIdOrFilters : undefined;
    const filters = typeof principalIdOrFilters === 'string' ? maybeFilters : (principalIdOrFilters ?? {});
    const rows = this.db.prepare('SELECT * FROM im_channels ORDER BY created_at,id').all() as Array<Record<string, unknown>>;
    return rows.map(channelRow).filter(channel => {
      if (filters.kind && channel.kind !== filters.kind) return false;
      if (filters.spaceId && channel.spaceId !== filters.spaceId) return false;
      if (filters.topicStatus && channel.topicStatus !== filters.topicStatus) return false;
      if (filters.parentChannelId && channel.parentChannelId !== filters.parentChannelId) return false;
      if (!principalId) return true;
      return channel.ownerId === principalId || Boolean(this.participant(channel.id, principalId)?.active);
    });
  }

  updateChannel(principalId: string, channelId: string, patch: Partial<ImChannelRecord> & { resolve?: boolean }): ImChannelRecord {
    const channel = this.channel(channelId);
    if (!this.canManage(principalId, channelId)) throw new AuthorizationError('IM channel management required');
    if (patch.acceptedEventId) {
      const accepted = this.db.prepare('SELECT channel_id FROM im_events WHERE id=?').get(patch.acceptedEventId) as { channel_id?: string } | undefined;
      if (!accepted || accepted.channel_id !== channelId) throw new ValidationError('acceptedEventId must belong to the channel');
    }
    const next: ImChannelRecord = { ...channel, ...(patch.title === undefined ? {} : { title: String(patch.title).trim() }), ...(patch.topicStatus === undefined ? {} : { topicStatus: patch.topicStatus }), ...(patch.acceptedEventId === undefined ? {} : { acceptedEventId: patch.acceptedEventId }), ...(patch.metadata === undefined ? {} : { metadata: patch.metadata }), updatedAt: nowIso() };
    if (patch.resolve) next.topicStatus = 'resolved';
    this.db.prepare('UPDATE im_channels SET title=?,topic_status=?,accepted_event_id=?,metadata_json=?,updated_at=? WHERE id=?').run(next.title, next.topicStatus, next.acceptedEventId ?? null, JSON.stringify(next.metadata), next.updatedAt, channelId);
    return next;
  }

  addParticipant(principalId: string, channelId: string, participantId: string | { id?: string; participantId?: string; kind?: ImParticipantKind; participantKind?: ImParticipantKind; role?: ImParticipantRole; aclScopes?: string[]; mutePolicy?: ImMutePolicy }, options: { kind?: ImParticipantKind; role?: ImParticipantRole; aclScopes?: string[]; mutePolicy?: ImMutePolicy } = {}): ImParticipantRecord {
    if (!this.canManage(principalId, channelId)) throw new AuthorizationError('IM channel membership management required');
    const item = typeof participantId === 'string' ? { id: participantId, ...options } : participantId;
    const id = cleanId(item.id ?? item.participantId, 'participantId');
    const old = this.participant(channelId, id);
    const kind = normalizeKind(item.kind ?? item.participantKind, PARTICIPANT_KINDS, 'human', 'participant kind') as ImParticipantKind;
    const role = normalizeKind(item.role, ROLES, 'member', 'participant role') as ImParticipantRole;
    const scopes = Array.isArray(item.aclScopes) ? item.aclScopes.filter((x): x is string => typeof x === 'string') : [];
    const mutePolicy = normalizeKind(item.mutePolicy, MUTES, old?.mutePolicy ?? 'all', 'mute policy') as ImMutePolicy;
    const now = nowIso();
    const epoch = old ? old.membershipEpoch + (old.active ? 0 : 1) : 1;
    this.db.prepare(`INSERT INTO im_participants(channel_id,participant_id,participant_kind,membership_epoch,acl_scopes,role,active,last_read_seq,mute_policy,joined_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id,participant_id) DO UPDATE SET participant_kind=excluded.participant_kind,membership_epoch=excluded.membership_epoch,acl_scopes=excluded.acl_scopes,role=excluded.role,active=1,updated_at=excluded.updated_at`).run(channelId, id, kind, epoch, JSON.stringify(scopes), role, 1, old?.lastReadSeq ?? 0, mutePolicy, old?.joinedAt ?? now, now);
    return this.participant(channelId, id)!;
  }

  removeParticipant(principalId: string, channelId: string, participantId: string): ImParticipantRecord {
    if (!this.canManage(principalId, channelId) && principalId !== participantId) throw new AuthorizationError('IM channel membership management required');
    const old = this.participant(channelId, participantId);
    if (!old) throw new NotFoundError('IM participant', participantId);
    const now = nowIso();
    const epoch = old.membershipEpoch + 1;
    this.db.prepare('UPDATE im_participants SET active=0,membership_epoch=?,updated_at=? WHERE channel_id=? AND participant_id=?').run(epoch, now, channelId, participantId);
    return this.participant(channelId, participantId)!;
  }

  listParticipants(principalOrChannelId: string | undefined, maybeChannelId?: string): ImParticipantRecord[] {
    const principalId = maybeChannelId ? principalOrChannelId : undefined;
    const channelId = maybeChannelId ?? principalOrChannelId;
    if (!channelId) throw new ValidationError('channelId is required');
    if (principalId) this.assertCanAccess(principalId, channelId);
    return (this.db.prepare('SELECT * FROM im_participants WHERE channel_id=? ORDER BY participant_id').all(channelId) as Array<Record<string, unknown>>).map(participantRow);
  }

  postEvent(principalId: string, channelId: string, input: ImEventInput): ImPostEventResult {
    const senderId = cleanId(input.senderId ?? principalId, 'senderId');
    const participant = this.assertCanAccess(principalId, channelId, true);
    const sender = this.participant(channelId, senderId) ?? (senderId === principalId ? participant : undefined);
    if (input.expectedEpoch !== undefined && sender && sender.membershipEpoch !== input.expectedEpoch) throw new ConflictError('MEMBERSHIP_EPOCH_MISMATCH');
    if (!sender?.active) throw new AuthorizationError('IM sender is not an active participant');
    const normalized = normalizePostEvent(input, sender, senderId);
    assertCausalAllowed(input, normalized.causal, senderId, principalId);
    const idem = input.idempotencyKey?.trim() ?? '';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (idem) {
        const existing = this.db.prepare('SELECT * FROM im_events WHERE channel_id=? AND idempotency_key=?').get(channelId, idem) as Record<string, unknown> | undefined;
        if (existing) {
          const old = eventRow(existing);
          if (!sameIdempotentEvent(old, input, normalized, senderId)) throw new ValidationError('idempotencyKey reused with a different event payload');
          this.db.exec('COMMIT');
          return { event: old, deduped: true };
        }
      }
      const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM im_events WHERE channel_id=?').get(channelId) as { seq: number };
      const seq = Number(seqRow.seq);
      const createdAt = nowIso();
      this.db.prepare('INSERT INTO im_events(id,channel_id,seq,idempotency_key,sender_id,sender_kind,kind,visibility,body,structured_data,evidence_refs,provenance,causal,reply_to_event_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(normalized.id, channelId, seq, idem, senderId, normalized.senderKind, normalized.kind, input.visibility ?? 'public', normalized.body, JSON.stringify(input.structuredData ?? {}), JSON.stringify(input.evidenceRefs ?? []), JSON.stringify(normalized.provenance), JSON.stringify(normalized.causal), input.replyToEventId ?? null, createdAt);
      const event = eventRow(this.db.prepare('SELECT * FROM im_events WHERE id=?').get(normalized.id) as Record<string, unknown>);
      this.db.exec('COMMIT');
      return { event, deduped: false };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* keep original error */ }
      throw error;
    }
  }

  listEventsPage(principalId: string, channelId: string, options: ImListEventsOptions = {}): ImEventPage {
    this.assertCanAccess(principalId, channelId);
    const viewerId = options.viewerParticipantId
      ? this.assertCanActAsParticipant(principalId, channelId, options.viewerParticipantId).participantId
      : undefined;
    const channel = this.channel(channelId);
    const afterSeq = Math.max(0, finiteInt(options.afterSeq, 0));
    const limit = Math.min(500, Math.max(1, finiteInt(options.limit, 100)));
    const clauses = ['channel_id=?', 'seq>?'];
    const args: Array<string | number | null> = [channelId, afterSeq];
    const beforeSeq = options.beforeSeq === undefined ? undefined : finiteInt(options.beforeSeq, 0);
    if (beforeSeq !== undefined && beforeSeq > 0) {
      clauses.push('seq<?');
      args.push(beforeSeq);
    }
    if (channel.ownerId !== principalId) {
      if (viewerId && viewerId !== principalId) {
        clauses.push("(visibility <> 'private_receipt' OR sender_id IN (?, ?))");
        args.push(principalId, viewerId);
      } else {
        clauses.push("(visibility <> 'private_receipt' OR sender_id = ?)");
        args.push(principalId);
      }
    }
    args.push(limit + 1);
    const rows = this.db.prepare(`SELECT * FROM im_events WHERE ${clauses.join(' AND ')} ORDER BY seq LIMIT ?`).all(...args) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const events = (hasMore ? rows.slice(0, limit) : rows).map(eventRow);
    const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
    return { events, nextSeq, hasMore };
  }

  listEvents(principalId: string, channelId: string, options: ImListEventsOptions = {}): ImEventRecord[] {
    return this.listEventsPage(principalId, channelId, options).events;
  }

  markRead(principalId: string, channelId: string, participantId: string, lastReadSeq: number): ImParticipantRecord {
    this.assertCanAccess(principalId, channelId);
    if (principalId !== participantId) throw new AuthorizationError('IM participant identity required');
    const p = this.assertActiveMember(channelId, participantId);
    const next = Math.max(p.lastReadSeq, Math.max(0, Math.floor(lastReadSeq)));
    this.db.prepare('UPDATE im_participants SET last_read_seq=?,updated_at=? WHERE channel_id=? AND participant_id=?').run(next, nowIso(), channelId, participantId);
    return this.participant(channelId, participantId)!;
  }

  listTriage(principalId: string, participantId: string): ImTriageItem[] {
    const channels = this.listChannels(principalId);
    const impersonating = participantId !== principalId;
    const out: ImTriageItem[] = [];
    let managedActive = false;
    for (const channel of channels) {
      if (impersonating && !this.canManage(principalId, channel.id)) continue;
      const p = this.participant(channel.id, participantId);
      if (!p?.active) continue;
      if (impersonating) managedActive = true;
      const events = this.listEvents(principalId, channel.id, { afterSeq: p.lastReadSeq, limit: 500 });
      for (const event of events) {
        let priority = 100;
        let reason: ImTriageItem['reason'] = 'unread_event';
        if (event.kind === 'approval_request') { priority = 400; reason = 'approval_request'; }
        else if (event.kind === 'conflict_alert') { priority = 390; reason = 'conflict_alert'; }
        else if (event.kind === 'task_receipt' && String(event.structuredData.status ?? '').toLowerCase() === 'failed') { priority = 300; reason = 'failed_task_receipt'; }
        else if (p.mutePolicy === 'muted') continue;
        out.push({ channelId: channel.id, event, participantId, priority, reason });
      }
    }
    if (impersonating && !managedActive) throw new AuthorizationError('IM participant identity required');
    return out.sort((a, b) => b.priority - a.priority || a.event.createdAt.localeCompare(b.event.createdAt) || a.event.seq - b.event.seq);
  }

  private assertSharedMemoryWriteAccess(authorId: string, input: ImSharedMemoryInput, scopeId: string): void {
    if (input.sourceChannelId) {
      const source = this.channel(input.sourceChannelId);
      if (source.ownerId !== authorId) this.assertActiveMember(source.id, authorId);
    }
    if ((input.scopeKind === 'channel' || input.scopeKind === 'thread') && scopeId) {
      const scoped = this.channel(scopeId);
      if (scoped.ownerId !== authorId) this.assertActiveMember(scoped.id, authorId);
    }
    if (input.scopeKind === 'space') {
      if (!scopeId) throw new ValidationError('space memories require a space id');
      this.assertActiveInSpace(authorId, scopeId);
    }
  }

  upsertSharedMemory(principalIdOrInput: string | ImSharedMemoryInput, maybeInput?: ImSharedMemoryInput): ImSharedMemoryRecord {
    const { callerId, input } = resolveSharedMemoryCall(principalIdOrInput, maybeInput);
    const principalId = resolveSharedMemoryPrincipal(callerId, input);
    assertSharedMemoryAuthor(callerId, input);
    const authorId = callerId;
    const scopeId = input.scopeId ?? '';
    this.assertSharedMemoryWriteAccess(authorId, input, scopeId);
    const record = buildSharedMemoryRecord({ principalId, authorId, input, scopeId });
    this.db.prepare(`INSERT INTO im_shared_memories(id,principal_id,scope_kind,scope_id,mem_key,value,verification_state,source_channel_id,source_event_seq,evidence_refs,author_id,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(principal_id,scope_kind,scope_id,mem_key) DO UPDATE SET value=excluded.value,verification_state=excluded.verification_state,source_channel_id=excluded.source_channel_id,source_event_seq=excluded.source_event_seq,evidence_refs=excluded.evidence_refs,author_id=excluded.author_id,updated_at=excluded.updated_at`).run(record.id, record.principalId, record.scopeKind, record.scopeId, record.key, record.value, record.verificationState, record.sourceChannelId ?? null, record.sourceEventSeq ?? null, JSON.stringify(record.evidenceRefs), record.authorId, record.updatedAt);
    const row = this.db.prepare('SELECT * FROM im_shared_memories WHERE principal_id=? AND scope_kind=? AND scope_id=? AND mem_key=?').get(principalId, record.scopeKind, record.scopeId, record.key) as Record<string, unknown>;
    return memoryRow(row);
  }

  listVisibleMemories(principalId: string, participantId: string, channelId: string): ImSharedMemoryRecord[] {
    this.assertCanAccess(principalId, channelId);
    this.assertCanActAsParticipant(principalId, channelId, participantId);
    const channel = this.channel(channelId);
    const activeOnChannel = (id: string): boolean => {
      const target = this.channel(id);
      return target.ownerId === participantId || Boolean(this.participant(id, participantId)?.active);
    };
    const activeInSpace = (spaceId: string): boolean => {
      const rows = this.db.prepare('SELECT id,owner_id FROM im_channels WHERE space_id=?').all(spaceId) as Array<{ id: string; owner_id: string }>;
      return rows.some((row) => row.owner_id === participantId || Boolean(this.participant(row.id, participantId)?.active));
    };
    const scopeIds: Array<{ kind: ImSharedMemoryRecord['scopeKind']; id: string; rank: number }> = [];
    const add = (kind: ImSharedMemoryRecord['scopeKind'], id: string | undefined, rank: number, visible = true) => { if (visible && id !== undefined && id !== '') scopeIds.push({ kind, id, rank }); };
    add('thread', channel.kind === 'thread' ? channel.id : undefined, 0, activeOnChannel(channel.id));
    add('channel', channel.id, 1, activeOnChannel(channel.id));
    add('channel', channel.parentChannelId, 2, channel.parentChannelId ? activeOnChannel(channel.parentChannelId) : false);
    add('space', channel.spaceId, 3, channel.spaceId ? activeInSpace(channel.spaceId) : false);
    scopeIds.push({ kind: 'global', id: '', rank: 4 });
    const seen = new Set<string>();
    const output: Array<ImSharedMemoryRecord & { rank: number }> = [];
    for (const scope of scopeIds) {
      const rows = this.db.prepare('SELECT * FROM im_shared_memories WHERE principal_id IN (?,?) AND scope_kind=? AND scope_id=? ORDER BY updated_at DESC').all(principalId, '*', scope.kind, scope.id) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const memory = memoryRow(row);
        if (seen.has(memory.key)) continue;
        seen.add(memory.key);
        output.push({ ...memory, rank: scope.rank });
      }
    }
    return output.sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key)).map(({ rank: _rank, ...memory }) => memory);
  }
}

export const UnifiedImService = ImChannelService;
export function createImChannelService(storeOrDb: DbHost | DatabaseSync): ImChannelService {
  return new ImChannelService(storeOrDb);
}
export const createUnifiedImService = createImChannelService;
