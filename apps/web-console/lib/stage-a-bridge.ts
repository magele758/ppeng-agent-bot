/**
 * Contract stub for Stage A three-system closed loop client & pure view models.
 * Implemented in full by shard s2-bridge-api-and-models.
 */

import type { ContextGraphHealthStatus } from './context-graph.ts';
import type {
  ContextGraphAddNodeInput,
  ContextGraphAddNodeResult,
  ContextGraphForkResult,
  ContextGraphKnowledgeBundle,
  ContextGraphMergeResult,
  ContextGraphNode,
  ContextGraphNodesResult,
  ContextGraphResolveConflictResult,
  ContextGraphTimelineResult,
  EakbDistillResult,
  EakbHealthStatus,
  EakbKnowledgeProposal,
  EakbReviewDecision,
  EakbReviewResult,
  EakbSearchResponse,
  EakbWritableAuthorityTier,
  ImChannelKind,
  ImChannelRecord,
  ImCreateChannelInput,
  ImEventRecord,
  ImPostEventInput,
  ImSharedMemoryRecord,
  ImTopicStatus,
  ImTriageItem,
  ThreeSystemHealthSummary,
} from './stage-a-bridge-types.ts';

export function buildThreeSystemHealthSummary(input: {
  channels: readonly ImChannelRecord[];
  triage: readonly ImTriageItem[];
  cgHealth: ContextGraphHealthStatus | null;
  eakbHealth: EakbHealthStatus | null;
  loading?: boolean;
}): ThreeSystemHealthSummary {
  void input;
  return {
    im: { level: 'loading', channelCount: 0, triageCount: 0 },
    contextGraph: { level: 'loading', host: null, latencyMs: null },
    eakb: { level: 'loading', host: null, latencyMs: null },
  };
}

export function filterChannelsByKind(
  channels: readonly ImChannelRecord[],
  kind: ImChannelKind | 'all',
): ImChannelRecord[] {
  void kind;
  return [...channels];
}

export function filterProposalsByStatus(
  proposals: readonly EakbKnowledgeProposal[],
  status: string,
): EakbKnowledgeProposal[] {
  void status;
  return [...proposals];
}

export function listConflictedNodes(nodes: readonly ContextGraphNode[]): ContextGraphNode[] {
  return [...nodes];
}

export function isL0ConflictResponse(status: number, body: Record<string, unknown> | null): boolean {
  void status;
  void body;
  return false;
}

export async function fetchImChannels(kind?: ImChannelKind | 'all'): Promise<ImChannelRecord[]> {
  void kind;
  return [];
}

export async function createImChannel(input: ImCreateChannelInput): Promise<ImChannelRecord> {
  void input;
  throw new Error('stub');
}

export async function updateImChannelStatus(
  channelId: string,
  topicStatus: ImTopicStatus,
  acceptedEventId?: string,
): Promise<ImChannelRecord> {
  void channelId;
  void topicStatus;
  void acceptedEventId;
  throw new Error('stub');
}

export async function fetchImEvents(channelId: string, afterSeq?: number): Promise<ImEventRecord[]> {
  void channelId;
  void afterSeq;
  return [];
}

export async function postImEvent(channelId: string, input: ImPostEventInput): Promise<{ event: ImEventRecord; deduped: boolean }> {
  void channelId;
  void input;
  throw new Error('stub');
}

export async function fetchImMemories(channelId: string): Promise<ImSharedMemoryRecord[]> {
  void channelId;
  return [];
}

export async function upsertImMemory(
  channelId: string,
  input: { scopeKind: ImSharedMemoryRecord['scopeKind']; key: string; value: string },
): Promise<ImSharedMemoryRecord> {
  void channelId;
  void input;
  throw new Error('stub');
}

export async function fetchImTriage(): Promise<ImTriageItem[]> {
  return [];
}

export async function fetchContextGraphHealth(): Promise<ContextGraphHealthStatus> {
  throw new Error('stub');
}

export async function fetchContextGraphNodes(graphId: string): Promise<ContextGraphNodesResult> {
  void graphId;
  throw new Error('stub');
}

export async function addContextGraphNodeApi(
  graphId: string,
  input: ContextGraphAddNodeInput,
): Promise<ContextGraphAddNodeResult> {
  void graphId;
  void input;
  throw new Error('stub');
}

export async function queryContextGraphTimelineApi(
  graphId: string,
  input: { asOfValidTime?: string; resourceKey?: string },
): Promise<ContextGraphTimelineResult> {
  void graphId;
  void input;
  throw new Error('stub');
}

export async function resolveContextGraphConflictApi(
  graphId: string,
  winnerNodeId: string,
  loserNodeId: string,
): Promise<ContextGraphResolveConflictResult> {
  void graphId;
  void winnerNodeId;
  void loserNodeId;
  throw new Error('stub');
}

export async function forkContextGraphApi(graphId: string, name?: string): Promise<ContextGraphForkResult> {
  void graphId;
  void name;
  throw new Error('stub');
}

export async function mergeContextGraphApi(targetGraphId: string, sourceGraphId: string): Promise<ContextGraphMergeResult> {
  void targetGraphId;
  void sourceGraphId;
  throw new Error('stub');
}

export async function exportContextGraphBundleApi(graphId: string): Promise<ContextGraphKnowledgeBundle> {
  void graphId;
  throw new Error('stub');
}

export async function fetchEakbHealth(): Promise<EakbHealthStatus> {
  throw new Error('stub');
}

export async function fetchEakbProposals(status?: string): Promise<EakbKnowledgeProposal[]> {
  void status;
  return [];
}

export async function createEakbProposalApi(input: {
  corpus_id: string;
  title: string;
  content: string;
  target_doc_id?: string;
  authority_tier: EakbWritableAuthorityTier;
}): Promise<{ proposal: EakbKnowledgeProposal; deduped: boolean }> {
  void input;
  throw new Error('stub');
}

export async function reviewEakbProposalApi(
  proposalId: string,
  input: { decision: EakbReviewDecision; review_note?: string; allow_override_l0?: boolean },
): Promise<EakbReviewResult> {
  void proposalId;
  void input;
  throw new Error('stub');
}

export async function distillBundleToEakbApi(input: {
  bundle: ContextGraphKnowledgeBundle;
  corpusId?: string;
  title?: string;
  targetDocId?: string;
  channelId?: string;
}): Promise<EakbDistillResult> {
  void input;
  throw new Error('stub');
}

export async function searchEakbApi(query: string, limit?: number): Promise<EakbSearchResponse> {
  void query;
  void limit;
  return { hits: [] };
}
