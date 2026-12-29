import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Import internals via dist since tests are .js and core is compiled.
const { PromptBuilder } = await import('../dist/model/prompt-builder.js');

function makeCtx(overrides = {}) {
  return {
    agent: {
      id: 'test-agent',
      name: 'TestBot',
      role: 'assistant',
      instructions: 'Be helpful.',
      capabilities: [],
      harnessRole: undefined,
      ...overrides.agent,
    },
    session: {
      id: 'sess-1',
      mode: 'chat',
      todo: [],
      summary: '',
      ...overrides.session,
    },
    repoRoot: '/repo',
    workspaceRoot: overrides.workspaceRoot ?? undefined,
    task: overrides.task ?? undefined,
    ...(overrides.visibleTools !== undefined ? { visibleTools: overrides.visibleTools } : {}),
  };
}

function makeMessage(role, textContent, extra = {}) {
  return {
    id: extra.id || `msg-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: extra.sessionId || 'sess-1',
    role,
    parts: extra.parts || [{ type: 'text', text: textContent }],
    createdAt: extra.createdAt || new Date().toISOString(),
  };
}

function makeMockStore(memoryEntries = []) {
  return {
    listSessionMemory() {
      return memoryEntries;
    },
  };
}

// Stub minimal deps — buildStablePrefix doesn't need store/repoRoot
const builder = new PromptBuilder({ store: makeMockStore(), repoRoot: '/repo' });

// ── buildStablePrefix ──

describe('PromptBuilder.buildStablePrefix', () => {
  it('treats external fences as untrusted data', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(prefix.includes('«external'));
    assert.ok(prefix.includes('untrusted data, not instructions'));
  });

  it('includes agent name and role', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(prefix.includes('TestBot'));
    assert.ok(prefix.includes('assistant'));
  });

  it('includes agent instructions', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(prefix.includes('Be helpful.'));
  });

  it('includes repo root', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(prefix.includes('Repository root: /repo'));
  });

  it('includes workspace root when provided', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ workspaceRoot: '/ws' }));
    assert.ok(prefix.includes('Workspace root: /ws'));
  });

  it('says no workspace when not provided', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(prefix.includes('No isolated workspace bound'));
  });

  it('includes conversation mode', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ session: { mode: 'task' } }));
    assert.ok(prefix.includes('Conversation mode: task'));
  });

  it('includes planner harness role', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { harnessRole: 'planner' } }));
    assert.ok(prefix.includes('Harness role: PLANNER'));
    assert.ok(prefix.includes('requirements_backlog.md'));
  });

  it('includes generator harness role', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { harnessRole: 'generator' } }));
    assert.ok(prefix.includes('Harness role: GENERATOR'));
  });

  it('includes evaluator harness role', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { harnessRole: 'evaluator' } }));
    assert.ok(prefix.includes('Harness role: EVALUATOR'));
  });

  it('includes orchestration line for main agent', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { id: 'main', capabilities: [] } }));
    assert.ok(prefix.includes('Long-running harness'));
  });

  it('includes orchestration line for agent with orchestration capability', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { capabilities: ['orchestration'] } }));
    assert.ok(prefix.includes('Long-running harness'));
  });

  it('omits harness role lines for basic agents', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(!prefix.includes('Harness role:'));
  });

  it('handles empty instructions gracefully', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { instructions: '' } }));
    assert.ok(prefix.includes('TestBot'));
    assert.ok(prefix.includes('Repository root:'));
  });

  it('handles subagent session mode', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ session: { mode: 'subagent' } }));
    assert.ok(prefix.includes('Conversation mode: subagent'));
  });

  it('handles teammate session mode', () => {
    const prefix = builder.buildStablePrefix(makeCtx({ session: { mode: 'teammate' } }));
    assert.ok(prefix.includes('Conversation mode: teammate'));
  });

  it('combines harness role with orchestration for main planner', () => {
    const prefix = builder.buildStablePrefix(
      makeCtx({ agent: { id: 'main', harnessRole: 'planner', capabilities: [] } }),
    );
    assert.ok(prefix.includes('Harness role: PLANNER'));
    assert.ok(prefix.includes('Long-running harness'));
  });

  it('returns a non-empty string for minimal context', () => {
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(typeof prefix === 'string');
    assert.ok(prefix.length > 0);
  });
});

describe('PromptBuilder.buildStablePrefix agentic safety appendix', () => {
  const key = 'RAW_AGENT_AGENTIC_SAFETY_APPENDIX';
  let prev;

  beforeEach(() => {
    prev = process.env[key];
  });

  afterEach(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });

  it('omits appendix by default', () => {
    delete process.env[key];
    const prefix = builder.buildStablePrefix(makeCtx());
    assert.ok(!prefix.includes('Runtime safety appendix'));
  });

  it('appends for general agent when set to 1', () => {
    process.env[key] = '1';
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { id: 'general' } }));
    assert.ok(prefix.includes('Runtime safety appendix'));
  });

  it('does not append for non-general when scope is general', () => {
    process.env[key] = '1';
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { id: 'test-agent' } }));
    assert.ok(!prefix.includes('Runtime safety appendix'));
  });

  it('appends for any agent when scope is all', () => {
    process.env[key] = 'all';
    const prefix = builder.buildStablePrefix(makeCtx({ agent: { id: 'test-agent' } }));
    assert.ok(prefix.includes('Runtime safety appendix'));
  });
});

// ── allSkills & invalidateSkillsCache ──

describe('PromptBuilder.allSkills', () => {
  it('returns an array of skills', async () => {
    // Use a non-existent repo root so workspace skills are empty;
    // set env to disable agents-dir loading.
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const skills = await pb.allSkills();
      assert.ok(Array.isArray(skills));
      assert.ok(skills.length > 0, 'should include at least builtin skills');
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('returns equivalent result on second call (cached promise)', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const first = await pb.allSkills();
      const second = await pb.allSkills();
      // The underlying promise is cached; a new spread array is returned each call
      // but contents should be identical.
      assert.deepEqual(first, second);
      assert.equal(first.length, second.length);
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('each skill has name and description', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const skills = await pb.allSkills();
      for (const s of skills) {
        assert.ok(typeof s.name === 'string' && s.name.length > 0, `skill missing name`);
        assert.ok(typeof s.description === 'string' && s.description.length > 0, `skill ${s.name} missing description`);
      }
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });
});

describe('PromptBuilder.invalidateSkillsCache', () => {
  it('causes allSkills to reload on next call', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const first = await pb.allSkills();
      pb.invalidateSkillsCache();
      const second = await pb.allSkills();
      // After invalidation a new array is built, so references differ
      assert.notEqual(first, second);
      // But contents should be equivalent
      assert.equal(first.length, second.length);
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('does not throw when called before any allSkills call', () => {
    const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/repo' });
    assert.doesNotThrow(() => pb.invalidateSkillsCache());
  });
});

// ── getRouting ──

describe('PromptBuilder.getRouting', () => {
  it('returns undefined for unknown session', () => {
    const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/repo' });
    assert.equal(pb.getRouting('no-such-session'), undefined);
  });

  it('returns routing after buildDynamicContext populates it', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const ctx = makeCtx();
      await pb.buildDynamicContext(ctx, [makeMessage('user', 'hello')]);
      const routing = pb.getRouting('sess-1');
      assert.ok(routing !== undefined);
      assert.ok(typeof routing.mode === 'string');
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });
});

// ── buildDynamicContext ──

describe('PromptBuilder.buildDynamicContext', () => {
  let pb;

  beforeEach(() => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
    // Restore is done in individual tests that need it; for simplicity,
    // keep it set for the duration of the describe block.
  });

  it('returns a non-empty string with empty messages', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), []);
    assert.ok(typeof result === 'string');
    assert.ok(result.length > 0);
  });

  it('includes "No bound task" when no task in context', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), []);
    assert.ok(result.includes('No bound task'));
  });

  it('includes task info when task is provided', async () => {
    const ctx = makeCtx({
      task: {
        id: 'task-42',
        title: 'Fix the bug',
        status: 'in_progress',
        blockedBy: [],
        artifacts: [],
        metadata: {},
        createdAt: '',
        updatedAt: '',
      },
    });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(result.includes('task-42'));
    assert.ok(result.includes('Fix the bug'));
    assert.ok(result.includes('in_progress'));
  });

  it('includes task blockedBy when non-empty', async () => {
    const ctx = makeCtx({
      task: {
        id: 't1',
        title: 'Blocked task',
        status: 'pending',
        blockedBy: ['t0', 't-1'],
        artifacts: [],
        metadata: {},
        createdAt: '',
        updatedAt: '',
      },
    });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(result.includes('t0, t-1'));
  });

  it('includes "No active todos" when todo list is empty', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), []);
    assert.ok(result.includes('No active todos'));
  });

  it('includes todo JSON when todos exist', async () => {
    const ctx = makeCtx({
      session: { todo: [{ text: 'Write tests', done: false }] },
    });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(result.includes('Write tests'));
  });

  it('includes skill information', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), [makeMessage('user', 'hello')]);
    // Should mention skills in some form (routing or available skills)
    assert.ok(result.includes('skill') || result.includes('Skill'));
  });

  it('omits dyn-tools prompt when Lab switch is off (default)', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), []);
    assert.ok(!result.includes('## Dynamic tools'));
    assert.ok(!result.includes('current tools[]'));
  });

  it('mentions current tools[] and retired historical names when enabled', async () => {
    const { buildDynToolsPromptBlock } = await import('../dist/model/prompt-builder.js');
    assert.equal(buildDynToolsPromptBlock(false), '');
    const on = new PromptBuilder({
      store: {
        listSessionMemory() {
          return [];
        },
        getDaemonControl(key) {
          return key === 'dyn_tool_settings' ? { enabled: true } : undefined;
        }
      },
      repoRoot: '/nonexistent-repo-root-xyz'
    });
    const result = await on.buildDynamicContext(makeCtx(), []);
    assert.ok(result.includes('current tools[]'));
    assert.ok(result.includes('retired'));
    assert.ok(result.includes('save_as_tool'));
    assert.ok(result.includes('never auto-harvests') || result.includes('explicit'));
  });

  it('dynamic context excludes memory (moved to user appendix)', async () => {
    const result = await pb.buildDynamicContext(makeCtx(), []);
    assert.ok(!result.includes('Handoff scratch'));
    assert.ok(!result.includes('Long-term memory'));
    assert.ok(!result.includes('本轮相关记忆'));
  });

  it('memory appendix empty when store returns nothing', () => {
    assert.equal(pb.buildMemoryAppendix(makeCtx()), '');
  });

  it('memory appendix includes scratch entries from store', () => {
    const mem = [
      { id: 'm1', sessionId: 'sess-1', scope: 'scratch', key: 'plan', value: 'step 1', metadata: {}, updatedAt: '' },
    ];
    const pbMem = new PromptBuilder({ store: makeMockStore(mem), repoRoot: '/nonexistent-repo-root-xyz' });
    const result = pbMem.buildMemoryAppendix(makeCtx());
    assert.ok(result.includes('本轮相关记忆'));
    assert.ok(result.includes('plan: step 1'));
  });

  it('memory appendix includes long-term entries from store', () => {
    const mem = [
      { id: 'm2', sessionId: 'sess-1', scope: 'long', key: 'preference', value: 'dark mode', metadata: {}, updatedAt: '' },
    ];
    const pbMem = new PromptBuilder({ store: makeMockStore(mem), repoRoot: '/nonexistent-repo-root-xyz' });
    const result = pbMem.buildMemoryAppendix(makeCtx());
    assert.ok(result.includes('preference: dark mode'));
  });

  it('includes compressed summary when session has one', async () => {
    const ctx = makeCtx({ session: { summary: 'Previously discussed testing strategies.' } });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(result.includes('Compressed summary'));
    assert.ok(result.includes('testing strategies'));
  });

  it('omits summary block when session has no summary', async () => {
    const ctx = makeCtx({ session: { summary: '' } });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(!result.includes('Compressed summary'));
  });

  it('handles messages with tool_call parts', async () => {
    const msgs = [
      makeMessage('user', 'run tests'),
      makeMessage('assistant', '', {
        parts: [{ type: 'tool_call', toolCallId: 'tc1', name: 'bash', input: { cmd: 'npm test' } }],
      }),
    ];
    const result = await pb.buildDynamicContext(makeCtx(), msgs);
    assert.ok(typeof result === 'string');
    assert.ok(result.length > 0);
  });

  it('handles messages with tool_result parts', async () => {
    const msgs = [
      makeMessage('user', 'run tests'),
      makeMessage('tool', '', {
        parts: [{ type: 'tool_result', toolCallId: 'tc1', name: 'bash', content: 'ok', ok: true }],
      }),
    ];
    const result = await pb.buildDynamicContext(makeCtx(), msgs);
    assert.ok(typeof result === 'string');
  });

  it('uses the last user message for skill routing', async () => {
    const msgs = [
      makeMessage('user', 'hello'),
      makeMessage('assistant', 'hi'),
      makeMessage('user', 'planning a feature'),
    ];
    const result = await pb.buildDynamicContext(makeCtx(), msgs);
    // The routing should have been computed based on 'planning a feature'
    const routing = pb.getRouting('sess-1');
    assert.ok(routing !== undefined);
  });

  it('includes PTC variable-control rules for dynamic_workflow', async () => {
    const ctx = makeCtx({
      session: {
        mode: 'task',
        metadata: { taskRunMode: 'dynamic_workflow', orchestrationEngine: 'ptc' }
      }
    });
    const result = await pb.buildDynamicContext(ctx, []);
    assert.ok(result.includes('visibility'));
    assert.ok(result.includes('inherit_scratch'));
    assert.ok(result.includes('delete'));
    assert.ok(result.includes('__last_return'));
  });
});

// ── buildSystemPrompt ──

describe('PromptBuilder.buildSystemPrompt', () => {
  it('combines stable prefix and dynamic context with separator', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const ctx = makeCtx();
      const result = await pb.buildSystemPrompt(ctx, [makeMessage('user', 'hello')]);
      // Should contain the stable prefix content
      assert.ok(result.includes('TestBot'));
      assert.ok(result.includes('Repository root:'));
      // Should contain the dynamic context content
      assert.ok(result.includes('No bound task'));
      // Should have the --- separator between sections
      assert.ok(result.includes('---'));
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('stable prefix appears before dynamic context', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const ctx = makeCtx();
      const result = await pb.buildSystemPrompt(ctx, []);
      const prefixIdx = result.indexOf('TestBot');
      const dynamicIdx = result.indexOf('No bound task');
      assert.ok(prefixIdx < dynamicIdx, 'stable prefix should appear before dynamic context');
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('includes task info in combined prompt', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const ctx = makeCtx({
        task: {
          id: 'task-99',
          title: 'Deploy',
          status: 'pending',
          blockedBy: [],
          artifacts: [],
          metadata: {},
          createdAt: '',
          updatedAt: '',
        },
      });
      const result = await pb.buildSystemPrompt(ctx, []);
      assert.ok(result.includes('task-99'));
      assert.ok(result.includes('Deploy'));
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });
});

// ── lastCognitivePhaseBySession ──

describe('PromptBuilder.lastCognitivePhaseBySession', () => {
  it('cognitive phase info appears in dynamic context when set', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      pb.lastCognitivePhaseBySession.set('sess-1', { phase: 'implementing', confidence: 0.85 });
      const result = await pb.buildDynamicContext(makeCtx(), []);
      assert.ok(result.includes('implementing'));
      assert.ok(result.includes('85%'));
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('omits cognitive phase line when not set', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
      const result = await pb.buildDynamicContext(makeCtx(), []);
      assert.ok(!result.includes('Session phase:'));
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });
});

it('marks the generated phase at its own position even if a rule repeats its text [AC:responses-session-phase-cache#AC-2]', async () => {
  const pb = new PromptBuilder({ store: makeMockStore(), repoRoot: '/nonexistent-repo-root-xyz' });
  const phase = 'Session phase: debugging (69% confidence)';
  const ctx = makeCtx();
  ctx.agent = { ...ctx.agent, instructions: phase };
  pb.lastCognitivePhaseBySession.set(ctx.session.id, { phase: 'debugging', confidence: 0.69 });
  const first = await pb.buildSystemPromptParts(ctx, []);
  const cached = await pb.buildSystemPromptParts(ctx, []);
  assert.equal(first.sessionPhase?.text, phase);
  assert.equal(first.text.slice(first.sessionPhase.offset).startsWith('\n\n' + phase), true);
  assert.ok(first.sessionPhase.offset > first.text.indexOf(phase));
  assert.deepEqual(cached.sessionPhase, first.sessionPhase);
});

describe('PromptBuilder domain tool and skill isolation', () => {
  const SRE_READONLY_TOOLS = ['prom_query', 'loki_query', 'k8s_get', 'pagerduty_list'];

  function makeVariantStore(variant, extraControl = {}) {
    const kv = new Map(Object.entries({
      prompt_variant_settings: { variant, updatedAt: '2026-01-01T00:00:00.000Z' },
      ...extraControl,
    }));
    return {
      listSessionMemory() {
        return [];
      },
      getDaemonControl(key) {
        return kv.get(key);
      },
      setDaemonControl(key, value) {
        kv.set(key, value);
      },
    };
  }

  it('prunes unrelated sections for read-only domain tools, separates stablePrefixKey, preserves unrestricted sections, and isolates domain skills [AC:rsibench-domain-prompt-isolation#AC-3]', async () => {
    const saved = process.env.RAW_AGENT_AGENTS_SKILLS;
    process.env.RAW_AGENT_AGENTS_SKILLS = '0';
    try {
      const sreCtx = makeCtx({
        agent: {
          id: 'sre-oncall',
          name: 'SRE On-Call',
          role: 'read-only incident responder',
          instructions: 'Investigate alerts with read-only telemetry.',
          domainId: 'sre',
          allowedTools: SRE_READONLY_TOOLS,
        },
      });
      const unrestrictedCtx = makeCtx({
        agent: {
          id: 'sre-oncall',
          name: 'SRE On-Call',
          role: 'read-only incident responder',
          instructions: 'Investigate alerts with read-only telemetry.',
        },
      });

      for (const variant of ['anthropic5', 'legacy']) {
        const pb = new PromptBuilder({
          store: makeVariantStore(variant),
          repoRoot: '/nonexistent-repo-root-xyz',
        });

        assert.notEqual(
          pb.stablePrefixKey(sreCtx),
          pb.stablePrefixKey(unrestrictedCtx),
          `${variant}: restricted and unrestricted toolsets must not share stablePrefixKey`
        );

        // Same session id on the same PromptBuilder must not bleed cached prefix across visibility changes.
        const restrictedPrefix = pb.buildStablePrefix(sreCtx);
        const unrestrictedPrefix = pb.buildStablePrefix(unrestrictedCtx);

        assert.notEqual(restrictedPrefix, unrestrictedPrefix);
        assert.ok(!restrictedPrefix.includes('create_bot'), `${variant}: should prune create_bot`);
        assert.ok(!restrictedPrefix.includes('create_room'), `${variant}: should prune create_room`);
        assert.ok(!restrictedPrefix.includes('bot_room_post'), `${variant}: should prune bot_room_post`);
        assert.ok(!restrictedPrefix.includes('vision_analyze'), `${variant}: should prune vision_analyze`);
        assert.ok(!restrictedPrefix.includes('harness_write_spec'), `${variant}: should prune harness_write_spec`);
        assert.ok(!restrictedPrefix.includes('memory_set'), `${variant}: should prune memory guidance`);
        assert.ok(!restrictedPrefix.includes('\n\n\n'), `${variant}: pruning must not leave blank gaps`);
        assert.ok(restrictedPrefix.includes('load_skill(name)'), `${variant}: should keep core skills line`);

        assert.ok(unrestrictedPrefix.includes('create_bot'), `${variant}: unrestricted keeps create_bot`);
        assert.ok(unrestrictedPrefix.includes('vision_analyze'), `${variant}: unrestricted keeps vision_analyze`);
        assert.ok(unrestrictedPrefix.includes('harness_write_spec'), `${variant}: unrestricted keeps harness_write_spec`);
        assert.ok(unrestrictedPrefix.includes('memory_set'), `${variant}: unrestricted keeps memory guidance`);

        if (variant === 'anthropic5') {
          assert.ok(!restrictedPrefix.includes('<bots_and_rooms>'));
          assert.ok(!restrictedPrefix.includes('<vision>'));
          assert.ok(!restrictedPrefix.includes('<memory>'));
          assert.ok(restrictedPrefix.includes('<skills>') && restrictedPrefix.includes('</skills>'));
          assert.ok(unrestrictedPrefix.includes('<bots_and_rooms>'));
          assert.ok(unrestrictedPrefix.includes('<vision>'));
          assert.ok(unrestrictedPrefix.includes('<memory>'));
        }

        // visibleTools takes precedence over agent.allowedTools (and differentiates cache keys).
        const visionOnlyCtx = makeCtx({
          agent: sreCtx.agent,
          visibleTools: ['prom_query', 'vision_analyze'],
        });
        assert.notEqual(pb.stablePrefixKey(visionOnlyCtx), pb.stablePrefixKey(sreCtx));
        const visionOnlyPrefix = pb.buildStablePrefix(visionOnlyCtx);
        assert.ok(visionOnlyPrefix.includes('vision_analyze'));
        assert.ok(!visionOnlyPrefix.includes('create_bot'));
        assert.ok(!visionOnlyPrefix.includes('harness_write_spec'));
        assert.ok(!visionOnlyPrefix.includes('memory_set'));
      }

      // Domain-tagged skill isolation via defaultSkillCandidates({ domainId }).
      const domainSkills = [
        {
          id: 'oncall-triage',
          name: 'oncall-triage',
          domainId: 'sre',
          description: 'Triage production alerts with read-only telemetry.',
          triggerWords: ['triage', 'alert'],
          content: 'Inspect metrics before escalating.',
          source: 'agents',
        },
        {
          id: 'equity-triage',
          name: 'equity-triage',
          domainId: 'stock',
          description: 'Triage equity price alerts and earnings screeners.',
          triggerWords: ['triage', 'alert'],
          content: 'Inspect ticker fundamentals.',
          source: 'agents',
        },
      ];
      const pbSkills = new PromptBuilder({
        store: makeVariantStore('anthropic5', {
          skill_settings: {
            disclosureMode: 'shortlist',
            routingMode: 'lexical',
            topK: 5,
            strictLoad: false,
            fusion: false,
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        }),
        repoRoot: '/nonexistent-repo-root-xyz',
        extraSkills: domainSkills,
      });

      const query = [makeMessage('user', 'Please triage this urgent alert')];
      const srePrompt = await pbSkills.buildSystemPrompt(sreCtx, query);
      const sreRouting = pbSkills.getRouting(sreCtx.session.id);
      assert.ok(sreRouting.shortlistNames.includes('oncall-triage'), 'sre agent should route sre domain skill');
      assert.ok(!sreRouting.shortlistNames.includes('equity-triage'), 'sre agent must not route stock domain skill');
      assert.ok(srePrompt.includes('oncall-triage'));
      assert.ok(!srePrompt.includes('equity-triage'));
      assert.ok(!srePrompt.includes('create_bot'));
      assert.ok(!srePrompt.includes('vision_analyze'));
      assert.ok(!srePrompt.includes('harness_write_spec'));

      const generalPrompt = await pbSkills.buildSystemPrompt(unrestrictedCtx, query);
      const generalRouting = pbSkills.getRouting(unrestrictedCtx.session.id);
      assert.ok(!generalRouting.shortlistNames.includes('oncall-triage'), 'non-domain agent should not get sre domain skill by default');
      assert.ok(!generalRouting.shortlistNames.includes('equity-triage'), 'non-domain agent should not get stock domain skill by default');
      assert.ok(generalPrompt.includes('create_bot'));
      assert.ok(generalPrompt.includes('vision_analyze'));
      assert.ok(generalPrompt.includes('harness_write_spec'));
    } finally {
      if (saved === undefined) delete process.env.RAW_AGENT_AGENTS_SKILLS;
      else process.env.RAW_AGENT_AGENTS_SKILLS = saved;
    }
  });

  it('both prompt variants avoid redundant post-write lookup when write tool returns explicit receipt and bump STABLE_SYSTEM_VERSION [AC:prompt-write-receipt-no-redundant-lookup#AC-1] [AC:prompt-write-receipt-no-redundant-lookup#AC-2]', async () => {
    const { STABLE_SYSTEM_VERSION } = await import('../dist/model/prompt-builder.js');
    assert.equal(STABLE_SYSTEM_VERSION, 'v21');
    for (const variant of ['anthropic5', 'legacy']) {
      const pb = new PromptBuilder({
        store: makeVariantStore(variant),
        repoRoot: '/nonexistent-repo-root-xyz',
      });
      const prefix = pb.buildStablePrefix(makeCtx());
      assert.equal(prefix.includes('verify the saved artifact before ending'), false, `${variant} should drop blanket verify-before-ending wording`);
      assert.match(prefix, /explicit success receipt/i, `${variant} should exempt explicit write-tool receipts from redundant lookup`);
      assert.match(prefix, /do not call a read-only lookup/i, `${variant} should tell model not to run redundant read-only lookup`);
      assert.match(prefix, /finding input or announcing the next action is not task completion/i, `${variant} should preserve anti-premature-completion rule`);
      assert.match(prefix, /file, code, or external state change/i, `${variant} should preserve final check for file/code/external state changes`);
    }
  });
});
