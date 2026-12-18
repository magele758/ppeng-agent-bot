import { createHash } from 'node:crypto';
import { MemorySuppressedError, suppressionFactKey } from './deletion-suppression.js';
/**
 * Gated write + semantic-merge persist. Used by memory_set, curator, extract, dreamer.
 */

import { createLogger } from '../logger.js';
import { evaluateMemoryWrite, type MemoryWriteKind } from './memory-gate.js';
import {
  classifySemanticMerge,
  findSimilarSemanticFact,
  hasExplicitSemanticCorrection,
  stripSemanticCorrectionPrefix,
  type SemanticCategory,
  type SemanticMergeDecision
} from './memory-semantic-merge.js';
import type { MemorySteeringMode } from './memory-settings.js';
import type { AgentMemoryStore } from './store.js';
import {
  isExplicitMemorySource,
  memorySourceRank,
  type AgentMemory,
  type MemoryConfidence,
  type MemoryScope,
  type MemoryTier,
  type MemoryVerificationState
} from './types.js';

const USER_WRITE_SOURCES = new Set(['explicit_correction', 'user_explicit', 'user']);
const WEAK_SOURCES = new Set(['dream', 'daydream', 'curator']);

function isUserWriteSource(source: string): boolean {
  return USER_WRITE_SOURCES.has(source);
}

function isWeakSource(source: string): boolean {
  return WEAK_SOURCES.has(source);
}

function isProtectedMemory(row: AgentMemory): boolean {
  return row.confidence === 'high' || isExplicitMemorySource(row.source);
}

/** Dream, daydream, and curator never promote a row to high. */
function cappedConfidence(source: string, pin: boolean, existing?: MemoryConfidence): MemoryConfidence {
  if (isWeakSource(source)) return existing ?? 'medium';
  if (pin) return 'high';
  return existing ?? 'medium';
}

const log = createLogger('memory-writer');

export interface GatedWriteInput {
  scope: MemoryScope;
  namespace: string;
  key: string;
  value: string;
  userId?: string;
  tenantId?: string;
  sessionId?: string;
  importance?: number;
  source?: string;
  sourceRefs?: AgentMemory['sourceRefs'];
  kind?: MemoryWriteKind;
  taskContent?: string;
  toolsUsed?: string[];
  minTaskTools?: number;
  steeringMode?: MemorySteeringMode;
  verificationState?: MemoryVerificationState;
  verificationEvidence?: string;
  tier?: MemoryTier;
  expectedUpdatedAt?: string;
  outcome?: 'success' | 'failure' | 'partial';
  metadata?: Record<string, unknown>;
  /** Bot namespace. Omit to keep the shared (agent_id IS NULL) pool. */
  agentId?: string;
}

export interface GatedWriteResult {
  ok: boolean;
  reason: string;
  entry?: AgentMemory;
}

export function gatedMemorySet(store: AgentMemoryStore, input: GatedWriteInput): GatedWriteResult {
  try { return gatedMemorySetInner(store, input); }
  catch (error) { if (error instanceof MemorySuppressedError) return { ok: false, reason: error.reason }; throw error; }
}
function gatedMemorySetInner(store: AgentMemoryStore, input: GatedWriteInput): GatedWriteResult {
  const gate = evaluateMemoryWrite({
    value: input.value,
    key: input.key,
    kind: input.kind,
    taskContent: input.taskContent,
    toolsUsed: input.toolsUsed,
    minTaskTools: input.minTaskTools,
    steeringMode: input.steeringMode,
    verificationState: input.verificationState,
    verificationEvidence: input.verificationEvidence,
    outcome: input.outcome,
    metadata: input.metadata
  });
  if (!gate.allow) {
    log.debug(`memory write rejected: ${gate.reason}`);
    return { ok: false, reason: gate.reason };
  }
  const entry = store.set({
    scope: input.scope,
    namespace: input.namespace,
    key: input.key,
    value: input.value,
    userId: input.userId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    agentId: input.agentId?.trim() || undefined,
    importance: input.importance ?? 0.5,
    source: input.source ?? 'gated',
    sourceRefs: input.sourceRefs,
    confidence: 'medium',
    verificationState: input.verificationState,
    verificationEvidence: input.verificationEvidence,
    tier: input.tier,
    expectedUpdatedAt: input.expectedUpdatedAt
  });
  return { ok: true, reason: gate.reason, entry };
}

