import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { handleTurnCompletion } from '../dist/runtime/session-complete.js';
import { applyEvolvingPositiveFeedback } from '../dist/evolving/feedback.js';
import { WriterClaimError } from '../dist/session/writer-claim.js';
import { workingLogPath } from '../dist/session/working-log.js';
import { RoutineHealthStore } from '../dist/cron/routine-health.js';
import { DurableWaitStore } from '../dist/waits/store.js';
import { botDefinitionOwner, setBotDefinitionOwner } from '../dist/bots/bot-identity.js';
import { BotFunctionalGroupService } from '../dist/bots/functional-groups.js';
import { l5ToAssembledIo } from '../dist/runtime/l5-bindings.js';
import { runCaseGovernance } from '../dist/evolving/case-governance.js';

const DDL = /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE)\b/gi;

function tempDir(name) {
  return mkdtempSync(join(tmpdir(), name));
}

function confidence(store, id) {
  return store.db.prepare('SELECT confidence FROM agent_cases WHERE id=?').get(id).confidence;
}

function memoryRows(store) {
  return store.db.prepare('SELECT COUNT(*) AS n FROM agent_memory').get().n;
}

function stealWriter(store, sessionId) {
  store.db.prepare('UPDATE sessions SET active_writer_run_id=? WHERE id=?').run('writer-new', sessionId);
}

function hostFor(store, stateDir) {
  return {
    store,
    stateDir,
    emitTrace() {},
    mergeSessionMetadata(sessionId, patch) {
      const current = store.getSession(sessionId);
      return store.updateSession(sessionId, { metadata: { ...current.metadata, ...patch } });
    }
  };
}

function seedCase(store, sessionId, fingerprint) {
  return store.insertAgentCase({
    sessionId,
    agentId: 'general',
    taskFingerprint: fingerprint,
    outcome: 'success',
    source: 'manual',
    confidence: 0.4
  });
}

