export type MemoryScope =
  | 'session.scratch'
  | 'session.long'
  | 'user.memory'
  | 'team.memory'
  | 'project.memory'
  | 'library';

export type MemoryConfidence = 'low' | 'medium' | 'high';
export type MemoryVerificationState = 'unverified' | 'verified' | 'refuted';
export type MemoryTier = 'core' | 'index' | 'archive';

export class MemoryConcurrencyConflictError extends Error {
  readonly code = 'MEMORY_CONCURRENCY_CONFLICT';
  readonly currentUpdatedAt: string;
  readonly expectedUpdatedAt: string;
  readonly memoryId: string;

  constructor(memoryId: string, expectedUpdatedAt: string, currentUpdatedAt: string) {
    super(`Memory concurrency conflict for ${memoryId}: expected ${expectedUpdatedAt}, found ${currentUpdatedAt}`);
    this.name = 'MemoryConcurrencyConflictError';
    this.memoryId = memoryId;
    this.expectedUpdatedAt = expectedUpdatedAt;
    this.currentUpdatedAt = currentUpdatedAt;
  }
}

const MEMORY_SOURCE_RANK = new Map([
  ['explicit_correction', 3], ['user_explicit', 3], ['user_correction', 3],
  ['dialogue_extract', 2],
  ['dream', 1], ['daydream', 1], ['curator', 1]
]);

export function memorySourceRank(source?: string): number {
  return source === undefined ? 0 : MEMORY_SOURCE_RANK.get(source) ?? 0;
}

export function isExplicitMemorySource(source?: string): boolean {
  return memorySourceRank(source) === 3;
}

export interface MemorySourceRef { sessionId: string; messageId: string; seq?: number }

export interface AgentMemory {
  sourceRefs?: MemorySourceRef[];
  sourceMessageIds?: string[];
  sourceSeqStart?: number;
  sourceSeqEnd?: number;
  id: string;
  scope: MemoryScope;
  namespace: string;
  key: string;
  value: string;
  userId?: string;
  tenantId?: string;
  sessionId?: string;
  /** Bot namespace. Empty means shared user-level memory (legacy rows stay here). */
  agentId?: string;
  importance: number;
  source?: string;
  confidence: MemoryConfidence;
  /** Learning-loop verification status (hypothesis vs verified rule vs refuted). */
  verificationState?: MemoryVerificationState;
  /** How the agent verified or refuted this memory (evidence summary). */
  verificationEvidence?: string;
  /** Placement tier in the memory hierarchy (promoted core, on-demand index, or archived). */
  tier?: MemoryTier;
  expiresAt?: string;
  accessCount: number;
  lastAccessAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryFilter {
  /** Restrict to the selected tenant plus legacy global rows; missing tenant means global only. */
  tenantOrGlobal?: boolean;
  scope?: MemoryScope;
  namespace?: string;
  /** Explicit null means user_id IS NULL (ownerless rows); undefined means no user_id condition. */
  userId?: string | null;
  tenantId?: string;
  sessionId?: string;
  /** Exact key match (session delete / lookup). */
  key?: string;
  /** When set, only this bot's rows. */
  agentId?: string;
  /** Only rows with no agentId (shared user-level memory). */
  agentUnscoped?: boolean;
  /** FTS full-text search query */
  query?: string;
  limit?: number;
  orderBy?: 'importance' | 'recency' | 'access_count';
}

export interface User {
  id: string;
  email?: string;
  displayName?: string;
  avatarUrl?: string;
  status: string;
  createdAt: string;
}

export interface Tenant {
  id: string;
  name: string;
  createdAt: string;
}

export interface Membership {
  userId: string;
  tenantId: string;
  role: string;
}

/** Independent user profile — never retrieved by similarity. */
export interface UserProfile {
  userId: string;
  displayName?: string;
  bio?: string;
  /** Free-form facts the operator or extractors wrote (not scored). */
  facts: string[];
  preferences: string[];
  updatedAt: string;
}

export type MemoryObservationKind = 'task_end' | 'user_correction' | 'dialogue_extract' | 'dream';
export type MemoryGateStatus = 'pending' | 'accepted' | 'merged' | 'dropped' | 'rejected' | 'skipped';

export interface MemoryObservation {
  id: string;
  kind: MemoryObservationKind;
  sessionId?: string;
  userId?: string;
  agentId?: string;
  tenantId?: string;
  taskContent?: string;
  outcome?: 'success' | 'failure' | 'partial';
  toolsUsed: string[];
  rawSummary?: string;
  gate: MemoryGateStatus;
  gateReason?: string;
  writtenMemoryId?: string;
  createdAt: string;
}

export interface MemoryDreamRun {
  id: string;
  userId: string;
  tenantId?: string;
  dreamDate: string;
  status: 'running' | 'completed' | 'skipped' | 'throttled' | 'error';
  factsCount: number;
  summary?: string;
  journal?: string;
  startedAt: string;
  finishedAt?: string;
}

export type ContextSlotId = 'userProfile' | 'core' | 'working' | 'workingFile';

export interface CompiledContextSlot {
  id: ContextSlotId;
  title: string;
  text: string;
  chars: number;
  capped: boolean;
}

export interface CompiledContextPack {
  query: string;
  sections: CompiledContextSlot[];
  combined: string;
  combinedChars: number;
}
