import { failedQuality, qualityPassed, type QualityReport } from '../quality/gate.js';
import { nowIso } from '../id.js';
import { evaluateUsdBudget, sumSessionCostsUsd } from '../orchestrator/budget-guard.js';
import type { SessionRecord } from '../types.js';
import {
  admitSwarmHandoff,
  admittedSwarmWorkerMetadata,
  deliveryEvidenceFromReview,
  evaluateSwarmDelivery,
  type TrustedSwarmHostContext,
} from '../trajectory-handoff/swarm-entry.js';
import { resolvePatternBDispatch, type PatternBExecutorConfig } from '../trajectory-handoff/pattern-b-swarm.js';
import { SwarmStore, createSwarmId } from './store.js';
import type { SwarmRole, SwarmRun, SwarmTask, SwarmTaskStatus } from './types.js';
const ROLE_AGENT: Record<SwarmRole, string> = {
  planner: 'planner',
  researcher: 'researcher',
  implementer: 'implementer',
  reviewer: 'reviewer',
  evaluator: 'evaluator',
  sre: 'sre-oncall',
  security: 'general'
};

const TERMINAL_TASK: SwarmTaskStatus[] = ['done', 'failed'];
const ACTIVE_RUN = ['pending', 'planning', 'running', 'reviewing'] as const;

const ACTIVE_HANDOFF_STATE: Record<string, true> = {
  planner_readonly: true,
  plan_ready: true,
  executor_write: true,
  planner_repair: true,
};

export interface SwarmExecutorDeps {
  store: SwarmStore;
  reviewTask?: (run: SwarmRun, task: SwarmTask, session: SessionRecord) => Promise<QualityReport>;
  listSessions: () => SessionRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  createTeammateSession: (input: {
    name: string;
    role: string;
    prompt: string;
    taskId?: string;
    parentSessionId?: string;
    background?: boolean;
    metadata?: Record<string, unknown>;
  }) => SessionRecord;
  runSession: (sessionId: string) => Promise<void>;
  enqueueSchedulerWake: (sessionId: string, reason: string) => void;
  /** True when teammate session has produced work (not merely created idle). */
  sessionTeammateFinished: (sessionId: string) => boolean;
  /** Host-only. Missing callback keeps the handoff entry closed. */
  trustedHandoff?: (run: SwarmRun) => TrustedSwarmHostContext | null;
  /** Explicit switch. Anything other than true leaves the entry closed. */
  swarmHandoffEntryEnabled?: boolean;
  /** Explicit off wins over the entry switch. */
  swarmHandoffExplicitOff?: boolean;
  /** Separate from the independent Swarm switch. Missing/false keeps flywheel admission closed. */
  flywheelHandoffEntryEnabled?: boolean;
  /** Flywheel explicit off does not close the independent Swarm entry. */
  flywheelHandoffExplicitOff?: boolean;
  /** Independent Pattern B isolation. Missing keeps isolation off. */
  patternB?: PatternBExecutorConfig;
}

export class SwarmExecutor {
  private readonly launching = new Set<string>();
  private swarmHandoffEntryEnabled: boolean;
  private entryExplicitOff: boolean;
  private flywheelHandoffEntryEnabled: boolean;
  private flywheelEntryExplicitOff: boolean;
  private patternBEnabled: boolean;
  private patternBExplicitOff: boolean;

  constructor(private readonly deps: SwarmExecutorDeps) {
    this.swarmHandoffEntryEnabled = deps.swarmHandoffEntryEnabled === true;
    this.entryExplicitOff = deps.swarmHandoffExplicitOff === true;
    this.flywheelHandoffEntryEnabled = deps.flywheelHandoffEntryEnabled === true;
    this.flywheelEntryExplicitOff = deps.flywheelHandoffExplicitOff === true;
    this.patternBEnabled = deps.patternB?.enabled === true;
    this.patternBExplicitOff = deps.patternB?.explicitOff === true;
  }

  /** Close or reopen the approved independent-swarm entry without rebuilding the host. */
  setSwarmHandoffEntryEnabled(enabled: boolean): void {
    this.swarmHandoffEntryEnabled = enabled === true;
    this.entryExplicitOff = enabled !== true;
  }

  /** Close or reopen the flywheel composition entry without touching independent Swarm. */
  setFlywheelHandoffEntryEnabled(enabled: boolean): void {
    this.flywheelHandoffEntryEnabled = enabled === true;
    this.flywheelEntryExplicitOff = enabled !== true;
  }

  /** Stop or resume Pattern B admission. This does not delete persisted isolation records. */
  setPatternBIsolationEnabled(enabled: boolean): void {
    this.patternBEnabled = enabled === true;
    this.patternBExplicitOff = enabled !== true;
  }

