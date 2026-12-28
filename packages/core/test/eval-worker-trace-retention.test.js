import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectSessionTraceSummary,
  computePromptSectionHashes,
  sumWireTokens,
} from '../../../scripts/agent-eval/quality-worker.mjs';
import {
  interpretBaselineFloor,
  interpretSessionBaseline,
  usableBaseline,
} from '../../../scripts/agent-eval/baseline-floor.mjs';
import { sanitizeScriptEnv } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HEX12_RE = /^[0-9a-f]{12}$/;
const LIVE_MODEL = {
  provider: 'openai-compatible',
  name: 'offline',
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKeyEnv: 'EVAL_TEST_API_KEY',
};

function sse(...events) {
  return events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('');
}

function readPersistedDaemonControl(stateDir, key) {
  const db = new DatabaseSync(join(stateDir, 'runtime.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value_json FROM daemon_control WHERE key = ?').get(key);
    return row ? JSON.parse(row.value_json) : undefined;
  } finally {
    db.close();
  }
}

function buildLiveFetchPreload(streamReply, nonStreamReplies) {
  return `const streamReply = ${JSON.stringify(streamReply)};
const nonStreamReplies = ${JSON.stringify(nonStreamReplies)};
let auxIndex = 0;
globalThis.fetch = async (_url, options) => {
  const parsed = JSON.parse(String(options.body));
  const isStream = Boolean(parsed.stream);
  const reply = isStream ? streamReply : (nonStreamReplies[auxIndex++] ?? nonStreamReplies.at(-1));
  return new Response(reply.body, {
    status: reply.status,
    headers: { 'content-type': isStream ? 'text/event-stream' : 'application/json' },
  });
};`;
}

function buildBotExposureObserverPreload(recordPath) {
  const storageHref = pathToFileURL(join(ROOT, 'packages/core/dist/storage.js')).href;
  return `import { writeFileSync as recordWrite } from 'node:fs';
const { SqliteStateStore } = await import(${JSON.stringify(storageHref)});
const recorded = { duringRun: null, writes: [] };
const origSet = SqliteStateStore.prototype.setDaemonControl;
SqliteStateStore.prototype.setDaemonControl = function (key, value) {
  if (key === 'tool_exposure_settings') recorded.writes.push(value);
  return origSet.call(this, key, value);
};
const origRunHuman = core.RawAgentRuntime.prototype.runHumanSession;
core.RawAgentRuntime.prototype.runHumanSession = async function (id, ...rest) {
  recorded.duringRun = this.store.getDaemonControl('tool_exposure_settings');
  recordWrite(${JSON.stringify(recordPath)}, JSON.stringify(recorded));
  return origRunHuman.call(this, id, ...rest);
};`;
}

function runQualityWorker(t, options = {}) {
  const dir = createTempDir(t, 'eval-trace-retention-');
  const workspace = join(dir, 'ws');
  const outDir = join(dir, 'out');
  mkdirSync(workspace);
  mkdirSync(outDir);

  const inputPath = join(dir, 'input.json');
  const outputPath = join(outDir, 'out.json');
  const payload = {
    task: options.task,
    variant: { repoRoot: ROOT, ...(options.variant ?? {}) },
    model: options.model ?? {},
    limits: {
      maxModelCalls: 6,
      maxInputChars: 250000,
      timeoutMs: 20000,
      maxOutputTokens: 128,
      ...(options.limits ?? {}),
    },
    workspace,
    simulation: options.simulation ?? true,
    trial: options.trial ?? 0,
  };
  writeFileSync(inputPath, JSON.stringify(payload));

  const args = [];
  if (options.preloadSource) {
    const preloadPath = join(dir, 'preload.mjs');
    const coreHref = pathToFileURL(join(ROOT, 'packages/core/dist/exports/public.js')).href;
    writeFileSync(preloadPath, `const core = await import(${JSON.stringify(coreHref)});\n${options.preloadSource}\n`);
    args.push('--import', pathToFileURL(preloadPath).href);
  }
  args.push(join(ROOT, 'scripts/agent-eval/quality-worker.mjs'), inputPath, outputPath);

  const run = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: {
      ...sanitizeScriptEnv({
        ...process.env,
        RAW_AGENT_AGENTS_SKILLS: '0',
        RAW_AGENT_E2E_ISOLATE: '1',
        RAW_AGENT_SELF_HEAL_AUTO_START: '0',
        RAW_AGENT_MODEL_PROVIDER: 'heuristic',
        RAW_AGENT_MODEL_MAX_RETRIES: '0',
      }),
      EVAL_TEST_API_KEY: 'offline-test-key',
    },
    encoding: 'utf8',
    timeout: 45_000,
  });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  return {
    dir,
    workspace,
    stateDir: join(workspace, 'state'),
    outDir,
    worker: JSON.parse(readFileSync(outputPath, 'utf8')),
  };
}

