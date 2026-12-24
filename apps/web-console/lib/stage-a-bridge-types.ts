/**
 * Shared TypeScript contracts for the Stage A three-system closed loop UI:
 * IM/BBS channels <-> Context Graph v0.3 <-> EAKB Knowledge PRs.
 * Pure types only (no runtime logic).
 */

export type EakbAuthorityTier = 'l0_authoritative' | 'l1_verified_agent' | 'l2_agent_draft';
export type EakbWritableAuthorityTier = 'l1_verified_agent' | 'l2_agent_draft';
export type EakbProposalStatus = 'pending' | 'approved' | 'rejected' | 'merged';
export type EakbReviewDecision = 'approve' | 'reject';

export interface EakbSettings {
  enabled: boolean;
  defaultCorpusId: string;
  timeoutMs: number;
  defaultAuthorityTier: EakbWritableAuthorityTier;
  autoDistillOnResolve?: boolean;
  baseUrl?: string;
}

export interface EakbSettingsPatch {
  enabled?: boolean;
  defaultCorpusId?: string;
  timeoutMs?: number;
  defaultAuthorityTier?: EakbWritableAuthorityTier;
  autoDistillOnResolve?: boolean;
  baseUrl?: string | null;
}

export interface EakbConnectionInfo {
  configured: boolean;
  endpointHost: string | null;
}

export interface EakbMeta {
  connection?: EakbConnectionInfo | null;
}

export interface EakbHealthStatus {
  configured: boolean;
  enabled: boolean;
  reachable: boolean;
  endpointHost: string | null;
  status: string | null;
  latencyMs: number | null;
  error?: string;
}

export interface EakbDocumentRef {
  corpus_id: string;
  doc_id: string;
  version_id: string;
}

export interface EakbProposalEvidenceRef {
  kind: string;
  ref: string;
  doc_ref?: EakbDocumentRef;
  digest?: string;
  excerpt?: string;
}

export interface EakbKnowledgeProposal {
  proposal_id: string;
  corpus_id: string;
  target_doc_id?: string;
  title: string;
  doc_type?: string;
  department?: string;
  tags?: string[];
  authority_tier: EakbAuthorityTier | string;
  content: string;
  evidence_refs?: EakbProposalEvidenceRef[];
  source_graph_id?: string;
  source_channel_id?: string;
  status: EakbProposalStatus | string;
  reviewer_id?: string;
  review_note?: string;
  merged_doc_ref?: EakbDocumentRef;
  created_at?: string;
  updated_at?: string;
  decided_at?: string;
}

export interface EakbSearchHit {
  title?: string;
  section_path?: string;
  snippet?: string;
  score?: number;
  span_ref?: Record<string, unknown>;
}

export interface EakbSearchResponse {
  status?: string;
  hits: EakbSearchHit[];
}

export interface EakbReviewResult {
  ok: boolean;
  proposal?: EakbKnowledgeProposal;
  conflict409?: boolean;
  error?: string;
}

export interface EakbDistillResult {
  applied: boolean;
  proposal?: EakbKnowledgeProposal;
  deduped?: boolean;
  fallbackReason?: string;
  statusCode?: number;
}

export type ImChannelKind = 'dm' | 'group' | 'bbs_topic' | 'thread' | 'bot_link';
export type ImTopicStatus = 'open' | 'resolved' | 'archived';
export type ImParticipantKind = 'human' | 'bot' | 'agent' | 'external';
export type ImEventKind =
  | 'text'
  | 'artifact_ref'
  | 'fact_proposal'
  | 'task_receipt'
  | 'approval_request'
  | 'conflict_alert'
  | 'kb_pr_submitted';

