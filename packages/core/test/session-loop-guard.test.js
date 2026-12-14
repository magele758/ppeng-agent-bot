import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionLoopGuard } from '@ppeng/agent-loop';
import { createMemorySurfaceStore } from '../dist/session/index.js';
import { createEmbedTurnHost, runSessionKernel } from '../dist/turn/index.js';

test('afterToolRound aborts on consecutive tool failures', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3'
  });
  assert.equal(g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: false }]).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: false }]).abort, false);
  const third = g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: false }]);
  assert.equal(third.abort, true);
  assert.match(third.reason, /bash/);
});

test('afterToolRound resets streak on success', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '2'
  });
  g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: false }]);
  assert.equal(g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: true }]).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash' }], [{ name: 'bash', ok: false }]).abort, false);
});

test('checkAssistantRepetition aborts on identical fingerprints', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_REPEAT_WINDOW: '8',
    RAW_AGENT_RECOVERY_REPEAT_RATIO: '0.75'
  });
  const parts = [{ type: 'text', text: 'same' }];
  for (let i = 0; i < 3; i++) {
    assert.equal(g.checkAssistantRepetition(parts).abort, false);
  }
  const fourth = g.checkAssistantRepetition(parts);
  assert.equal(fourth.abort, true);
});

test('afterToolRound same-name different args does not abort', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '99'
  });
  const ok = [{ name: 'bash', ok: true }];
  assert.equal(g.afterToolRound([{ name: 'bash', input: { command: 'ls' } }], ok).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash', input: { command: 'cat a' } }], ok).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash', input: { command: 'grep x' } }], ok).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash', input: { command: 'pwd' } }], ok).abort, false);
  assert.equal(g.afterToolRound([{ name: 'bash', input: { command: 'whoami' } }], ok).abort, false);
});

test('afterToolRound aborts when the same tool-call content repeats', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '99'
  });
  const call = [{ name: 'bash', input: { command: 'ls', timeout: 1 } }];
  const reordered = [{ name: 'bash', input: { timeout: 1, command: 'ls' } }];
  const ok = [{ name: 'bash', ok: true }];
  assert.equal(g.afterToolRound(call, ok).abort, false);
  assert.equal(g.afterToolRound(reordered, ok).abort, false);
  const t = g.afterToolRound(call, ok);
  assert.equal(t.abort, true);
  assert.match(t.reason, /repeat detection: same tool-call content/);
  assert.match(t.reason, /bash/);
  assert.doesNotMatch(t.reason, /first tool/);
});

test('afterToolRound retains each full sequence without new successful evidence [AC:tool-progress-guard#AC-2]', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3',
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '99'
  });
  const ok = [
    { name: 'bash', ok: true },
    { name: 'read_file', ok: true }
  ];
  const seqA = [
    { name: 'bash', input: { command: 'ls' } },
    { name: 'read_file', input: { path: 'a.txt' } }
  ];
  const seqB = [
    { name: 'bash', input: { command: 'ls' } },
    { name: 'read_file', input: { path: 'b.txt' } }
  ];
  const seqSwapped = [
    { name: 'read_file', input: { path: 'a.txt' } },
    { name: 'bash', input: { command: 'ls' } }
  ];
  assert.equal(g.afterToolRound(seqA, ok).abort, false);
  assert.equal(g.afterToolRound(seqB, ok).abort, false);
  assert.equal(g.afterToolRound(seqSwapped, ok).abort, false);
  assert.equal(g.afterToolRound(seqA, ok).abort, false);
  // Other call sequences without result content do not prove progress on seqA.
  const hit = g.afterToolRound(seqA, ok);
  assert.equal(hit.abort, true);
  assert.match(hit.reason, /same tool-call content/);
  assert.match(hit.reason, /bash/);
  assert.match(hit.reason, /read_file/);
});

test('different arguments of the same tool do not share a failure streak [AC:tool-loop-same-call#AC-1]', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3',
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '99'
  });
  assert.equal(
    g.afterToolRound([{ name: 'bash', input: { command: 'ls' } }], [{ name: 'bash', ok: false }]).abort,
    false
  );
  assert.equal(
    g.afterToolRound([{ name: 'bash', input: { command: 'cat' } }], [{ name: 'bash', ok: false }]).abort,
    false
  );
  const third = g.afterToolRound(
    [{ name: 'bash', input: { command: 'grep' } }],
    [{ name: 'bash', ok: false }]
  );
  assert.equal(third.abort, false);
});

test('afterToolRound keeps nested tool args distinct and clears a stale failure after a same-domain write', () => {
  const g = new SessionLoopGuard({
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '2',
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '99'
  });
  const fail = (command) => g.afterToolRound(
    [{
      name: 'bash',
      input: { payload: { command, options: { timeout_ms: 1000 } } }
    }],
    [{ name: 'bash', ok: false }]
  );

  assert.equal(fail('echo one').abort, false);
  assert.equal(fail('echo two').abort, false);
  const repeated = fail('echo one');
  assert.equal(repeated.abort, true);
  assert.match(repeated.reason, /failed 2 times/);
  assert.match(repeated.reason, /bash/);

  assert.equal(
    g.afterToolRound(
      [{ name: 'write_file', input: { path: 'a.txt' } }],
      [{ name: 'write_file', ok: true }]
    ).abort,
    false
  );
  assert.equal(fail('echo one').abort, false);
  const again = fail('echo one');
  assert.equal(again.abort, true);
  assert.match(again.reason, /failed 2 times/);
});

test('core kernel delivers session_start and before_turn systemMessage inside turnInput.messages on turn 0 of a 1-turn run', async () => {
  const store = createMemorySurfaceStore();
  const session = store.createSession({
    title: 'core-lifecycle-notices',
    mode: 'chat',
    agentId: 'general'
  });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'hello core' }]);

  const capturedMessagesByTurn = [];
  const adapter = {
    name: 'scripted-core-notices',
    async runTurn(input) {
      capturedMessagesByTurn.push(input.messages);
      return {
        stopReason: 'end',
        assistantParts: [{ type: 'text', text: 'done on turn 0' }]
      };
    },
    async summarizeMessages() {
      return 'summary';
    }
  };

  const host = createEmbedTurnHost({
    store,
    model: adapter,
    tools: [],
    maxTurns: 1
  });
  host.extensionRegistry.register({
    id: 'core-lifecycle-notice-ext',
    name: 'core-lifecycle-notice-ext',
    handlers: {
      session_start: async () => ({ systemMessage: '[ext] core-session-start-visible-turn-0' }),
      before_turn: async (ctx) => ({ systemMessage: `[ext] core-before-turn-${ctx.meta?.turn ?? 'x'}` })
    }
  });

  try {
    const record = await runSessionKernel(host, session.id);
    assert.equal(record.status, 'idle');
    assert.equal(capturedMessagesByTurn.length, 1);

    const turn0SystemTexts = capturedMessagesByTurn[0]
      .filter((msg) => msg.role === 'system')
      .flatMap((msg) => msg.parts)
      .filter((part) => part.type === 'text')
      .map((part) => part.text);

    assert.equal(
      turn0SystemTexts.some((text) => text.includes('[ext] core-session-start-visible-turn-0')),
      true,
      `expected session_start notice in turn 0 turnInput.messages, got: ${JSON.stringify(turn0SystemTexts)}`
    );
    assert.equal(
      turn0SystemTexts.some((text) => text.includes('[ext] core-before-turn-0')),
      true,
      `expected before_turn notice in turn 0 turnInput.messages, got: ${JSON.stringify(turn0SystemTexts)}`
    );
  } finally {
    host.dispose();
  }
});
