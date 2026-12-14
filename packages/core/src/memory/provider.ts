import type {
  AgentMemory,
  MemoryConfidence,
  MemoryFilter,
  MemoryScope,
  MemoryTier,
  MemoryVerificationState,
  UserProfile
} from './types.js';

export interface MemoryWritePayload {
  id?: string;
  scope: MemoryScope;
  namespace: string;
  key: string;
  value: string;
  userId?: string;
  tenantId?: string;
  sessionId?: string;
  agentId?: string;
  importance?: number;
  source?: string;
  sourceRefs?: AgentMemory['sourceRefs'];
  confidence?: MemoryConfidence;
  verificationState?: MemoryVerificationState;
  verificationEvidence?: string;
  tier?: MemoryTier;
  expiresAt?: string;
  createdAt?: string;
  /** Optimistic concurrency guard: fails with MemoryConcurrencyConflictError if existing updatedAt differs. */
  expectedUpdatedAt?: string;
}

export interface MemoryRevisionPatch {
  value: string;
  source?: string;
  sourceRefs?: AgentMemory['sourceRefs'];
  confidence?: MemoryConfidence;
  verificationState?: MemoryVerificationState;
  verificationEvidence?: string;
  tier?: MemoryTier;
  reason?: string;
}

export interface MemoryOptimisticWriteResult {
  ok: boolean;
  conflict?: boolean;
  entry?: AgentMemory;
  previous?: AgentMemory | null;
  currentUpdatedAt?: string;
}

/**
 * Storage-agnostic MemoryProvider port.
 * Default in-process implementation is SQLite-backed AgentMemoryStore;
 * external hosts or future remote adapters implement this exact contract.
 */
export interface MemoryProvider {
  set(memory: MemoryWritePayload): AgentMemory;
  setIfUnchanged(memory: MemoryWritePayload & { expectedUpdatedAt?: string }): MemoryOptimisticWriteResult;
  get(opts: {
    scope: MemoryScope;
    namespace: string;
    key: string;
    userId?: string;
    tenantId?: string;
    sessionId?: string;
    agentId?: string;
  }): AgentMemory | null;
  getEntryById(id: string): AgentMemory | null;
  search(filter?: MemoryFilter): AgentMemory[];
  delete(id: string): void;
  reviseEntry(id: string, patch: MemoryRevisionPatch): AgentMemory | null;
  deprecateEntry(id: string, reason?: string): boolean;
  getUserProfile(userId: string): UserProfile | null;
  upsertUserProfile(profile: Omit<UserProfile, 'updatedAt'>): UserProfile;
}
