import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RepetitionLoopAbortError } from '@ppeng/agent-loop';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { RawAgentRuntime, BotCoachingService } = await import('../dist/index.js');
const { resolveMemoryTurnOutcome } = await import('../dist/memory/memory-turn-end.js');
const { writeMemorySettings } = await import('../dist/memory/memory-settings.js');
const { writeSkillSettings } = await import('../dist/skills/skill-settings.js');
const { backgroundCaseReviewLaunchCount } = await import('../dist/evolving/background-reviewer.js');

const TASK = 'Document the preview deploy rollback order, the acceptance checklist, and the maintenance window for the on-call operator.';
const ANSWER = 'Rollback order is freeze, revert, then verify the checklist.';
const FOLLOW_UP = 'FOLLOWUP_FROM_A_DIFFERENT_TURN: Describe emergency staging database recovery procedures.';
const PRINCIPAL = { userId: 'outcome-user', tenantId: 'outcome-tenant' };
const ENV_KEYS = [
  'RAW_AGENT_MAX_TURNS',
  'RAW_AGENT_MODEL_MAX_RETRIES',
  'RAW_AGENT_EVOLVING',
  'RAW_AGENT_EVOLVING_REVIEWER',
  'RAW_AGENT_EVOLVING_EMBEDDINGS',
  'RAW_AGENT_EVOLVING_FEEDBACK_DELTA',
  'RAW_AGENT_API_KEY',
  'RAW_AGENT_BASE_URL',
  'RAW_AGENT_MODEL_NAME'
];

function savedEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function textAdapter(handler) {
  return {
    name: 'scripted-outcome',
    async runTurn(input) {
      return handler(input);
    },
    async summarizeMessages() {
      return '';
    }
  };
}

function answer() {
  return { stopReason: 'end', assistantParts: [{ type: 'text', text: ANSWER }] };
}

async function openRuntime(t, adapter, envPatch) {
  const saved = savedEnv();
  let runtime;
  t.after(async () => {
    restoreEnv(saved);
    if (!runtime) return;
    const sessions = runtime.store.listSessions();
    await runtime.destroy();
    await Promise.all(sessions.map(({ id }) => runtime.listTraceEvents(id)));
  });
  for (const [key, value] of Object.entries({ RAW_AGENT_EVOLVING: '0', ...envPatch })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const repoRoot = createTempDir(t, 'mem-rt-repo-');
  const stateDir = createTempDir(t, 'mem-rt-state-');
  runtime = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: adapter });
  writeMemorySettings(runtime.store, {
    curatorMode: 'inline',
    dialogueExtract: false,
    dreamerEnabled: false,
    minTaskTools: 0
  });
  return { runtime, repoRoot, stateDir };
}

function taskEnds(runtime, sessionId) {
  return runtime.store.agentMemory().listObservations({ sessionId, limit: 20 })
    .filter((row) => row.kind === 'task_end');
}

function taskEnd(runtime, sessionId) {
  return taskEnds(runtime, sessionId)[0];
}

async function settle(run) {
  try {
    return await run;
  } catch {
    return undefined;
  }
}

test('resolveMemoryTurnOutcome maps live kernel stop reasons', () => {
  for (const stopReason of ['repetition', 'model_error', 'tool_loop', 'turn_recovery', 'error', 'timeout']) {
    assert.equal(resolveMemoryTurnOutcome({ stopReason }), 'failure', stopReason);
  }
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'aborted' }), 'aborted');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns', endedWithAnswer: true }), 'partial');
  assert.equal(resolveMemoryTurnOutcome({ outcome: 'partial', stopReason: 'max_turns', endedWithAnswer: true }), 'partial');
  assert.equal(resolveMemoryTurnOutcome({ stopReason: 'max_turns' }), 'failure');
});

test('live runtime records answered max_turns as partial', async (t) => {
  const { runtime } = await openRuntime(t, textAdapter(() => answer()), { RAW_AGENT_MAX_TURNS: '1' });
  const session = runtime.createChatSession({
    title: 'max-turns',
    message: TASK,
    metadata: { userId: 'outcome-user', tenantId: 'outcome-tenant' }
  });
  await runtime.runSession(session.id);
  const row = taskEnd(runtime, session.id);
  assert.ok(row, 'task_end observation');
  assert.equal(row.outcome, 'partial');
});