function saveSemanticFactInner(
  store: AgentMemoryStore,
  input: {
    userId: string;
    tenantId?: string;
    sessionId?: string;
    category: SemanticCategory;
    content: string;
    importance?: number;
    source?: string;
    sourceRefs?: AgentMemory['sourceRefs'];
    steeringMode?: MemorySteeringMode;
    verificationState?: MemoryVerificationState;
    verificationEvidence?: string;
    tier?: MemoryTier;
    /** When set, merge and insert stay inside this bot namespace. */
    agentId?: string;
  }
): { id: string; merged: boolean } | null {
  const gate = evaluateMemoryWrite({
    value: input.content,
    kind: 'semantic',
    key: `${input.category}:`,
    steeringMode: input.steeringMode,
    verificationState: input.verificationState,
    verificationEvidence: input.verificationEvidence
  });
  if (!gate.allow) return null;

  const source = input.source ?? 'dialogue_extract';
  const userSource = isUserWriteSource(source);
  const persistedIncoming = stripSemanticCorrectionPrefix(input.content).trim();
  if (!persistedIncoming) return null;
  const agentId = input.agentId?.trim() || undefined;
  store.assertNotSuppressed(
    { scope: 'user.memory', userId: input.userId, tenantId: input.tenantId, agentId, value: input.content },
    { matchSubstrings: true }
  );
  const agentFilter = agentId ? { agentId } : { agentUnscoped: true as const };
  const listed = store.search({
    scope: 'user.memory',
    userId: input.userId,
    tenantId: input.tenantId,
    limit: 40,
    orderBy: 'recency',
    ...agentFilter
  });
  const queried = input.content.trim()
    ? store.search({
        scope: 'user.memory',
        userId: input.userId,
        tenantId: input.tenantId,
        query: input.content.slice(0, 24),
        limit: 16,
        ...agentFilter
      })
    : [];
  const seen = new Set<string>();
  const candidates = [...listed, ...queried]
    .filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return m.namespace === 'semantic' || m.namespace === input.category;
    })
    .map((m) => ({
      id: m.id,
      content: m.value,
      category: categoryFromKey(m.key, m.namespace)
    }));

  const hit = findSimilarSemanticFact({
    content: input.content,
    category: input.category,
    candidates
  });

  const applyMerge = (existing: AgentMemory, decision: SemanticMergeDecision): { id: string; merged: boolean } | null => {
    if (decision.action === 'conflict') return null;
    const weak = isWeakSource(source);
    const protectedRow = isProtectedMemory(existing);
    if (weak && protectedRow) {
      if (decision.action === 'duplicate') return { id: existing.id, merged: true };
      return null;
    }
    const verifiedConfirmation = decision.action === 'duplicate'
      || decision.reason === 'adds_detail'
      || decision.reason === 'empty_existing_fact';
    const replacing = decision.action === 'supersedes';
    const pin = !weak && decision.reason !== 'appended_clause' && (userSource || verifiedConfirmation);
    const updated = store.set({
      scope: existing.scope,
      namespace: existing.namespace,
      key: existing.key,
      value: stripSemanticCorrectionPrefix(decision.mergedContent).trim() || persistedIncoming,
      userId: existing.userId,
      tenantId: existing.tenantId,
      sessionId: existing.sessionId,
      agentId: existing.agentId,
      importance: Math.max(existing.importance, input.importance ?? 0.7),
      source: !replacing && existing.source && memorySourceRank(existing.source) >= memorySourceRank(source) ? existing.source : source,
      sourceRefs: [...(existing.sourceRefs ?? []), ...(input.sourceRefs ?? [])],
      confidence: cappedConfidence(source, pin, existing.confidence),
      verificationState: input.verificationState ?? existing.verificationState,
      verificationEvidence: input.verificationEvidence ?? existing.verificationEvidence,
      tier: input.tier ?? existing.tier,
      expiresAt: existing.expiresAt
    });
    return { id: updated.id, merged: true };
  };

  if (hit) {
    const existing = store.getEntryById(hit.id);
    if (!existing) return null;
    const decision = classifySemanticMerge(existing.value, input.content, {
      requireExplicitSupersession: existing.confidence === 'high' && !userSource
    });
    if (decision.action === 'conflict' && decision.reason !== 'distinct_scheduled_action') {
      noteUnresolvedSemanticConflict(store, existing, source, input.content);
      return null;
    }
    if (decision.action !== 'conflict') {
      clearResolvedSemanticConflict(store, existing.id, source, input.content, decision.action);
      return applyMerge(existing, decision);
    }
  }

  const identity = {
    scope: 'user.memory' as const,
    namespace: 'semantic',
    userId: input.userId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    agentId
  };
  let key = `${input.category}:${slugKey(input.content)}`;
  let collided = store.findExact({ ...identity, key });
  if (collided && !sameStoredFact(collided.value, persistedIncoming)) {
    key = disambiguatedFactKey(input.category, persistedIncoming, key);
    collided = store.findExact({ ...identity, key });
    if (collided && !sameStoredFact(collided.value, persistedIncoming)) return null;
  }
  if (collided && sameStoredFact(collided.value, persistedIncoming)) {
    return applyMerge(collided, { action: 'duplicate', mergedContent: collided.value, reason: 'already_recorded' });
  }

  const created = store.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key,
    value: persistedIncoming,
    userId: input.userId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    agentId,
    importance: input.importance ?? 0.7,
    source,
    sourceRefs: input.sourceRefs,
    confidence: cappedConfidence(source, !isWeakSource(source) && (userSource || hasExplicitSemanticCorrection(input.content))),
    verificationState: input.verificationState,
    verificationEvidence: input.verificationEvidence,
    tier: input.tier
  });
  return { id: created.id, merged: false };
}