function makeBotTask(id) {
  return {
    id,
    category: 'execution',
    bot: true,
    turns: ['Say DONE'],
    expected: { exact: 'DONE' },
    script: [{ text: 'DONE' }],
  };
}

function makeSimpleLiveTask(id) {
  return {
    id,
    category: 'execution',
    turns: ['Say DONE'],
    expected: { exact: 'DONE' },
  };
}

function makeBaselineReport(cases, extra = {}) {
  return {
    evaluationKind: 'live',
    verdict: 'baseline_samples',
    invalid: [],
    cases,
    ...extra,
  };
}

function makeCaseRow(caseId, pass, extra = {}) {
  return { caseId, trial: 0, pass, failures: [], ...extra };
}

function assertAllHex12(sectionHashes) {
  const entries = Object.entries(sectionHashes);
  assert.ok(entries.length > 0, 'expected at least one section hash');
  for (const [key, value] of entries) {
    assert.match(value, HEX12_RE, `section ${key} must be a 12-char hex sha256 prefix`);
  }
}

function assertNoPromotionEligible(result) {
  assert.equal(Object.hasOwn(result, 'promotionEligible'), false);
}

// ---------------------------------------------------------------------------
// AC-1: Bot tool_exposure_settings preservation & non-bot wire token retention
// ---------------------------------------------------------------------------

test('quality-worker preserves explicit tool_exposure_settings on bot trials [AC:rsibench-eval-trace-retention#AC-1]', { timeout: 60_000 }, (t) => {
  const recordDir = createTempDir(t, 'eval-exposure-explicit-');
  const recordPath = join(recordDir, 'observed.json');
  const explicitSetting = { mode: 'progressive', pinnedGroups: { core: true } };

  const { stateDir, worker } = runQualityWorker(t, {
    task: makeBotTask('bot-exposure-explicit'),
    variant: { daemonControl: { tool_exposure_settings: explicitSetting } },
    preloadSource: buildBotExposureObserverPreload(recordPath),
  });

  assert.equal(worker.error, undefined);
  assert.deepEqual(worker.savedSettings.tool_exposure_settings, explicitSetting);

  const observed = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.deepEqual(observed.duringRun, explicitSetting);
  assert.deepEqual(observed.writes, [explicitSetting]);
  assert.deepEqual(readPersistedDaemonControl(stateDir, 'tool_exposure_settings'), explicitSetting);
});

test('quality-worker applies default full tool_exposure_settings on bot trials when omitted [AC:rsibench-eval-trace-retention#AC-1]', { timeout: 60_000 }, (t) => {
  const recordDir = createTempDir(t, 'eval-exposure-default-');
  const recordPath = join(recordDir, 'observed.json');
  const defaultSetting = { mode: 'full', pinnedGroups: {} };

  const { stateDir, worker } = runQualityWorker(t, {
    task: makeBotTask('bot-exposure-default'),
    preloadSource: buildBotExposureObserverPreload(recordPath),
  });

  assert.equal(worker.error, undefined);
  const observed = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.deepEqual(observed.duringRun, defaultSetting);
  assert.deepEqual(observed.writes, [defaultSetting]);
  assert.deepEqual(readPersistedDaemonControl(stateDir, 'tool_exposure_settings'), defaultSetting);
});