test('live runtime records model_error and repetition as failure', async (t) => {
  const cases = [
    {
      title: 'model-error',
      adapter: textAdapter(async () => { throw new Error('upstream model exploded'); })
    },
    {
      title: 'repetition',
      adapter: textAdapter(async () => { throw new RepetitionLoopAbortError('sequence repeated'); })
    }
  ];
  for (const item of cases) {
    await t.test(item.title, async (t) => {
      const { runtime } = await openRuntime(t, item.adapter, { RAW_AGENT_MODEL_MAX_RETRIES: '0' });
      const session = runtime.createChatSession({
        title: item.title,
        message: TASK,
        metadata: PRINCIPAL
      });
      await settle(runtime.runSession(session.id));
      const row = taskEnd(runtime, session.id);
      assert.ok(row, 'task_end observation');
      assert.equal(row.outcome, 'failure');
    });
  }
});

async function waitForReviewerTrace(runtime, sessionId) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const traces = await runtime.listTraceEvents(sessionId);
    if (traces.some(({ kind }) => kind === 'evolving_case')) return;
    await sleep(10);
  }
  assert.fail('reviewer did not persist a case');
}

for (const variant of ['agent-loop', 'ppeng']) {
  test(`${variant}: public cancel records exactly one aborted observation`, { timeout: 5_000 }, async (t) => {
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    const adapter = textAdapter(({ signal }) => new Promise((_, reject) => {
      const abort = () => reject(new Error('session aborted'));
      signal.addEventListener('abort', abort, { once: true });
      started();
    }));
    const { runtime } = await openRuntime(t, adapter, {});
    runtime.store.setDaemonControl('loop_settings', { kernelVariant: variant });
    const session = runtime.createChatSession({ title: 'cancelled', message: TASK, metadata: PRINCIPAL });
    const pending = settle(runtime.runSession(session.id));
    await ready;
    runtime.cancelSession(session.id);
    await pending;
    runtime.cancelSession(session.id);
    assert.equal(runtime.store.getSession(session.id).metadata.outcome.kind, 'aborted');
    const rows = taskEnds(runtime, session.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'aborted');
    assert.equal(rows[0].taskContent, TASK);
  });

  test(`${variant}: an immediate error cannot inherit the preceding turn's tools or answer`, async (t) => {
    let calls = 0;
    const adapter = textAdapter(() => {
      calls += 1;
      if (calls === 1) {
        return {
          stopReason: 'tool_use',
          assistantParts: [{ type: 'tool_call', toolCallId: 'first-turn-read', name: 'memory_get', input: { scope: 'scratch' } }]
        };
      }
      if (calls === 2) return answer();
      throw new Error('Second turn model failed before any tool call or reply');
    });
    const { runtime } = await openRuntime(t, adapter, {
      RAW_AGENT_MAX_TURNS: '4',
      RAW_AGENT_MODEL_MAX_RETRIES: '0'
    });
    runtime.store.setDaemonControl('loop_settings', { kernelVariant: variant });
    writeMemorySettings(runtime.store, { minTaskTools: 1 });
    const session = runtime.createChatSession({ title: 'separate history', message: TASK, metadata: PRINCIPAL });
    await runtime.runSession(session.id);
    const first = taskEnd(runtime, session.id);
    assert.equal(first.outcome, 'success');
    assert.equal(first.gate, 'accepted');
    assert.deepEqual(first.toolsUsed, ['memory_get']);
    assert.equal(first.rawSummary, ANSWER);
    runtime.sendUserMessage(session.id, FOLLOW_UP, { autoRun: false });
    await settle(runtime.runSession(session.id));

    const rows = taskEnds(runtime, session.id);
    assert.equal(rows.length, 2);
    const failure = rows.find((row) => row.outcome === 'failure');
    assert.ok(failure, 'failure observation');
    assert.deepEqual({
      taskContent: failure.taskContent,
      toolsUsed: failure.toolsUsed,
      rawSummary: failure.rawSummary ?? '',
      gateReason: failure.gateReason,
      writtenMemoryId: failure.writtenMemoryId
    }, {
      taskContent: FOLLOW_UP,
      toolsUsed: [],
      rawSummary: '',
      gateReason: 'gate_shallow_execution',
      writtenMemoryId: undefined
    });
  });

  test(`${variant}: a follow-up during task unlock cannot change the review or curator observation`, async (t) => {
    const outcome = variant === 'agent-loop' ? 'partial' : 'success';
    const baseUrl = 'http://127.0.0.1:1/review-fixture';
    const requests = [];
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, `${baseUrl}/chat/completions`);
      const request = JSON.parse(JSON.parse(options.body).messages[1].content);
      requests.push(request);
      return Response.json({
        choices: [{ message: { content: JSON.stringify({
          skip: false,
          task_fingerprint: `rollback-fixture-${requests.length}`,
          outcome: request.outcome,
          what_worked: 'Freeze then revert'
        }) } }]
      });
    });
    const { runtime } = await openRuntime(t, textAdapter(answer), {
      RAW_AGENT_MAX_TURNS: variant === 'agent-loop' ? '1' : '3',
      RAW_AGENT_EVOLVING: '1',
      RAW_AGENT_EVOLVING_REVIEWER: '1',
      RAW_AGENT_EVOLVING_EMBEDDINGS: '0',
      RAW_AGENT_API_KEY: 'fixture-only',
      RAW_AGENT_BASE_URL: baseUrl,
      RAW_AGENT_MODEL_NAME: 'fixture-only'
    });
    runtime.store.setDaemonControl('loop_settings', { kernelVariant: variant });
    const { session, task } = runtime.createTaskSession({ title: 'task-race', message: TASK, metadata: PRINCIPAL });
    const dependent = runtime.createTaskSession({ title: 'depends', blockedBy: [task.id], message: 'Dependent task only.' });
    const updateTask = runtime.store.updateTask.bind(runtime.store);
    let sent;
    t.mock.method(runtime.store, 'updateTask', (id, patch) => {
      const updated = updateTask(id, patch);
      if (id === dependent.task.id && patch.blockedBy?.length === 0) {
        sent = new Promise((resolve, reject) => {
          queueMicrotask(() => {
            try { resolve(runtime.sendUserMessage(session.id, FOLLOW_UP, { autoRun: false })); }
            catch (error) { reject(error); }
          });
        });
      }
      return updated;
    });
    await runtime.runSession(session.id);
    assert.ok(sent, 'task completion unlocked its dependent task');
    await sent;
    await waitForReviewerTrace(runtime, session.id);
    assert.ok(runtime.store.listMessages(session.id).some((row) => row.role === 'user'
      && row.parts.some((part) => part.type === 'text' && part.text === FOLLOW_UP)));
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(backgroundCaseReviewLaunchCount(session.id), 1);
    assert.deepEqual(runtime.store.db.prepare('SELECT task_fingerprint, outcome FROM agent_cases WHERE session_id = ?')
      .all(session.id).map((row) => ({ ...row })), [{ task_fingerprint: 'rollback-fixture-1', outcome }]);
    assert.equal(requests[0].outcome, outcome);
    assert.ok(requests[0].excerpts.includes(TASK), 'reviewer saw the original task');
    assert.ok(requests[0].excerpts.includes(ANSWER), 'reviewer saw the original answer');
    assert.ok(!requests[0].excerpts.includes(FOLLOW_UP), 'reviewer excluded the follow-up');
    const [observation, ...duplicates] = taskEnds(runtime, session.id);
    assert.deepEqual(duplicates, []);
    assert.deepEqual({
      outcome: observation.outcome,
      taskContent: observation.taskContent,
      rawSummary: observation.rawSummary
    }, {
      outcome,
      taskContent: TASK,
      rawSummary: ANSWER
    });
  });
}

