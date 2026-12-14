import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import {
  computeMemoryTier,
  formatMemoryRef,
  renderCompactDashboard
} from '../dist/memory/memory-dashboard.js';
import { recallProgressive, recallProgressiveAsync } from '../dist/memory/memory-recall.js';
import { isMemoryContextAppendixText } from '../dist/memory/memory-gate.js';
import { writeMemorySettings } from '../dist/memory/memory-settings.js';
import {
  compileContextPack,
  compileTurnAppendix,
  compileTurnAppendixAsync,
  previewContextPackAsync,
  STRICT_MEMORY_STEERING_NUDGE
} from '../dist/session/context-compiler.js';
import { PromptBuilder, STABLE_SYSTEM_VERSION } from '../dist/model/prompt-builder.js';
import { writePromptVariantSettings } from '../dist/model/prompt-variant-settings.js';
import type { AgentMemory } from '../dist/memory/types.js';
import type { AgentMemoryStore } from '../dist/memory/store.js';

const NOW_MS = Date.parse('2026-12-14T12:00:00.000Z');
const RECENT_ISO = '2026-12-10T12:00:00.000Z';
const STALE_ISO = '2026-10-01T12:00:00.000Z';

function makeMemory(overrides: Partial<AgentMemory> = {}): AgentMemory {
  return {
    id: overrides.id ?? 'mem-1',
    scope: overrides.scope ?? 'user.memory',
    namespace: overrides.namespace ?? 'semantic',
    key: overrides.key ?? 'fact:default',
    value: overrides.value ?? 'Default durable note',
    importance: overrides.importance ?? 0.5,
    confidence: overrides.confidence ?? 'medium',
    accessCount: overrides.accessCount ?? 0,
    createdAt: overrides.createdAt ?? RECENT_ISO,
    updatedAt: overrides.updatedAt ?? RECENT_ISO,
    ...overrides
  };
}

function openFixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-dashboard-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({
    title: 'dashboard-session',
    agentId: 'general',
    mode: 'chat',
    metadata: { userId: 'u-dash', tenantId: 't-dash' }
  });
  return { dir, store, session, am: store.agentMemory() };
}

test('computeMemoryTier promotes core rules and demotes refuted or stale low-access entries [AC:memory-components-upgrade#AC-4]', () => {
  assert.equal(computeMemoryTier(makeMemory({ tier: 'core', importance: 0.4 }), NOW_MS), 'core');
  assert.equal(computeMemoryTier(makeMemory({ confidence: 'high', importance: 0.4 }), NOW_MS), 'core');
  assert.equal(
    computeMemoryTier(makeMemory({ verificationState: 'verified', importance: 0.65 }), NOW_MS),
    'core'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ verificationState: 'verified', importance: 0.64 }), NOW_MS),
    'index'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ accessCount: 3, importance: 0.6 }), NOW_MS),
    'core'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ accessCount: 2, importance: 0.6 }), NOW_MS),
    'index'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ key: 'preference:reply_style', importance: 0.75 }), NOW_MS),
    'core'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ namespace: 'identity', key: 'user_name', importance: 0.8 }), NOW_MS),
    'core'
  );
  assert.equal(
    computeMemoryTier(makeMemory({ key: 'preference:reply_style', importance: 0.74 }), NOW_MS),
    'index'
  );

  // Refuted ALWAYS demotes to archive, even when previously high confidence / core / heavily accessed.
  assert.equal(
    computeMemoryTier(
      makeMemory({
        verificationState: 'refuted',
        tier: 'core',
        confidence: 'high',
        importance: 0.99,
        accessCount: 15
      }),
      NOW_MS
    ),
    'archive'
  );

  // Explicit archive stays archive.
  assert.equal(computeMemoryTier(makeMemory({ tier: 'archive', importance: 0.9 }), NOW_MS), 'archive');

  // Stale (>30 days), zero access, low importance (<0.55) -> archive.
  assert.equal(
    computeMemoryTier(
      makeMemory({ accessCount: 0, importance: 0.54, updatedAt: STALE_ISO, createdAt: STALE_ISO }),
      NOW_MS
    ),
    'archive'
  );
  // Boundary checks: importance >= 0.55, accessed >= 1, or recent -> index.
  assert.equal(
    computeMemoryTier(
      makeMemory({ accessCount: 0, importance: 0.55, updatedAt: STALE_ISO, createdAt: STALE_ISO }),
      NOW_MS
    ),
    'index'
  );
  assert.equal(
    computeMemoryTier(
      makeMemory({ accessCount: 1, importance: 0.3, updatedAt: STALE_ISO, createdAt: STALE_ISO }),
      NOW_MS
    ),
    'index'
  );
  assert.equal(
    computeMemoryTier(
      makeMemory({ accessCount: 0, importance: 0.3, updatedAt: RECENT_ISO, createdAt: RECENT_ISO }),
      NOW_MS
    ),
    'index'
  );
});