test('non-bot live trial retains exact wire tokens after completeText and summarizeMessages [AC:rsibench-eval-trace-retention#AC-1]', { timeout: 60_000 }, (t) => {
  const streamReply = {
    status: 200,
    body: sse(
      { choices: [{ delta: { content: 'DONE' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } },
      '[DONE]',
    ),
  };
  const summaryReply = {
    status: 200,
    body: JSON.stringify({
      choices: [{ message: { content: 'Compacted summary text.' } }],
      usage: { prompt_tokens: 80, completion_tokens: 25 },
    }),
  };
  const judgeReply = {
    status: 200,
    body: JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ met: true, reason: 'answer matches DONE' }) } }],
      usage: { prompt_tokens: 45, completion_tokens: 15 },
    }),
  };

  const preloadSource = `${buildLiveFetchPreload(streamReply, [summaryReply, judgeReply])}
const generalAgent = core.builtinAgents.find((a) => a.id === 'general');
const origRunSession = core.RawAgentRuntime.prototype.runSession;
core.RawAgentRuntime.prototype.runSession = async function (id, ...rest) {
  this.mergeSessionMetadata(id, { goalCondition: 'The answer is DONE' });
  await this.modelAdapter.summarizeMessages({
    agent: generalAgent,
    messages: this.getSessionMessages(id),
    reason: 'eval-token-accounting',
  });
  return origRunSession.call(this, id, ...rest);
};`;

  const { worker } = runQualityWorker(t, {
    task: makeSimpleLiveTask('non-bot-live-complete-and-summarize'),
    simulation: false,
    model: LIVE_MODEL,
    preloadSource,
  });

  assert.equal(worker.error, undefined);
  assert.equal(worker.status, 'idle');
  assert.equal(worker.output, 'DONE');
  assert.ok(worker.auxiliaryRequests.length >= 1);
  assert.equal(worker.tokens, 120 + 30 + 80 + 25 + 45 + 15);
});

test('non-bot live trial retains exact wire tokens after compactCanonicalSession [AC:rsibench-eval-trace-retention#AC-1]', { timeout: 60_000 }, (t) => {
  const recordDir = createTempDir(t, 'eval-compact-record-');
  const compactRecordPath = join(recordDir, 'compact.json');
  const streamReply = {
    status: 200,
    body: sse(
      { choices: [{ delta: { content: 'DONE' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 140, completion_tokens: 20 } },
      '[DONE]',
    ),
  };
  const compactReply = {
    status: 200,
    body: JSON.stringify({
      choices: [{ message: { content: 'Compacted earlier diagnostic checks.' } }],
      usage: { prompt_tokens: 90, completion_tokens: 35 },
    }),
  };

  const preloadSource = `import { writeFileSync as recordWrite } from 'node:fs';
${buildLiveFetchPreload(streamReply, [compactReply])}
const origRunSession = core.RawAgentRuntime.prototype.runSession;
core.RawAgentRuntime.prototype.runSession = async function (id, ...rest) {
  for (let n = 0; n < 14; n += 1) {
    this.store.appendMessage(id, n % 2 ? 'assistant' : 'user', [{ type: 'text', text: 'Archived diagnostic line ' + n }]);
  }
  const compact = await this.compactCanonicalSession(id);
  recordWrite(${JSON.stringify(compactRecordPath)}, JSON.stringify({ replaced: Boolean(compact.replaced) }));
  return origRunSession.call(this, id, ...rest);
};`;

  const { worker } = runQualityWorker(t, {
    task: makeSimpleLiveTask('non-bot-live-compact-canonical'),
    simulation: false,
    model: LIVE_MODEL,
    preloadSource,
  });

  assert.equal(worker.error, undefined);
  assert.equal(worker.status, 'idle');
  assert.equal(worker.output, 'DONE');
  assert.deepEqual(JSON.parse(readFileSync(compactRecordPath, 'utf8')), { replaced: true });
  assert.equal(worker.tokens, 140 + 20 + 90 + 35);
});

test('sumWireTokens returns exact total for complete wire usage and null when empty or incomplete [AC:rsibench-eval-trace-retention#AC-1]', () => {
  assert.equal(
    sumWireTokens([
      { usage: { inputTokens: 120, outputTokens: 30 } },
      { usage: { inputTokens: 45, outputTokens: 15 } },
    ]),
    210,
  );
  assert.equal(sumWireTokens([{ usage: { inputTokens: 0, outputTokens: 0 } }]), 0);
  assert.equal(sumWireTokens([]), null);
  assert.equal(sumWireTokens(null), null);
  assert.equal(sumWireTokens(undefined), null);
  assert.equal(sumWireTokens([{ usage: null }]), null);
  assert.equal(
    sumWireTokens([{ usage: { inputTokens: 100, outputTokens: 20 } }, { usage: null }]),
    null,
  );
  assert.equal(sumWireTokens([{ usage: { inputTokens: 100 } }]), null);
  assert.equal(sumWireTokens([{ usage: { inputTokens: -5, outputTokens: 20 } }]), null);
  assert.equal(sumWireTokens([{ usage: { inputTokens: Number.NaN, outputTokens: 20 } }]), null);
  assert.equal(sumWireTokens([{ usage: { inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY } }]), null);
});

// ---------------------------------------------------------------------------
// AC-2: Trace summary harvesting & prompt section hash retention
// ---------------------------------------------------------------------------

test('collectSessionTraceSummary returns empty summary for missing or unsafe sessionIds [AC:rsibench-eval-trace-retention#AC-2]', (t) => {
  const stateDir = createTempDir(t, 'trace-summary-guard-');
  const decoyDir = join(stateDir, 'escape');
  mkdirSync(decoyDir, { recursive: true });
  writeFileSync(
    join(decoyDir, 'events.jsonl'),
    `${JSON.stringify({ kind: 'turn_start' })}\n${JSON.stringify({ kind: 'skill_load' })}\n`,
  );

  const empty = { totalEvents: 0, countsByKind: {}, mechanismKinds: [] };
  assert.deepEqual(collectSessionTraceSummary(stateDir, 'missing-session'), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, ''), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, null), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, undefined), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, '../escape'), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, '.'), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, 'nested/path'), empty);
  assert.deepEqual(collectSessionTraceSummary(stateDir, 'nested\\path'), empty);
  assert.deepEqual(collectSessionTraceSummary('', 'sess-1'), empty);
});