test('lost writer completion and feedback leave cases, status, log, tasks, and memory unchanged [AC:goal-schedule-concurrency-hardening#AC-6]', async () => {
  const prev = process.env.RAW_AGENT_EVOLVING;
  process.env.RAW_AGENT_EVOLVING = '1';
  const dir = tempDir('fence-writer-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  try {
    const first = seedCase(store, 'pending', 'one');
    const second = seedCase(store, 'pending', 'two');
    const session = store.createSession({
      title: 'turn',
      mode: 'task',
      agentId: 'general',
      metadata: { evolvingPendingCaseIds: [first.id, second.id] }
    });
    store.updateSession(session.id, { status: 'running' });
    store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'finished answer' }]);
    const task = store.createTask({ title: 'ship', sessionId: session.id, ownerAgentId: 'general' });
    const beforeMemory = memoryRows(store);
    store.claimWriter(session.id, 'writer-old');
    await store.runWithWriter(session.id, 'writer-old', async () => {
      stealWriter(store, session.id);
      await assert.rejects(
        () => handleTurnCompletion(hostFor(store, dir), store.getSession(session.id), { id: 'general' }, task),
        (error) => error instanceof WriterClaimError
      );
      assert.throws(
        () => applyEvolvingPositiveFeedback(process.env, store, session.id),
        (error) => error instanceof WriterClaimError
      );
    });
    assert.equal(confidence(store, first.id), 0.4);
    assert.equal(confidence(store, second.id), 0.4);
    assert.equal(store.getSession(session.id).status, 'running');
    assert.deepEqual(store.getSession(session.id).metadata.evolvingPendingCaseIds, [first.id, second.id]);
    assert.equal(store.getTask(task.id).status, 'pending');
    assert.equal(existsSync(workingLogPath(dir, session.id)), false);
    assert.equal(memoryRows(store), beforeMemory);
  } finally {
    if (prev === undefined) delete process.env.RAW_AGENT_EVOLVING;
    else process.env.RAW_AGENT_EVOLVING = prev;
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a writer lost between confidence bumps rolls every bump back [AC:goal-schedule-concurrency-hardening#AC-6]', async () => {
  const prev = process.env.RAW_AGENT_EVOLVING;
  process.env.RAW_AGENT_EVOLVING = '1';
  const dir = tempDir('fence-rollback-');
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const original = store.bumpAgentCaseConfidence.bind(store);
  try {
    const first = seedCase(store, 'pending', 'one');
    const second = seedCase(store, 'pending', 'two');
    const session = store.createSession({
      title: 'feedback',
      mode: 'chat',
      agentId: 'general',
      metadata: { evolvingPendingCaseIds: [first.id, second.id] }
    });
    store.claimWriter(session.id, 'writer-old');
    store.bumpAgentCaseConfidence = (id, delta) => {
      original(id, delta);
      stealWriter(store, session.id);
    };
    await store.runWithWriter(session.id, 'writer-old', async () => {
      assert.throws(
        () => applyEvolvingPositiveFeedback(process.env, store, session.id),
        (error) => error instanceof WriterClaimError
      );
    });
    assert.equal(confidence(store, first.id), 0.4);
    assert.equal(confidence(store, second.id), 0.4);
    assert.deepEqual(store.getSession(session.id).metadata.evolvingPendingCaseIds, [first.id, second.id]);
  } finally {
    store.bumpAgentCaseConfidence = original;
    if (prev === undefined) delete process.env.RAW_AGENT_EVOLVING;
    else process.env.RAW_AGENT_EVOLVING = prev;
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lost writer skips case governance and background review [AC:goal-schedule-concurrency-hardening#AC-6]', async () => {
  const saved = {
    evolving: process.env.RAW_AGENT_EVOLVING,
    reviewer: process.env.RAW_AGENT_EVOLVING_REVIEWER,
    governance: process.env.RAW_AGENT_CASE_GOVERNANCE
  };
  process.env.RAW_AGENT_EVOLVING = '1';
  process.env.RAW_AGENT_EVOLVING_REVIEWER = '1';
  process.env.RAW_AGENT_CASE_GOVERNANCE = '1';
  const dir = tempDir('fence-outcome-');
  const { RawAgentRuntime } = await import('../dist/runtime.js');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: { name: 'idle', async runTurn() { return { stopReason: 'end', assistantParts: [] }; }, async summarizeMessages() { return ''; } }
  });
  try {
    const session = runtime.store.createSession({ title: 'outcome', mode: 'chat', agentId: 'general' });
    const row = seedCase(runtime.store, session.id, 'stale-writer');
    runtime.store.db.prepare('UPDATE agent_cases SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', row.id);
    runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'hello' }]);
    runtime.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'world' }]);
    const io = l5ToAssembledIo(runtime.l5(), session.id);
    let listed = 0;
    let governed = 0;
    const messages = runtime.store.listMessages.bind(runtime.store);
    runtime.store.listMessages = (...args) => { listed += 1; return messages(...args); };
    const cases = runtime.store.getAgentCaseStore();
    const listActive = cases.listActive.bind(cases);
    cases.listActive = (...args) => { governed += 1; return listActive(...args); };
    runtime.store.claimWriter(session.id, 'writer-old');
    await runtime.store.runWithWriter(session.id, 'writer-old', async () => {
      stealWriter(runtime.store, session.id);
      io.onSessionOutcome({ sessionId: session.id, agentId: 'general', outcome: 'success' });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(listed, 0);
    assert.equal(governed, 0);
    assert.equal(cases.getById(row.id).status, 'active');
    runCaseGovernance(cases, process.env);
    assert.equal(cases.getById(row.id).status, 'archived');
  } finally {
    for (const [key, value] of Object.entries({
      RAW_AGENT_EVOLVING: saved.evolving,
      RAW_AGENT_EVOLVING_REVIEWER: saved.reviewer,
      RAW_AGENT_CASE_GOVERNANCE: saved.governance
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    runtime.store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function touchAuxStores(store) {
  for (let i = 0; i < 3; i += 1) {
    new RoutineHealthStore(store);
    new DurableWaitStore(store);
    botDefinitionOwner(store, 'missing-bot');
    setBotDefinitionOwner(store, 'bot-1', { userId: 'user-1' });
    new BotFunctionalGroupService(store);
  }
}

function ddlAfterBoot(store) {
  const original = store.db.exec.bind(store.db);
  let count = 0;
  store.db.exec = (sql) => {
    count += String(sql).match(DDL)?.length ?? 0;
    return original(sql);
  };
  touchAuxStores(store);
  store.db.exec = original;
  return count;
}

test('boot warms auxiliary schema so later request and tick paths run no DDL [AC:goal-schedule-concurrency-hardening#AC-6]', () => {
  const dir = tempDir('fence-ddl-');
  const path = join(dir, 'state.db');
  const fresh = new SqliteStateStore(path);
  try {
    assert.equal(ddlAfterBoot(fresh), 0);
    fresh.db.close();
    const reopened = new SqliteStateStore(path);
    try {
      assert.equal(ddlAfterBoot(reopened), 0);
    } finally {
      reopened.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