test('renderCompactDashboard tags verified rules, emits memory refs, excludes refuted rows, and respects line/char budgets [AC:memory-components-upgrade#AC-4]', () => {
  const empty = renderCompactDashboard({
    promotedCore: [],
    indexEntries: [],
    workingConclusions: []
  });
  assert.deepEqual(empty, { core: '', working: '', workingFile: '' });

  const verifiedRule = makeMemory({
    id: 'rule-1',
    key: 'rule:deploy',
    value: 'Always run smoke tests before promoting production canary',
    verificationState: 'verified',
    importance: 0.9
  });
  const refutedRule = makeMemory({
    id: 'rule-bad',
    key: 'rule:legacy',
    value: 'DO_NOT_INJECT_REFUTED_RULE',
    verificationState: 'refuted',
    confidence: 'high',
    importance: 0.95
  });
  const conclusion = makeMemory({
    id: 'goal-1',
    scope: 'session.long',
    key: 'goal:ship',
    value: 'Finish dashboard compiler and verify acceptance gates',
    importance: 0.85
  });
  const indexedUser = makeMemory({
    id: 'id/with space',
    scope: 'user.memory',
    key: 'topic:k8s',
    value: 'Cluster staging namespace uses pod disruption budgets',
    importance: 0.5
  });
  const indexedScratch = makeMemory({
    id: 'scratch-1',
    scope: 'session.scratch',
    key: 'scratch:benchmark',
    value: 'Baseline latency is 42ms p95',
    importance: 0.45
  });

  const dashboard = renderCompactDashboard({
    userProfile: '## 用户画像\n\n- 称呼：Alice',
    promotedCore: [verifiedRule, refutedRule],
    workingConclusions: [conclusion, refutedRule],
    indexEntries: [indexedUser, indexedScratch, refutedRule],
    wikiIndex: '# Memory Wiki Index\n- [[deploy-playbook]] — Deploy Playbook: Canary rollback checklist'
  });

  assert.match(dashboard.core, /\[verified\] Always run smoke tests/);
  assert.doesNotMatch(dashboard.core, /DO_NOT_INJECT_REFUTED_RULE/);
  assert.match(dashboard.working, /goal:ship: Finish dashboard compiler/);
  assert.ok(
    dashboard.working.includes(`- [ref: ${formatMemoryRef(indexedUser)}] topic:k8s —`),
    'user memory index pointer must include URL-encoded memory:user:<id> ref'
  );
  assert.ok(
    dashboard.working.includes('- [ref: memory:user:id%2Fwith%20space]'),
    'special chars in id must be URI-encoded for memory_read'
  );
  assert.ok(
    dashboard.working.includes('- [ref: memory:scratch:scratch-1] scratch:benchmark —'),
    'session scratch index pointer must use memory:scratch:<id>'
  );
  assert.doesNotMatch(dashboard.working, /DO_NOT_INJECT_REFUTED_RULE/);
  assert.match(dashboard.workingFile, /\[\[deploy-playbook\]\]/);
  assert.match(dashboard.workingFile, /memory_read/);

  // Strict maxLines and maxChars budget enforcement under heavy load
  const manyCore = Array.from({ length: 40 }, (_, i) =>
    makeMemory({
      id: `core-${i}`,
      key: `rule:${i}`,
      value: `Verified rule #${i}: keep deployment manifests deterministic and audited across environments`,
      verificationState: 'verified',
      importance: 0.9
    })
  );
  const manyIndex = Array.from({ length: 40 }, (_, i) =>
    makeMemory({
      id: `idx-${i}`,
      key: `note:${i}`,
      value: `On-demand detail #${i}: supplemental operational notes for subsystem ${i}`,
      importance: 0.5
    })
  );
  const manyConclusions = Array.from({ length: 15 }, (_, i) =>
    makeMemory({
      id: `conc-${i}`,
      scope: 'session.long',
      key: `goal:${i}`,
      value: `Active workstream goal #${i} tracking verification milestone`,
      importance: 0.8
    })
  );
  const bigWiki = Array.from(
    { length: 40 },
    (_, i) => `- [[topic-${i}]] — Topic ${i}: Detailed summary line for wiki topic ${i}`
  ).join('\n');

  const maxLines = 22;
  const maxChars = 900;
  const profile = '## 用户画像\n- 称呼：Alice';
  const bounded = renderCompactDashboard({
    userProfile: profile,
    promotedCore: manyCore,
    indexEntries: manyIndex,
    workingConclusions: manyConclusions,
    wikiIndex: bigWiki,
    maxLines,
    maxChars
  });
  const combined = [profile, bounded.core, bounded.working, bounded.workingFile].filter(Boolean).join('\n\n');
  assert.ok(combined.length <= maxChars, `combined chars ${combined.length} exceeded maxChars ${maxChars}`);
  assert.ok(
    combined.split('\n').length <= maxLines,
    `combined lines ${combined.split('\n').length} exceeded maxLines ${maxLines}`
  );
  assert.ok(bounded.core.length > 0 && bounded.working.length > 0 && bounded.workingFile.length > 0);
});