test('collectSessionTraceSummary aggregates kinds, isolates mechanismKinds, and excludes sensitive payloads [AC:rsibench-eval-trace-retention#AC-2]', (t) => {
  const stateDir = createTempDir(t, 'trace-summary-parse-');
  const sessionId = 'sess-retention-01';
  const traceDir = join(stateDir, 'traces', sessionId);
  mkdirSync(traceDir, { recursive: true });

  const sensitivePayload = {
    secret: 'TOP_SECRET_TOKEN_XYZ',
    apiKey: 'sk-12345',
    userText: 'PRIVATE_PROMPT',
  };
  const eventKinds = [
    'turn_start',
    'tool_start',
    'tool_end',
    'micro_compact',
    'skill_load',
    'turn_end',
    'turn_start',
    'skill_load',
    'goal_eval',
    'recovery_advisory',
    'prompt_cache_bust',
    'ptc_cell',
    'turn_end',
  ];
  const lines = [
    ...eventKinds.map((kind) => JSON.stringify({ ts: '2026-12-28T00:00:00Z', sessionId, kind, payload: sensitivePayload })),
    '{malformed json line',
    '   ',
    JSON.stringify({ ts: '2026-12-28T00:00:01Z', sessionId, payload: sensitivePayload }),
    JSON.stringify({ kind: '__proto__', payload: sensitivePayload }),
  ];
  writeFileSync(join(traceDir, 'events.jsonl'), `${lines.join('\n')}\n`);

  const summary = collectSessionTraceSummary(stateDir, sessionId);
  assert.equal(summary.totalEvents, 13);
  assert.deepEqual(summary.countsByKind, {
    goal_eval: 1,
    micro_compact: 1,
    prompt_cache_bust: 1,
    ptc_cell: 1,
    recovery_advisory: 1,
    skill_load: 2,
    tool_end: 1,
    tool_start: 1,
    turn_end: 2,
    turn_start: 2,
  });
  assert.deepEqual(summary.mechanismKinds, [
    'goal_eval',
    'micro_compact',
    'prompt_cache_bust',
    'ptc_cell',
    'recovery_advisory',
    'skill_load',
  ]);

  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('TOP_SECRET_TOKEN_XYZ'), false);
  assert.equal(serialized.includes('sk-12345'), false);
  assert.equal(serialized.includes('PRIVATE_PROMPT'), false);
});