function noteUnresolvedSemanticConflict(
  store: AgentMemoryStore,
  existing: AgentMemory,
  source: string,
  content: string
): void {
  if (isUserWriteSource(source) && hasExplicitSemanticCorrection(content)) return;
  const factKey = suppressionFactKey(existing.value) || existing.key;
  if (!factKey) return;
  store.noteSemanticConflict(existing.id, factKey);
}

function clearResolvedSemanticConflict(
  store: AgentMemoryStore,
  memoryId: string,
  source: string,
  content: string,
  action: SemanticMergeDecision['action']
): void {
  if (action !== 'supersedes') return;
  if (!isUserWriteSource(source) || !hasExplicitSemanticCorrection(content)) return;
  store.clearSemanticConflict(memoryId);
}

function sameStoredFact(stored: string, incoming: string): boolean {
  return stored.trim() === incoming.trim();
}

function disambiguatedFactKey(category: string, content: string, base: string): string {
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  return `${base}_${hash}`.startsWith(`${category}:`) ? `${base}_${hash}` : `${category}:${hash}`;
}

function categoryFromKey(key: string, namespace: string): string {
  const head = key.split(':')[0];
  if (head && ['fact', 'preference', 'entity', 'concept'].includes(head)) return head;
  if (['fact', 'preference', 'entity', 'concept'].includes(namespace)) return namespace;
  return 'fact';
}

function slugKey(content: string): string {
  const s = content.replace(/\s+/g, '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
  return (s.slice(0, 32) || 'fact') + '_' + String(content.length);
}

export function saveSemanticFact(store: AgentMemoryStore, input: Parameters<typeof saveSemanticFactInner>[1]): ReturnType<typeof saveSemanticFactInner> {
  try { return saveSemanticFactInner(store, input); }
  catch (error) { if (error instanceof MemorySuppressedError) return null; throw error; }
}