for (const outcome of ['partial', 'success']) {
  test(`live ${outcome} feedback rewards only cases applicable to a successful turn`, async (t) => {
    const { runtime } = await openRuntime(t, textAdapter(answer), {
      RAW_AGENT_MAX_TURNS: outcome === 'partial' ? '1' : '3',
      RAW_AGENT_EVOLVING: '1',
      RAW_AGENT_EVOLVING_REVIEWER: '0',
      RAW_AGENT_EVOLVING_EMBEDDINGS: '0',
      RAW_AGENT_EVOLVING_FEEDBACK_DELTA: '0.06'
    });
    const session = runtime.createChatSession({ title: 'release checklist', message: TASK, metadata: PRINCIPAL });
    const candidates = [
      { taskFingerprint: 'graphql', applicableWhen: 'graphql subscriptions backlog' },
      { taskFingerprint: 'rollback', applicableWhen: 'preview deploy rollback' },
      { taskFingerprint: 'repetition', signals: { trigger: 'repetition' } }
    ];
    const ids = candidates.map((candidate) =>
      runtime.store.insertAgentCase({
        ...candidate,
        sessionId: session.id,
        agentId: 'general',
        outcome: 'success',
        confidence: 0.40,
        source: 'reviewer'
      }).id
    );
    runtime.store.updateSession(session.id, {
      metadata: { ...session.metadata, evolvingPendingCaseIds: ids, evolvingPendingTrigger: 'repetition' }
    });
    await runtime.runSession(session.id);

    assert.equal(taskEnd(runtime, session.id).outcome, outcome);
    const cases = runtime.store.getAgentCaseStore();
    const applicableConfidence = outcome === 'success' ? 0.46 : 0.40;
    assert.deepEqual(ids.map((id) => cases.getById(id).confidence), [0.40, applicableConfidence, applicableConfidence]);
    const metadata = runtime.store.getSession(session.id).metadata;
    assert.deepEqual(metadata.evolvingPendingCaseIds, []);
    assert.equal(metadata.evolvingPendingTrigger, undefined);
  });
}