test('computePromptSectionHashes parses XML tags, headings, single-line tags, duplicates, body, and empty input safely [AC:rsibench-eval-trace-retention#AC-2]', () => {
  assert.deepEqual(computePromptSectionHashes(''), {});
  assert.deepEqual(computePromptSectionHashes('   \n\t  '), {});
  assert.deepEqual(computePromptSectionHashes(null), {});

  const plainA = computePromptSectionHashes('Plain untagged instructions with SECRET_PLAIN_BODY.');
  const plainB = computePromptSectionHashes('Plain untagged instructions updated.');
  assert.deepEqual(Object.keys(plainA), ['body']);
  assertAllHex12(plainA);
  assert.notEqual(plainA.body, plainB.body);
  assert.equal(JSON.stringify(plainA).includes('SECRET_PLAIN_BODY'), false);

  const buildStructured = (workspaceBody, dynBody) => [
    '<role>',
    'You are an assistant. SECRET_ROLE_TEXT',
    '</role>',
    '<workspace>',
    workspaceBody,
    '</workspace>',
    '<inline>Single line directive SECRET_INLINE_TEXT</inline>',
    '## Dynamic tools',
    dynBody,
    '## Connector instructions',
    'Connector guidance SECRET_CONNECTOR_TEXT',
  ].join('\n');

  const first = computePromptSectionHashes(buildStructured('Root: /repo SECRET_WS_A', 'Tools list SECRET_DYN_A'));
  const changedWorkspace = computePromptSectionHashes(buildStructured('Root: /repo-v2', 'Tools list SECRET_DYN_A'));
  const changedDyn = computePromptSectionHashes(buildStructured('Root: /repo SECRET_WS_A', 'Tools list v2'));

  assert.deepEqual(Object.keys(first), [
    '<role>',
    '<workspace>',
    '<inline>',
    '## Dynamic tools',
    '## Connector instructions',
  ]);
  assertAllHex12(first);
  assert.notEqual(changedWorkspace['<workspace>'], first['<workspace>']);
  assert.equal(changedWorkspace['<role>'], first['<role>']);
  assert.equal(changedWorkspace['<inline>'], first['<inline>']);
  assert.equal(changedWorkspace['## Dynamic tools'], first['## Dynamic tools']);
  assert.equal(changedWorkspace['## Connector instructions'], first['## Connector instructions']);

  assert.notEqual(changedDyn['## Dynamic tools'], first['## Dynamic tools']);
  assert.equal(changedDyn['<role>'], first['<role>']);
  assert.equal(changedDyn['<workspace>'], first['<workspace>']);
  assert.equal(changedDyn['## Connector instructions'], first['## Connector instructions']);

  const serialized = JSON.stringify(first);
  for (const leaked of ['SECRET_ROLE_TEXT', 'SECRET_WS_A', 'SECRET_INLINE_TEXT', 'SECRET_DYN_A', 'SECRET_CONNECTOR_TEXT']) {
    assert.equal(serialized.includes(leaked), false, `prompt secret leaked: ${leaked}`);
  }

  const dupBase = computePromptSectionHashes([
    '<note>First note</note>',
    '<note>Second note</note>',
    '## Rules',
    'Rule one',
    '## Rules',
    'Rule two',
  ].join('\n'));
  const dupEditedSecond = computePromptSectionHashes([
    '<note>First note</note>',
    '<note>Second note edited</note>',
    '## Rules',
    'Rule one',
    '## Rules',
    'Rule two edited',
  ].join('\n'));
  assert.deepEqual(Object.keys(dupBase), ['<note>', '<note>#2', '## Rules', '## Rules#2']);
  assertAllHex12(dupBase);
  assert.equal(dupEditedSecond['<note>'], dupBase['<note>']);
  assert.notEqual(dupEditedSecond['<note>#2'], dupBase['<note>#2']);
  assert.equal(dupEditedSecond['## Rules'], dupBase['## Rules']);
  assert.notEqual(dupEditedSecond['## Rules#2'], dupBase['## Rules#2']);

  // Unclosed standalone tag must not swallow subsequent sections; CRLF matches LF; heading secrets redacted.
  const unclosed = computePromptSectionHashes('<orphan>\nhello\n<workspace>\n/repo\n</workspace>\n## Dynamic tools\ntools');
  assert.equal(Object.hasOwn(unclosed, '<workspace>'), true);
  assert.equal(Object.hasOwn(unclosed, '## Dynamic tools'), true);
  assert.equal(Object.hasOwn(unclosed, '<orphan>'), false);

  const lf = computePromptSectionHashes('<role>\n## Subheading\nBody\n</role>');
  const crlf = computePromptSectionHashes('<role>\r\n## Subheading\r\nBody\r\n</role>');
  assert.deepEqual(lf, crlf);
  assert.deepEqual(Object.keys(lf), ['<role>']);

  const redactedHeading = computePromptSectionHashes('## Token sk-abc123456789\ncontent');
  assert.equal(JSON.stringify(redactedHeading).includes('sk-abc123456789'), false);
});