test('compilerMode index builds compact dashboard without verbose journal dumps, while full mode preserves classic four-slot output [AC:memory-components-upgrade#AC-4]', async (t) => {
  const { dir, store, session, am } = openFixture(t);
  am.upsertUserProfile({
    userId: 'u-dash',
    displayName: 'Lin',
    facts: ['Maintains core memory subsystem'],
    preferences: ['Prefer concise technical answers']
  });

  // High-confidence promoted core rule
  am.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'preference:style',
    value: 'Always cite exact file paths in reviews',
    userId: 'u-dash',
    tenantId: 't-dash',
    importance: 0.85,
    confidence: 'high'
  });

  // Frequently accessed rule (accessCount >= 3 & importance >= 0.6 -> promoted to core)
  const frequent = am.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:release_window',
    value: 'Release freeze starts Friday 18:00 UTC',
    userId: 'u-dash',
    tenantId: 't-dash',
    importance: 0.65,
    confidence: 'medium'
  });
  am.touchById(frequent.id);
  am.touchById(frequent.id);
  am.touchById(frequent.id);

  // Regular medium-tier memory -> Compact Memory Index pointer
  const mediumRow = am.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:ci_runner',
    value: 'CI runners use Node 22 with strip-types enabled',
    userId: 'u-dash',
    tenantId: 't-dash',
    importance: 0.5,
    confidence: 'medium'
  });

  // Stale low-access memory (> 30 days, accessCount === 0, importance < 0.55) -> archive
  const staleRow = am.set({
    scope: 'user.memory',
    namespace: 'semantic',
    key: 'fact:old_draft',
    value: 'STALE_ARCHIVED_DETAIL_SHOULD_DEMOTE',
    userId: 'u-dash',
    tenantId: 't-dash',
    importance: 0.35,
    confidence: 'low'
  });
  store.db
    .prepare('UPDATE agent_memory SET updated_at = ?, created_at = ?, access_count = 0 WHERE id = ?')
    .run(STALE_ISO, STALE_ISO, staleRow.id);

  // Active working goal conclusion
  am.set({
    scope: 'session.long',
    namespace: 'default',
    sessionId: session.id,
    key: 'goal:upgrade',
    value: 'Roll out compact dashboard mode safely',
    importance: 0.85,
    confidence: 'medium'
  });

  // Verbose 2,400-char working log on disk matching query token "release"
  const logDir = join(dir, 'working-logs', session.id);
  mkdirSync(logDir, { recursive: true });
  const verboseLogLines = Array.from(
    { length: 24 },
    (_, i) => `VERBOSE_JOURNAL_DUMP_${i}: release troubleshooting raw transcript noise ${'x'.repeat(80)}`
  ).join('\n');
  writeFileSync(join(logDir, 'working-memory.md'), `${verboseLogLines}\n`);

  // 1) Compact index mode
  writeMemorySettings(store, { compilerMode: 'index', steeringMode: 'auto', embeddingRecallMode: 'off' });
  const wikiIndex = '# Memory Wiki Index\n- [[release-ops]] — Release Ops: Friday freeze and canary checks';
  const indexAppendix = compileTurnAppendix({ store, session, query: 'release', stateDir: dir, wikiIndex });
  const indexAppendixAsync = await compileTurnAppendixAsync({ store, session, query: 'release', stateDir: dir, wikiIndex });
  const indexPack = await previewContextPackAsync({ store, session, query: 'release', stateDir: dir, wikiIndex });

  assert.equal(indexAppendixAsync, indexAppendix);
  assert.ok(indexAppendix.includes('Lin'), 'userProfile must remain in top layer');
  assert.ok(indexAppendix.includes('Always cite exact file paths in reviews'), 'high-confidence rule promoted to core');
  assert.ok(indexAppendix.includes('Release freeze starts Friday 18:00 UTC'), 'high-access rule promoted to core');
  assert.ok(indexAppendix.includes('goal:upgrade: Roll out compact dashboard mode safely'), 'active goal in working');
  assert.ok(
    indexAppendix.includes(`[ref: memory:user:${encodeURIComponent(mediumRow.id)}] fact:ci_runner`),
    'on-demand memory must appear as 1-line ref pointer'
  );
  assert.ok(!indexAppendix.includes('STALE_ARCHIVED_DETAIL_SHOULD_DEMOTE'), 'stale low-access entry must be demoted');
  assert.ok(!indexAppendix.includes('VERBOSE_JOURNAL_DUMP_0'), 'verbose working log dump must be excluded in index mode');
  assert.ok(indexAppendix.includes('[[release-ops]]'), 'compact wikiIndex must populate workingFile');
  assert.ok(indexPack.combinedChars <= 3400, `index pack should remain compact, got ${indexPack.combinedChars}`);

  // Index mode without wikiIndex still emits brief pointer rather than dumping verbose log lines
  const indexNoWiki = compileTurnAppendix({ store, session, query: 'release', stateDir: dir });
  assert.ok(!indexNoWiki.includes('VERBOSE_JOURNAL_DUMP_0'));
  assert.match(indexNoWiki, /history_search/);

  // 2) Switch back to classic full mode -> preserves original four-slot behavior
  writeMemorySettings(store, { compilerMode: 'full', steeringMode: 'auto', embeddingRecallMode: 'off' });
  const fullAppendix = compileTurnAppendix({ store, session, query: 'release', stateDir: dir });
  const fullAppendixAsync = await compileTurnAppendixAsync({ store, session, query: 'release', stateDir: dir });
  assert.equal(fullAppendixAsync, fullAppendix);
  assert.ok(fullAppendix.includes('## 用户个人背景（来自历史会话记忆）'), 'full mode keeps classic core section');
  assert.ok(fullAppendix.includes('## 相关工作记忆'), 'full mode keeps classic working section');
  assert.ok(fullAppendix.includes('## Agent 日文件记忆'), 'full mode keeps classic workingFile section');
  assert.ok(fullAppendix.includes('VERBOSE_JOURNAL_DUMP_0'), 'full mode keeps classic working log grep');
  assert.ok(!fullAppendix.includes('Compact Memory Index'), 'full mode must not render index dashboard');
});

