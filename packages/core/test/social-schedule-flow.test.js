import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RawAgentRuntime } from '../dist/runtime.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

function makeRuntime(t) {
  const runtimes = [];
  t.after(async () => {
    for (const runtime of runtimes) {
      try { await runtime.destroy(); } catch { /* already destroyed */ }
    }
  });
  const repoRoot = createTempDir(t, 'soc-flow-repo-');
  const stateDir = createTempDir(t, 'soc-flow-state-');
  const rt = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: new StubAdapter() });
  runtimes.push(rt);
  return { rt, repoRoot, stateDir };
}
import { findToolByName } from '../dist/tools/tool-orchestration.js';
import { ValidationError } from '../dist/errors.js';

class StubAdapter {
  constructor() {
    this.name = 'stub';
  }
  async runTurn() {
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
  }
  async summarizeMessages() {
    return 'summary';
  }
}

describe('social schedule operator flow', () => {
  it('lists, approves, dispatches once, then is idempotent', async (t) => {
    const { rt, repoRoot, stateDir } = makeRuntime(t);

    const tool = findToolByName(rt.tools, 'schedule_social_post');
    assert.ok(tool);
    const ctx = {
      repoRoot,
      stateDir,
      agent: { id: 'agent_x' },
      session: { id: 'session_y' }
    };
    const exec = await tool.execute(ctx, {
      body: 'Queue test',
      channels: ['x'],
      publish_at: '2026-04-18T12:00:00.000Z'
    });
    assert.equal(exec.ok, true);
    const { taskId } = JSON.parse(exec.content);

    const rows = rt.listSocialPostScheduleSummaries();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].taskId, taskId);
    assert.equal(rows[0].approval, 'pending_approval');

    rt.applySocialPostScheduleAction(taskId, 'approve');

    let deliverCalls = 0;
    const deliver = async () => {
      deliverCalls += 1;
      return { ok: true, detail: 'sent' };
    };

    const t1 = await rt.dispatchSocialPostScheduleNow(taskId, deliver);
    assert.equal(deliverCalls, 1);
    assert.equal(t1.status, 'completed');

    const t2 = await rt.dispatchSocialPostScheduleNow(taskId, deliver);
    assert.equal(deliverCalls, 1);
    assert.equal(t2.status, 'completed');
  });

  it('task_update cannot install an approved schedule and dispatchNow rejects model provenance', async (t) => {
    const { rt, repoRoot, stateDir } = makeRuntime(t);
    const tool = findToolByName(rt.tools, 'schedule_social_post');
    const ctx = { repoRoot, stateDir, agent: { id: 'a' }, session: { id: 's' } };
    const exec = await tool.execute(ctx, {
      body: 'Hi',
      channels: ['x'],
      publish_at: '2026-04-18T12:00:00.000Z',
      approval: 'approved'
    });
    const { taskId } = JSON.parse(exec.content);
    const update = findToolByName(rt.tools, 'task_update');
    const current = rt.getTask(taskId);
    await update.execute(ctx, {
      taskId,
      metadata: {
        socialPostSchedule: {
          ...current.metadata.socialPostSchedule,
          approval: 'approved',
          approvalProvenance: 'human'
        }
      }
    });
    const stored = rt.getTask(taskId);
    assert.equal(stored.metadata.socialPostSchedule.approval, 'pending_approval');
    assert.equal(stored.metadata.socialPostSchedule.approvalProvenance, 'model');
    assert.equal(stored.metadata.kind, 'social_post_schedule');
    await assert.rejects(
      () => rt.dispatchSocialPostScheduleNow(taskId, async () => ({ ok: true, detail: 'sent' })),
      ValidationError
    );

    rt.store.updateTask(taskId, {
      metadata: {
        ...stored.metadata,
        socialPostSchedule: {
          ...stored.metadata.socialPostSchedule,
          approval: 'approved',
          approvalProvenance: 'model'
        }
      }
    });
    await assert.rejects(
      () => rt.dispatchSocialPostScheduleNow(taskId, async () => ({ ok: true, detail: 'sent' })),
      /approved by a human/
    );
  });

  it('run_now before approve throws', async (t) => {
    const { rt, repoRoot, stateDir } = makeRuntime(t);
    const tool = findToolByName(rt.tools, 'schedule_social_post');
    const exec = await tool.execute(
      { repoRoot, stateDir, agent: { id: 'a' }, session: { id: 's' } },
      {
        body: 'Hi',
        channels: ['linkedin'],
        publish_at: '2026-04-18T12:00:00.000Z',
        approval: 'draft'
      }
    );
    const { taskId } = JSON.parse(exec.content);
    await assert.rejects(
      () => rt.dispatchSocialPostScheduleNow(taskId, async () => ({ ok: true, detail: '' })),
      ValidationError
    );
  });
});