test('quality-worker end-to-end harvests traceSummary and promptSectionHashes into a single out.json [AC:rsibench-eval-trace-retention#AC-2]', { timeout: 60_000 }, (t) => {
  const { outDir, worker } = runQualityWorker(t, {
    task: {
      id: 'sim-trace-retention-e2e',
      category: 'execution',
      records: { alpha: 'OK-42' },
      turns: ['Look up alpha and reply DONE'],
      expected: { exact: 'DONE' },
      script: [
        { tool: 'lookup_record', input: { key: 'alpha' } },
        { text: 'DONE' },
      ],
    },
  });

  assert.equal(worker.error, undefined);
  assert.equal(worker.status, 'idle');
  assert.equal(worker.output, 'DONE');

  assert.ok(worker.traceSummary && typeof worker.traceSummary === 'object');
  assert.ok(worker.traceSummary.totalEvents > 0);
  assert.ok(worker.traceSummary.countsByKind.turn_start >= 1);
  assert.ok(worker.traceSummary.countsByKind.turn_end >= 1);
  assert.ok(Array.isArray(worker.traceSummary.mechanismKinds));
  assert.equal(worker.toolCalls.length, 1);

  assertAllHex12(worker.promptSectionHashes);
  assert.equal(Object.hasOwn(worker.promptSectionHashes, '<role>'), true);
  assert.equal(Object.hasOwn(worker.promptSectionHashes, '<workspace>'), true);

  assert.ok(worker.promptShapes.length >= 2);
  for (const shape of worker.promptShapes) {
    assertAllHex12(shape.sectionHashes);
    assert.equal(Object.hasOwn(shape.sectionHashes, '<role>'), true);
    assert.equal(Object.hasOwn(shape.sectionHashes, '<workspace>'), true);
  }
  assert.deepEqual(worker.promptSectionHashes, worker.promptShapes.at(-1).sectionHashes);
  assert.deepEqual(readdirSync(outDir), ['out.json']);
});

// ---------------------------------------------------------------------------
// AC-3: Baseline floor infra rejection, model/suiteHash drift, backward compat
// ---------------------------------------------------------------------------

test('usableBaseline and baseline floor reject infrastructure errors and non-empty invalid flags [AC:rsibench-eval-trace-retention#AC-3]', () => {
  const clean = makeBaselineReport([makeCaseRow('strict-json', true)]);
  assert.equal(usableBaseline(clean), true);

  const invalidSamples = [
    ['top-level infrastructureError', makeBaselineReport([makeCaseRow('strict-json', true)], { infrastructureError: true })],
    ['infrastructureFailures > 0', makeBaselineReport([makeCaseRow('strict-json', true)], { infrastructureFailures: 1 })],
    ['per-case infrastructureError', makeBaselineReport([makeCaseRow('strict-json', false, { infrastructureError: true })])],
    ['per-case infrastructure failure label', makeBaselineReport([makeCaseRow('strict-json', false, { failures: ['infrastructure failure'] })])],
    ['invalid array', makeBaselineReport([makeCaseRow('strict-json', true)], { invalid: ['incomplete'] })],
    ['invalid truthy boolean', makeBaselineReport([makeCaseRow('strict-json', true)], { invalid: true })],
    ['invalid non-empty string', makeBaselineReport([makeCaseRow('strict-json', true)], { invalid: 'corrupted' })],
  ];

  for (const [label, broken] of invalidSamples) {
    assert.equal(usableBaseline(broken), false, `${label}: usableBaseline`);

    const badCurrent = interpretBaselineFloor(broken, clean);
    assert.equal(badCurrent.verdict, 'invalid', `${label}: current`);
    assertNoPromotionEligible(badCurrent);

    const badFloor = interpretBaselineFloor(clean, broken);
    assert.equal(badFloor.verdict, 'invalid', `${label}: floor`);
    assertNoPromotionEligible(badFloor);

    const badSession = interpretSessionBaseline(broken, clean, { regression: clean, capability: clean });
    assert.equal(badSession.verdict, 'invalid', `${label}: session`);
    assertNoPromotionEligible(badSession);
  }
});

