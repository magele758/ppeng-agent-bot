import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { SqliteStateStore } from '../dist/storage.js';
import { AutonomousScheduler } from '../dist/services/autonomous-scheduler.js';
import { cancelSession } from '../dist/runtime/session-control.js';

function openStore(t) {
  let store;
  t.after(() => store.db.close());
  const dir = createTempDir(t, 'auto-sched-');
  store = new SqliteStateStore(join(dir, 'state.db'));
  return store;
}

function backgroundTask(store, title) {
  return store.createSession({ title, mode: 'task', agentId: 'general', background: true });
}

test('a rejected autonomous run does not reject unhandled and clears running', async (t) => {
  const rejections = [];
  const onRejection = (reason) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  const store = openStore(t);
  const warnings = [];
  const calls = [];
  try {
    const idle = backgroundTask(store, 'idle-agent-gone');
    const running = backgroundTask(store, 'still-running');
    const done = backgroundTask(store, 'already-completed');
    for (const session of [idle, running, done]) store.enqueueSchedulerWake(session.id, 'wake');
    const scheduler = new AutonomousScheduler({
      store,
      log: {
        warn(message, fields) {
          warnings.push({ message, fields });
        }
      },
      async runSession(sessionId) {
        calls.push(sessionId);
        if (sessionId === running.id) store.updateSession(sessionId, { status: 'running' });
        if (sessionId === done.id) store.updateSession(sessionId, { status: 'completed' });
        throw new Error(`Agent not found: ${sessionId}`);
      }
    });
    await scheduler.tick();
    await scheduler.whenIdle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections, []);
    assert.equal(store.getSession(idle.id).status, 'failed');
    assert.equal(store.getSession(running.id).status, 'failed');
    assert.equal(store.getSession(done.id).status, 'completed');
    assert.equal(warnings.length, 3);
    assert.match(warnings[0].message, /autonomous session run failed/);
    for (const session of [idle, running, done]) {
      store.updateSession(session.id, { status: 'idle' });
      store.enqueueSchedulerWake(session.id, 'again');
    }
    await scheduler.tick();
    await scheduler.whenIdle();
    assert.equal(calls.length, 6);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('a cancelled background task waiting for approval is not started on the next tick', async (t) => {
  const store = openStore(t);
  try {
    const session = backgroundTask(store, 'parked-task');
    store.updateSession(session.id, { status: 'waiting_approval' });
    const approval = store.createApproval({
      sessionId: session.id,
      toolName: 'bash',
      reason: 'ask',
      args: { command: 'true' }
    });
    store.enqueueSchedulerWake(session.id, 'before-cancel');
    cancelSession(
      {
        store,
        sessionAbortControllers: new Map(),
        backgroundJobAborts: new Map(),
        emitTrace() {}
      },
      session.id
    );
    assert.equal(store.getSession(session.id).status, 'failed');
    assert.equal(store.getApproval(approval.id).status, 'rejected');
    const calls = [];
    const scheduler = new AutonomousScheduler({
      store,
      async runSession(sessionId) {
        calls.push(sessionId);
      }
    });
    await scheduler.tick();
    await scheduler.whenIdle();
    assert.deepEqual(calls, []);
  } finally {
    /* store closes in t.after */
  }
});