function writeBashSkill(stateDir) {
  const dir = join(stateDir, 'skills', 'bash-gated-deploy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), [
    '---',
    'name: bash-gated-deploy',
    'description: Deploy helper that only applies when bash is visible.',
    'triggers: [bash-gated-deploy-token]',
    'requires-tools: [bash]',
    '---',
    '',
    'Use bash for this deploy.',
    ''
  ].join('\n'));
}

function verified(id, rule, triggerScope) {
  return {
    id,
    rule,
    source: 'operator',
    status: 'verified',
    checks: [{ scenario: id, outcome: 'passed', evidence: 'operator checked the turn' }],
    triggerScope
  };
}

test('live prompt exposes visibleTools and host', async (t) => {
  const prompts = [];
  const { runtime, stateDir } = await openRuntime(
    t,
    textAdapter((input) => {
      prompts.push(input.systemPrompt ?? '');
      return answer();
    }),
    {}
  );
  writeBashSkill(stateDir);
  writeSkillSettings(runtime.store, { routingMode: 'legacy', disclosureMode: 'shortlist', topK: 5, strictLoad: false });
  runtime.promptBuilder.invalidateSkillsCache();
  const present = runtime.createBot({ name: 'Bash coach' });
  new BotCoachingService(runtime.store).save(present.id, 0, { host: 'lab-host' }, [
    verified('bash-rule', 'BASH-COACHING-RULE-991', { requiresTools: ['bash'] }),
    verified('host-rule', 'HOST-COACHING-RULE-992', { hosts: ['lab-host'] })
  ]);
  const presentSession = runtime.store.getSession(present.canonicalSessionId);
  runtime.store.updateSession(present.canonicalSessionId, {
    metadata: { ...presentSession.metadata, allowedSkills: ['bash-gated-deploy'] }
  });
  runtime.store.appendMessage(present.canonicalSessionId, 'user', [{
    type: 'text',
    text: 'please bash-gated-deploy-token the preview service'
  }]);
  await runtime.runSession(present.canonicalSessionId);
  const presentPrompt = prompts.at(-1) ?? '';
  const presentRouting = runtime.promptBuilder.getRouting(present.canonicalSessionId);
  assert.ok(presentRouting?.shortlistNames?.includes('bash-gated-deploy'), 'bash skill stays when bash is visible');
  assert.match(presentPrompt, /BASH-COACHING-RULE-991/);
  assert.match(presentPrompt, /HOST-COACHING-RULE-992/);

  const absent = runtime.createBot({ name: 'No bash coach' });
  new BotCoachingService(runtime.store).save(absent.id, 0, { host: 'lab-host' }, [
    verified('bash-rule', 'BASH-COACHING-RULE-991', { requiresTools: ['bash'] }),
    verified('host-rule', 'HOST-COACHING-RULE-992', { hosts: ['lab-host'] })
  ]);
  const current = runtime.store.getSession(absent.canonicalSessionId);
  runtime.store.updateSession(absent.canonicalSessionId, {
    metadata: { ...current.metadata, allowedTools: ['read_file'], allowedSkills: ['bash-gated-deploy'] }
  });
  runtime.store.appendMessage(absent.canonicalSessionId, 'user', [{
    type: 'text',
    text: 'please bash-gated-deploy-token the preview service'
  }]);
  await runtime.runSession(absent.canonicalSessionId);
  const absentPrompt = prompts.at(-1) ?? '';
  const absentRouting = runtime.promptBuilder.getRouting(absent.canonicalSessionId);
  assert.equal(absentRouting?.shortlistNames?.includes('bash-gated-deploy'), false);
  assert.equal(absentPrompt.includes('BASH-COACHING-RULE-991'), false);
  assert.match(absentPrompt, /HOST-COACHING-RULE-992/);
});
