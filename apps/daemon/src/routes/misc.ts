import { access, constants, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ValidationError,
  attachExecutionFindings,
  buildOptionalToolGroupsPayload,
  canAccessSession,
  describeToolCatalogStatus,
  loadOptionalToolGroupsFromEnv,
  optionalToolGroupsFeatureEnabled,
  stampOwnerMetadata,
  resumeApprovalContinuation,
  type ApprovalRecord,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import type { RouteSpec } from '../routing.js';
import { etagFromState, json, sendIfNotModified } from '../http-utils.js';
import { guardSession } from '../session-guard.js';
import { rememberSessionGrant } from '../session-tool-grant.js';

const APPROVAL_STATUSES: ReadonlyArray<ApprovalRecord['status']> = ['pending', 'approved', 'rejected'];

/** Resume when an approval is granted, or when a rejection settles the wave. */
export function shouldResumeAfterApproval(
  approvalStatus: ApprovalRecord['status'],
  sessionStatus: string | undefined,
  pendingLeft: boolean,
  metadata?: Record<string, unknown>
): boolean {
  if (sessionStatus !== 'idle') return false;
  if (metadata && (!metadata.interrupt || (metadata.outcome as { kind?: string } | undefined)?.kind === 'aborted')) return false;
  if (approvalStatus === 'approved') return true;
  return approvalStatus === 'rejected' && !pendingLeft;
}

export interface MiscOptions {
  pkgName: string;
  pkgVersion: string;
  isShuttingDown?: () => boolean;
  isBackgroundTasksActive?: () => boolean;
}

function sendDrainingReadiness(response: ServerResponse<IncomingMessage>): void {
  response.setHeader('cache-control', 'no-store');
  json(response, 503, {
    ready: false,
    draining: true,
    shuttingDown: true,
    reason: 'daemon is shutting down',
    checks: { acceptingTraffic: false }
  });
}

async function checkStateDirWritable(
  stateDir: string,
  checks: Record<string, boolean>,
  reasons: string[]
): Promise<void> {
  const probeFile = join(stateDir, `.ppeng-readiness-${randomUUID()}.tmp`);
  try {
    await writeFile(probeFile, '1');
    await unlink(probeFile);
    checks['stateDirWritable'] = true;
  } catch {
    checks['stateDirWritable'] = false;
    reasons.push('stateDir not writable');
  }
}

async function checkSqliteReadWrite(
  runtime: RawAgentRuntime,
  checks: Record<string, boolean>,
  reasons: string[]
): Promise<number | undefined> {
  const dbPath = join(runtime.stateDir, 'runtime.sqlite');
  try {
    await access(dbPath, constants.R_OK | constants.W_OK);
    const version = runtime.store.getSchemaVersion();
    if (!Number.isInteger(version)) throw new Error('schema version unavailable');
    checks['sqliteReadWrite'] = true;
    return version;
  } catch {
    // Runtime initialization creates the DB before the HTTP server starts.
    checks['sqliteReadWrite'] = false;
    reasons.push('sqlite database is not readable/writable');
    return undefined;
  }
}

export function miscRoutes(runtime: RawAgentRuntime, opts: MiscOptions): RouteSpec[] {
  return [
    {
      method: 'GET',
      pattern: '/api/version',
      handler: ({ response }) => json(response, 200, { name: opts.pkgName, version: opts.pkgVersion })
    },
    {
      method: 'GET',
      pattern: '/api/health',
      handler: ({ response }) =>
        json(response, 200, { ok: true, adapter: runtime.modelAdapter.name, version: opts.pkgVersion })
    },
    {
      method: 'GET',
      pattern: '/api/readiness',
      handler: async ({ response }) => {
        if (opts.isShuttingDown?.()) {
          sendDrainingReadiness(response);
          return;
        }
        const checks: Record<string, boolean> = {};
        const reasons: string[] = [];
        await checkStateDirWritable(runtime.stateDir, checks, reasons);
        const schemaVersion = await checkSqliteReadWrite(runtime, checks, reasons);

        const ready = Object.values(checks).every(Boolean);
        if (ready) {
          json(response, 200, {
            ready: true,
            checks,
            schemaVersion,
            backgroundTasksActive: opts.isBackgroundTasksActive?.()
          });
        } else {
          json(response, 400, { ready: false, reason: reasons.join('; '), checks });
        }
      }
    },
    {
      method: 'GET',
      pattern: '/api/doctor',
      handler: async ({ response }) => {
        // Always 200 — severity lives in report.ok / checks[].severity (CLI exits 1 on !ok)
        json(response, 200, await runtime.runDoctorCheckAsync());
      }
    },
    {
      method: 'GET',
      pattern: '/api/extensions',
      handler: ({ response }) => {
        json(response, 200, { extensions: runtime.listExtensions() });
      }
    },
    {
      method: 'GET',
      pattern: '/api/tools',
      handler: ({ response }) => {
        json(response, 200, {
          tools: describeToolCatalogStatus({
            tools: runtime.availableTools(),
            settingsStore: runtime.store,
            env: process.env
          })
        });
      }
    },
    {
      method: 'GET',
      pattern: '/api/agents',
      handler: ({ response }) => {
        // Lazily upsert built-in agents so newly-added builtins surface without a daemon restart.
        runtime.ensureBuiltinAgentsSynced();
        json(response, 200, { agents: runtime.listAgents() });
      }
    },
    {
      method: 'GET',
      pattern: '/api/skills',
      handler: async ({ response }) => {
        const skills = await runtime.listSkills();
        json(response, 200, {
          skills: skills.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            source: s.source ?? 'workspace',
            skillPath: s.skillPath,
            ownerBotId: s.ownerBotId,
            sharedBotIds: s.sharedBotIds,
            aliases: s.aliases ?? [],
            triggerWords: s.triggerWords ?? []
          }))
        });
      }
    },
    {
      method: 'GET',
      pattern: '/api/optional-tool-groups',
      handler: ({ response }) => {
        const enabled = optionalToolGroupsFeatureEnabled(process.env);
        const groups = loadOptionalToolGroupsFromEnv(process.env);
        json(response, 200, {
          enabled,
          catalog: buildOptionalToolGroupsPayload(groups)
        });
      }
    },
    {
      method: 'GET',
      pattern: '/api/workspaces',
      handler: ({ response }) => json(response, 200, { workspaces: runtime.listWorkspaces() })
    },
    {
      method: 'GET',
      pattern: '/api/background-jobs',
      handler: ({ response }) => json(response, 200, { jobs: runtime.listBackgroundJobs() })
    },
    {
      method: 'GET',
      pattern: '/api/approvals',
      handler: ({ request, response, auth, url }) => {
        if (sendIfNotModified(request, response, etagFromState(runtime.getStateVersion()))) return;
        const status = url.searchParams.get('status');
        if (status !== null && !APPROVAL_STATUSES.includes(status as ApprovalRecord['status'])) {
          throw new ValidationError(`Invalid status: ${status}`);
        }
        const approvals = runtime.listApprovals(status ? (status as ApprovalRecord['status']) : undefined).filter((item) => {
          if (!auth.isolate) return true;
          const session = runtime.getSession(item.sessionId);
          return Boolean(session && canAccessSession(session, auth));
        });
        json(response, 200, { approvals });
      }
    },
    {
      method: 'POST',
      pattern: '/api/approvals/:id/:decision',
      handler: async ({ requireParam, readBody, response, auth }) => {
        const id = requireParam('id');
        const action = requireParam('decision');
        if (action !== 'approve' && action !== 'reject') throw new ValidationError('Invalid approval decision');
        const decision = action === 'approve' ? 'approved' : 'rejected';
        const pending = runtime.listApprovals().find((item) => item.id === id);
        if (pending) guardSession(runtime, pending.sessionId, auth);
        rememberSessionGrant(runtime, action, pending, await readBody());
        const approval = await runtime.approve(id, decision);
        const session = runtime.getSession(approval.sessionId);
        const pendingLeft = runtime
          .listApprovals('pending')
          .some((item) => item.sessionId === approval.sessionId);
        if (session && shouldResumeAfterApproval(approval.status, session.status, pendingLeft, session.metadata)) {
          // Routine runs resume under the routine lease. `handled` and `busy` must not fall
          // through to a bare runSession (peer owner, other approvals still pending, or a
          // rejection that finish() already recorded). Only a non-routine session does.
          let continuation: Promise<unknown> | undefined;
          const routineHost = {
            store: runtime.store,
            stateDir: runtime.stateDir,
            runSession: (sid: string) => {
              let flight: Promise<unknown>;
              try {
                flight = Promise.resolve(runtime.runSession(sid));
              } catch (error) {
                flight = Promise.reject(error);
              }
              // Mark handled so a sync rejection is not unhandled before the await below.
              flight.then(() => undefined, () => undefined);
              continuation = flight;
              return flight;
            },
            cancelSession: (sid: string) => runtime.cancelSession(sid),
            isSessionRunning: (sid: string) => runtime.isSessionRunning(sid),
            hasUnconfirmedEffects: (sid: string, since: string) => runtime.hasUnconfirmedEffects(sid, since),
            log: { warn: (..._a: unknown[]) => {}, info: (..._a: unknown[]) => {} },
          };
          const outcome = resumeApprovalContinuation(routineHost, session.id);
          if (outcome === 'not-routine') {
            await runtime.runSession(session.id);
          } else if (continuation) {
            // Await the leased continuation so the response snapshot is post-turn and a
            // continuation failure is still a failed HTTP request.
            await continuation;
          }
        }
        json(response, 200, {
          approval,
          session: session ? runtime.getSession(session.id) : undefined,
          latestAssistant: session ? runtime.getLatestAssistantText(session.id) : undefined
        });
      }
    },
    {
      method: 'GET',
      pattern: '/api/traces',
      handler: async ({ url, response, auth }) => {
        const sessionId = url.searchParams.get('sessionId');
        if (!sessionId) throw new ValidationError('Missing sessionId');
        guardSession(runtime, sessionId, auth);
        const limit = Number(url.searchParams.get('limit') ?? '500');
        const page = await runtime.listTracePage(sessionId, Number.isFinite(limit) ? limit : 500);
        json(response, 200, attachExecutionFindings({
          sessionId,
          events: page.events,
          omittedEarlier: page.omittedEarlier,
        }));
      }
    },
    {
      method: 'POST',
      pattern: '/api/scheduler/run',
      handler: async ({ response }) => {
        await runtime.runScheduler();
        json(response, 200, { ok: true });
      }
    },
    {
      method: 'POST',
      pattern: '/api/teams',
      handler: async ({ readBody, response, auth }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const name = String(body.name ?? '').trim();
        const role = String(body.role ?? '').trim();
        const prompt = String(body.prompt ?? '').trim();
        if (!name || !role || !prompt) throw new ValidationError('Missing name, role, or prompt');
        if (typeof body.parentSessionId === 'string') {
          guardSession(runtime, body.parentSessionId, auth);
        }
        const session = runtime.createTeammateSession({
          name,
          role,
          prompt,
          taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
          parentSessionId: typeof body.parentSessionId === 'string' ? body.parentSessionId : undefined,
          background: body.background !== false,
          metadata: stampOwnerMetadata({}, auth)
        });
        if (body.autoRun !== false) await runtime.runSession(session.id);
        json(response, 201, {
          session: runtime.getSession(session.id),
          latestAssistant: runtime.getLatestAssistantText(session.id)
        });
      }
    },
    {
      method: 'GET',
      pattern: '/api/daemon/restart-request',
      handler: ({ response }) =>
        json(response, 200, { restartRequest: runtime.getDaemonRestartRequest() ?? null })
    },
    {
      method: 'POST',
      pattern: '/api/daemon/restart-request/ack',
      handler: ({ response }) => {
        runtime.acknowledgeDaemonRestart();
        json(response, 200, { ok: true });
      }
    }
  ];
}