  private launchTeammate(sessionId: string, runId: string): void {
    if (this.launching.has(sessionId)) return;
    this.launching.add(sessionId);
    void Promise.resolve()
      .then(() => {
        const status = this.deps.store.getRun(runId)?.status;
        if (status === 'running' || status === 'planning') return this.deps.runSession(sessionId);
      })
      .catch(() => {
        const taskId = this.taskIdForSession(sessionId);
        const task = taskId
          ? this.deps.store.listTasks(runId).find((item) => item.id === taskId)
          : this.deps.store.listTasks(runId).find((item) => item.artifacts.includes(`session:${sessionId}`));
        if (task && task.status === 'in_progress') this.deps.store.updateTask(task.id, { status: 'failed' });
        this.deps.enqueueSchedulerWake(sessionId, 'swarm.task');
      })
      .finally(() => {
        this.launching.delete(sessionId);
      });
  }

  private ticking = false;

  async tick(nowMs: number = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try { await this.tickOnce(nowMs); } finally { this.ticking = false; }
  }

  private async tickOnce(nowMs: number): Promise<void> {
    for (const run of this.deps.store.getTimedOutRuns(nowMs)) {
      this.deps.store.updateRunStatus(run.id, 'failed');
    }

    for (const status of ['running', 'planning'] as const) {
      const runs = this.deps.store.listRuns({ status, limit: 50 });
      for (const run of runs) {
        // pipeline is the supported strategy; others fail closed with a clear review note
        if (run.strategy !== 'pipeline') {
          if (run.status === 'planning' || run.status === 'running') {
            this.deps.store.updateRunStatus(run.id, 'failed');
            this.deps.store.addReview({
              id: createSwarmId('srev'),
              swarmRunId: run.id,
              taskId: '',
              reviewerAgentId: 'system',
              role: 'evaluator',
              scores: { correctness: 0 },
              passed: false,
              feedback: `Unsupported swarm strategy "${run.strategy}" (only pipeline is implemented).`,
              createdAt: nowIso()
            });
          }
          continue;
        }
        await this.tickRun(run);
      }
    }
  }

  /** Start a pending run (API entry). */
  startRun(runId: string, seedTasks?: Array<Partial<SwarmTask> & { title: string }>): SwarmRun | null {
    const run = this.deps.store.getRun(runId);
    if (!run || run.status !== 'pending') return null;

    if (seedTasks?.length) {
      for (const t of seedTasks) {
        this.deps.store.createTask({
          id: createSwarmId('stask'),
          swarmRunId: runId,
          title: t.title,
          description: t.description,
          status: 'pending',
          requiredRole: t.requiredRole ?? 'implementer',
          ownerAgentId: t.ownerAgentId,
          capabilityTags: t.capabilityTags ?? [],
          acceptanceCriteria: t.acceptanceCriteria ?? [],
          artifacts: t.artifacts ?? [],
          blockedBy: t.blockedBy ?? [],
          budget: t.budget,
          createdAt: nowIso(),
          updatedAt: nowIso()
        });
      }
    }

    this.deps.store.updateRunStatus(runId, 'running');
    return this.deps.store.getRun(runId);
  }

  private isDispatchable(runId: string): boolean {
    const status = this.deps.store.getRun(runId)?.status;
    return status === 'running' || status === 'planning';
  }

  private async tickRun(run: SwarmRun): Promise<void> {
    if (!this.isDispatchable(run.id)) return;

    const tasks = this.deps.store.listTasks(run.id);
    if (this.enforceRunBudget(run, tasks)) return;

    if (run.status === 'planning') {
      this.deps.store.updateRunStatus(run.id, 'running');
    }

    const sessions = this.deps.listSessions().filter(
      (s) => (s.metadata as { swarmRunId?: string })?.swarmRunId === run.id
    );

    for (const task of tasks) {
      if (!this.isDispatchable(run.id)) return;
      if (task.status === 'in_progress') {
        await this.advanceInProgressTask(run, task, sessions);
      }
    }

    if (!this.isDispatchable(run.id) || this.enforceRunBudget(run)) return;

    let activeCount = this.deps.store.listTasks(run.id).filter(task => task.status === 'in_progress' || task.status === 'claimed').length;

    for (const task of tasks) {
      if (!this.isDispatchable(run.id)) return;
      if (task.status !== 'pending') continue;
      if (!this.dependenciesMet(tasks, task)) continue;
      if (activeCount >= run.budget.maxTeammates) break;
      await this.dispatchTask(run, task);
      activeCount += 1;
    }

    if (!this.isDispatchable(run.id)) return;
    const refreshed = this.deps.store.listTasks(run.id);
    const stored = this.deps.store.getRun(run.id);
    if (stored?.status === 'running' && refreshed.length === 0) {
      this.deps.store.updateRunStatus(run.id, 'failed');
      return;
    }
    if (refreshed.length > 0 && refreshed.every((t) => TERMINAL_TASK.includes(t.status))) {
      const failed = refreshed.some((t) => t.status === 'failed');
      this.deps.store.updateRunStatus(run.id, failed ? 'failed' : 'completed');
    }
  }

