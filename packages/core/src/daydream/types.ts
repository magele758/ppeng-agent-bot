import type { DatabaseSync } from 'node:sqlite';
export interface DaydreamSettings {
  enabled: boolean;
  timezone: string;
  dailyAt: string;
  memoryPolicy: 'auto' | 'review';
  skillPolicy: 'propose' | 'autoPrivate';
  collaborationEnabled: boolean;
  effectiveFrom: string;
  /** Optional custom goal guiding what this Bot's offline reflection focuses on. */
  focusGoal?: string;
  /** Optional list of fact types/clauses that must be quoted verbatim and never lossy-summarized. */
  verbatimRules?: string[];
  /** Enable transcript-grounded verification and revision/deprecation of existing memories. */
  auditEnabled?: boolean;
  /** Enable incremental Markdown wiki consolidation and link repair after daydream runs. */
  wikiEnabled?: boolean;
}
export interface DaydreamBot {
  id: string;
  tenantId?: string;
  userId?: string;
  /** False when this Bot has no conversation left to review. */
  runnable?: boolean;
}
export interface DaydreamArtifactRef {
  id: string;
  version: number;
  kind: 'memory' | 'skill';
  content?: string;
}
export interface DaydreamEvidence {
  outcome?: 'success' | 'failure';
  sourceSuppressed?: boolean;
  derivedFrom?: DaydreamArtifactRef[];
  sessionId: string;
  messageId: string;
  seq?: number;
  role: string;
  content: string;
  createdAt: string;
}
export interface DaydreamCandidate {
  conflict?: boolean;
  derivedFrom?: DaydreamArtifactRef[];
  kind: 'memory' | 'skill';
  /** Action for memory candidates: create new, revise existing targetMemoryId, or deprecate targetMemoryId. */
  action?: 'create' | 'revise' | 'deprecate';
  /** Existing AgentMemory.id being verified/revised/deprecated against transcript ground truth. */
  targetMemoryId?: string;
  /** Verification status observed from transcript evidence. */
  verificationState?: 'unverified' | 'verified' | 'refuted';
  content: string;
  name?: string;
  description?: string;
  category?: 'fact' | 'preference' | 'entity' | 'concept';
  evidenceIds: string[];
  evidenceRefs?: DaydreamEvidence[];
  shareable: boolean;
  reason: string;
}
export interface DaydreamOutput {
  candidate: DaydreamCandidate;
  status: 'pending' | 'saved' | 'rejected';
  artifactId?: string;
  error?: string;
}
export interface DaydreamRun {
  id: string;
  botId: string;
  tenantId?: string;
  date: string;
  timezone: string;
  status: 'queued' | 'running' | 'partial' | 'completed' | 'failed' | 'cancelled';
  checkpoint: number;
  inputs: DaydreamEvidence[];
  outputs: DaydreamOutput[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface DaydreamDeps {
  db: DatabaseSync;
  settingsStore: {
    getDaemonControl(key: string): unknown;
    setDaemonControl(key: string, value: unknown): void;
  };
  listBots(): DaydreamBot[];
  /** Looks up one Bot without listing every Bot; falls back to listBots when absent. */
  getBot?(botId: string): DaydreamBot | undefined;
  readEvidence(botId: string, date: string, timezone: string): Promise<DaydreamEvidence[]>;
  complete(botId: string, input: {
    system: string;
    user: string;
  }): Promise<string>;
  saveMemory(botId: string, candidate: DaydreamCandidate, idempotencyKey: string): Promise<string | null>;
  reviseMemory?(botId: string, candidate: DaydreamCandidate, idempotencyKey: string): Promise<{ artifactId: string | null; requiresReview?: boolean }>;
  deprecateMemory?(botId: string, candidate: DaydreamCandidate, idempotencyKey: string): Promise<{ artifactId: string | null; requiresReview?: boolean }>;
  updateWiki?(botId: string, run: DaydreamRun): Promise<void>;
  captureSkill(botId: string, candidate: DaydreamCandidate, idempotencyKey: string, autoInstall: boolean): Promise<string | null>;
  rejectSkill?(botId: string, artifactId: string): Promise<void>;
  submitKnowledge?(botId: string, candidate: DaydreamCandidate, artifactId: string, runId: string): Promise<unknown>;
  getSharedArtifacts?(botId: string): Promise<DaydreamArtifactRef[]>;
  getContext?(botId: string): Promise<string>;
  defaultTimezone?: string;
  now?: () => number;
}