test('recallProgressive never injects refuted memories into core in either full or index mode [AC:memory-components-upgrade#AC-4]', async () => {
  const rows: AgentMemory[] = [
    makeMemory({
      id: 'verified-1',
      namespace: 'semantic',
      key: 'fact:valid',
      value: 'Verified production rule: use parameterized SQL queries',
      verificationState: 'verified',
      importance: 0.85,
      userId: 'u1'
    }),
    makeMemory({
      id: 'refuted-1',
      namespace: 'semantic',
      key: 'fact:wrong',
      value: 'REFUTED_CLAIM_NEVER_INJECT',
      verificationState: 'refuted',
      confidence: 'high',
      importance: 0.99,
      accessCount: 10,
      userId: 'u1'
    })
  ];
  const mockStore = {
    getUserProfile: () => null,
    search: (filter: { scope?: string }) => (filter.scope === 'user.memory' ? rows : []),
    listSuppressions: () => []
  } as unknown as AgentMemoryStore;

  const fullResult = recallProgressive({ store: mockStore, query: 'SQL', userId: 'u1', compilerMode: 'full' });
  assert.ok(fullResult.core.includes('use parameterized SQL queries'));
  assert.ok(!fullResult.core.includes('REFUTED_CLAIM_NEVER_INJECT'));
  assert.ok(!fullResult.working.includes('REFUTED_CLAIM_NEVER_INJECT'));

  const indexResult = await recallProgressiveAsync({
    store: mockStore,
    query: 'SQL',
    userId: 'u1',
    compilerMode: 'index'
  });
  assert.ok(indexResult.core.includes('[verified] Verified production rule: use parameterized SQL queries'));
  assert.ok(!indexResult.core.includes('REFUTED_CLAIM_NEVER_INJECT'));
  assert.ok(!indexResult.working.includes('REFUTED_CLAIM_NEVER_INJECT'));

  const pack = compileContextPack(indexResult, 'SQL');
  assert.ok(!pack.combined.includes('REFUTED_CLAIM_NEVER_INJECT'));
});