test('interpretBaselineFloor catches model drift across formats and allows matching string vs object models [AC:rsibench-eval-trace-retention#AC-3]', () => {
  const row = [makeCaseRow('strict-json', true)];

  const stringDrift = interpretBaselineFloor(
    makeBaselineReport(row, { model: 'grok/grok-4.8' }),
    makeBaselineReport(row, { model: 'grok/grok-4.7' }),
  );
  assert.equal(stringDrift.verdict, 'invalid');
  assert.match(stringDrift.reason, /model mismatch/i);
  assertNoPromotionEligible(stringDrift);

  const objectDrift = interpretBaselineFloor(
    makeBaselineReport(row, { model: { provider: 'openai-compatible', name: 'gpt-5' } }),
    makeBaselineReport(row, { model: { provider: 'openai-compatible', name: 'grok/grok-4.7' } }),
  );
  assert.equal(objectDrift.verdict, 'invalid');
  assert.match(objectDrift.reason, /model mismatch/i);
  assertNoPromotionEligible(objectDrift);

  const caseDrift = interpretBaselineFloor(
    makeBaselineReport([
      makeCaseRow('strict-json', true, { model: { provider: 'openai-compatible', name: 'claude-4' } }),
      makeCaseRow('lookup-save', true, { model: { provider: 'openai-compatible', name: 'claude-4' } }),
    ]),
    makeBaselineReport([
      makeCaseRow('strict-json', true, { model: 'grok/grok-4.7' }),
      makeCaseRow('lookup-save', true, { model: 'grok/grok-4.7' }),
    ]),
  );
  assert.equal(caseDrift.verdict, 'invalid');
  assert.match(caseDrift.reason, /model mismatch/i);
  assertNoPromotionEligible(caseDrift);

  const matchedAcrossFormats = interpretBaselineFloor(
    makeBaselineReport(row, { model: { provider: 'openai-compatible', name: 'grok/grok-4.7' } }),
    makeBaselineReport(row, { model: 'grok/grok-4.7' }),
  );
  assert.equal(matchedAcrossFormats.verdict, 'held');
  assertNoPromotionEligible(matchedAcrossFormats);

  const sessionDrift = interpretSessionBaseline(
    makeBaselineReport(row, { model: 'grok/grok-4.7' }),
    makeBaselineReport(row, { model: 'grok/grok-4.8' }),
    {
      regression: makeBaselineReport(row, { model: 'grok/grok-4.7' }),
      capability: makeBaselineReport(row, { model: 'grok/grok-4.7' }),
    },
  );
  assert.equal(sessionDrift.verdict, 'invalid');
  assert.match(sessionDrift.capability.reason, /model mismatch/i);
  assertNoPromotionEligible(sessionDrift);

  // Mixed per-case models within a single report must also fail with model mismatch.
  const mixedCases = interpretBaselineFloor(
    makeBaselineReport([
      makeCaseRow('strict-json', true, { model: 'gpt-5' }),
      makeCaseRow('lookup-save', true, { model: 'claude-4' }),
    ]),
    makeBaselineReport(row, { model: 'grok/grok-4.7' }),
  );
  assert.equal(mixedCases.verdict, 'invalid');
  assert.match(mixedCases.reason, /model mismatch/i);
  assertNoPromotionEligible(mixedCases);

  // Unresolved env-only model config stays backward compatible without false mismatch.
  const unresolvedModel = interpretBaselineFloor(
    makeBaselineReport(row, { model: { provider: 'openai-compatible', nameEnv: 'RAW_AGENT_MODEL_NAME' } }),
    makeBaselineReport(row, { model: 'grok/grok-4.7' }),
  );
  assert.equal(unresolvedModel.verdict, 'held');
  assertNoPromotionEligible(unresolvedModel);
});