export interface ImCreateParticipantInput {
  id: string;
  kind?: ImParticipantKind;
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
  contextGraphId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ImEventRecord {
  id: string;
  channelId: string;
  seq: number;
  idempotencyKey: string;
  senderId: string;
  senderKind: 'human' | 'bot' | 'agent' | 'external';
  kind: ImEventKind;
  visibility: 'public' | 'private_receipt';
  body: string;
  evidenceRefs?: ImEvidenceRef[];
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

export interface ImCreateChannelInput {
  kind: ImChannelKind;
  title: string;
  spaceId?: string;
  parentChannelId?: string;
  participantIds?: Array<string | ImCreateParticipantInput>;
}

export interface ImEventPage {
  events: ImEventRecord[];
  nextSeq: number;
  hasMore: boolean;
}

export interface ImPostEventInput {
  body: string;
  kind?: ImEventKind;
  idempotencyKey?: string;
}

export type ContextGraphNodeKind = 'fact' | 'decision' | 'hypothesis' | 'artifact' | 'task' | 'constraint' | 'summary';
export type ContextGraphNodeStatus = 'active' | 'superseded' | 'retracted';
export type ContextGraphAuthority = 'human_statement' | 'agent_proposal' | 'verified_fact' | 'system_record';

export interface ContextGraphNode {
  id: string;
  kind: ContextGraphNodeKind | string;
  content: string;
  summary?: string;
  status: ContextGraphNodeStatus | string;
  version: number;
  resourceKey?: string | null;
  authorId?: string | null;
  authority?: ContextGraphAuthority | string;
  validFrom?: string;
  validTo?: string | null;
  recordedAt?: string;
  invalidatedAt?: string | null;
  supersededBy?: string | null;
  evidenceRefs?: Array<{ kind: string; ref: string; digest?: string; label?: string }>;
}

export interface ContextGraphConflictEdge {
  id?: string;
  graphId?: string;
  sourceId: string;
  targetId: string;
  kind?: string;
  weight?: number;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export interface ContextGraphTimelineQueryInput {
  asOfValidTime?: string;
  asOfRecordedTime?: string;
  resourceKey?: string;
}

export interface ContextGraphKnowledgeBundleItem {
  nodeId: string;
  content: string;
  summary: string;
  kind: string;
  authorId?: string | null;
  authority?: string;
  evidenceRefs?: Array<{ kind: string; ref: string; digest?: string; label?: string }>;
  dependsOn?: string[];
  validFrom?: string;
}

export interface ContextGraphKnowledgeBundle {
  applied: boolean;
  graphId: string;
  generatedAt?: string;
  items: ContextGraphKnowledgeBundleItem[];
  markdown: string;
  fallbackReason?: string;
}

export interface ContextGraphNodesResult {
  applied: boolean;
  graphId: string;
  nodes: ContextGraphNode[];
  conflicts?: ContextGraphConflictEdge[];
  fallbackReason?: string;
}

export interface ContextGraphAddNodeInput {
  kind: ContextGraphNodeKind | string;
  content: string;
  summary?: string;
  resourceKey?: string;
  expectedVersion?: number;
  authority?: ContextGraphAuthority | string;
  evidenceRefs?: Array<{ kind: string; ref: string; label?: string }>;
}

export interface ContextGraphAddNodeResult {
  applied: boolean;
  graphId: string;
  node?: ContextGraphNode;
  conflict?: boolean;
  fallbackReason?: string;
}

export interface ContextGraphTimelineResult {
  applied: boolean;
  graphId: string;
  entries: ContextGraphNode[];
  fallbackReason?: string;
}

export interface ContextGraphResolveConflictResult {
  applied: boolean;
  graphId: string;
  winner?: ContextGraphNode;
  loser?: ContextGraphNode;
  fallbackReason?: string;
}

export interface ContextGraphForkResult {
  applied: boolean;
  parentGraphId: string;
  childGraphId?: string;
  copiedNodeIds?: string[];
  fallbackReason?: string;
}

export interface ContextGraphMergeResult {
  applied: boolean;
  targetGraphId: string;
  sourceGraphId: string;
  addedNodes?: ContextGraphNode[];
  conflicts?: ContextGraphConflictEdge[];
  fallbackReason?: string;
}

export type SystemBadgeLevel = 'ok' | 'warn' | 'err' | 'loading';

export interface ThreeSystemHealthSummary {
  im: { level: SystemBadgeLevel; channelCount: number; triageCount: number };
  contextGraph: {
    level: SystemBadgeLevel;
    host: string | null;
    latencyMs: number | null;
    disabled?: boolean;
    error?: string;
  };
  eakb: {
    level: SystemBadgeLevel;
    host: string | null;
    latencyMs: number | null;
    disabled?: boolean;
    error?: string;
  };
}

export interface ImBotOption {
  id: string;
  name: string;
}

export interface ImBotStatusPayload {
  channelId: string;
  botId: string;
  botName?: string;
  status: 'thinking' | 'replied' | 'skipped' | 'error';
  triggerEventId?: string;
  replyEventId?: string;
  reason?: string;
  ts: string;
}

export interface ImKbPrReceiptPayload {
  channelId: string;
  proposalId: string;
  corpusId: string;
  title: string;
  status: string;
  deduped: boolean;
  ts: string;
}

export type ImStreamNotification =
  | { type: 'im_event'; channelId: string; event: ImEventRecord }
  | { type: 'im_channel_updated'; channelId: string; channel: ImChannelRecord }
  | { type: 'im_memory_updated'; channelId: string; memory: ImSharedMemoryRecord }
  | { type: 'im_kb_pr_submitted'; channelId: string; receipt: ImKbPrReceiptPayload }
  | { type: 'im_bot_status'; channelId: string; bot: ImBotStatusPayload };

export interface ImChannelUpdateResult {
  channel: ImChannelRecord;
  autoDistill?: EakbDistillResult;
}
