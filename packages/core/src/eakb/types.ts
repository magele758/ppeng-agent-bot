/**
 * EAKB Knowledge PR wire types. Field names match the enterprise-agentic-kb
 * JSON contract (`corpus_id`, `authority_tier`, `evidence_refs`, ...).
 */

export type EakbAuthorityTier = 'l0_authoritative' | 'l1_verified_agent' | 'l2_agent_draft';
export type EakbWritableAuthorityTier = 'l1_verified_agent' | 'l2_agent_draft';
export type EakbProposalStatus = 'pending' | 'approved' | 'rejected' | 'merged';
export type EakbReviewDecision = 'approve' | 'reject';

export interface EakbDocumentRef {
  corpus_id: string;
  doc_id: string;
  version_id: string;
}

export interface EakbSpanRef {
  doc_ref: EakbDocumentRef;
  chunk_id?: string;
  section_id?: string;
  page?: number;
  char_start?: number;
  char_end?: number;
}

export interface EakbProposalEvidenceRef {
  kind: string;
  ref: string;
  doc_ref?: EakbDocumentRef;
  digest?: string;
  excerpt?: string;
}

export interface EakbSearchHybridRequest {
  query: string;
  corpus_ids?: string[];
  doc_types?: string[];
  departments?: string[];
  tags?: string[];
  limit?: number;
  strategy?: string;
}

export interface EakbSearchHybridHit {
  span_ref?: EakbSpanRef | Record<string, unknown>;
  title?: string;
  section_path?: string;
  snippet?: string;
  score?: number;
  [key: string]: unknown;
}

export interface EakbSearchHybridResponse {
  status?: string;
  hits?: EakbSearchHybridHit[];
  [key: string]: unknown;
}

export interface EakbReadSpanRequest {
  span_ref: EakbSpanRef | Record<string, unknown> | string;
  max_chars?: number;
  cursor?: string;
}

export interface EakbReadSpanResponse {
  status?: string;
  content?: string;
  title?: string;
  [key: string]: unknown;
}

export interface CreateProposalRequest {
  corpus_id: string;
  target_doc_id?: string;
  title: string;
  doc_type?: string;
  department?: string;
  tags?: string[];
  authority_tier: EakbWritableAuthorityTier;
  content: string;
  evidence_refs: EakbProposalEvidenceRef[];
  source_graph_id?: string;
  source_channel_id?: string;
  idempotency_key?: string;
  metadata?: Record<string, unknown>;
}

export interface EakbKnowledgeProposal {
  proposal_id: string;
  tenant_id?: string;
  corpus_id: string;
  target_doc_id?: string;
  title: string;
  doc_type?: string;
  department?: string;
  tags?: string[];
  authority_tier: EakbAuthorityTier | string;
  content: string;
  content_sha256?: string;
  evidence_refs?: EakbProposalEvidenceRef[];
  source_graph_id?: string;
  source_channel_id?: string;
  idempotency_key?: string;
  proposer_id?: string;
  status: EakbProposalStatus | string;
  reviewer_id?: string;
  review_note?: string;
  merged_doc_ref?: EakbDocumentRef;
  superseded_version_ids?: string[];
  metadata?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
  decided_at?: string;
}

export interface CreateProposalResponse {
  proposal: EakbKnowledgeProposal;
  deduped: boolean;
}

export interface ListEakbProposalsQuery {
  status?: EakbProposalStatus | string;
  corpus_id?: string;
  source_graph_id?: string;
  limit?: number;
}

export interface ListEakbProposalsResponse {
  proposals: EakbKnowledgeProposal[];
}

export interface ReviewProposalRequest {
  decision: EakbReviewDecision | string;
  review_note?: string;
  allow_override_l0?: boolean;
}

export interface ReviewProposalResponse {
  proposal: EakbKnowledgeProposal;
}

export interface EakbHealthzResponse {
  status?: string;
  uptime_s?: number;
  [key: string]: unknown;
}

/** Context Graph v0.3 knowledge-bundle shape consumed by the distillation bridge. */
export interface EakbKnowledgeBundleItem {
  id?: string;
  nodeId?: string;
  kind?: string;
  title?: string;
  text?: string;
  content?: string;
  summary?: string;
  markdown?: string;
  evidenceRefs?: EakbKnowledgeBundleEvidenceRef[];
  evidence_refs?: EakbKnowledgeBundleEvidenceRef[];
  [key: string]: unknown;
}

export interface EakbKnowledgeBundleEvidenceRef {
  kind?: string;
  ref?: string;
  digest?: string;
  label?: string;
  excerpt?: string;
  doc_ref?: EakbDocumentRef;
  docRef?: EakbDocumentRef;
  [key: string]: unknown;
}

export interface EakbKnowledgeBundle {
  graphId?: string;
  graph_id?: string;
  exportedAt?: string;
  generatedAt?: string;
  items?: EakbKnowledgeBundleItem[];
  markdown?: string;
  summary?: string;
  evidenceRefs?: EakbKnowledgeBundleEvidenceRef[];
  evidence_refs?: EakbKnowledgeBundleEvidenceRef[];
  [key: string]: unknown;
}

export interface EakbConflictDetails {
  code?: string;
  message?: string;
  requestId?: string;
  body?: Record<string, unknown>;
}

export interface EakbCallSuccess<T> {
  ok: true;
  statusCode: number;
  data: T;
  reason?: undefined;
  conflict?: undefined;
}

export interface EakbCallFailure {
  ok: false;
  statusCode?: number;
  reason: string;
  data?: undefined;
  conflict?: EakbConflictDetails;
}

export type EakbCallResult<T> = EakbCallSuccess<T> | EakbCallFailure;

export interface EakbHealthStatus {
  configured: boolean;
  enabled: boolean;
  reachable: boolean;
  endpointHost: string | null;
  status: string | null;
  latencyMs: number | null;
  error?: string;
}

export interface DistillGraphToEakbApplied {
  applied: true;
  proposal: EakbKnowledgeProposal;
  deduped: boolean;
  request: CreateProposalRequest;
  fallbackReason?: undefined;
  conflict?: undefined;
}

export interface DistillGraphToEakbFallback {
  applied: false;
  fallbackReason: string;
  statusCode?: number;
  conflict?: EakbConflictDetails;
  proposal?: undefined;
  deduped?: undefined;
  request?: CreateProposalRequest;
}

export type DistillGraphToEakbOutcome = DistillGraphToEakbApplied | DistillGraphToEakbFallback;
