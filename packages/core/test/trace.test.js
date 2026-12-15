import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';

const { appendTraceEvent } = await import('../dist/stores/trace.js');

function makeTempDir() {
  return join(tmpdir(), 'ppeng-trace-test-' + Date.now() + '-' + Math.random().toString(36).slice(2));
}

describe('trace module', () => {
  let stateDir;

  beforeEach(() => {
    stateDir = makeTempDir();
  });

  afterEach(() => {
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  describe('appendTraceEvent', () => {
    it('creates directory structure if not exists', async () => {
      const sessionId = 'test-session-1';
      const event = { kind: 'turn_start' };

      await appendTraceEvent(stateDir, sessionId, event);

      const eventsFile = join(stateDir, 'traces', sessionId, 'events.jsonl');
      assert.ok(readFileSync(eventsFile, 'utf8'));
    });

    it('writes valid JSONL line with ts, sessionId, kind, payload', async () => {
      const sessionId = 'test-session-2';
      const event = {
        kind: 'tool_start',
        payload: { toolName: 'grep', args: { pattern: 'test' } },
      };

      await appendTraceEvent(stateDir, sessionId, event);

      const eventsFile = join(stateDir, 'traces', sessionId, 'events.jsonl');
      const content = readFileSync(eventsFile, 'utf8').trim();
      const parsed = JSON.parse(content);

      assert.ok(parsed.ts);
      assert.ok(typeof parsed.ts === 'string');
      assert.match(parsed.ts, /^\d{4}-\d{2}-\d{2}T/); // ISO 8601 format
      assert.equal(parsed.sessionId, sessionId);
      assert.equal(parsed.kind, 'tool_start');
      assert.deepEqual(parsed.payload, { toolName: 'grep', args: { pattern: 'test' } });
    });

    it('appends multiple events each on separate line', async () => {
      const sessionId = 'test-session-3';
      const events = [
        { kind: 'turn_start' },
        { kind: 'tool_start', payload: { toolName: 'bash' } },
        { kind: 'tool_end', payload: { success: true } },
        { kind: 'turn_end' },
      ];

      for (const event of events) {
        await appendTraceEvent(stateDir, sessionId, event);
      }

      const eventsFile = join(stateDir, 'traces', sessionId, 'events.jsonl');
      const content = readFileSync(eventsFile, 'utf8');
      const lines = content.trim().split('\n');

      assert.equal(lines.length, 4);
      
      const parsed = lines.map(line => JSON.parse(line));
      assert.equal(parsed[0].kind, 'turn_start');
      assert.equal(parsed[1].kind, 'tool_start');
      assert.equal(parsed[2].kind, 'tool_end');
      assert.equal(parsed[3].kind, 'turn_end');
    });

    it('handles events without payload', async () => {
      const sessionId = 'test-session-4';
      const event = { kind: 'cancel' };

      await appendTraceEvent(stateDir, sessionId, event);

      const eventsFile = join(stateDir, 'traces', sessionId, 'events.jsonl');
      const content = readFileSync(eventsFile, 'utf8').trim();
      const parsed = JSON.parse(content);

      assert.equal(parsed.kind, 'cancel');
      assert.equal(parsed.payload, undefined);
    });

    it('preserves kind field correctly', async () => {
      const sessionId = 'test-session-5';
      const kinds = [
        'turn_start',
        'turn_end',
        'tool_start',
        'tool_end',
        'model_error',
        'compact',
        'cancel',
        'skill_load',
        'skill_search',
        'otel_proxy',
        'refusal_preservation',
        'recovery_abort',
        'evolving_case',
        'evolving_coach'
      ];

      for (const kind of kinds) {
        await appendTraceEvent(stateDir, sessionId, { kind });
      }

      const eventsFile = join(stateDir, 'traces', sessionId, 'events.jsonl');
      const content = readFileSync(eventsFile, 'utf8');
      const lines = content.trim().split('\n');
      const parsed = lines.map(line => JSON.parse(line));

      for (let i = 0; i < kinds.length; i++) {
        assert.equal(parsed[i].kind, kinds[i]);
      }
    });
  });
});

function makeRuntime(t) {
  const stateDir = createTempDir(t, 'ppeng-runtime-trace-');
  const runtime = new RawAgentRuntime({
    repoRoot: stateDir,
    stateDir,
    autoBootstrap: false,
    modelAdapter: { name: 'trace-test' }
  });
  return { runtime, stateDir };
}

function blockTraceAppends(t, stateDir, sessionIds) {
  const writes = sessionIds.map((sessionId) => ({
    file: join(stateDir, 'traces', sessionId, 'events.jsonl'),
    started: Promise.withResolvers(),
    release: Promise.withResolvers()
  }));
  const appendFile = fsPromises.appendFile;
  const mock = t.mock.method(fsPromises, 'appendFile', async (file, ...args) => {
    const write = writes.find((entry) => entry.file === file);
    if (write) {
      write.started.resolve();
      await write.release.promise;
    }
    return appendFile(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return writes;
}

describe('RawAgentRuntime trace shutdown', () => {
  it('waits for trace appends across sessions before state directory cleanup', async (t) => {
    const { runtime, stateDir } = makeRuntime(t);
    const sessionIds = ['first-session', 'second-session'];
    const [first, second] = blockTraceAppends(t, stateDir, sessionIds);
    const warn = t.mock.method(console, 'warn', () => {});
    const storeClosed = Promise.withResolvers();
    const close = runtime.store.db.close.bind(runtime.store.db);
    t.mock.method(runtime.store.db, 'close', () => {
      close();
      storeClosed.resolve();
    });

    for (const sessionId of sessionIds) runtime.emitTraceEvent(sessionId, { kind: 'tool_end' });
    const destroying = runtime.destroy();
    try {
      await Promise.all([first.started.promise, second.started.promise, storeClosed.promise]);
      // Destruction has reached the trace drain. Give it a turn to settle if it skipped the writes.
      const returned = destroying.then(() => true);
      assert.equal(await Promise.race([returned, setImmediate(false)]), false);

      first.release.resolve();
      await runtime.listTraceEvents(sessionIds[0]);
      assert.equal(await Promise.race([returned, setImmediate(false)]), false);

      second.release.resolve();
      await destroying;
      assert.equal(JSON.parse(readFileSync(second.file, 'utf8')).kind, 'tool_end');
      rmSync(stateDir, { recursive: true, force: true });
      assert.equal(warn.mock.calls.some(({ arguments: [message] }) => message === '[runtime] trace write failed'), false);
    } finally {
      first.release.resolve();
      second.release.resolve();
      await Promise.allSettled([destroying, ...sessionIds.map((sessionId) => runtime.listTraceEvents(sessionId))]);
    }
  });

  it('ignores late trace events after destroy without recreating the trace directory', async (t) => {
    const { runtime, stateDir } = makeRuntime(t);
    await runtime.destroy();
    rmSync(stateDir, { recursive: true, force: true });

    runtime.emitTraceEvent('late-session', { kind: 'tool_end' });
    assert.deepEqual(await runtime.listTraceEvents('late-session'), []);
    assert.equal(existsSync(join(stateDir, 'traces')), false);
    assert.doesNotThrow(() => runtime.emitTraceEvent('late-session', { kind: 'turn_end' }));
  });
});