test('interpretBaselineFloor detects suiteHash mismatch [AC:rsibench-eval-trace-retention#AC-3]', () => {
  const row = [makeCaseRow('strict-json', true)];
  const mismatch = interpretBaselineFloor(
    makeBaselineReport(row, { model: 'grok/grok-4.7', suiteHash: 'suite-hash-new' }),
    makeBaselineReport(row, { model: 'grok/grok-4.7', suiteHash: 'suite-hash-old' }),
  );
  assert.equal(mismatch.verdict, 'invalid');
  assert.match(mismatch.reason, /suiteHash mismatch/i);
  assertNoPromotionEligible(mismatch);

  const matched = interpretBaselineFloor(
    makeBaselineReport(row, { model: 'grok/grok-4.7', suiteHash: 'suite-hash-same' }),
    makeBaselineReport(row, { model: 'grok/grok-4.7', suiteHash: 'suite-hash-same' }),
  );
  assert.equal(matched.verdict, 'held');
  assertNoPromotionEligible(matched);

  const sessionMismatch = interpretSessionBaseline(
    makeBaselineReport(row, { suiteHash: 'suite-reg' }),
    makeBaselineReport(row, { suiteHash: 'suite-cap-v2' }),
    {
      regression: makeBaselineReport(row, { suiteHash: 'suite-reg' }),
      capability: makeBaselineReport(row, { suiteHash: 'suite-cap-v1' }),
    },
  );
  assert.equal(sessionMismatch.verdict, 'invalid');
  assert.match(sessionMismatch.capability.reason, /suiteHash mismatch/i);
  assertNoPromotionEligible(sessionMismatch);
});

test('baseline floor stays backward compatible with 2026-11-04 historical floors and minimal fixtures [AC:rsibench-eval-trace-retention#AC-3]', () => {
  const regressionFloor = JSON.parse(
    readFileSync(join(ROOT, 'doc/eval-results/2026-11-04-session-regression-floor.json'), 'utf8'),
  );
  const capabilityFloor = JSON.parse(
    readFileSync(join(ROOT, 'doc/eval-results/2026-11-04-session-capability-floor.json'), 'utf8'),
  );

  const selfReg = interpretBaselineFloor(regressionFloor, regressionFloor);
  assert.equal(selfReg.verdict, 'held');
  assertNoPromotionEligible(selfReg);

  const selfCap = interpretBaselineFloor(capabilityFloor, capabilityFloor);
  assert.equal(selfCap.verdict, 'held');
  assertNoPromotionEligible(selfCap);

  const newerReg = {
    ...regressionFloor,
    model: { provider: 'openai-compatible', name: 'grok/grok-4.7' },
    suiteHash: 'sha256-newer-regression-suite',
  };
  const newerCap = {
    ...capabilityFloor,
    model: { provider: 'openai-compatible', name: 'grok/grok-4.7' },
    suiteHash: 'sha256-newer-capability-suite',
  };
  const regVsHistoric = interpretBaselineFloor(newerReg, regressionFloor);
  assert.equal(regVsHistoric.verdict, 'held');
  assertNoPromotionEligible(regVsHistoric);

  const sessionVsHistoric = interpretSessionBaseline(newerReg, newerCap, {
    regression: regressionFloor,
    capability: capabilityFloor,
  });
  assert.equal(sessionVsHistoric.verdict, 'held');
  assertNoPromotionEligible(sessionVsHistoric);

  const minimalLegacy = {
    evaluationKind: 'live',
    verdict: 'baseline_samples',
    cases: [{ caseId: 'strict-json', trial: 0, pass: true, failures: [] }],
  };
  assert.equal(usableBaseline(minimalLegacy), true);
  const legacySelf = interpretBaselineFloor(minimalLegacy, minimalLegacy);
  assert.equal(legacySelf.verdict, 'held');
  assertNoPromotionEligible(legacySelf);

  const enrichedVsLegacy = interpretBaselineFloor(
    { ...minimalLegacy, model: 'grok/grok-4.7', suiteHash: 'sha256-v2' },
    minimalLegacy,
  );
  assert.equal(enrichedVsLegacy.verdict, 'held');
  assertNoPromotionEligible(enrichedVsLegacy);
});