test('steeringMode strict appends explicit check-memory nudge while light and auto stay uncluttered [AC:memory-components-upgrade#AC-5]', async (t) => {
  const { store, session, am } = openFixture(t);

  // Even when no memories exist yet, strict mode injects the check-memory nudge with valid appendix prefix.
  writeMemorySettings(store, { steeringMode: 'strict', compilerEnabled: true, embeddingRecallMode: 'off' });
  const emptyStrictSync = compileTurnAppendix({ store, session, query: 'what did we decide?' });
  const emptyStrictAsync = await compileTurnAppendixAsync({ store, session, query: 'what did we decide?' });
  assert.equal(emptyStrictAsync, emptyStrictSync);
  assert.ok(isMemoryContextAppendixText(emptyStrictSync), 'standalone strict nudge must keep appendix prefix');
  assert.ok(emptyStrictSync.includes(STRICT_MEMORY_STEERING_NUDGE));
  assert.match(emptyStrictSync, /memory_search/);
  assert.match(emptyStrictSync, /history_search/);

  // Auto and light stay empty when no memories exist.
  writeMemorySettings(store, { steeringMode: 'auto', compilerEnabled: true, embeddingRecallMode: 'off' });
  assert.equal(compileTurnAppendix({ store, session, query: 'what did we decide?' }), '');
  writeMemorySettings(store, { steeringMode: 'light', compilerEnabled: true, embeddingRecallMode: 'off' });
  assert.equal(compileTurnAppendix({ store, session, query: 'what did we decide?' }), '');

  // With stored memory, strict appends nudge while light/auto keep prompt uncluttered.
  am.set({
    scope: 'session.long',
    namespace: 'default',
    sessionId: session.id,
    key: 'decision:db',
    value: 'Use WAL mode for local SQLite storage',
    importance: 0.8
  });

  writeMemorySettings(store, { steeringMode: 'strict', compilerEnabled: true, embeddingRecallMode: 'off' });
  const withMemStrict = await compileTurnAppendixAsync({ store, session, query: 'SQLite' });
  assert.ok(withMemStrict.includes('Use WAL mode for local SQLite storage'));
  assert.ok(withMemStrict.includes(STRICT_MEMORY_STEERING_NUDGE));

  for (const mode of ['auto', 'light'] as const) {
    writeMemorySettings(store, { steeringMode: mode, compilerEnabled: true, embeddingRecallMode: 'off' });
    const appendix = await compileTurnAppendixAsync({ store, session, query: 'SQLite' });
    assert.ok(appendix.includes('Use WAL mode for local SQLite storage'));
    assert.ok(!appendix.includes(STRICT_MEMORY_STEERING_NUDGE), `${mode} mode must not append strict nudge`);
  }

  // Compiler disabled suppresses even strict nudge.
  writeMemorySettings(store, { steeringMode: 'strict', compilerEnabled: false, embeddingRecallMode: 'off' });
  assert.equal(await compileTurnAppendixAsync({ store, session, query: 'SQLite' }), '');
});

test('prompt-builder includes upgraded memory guidance in both variants and bumps STABLE_SYSTEM_VERSION [AC:memory-components-upgrade#AC-5]', () => {
  assert.equal(STABLE_SYSTEM_VERSION, 'v20');

  const makeStore = (variant: 'anthropic5' | 'legacy') => {
    const kv = new Map<string, unknown>();
    const store = {
      listSessionMemory: () => [],
      getDaemonControl: (k: string) => kv.get(k),
      setDaemonControl: (k: string, v: unknown) => kv.set(k, v)
    };
    writePromptVariantSettings(store, { variant });
    return store;
  };

  const ctx = {
    agent: {
      id: 'general',
      name: 'General',
      role: 'assistant',
      instructions: 'Help the user.',
      capabilities: []
    },
    session: {
      id: 'sess-prompt',
      mode: 'chat' as const,
      todo: [],
      summary: ''
    },
    repoRoot: '/repo'
  };

  for (const variant of ['anthropic5', 'legacy'] as const) {
    const pb = new PromptBuilder({ store: makeStore(variant) as never, repoRoot: '/repo' });
    const stable = pb.buildStablePrefix(ctx as never);

    assert.match(stable, /verified rules with evidence/i);
    assert.match(stable, /known traps/i);
    assert.match(stable, /memory_search\/memory_read/);
    assert.match(stable, /history_search\/history_read/);
    assert.match(stable, /memory_set\/memory_get\/memory_delete/);
    assert.match(stable, /handoff_state/);
    assert.doesNotMatch(stable, /only record failures/i);
    if (variant === 'anthropic5') {
      assert.ok(stable.includes('<memory>') && stable.includes('</memory>'));
    }
  }
});
