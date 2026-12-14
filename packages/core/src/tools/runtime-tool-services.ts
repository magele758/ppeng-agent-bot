import type { BotMemorySession } from '../memory/bot-memory-scope.js';
import type { MemoryScope, MemoryVerificationState } from '../memory/types.js';

export interface UpsertAgentMemoryInput {
  scope: MemoryScope;
  namespace: string;
  key: string;
  value: string;
  sessionId?: string;
  userId?: string;
  tenantId?: string;
  agentId?: string;
  verificationState?: MemoryVerificationState;
  verificationEvidence?: string;
  expectedUpdatedAt?: string;
}

export interface UpsertAgentMemoryReceipt {
  previous?: unknown;
  entry?: unknown;
  conflict?: boolean;
  currentUpdatedAt?: string;
}

export interface DeleteAgentMemoryInput {
  scope: MemoryScope;
  namespace: string;
  key: string;
  session: BotMemorySession & { id: string };
  sessionId?: string;
  userId?: string | null;
  tenantId?: string;
  tenantOrGlobal?: boolean;
  agentId?: string;
  agentUnscoped?: boolean;
}

export interface MemoryToolServices {
  currentUserText?(sessionId: string): Promise<string>;
  upsertSessionMemory(
    sessionId: string,
    scope: 'scratch' | 'long',
    key: string,
    value: string,
    metadata?: Record<string, unknown>
  ): Promise<void | { previous?: unknown }>;
  listSessionMemory(sessionId: string, scope?: 'scratch' | 'long'): Promise<unknown[]>;
  deleteSessionMemory(sessionId: string, scope: 'scratch' | 'long', key: string): Promise<boolean>;
  deleteAgentMemory?(input: DeleteAgentMemoryInput): Promise<boolean>;
}
