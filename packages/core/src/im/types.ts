/** Durable contracts for the Stage A IM/BBS/thread fabric. */

export const IM_FABRIC_VERSION = '0.1' as const;

export type ImParticipantKind = 'human' | 'bot' | 'agent' | 'external';
export type ImChannelKind = 'dm' | 'group' | 'bbs_topic' | 'thread' | 'bot_link';
export type ImTopicStatus = 'open' | 'resolved' | 'archived';
export type ImEventKind =
  | 'text'
  | 'artifact_ref'
  | 'fact_proposal'
  | 'task_receipt'
  | 'approval_request'
  | 'conflict_alert'
  | 'kb_pr_submitted';
export type ImAuthorityTier = 'human_direct' | 'bot_relayed' | 'agent_worker' | 'external_untrusted';

export interface ImCausalEnvelope {
  causalRootId: string;
  correlationId?: string;
  hopCount: number;
  maxHops: number;
  activeCallStack: string[];
}

export interface ImProvenance {
  authority: ImAuthorityTier;
  taintFlags: string[];
  mustFenceAsData: boolean;
}

export interface ImEvidenceRef {
  kind: 'eakb_span' | 'im_event' | 'file' | 'url';
  ref: string;
  digest?: string;
  label?: string;
}

export interface ImChannelRecord {
  id: string;
  kind: ImChannelKind;
  title: string;
  spaceId?: string;
  parentChannelId?: string;
  ownerId: string;
  topicStatus: ImTopicStatus;
  acceptedEventId?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type ImParticipantRole = 'owner' | 'host' | 'member' | 'observer';
export type ImMutePolicy = 'all' | 'mentions_only' | 'muted';

export interface ImParticipantRecord {
  channelId: string;
  participantId: string;
  participantKind: ImParticipantKind;
  membershipEpoch: number;
  aclScopes: string[];
  role: ImParticipantRole;
  active: boolean;
  lastReadSeq: number;
  mutePolicy: ImMutePolicy;
  joinedAt: string;
  updatedAt: string;
}

export type ImEventVisibility = 'public' | 'private_receipt';

export interface ImEventRecord {
  id: string;
  channelId: string;
  seq: number;
  idempotencyKey: string;
  senderId: string;
  senderKind: ImParticipantKind;
  kind: ImEventKind;
  visibility: ImEventVisibility;
  body: string;
  structuredData: Record<string, unknown>;
  evidenceRefs: ImEvidenceRef[];
  provenance: ImProvenance;
  causal: ImCausalEnvelope;
  replyToEventId?: string;
  createdAt: string;
}

export interface ImSharedMemoryRecord {
  id: string;
  principalId: string;
  scopeKind: 'thread' | 'channel' | 'space' | 'global';
  scopeId: string;
  key: string;
  value: string;
  verificationState: 'unverified' | 'verified' | 'pinned';
  sourceChannelId?: string;
  sourceEventSeq?: number;
  evidenceRefs: ImEvidenceRef[];
  authorId: string;
  updatedAt: string;
}

export interface ImTriageItem {
  channelId: string;
  event: ImEventRecord;
  participantId: string;
  priority: number;
  reason: 'approval_request' | 'conflict_alert' | 'failed_task_receipt' | 'unread_event';
}

export interface ImChannelCreateInput {
  id?: string;
  kind: ImChannelKind;
  title?: string;
  spaceId?: string;
  parentChannelId?: string;
  topicStatus?: ImTopicStatus;
  metadata?: Record<string, unknown>;
  participantIds?: Array<string | { id: string; kind?: ImParticipantKind; role?: ImParticipantRole; aclScopes?: string[]; mutePolicy?: ImMutePolicy }>;
  participants?: Array<string | { id: string; kind?: ImParticipantKind; role?: ImParticipantRole; aclScopes?: string[]; mutePolicy?: ImMutePolicy }>;
}

export interface ImEventInput {
  id?: string;
  idempotencyKey?: string;
  senderId?: string;
  senderKind?: ImParticipantKind;
  kind?: ImEventKind;
  visibility?: ImEventVisibility;
  body?: string;
  structuredData?: Record<string, unknown>;
  evidenceRefs?: ImEvidenceRef[];
  provenance?: Partial<ImProvenance>;
  causal?: Partial<ImCausalEnvelope>;
  replyToEventId?: string;
  expectedEpoch?: number;
}

export interface ImPostEventResult {
  event: ImEventRecord;
  deduped: boolean;
}

export interface ImListEventsOptions {
  afterSeq?: number;
  beforeSeq?: number;
  limit?: number;
  viewerParticipantId?: string;
}

export interface ImEventPage {
  events: ImEventRecord[];
  nextSeq: number;
  hasMore: boolean;
}

export interface ImSharedMemoryInput {
  id?: string;
  principalId?: string;
  scopeKind: ImSharedMemoryRecord['scopeKind'];
  scopeId?: string;
  key: string;
  value: string;
  verificationState?: ImSharedMemoryRecord['verificationState'];
  sourceChannelId?: string;
  sourceEventSeq?: number;
  evidenceRefs?: ImEvidenceRef[];
  authorId?: string;
}

/* Compatibility aliases used by early adapters. */
export type ImChannel = ImChannelRecord;
export type ImParticipant = ImParticipantRecord;
export type ImEvent = ImEventRecord;
export type ImSharedMemory = ImSharedMemoryRecord;
export type Channel = ImChannelRecord;
export type Message = ImEventRecord;
