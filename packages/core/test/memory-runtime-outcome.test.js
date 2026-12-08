import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RepetitionLoopAbortError } from '@ppeng/agent-loop';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const { RawAgentRuntime, BotCoachingService } = await import('../dist/index.js');
const { resolveMemoryTurnOutcome } = await import('../dist/memory/memory-turn-end.js');
const { writeMemorySettings } = await import('../dist/memory/memory-settings.js');
const { writeSkillSettings } = await import('../dist/skills/skill-settings.js');
const {
  backgroundCaseReviewLaunchCount,
  backgroundCaseReviewScheduledOutcome
} = await import('../dist/evolving/background-reviewer.js');

const TASK = 'Document the preview deploy rollback order, the acceptance checklist, and the maintenance window for the on-call operator.';
const ENV_KEYS = [
  'RAW_AGENT_MAX_TURNS',
  'RAW_AGENT_EVOLVING',
  'RAW_AGENT_EVOLVING_REVIEWER',
  'RAW_AGENT_EVOLVING_EMBEDDINGS',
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
  return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'Rollback order is freeze, revert, then verify the checklist.' }] };
}

async function openRuntime(t, adapter, envPatch, keepEnv = false) {
  const saved = savedEnv();
  for (const [key, value] of Object.entries(envPatch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const repoRoot = createTempDir(t, 'mem-rt-repo-');
  const stateDir = createTempDir(t, 'mem-rt-state-');
  const runtime = new RawAgentRuntime({ repoRoot, stateDir, modelAdapter: adapter });
  writeMemorySettings(runtime.store, {
    curatorMode: 'inline',
    dialogueExtract: false,
    dreamerEnabled: false,
    minTaskTools: 0
  });
  if (!keepEnv) restoreEnv(saved);
  t.after(async () => {
    restoreEnv(saved);
    try { await runtime.destroy(); } catch { /* already closed */ }
  });
  return { runtime, repoRoot, stateDir };
}

function taskEnd(runtime, sessionId) {
  return runtime.store.agentMemory().listObservations({ sessionId, limit: 20 })
    .find((row) => row.kind === 'task_end');
}

async function settle(run) {
  try {
    return await run;
  } catch {
    return undefined;
  }
}

test('resolveMemoryTurnOutcome maps live kernel stop reasons', () => {
  for (const stopReason of ['repetition', 'model_error', 'tool_loop', 'turn_recovery', 'aborted', 'error', 'timeout']) {
    assert.equal(resolveMemoryTurnOutcome({ stopReason }), 'failure', stopReason);
  }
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

test('live runtime records aborted, model_error, and repetition as failure', async (t) => {
  const abortGate = {};
  const cases = [
    {
      title: 'aborted',
      adapter: null,
      async drive(runtime, session) {
        const pending = runtime.runSession(session.id);
        await abortGate.ready;
        runtime.cancelSession(session.id);
        await settle(pending);
      }
    },
    {
      title: 'model-error',
      adapter: textAdapter(async () => { throw new Error('upstream model exploded'); }),
      async drive(runtime, session) {
        await settle(runtime.runSession(session.id));
      }
    },
    {
      title: 'repetition',
      adapter: textAdapter(async () => { throw new RepetitionLoopAbortError('sequence repeated'); }),
      async drive(runtime, session) {
        await settle(runtime.runSession(session.id));
      }
    }
  ];
  for (const item of cases) {
    if (item.title === 'aborted') {
      let resolveReady = () => {};
      abortGate.ready = new Promise((resolve) => { resolveReady = resolve; });
      item.adapter = textAdapter((input) => new Promise((_, reject) => {
        resolveReady();
        const fail = () => reject(new Error('session aborted'));
        if (input.signal?.aborted) fail();
        else input.signal?.addEventListener('abort', fail, { once: true });
      }));
    }
    const { runtime } = await openRuntime(t, item.adapter, {});
    const session = runtime.createChatSession({
      title: item.title,
      message: TASK,
      metadata: { userId: 'outcome-user', tenantId: 'outcome-tenant' }
    });
    await item.drive(runtime, session);
    const row = taskEnd(runtime, session.id);
    assert.ok(row, `${item.title} task_end`);
    assert.equal(row.outcome, 'failure', item.title);
  }
});

test('concurrent send between outcome and completion schedules one review', async (t) => {
  const { runtime } = await openRuntime(t, textAdapter(() => answer()), {
    RAW_AGENT_MAX_TURNS: '1',
    RAW_AGENT_EVOLVING: '1',
    RAW_AGENT_EVOLVING_REVIEWER: '1',
    RAW_AGENT_EVOLVING_EMBEDDINGS: '0',
    RAW_AGENT_API_KEY: undefined,
    RAW_AGENT_BASE_URL: undefined,
    RAW_AGENT_MODEL_NAME: undefined
  }, true);
  const session = runtime.createChatSession({ title: 'review-race', message: TASK });
  let injected = false;
  const original = runtime.store.updateSession.bind(runtime.store);
  runtime.store.updateSession = (id, patch) => {
    const updated = original(id, patch);
    if (!injected && id === session.id && (patch?.status === 'idle' || patch?.status === 'completed')) {
      injected = true;
      runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'concurrent follow-up while review is queued' }]);
    }
    return updated;
  };
  await runtime.runSession(session.id);
  assert.equal(injected, true);
  assert.equal(backgroundCaseReviewLaunchCount(session.id), 1);
  assert.equal(backgroundCaseReviewScheduledOutcome(session.id), 'partial');
});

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