  private dependenciesMet(all: SwarmTask[], task: SwarmTask): boolean {
    if (!task.blockedBy.length) return true;
    return task.blockedBy.every((depId) => {
      const dep = all.find((t) => t.id === depId);
      return dep?.status === 'done';
    });
  }

  private taskIdForSession(sessionId: string): string | undefined {
    const session = this.deps.getSession(sessionId);
    const taskId = session?.metadata?.swarmTaskId;
    return typeof taskId === 'string' ? taskId : undefined;
  }

  private sessionIdFromTask(task: SwarmTask): string | undefined {
    const tag = task.artifacts.find((a) => a.startsWith('session:'));
    return tag?.slice('session:'.length);
  }

  private collectRunSessions(runId: string, tasks: readonly SwarmTask[]): SessionRecord[] {
    const allSessions = this.deps.listSessions();
    const byId = new Map<string, SessionRecord>();
    for (const session of allSessions) {
      if ((session.metadata as { swarmRunId?: string } | undefined)?.swarmRunId === runId) {
        byId.set(session.id, session);
      }
    }
    for (const task of tasks) {
      for (const artifact of task.artifacts) {
        if (!artifact.startsWith('session:')) continue;
        const sid = artifact.slice('session:'.length);
        if (!sid) continue;
        const session = this.deps.getSession?.(sid) ?? allSessions.find((s) => s.id === sid);
        if (session) byId.set(session.id, session);
      }
    }
    for (const session of allSessions) {
      const parentId = session.parentSessionId;
      if (parentId && byId.has(parentId) && !byId.has(session.id)) {
        byId.set(session.id, session);
      }
    }
    return [...byId.values()];
  }

  private enforceRunBudget(run: SwarmRun, tasks?: readonly SwarmTask[]): boolean {
    const maxCostUsd = run.budget?.maxCostUsd;
    if (!maxCostUsd || maxCostUsd <= 0) return false;
    const runTasks = tasks ?? this.deps.store.listTasks(run.id);
    const spentCostUsd = sumSessionCostsUsd(this.collectRunSessions(run.id, runTasks));
    const verdict = evaluateUsdBudget({ maxCostUsd, spentCostUsd, scope: 'swarm' });
    if (!verdict.exceeded) return false;
    if (this.isDispatchable(run.id)) {
      this.deps.store.updateRunStatus(run.id, 'failed');
      this.deps.store.addReview({
        id: createSwarmId('srev'),
        swarmRunId: run.id,
        taskId: '',
        reviewerAgentId: 'system',
        role: 'evaluator',
        scores: { correctness: 0 },
        passed: false,
        feedback: verdict.reason,
        createdAt: nowIso()
      });
    }
    return true;
  }

