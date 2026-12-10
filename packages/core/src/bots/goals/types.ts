import type { TaskMode } from '../../runtime/run-profile.js';

export type GoalStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'paused' | 'pending_review' | 'completed' | 'failed' | 'cancelled';
export interface GoalWait { source: string; correlationId: string; deadline?: number; description?: string }
export interface CriterionReview { index:number; status:'fulfilled'|'open'|'blocked'; refs:string[] }
export interface DeliveryPlan { evidenceKey?:string; criterion:number; missingFact:string; action:string; impact:string; estimatedUsd?:number }
export interface GoalPendingSteer { text: string; fence?: number; nonce: string; createdAt?: string }
export interface GoalRetargetPatch {
 objective?: string;
 completionCriteria?: string[];
 constraintsAppend?: string[];
 strategy?: string;
 desiredTaskMode?: TaskMode;
 steer?: string;
}
export interface GoalRetargetResult {
 goal: BotGoal;
 applied: 'queued' | 'running-fence' | 'rejected' | 'duplicate';
 revision: number;
 fence?: number;
 cancelSessionIds: string[];
 childSessionId?: string;
 reason?: string;
}
export interface GoalInspectView {
 goal: BotGoal;
 alias?: string;
 activeExecution?: Pick<GoalExecution, 'id' | 'fence' | 'strategy' | 'sessionId' | 'runRef' | 'leaseUntil' | 'status' | 'goalRevision'>;
 childRunProfile?: { mode: TaskMode; skillScope?: string; orchestrationEngine?: string };
}
export interface BotGoal {
 deliveryPlan?: DeliveryPlan;
 criteriaReview?: CriterionReview[];
 id: string; seq?: number; botId: string; sessionId: string; title: string; objective: string;
 sourceMessageId?: string; parentGoalId?: string; constraints: string[]; completionCriteria: string[];
 resources: string[]; priority: number; revision: number; status: GoalStatus;
 progress: string; nextStep?: string; blockedReason?: string; wait?: GoalWait; evidence: string[];
 budgetUsd: number; extraAttempts?: number; costUsd: number; attempts: number; noProgress: number;
 strategy?: string; desiredStrategy?: string; strategyReason?: string; desiredTaskMode?: TaskMode; pendingSteer?: GoalPendingSteer;
 activeExecutionId?: string; draining?: boolean; resumeRequested?: boolean; createdAt: string; updatedAt: string;
}
export function goalAlias(seq: number | undefined): string | undefined {
 return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? `g${seq}` : undefined;
}
export function parseGoalAliasSeq(token: string): number | undefined {
 const match = token.trim().match(/^g(\d+)$/i);
 if (!match) return undefined;
 const seq = Number(match[1]);
 return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}
export interface GoalExecution {
 id: string; goalId: string; goalRevision: number; strategy: string; owner: string; fence: number;
 leaseUntil: number; safeToRetry: boolean; status: 'running' | 'finished' | 'interrupted';
 messageStartSeq?: number; messageEndSeq?: number;
 runRef?: string; sessionId?: string; summary?: string; startedAt: string; endedAt?: string;
}
export interface GoalReport {
 deliveryPlan?: DeliveryPlan;
 criteriaReview?: CriterionReview[];
 kind: 'progress' | 'waiting' | 'blocked' | 'candidate_completed' | 'failed' | 'cancelled';
 summary: string; evidence?: string[]; verified?: boolean; wait?: GoalWait; costUsd?: number;
 eventId?: string; nextStep?: string; advanced?: boolean; correctionNeeded?: boolean; owner?: string; fence?: number;
}
export interface GoalIntent {
 kind: 'new_goal' | 'amend_goal' | 'replace_goal' | 'retarget_goal' | 'query' | 'pause' | 'resume' | 'cancel';
 goalId?: string; text?: string; sourceMessageId?: string; sessionId?: string;
 retarget?: GoalRetargetPatch;
}
export interface GoalEvent { id: string; type: string; goalId?: string; at: string; detail?: string }
export interface GoalWakeEvent { completionCandidate?: boolean; goalId?: string; executionId?: string; revision?: number; fence?: number; summary?: string; evidence?: string[]; costUsd?: number; eventId: string; source: string; correlationId: string; sessionId?: string; consumedBy: string[] }
export interface GoalSnapshot { goals: BotGoal[]; executions: GoalExecution[]; events: GoalEvent[]; processed: string[]; wakeEvents?: GoalWakeEvent[]; fence: number }
export interface GoalSettings { maxConcurrent: number; defaultBudgetUsd: number; maxAttempts: number; maxNoProgress: number; leaseMs: number; preferredStrategy: string }
export interface GoalStore {
 getDaemonControl<T>(key: string): T | undefined;
 setDaemonControl(key: string, value: unknown): void;
 isSessionWriterLive?(sessionId: string): boolean;
 getSession?(sessionId: string): { metadata?: Record<string, unknown> } | undefined;
 db?: { exec(sql: string): unknown };
}