  private async dispatchTask(run: SwarmRun, task: SwarmTask): Promise<void> {
    if (this.enforceRunBudget(run)) return;
    const agentId = ROLE_AGENT[task.requiredRole] ?? 'general';
    const claimed = this.deps.store.claimTask(task.id, agentId);
    if (!claimed) return;
    const isolation = this.isolateTask(run, task);
    if (isolation.kind === 'fail_closed') {
      this.deps.store.updateTask(task.id, { status: 'failed' });
      this.deps.store.addReview({
        id: createSwarmId('srev'),
        swarmRunId: run.id,
        taskId: task.id,
        reviewerAgentId: 'evaluator',
        role: 'evaluator',
        scores: { correctness: 0 },
        passed: false,
        feedback: `Pattern B isolation failed closed: ${isolation.reason}`,
        createdAt: nowIso(),
      });
      return;
    }
    const prompt = [
      `Swarm goal: ${run.goal}`,
      `Task: ${task.title}`,
      'The scheduler collects your final response automatically. No mailbox handoff is required. Finish with the artifact and test summary; do not search for a recipient.',
      task.description ? `Description: ${task.description}` : '',
      task.acceptanceCriteria.length
        ? `Acceptance:\n${task.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
        : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    let session: SessionRecord;
    try {
      session = this.deps.createTeammateSession({
        name: `swarm-${task.id.slice(-6)}`,
        role: task.requiredRole,
        prompt,
        background: true,
        metadata: {
          ...this.teammateMetadata(run, task),
          ...(isolation.kind === 'admit' ? isolation.metadata : {}),
        },
      });
    } catch {
      this.deps.store.updateTask(task.id, { status: 'failed' });
      return;
    }

    const artifacts = [...task.artifacts, `session:${session.id}`];
    this.deps.store.updateTask(task.id, {
      status: 'in_progress',
      ownerAgentId: agentId,
      artifacts
    });

    this.launchTeammate(session.id, run.id);
  }

  private async advanceInProgressTask(run: SwarmRun, task: SwarmTask, sessions: SessionRecord[]): Promise<void> {
    const sid = this.sessionIdFromTask(task);
    if (!sid) return;
    const session = sessions.find((s) => s.id === sid) ?? this.deps.getSession(sid);
    if (!session) return;

    if (session.status === 'running' || session.status === 'waiting_approval') return;

    if (session.status === 'failed') {
      this.deps.store.updateTask(task.id, { status: 'failed' });
      this.deps.store.addReview({
        id: createSwarmId('srev'),
        swarmRunId: run.id,
        taskId: task.id,
        reviewerAgentId: 'evaluator',
        role: 'evaluator',
        scores: { correctness: 0 },
        passed: false,
        feedback: `Teammate session ${sid} failed.`,
        createdAt: nowIso()
      });
      return;
    }

    if (session.status === 'completed' || this.deps.sessionTeammateFinished(sid)) {
      let report: QualityReport;
      try { report = await this.deps.reviewTask?.(run, task, session) ?? failedQuality('Independent quality evaluator missing'); }
      catch (error) { report = failedQuality(String(error)); }
      // A cancellation during review must never be overwritten by the verdict.
      if (!this.isDispatchable(run.id)) return;
      const expired = Date.now() > Date.parse(run.createdAt) + run.budget.maxDurationMs;
      if (expired) report = failedQuality('Quality evaluation exceeded the run deadline');
      const passed = this.deliveryAccepted(session, report);
      this.deps.store.addReview({
        id: createSwarmId('srev'), swarmRunId: run.id, taskId: task.id,
        reviewerAgentId: report.sessionId ?? 'quality-gate', role: 'evaluator',
        scores: {}, passed, feedback: JSON.stringify(report), createdAt: nowIso()
      });
      this.deps.store.updateTask(task.id, { status: passed ? 'done' : 'failed' });
    }
  }

  private admit(run: SwarmRun) {
    const trusted = this.deps.trustedHandoff?.(run) ?? null;
    if (!trusted) return admitSwarmHandoff({ trusted: null, workerMetadata: null });
    const explicitOff = this.entryExplicitOff || trusted.explicitOff === true;
    const flywheelExplicitOff = this.flywheelEntryExplicitOff || trusted.flywheelExplicitOff === true;
    return admitSwarmHandoff({
      trusted: {
        ...trusted,
        explicitOff,
        entryEnabled: explicitOff
          ? false
          : this.swarmHandoffEntryEnabled === true && trusted.entryEnabled !== false,
        flywheelExplicitOff,
        flywheelEntryEnabled: flywheelExplicitOff
          ? false
          : this.flywheelHandoffEntryEnabled === true && trusted.flywheelEntryEnabled !== false,
      },
      workerMetadata: null,
    });
  }

  private isolateTask(run: SwarmRun, task: SwarmTask) {
    const config = this.deps.patternB;
    if (!config) return { kind: 'inactive' as const };
    return resolvePatternBDispatch({
      run,
      task,
      config: { ...config, enabled: this.patternBEnabled, explicitOff: this.patternBExplicitOff },
      trusted: this.deps.trustedHandoff?.(run) ?? null,
      now: nowIso(),
    });
  }

  private teammateMetadata(run: SwarmRun, task: SwarmTask): Record<string, unknown> {
    const admission = this.admit(run);
    return {
      swarmRunId: run.id,
      swarmTaskId: task.id,
      autoRun: true,
      ...(admission.open ? admittedSwarmWorkerMetadata(nowIso()) : {}),
    };
  }

  private deliveryAccepted(session: SessionRecord, report: QualityReport): boolean {
    if (typeof session.metadata?.patternBHostKey === 'string') {
      return this.deps.patternB?.acceptDelivery?.(session, report) === true;
    }
    const handoffState = session.metadata?.handoffState;
    if (typeof handoffState !== 'string' || handoffState.length === 0) return qualityPassed(report);
    const evidence = deliveryEvidenceFromReview(report);
    // Active handoff still finishes through the existing gate. A kernel claim
    // of done/non-success, or any offered handoff evidence, cannot skip #516.
    if (ACTIVE_HANDOFF_STATE[handoffState] === true && evidence == null) return qualityPassed(report);
    return evaluateSwarmDelivery({
      report,
      kernelState: handoffState,
      evidence,
      gateInvoked: true,
    }).success;
  }
}
