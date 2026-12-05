/**
 * Bot infinite stream: hard-overflow compaction, forced sync compaction,
 * model-view ordering, cumulative history pointers and /new continuity.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawAgentRuntime } from '../dist/runtime.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createExtensionRegistry } from '../dist/extensions/extension-registry.js';
import { bindTurnKernelHost, compactFrom } from '../dist/runtime/l5-bindings.js';
import { autoCompactForTurn, cancelBotSummary, scheduleBotSummary, waitForBotSummary } from '../dist/runtime/bot-summary-background.js';
import { autoCompactSession, shortCompactSummaryConclusion } from '../dist/runtime/compact-host.js';
import { getLatestAssistantText } from '../dist/runtime/session-facade.js';
import { placeCompactSummaryBeforeHistory } from '../dist/turn/prepare-view.js';
import { estimateMessageTokens } from '../dist/model/token-estimate.js';
import { extractUpstreamContextLimit, resolveBotWindowBudget } from '../dist/session/history/window.js';
import {
  BOT_OVERFLOW_KEEP_RECENT_LADDER,
  overflowKeepRecentLadder,
  pruneLargeToolOutputs
} from '../dist/session/bot-compact-policy.js';
import { boundedSourceSummary } from '../dist/session/context-sources.js';
import { claimSummaryLease, releaseSummaryLease } from '../dist/runtime/bot-summary-lease.js';
import { isToolWaveOpen } from '../dist/session/surface-invariants.js';
import { checkNoOrphanToolResults } from '../dist/formal/invariants.js';
import {
  selectEpisodicMessages,
  selectEpisodicMessagesWithCognitiveState
} from '../dist/model/episodic-selection.js';

const SUMMARY = (tag) =>
  `Goal: ship ${tag}\nConstraints: keep window small\nProgress: round ${tag} done\nDecisions: DECISION-${tag}\nFiles: none\nNext steps: NEXT-${tag}`;

const block = (label, tokens) => `${label} ${'w'.repeat(Math.max(1, tokens * 4))}`;

function textOf(message) {
  return message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function appendDense(store, sessionId, count, tokensEach, label = 'dense') {
  for (let i = 0; i < count; i += 1) {
    store.appendMessage(sessionId, i % 2 === 0 ? 'user' : 'assistant', [
      { type: 'text', text: block(`${label}-${i}`, tokensEach) }
    ]);
  }
}

function appendWave(store, sessionId, id, resultTokens) {
  store.appendMessage(sessionId, 'assistant', [{ type: 'tool_call', toolCallId: id, name: 'read_file', input: {} }]);
  store.appendMessage(sessionId, 'tool', [
    { type: 'tool_result', toolCallId: id, name: 'read_file', ok: true, content: block(`result-${id}`, resultTokens) }
  ]);
}

function makeRuntime(adapter) {
  const rt = new RawAgentRuntime({
    repoRoot: mkdtempSync(join(tmpdir(), 'inf-repo-')),
    stateDir: mkdtempSync(join(tmpdir(), 'inf-state-')),
    modelAdapter: adapter
  });
  return rt;
}

function botOf(rt, name = 'Stream bot') {
  const bot = rt.createBot({ name });
  const session = rt.getSession(bot.canonicalSessionId);
  assert.equal(session.metadata.canonicalBotChat, true);
  const agent = rt.store.getAgent(bot.agentId);
  const context = () => ({ session: rt.store.getSession(session.id), agent, repoRoot: rt.repoRoot, stateDir: rt.stateDir });
  return { bot, sid: session.id, agent, context };
}

function scriptedAdapter(contextWindow, hooks = {}) {
  const adapter = {
    name: 'infinite-probe',
    contextWindow,
    calls: { turns: 0, summaries: 0 },
    inputs: [],
    async runTurn(input) {
      adapter.calls.turns += 1;
      adapter.inputs.push(input);
      if (hooks.runTurn) return hooks.runTurn(input, adapter.calls.turns);
      return { assistantParts: [{ type: 'text', text: 'REAL-REPLY' }], stopReason: 'end' };
    },
    async summarizeMessages() {
      adapter.calls.summaries += 1;
      return hooks.summary ? hooks.summary(adapter.calls.summaries) : SUMMARY(adapter.calls.summaries);
    }
  };
  return adapter;
}

function storeFixture(t, { window = 8192 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'inf-store-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const session = store.createSession({
    title: 'bot',
    mode: 'chat',
    agentId: 'b',
    metadata: { canonicalBotChat: true, botId: 'b', userId: 'u1' }
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const stats = { calls: 0, gated: false };
  const adapter = {
    name: 'scripted',
    contextWindow: window,
    async completeText() {
      stats.calls += 1;
      if (stats.gated) await gate;
      return SUMMARY(stats.calls);
    }
  };
  const host = {
    store,
    stateDir: dir,
    modelAdapter: adapter,
    extensionRegistry: createExtensionRegistry(),
    turnShapeBySession: new Map(),
    emitTrace() {},
    prepareMessagesForModel: async (_session, messages) => messages
  };
  const context = {
    session,
    agent: { id: 'b', name: 'b', role: 'assistant', instructions: '', capabilities: [] },
    repoRoot: dir,
    stateDir: dir
  };
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, session, host, context, stats, release, dir };
}

function assertWaveIntegrity(messages) {
  assert.equal(isToolWaveOpen(messages), false, 'no unclosed tool_call');
  assert.equal(checkNoOrphanToolResults(messages).ok, true, 'no orphan tool_result');
}

// ── AC-1 ────────────────────────────────────────────────────────────────

test('dense history over the send ceiling is compacted in steps and still reaches the model [AC:bot-infinite-stream#AC-1]', async () => {
  const adapter = scriptedAdapter(8192);
  const rt = makeRuntime(adapter);
  try {
    const { sid, agent } = botOf(rt);
    rt.store.appendMessage(sid, 'user', [{ type: 'text', text: block('opening', 900) }]);
    appendWave(rt.store, sid, 'early-1', 900);
    rt.store.appendMessage(sid, 'assistant', [{ type: 'text', text: block('after-wave', 900) }]);
    appendDense(rt.store, sid, 12, 900, 'body');
    rt.store.appendMessage(sid, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);

    const input = { sessionId: sid, agent, systemPrompt: 'S'.repeat(400), tools: [], messages: rt.store.foldMessages(sid) };
    const budget = resolveBotWindowBudget(rt.store, adapter, { systemPromptChars: 400, toolSchemaTokens: 0 });
    assert.ok(estimateMessageTokens(input.messages) > budget.historyTokens * 1.5, 'history is far over the ceiling');
    assert.ok(input.messages.length <= 18, 'few, large messages');

    const host = bindTurnKernelHost(rt.l5());
    await host.runTurnWithRetries(input);

    assert.equal(adapter.calls.turns, 1);
    const sent = adapter.inputs[0].messages;
    assert.ok(estimateMessageTokens(sent) <= budget.historyTokens);
    assert.match(textOf(sent[sent.length - 1]), /LATEST_USER_QUESTION/);
    assert.equal(sent[sent.length - 1].role, 'user');
    assertWaveIntegrity(sent);
    assert.ok(adapter.calls.summaries >= 1);
    const replaced = rt.store.foldMessages(sid).find((message) => message.key === 'compact-summary');
    assert.ok(replaced, 'summary lives in the same session');
  } finally {
    await rt.destroy();
  }
});

test('overflow compaction tightens the kept tail along the ladder instead of summarizing one message [AC:bot-infinite-stream#AC-1]', async (t) => {
  assert.deepEqual([...BOT_OVERFLOW_KEEP_RECENT_LADDER], [8, 4, 2, 1]);
  assert.deepEqual(overflowKeepRecentLadder(24), [24, 8, 4, 2, 1]);
  assert.deepEqual(overflowKeepRecentLadder(8), [8, 4, 2, 1]);
  assert.deepEqual(overflowKeepRecentLadder(2), [2, 1]);

  const f = storeFixture(t);
  appendDense(f.store, f.session.id, 18, 700);
  f.store.appendMessage(f.session.id, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);
  const before = f.store.foldMessages(f.session.id);
  const budget = resolveBotWindowBudget(f.store, f.host.modelAdapter, {});
  assert.ok(estimateMessageTokens(before) > budget.historyTokens);

  const result = await autoCompactForTurn(f.host, f.context, { force: true, fitHistoryTokens: budget.historyTokens });
  assert.ok(result.replaced, 'forced compaction returns the real range');
  assert.ok(result.replaced.endSeq - result.replaced.startSeq >= 8, 'a long closed prefix is summarized, not one message');
  const after = f.store.foldMessages(f.session.id);
  assert.ok(estimateMessageTokens(after) <= budget.historyTokens);
  assert.equal(textOf(after.find((message) => message.role === 'user' && textOf(message) === 'LATEST_USER_QUESTION')), 'LATEST_USER_QUESTION');
  assert.equal(f.stats.calls, 1);
});

test('with no summarizable prefix, oversized tool outputs are shortened oldest first and archived [AC:bot-infinite-stream#AC-1]', async (t) => {
  const f = storeFixture(t);
  const id = f.session.id;
  f.store.appendMessage(id, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);
  f.store.appendMessage(id, 'assistant', [
    { type: 'tool_call', toolCallId: 'p1', name: 'read_file', input: {} },
    { type: 'tool_call', toolCallId: 'p2', name: 'read_file', input: {} },
    { type: 'tool_call', toolCallId: 'p3', name: 'read_file', input: {} }
  ]);
  for (const call of ['p1', 'p2', 'p3']) {
    f.store.appendMessage(id, 'tool', [
      { type: 'tool_result', toolCallId: call, name: 'read_file', ok: true, content: block(`big-${call}`, 3000) }
    ]);
  }
  const fit = 3600;
  assert.ok(estimateMessageTokens(f.store.foldMessages(id)) > fit);

  const result = await autoCompactForTurn(f.host, f.context, { force: true, fitHistoryTokens: fit });
  assert.ok(result.replaced);
  const folded = f.store.foldMessages(id);
  assert.ok(estimateMessageTokens(folded) <= fit);
  const results = folded.filter((message) => message.role === 'tool')
    .flatMap((message) => message.parts.filter((part) => part.type === 'tool_result'));
  const pruned = results.filter((part) => part.content.includes('History source: retained original messages'));
  assert.equal(pruned.length, 2, 'two oldest are shortened, the newest stays whole');
  assert.ok(results.some((part) => part.toolCallId === 'p3' && part.content.length > 10_000));
  assertWaveIntegrity(folded);
  assert.equal(f.stats.calls, 0, 'no summary call was needed');
  const original = f.store.listMessages(id).find((message) => message.parts.some((part) => part.type === 'tool_result' && part.toolCallId === 'p1' && part.content.length > 10_000));
  assert.ok(original, 'the original output stays in the log');
});

// ── AC-2 ────────────────────────────────────────────────────────────────

test('a real upstream context_length_exceeded is compacted on the spot and retried once [AC:bot-infinite-stream#AC-2]', async () => {
  let upstreamLimit = 30_000;
  const adapter = scriptedAdapter(131072, {
    runTurn(input) {
      if (estimateMessageTokens(input.messages) > upstreamLimit) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded, maximum context length is 30000 tokens');
      }
      return { assistantParts: [{ type: 'text', text: 'RECOVERED-REPLY' }], stopReason: 'end' };
    }
  });
  const rt = makeRuntime(adapter);
  try {
    const { sid } = botOf(rt);
    appendDense(rt.store, sid, 60, 700, 'old');
    rt.store.appendMessage(sid, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);
    assert.ok(estimateMessageTokens(rt.store.foldMessages(sid)) > upstreamLimit);

    await rt.runSession(sid);

    assert.equal(adapter.calls.turns, 2, 'one overflow, one retry');
    assert.equal(adapter.calls.summaries, 1, 'one summary call, no spinning');
    const folded = rt.store.foldMessages(sid);
    assert.ok(folded.some((message) => message.key === 'compact-summary'));
    assert.ok(folded.some((message) => textOf(message) === 'LATEST_USER_QUESTION'));
    assert.equal(getLatestAssistantText(rt.store, sid), 'RECOVERED-REPLY');
    assert.ok(rt.store.listMessages(sid).some((message) => textOf(message).startsWith('old-0 ')), 'original history is kept in the log');
  } finally {
    await rt.destroy();
  }
});

test('forced compaction returns the real replaced range; the non-forced call still returns at once [AC:bot-infinite-stream#AC-2]', async (t) => {
  const f = storeFixture(t);
  appendDense(f.store, f.session.id, 40, 300);
  f.store.appendMessage(f.session.id, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);

  f.stats.gated = true;
  const started = Date.now();
  const soft = await autoCompactForTurn(f.host, f.context);
  assert.deepEqual(soft, {});
  assert.ok(Date.now() - started < 500, 'non-forced call never waits for the summary');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.stats.calls, 1, 'background summary is running');

  const forced = autoCompactForTurn(f.host, f.context, { force: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.stats.calls, 1, 'forced call joins the running summary instead of asking again');
  f.release();
  const result = await forced;
  assert.ok(result.replaced, 'joined result carries the replaced range');
  assert.equal(f.stats.calls, 1);
  assert.equal(f.store.foldMessages(f.session.id).filter((message) => message.key === 'compact-summary').length, 1);
  await waitForBotSummary(f.store, f.session.id);
});

test('forced compaction with nothing running summarizes synchronously and survives a prior background backoff [AC:bot-infinite-stream#AC-2]', async (t) => {
  const f = storeFixture(t);
  appendDense(f.store, f.session.id, 40, 300);
  f.store.appendMessage(f.session.id, 'user', [{ type: 'text', text: 'LATEST_USER_QUESTION' }]);
  f.store.setDaemonControl('bot.summaryAttempt:' + f.session.id, { fingerprint: 'stale', retryAt: Date.now() + 60_000 });

  const result = await autoCompactForTurn(f.host, f.context, { force: true });

  assert.ok(result.replaced);
  assert.equal(f.stats.calls, 1);
  assert.ok(f.store.getSession(f.session.id).summary);
});

// ── AC-3 ────────────────────────────────────────────────────────────────

test('after compaction the summary leads the history and the user message ends the model input [AC:bot-infinite-stream#AC-3]', async () => {
  const adapter = scriptedAdapter(131072);
  const rt = makeRuntime(adapter);
  try {
    const { sid, context } = botOf(rt);
    appendDense(rt.store, sid, 20, 200, 'turn');
    rt.store.appendMessage(sid, 'assistant', [{ type: 'text', text: 'KEPT-ASSISTANT-REPLY' }]);
    rt.store.appendMessage(sid, 'user', [{ type: 'text', text: 'FINAL_QUESTION' }]);

    const result = await autoCompactForTurn(compactFrom(rt.l5()), context(), {
      force: true,
      keepRecent: 2,
      fitHistoryTokens: 1_000_000
    });
    assert.ok(result.replaced);
    const folded = rt.store.foldMessages(sid);
    assert.equal(folded[folded.length - 1].key, 'compact-summary', 'the log writes the summary last');
    assert.equal(folded[folded.length - 1].role, 'assistant');
    assert.equal(getLatestAssistantText(rt.store, sid), 'KEPT-ASSISTANT-REPLY', 'summary is not the latest reply');

    await rt.runSession(sid);

    const sent = adapter.inputs[0].messages;
    const summaryAt = sent.findIndex((message) => message.key === 'compact-summary');
    const userAt = sent.findLastIndex((message) => message.role === 'user');
    assert.ok(summaryAt >= 0, 'summary is sent');
    assert.equal(sent[summaryAt].role, 'assistant');
    assert.ok(summaryAt < userAt, 'summary comes before the latest user message');
    assert.equal(sent[sent.length - 1].role, 'user');
    assert.match(textOf(sent[sent.length - 1]), /FINAL_QUESTION/);
    assert.equal(getLatestAssistantText(rt.store, sid), 'REAL-REPLY');
  } finally {
    await rt.destroy();
  }
});

test('summary placement keeps leading system messages first and is a no-op when already ordered [AC:bot-infinite-stream#AC-3]', () => {
  const mk = (id, role, key) => ({ id, sessionId: 's', role, parts: [{ type: 'text', text: id }], createdAt: '', ...(key ? { key } : {}) });
  const messages = [mk('sys', 'system'), mk('u1', 'user'), mk('a1', 'assistant'), mk('u2', 'user'), mk('sum', 'assistant', 'compact-summary')];
  assert.deepEqual(placeCompactSummaryBeforeHistory(messages).map((m) => m.id), ['sys', 'sum', 'u1', 'a1', 'u2']);
  const ordered = [mk('sys', 'system'), mk('sum', 'assistant', 'compact-summary'), mk('u1', 'user')];
  assert.equal(placeCompactSummaryBeforeHistory(ordered), ordered);
  assert.equal(placeCompactSummaryBeforeHistory([mk('u1', 'user')]).length, 1);
});

// ── AC-4 ────────────────────────────────────────────────────────────────

test('repeated compaction keeps the history pointer on the earliest original message [AC:bot-infinite-stream#AC-4]', async (t) => {
  const f = storeFixture(t);
  const id = f.session.id;
  const first = f.store.appendMessage(id, 'user', [{ type: 'text', text: 'FIRST-ORIGINAL' }]);
  let previousEnd = 0;
  for (let round = 1; round <= 3; round += 1) {
    appendDense(f.store, id, 10, 40, `round${round}`);
    f.store.appendMessage(id, 'user', [{ type: 'text', text: `question-${round}` }]);
    f.store.appendMessage(id, 'assistant', [{ type: 'text', text: `answer-${round}` }]);
    const result = await autoCompactForTurn(f.host, f.context, { force: true, keepRecent: 2, fitHistoryTokens: 1_000_000 });
    assert.ok(result.replaced, `round ${round} compacted`);
    const summary = f.store.foldMessages(id).find((message) => message.key === 'compact-summary');
    const text = textOf(summary);
    const match = /retained original messages (\d+)-(\d+)/.exec(text);
    assert.ok(match, `round ${round} carries a pointer`);
    assert.equal(Number(match[1]), first.seq, `round ${round} still starts at the first original message`);
    assert.ok(Number(match[2]) >= previousEnd);
    previousEnd = Number(match[2]);
  }
});

test('long-term notes keep Goal, Decisions and Next steps across compactions [AC:bot-infinite-stream#AC-4]', async (t) => {
  const f = storeFixture(t);
  const id = f.session.id;
  for (let round = 1; round <= 2; round += 1) {
    appendDense(f.store, id, 8, 40, `r${round}`);
    f.store.appendMessage(id, 'user', [{ type: 'text', text: `question-${round}` }]);
    await autoCompactForTurn(f.host, f.context, { force: true, keepRecent: 2, fitHistoryTokens: 1_000_000 });
  }
  const notes = f.store.agentMemory()
    .search({ sessionId: id, scope: 'session.long', limit: 50 })
    .filter((row) => String(row.key).startsWith('compact:'));
  assert.ok(notes.length >= 2);
  for (const [index, note] of notes.entries()) {
    assert.match(note.value, /Goal: ship/);
    assert.match(note.value, /Decisions: DECISION-/);
    assert.match(note.value, /Next steps: NEXT-/);
    assert.ok(note.value.length <= 801);
    assert.ok(note.userId, `note ${index} has an owner`);
  }
});

test('summary conclusion keeps every key section within its budget and still handles plain text [AC:bot-infinite-stream#AC-4]', () => {
  const long = (label) => `${label} ${'detail '.repeat(120)}`;
  const structured = [
    '## Goal', long('G'), '**Constraints**: ' + long('C'), '- Progress: ' + long('P'),
    'Decisions:', '- ' + long('D1'), '- ' + long('D2'), 'Files: a.ts', 'Next steps: ' + long('N')
  ].join('\n');
  const note = shortCompactSummaryConclusion(structured);
  assert.ok(note.length <= 801, `bounded, got ${note.length}`);
  for (const head of ['Goal:', 'Constraints:', 'Progress:', 'Decisions:', 'Files: a.ts', 'Next steps:']) {
    assert.ok(note.includes(head), `${head} survives`);
  }
  assert.ok(note.includes('D1'));
  const plain = shortCompactSummaryConclusion('- one\n- two\n- three\n- four\n- five');
  assert.ok(plain.includes('four') && !plain.includes('five'));
  assert.equal(shortCompactSummaryConclusion('  \n '), '');
});

// ── AC-5 ────────────────────────────────────────────────────────────────

let seq = 0;
const msg = (role, parts, extra = {}) => {
  seq += 1;
  return { id: `m${seq}`, sessionId: 's', role, parts, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), seq, ...extra };
};
const text = (value) => [{ type: 'text', text: value }];
const call = (id, name = 'read_file') => [{ type: 'tool_call', toolCallId: id, name, input: {} }];
const result = (id, content, ok = true, name = 'read_file') => [{ type: 'tool_result', toolCallId: id, name, content, ok }];

function waveMessages(prefix, size, ok = true) {
  return [
    msg('assistant', call(`${prefix}-call`)),
    msg('tool', result(`${prefix}-call`, `${prefix} ${'x'.repeat(size)}`, ok))
  ];
}

function assertPinned(selected, expected) {
  const ids = new Set(selected.map((message) => message.id));
  for (const message of expected) assert.ok(ids.has(message.id), `${message.id} is kept`);
  assertWaveIntegrity(selected);
}

test('episodic selection pins system, summary, latest user and pairs tool waves over budget [AC:bot-infinite-stream#AC-5]', () => {
  seq = 0;
  const system = msg('system', text('SYSTEM'));
  const summary = msg('assistant', text('SUMMARY'), { key: 'compact-summary' });
  const body = [];
  for (let episode = 0; episode < 6; episode += 1) {
    body.push(msg('user', text(`episode ${episode} ask`)));
    body.push(...waveMessages(`e${episode}`, 4000));
    body.push(msg('assistant', text(`episode ${episode} done`)));
  }
  const latest = msg('user', text('LATEST'));
  const tail = waveMessages('tail', 4000);
  const messages = [system, summary, ...body, latest, ...tail];
  const selected = selectEpisodicMessages(messages, 3000, { minRecentMessages: 4 });
  assert.ok(selected.length < messages.length, 'budget actually cut history');
  assertPinned(selected, [system, summary, latest, ...tail]);
});

test('single-episode fallback never cuts a tool wave in half [AC:bot-infinite-stream#AC-5]', () => {
  seq = 0;
  const system = msg('system', text('SYSTEM'));
  const summary = msg('assistant', text('SUMMARY'), { key: 'compact-summary' });
  const messages = [system, summary, msg('user', text('ask'))];
  for (let i = 0; i < 10; i += 1) messages.push(...waveMessages(`w${i}`, 2000));
  const latest = msg('user', text('LATEST'));
  messages.push(latest, msg('assistant', text('working')));
  // Same timestamp bucket: one episode, so the tail slice would split waves.
  const selected = selectEpisodicMessages(messages, 1500, { minRecentMessages: 5 });
  assert.ok(selected.length < messages.length);
  assertPinned(selected, [system, summary, latest]);
});

test('error-first selection brings each error result back with its tool call [AC:bot-infinite-stream#AC-5]', () => {
  seq = 0;
  const system = msg('system', text('SYSTEM'));
  const summary = msg('assistant', text('SUMMARY'), { key: 'compact-summary' });
  const messages = [system, summary, msg('user', text('fix the tests'))];
  for (let i = 0; i < 24; i += 1) messages.push(...waveMessages(`err${i}`, 1500, false).map((message) => (
    message.role === 'tool'
      ? { ...message, parts: result(`err${i}-call`, `Error: test ${i} failed ${'x'.repeat(1500)}`, false, 'run_tests') }
      : { ...message, parts: call(`err${i}-call`, 'run_tests') }
  )));
  const latest = msg('user', text('LATEST'));
  messages.push(latest, ...waveMessages('last', 100));
  const picked = selectEpisodicMessagesWithCognitiveState(messages, 2500);
  assert.equal(picked.cognitivePhase, 'debugging');
  assert.ok(picked.selected.length < messages.length);
  assertPinned(picked.selected, [system, summary, latest]);
  const ids = new Set(picked.selected.map((message) => message.id));
  assert.ok(messages.some((message) => message.role === 'tool' && ids.has(message.id)), 'error results were kept');
});

// ── AC-6 ────────────────────────────────────────────────────────────────

test('/new cancels an in-flight background summary and compacts the same session [AC:bot-infinite-stream#AC-6]', async () => {
  let calls = 0;
  const adapter = scriptedAdapter(8192);
  adapter.completeText = async () => {
    calls += 1;
    if (calls === 1) return new Promise(() => {}); // stale background request that never answers
    return SUMMARY('NEW');
  };
  const rt = makeRuntime(adapter);
  try {
    const { sid, bot, context } = botOf(rt);
    appendDense(rt.store, sid, 8, 700, 'turn');
    rt.store.appendMessage(sid, 'user', [{ type: 'text', text: 'short chat ask' }]);
    const sessionsBefore = rt.listSessions().map((session) => session.id).sort();

    await autoCompactForTurn(compactFrom(rt.l5()), context());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, 'background summary is in flight');

    const outcome = await rt.handleBotChatCommand(sid, '/new');

    assert.equal(outcome?.code, 'compacted');
    assert.equal(outcome?.sessionId, sid);
    assert.equal(calls, 2);
    assert.deepEqual(rt.listSessions().map((session) => session.id).sort(), sessionsBefore);
    const folded = rt.store.foldMessages(sid);
    assert.equal(folded.filter((message) => message.key === 'compact-summary').length, 1);
    assert.match(rt.getSession(sid).summary, /DECISION-NEW/);
    assert.ok(folded.length <= 4, 'earlier turns collapsed into the one summary');
    await waitForBotSummary(rt.store, sid);
    assert.equal(rt.openBot(bot.id).sessionId, sid);
  } finally {
    await rt.destroy();
  }
});

test('cancelBotSummary stops a running summary without publishing or backing off [AC:bot-infinite-stream#AC-6]', async (t) => {
  const f = storeFixture(t);
  appendDense(f.store, f.session.id, 40, 300);
  f.stats.gated = true;
  await autoCompactForTurn(f.host, f.context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.stats.calls, 1);

  await cancelBotSummary(f.store, f.session.id);
  f.release();
  await waitForBotSummary(f.store, f.session.id);
  assert.equal(f.store.getSession(f.session.id).summary, undefined, 'cancelled result is never published');
  assert.equal(f.store.foldMessages(f.session.id).some((message) => message.key === 'compact-summary'), false);

  f.stats.gated = false;
  await autoCompactForTurn(f.host, f.context);
  await waitForBotSummary(f.store, f.session.id);
  assert.equal(f.stats.calls, 2, 'a later summary is not held back by a backoff');
});

test('reused toolCallId across sequential waves never pulls earlier wave results as orphans [AC:bot-infinite-stream#AC-5]', () => {
  const system = msg('system', text('SYS'));
  const summary = msg('assistant', text('SUMMARY'), 'compact-summary');
  const filler = [];
  for (let i = 0; i < 6; i += 1) {
    filler.push(msg('user', text(block(`pad-u-${i}`, 600))));
    filler.push(msg('assistant', text(block(`pad-a-${i}`, 600))));
  }
  const wave1Call = msg('assistant', [{ type: 'tool_call', toolCallId: 'call_dup', name: 'bash', input: { step: 1 } }]);
  const wave1Result = msg('tool', [{ type: 'tool_result', toolCallId: 'call_dup', name: 'bash', content: block('wave1-res', 600), ok: true }]);
  const latest = msg('user', text('follow up'));
  const wave2Call = msg('assistant', [{ type: 'tool_call', toolCallId: 'call_dup', name: 'bash', input: { step: 2 } }]);
  const wave2Result = msg('tool', [{ type: 'tool_result', toolCallId: 'call_dup', name: 'bash', content: 'wave2 ok', ok: true }]);

  const messages = [system, summary, wave1Call, wave1Result, ...filler, latest, wave2Call, wave2Result];
  const selected = selectEpisodicMessages(messages, 1200);
  const selectedIds = new Set(selected.map((m) => m.id));
  assert.ok(selectedIds.has(wave2Call.id) && selectedIds.has(wave2Result.id), 'latest wave stays paired');
  assert.equal(selectedIds.has(wave1Result.id), false, 'earlier wave result reusing the same id is not dragged in');
  assert.equal(checkNoOrphanToolResults(selected).ok, true);
});

test('pruneLargeToolOutputs never inflates a 500-char tool output and short conclusions stay strictly within maxChars [AC:bot-infinite-stream#AC-1] [AC:bot-infinite-stream#AC-4]', () => {
  const toolMsg = {
    id: 'tm-500',
    sessionId: 'sess-500',
    seq: 4,
    role: 'tool',
    parts: [{ type: 'tool_result', toolCallId: 'c1', name: 'read', content: 'x'.repeat(500), ok: true }],
    createdAt: new Date(0).toISOString()
  };
  const [pruned] = pruneLargeToolOutputs([toolMsg]);
  assert.ok(pruned.parts[0].content.length <= 500, 'pruned tool output never grows longer than the original');

  for (const limit of [20, 34, 120]) {
    const out = shortCompactSummaryConclusion(SUMMARY('CAP'), limit);
    assert.ok(out.length <= limit, `conclusion length ${out.length} exceeds limit ${limit}`);
  }
  const tight = boundedSourceSummary('short body text here', [{ ...toolMsg, seq: 10 }], 90, 1);
  assert.match(tight.text, /History source: retained original messages 1-10/);
});

test('forced compaction respects external summary lease and falls back to tool pruning when summarizer overflows [AC:bot-infinite-stream#AC-1] [AC:bot-infinite-stream#AC-2]', async (t) => {
  const f = storeFixture(t);
  appendDense(f.store, f.session.id, 12, 300);
  const externalLease = claimSummaryLease(f.store, f.session.id);
  assert.ok(externalLease);
  try {
    const skipped = await autoCompactForTurn(f.host, f.context, { force: true, fitHistoryTokens: 800 });
    assert.equal(skipped.replaced, undefined, 'external lease prevents duplicate unleased compaction');
    assert.equal(f.stats.calls, 0);
  } finally {
    releaseSummaryLease(f.store, f.session.id, externalLease);
  }

  // Summarizer fails with overflow -> falls back to pruning oversized trailing tool outputs.
  const f2 = storeFixture(t);
  f2.store.appendMessage(f2.session.id, 'user', [{ type: 'text', text: block('ask', 200) }]);
  f2.store.appendMessage(f2.session.id, 'assistant', [{ type: 'text', text: block('reply', 200) }]);
  f2.store.appendMessage(f2.session.id, 'user', [{ type: 'text', text: 'run tool' }]);
  f2.store.appendMessage(f2.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-fb', name: 'bash', input: {} }]);
  f2.store.appendMessage(f2.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-fb', name: 'bash', content: block('huge-out', 1500), ok: true }]);
  f2.host.modelAdapter.completeText = async () => { throw new Error('context_length_exceeded'); };
  const fallback = await autoCompactForTurn(f2.host, f2.context, { force: true, fitHistoryTokens: 600 });
  assert.ok(fallback.replaced, 'tool-result pruning rescues overflow when summarizer fails');

  // Summarization + trailing large tool prune keeps assistant(tool_call) -> tool(tool_result) contiguous in WAL fold.
  const f3 = storeFixture(t);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: block('older-u', 400) }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [{ type: 'text', text: block('older-a', 400) }]);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: 'run tail tool' }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-tail', name: 'bash', input: {} }]);
  f3.store.appendMessage(f3.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-tail', name: 'bash', content: block('huge-tail', 2000), ok: true }]);
  const combined = await autoCompactForTurn(f3.host, f3.context, { force: true, fitHistoryTokens: 500 });
  assert.ok(combined.replaced);
  const folded3 = f3.store.foldMessages(f3.session.id);
  const callIdx = folded3.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-tail'));
  const resIdx = folded3.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-tail'));
  const sumIdx = folded3.findIndex((m) => m.key === 'compact-summary');
  assert.ok(callIdx >= 0 && resIdx === callIdx + 1, 'trailing pruned tool result stays immediately after its tool_call in WAL fold');
  assert.ok(sumIdx > resIdx, 'compact-summary is appended after the closed wave, never sandwiched between call and result');
  assert.equal(checkNoOrphanToolResults(folded3).ok, true);
});

test('non-fit pruning never splits tool pairs, failed bg summary still allows forced prune, tight fit falls back, and archive failure stays fail-soft [AC:bot-infinite-stream#AC-1] [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 1. /new / non-fit pruneOneLargeToolResult must not move an interior tool result past assistant(text).
  const f1 = storeFixture(t);
  f1.store.appendMessage(f1.session.id, 'user', [{ type: 'text', text: 'check log' }]);
  f1.store.appendMessage(f1.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-mid', name: 'bash', input: {} }]);
  f1.store.appendMessage(f1.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-mid', name: 'bash', content: block('mid-out', 1800), ok: true }]);
  f1.store.appendMessage(f1.session.id, 'assistant', [{ type: 'text', text: 'done checking' }]);
  await autoCompactSession(f1.host, f1.context, { force: true, keepRecent: 4 });
  const folded1 = f1.store.foldMessages(f1.session.id);
  const midCallIdx = folded1.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-mid'));
  const midResIdx = folded1.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-mid'));
  assert.equal(midResIdx, midCallIdx + 1, 'interior tool_result must remain contiguous with its tool_call');
  assert.equal(checkNoOrphanToolResults(folded1).ok, true);

  // 2. Foreground forced compaction joining a failed background summary still prunes trailing large tool output.
  const f2 = storeFixture(t);
  f2.store.appendMessage(f2.session.id, 'user', [{ type: 'text', text: block('ask', 200) }]);
  f2.store.appendMessage(f2.session.id, 'assistant', [{ type: 'text', text: block('reply', 200) }]);
  f2.store.appendMessage(f2.session.id, 'user', [{ type: 'text', text: 'run tool' }]);
  f2.store.appendMessage(f2.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-bgfail', name: 'bash', input: {} }]);
  f2.store.appendMessage(f2.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-bgfail', name: 'bash', content: block('bg-huge', 2000), ok: true }]);
  let releaseFail;
  const bgStarted = new Promise((resolve) => {
    f2.host.modelAdapter.completeText = async () => {
      resolve();
      await new Promise((r) => { releaseFail = r; });
      throw new Error('upstream 503');
    };
  });
  scheduleBotSummary(f2.host, f2.context, true);
  await bgStarted;
  const forcedPromise = autoCompactForTurn(f2.host, f2.context, { force: true, fitHistoryTokens: 500 });
  releaseFail();
  const rescued = await forcedPromise;
  assert.ok(rescued.replaced, 'forced compaction falls back to tool-output pruning after joined background summary fails');

  // 3. Tight fitHistoryTokens (170 tokens -> summaryLimit 340 < notice 352) falls back to pruning instead of returning empty.
  const f3 = storeFixture(t);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: 'u1' }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [{ type: 'text', text: 'a1' }]);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: 'u2' }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-tight', name: 'bash', input: {} }]);
  f3.store.appendMessage(f3.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-tight', name: 'bash', content: block('tight-out', 1800), ok: true }]);
  const tightRes = await autoCompactForTurn(f3.host, f3.context, { force: true, fitHistoryTokens: 170 });
  assert.ok(tightRes.replaced, 'tight fit budget falls back to pruning when summary body budget hits zero');

  // 4. Prune-only path returns { replaced } even if post-WAL archive write fails (e.g. ENOSPC / ENOTDIR).
  const f4 = storeFixture(t);
  f4.store.appendMessage(f4.session.id, 'user', [{ type: 'text', text: 'run' }]);
  f4.store.appendMessage(f4.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-arch', name: 'bash', input: {} }]);
  f4.store.appendMessage(f4.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-arch', name: 'bash', content: block('arch-out', 1800), ok: true }]);
  const badStateDir = join(f4.dir, 'not-a-dir');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(badStateDir, 'file-blocks-mkdir');
  f4.host.stateDir = badStateDir;
  const prunedDespiteArchive = await autoCompactForTurn(f4.host, f4.context, { force: true, fitHistoryTokens: 150 });
  assert.ok(prunedDespiteArchive.replaced, 'WAL replacement is returned even when archive write fails');
});

function capturingRuntime(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-jev-view-'));
  const captured = { messages: [] };
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: dir,
    modelAdapter: {
      name: 'jev-capture',
      contextWindow: 8_000,
      async runTurn(input) {
        captured.messages = input.messages;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      },
      async summarizeMessages() { return SUMMARY('JEV-BG'); },
      async completeText() { return SUMMARY('JEV-BG'); }
    }
  });
  t.after(async () => {
    await runtime.destroy();
    const writes = [...runtime.pendingTraceWrites.values()].flatMap((pending) => [...pending]);
    await Promise.allSettled(writes);
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, captured };
}

test('atomic tool prune respects a concurrently appended user message [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 1. Concurrent user message arriving during INNER pruneToolResultsToFit prepareMessagesForModel prevents moving old tool_result past it.
  const f1 = storeFixture(t);
  f1.store.appendMessage(f1.session.id, 'user', [{ type: 'text', text: 'run' }]);
  f1.store.appendMessage(f1.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-race', name: 'bash', input: {} }]);
  f1.store.appendMessage(f1.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-race', name: 'bash', content: block('race-out', 1800), ok: true }]);
  let prepCalls = 0;
  const origPrep = f1.host.prepareMessagesForModel;
  f1.host.prepareMessagesForModel = async (sess, msgs) => {
    prepCalls += 1;
    const out = await origPrep(sess, msgs);
    // 1st call is outer compactCanonicalBot; 2nd call is inside pruneToolResultsToFit after snapshot read.
    if (prepCalls === 2) {
      f1.store.appendMessage(f1.session.id, 'user', [{ type: 'text', text: 'concurrent user follow-up' }]);
    }
    return out;
  };
  await autoCompactSession(f1.host, f1.context, { force: true, keepRecent: 4, fitHistoryTokens: 150 });
  assert.ok(prepCalls >= 2, 'must reach inner pruneToolResultsToFit prepareMessagesForModel await');
  const folded1 = f1.store.foldMessages(f1.session.id);
  const raceCall = folded1.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-race'));
  const raceRes = folded1.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-race'));
  assert.equal(raceRes, raceCall + 1, 'concurrent user append during inner await must prevent moving tool_result across it');
  assert.equal(checkNoOrphanToolResults(folded1).ok, true);
});

test('concurrent forced compactions deduplicate a failed summary [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 2. Two concurrent forced compactions on the same failing fingerprint do not send a duplicate summarizer request.
  const f2 = storeFixture(t);
  appendDense(f2.store, f2.session.id, 8, 200);
  let failCalls = 0;
  let releaseSummaryFail;
  const started = new Promise((resolve) => {
    f2.host.modelAdapter.completeText = async () => {
      failCalls += 1;
      resolve();
      await new Promise((r) => { releaseSummaryFail = r; });
      throw new Error('summarizer unavailable');
    };
  });
  const first = autoCompactForTurn(f2.host, f2.context, { force: true, fitHistoryTokens: 300 });
  await started;
  const second = autoCompactForTurn(f2.host, f2.context, { force: true, fitHistoryTokens: 300 });
  releaseSummaryFail();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.replaced, undefined);
  assert.equal(r2.replaced, undefined);
  assert.equal(failCalls, 1, 'second concurrent forced caller short-circuits after first failed summary with no prunable tail');
});

test('bounded summarizer input trims oversized tool calls and reasoning [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 3. Oversized tool_call.input + reasoning in an old closed wave is bounded inside summarizer input payload.
  const f3 = storeFixture(t);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: 'deploy huge config' }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [
    { type: 'reasoning', text: 'R'.repeat(30_000) },
    { type: 'tool_call', toolCallId: 'tc-bigin', name: 'write_file', input: { content: 'X'.repeat(50_000) } }
  ]);
  f3.store.appendMessage(f3.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-bigin', name: 'write_file', content: 'ok', ok: true }]);
  f3.store.appendMessage(f3.session.id, 'assistant', [{ type: 'text', text: 'written' }]);
  f3.store.appendMessage(f3.session.id, 'user', [{ type: 'text', text: 'next step' }]);
  let sentPayloadChars = 0;
  f3.host.modelAdapter.completeText = async (req) => {
    sentPayloadChars = req.user.length;
    return SUMMARY('BOUNDED');
  };
  const boundedRes = await autoCompactForTurn(f3.host, f3.context, { force: true, fitHistoryTokens: 500 });
  assert.ok(boundedRes.replaced);
  assert.ok(sentPayloadChars > 0 && sentPayloadChars <= 15_000, `summarizer input ${sentPayloadChars} must stay bounded`);
});

test('a tight fit preserves structured decisions in session.long [AC:bot-infinite-stream#AC-4]', async (t) => {
  // 4. Tight fit budget where body is trimmed empty still preserves structured summary in session.long.
  const f4 = storeFixture(t);
  f4.store.appendMessage(f4.session.id, 'user', [{ type: 'text', text: 'u1' }]);
  f4.store.appendMessage(f4.session.id, 'assistant', [{ type: 'text', text: 'a1' }]);
  f4.store.appendMessage(f4.session.id, 'user', [{ type: 'text', text: 'u2' }]);
  f4.store.appendMessage(f4.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-long', name: 'bash', input: {} }]);
  f4.store.appendMessage(f4.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-long', name: 'bash', content: block('long-out', 1800), ok: true }]);
  f4.host.modelAdapter.completeText = async () => SUMMARY('TIGHT-MEM');
  const tightRes = await autoCompactForTurn(f4.host, f4.context, { force: true, fitHistoryTokens: 170 });
  assert.ok(tightRes.replaced);
  const longNotes = f4.store.agentMemory().search({ sessionId: f4.session.id, scope: 'session.long', limit: 10 });
  assert.ok(longNotes.some((row) => row.value.includes('DECISION-TIGHT-MEM')), 'session.long preserves structured summary decisions even under tight fit');
});

test('JSON re-escaping stays within the summarizer input budget [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 5. Heavy backslash/quote content stays strictly <= maxChars even after single-message JSON re-escaping.
  const f5 = storeFixture(t);
  f5.host.modelAdapter.maxContextTokens = 2_000;
  f5.store.updateSession(f5.session.id, { summary: '\\"'.repeat(800) });
  f5.store.appendMessage(f5.session.id, 'user', [{ type: 'text', text: '\\"'.repeat(1200) }]);
  f5.store.appendMessage(f5.session.id, 'assistant', [
    { type: 'reasoning', text: '\\"'.repeat(1200) },
    { type: 'tool_call', toolCallId: 'tc-esc', name: 'bash', input: { cmd: '\\"'.repeat(2000) } }
  ]);
  f5.store.appendMessage(f5.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-esc', name: 'bash', content: '\\"'.repeat(2000), ok: true }]);
  f5.store.appendMessage(f5.session.id, 'user', [{ type: 'text', text: 'next' }]);
  let escapedPayloadChars = 0;
  f5.host.modelAdapter.completeText = async (req) => {
    escapedPayloadChars = req.user.length;
    return SUMMARY('ESC');
  };
  const f5Budget = resolveBotWindowBudget(f5.store, f5.host.modelAdapter);
  const f5MaxChars = Math.max(1_024, Math.floor(Math.max(500, f5Budget.historyTokens) * 3));
  const escRes = await autoCompactForTurn(f5.host, f5.context, { force: true, fitHistoryTokens: 500 });
  assert.ok(escRes.replaced);
  assert.ok(escapedPayloadChars > 0 && escapedPayloadChars <= f5MaxChars, `escaped payload ${escapedPayloadChars} must stay <= ${f5MaxChars}`);
});

test('undocumented upstream overflow prunes a single closed tool wave [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 6. Upstream overflow below local declared window still shrinks a single closed tool wave via default relative fit.
  const f6 = storeFixture(t);
  f6.store.appendMessage(f6.session.id, 'user', [{ type: 'text', text: 'inspect logs' }]);
  f6.store.appendMessage(f6.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-under', name: 'bash', input: {} }]);
  f6.store.appendMessage(f6.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-under', name: 'bash', content: block('under-window', 2500), ok: true }]);
  const shrunkUnderDeclared = await autoCompactForTurn(f6.host, f6.context, { force: true });
  assert.ok(shrunkUnderDeclared.replaced, 'forced compaction without explicit fit still prunes oversized wave when upstream window < local declared window');
});

test('waiting force deduplicates failure after the first caller prunes history [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 7. Waiting second forced caller does not re-send failed summary when first pass pruned tail (changing fingerprint) yet still missed fit.
  const f7 = storeFixture(t);
  f7.store.appendMessage(f7.session.id, 'user', [{ type: 'text', text: block('hist', 300) }]);
  f7.store.appendMessage(f7.session.id, 'assistant', [{ type: 'text', text: block('ans', 300) }]);
  f7.store.appendMessage(f7.session.id, 'user', [{ type: 'text', text: 'run' }]);
  f7.store.appendMessage(f7.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-fp', name: 'bash', input: {} }]);
  f7.store.appendMessage(f7.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-fp', name: 'bash', content: block('fp-out', 1800), ok: true }]);
  let fpCalls = 0;
  let releaseFpFail;
  const fpStarted = new Promise((resolve) => {
    f7.host.modelAdapter.completeText = async () => {
      fpCalls += 1;
      resolve();
      await new Promise((r) => { releaseFpFail = r; });
      throw new Error('summarizer failed');
    };
  });
  const fp1 = autoCompactForTurn(f7.host, f7.context, { force: true, fitHistoryTokens: 50 });
  await fpStarted;
  const fp2 = autoCompactForTurn(f7.host, f7.context, { force: true, fitHistoryTokens: 50 });
  releaseFpFail();
  const [fpRes1, fpRes2] = await Promise.all([fp1, fp2]);
  assert.ok(fpRes1.replaced);
  assert.equal(fpRes2.replaced, undefined);
  assert.equal(fpCalls, 1, 'second forced caller sees matching endFingerprint and skips duplicate failed summary');
});

test('reordering a compact summary preserves the selected history [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 8. Reordered compact-summary view does not falsely trigger WAL rebuild or discard pre-pruned messages.
  const f8 = storeFixture(t);
  const m1 = f8.store.appendMessage(f8.session.id, 'user', [{ type: 'text', text: 'older' }]);
  const m2 = f8.store.appendMessage(f8.session.id, 'assistant', [{ type: 'text', text: 'older-ans' }]);
  f8.store.appendMessage(f8.session.id, 'user', [{ type: 'text', text: 'latest' }]);
  f8.store.appendReplacement(f8.session.id, {
    startSeq: m1.seq,
    endSeq: m2.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: SUMMARY('REORDER') }],
    key: 'compact-summary'
  });
  const folded8 = f8.store.foldMessages(f8.session.id);
  const reordered8 = placeCompactSummaryBeforeHistory(folded8);
  assert.equal(reordered8[0]?.key, 'compact-summary');
  assert.equal(
    placeCompactSummaryBeforeHistory(folded8).map((m) => m.id).join(),
    reordered8.map((m) => m.id).join()
  );
});

test('failed summarization prunes the tool wave preceding a trailing compact summary [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 9. Trailing compact-summary after a closed tool wave does not block tool pruning when summary fails,
  //    and re-seats compact-summary after the pruned tool result so raw WAL fold stays contiguous.
  const f9 = storeFixture(t);
  const oldU = f9.store.appendMessage(f9.session.id, 'user', [{ type: 'text', text: 'earlier turn' }]);
  const oldA = f9.store.appendMessage(f9.session.id, 'assistant', [{ type: 'text', text: 'earlier answer' }]);
  f9.store.appendMessage(f9.session.id, 'user', [{ type: 'text', text: 'inspect huge log' }]);
  f9.store.appendMessage(f9.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-after-sum', name: 'bash', input: {} }]);
  f9.store.appendMessage(f9.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-after-sum', name: 'bash', content: block('huge-after-sum', 2400), ok: true }]);
  f9.store.appendReplacement(f9.session.id, {
    startSeq: oldU.seq,
    endSeq: oldA.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: SUMMARY('PRIOR-TAIL') }],
    key: 'compact-summary'
  });
  f9.host.modelAdapter.completeText = async () => { throw new Error('503 Service Unavailable'); };
  const beforeTokens9 = estimateMessageTokens(f9.store.foldMessages(f9.session.id));
  const res9 = await autoCompactForTurn(f9.host, f9.context, { force: true, fitHistoryTokens: 400 });
  assert.ok(res9.replaced, 'failed summary must still prune closed trailing tool wave seated before compact-summary');
  const folded9 = f9.store.foldMessages(f9.session.id);
  assert.ok(estimateMessageTokens(folded9) < beforeTokens9 / 2, 'pruned history shrinks significantly');
  const callIdx9 = folded9.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-after-sum'));
  const resIdx9 = folded9.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-after-sum'));
  const sumIdx9 = folded9.findIndex((m) => m.key === 'compact-summary');
  assert.equal(resIdx9, callIdx9 + 1, 'tool_result stays strictly adjacent to assistant tool_call in WAL fold');
  assert.equal(sumIdx9, folded9.length - 1, 'compact-summary is re-seated at the tail after pruned tool_result');
  assert.equal(checkNoOrphanToolResults(folded9).ok, true);
});

test('prune fingerprints exclude a user message appended after the commit [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 10. A user message appended right after a prune SQLite commit during the next prepareMessagesForModel await
  //     is NOT swallowed by endFingerprint (captured immediately per SQLite commit, before the next await).
  const f10 = storeFixture(t);
  f10.store.appendMessage(f10.session.id, 'user', [{ type: 'text', text: block('hist10', 300) }]);
  f10.store.appendMessage(f10.session.id, 'assistant', [{ type: 'text', text: block('ans10', 300) }]);
  f10.store.appendMessage(f10.session.id, 'user', [{ type: 'text', text: 'run10' }]);
  f10.store.appendMessage(f10.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-10', name: 'bash', input: {} }]);
  f10.store.appendMessage(f10.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-10', name: 'bash', content: block('out10', 1800), ok: true }]);
  let calls10 = 0;
  let prepCalls10 = 0;
  let releaseFail10;
  const started10 = new Promise((resolve) => {
    f10.host.modelAdapter.completeText = async () => {
      calls10 += 1;
      if (calls10 === 1) {
        resolve();
        await new Promise((r) => { releaseFail10 = r; });
        throw new Error('503 temporary');
      }
      return SUMMARY('SECOND-TURN-10');
    };
  });
  const origPrep10 = f10.host.prepareMessagesForModel;
  f10.host.prepareMessagesForModel = async (sess, msgs) => {
    prepCalls10 += 1;
    const out = await origPrep10(sess, msgs);
    // Call 1: outer compactCanonicalBot; Call 2: pruneToolResultsToFit iter 1 (commits prune);
    // Call 3: pruneToolResultsToFit iter 2 budget check await -> append new user message right here.
    if (prepCalls10 === 3) {
      f10.store.appendMessage(f10.session.id, 'user', [{ type: 'text', text: 'new turn arrived during post-prune await' }]);
    }
    return out;
  };
  const p10a = autoCompactForTurn(f10.host, f10.context, { force: true, fitHistoryTokens: 400 });
  await started10;
  const p10b = autoCompactForTurn(f10.host, f10.context, { force: true, fitHistoryTokens: 400 });
  releaseFail10();
  const [res10a, res10b] = await Promise.all([p10a, p10b]);
  assert.ok(prepCalls10 >= 3, `must hit post-prune prepareMessagesForModel await (got ${prepCalls10})`);
  assert.ok(res10a.replaced);
  assert.ok(res10b.replaced, 'waiting caller must compact new message appended during post-prune await');
  assert.equal(calls10, 2);
});

test('Jev selection retains an early compact summary [AC:bot-infinite-stream#AC-3]', async () => {
  // 11. Jev contextSelect preserves compact-summary placed at index 0 even when >8 early fragments trigger auto-drop.
  const { applyJevContextSelect } = await import('../dist/jev/points/context-select.js');
  const jevMessages = [
    { id: 'sum-0', sessionId: 's', role: 'assistant', key: 'compact-summary', parts: [{ type: 'text', text: block('rolling-summary', 120) }], createdAt: '' },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `early-${i}`,
      sessionId: 's',
      role: i % 2 === 0 ? 'user' : 'assistant',
      parts: [{ type: 'text', text: block(`early-frag-${i}`, 80) }],
      createdAt: ''
    })),
    { id: 'tail-u1', sessionId: 's', role: 'user', parts: [{ type: 'text', text: 'tail question 1' }], createdAt: '' },
    { id: 'tail-a1', sessionId: 's', role: 'assistant', parts: [{ type: 'text', text: 'tail answer 1' }], createdAt: '' },
    { id: 'tail-u2', sessionId: 's', role: 'user', parts: [{ type: 'text', text: 'current question' }], createdAt: '' }
  ];
  const fakeChain = { id: 'c', name: 'c', steps: [] };
  const selectedJev = await applyJevContextSelect(fakeChain, jevMessages, 'current question', async ({ nouls }) =>
    Object.fromEntries(nouls.map((n) => [n.id, 0.95]))
  );
  assert.ok(selectedJev);
  assert.equal(selectedJev[0]?.key, 'compact-summary', 'compact-summary must never be auto-dropped or dropped by Jev contextSelect');
});

test('a stable compact view preserves Jev selection and synthetic handoff context [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 12. deliverPreparedTurn above 50% structured tier does NOT treat synthetic handoff-context as stale WAL,
  //     preserving both the Jev-filtered model view and synthetic handoff-context without rebuilding full WAL.
  const { runtime, captured } = capturingRuntime(t);
  const bot12 = runtime.createBot({ name: 'Jev View Bot' });
  const sess12Id = runtime.openBot(bot12.id).sessionId;
  const droppedMsg12 = runtime.store.appendMessage(sess12Id, 'user', [{ type: 'text', text: block('old-jev-dropped', 3000) }]);
  runtime.store.appendMessage(sess12Id, 'assistant', [{ type: 'text', text: block('kept-mid', 1500) }]);
  runtime.store.appendMessage(sess12Id, 'user', [{ type: 'text', text: block('kept-mid2', 1500) }]);
  runtime.store.appendMessage(sess12Id, 'assistant', [{ type: 'text', text: block('kept-mid3', 1500) }]);
  runtime.store.appendMessage(sess12Id, 'user', [{ type: 'text', text: 'latest question' }]);
  const fullFold12 = runtime.store.foldMessages(sess12Id);
  const handoffMsg12 = {
    id: `handoff-context-${sess12Id}`,
    sessionId: sess12Id,
    role: 'system',
    parts: [{ type: 'text', text: 'HANDOFF-MARKER-12' }],
    createdAt: new Date(0).toISOString()
  };
  // Filtered view (~4,500 tok) sits above 50% structured tier (4,000 tok) and below ceiling (~6,800 tok),
  // while full WAL (~7,500 tok) would exceed the ceiling if falsely rebuilt.
  const jevFiltered12 = [...fullFold12.filter((m) => m.id !== droppedMsg12.id), handoffMsg12];
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const filteredTokens12 = estimateMessageTokens(jevFiltered12);
  const fullTokens12 = estimateMessageTokens(fullFold12);
  assert.ok(filteredTokens12 >= budget.structuredTokens, `filtered (${filteredTokens12}) must be >= structuredTokens (${budget.structuredTokens})`);
  assert.ok(filteredTokens12 < budget.historyTokens, `filtered (${filteredTokens12}) must be < historyTokens (${budget.historyTokens})`);
  assert.ok(fullTokens12 > budget.historyTokens, `full WAL (${fullTokens12}) must exceed historyTokens (${budget.historyTokens})`);
  const kernelHost = bindTurnKernelHost(runtime);
  const agent12 = runtime.store.getAgent(bot12.agentId);
  await kernelHost.runTurnWithRetries({
    sessionId: sess12Id,
    agent: agent12,
    systemPrompt: 'sys',
    messages: jevFiltered12,
    tools: []
  });
  const sentTokenCount12 = estimateMessageTokens(captured.messages);
  assert.ok(
    sentTokenCount12 <= filteredTokens12 + 200,
    `expected Jev-filtered view (~${filteredTokens12} tok) to be preserved instead of rebuilt full WAL (${fullTokens12} tok), got ${sentTokenCount12}`
  );
  assert.ok(
    captured.messages.some((m) => m.id === handoffMsg12.id && textOf(m).includes('HANDOFF-MARKER-12')),
    'synthetic handoff-context must be preserved when WAL did not change'
  );
  cancelBotSummary(runtime.store, sess12Id);
});

test('below-threshold delivery picks up a concurrently committed compact summary [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 13. Even BELOW 50% structured tier, a background compact-summary committed to WAL during view preparation
  //     is picked up before sending, replaced old messages are excluded, and synthetic handoff-context survives.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot13 = runtime.createBot({ name: 'Sub-Threshold Sync Bot' });
  const sess13Id = runtime.openBot(bot13.id).sessionId;
  const oldU13 = runtime.store.appendMessage(sess13Id, 'user', [{ type: 'text', text: 'STALE-OLD-USER-13' }]);
  const oldA13 = runtime.store.appendMessage(sess13Id, 'assistant', [{ type: 'text', text: 'STALE-OLD-ASSISTANT-13' }]);
  runtime.store.appendMessage(sess13Id, 'user', [{ type: 'text', text: 'fresh follow-up 13' }]);
  const staleInput13 = [
    ...runtime.store.foldMessages(sess13Id),
    {
      id: `handoff-context-${sess13Id}`,
      sessionId: sess13Id,
      role: 'system',
      parts: [{ type: 'text', text: 'HANDOFF-MARKER-13' }],
      createdAt: new Date(0).toISOString()
    }
  ];
  assert.ok(estimateMessageTokens(staleInput13) < budget.structuredTokens, 'must be strictly below 50% threshold');
  // Simulate background summary committing after input messages were prepared.
  runtime.store.appendReplacement(sess13Id, {
    startSeq: oldU13.seq,
    endSeq: oldA13.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: SUMMARY('BG-BELOW-THRESHOLD-13') }],
    key: 'compact-summary'
  });
  await kernelHost.runTurnWithRetries({
    sessionId: sess13Id,
    agent: runtime.store.getAgent(bot13.agentId),
    systemPrompt: 'sys',
    messages: staleInput13,
    tools: []
  });
  assert.ok(
    captured.messages.some((m) => m.key === 'compact-summary' && textOf(m).includes('DECISION-BG-BELOW-THRESHOLD-13')),
    'newly published compact-summary must enter below-threshold turn'
  );
  assert.equal(
    captured.messages.some((m) => textOf(m).includes('STALE-OLD-USER-13')),
    false,
    'WAL-replaced old messages must not be sent after background summary'
  );
  assert.ok(
    captured.messages.some((m) => m.id === `handoff-context-${sess13Id}` && textOf(m).includes('HANDOFF-MARKER-13')),
    'synthetic handoff-context must survive below-threshold WAL rebuild'
  );
});

test('rebuilding a warm image view after compaction keeps one contact sheet [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 14. WAL rebuild with a warm contact-sheet thumbnail must NOT duplicate the contact sheet
  //     (which prepareRichView regenerates with a fresh random message id) and stays within window budget.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const bot14 = runtime.createBot({ name: 'Contact Sheet Rebuild Bot' });
  const sess14Id = runtime.openBot(bot14.id).sessionId;
  const now14 = new Date().toISOString();
  const warmAsset14 = runtime.store.createImageAsset({
    id: 'img-warm-14',
    sessionId: sess14Id,
    sha256: 'a'.repeat(64),
    mimeType: 'image/png',
    sourceType: 'contact_sheet',
    localRelPath: 'images/warm.png',
    sizeBytes: 128,
    derivedFromIds: [],
    retentionTier: 'warm',
    kind: 'contact_sheet',
    lastAccessAt: now14,
    createdAt: now14
  });
  runtime.mergeSessionMetadata(sess14Id, { imageWarmContactAssetId: warmAsset14.id });
  const oldU14 = runtime.store.appendMessage(sess14Id, 'user', [{ type: 'text', text: 'OLD-IMG-USER-14' }]);
  const oldA14 = runtime.store.appendMessage(sess14Id, 'assistant', [{ type: 'text', text: 'OLD-IMG-ANS-14' }]);
  runtime.store.appendMessage(sess14Id, 'user', [{ type: 'text', text: block('current-img-turn', 4200) }]);
  const preparedBeforeBg14 = await kernelHost.prepareMessagesForModel(
    runtime.store.getSession(sess14Id),
    runtime.store.foldMessages(sess14Id)
  );
  const input14 = [
    ...preparedBeforeBg14,
    {
      id: `handoff-context-${sess14Id}`,
      sessionId: sess14Id,
      role: 'system',
      parts: [{ type: 'text', text: 'HANDOFF-MARKER-14' }],
      createdAt: new Date(0).toISOString()
    }
  ];
  assert.equal(
    input14.filter((m) => m.parts.some((p) => p.type === 'image' && p.assetId === warmAsset14.id)).length,
    1,
    'initial view carries exactly one warm contact-sheet message'
  );
  runtime.store.appendReplacement(sess14Id, {
    startSeq: oldU14.seq,
    endSeq: oldA14.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: SUMMARY('CONTACT-SHEET-14') }],
    key: 'compact-summary'
  });
  await kernelHost.runTurnWithRetries({
    sessionId: sess14Id,
    agent: runtime.store.getAgent(bot14.agentId),
    systemPrompt: 'sys',
    messages: input14,
    tools: []
  });
  const warmCount14 = captured.messages.filter((m) =>
    m.parts.some((p) => p.type === 'image' && p.assetId === warmAsset14.id)
  ).length;
  assert.equal(warmCount14, 1, 'WAL rebuild must emit exactly 1 warm contact sheet, never duplicating it');
  const sumIdx14 = captured.messages.findIndex((m) => m.key === 'compact-summary');
  const warmIdx14 = captured.messages.findIndex((m) => m.parts.some((p) => p.type === 'image' && p.assetId === warmAsset14.id));
  const realUserIdx14 = captured.messages.findIndex((m) => m.role === 'user' && textOf(m).includes('current-img-turn'));
  const lastUserIdx14 = captured.messages.findLastIndex((m) => m.role === 'user');
  assert.ok(sumIdx14 >= 0 && warmIdx14 > sumIdx14 && realUserIdx14 > warmIdx14,
    `expected summary (${sumIdx14}) < contact sheet (${warmIdx14}) < latest user (${realUserIdx14})`);
  assert.equal(lastUserIdx14, realUserIdx14, 'latest real user request must remain the final user message');
  assert.ok(captured.messages.some((m) => m.id === `handoff-context-${sess14Id}`));
});

test('rebuilding after compaction preserves Jev history drops [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 15. Background summary committing after Jev contextSelect MUST NOT resurrect Jev-dropped history during WAL rebuild.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const bot15 = runtime.createBot({ name: 'Jev Rebuild No-Resurrect Bot' });
  const sess15Id = runtime.openBot(bot15.id).sessionId;
  const s15u1 = runtime.store.appendMessage(sess15Id, 'user', [{ type: 'text', text: block('jev15-old-1', 1500) }]);
  const s15a1 = runtime.store.appendMessage(sess15Id, 'assistant', [{ type: 'text', text: block('jev15-old-2', 1500) }]);
  runtime.store.appendMessage(sess15Id, 'user', [{ type: 'text', text: block('jev15-dropped-by-jev-3', 3000) }]);
  runtime.store.appendMessage(sess15Id, 'assistant', [{ type: 'text', text: block('jev15-dropped-by-jev-4', 3000) }]);
  const s15latest = runtime.store.appendMessage(sess15Id, 'user', [{ type: 'text', text: 'tiny current turn 15' }]);
  // Jev contextSelect kept only the tiny latest user message (~50 tokens).
  const jevSelected15 = [s15latest];
  // Background summary compacts only the oldest pair (seq 1..2), leaving seq 3..4 (6,000+ tok) in WAL.
  runtime.store.appendReplacement(sess15Id, {
    startSeq: s15u1.seq,
    endSeq: s15a1.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: SUMMARY('JEV-NO-RESURRECT-15') }],
    key: 'compact-summary'
  });
  await kernelHost.runTurnWithRetries({
    sessionId: sess15Id,
    agent: runtime.store.getAgent(bot15.agentId),
    systemPrompt: 'sys',
    messages: jevSelected15,
    tools: []
  });
  const sentTokens15 = estimateMessageTokens(captured.messages);
  assert.ok(sentTokens15 < 1000, `WAL rebuild must preserve Jev omissions instead of inflating to ${sentTokens15} tokens`);
  assert.ok(captured.messages.some((m) => m.key === 'compact-summary' && textOf(m).includes('DECISION-JEV-NO-RESURRECT-15')));
  assert.equal(captured.messages.some((m) => textOf(m).includes('jev15-dropped-by-jev-3')), false);
});

test('delivery tightens an oversized summary to fit the selected tail [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 16. When a background compact-summary pushes a Jev-selected view over the send ceiling,
  //     forced compaction caps the summary against `fit - keptTailTokens` (or shrinks the existing summary)
  //     so the request fits and reaches the model adapter.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot16 = runtime.createBot({ name: 'Tight Tail Summary Fit Bot' });
  const sess16Id = runtime.openBot(bot16.id).sessionId;
  const s16u1 = runtime.store.appendMessage(sess16Id, 'user', [{ type: 'text', text: block('old-turn-16', 1200) }]);
  const s16a1 = runtime.store.appendMessage(sess16Id, 'assistant', [{ type: 'text', text: block('old-ans-16', 1200) }]);
  const s16latest = runtime.store.appendMessage(sess16Id, 'user', [{ type: 'text', text: block('large-latest-user-16', 5300) }]);
  // Jev kept only the large latest user turn (~5,300 tok, under 8,000-window ceiling ~5,998 tok).
  const jevSelected16 = [s16latest];
  // Background summary arrives with a bulky 1,150-token summary, pushing rebuild to ~6,450 > ~5,998.
  runtime.store.appendReplacement(sess16Id, {
    startSeq: s16u1.seq,
    endSeq: s16a1.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: block('BULKY-BG-SUMMARY-16', 1150) }],
    key: 'compact-summary'
  });
  await kernelHost.runTurnWithRetries({
    sessionId: sess16Id,
    agent: runtime.store.getAgent(bot16.agentId),
    systemPrompt: 'sys',
    messages: jevSelected16,
    tools: []
  });
  const sentTokens16 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model adapter must be invoked after tightening summary to fit kept tail');
  assert.ok(sentTokens16 <= budget.historyTokens, `tightened view (${sentTokens16}) must fit <= ${budget.historyTokens}`);
  assert.ok(captured.messages.some((m) => m.key === 'compact-summary'), 'tightened compact-summary remains present');
});

test('a reported upstream limit sets the fit target for the sole retry [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 17. When upstream reports an explicit smaller context limit (e.g. 16,384 vs local 65,536),
  //     overflow recovery learns that limit and compacts tightly enough to succeed on the very first retry.
  const dir17 = mkdtempSync(join(tmpdir(), 'bot-upstream-limit-'));
  let turns17 = 0;
  let retryTokens17 = 0;
  const rt17 = new RawAgentRuntime({
    repoRoot: dir17,
    stateDir: dir17,
    modelAdapter: {
      name: 'upstream-limit-mock',
      modelName: 'narrow-16k',
      contextWindow: 65_536,
      async runTurn(input) {
        turns17 += 1;
        const tok = estimateMessageTokens(input.messages);
        if (tok > 14_000) {
          throw new Error(`HTTP 400: This model's maximum context length is 16384 tokens. However, your messages resulted in ${tok} tokens.`);
        }
        retryTokens17 = tok;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'upstream-limit-recovered' }] };
      },
      async summarizeMessages() { return SUMMARY('NARROW-16K'); },
      async completeText() { return SUMMARY('NARROW-16K'); }
    }
  });
  t.after(async () => {
    await rt17.destroy();
    rmSync(dir17, { recursive: true, force: true });
  });
  const bot17 = rt17.createBot({ name: 'Upstream 16k Bot' });
  const sess17Id = rt17.openBot(bot17.id).sessionId;
  // Build ~28,000 tokens across 14 turns (2,000 tok each): under local 65,536 ceiling, over upstream 16,384 limit.
  appendDense(rt17.store, sess17Id, 14, 2000, 'wide-turn');
  rt17.store.appendMessage(sess17Id, 'user', [{ type: 'text', text: 'summarize and proceed' }]);
  const done17 = await rt17.runSession(sess17Id);
  assert.equal(done17.status, 'idle');
  assert.equal(turns17, 2, 'must recover on the very first overflow retry using the reported 16,384 limit');
  assert.ok(retryTokens17 > 0 && retryTokens17 <= 14_000, `retry tokens (${retryTokens17}) must be compacted under 16,384 limit`);
  assert.equal(getLatestAssistantText(rt17.store, sess17Id), 'upstream-limit-recovered');
});

test('a short summary stub and oversized tool prune commit together [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 18. Short summary stub + trailing oversized tool-output pruning complete atomically in ONE forced compaction pass.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot18 = runtime.createBot({ name: 'Atomic Stub Plus Prune Bot' });
  const sess18Id = runtime.openBot(bot18.id).sessionId;
  runtime.store.appendMessage(sess18Id, 'user', [{ type: 'text', text: block('older-u-18', 1000) }]);
  runtime.store.appendMessage(sess18Id, 'assistant', [{ type: 'text', text: block('older-a-18', 1000) }]);
  runtime.store.appendMessage(sess18Id, 'user', [{ type: 'text', text: block('big-tail-user-18', 5570) }]);
  runtime.store.appendMessage(sess18Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-18', name: 'bash', input: {} }]);
  runtime.store.appendMessage(sess18Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-18', name: 'bash', content: block('huge-tool-18', 2200), ok: true }]);
  await kernelHost.runTurnWithRetries({
    sessionId: sess18Id,
    agent: runtime.store.getAgent(bot18.agentId),
    systemPrompt: 'sys',
    messages: runtime.store.foldMessages(sess18Id),
    tools: []
  });
  const sentTokens18 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model must be invoked after atomic short-summary + tool prune');
  assert.ok(sentTokens18 <= budget.historyTokens, `combined stub+prune (${sentTokens18}) must fit <= ${budget.historyTokens}`);
  const sum18 = captured.messages.find((m) => m.key === 'compact-summary');
  assert.ok(sum18 && textOf(sum18).startsWith('[Earlier turns compacted; use history_search]'), 'must emit compact stub alongside atomic tool prune');
});

test('a failed summary shrinks the existing summary before the latest user [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 19. When an existing compact-summary was written BEFORE a new large user message (no raw prefix left)
  //     and the summarizer returns 503, forced compaction shrinks the existing compact-summary in place instead of failing.
  const dir19 = mkdtempSync(join(tmpdir(), 'bot-pre-summary-503-'));
  let sentMessages19 = [];
  const rt19 = new RawAgentRuntime({
    repoRoot: dir19,
    stateDir: dir19,
    modelAdapter: {
      name: 'pre-sum-503',
      contextWindow: 8_000,
      async runTurn(input) {
        sentMessages19 = input.messages;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok-19' }] };
      },
      async summarizeMessages() { throw new Error('503 Service Unavailable'); },
      async completeText() { throw new Error('503 Service Unavailable'); }
    }
  });
  t.after(async () => {
    await rt19.destroy();
    rmSync(dir19, { recursive: true, force: true });
  });
  const bot19 = rt19.createBot({ name: 'Pre-Summary 503 Bot' });
  const sess19Id = rt19.openBot(bot19.id).sessionId;
  const s19u1 = rt19.store.appendMessage(sess19Id, 'user', [{ type: 'text', text: 'old-19' }]);
  const s19a1 = rt19.store.appendMessage(sess19Id, 'assistant', [{ type: 'text', text: 'old-ans-19' }]);
  // Summary committed BEFORE the new large user message arrives (so fold is [compact-summary, latestUser]).
  rt19.store.appendReplacement(sess19Id, {
    startSeq: s19u1.seq,
    endSeq: s19a1.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: block('EXISTING-PRE-SUMMARY-19', 1200) }],
    key: 'compact-summary'
  });
  rt19.store.appendMessage(sess19Id, 'user', [{ type: 'text', text: block('new-large-user-19', 5300) }]);
  const budget19 = resolveBotWindowBudget(rt19.store, rt19.modelAdapter);
  const kh19 = bindTurnKernelHost(rt19);
  await kh19.runTurnWithRetries({
    sessionId: sess19Id,
    agent: rt19.store.getAgent(bot19.agentId),
    systemPrompt: 'sys',
    messages: rt19.store.foldMessages(sess19Id),
    tools: []
  });
  const sentTokens19 = estimateMessageTokens(sentMessages19);
  assert.ok(sentMessages19.length > 0, 'must shrink existing compact-summary in place even when summarizer returns 503');
  assert.ok(sentTokens19 <= budget19.historyTokens, `shrunk view (${sentTokens19}) must fit <= ${budget19.historyTokens}`);
  assert.ok(sentMessages19.some((m) => m.key === 'compact-summary'));
});

test('summary budgeting preserves the order of two closed tool waves [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 20. Two closed tool waves in the kept tail: summary budget must NOT count the unprunable middle
  //     tool wave as reclaimable, fitting the compact stub + strictly trailing tool prune in ONE pass.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot20 = runtime.createBot({ name: 'Two Tool Waves Tail Bot' });
  const sess20Id = runtime.openBot(bot20.id).sessionId;
  runtime.store.appendMessage(sess20Id, 'user', [{ type: 'text', text: block('older-u-20', 1000) }]);
  runtime.store.appendMessage(sess20Id, 'assistant', [{ type: 'text', text: block('older-a-20', 1000) }]);
  runtime.store.appendMessage(sess20Id, 'user', [{ type: 'text', text: block('tail-user-20', 3590) }]);
  runtime.store.appendMessage(sess20Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-20a', name: 'bash', input: {} }]);
  runtime.store.appendMessage(sess20Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-20a', name: 'bash', content: block('mid-tool-20a', 2000), ok: true }]);
  runtime.store.appendMessage(sess20Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-20b', name: 'bash', input: {} }]);
  runtime.store.appendMessage(sess20Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-20b', name: 'bash', content: block('tail-tool-20b', 2000), ok: true }]);
  await kernelHost.runTurnWithRetries({
    sessionId: sess20Id,
    agent: runtime.store.getAgent(bot20.agentId),
    systemPrompt: 'sys',
    messages: runtime.store.foldMessages(sess20Id),
    tools: []
  });
  const sentTokens20 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model must be invoked after single forced pass with two closed tool waves');
  assert.ok(sentTokens20 <= budget.historyTokens, `two-wave view (${sentTokens20}) must fit <= ${budget.historyTokens}`);
  const sum20 = captured.messages.find((m) => m.key === 'compact-summary');
  assert.ok(sum20, 'compact-summary must be emitted alongside order-preserving two-wave tool prune');
  const folded20 = runtime.store.foldMessages(sess20Id);
  assert.equal(checkNoOrphanToolResults(folded20).ok, true);
  const idx20aCall = folded20.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-20a'));
  const idx20aRes = folded20.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-20a'));
  const idx20bCall = folded20.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-20b'));
  const idx20bRes = folded20.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-20b'));
  assert.equal(idx20aRes, idx20aCall + 1, 'wave 1 tool_result must remain immediately after tc-20a');
  assert.equal(idx20bCall, idx20aRes + 1, 'wave 2 tool_call must remain immediately after wave 1 tool_result');
  assert.equal(idx20bRes, idx20bCall + 1, 'wave 2 tool_result must remain immediately after tc-20b');
});

test('prune-only recovery shrinks an existing summary without changing its span [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 21. Foreground forced compaction awaiting a failed (503) background summary enters pruneOnly,
  //     and MUST still shrink an existing compact-summary in place (preserving replaces_start..end) so overflow retry succeeds.
  const dir21 = mkdtempSync(join(tmpdir(), 'bot-bg503-pruneonly-'));
  let bgReject21;
  let bgEntered21Resolve;
  const bgEntered21 = new Promise((r) => { bgEntered21Resolve = r; });
  let sumCalls21 = 0;
  let runCalls21 = 0;
  let retryTokens21 = 0;
  const rt21 = new RawAgentRuntime({
    repoRoot: dir21,
    stateDir: dir21,
    modelAdapter: {
      name: 'bg503-pruneonly',
      contextWindow: 16_000,
      async runTurn(input) {
        runCalls21 += 1;
        const tok = estimateMessageTokens(input.messages);
        if (tok > 4_200) {
          throw new Error(`HTTP 400: maximum context length exceeded (${tok} tokens)`);
        }
        retryTokens21 = tok;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-after-bg-503' }] };
      },
      async summarizeMessages() {
        sumCalls21 += 1;
        bgEntered21Resolve?.();
        await new Promise((_, rej) => { bgReject21 = rej; });
        return '';
      },
      async completeText() {
        sumCalls21 += 1;
        bgEntered21Resolve?.();
        await new Promise((_, rej) => { bgReject21 = rej; });
        return '';
      }
    }
  });
  t.after(async () => {
    bgReject21?.(new Error('cleanup'));
    await rt21.destroy();
    rmSync(dir21, { recursive: true, force: true });
  });
  const bot21 = rt21.createBot({ name: 'Bg503 PruneOnly Shrink Bot' });
  const sess21Id = rt21.openBot(bot21.id).sessionId;
  const s21u1 = rt21.store.appendMessage(sess21Id, 'user', [{ type: 'text', text: 'old-u-21' }]);
  const s21a1 = rt21.store.appendMessage(sess21Id, 'assistant', [{ type: 'text', text: 'old-a-21' }]);
  rt21.store.appendReplacement(sess21Id, {
    startSeq: s21u1.seq,
    endSeq: s21a1.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: block('HUGE-EXISTING-SUMMARY-21', 1500) }],
    key: 'compact-summary'
  });
  // Add enough raw turns after the summary (> COMPACT_KEEP_RECENT = 24) so background summary genuinely
  // selects a closed prefix and invokes the summarizer, while total history sits above 50% (4,000) of 8,000.
  for (let i = 0; i < 14; i += 1) {
    rt21.store.appendMessage(sess21Id, 'user', [{ type: 'text', text: block(`mid-u-21-${i}`, 75) }]);
    rt21.store.appendMessage(sess21Id, 'assistant', [{ type: 'text', text: block(`mid-a-21-${i}`, 75) }]);
  }
  rt21.store.appendMessage(sess21Id, 'user', [{ type: 'text', text: block('cur-u-21', 1100) }]);
  rt21.modelAdapter.contextWindow = 8_000;
  const ctx21 = { session: rt21.store.getSession(sess21Id), agent: rt21.store.getAgent(bot21.agentId), repoRoot: dir21, stateDir: dir21 };
  const ch21 = compactFrom(rt21);
  scheduleBotSummary(ch21, ctx21);
  await bgEntered21;
  assert.equal(sumCalls21, 1, 'background summary must actually invoke the summarizer');
  // Trigger foreground forced compaction while bg summary is still in flight, then fail bg summary with 503.
  const forcedPromise21 = autoCompactForTurn(ch21, ctx21, { force: true, fitHistoryTokens: 3_650 });
  bgReject21(new Error('503 Service Unavailable'));
  const forcedRes21 = await forcedPromise21;
  assert.ok(forcedRes21.replaced, 'pruneOnly fallback after bg 503 must shrink existing compact-summary in place');
  assert.equal(sumCalls21, 1, 'pruneOnly path must not repeat the failed 503 summarizer call');
  const shrunkRow21 = rt21.store.db
    .prepare("SELECT replaces_start, replaces_end FROM session_messages WHERE session_id = ? AND key = 'compact-summary' ORDER BY seq DESC LIMIT 1")
    .get(sess21Id);
  assert.equal(shrunkRow21?.replaces_start, s21u1.seq, 'in-place shrink must preserve replaces_start');
  assert.equal(shrunkRow21?.replaces_end, s21a1.seq, 'in-place shrink must preserve replaces_end');
  const afterFold21 = rt21.store.foldMessages(sess21Id);
  assert.ok(estimateMessageTokens(afterFold21) <= 3_650, `shrunk fold (${estimateMessageTokens(afterFold21)}) must fit <= 3650`);
  // Verify the shrunk history delivers cleanly through kernelHost without overflowing upstream 4,200 limit.
  const kh21 = bindTurnKernelHost(rt21);
  await kh21.runTurnWithRetries({
    sessionId: sess21Id,
    agent: rt21.store.getAgent(bot21.agentId),
    systemPrompt: 'sys',
    messages: afterFold21,
    tools: []
  });
  assert.equal(runCalls21, 1);
  assert.ok(retryTokens21 > 0 && retryTokens21 <= 4_200, `delivered tokens (${retryTokens21}) must stay <= 4200`);
});

test('delivery counts the memory appendix after Jev drops old WAL rows [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 22. Jev-dropped old WAL rows must NOT cancel out turn-local overhead (e.g. a 200-token memory appendix
  //     attached to the latest user message); forced compaction reserves that overhead so the first send succeeds.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot22 = runtime.createBot({ name: 'Jev Plus Turn-Local Appendix Bot' });
  const sess22Id = runtime.openBot(bot22.id).sessionId;
  const dropped22 = runtime.store.appendMessage(sess22Id, 'user', [{ type: 'text', text: block('jev-dropped-22', 1200) }]);
  runtime.store.appendMessage(sess22Id, 'assistant', [{ type: 'text', text: block('older-a-22', 1200) }]);
  const tailU22 = runtime.store.appendMessage(sess22Id, 'user', [{ type: 'text', text: block('tail-user-22', 5520) }]);
  // Jev drops `dropped22` (-1200 tok) while TurnKernel attaches a 200-token turn-local appendix onto `tailU22` (+200 tok).
  const jevWithAppendix22 = runtime.store
    .foldMessages(sess22Id)
    .filter((m) => m.id !== dropped22.id)
    .map((m) =>
      m.id === tailU22.id
        ? { ...m, parts: [...m.parts, { type: 'text', text: block('turn-local-memory-appendix-22', 200) }] }
        : m
    );
  await kernelHost.runTurnWithRetries({
    sessionId: sess22Id,
    agent: runtime.store.getAgent(bot22.agentId),
    systemPrompt: 'sys',
    messages: jevWithAppendix22,
    tools: []
  });
  const sentTokens22 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model adapter must be called on first attempt with 200-token appendix preserved');
  assert.ok(sentTokens22 <= budget.historyTokens, `sent view with appendix (${sentTokens22}) must fit <= ${budget.historyTokens}`);
  assert.ok(
    captured.messages.some((m) => m.id === tailU22.id && textOf(m).includes('turn-local-memory-appendix-22')),
    'turn-local appendix on latest user turn must survive rebuild'
  );
});

test('a tool schema change during a failed background summary still deduplicates failure [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 23. Changing ONLY toolSchemaTokens while awaiting a 503 background summary must STILL trigger pruneOnly
  //     (no duplicate 503 summarizer call) and shrink the existing compact-summary in place.
  const dir23 = mkdtempSync(join(tmpdir(), 'bot-schema-change-503-'));
  let bgReject23;
  let bgEntered23Resolve;
  const bgEntered23 = new Promise((r) => { bgEntered23Resolve = r; });
  let sumCalls23 = 0;
  const rt23 = new RawAgentRuntime({
    repoRoot: dir23,
    stateDir: dir23,
    modelAdapter: {
      name: 'schema-change-503',
      modelName: 'same-model',
      contextWindow: 8_000,
      async runTurn() { return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok-23' }] }; },
      async summarizeMessages() {
        sumCalls23 += 1;
        bgEntered23Resolve?.();
        await new Promise((_, rej) => { bgReject23 = rej; });
        return '';
      },
      async completeText() {
        sumCalls23 += 1;
        bgEntered23Resolve?.();
        await new Promise((_, rej) => { bgReject23 = rej; });
        return '';
      }
    }
  });
  t.after(async () => {
    bgReject23?.(new Error('cleanup'));
    await rt23.destroy();
    rmSync(dir23, { recursive: true, force: true });
  });
  const bot23 = rt23.createBot({ name: 'Schema Change 503 Bot' });
  const sess23Id = rt23.openBot(bot23.id).sessionId;
  // Seed two summary rounds (round 1 replaces 1..13, round 2 replaces 14..29) so we ALSO verify AC-4 cumulative pointer survival!
  const seqs23 = [];
  for (let i = 0; i < 14; i += 1) {
    seqs23.push(rt23.store.appendMessage(sess23Id, i % 2 === 0 ? 'user' : 'assistant', [{ type: 'text', text: `r1-${i}` }]).seq);
  }
  rt23.store.appendReplacement(sess23Id, {
    startSeq: seqs23[0],
    endSeq: seqs23[12],
    role: 'assistant',
    parts: [{ type: 'text', text: 'round-1 summary' }],
    key: 'compact-summary'
  });
  const r2Start = seqs23[13];
  let r2End = r2Start;
  for (let i = 0; i < 15; i += 1) {
    r2End = rt23.store.appendMessage(sess23Id, i % 2 === 0 ? 'assistant' : 'user', [{ type: 'text', text: `r2-${i}` }]).seq;
  }
  const r2Footer = `History source: retained original messages ${seqs23[0]}-${r2End}. Use history_search with session_id=${JSON.stringify(sess23Id)} and relevant keywords, then history_read with the returned ref. Direct read: history_read(${JSON.stringify({ session_id: sess23Id, seq: seqs23[0] })}).`;
  rt23.store.appendReplacement(sess23Id, {
    startSeq: r2Start,
    endSeq: r2End,
    role: 'assistant',
    parts: [{ type: 'text', text: `${block('ROUND2-HUGE-SUMMARY', 1800)}\n\n${r2Footer}` }],
    key: 'compact-summary'
  });
  for (let i = 0; i < 14; i += 1) {
    rt23.store.appendMessage(sess23Id, 'user', [{ type: 'text', text: block(`after-u-23-${i}`, 60) }]);
    rt23.store.appendMessage(sess23Id, 'assistant', [{ type: 'text', text: block(`after-a-23-${i}`, 60) }]);
  }
  rt23.store.appendMessage(sess23Id, 'user', [{ type: 'text', text: block('cur-u-23', 1000) }]);
  rt23.turnShapeBySession.set(sess23Id, { systemPromptChars: 100, toolCount: 2, toolSchemaTokens: 300 });
  const ctx23 = { session: rt23.store.getSession(sess23Id), agent: rt23.store.getAgent(bot23.agentId), repoRoot: dir23, stateDir: dir23 };
  const ch23 = compactFrom(rt23);
  scheduleBotSummary(ch23, ctx23);
  await bgEntered23;
  assert.equal(sumCalls23, 1);
  // Mutate ONLY toolSchemaTokens (300 -> 460) while WAL & adapter remain identical.
  rt23.turnShapeBySession.set(sess23Id, { systemPromptChars: 100, toolCount: 3, toolSchemaTokens: 460 });
  const forcedPromise23 = autoCompactForTurn(ch23, ctx23, { force: true, fitHistoryTokens: 3_750 });
  bgReject23(new Error('503 Service Unavailable'));
  const forcedRes23 = await forcedPromise23;
  assert.ok(forcedRes23.replaced, 'in-place shrink must run after schema-changed 503 bg summary');
  assert.equal(sumCalls23, 1, 'toolSchemaTokens change alone must NOT cause a duplicate 503 summarizer call');
  const shrunkFold23 = rt23.store.foldMessages(sess23Id);
  assert.ok(estimateMessageTokens(shrunkFold23) <= 3_750, `shrunk fold (${estimateMessageTokens(shrunkFold23)}) must fit <= 3750`);
  const shrunkSummary23 = shrunkFold23.find((m) => m.key === 'compact-summary');
  const shrunkText23 = textOf(shrunkSummary23);
  assert.ok(
    shrunkText23.includes(`History source: retained original messages ${seqs23[0]}-${r2End}.`),
    `shrunk round-2 summary must preserve cumulative source pointer ${seqs23[0]}-${r2End}, got: ${shrunkText23.slice(-260)}`
  );
  const shrunkRow23 = rt23.store.db
    .prepare("SELECT replaces_start, replaces_end FROM session_messages WHERE session_id = ? AND key = 'compact-summary' ORDER BY seq DESC LIMIT 1")
    .get(sess23Id);
  assert.equal(shrunkRow23?.replaces_start, r2Start, 'shrunk round-2 summary must preserve replaces_start');
  assert.equal(shrunkRow23?.replaces_end, r2End, 'shrunk round-2 summary must preserve replaces_end');
});

test('pruning the first of two tool waves keeps the latest user and second wave intact [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 24. Two consecutive closed tool waves after the latest user turn where wave 1 has a huge output (~2,500 tok)
  //     and wave 2 has a short output (~50 tok), plus a short older prefix (~40 tok) totaling > 5,998 tok:
  //     in-place order-preserving pruning shortens wave 1, keeps latest user + both paired waves, and invokes model on first try.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot24 = runtime.createBot({ name: 'Wave1 Huge Wave2 Short Bot' });
  const sess24Id = runtime.openBot(bot24.id).sessionId;
  runtime.store.appendMessage(sess24Id, 'user', [{ type: 'text', text: 'short-old-u-24' }]);
  runtime.store.appendMessage(sess24Id, 'assistant', [{ type: 'text', text: 'short-old-a-24' }]);
  const latestU24 = runtime.store.appendMessage(sess24Id, 'user', [{ type: 'text', text: block('latest-user-24', 3600) }]);
  runtime.store.appendMessage(sess24Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-24a', name: 'bash', input: {} }]);
  runtime.store.appendMessage(sess24Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-24a', name: 'bash', content: block('huge-wave1-out-24', 2500), ok: true }]);
  runtime.store.appendMessage(sess24Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-24b', name: 'read_file', input: {} }]);
  runtime.store.appendMessage(sess24Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-24b', name: 'read_file', content: 'short-wave2-result-24', ok: true }]);
  await kernelHost.runTurnWithRetries({
    sessionId: sess24Id,
    agent: runtime.store.getAgent(bot24.agentId),
    systemPrompt: 'sys',
    messages: runtime.store.foldMessages(sess24Id),
    tools: []
  });
  const sentTokens24 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model adapter must be invoked after pruning wave 1 huge tool result');
  assert.ok(sentTokens24 <= budget.historyTokens, `pruned wave-1 view (${sentTokens24}) must fit <= ${budget.historyTokens}`);
  assert.ok(captured.messages.some((m) => m.id === latestU24.id), 'latest user message must stay intact with its original id');
  const folded24 = runtime.store.foldMessages(sess24Id);
  assert.equal(checkNoOrphanToolResults(folded24).ok, true);
  assert.equal(isToolWaveOpen(folded24), false);
  const idx24aCall = folded24.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-24a'));
  const idx24aRes = folded24.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-24a'));
  const idx24bCall = folded24.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-24b'));
  const idx24bRes = folded24.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-24b'));
  assert.equal(idx24aRes, idx24aCall + 1, 'wave 1 pruned result must remain contiguous with tc-24a');
  assert.equal(idx24bCall, idx24aRes + 1, 'wave 2 call must remain contiguous after wave 1 result');
  assert.equal(idx24bRes, idx24bCall + 1, 'wave 2 short result must remain contiguous with tc-24b');
  // Verify raw append-only history_search is NOT polluted with duplicate tc-24b/tr-24b rows.
  const rawWave2Rows = runtime.store.db
    .prepare("SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ? AND (surface_op IS NULL OR surface_op = 'append') AND parts_json LIKE '%short-wave2-result-24%'")
    .get(sess24Id);
  assert.equal(rawWave2Rows?.n, 1, 're-seated wave 2 must use replace/hide ops, never duplicating raw append rows');
});

test('single-turn history prunes a closed tool wave in place when pruning fits [AC:bot-infinite-stream#AC-1]', async (t) => {
  // 25. Single-turn session (NO older messages before the latest user turn) with two consecutive closed tool waves
  //     (wave 1 huge ~2,500 tok + wave 2 short ~50 tok, total ~6,176 tok > 5,998):
  //     forced compaction must prune wave 1 in place rather than summarizing wave 1 away, preserving latest user
  //     and BOTH paired tool waves intact.
  const { runtime, captured } = capturingRuntime(t);
  const kernelHost = bindTurnKernelHost(runtime);
  const budget = resolveBotWindowBudget(runtime.store, runtime.modelAdapter);
  const bot25 = runtime.createBot({ name: 'Single Turn Two Waves Bot' });
  const sess25Id = runtime.openBot(bot25.id).sessionId;
  const latestU25 = runtime.store.appendMessage(sess25Id, 'user', [{ type: 'text', text: block('only-user-25', 3600) }]);
  runtime.store.appendMessage(sess25Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-25a', name: 'bash', input: {} }]);
  runtime.store.appendMessage(sess25Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-25a', name: 'bash', content: block('huge-wave1-out-25', 2500), ok: true }]);
  runtime.store.appendMessage(sess25Id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-25b', name: 'read_file', input: {} }]);
  runtime.store.appendMessage(sess25Id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-25b', name: 'read_file', content: 'short-wave2-result-25', ok: true }]);
  await kernelHost.runTurnWithRetries({
    sessionId: sess25Id,
    agent: runtime.store.getAgent(bot25.agentId),
    systemPrompt: 'sys',
    messages: runtime.store.foldMessages(sess25Id),
    tools: []
  });
  const sentTokens25 = estimateMessageTokens(captured.messages);
  assert.ok(captured.messages.length > 0, 'model adapter must be invoked on first try after in-place wave 1 prune');
  assert.ok(sentTokens25 <= budget.historyTokens, `pruned single-turn view (${sentTokens25}) must fit <= ${budget.historyTokens}`);
  assert.ok(captured.messages.some((m) => m.id === latestU25.id), 'latest user message must stay intact');
  assert.equal(captured.messages.some((m) => m.key === 'compact-summary'), false, 'must NOT summarize away active-turn wave 1 when pruning fits');
  const folded25 = runtime.store.foldMessages(sess25Id);
  assert.equal(checkNoOrphanToolResults(folded25).ok, true);
  assert.equal(isToolWaveOpen(folded25), false);
  const idx25aCall = folded25.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-25a'));
  const idx25aRes = folded25.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-25a'));
  const idx25bCall = folded25.findIndex((m) => m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-25b'));
  const idx25bRes = folded25.findIndex((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-25b'));
  assert.ok(idx25aCall > 0, 'wave 1 tool_call must remain present');
  assert.equal(idx25aRes, idx25aCall + 1, 'wave 1 pruned result must remain contiguous with tc-25a');
  assert.equal(idx25bCall, idx25aRes + 1, 'wave 2 call must remain contiguous after wave 1 result');
  assert.equal(idx25bRes, idx25bCall + 1, 'wave 2 short result must remain contiguous with tc-25b');
});

test('undocumented overflow compacts closed tool waves within a single turn [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 26. [AC:bot-infinite-stream-compaction#AC-2] Single-turn session with two closed tool waves where
  //     pruning tool outputs alone STILL leaves the view over `effectiveFit` (75% of ~10,300 = ~7,725) and upstream's 6,000-token limit:
  //     a SINGLE overflow compaction pass must prune AND fall through to summarize Wave 1 so the single retry succeeds.
  let attempts26 = 0;
  let lastAcceptedTokens26 = 0;
  const rt26 = makeRuntime({
    name: 'undoc-6k-single-turn',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts26 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens26 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-26' }] };
    },
    async completeText() {
      return SUMMARY('wave1-fallback-26');
    }
  });
  t.after(() => rt26.destroy());
  const bot26 = rt26.createBot({ name: 'Single Turn Prune+Summary Fallback Bot 26' });
  const sess26Id = rt26.openBot(bot26.id).sessionId;
  rt26.store.appendMessage(sess26Id, 'user', [{ type: 'text', text: block('single-turn-user-26', 1400) }]);
  rt26.store.appendMessage(sess26Id, 'assistant', [
    { type: 'text', text: block('wave1-assistant-26', 4000) },
    { type: 'tool_call', toolCallId: 'tc-26a', name: 'bash', input: {} }
  ]);
  rt26.store.appendMessage(sess26Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-26a', name: 'bash', content: block('wave1-result-26', 1200), ok: true }
  ]);
  rt26.store.appendMessage(sess26Id, 'assistant', [
    { type: 'text', text: block('wave2-assistant-26', 2400) },
    { type: 'tool_call', toolCallId: 'tc-26b', name: 'read_file', input: {} }
  ]);
  rt26.store.appendMessage(sess26Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-26b', name: 'read_file', content: block('wave2-result-26', 1200), ok: true }
  ]);
  const done26 = await rt26.runSession(sess26Id);
  assert.equal(done26.status, 'idle', 'single overflow retry must succeed after prune+summary fallback');
  assert.equal(attempts26, 2, 'must recover on the very first retry without failing');
  assert.ok(lastAcceptedTokens26 > 0 && lastAcceptedTokens26 <= 6_000, `retry tokens (${lastAcceptedTokens26}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt26.store, sess26Id), 'recovered-26');
  const folded26 = rt26.store.foldMessages(sess26Id);
  assert.equal(checkNoOrphanToolResults(folded26).ok, true);
  assert.equal(isToolWaveOpen(folded26), false);
});

test('a tight stub points to the earliest compacted sequence [AC:bot-infinite-stream#AC-4]', async (t) => {
  // 27. [AC:bot-infinite-stream-compaction#AC-4] Multi-round compaction entering the tight short-summary branch
  //     (room < HISTORICAL_SUMMARY_NOTICE.length but >= shortSource.length) must preserve cumulative earliest seq 1.
  const { runtime } = capturingRuntime(t);
  const bot27 = runtime.createBot({ name: 'Tight Short Stub Pointer Bot 27' });
  const sess27Id = runtime.openBot(bot27.id).sessionId;
  // Round 1: compact original seq 1-2 into a compact-summary.
  runtime.store.appendMessage(sess27Id, 'user', [{ type: 'text', text: 'origin-seq-1' }]);
  runtime.store.appendMessage(sess27Id, 'assistant', [{ type: 'text', text: 'origin-seq-2' }]);
  runtime.store.appendMessage(sess27Id, 'user', [{ type: 'text', text: block('round2-old-u', 400) }]);
  runtime.store.appendMessage(sess27Id, 'assistant', [{ type: 'text', text: block('round2-old-a', 400) }]);
  const compactHost27 = compactFrom(runtime);
  const ctx27 = { session: runtime.store.getSession(sess27Id), agent: runtime.store.getAgent(bot27.agentId) };
  await autoCompactSession(compactHost27, ctx27, { force: true, keepRecent: 2 });
  // Append a huge latest user message so Round 2 has ~25 tokens left for the compact-summary (entering the short-stub branch).
  runtime.store.appendMessage(sess27Id, 'user', [{ type: 'text', text: block('tight-tail-u-27', 5800) }]);
  const res27 = await autoCompactSession(compactHost27, ctx27, {
    force: true,
    fitHistoryTokens: 5_840,
    keepRecent: 1
  });
  assert.ok(res27.replaced, 'round 2 tight compaction must commit replacement');
  const folded27 = runtime.store.foldMessages(sess27Id);
  const view27 = await compactHost27.prepareMessagesForModel(runtime.store.getSession(sess27Id), folded27);
  assert.ok(estimateMessageTokens(view27) <= 5_840, `round 2 tight view (${estimateMessageTokens(view27)}) must fit <= 5840`);
  const summary27 = folded27.find((m) => m.key === 'compact-summary');
  assert.ok(summary27, 'round 2 compact-summary must exist');
  const summaryText27 = textOf(summary27);
  assert.match(
    summaryText27,
    /History source: retained original messages 1-\d+\./,
    `tight short summary must retain cumulative earliest seq 1, got: ${summaryText27}`
  );
});

test('a prior summary allows current-turn summarization after pruning misses fit [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 28. [AC:bot-infinite-stream-compaction#AC-2] Prior compact-summary sitting before latestUser must NOT
  //     prevent pickCompactRange / compactCanonicalBot from summarizing Wave 1 after in-place pruning still exceeds fit.
  let attempts28 = 0;
  let lastAcceptedTokens28 = 0;
  const rt28 = makeRuntime({
    name: 'undoc-6k-prior-summary-waves',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts28 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens28 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-28' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-28');
    }
  });
  t.after(() => rt28.destroy());
  const bot28 = rt28.createBot({ name: 'Prior Summary Two Waves Bot 28' });
  const sess28Id = rt28.openBot(bot28.id).sessionId;
  // Seed an existing rolling compact-summary before the current turn.
  rt28.store.appendMessage(sess28Id, 'user', [{ type: 'text', text: 'old-u-1' }]);
  rt28.store.appendMessage(sess28Id, 'assistant', [{ type: 'text', text: 'old-a-2' }]);
  rt28.store.appendMessage(sess28Id, 'user', [{ type: 'text', text: block('current-user-28', 1400) }]);
  const compactHost28 = compactFrom(rt28);
  await autoCompactSession(
    compactHost28,
    { session: rt28.store.getSession(sess28Id), agent: rt28.store.getAgent(bot28.agentId) },
    { force: true, keepRecent: 1 }
  );
  rt28.store.appendMessage(sess28Id, 'assistant', [
    { type: 'text', text: block('wave1-assistant-28', 4000) },
    { type: 'tool_call', toolCallId: 'tc-28a', name: 'bash', input: {} }
  ]);
  rt28.store.appendMessage(sess28Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-28a', name: 'bash', content: block('wave1-result-28', 1200), ok: true }
  ]);
  rt28.store.appendMessage(sess28Id, 'assistant', [
    { type: 'text', text: block('wave2-assistant-28', 2400) },
    { type: 'tool_call', toolCallId: 'tc-28b', name: 'read_file', input: {} }
  ]);
  rt28.store.appendMessage(sess28Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-28b', name: 'read_file', content: block('wave2-result-28', 1200), ok: true }
  ]);
  const done28 = await rt28.runSession(sess28Id);
  assert.equal(done28.status, 'idle', 'single retry must succeed even when a prior compact-summary sits before latest user');
  assert.equal(attempts28, 2);
  assert.ok(lastAcceptedTokens28 > 0 && lastAcceptedTokens28 <= 6_000, `retry tokens (${lastAcceptedTokens28}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt28.store, sess28Id), 'recovered-28');
  const folded28 = rt28.store.foldMessages(sess28Id);
  assert.equal(checkNoOrphanToolResults(folded28).ok, true);
  assert.equal(isToolWaveOpen(folded28), false);
  const activeSummaries28 = folded28.filter((m) => m.key === 'compact-summary');
  assert.equal(activeSummaries28.length, 1, 'must retain strictly one active rolled-up compact-summary');
  assert.match(textOf(activeSummaries28[0]), /History source: retained original messages 1-\d+\./);
});

test('a mid-tight summary retains its cumulative history pointer [AC:bot-infinite-stream#AC-4]', async (t) => {
  // 29. [AC:bot-infinite-stream-compaction#AC-4] Mid-tight budget (~392 chars, between HISTORICAL_SUMMARY_NOTICE.length=352
  //     and 352 + shortSource.length + 18) must NOT let the 352-char notice squeeze out the cumulative seq 1 pointer.
  const { runtime } = capturingRuntime(t);
  const bot29 = runtime.createBot({ name: 'Mid Tight Pointer Bot 29' });
  const sess29Id = runtime.openBot(bot29.id).sessionId;
  runtime.store.appendMessage(sess29Id, 'user', [{ type: 'text', text: 'origin-29-1' }]);
  runtime.store.appendMessage(sess29Id, 'assistant', [{ type: 'text', text: 'origin-29-2' }]);
  runtime.store.appendMessage(sess29Id, 'user', [{ type: 'text', text: block('round2-old-u-29', 400) }]);
  runtime.store.appendMessage(sess29Id, 'assistant', [{ type: 'text', text: block('round2-old-a-29', 400) }]);
  const compactHost29 = compactFrom(runtime);
  const ctx29 = { session: runtime.store.getSession(sess29Id), agent: runtime.store.getAgent(bot29.agentId) };
  await autoCompactSession(compactHost29, ctx29, { force: true, keepRecent: 2 });
  runtime.store.appendMessage(sess29Id, 'user', [{ type: 'text', text: block('mid-tight-tail-29', 5800) }]);
  const res29 = await autoCompactSession(compactHost29, ctx29, {
    force: true,
    fitHistoryTokens: 5_906,
    keepRecent: 1
  });
  assert.ok(res29.replaced, 'round 2 mid-tight compaction must commit replacement');
  const folded29 = runtime.store.foldMessages(sess29Id);
  const view29 = await compactHost29.prepareMessagesForModel(runtime.store.getSession(sess29Id), folded29);
  assert.ok(estimateMessageTokens(view29) <= 5_906, `round 2 mid-tight view (${estimateMessageTokens(view29)}) must fit <= 5906`);
  const summary29 = folded29.find((m) => m.key === 'compact-summary');
  assert.ok(summary29, 'round 2 compact-summary must exist');
  const summaryText29 = textOf(summary29);
  assert.match(
    summaryText29,
    /History source: retained original messages 1-\d+\./,
    `mid-tight (~392 chars) summary must retain cumulative earliest seq 1, got: ${summaryText29}`
  );
});

test('overflow can summarize a raw turn alongside an existing summary [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 30. [AC:bot-infinite-stream-compaction#AC-2] Prior compact-summary PLUS an uncompacted user/assistant turn
  //     sitting before latestUser + two closed tool waves exceeding upstream's undocumented 6,000-token ceiling:
  //     a SINGLE overflow compaction call must compact the pre-user prefix AND continue onto Wave 1 so the single retry succeeds.
  let attempts30 = 0;
  let lastAcceptedTokens30 = 0;
  const rt30 = makeRuntime({
    name: 'undoc-6k-prior-summary-plus-turn-waves',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts30 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens30 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-30' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-30');
    }
  });
  t.after(() => rt30.destroy());
  const bot30 = rt30.createBot({ name: 'Prior Summary Plus Uncompacted Turn Bot 30' });
  const sess30Id = rt30.openBot(bot30.id).sessionId;
  rt30.store.appendMessage(sess30Id, 'user', [{ type: 'text', text: 'old-u-30-1' }]);
  rt30.store.appendMessage(sess30Id, 'assistant', [{ type: 'text', text: 'old-a-30-2' }]);
  rt30.store.appendMessage(sess30Id, 'user', [{ type: 'text', text: 'kept-prev-u-30-3' }]);
  rt30.store.appendMessage(sess30Id, 'assistant', [{ type: 'text', text: 'kept-prev-a-30-4' }]);
  const compactHost30 = compactFrom(rt30);
  await autoCompactSession(
    compactHost30,
    { session: rt30.store.getSession(sess30Id), agent: rt30.store.getAgent(bot30.agentId) },
    { force: true, keepRecent: 2 }
  );
  rt30.store.appendMessage(sess30Id, 'user', [{ type: 'text', text: block('current-user-30', 1400) }]);
  rt30.store.appendMessage(sess30Id, 'assistant', [
    { type: 'text', text: block('wave1-assistant-30', 4000) },
    { type: 'tool_call', toolCallId: 'tc-30a', name: 'bash', input: {} }
  ]);
  rt30.store.appendMessage(sess30Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-30a', name: 'bash', content: block('wave1-result-30', 1200), ok: true }
  ]);
  rt30.store.appendMessage(sess30Id, 'assistant', [
    { type: 'text', text: block('wave2-assistant-30', 2400) },
    { type: 'tool_call', toolCallId: 'tc-30b', name: 'read_file', input: {} }
  ]);
  rt30.store.appendMessage(sess30Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-30b', name: 'read_file', content: block('wave2-result-30', 1200), ok: true }
  ]);
  const done30 = await rt30.runSession(sess30Id);
  assert.equal(done30.status, 'idle', 'single retry must succeed when uncompacted turn sits between prior summary and latest user');
  assert.equal(attempts30, 2);
  assert.ok(lastAcceptedTokens30 > 0 && lastAcceptedTokens30 <= 6_000, `retry tokens (${lastAcceptedTokens30}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt30.store, sess30Id), 'recovered-30');
  const folded30 = rt30.store.foldMessages(sess30Id);
  assert.equal(checkNoOrphanToolResults(folded30).ok, true);
  assert.equal(isToolWaveOpen(folded30), false);
  const activeSummaries30 = folded30.filter((m) => m.key === 'compact-summary');
  assert.equal(activeSummaries30.length, 1, 'must retain strictly one active rolled-up compact-summary');
  assert.match(textOf(activeSummaries30[0]), /History source: retained original messages 1-\d+\./);
});

test('two-pass recovery fits a prefix and current-turn tool waves [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 31. [AC:bot-infinite-stream-compaction#AC-2] Large tool outputs (2,400 tok each, total ~12,648 tok)
  //     with undocumented 6,000-token upstream ceiling: undocumented overflow fit must target <= 50% of
  //     rejected prompt AND <= 75% of post-prune prompt so Pass 2 still triggers and recovers on single retry.
  let attempts31 = 0;
  let lastAcceptedTokens31 = 0;
  const rt31 = makeRuntime({
    name: 'undoc-6k-big-tool-outputs-31',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts31 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens31 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-31' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-31');
    }
  });
  t.after(() => rt31.destroy());
  const bot31 = rt31.createBot({ name: 'Big Tool Outputs Undoc Limit Bot 31' });
  const sess31Id = rt31.openBot(bot31.id).sessionId;
  rt31.store.appendMessage(sess31Id, 'user', [{ type: 'text', text: 'old-u-31-1' }]);
  rt31.store.appendMessage(sess31Id, 'assistant', [{ type: 'text', text: 'old-a-31-2' }]);
  rt31.store.appendMessage(sess31Id, 'user', [{ type: 'text', text: 'kept-prev-u-31-3' }]);
  rt31.store.appendMessage(sess31Id, 'assistant', [{ type: 'text', text: 'kept-prev-a-31-4' }]);
  const compactHost31 = compactFrom(rt31);
  await autoCompactSession(
    compactHost31,
    { session: rt31.store.getSession(sess31Id), agent: rt31.store.getAgent(bot31.agentId) },
    { force: true, keepRecent: 2 }
  );
  rt31.store.appendMessage(sess31Id, 'user', [{ type: 'text', text: block('current-user-31', 1400) }]);
  rt31.store.appendMessage(sess31Id, 'assistant', [
    { type: 'text', text: block('wave1-assistant-31', 4000) },
    { type: 'tool_call', toolCallId: 'tc-31a', name: 'bash', input: {} }
  ]);
  rt31.store.appendMessage(sess31Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-31a', name: 'bash', content: block('wave1-result-31', 2400), ok: true }
  ]);
  rt31.store.appendMessage(sess31Id, 'assistant', [
    { type: 'text', text: block('wave2-assistant-31', 2400) },
    { type: 'tool_call', toolCallId: 'tc-31b', name: 'read_file', input: {} }
  ]);
  rt31.store.appendMessage(sess31Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-31b', name: 'read_file', content: block('wave2-result-31', 2400), ok: true }
  ]);
  const done31 = await rt31.runSession(sess31Id);
  assert.equal(done31.status, 'idle', 'single retry must succeed even when big tool outputs inflate initial tokens');
  assert.equal(attempts31, 2);
  assert.ok(lastAcceptedTokens31 > 0 && lastAcceptedTokens31 <= 6_000, `retry tokens (${lastAcceptedTokens31}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt31.store, sess31Id), 'recovered-31');
  const folded31 = rt31.store.foldMessages(sess31Id);
  assert.equal(checkNoOrphanToolResults(folded31).ok, true);
  assert.equal(isToolWaveOpen(folded31), false);
  const activeSummaries31 = folded31.filter((m) => m.key === 'compact-summary');
  assert.equal(activeSummaries31.length, 1, 'must retain strictly one active rolled-up compact-summary');
  assert.match(textOf(activeSummaries31[0]), /History source: retained original messages 1-\d+\./);
});

test('a large pre-user turn still triggers a second compaction pass on undocumented overflow [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 32. [AC:bot-infinite-stream-compaction#AC-2] Even with a large kept pre-user turn inflating initial prompt
  //     to ~14,700 tokens (> 2x the undocumented 6,000-token ceiling), undocumented upstream overflow must
  //     ALWAYS continue into Pass 2 to compact Wave 1 down to the minimal closed view (<= 6,000) on single retry.
  let attempts32 = 0;
  let lastAcceptedTokens32 = 0;
  const rt32 = makeRuntime({
    name: 'undoc-6k-large-prefix-waves-32',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts32 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens32 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-32' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-32');
    }
  });
  t.after(() => rt32.destroy());
  const bot32 = rt32.createBot({ name: 'Large Prefix Plus Two Waves Undoc Limit Bot 32' });
  const sess32Id = rt32.openBot(bot32.id).sessionId;
  rt32.store.appendMessage(sess32Id, 'user', [{ type: 'text', text: 'old-u-32-1' }]);
  rt32.store.appendMessage(sess32Id, 'assistant', [{ type: 'text', text: 'old-a-32-2' }]);
  rt32.store.appendMessage(sess32Id, 'user', [{ type: 'text', text: block('kept-big-prev-u-32-3', 1000) }]);
  rt32.store.appendMessage(sess32Id, 'assistant', [{ type: 'text', text: block('kept-big-prev-a-32-4', 1000) }]);
  const compactHost32 = compactFrom(rt32);
  await autoCompactSession(
    compactHost32,
    { session: rt32.store.getSession(sess32Id), agent: rt32.store.getAgent(bot32.agentId) },
    { force: true, keepRecent: 2 }
  );
  rt32.store.appendMessage(sess32Id, 'user', [{ type: 'text', text: block('current-user-32', 1400) }]);
  rt32.store.appendMessage(sess32Id, 'assistant', [
    { type: 'text', text: block('wave1-assistant-32', 4000) },
    { type: 'tool_call', toolCallId: 'tc-32a', name: 'bash', input: {} }
  ]);
  rt32.store.appendMessage(sess32Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-32a', name: 'bash', content: block('wave1-result-32', 2400), ok: true }
  ]);
  rt32.store.appendMessage(sess32Id, 'assistant', [
    { type: 'text', text: block('wave2-assistant-32', 2400) },
    { type: 'tool_call', toolCallId: 'tc-32b', name: 'read_file', input: {} }
  ]);
  rt32.store.appendMessage(sess32Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-32b', name: 'read_file', content: block('wave2-result-32', 2400), ok: true }
  ]);
  const done32 = await rt32.runSession(sess32Id);
  assert.equal(done32.status, 'idle', 'single retry must succeed even when large pre-user turn + big tool outputs push prompt to ~14.7k');
  assert.equal(attempts32, 2);
  assert.ok(lastAcceptedTokens32 > 0 && lastAcceptedTokens32 <= 6_000, `retry tokens (${lastAcceptedTokens32}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt32.store, sess32Id), 'recovered-32');
  const folded32 = rt32.store.foldMessages(sess32Id);
  assert.equal(checkNoOrphanToolResults(folded32).ok, true);
  assert.equal(isToolWaveOpen(folded32), false);
  const activeSummaries32 = folded32.filter((m) => m.key === 'compact-summary');
  assert.equal(activeSummaries32.length, 1);
  assert.match(textOf(activeSummaries32[0]), /History source: retained original messages 1-\d+\./);
  // Defect 3 invariant: trailing intermediate compact-summary must never consume keepRecent=1
  // and wipe out the latest closed tool wave (`tc-32b`).
  const hasTc32bCall = folded32.some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-32b'));
  const tc32bResult = folded32.find((m) => m.role === 'tool' && m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-32b'));
  assert.equal(hasTc32bCall, true, 'latest closed tool wave assistant tool_call (tc-32b) must be preserved');
  assert.ok(tc32bResult, 'latest closed tool wave tool_result (tc-32b) must be preserved and paired');
  assert.match(
    tc32bResult.parts.find((p) => p.type === 'tool_result' && p.toolCallId === 'tc-32b').content,
    /History source: retained original messages/,
    'latest closed tool wave oversized output must be pruned in place'
  );
});

test('a rate-limit response does not set the observed context window [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 33. HTTP 429 rate-limit errors mentioning `token limit 4000 per minute` must NEVER be recorded as the
  //     session's context window ceiling or block subsequent short turns after upstream recovers.
  const rateLimitErr33 = Object.assign(
    new Error('Remote adapter request failed with 429: Rate limit exceeded: token limit 4000 per minute'),
    { status: 429 }
  );
  assert.equal(extractUpstreamContextLimit(rateLimitErr33), undefined);
  assert.equal(
    extractUpstreamContextLimit(new Error('HTTP 429 Too Many Requests: token limit 4000 per minute')),
    undefined
  );
  assert.equal(
    extractUpstreamContextLimit(new Error('400: context_length_exceeded, maximum context length is 30000 tokens')),
    30_000
  );
  let calls33 = 0;
  let allow33 = false;
  const rt33 = makeRuntime({
    name: 'rate-limit-recovery-33',
    contextWindow: 32_000,
    async runTurn() {
      calls33 += 1;
      if (!allow33) {
        const err = new Error('Remote adapter request failed with 429: token limit 4000 per minute');
        err.status = 429;
        throw err;
      }
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'after-429-ok' }] };
    }
  });
  t.after(() => rt33.destroy());
  const bot33 = rt33.createBot({ name: 'Rate Limit Safe Bot 33' });
  const sess33Id = rt33.openBot(bot33.id).sessionId;
  const kernelHost33 = bindTurnKernelHost(rt33);
  rt33.store.appendMessage(sess33Id, 'user', [{ type: 'text', text: 'first-turn-33' }]);
  await assert.rejects(
    () =>
      kernelHost33.runTurnWithRetries({
        sessionId: sess33Id,
        agent: rt33.store.getAgent(bot33.agentId),
        systemPrompt: 'sys',
        messages: rt33.store.foldMessages(sess33Id),
        tools: []
      }),
    /429/
  );
  const callsAfter429 = calls33;
  allow33 = true;
  rt33.store.appendMessage(sess33Id, 'user', [{ type: 'text', text: 'second-short-turn-33' }]);
  const res33 = await kernelHost33.runTurnWithRetries({
    sessionId: sess33Id,
    agent: rt33.store.getAgent(bot33.agentId),
    systemPrompt: 'sys',
    messages: rt33.store.foldMessages(sess33Id),
    tools: []
  });
  assert.equal(calls33, callsAfter429 + 1, 'subsequent short turn after HTTP 429 must reach model without being locally blocked');
  assert.equal(res33.assistantParts?.[0]?.text, 'after-429-ok');
});

test('undocumented overflow escalates after waiting for a normal background summary [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 34. [AC:bot-infinite-stream#AC-2] Waiting on a running background summary during an undocumented
  //     upstream overflow (real ceiling 6,000, rejected ~22.5k) must NOT short-circuit just because
  //     the background summary dropped the view to ~10.5k (below the ~11.2k guessed fit); forced
  //     compaction must continue to the minimal closed view (<= 6,000) so the single retry succeeds.
  let attempts34 = 0;
  let lastAcceptedTokens34 = 0;
  let summaryCalls34 = 0;
  let releaseBgSummary34;
  const bgSummaryStarted34 = new Promise((resolve) => {
    releaseBgSummary34 = resolve;
  });
  let unblockBg34;
  const bgGate34 = new Promise((resolve) => { unblockBg34 = resolve; });
  const rt34 = makeRuntime({
    name: 'undoc-6k-bg-race-34',
    contextWindow: 64_000,
    async runTurn({ messages }) {
      attempts34 += 1;
      const tokens = estimateMessageTokens(messages);
      if (attempts34 === 1) {
        // Release the in-flight background summary right after the overflow hits compactBotNow.
        setTimeout(() => unblockBg34(), 20);
      }
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens34 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-34' }] };
    },
    async completeText() {
      summaryCalls34 += 1;
      if (summaryCalls34 === 1) {
        releaseBgSummary34();
        await bgGate34;
      }
      return SUMMARY(`rolled-up-34-${summaryCalls34}`);
    }
  });
  t.after(() => rt34.destroy());
  const bot34 = rt34.createBot({ name: 'Undoc Overflow Waits Bg Bot 34' });
  const sess34Id = rt34.openBot(bot34.id).sessionId;
  for (let i = 0; i < 6; i += 1) {
    rt34.store.appendMessage(sess34Id, 'user', [{ type: 'text', text: block(`bg-old-u-34-${i}`, 1000) }]);
    rt34.store.appendMessage(sess34Id, 'assistant', [{ type: 'text', text: block(`bg-old-a-34-${i}`, 1000) }]);
  }
  rt34.store.appendMessage(sess34Id, 'user', [{ type: 'text', text: block('bg-kept-u-34-1', 1000) }]);
  rt34.store.appendMessage(sess34Id, 'assistant', [{ type: 'text', text: block('bg-kept-a-34-1', 1000) }]);
  rt34.store.appendMessage(sess34Id, 'user', [{ type: 'text', text: block('bg-kept-u-34-2', 1000) }]);
  rt34.store.appendMessage(sess34Id, 'assistant', [{ type: 'text', text: block('bg-kept-a-34-2', 1000) }]);
  rt34.store.appendMessage(sess34Id, 'user', [{ type: 'text', text: block('current-user-34', 900) }]);
  rt34.store.appendMessage(sess34Id, 'assistant', [
    { type: 'text', text: block('wave1-a-34', 1200) },
    { type: 'tool_call', toolCallId: 'tc-34a', name: 'bash', input: {} }
  ]);
  rt34.store.appendMessage(sess34Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-34a', name: 'bash', content: block('wave1-t-34', 1500), ok: true }
  ]);
  rt34.store.appendMessage(sess34Id, 'assistant', [
    { type: 'text', text: block('wave2-a-34', 1200) },
    { type: 'tool_call', toolCallId: 'tc-34b', name: 'read_file', input: {} }
  ]);
  rt34.store.appendMessage(sess34Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-34b', name: 'read_file', content: block('wave2-t-34', 1500), ok: true }
  ]);
  const ch34 = compactFrom(rt34);
  const ctx34 = { session: rt34.store.getSession(sess34Id), agent: rt34.store.getAgent(bot34.agentId) };
  scheduleBotSummary(ch34, ctx34, true);
  await bgSummaryStarted34;
  const done34 = await rt34.runSession(sess34Id);
  assert.equal(done34.status, 'idle', 'single retry must succeed even when a background summary lands under guessed fit but above real 6k ceiling');
  assert.equal(attempts34, 2);
  assert.ok(summaryCalls34 >= 2, 'must not stop at the normal background summary during undocumented overflow');
  assert.ok(lastAcceptedTokens34 > 0 && lastAcceptedTokens34 <= 6_000, `retry tokens (${lastAcceptedTokens34}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt34.store, sess34Id), 'recovered-34');
  const folded34 = rt34.store.foldMessages(sess34Id);
  assert.equal(checkNoOrphanToolResults(folded34).ok, true);
  assert.equal(isToolWaveOpen(folded34), false);
  assert.equal(folded34.filter((m) => m.key === 'compact-summary').length, 1);
  assert.equal(folded34.some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-34b')), true);
  assert.equal(folded34.some((m) => m.role === 'tool' && m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-34b')), true);
});

test('undocumented overflow recovers with two stages and one model retry [AC:bot-infinite-stream#AC-1] [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 35. [AC:bot-infinite-stream#AC-1][AC:bot-infinite-stream#AC-2] Two-stage compaction on an undocumented
  //     6,000-token overflow (~15.5k initial prompt) must ALWAYS prune the latest closed tool wave's
  //     oversized tool_result in place (preserving tool_call/tool_result pairing) even when the
  //     unpruned post-summary view (~6,164 tokens) sits below the guessed fit (~7,000).
  let attempts35 = 0;
  let lastAcceptedTokens35 = 0;
  const rt35 = makeRuntime({
    name: 'undoc-6k-prune-latest-wave-35',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts35 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens35 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-35' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-35');
    }
  });
  t.after(() => rt35.destroy());
  const bot35 = rt35.createBot({ name: 'Undoc Prune Latest Wave Bot 35' });
  const sess35Id = rt35.openBot(bot35.id).sessionId;
  rt35.store.appendMessage(sess35Id, 'user', [{ type: 'text', text: block('old-u-35', 3500) }]);
  rt35.store.appendMessage(sess35Id, 'assistant', [{ type: 'text', text: block('old-a-35', 3500) }]);
  rt35.store.appendMessage(sess35Id, 'user', [{ type: 'text', text: block('current-user-35', 1400) }]);
  rt35.store.appendMessage(sess35Id, 'assistant', [
    { type: 'text', text: block('wave1-a-35', 1400) },
    { type: 'tool_call', toolCallId: 'tc-35a', name: 'bash', input: {} }
  ]);
  rt35.store.appendMessage(sess35Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-35a', name: 'bash', content: block('wave1-t-35', 1400), ok: true }
  ]);
  rt35.store.appendMessage(sess35Id, 'assistant', [
    { type: 'text', text: block('wave2-a-35', 1600) },
    { type: 'tool_call', toolCallId: 'tc-35b', name: 'read_file', input: {} }
  ]);
  rt35.store.appendMessage(sess35Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-35b', name: 'read_file', content: block('wave2-t-35', 2400), ok: true }
  ]);
  const done35 = await rt35.runSession(sess35Id);
  assert.equal(done35.status, 'idle', 'single retry must prune latest wave oversized tool_result and succeed under real 6k limit');
  assert.equal(attempts35, 2);
  assert.ok(lastAcceptedTokens35 > 0 && lastAcceptedTokens35 <= 6_000, `retry tokens (${lastAcceptedTokens35}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt35.store, sess35Id), 'recovered-35');
  const folded35 = rt35.store.foldMessages(sess35Id);
  assert.equal(checkNoOrphanToolResults(folded35).ok, true);
  assert.equal(isToolWaveOpen(folded35), false);
  assert.equal(folded35.filter((m) => m.key === 'compact-summary').length, 1);
  assert.equal(folded35.some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-35b')), true);
  const tc35bRes = folded35.find((m) => m.role === 'tool' && m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-35b'));
  assert.ok(tc35bRes, 'latest wave tool_result (tc-35b) must remain paired in the model view');
  assert.match(
    tc35bRes.parts.find((p) => p.type === 'tool_result' && p.toolCallId === 'tc-35b').content,
    /History source: retained original messages/,
    'latest wave oversized tool_result must be pruned even when unpruned view sat under guessed fit'
  );
});

test('overflow recovery excludes the trailing hook notice from the protected tail [AC:bot-infinite-stream#AC-1] [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 36. [AC:bot-infinite-stream#AC-1][AC:bot-infinite-stream#AC-2] A trailing `system` notice injected
  //     by an `on_compact` extension must NEVER consume the `keepRecent=1` slot and wipe out the latest
  //     closed tool wave during Pass 2 of an undocumented overflow.
  let attempts36 = 0;
  let lastAcceptedTokens36 = 0;
  const rt36 = makeRuntime({
    name: 'undoc-6k-on-compact-sys-36',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts36 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens36 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-36' }] };
    },
    async completeText() {
      return SUMMARY('rolled-up-36');
    }
  });
  t.after(() => rt36.destroy());
  rt36.extensionRegistry.register({
    id: 'on-compact-notice-36',
    name: 'on-compact-notice-36',
    handlers: {
      on_compact: async () => ({ systemMessage: 'compaction audit marker' })
    }
  });
  const bot36 = rt36.createBot({ name: 'OnCompact System Tail Bot 36' });
  const sess36Id = rt36.openBot(bot36.id).sessionId;
  rt36.store.appendMessage(sess36Id, 'user', [{ type: 'text', text: block('old-u-36', 2500) }]);
  rt36.store.appendMessage(sess36Id, 'assistant', [{ type: 'text', text: block('old-a-36', 2500) }]);
  rt36.store.appendMessage(sess36Id, 'user', [{ type: 'text', text: block('current-user-36', 1200) }]);
  rt36.store.appendMessage(sess36Id, 'assistant', [
    { type: 'text', text: block('wave1-a-36', 1400) },
    { type: 'tool_call', toolCallId: 'tc-36a', name: 'bash', input: {} }
  ]);
  rt36.store.appendMessage(sess36Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-36a', name: 'bash', content: block('wave1-t-36', 1400), ok: true }
  ]);
  rt36.store.appendMessage(sess36Id, 'assistant', [
    { type: 'text', text: block('wave2-a-36', 1200) },
    { type: 'tool_call', toolCallId: 'tc-36b', name: 'read_file', input: {} }
  ]);
  rt36.store.appendMessage(sess36Id, 'tool', [
    { type: 'tool_result', toolCallId: 'tc-36b', name: 'read_file', content: block('wave2-t-36', 2000), ok: true }
  ]);
  const done36 = await rt36.runSession(sess36Id);
  assert.equal(done36.status, 'idle');
  assert.equal(attempts36, 2);
  assert.ok(lastAcceptedTokens36 > 0 && lastAcceptedTokens36 <= 6_000);
  const folded36 = rt36.store.foldMessages(sess36Id);
  assert.equal(checkNoOrphanToolResults(folded36).ok, true);
  assert.equal(isToolWaveOpen(folded36), false);
  assert.equal(
    folded36.some((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'tool_call' && p.toolCallId === 'tc-36b')),
    true,
    'trailing [on-compact] system notice must not cause Pass 2 to erase latest tool_call (tc-36b)'
  );
  assert.equal(
    folded36.some((m) => m.role === 'tool' && m.parts.some((p) => p.type === 'tool_result' && p.toolCallId === 'tc-36b')),
    true,
    'trailing [on-compact] system notice must not cause Pass 2 to erase latest tool_result (tc-36b)'
  );
});

test('forced overflow recovery tightens the oversized summary left by background compaction [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 37. [AC:bot-infinite-stream#AC-2] When a background summary finishes leaving `[giant-summary (~2.5k),
  //     latestUser (~4.8k)]` (~7.5k > real 6k), recomputed guessed fit (~3.8k) falls below `latestUser`
  //     (`summaryTokenRoom === 0`); shrinkExistingCompactSummaryToFit must still shrink the summary
  //     down to the minimal stub + cumulative source pointer so the single retry succeeds <= 6,000.
  let attempts37 = 0;
  let lastAcceptedTokens37 = 0;
  let releaseBgStarted37;
  const bgStarted37 = new Promise((resolve) => { releaseBgStarted37 = resolve; });
  let unblockBg37;
  const bgGate37 = new Promise((resolve) => { unblockBg37 = resolve; });
  const rt37 = makeRuntime({
    name: 'undoc-6k-shrink-zero-room-37',
    contextWindow: 64_000,
    async runTurn({ messages }) {
      attempts37 += 1;
      const tokens = estimateMessageTokens(messages);
      if (attempts37 === 1) setTimeout(() => unblockBg37(), 20);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens37 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-37' }] };
    },
    async completeText() {
      releaseBgStarted37();
      await bgGate37;
      return block('giant-bg-summary-37', 2_500);
    }
  });
  t.after(() => rt37.destroy());
  const bot37 = rt37.createBot({ name: 'Shrink Zero Room Bot 37' });
  const sess37Id = rt37.openBot(bot37.id).sessionId;
  rt37.store.appendMessage(sess37Id, 'user', [{ type: 'text', text: block('old-u-37-1', 4000) }]);
  rt37.store.appendMessage(sess37Id, 'assistant', [{ type: 'text', text: block('old-a-37-1', 4000) }]);
  rt37.store.appendMessage(sess37Id, 'user', [{ type: 'text', text: block('latest-big-user-37', 4_800) }]);
  const ch37 = compactFrom(rt37);
  const ctx37 = { session: rt37.store.getSession(sess37Id), agent: rt37.store.getAgent(bot37.agentId) };
  scheduleBotSummary(ch37, ctx37, true);
  await bgStarted37;
  const done37 = await rt37.runSession(sess37Id);
  assert.equal(done37.status, 'idle', 'shrinking oversized background summary to minimal stub must rescue single retry');
  assert.equal(attempts37, 2);
  assert.ok(lastAcceptedTokens37 > 0 && lastAcceptedTokens37 <= 6_000, `retry tokens (${lastAcceptedTokens37}) must fit <= 6000`);
  const summary37 = rt37.store.foldMessages(sess37Id).find((m) => m.key === 'compact-summary');
  assert.ok(summary37);
  assert.match(textOf(summary37), /History source: retained original messages 1-\d+\./);
});

test('plain-text overflow bounds and tightens the summarizer input [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 38. [AC:bot-infinite-stream#AC-2] Pure plain-text history (~9k and ~18k) hitting an undocumented
  //     6,000-token ceiling enforced on BOTH `runTurn` AND `completeText` must bound (and on overflow
  //     tighten) the summarizer input rather than inflating it with `thresholds.historyTokens`.
  for (const [label38, turns38, perMsgTok38] of [['9k', 4, 1_100], ['18k', 8, 1_100]]) {
    let attempts38 = 0;
    let lastAcceptedTokens38 = 0;
    let maxSummaryTokens38 = 0;
    const rt38 = makeRuntime({
      name: `undoc-6k-plaintext-summarizer-${label38}`,
      contextWindow: 32_000,
      async runTurn({ messages }) {
        attempts38 += 1;
        const tokens = estimateMessageTokens(messages);
        if (tokens > 6_000) {
          throw new Error('Remote adapter request failed with 400: context_length_exceeded');
        }
        lastAcceptedTokens38 = tokens;
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: `recovered-38-${label38}` }] };
      },
      async completeText({ system, user }) {
        const reqTokens = Math.ceil((system.length + user.length) / 4);
        maxSummaryTokens38 = Math.max(maxSummaryTokens38, reqTokens);
        if (reqTokens > 6_000) {
          throw new Error('Remote adapter request failed with 400: context_length_exceeded');
        }
        return SUMMARY(`plaintext-38-${label38}`);
      }
    });
    t.after(() => rt38.destroy());
    const bot38 = rt38.createBot({ name: `Plaintext Summarizer Bound Bot 38 ${label38}` });
    const sess38Id = rt38.openBot(bot38.id).sessionId;
    for (let i = 0; i < turns38; i += 1) {
      rt38.store.appendMessage(sess38Id, 'user', [{ type: 'text', text: block(`plain-u-${label38}-${i}`, perMsgTok38) }]);
      rt38.store.appendMessage(sess38Id, 'assistant', [{ type: 'text', text: block(`plain-a-${label38}-${i}`, perMsgTok38) }]);
    }
    rt38.store.appendMessage(sess38Id, 'user', [{ type: 'text', text: block(`plain-latest-${label38}`, 800) }]);
    const done38 = await rt38.runSession(sess38Id);
    assert.equal(done38.status, 'idle', `pure-text ${label38} session must recover in single retry under 6k ceiling`);
    assert.equal(attempts38, 2);
    assert.ok(lastAcceptedTokens38 > 0 && lastAcceptedTokens38 <= 6_000);
    if (label38 === '9k') {
      assert.ok(maxSummaryTokens38 <= 6_000, `9k summarizer input (${maxSummaryTokens38}) must fit <= 6000 on first try`);
    }
    assert.equal(getLatestAssistantText(rt38.store, sess38Id), `recovered-38-${label38}`);
  }
});

test('a minimal stub commits when the latest user alone exceeds the fit target [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 39. [AC:bot-infinite-stream#AC-2] Creating a NEW summary when `latestUser` (~4,800 tokens) already
  //     exceeds the guessed fit (~4,400 from an ~8,800-token pure-text history under a 6,000 ceiling)
  //     must floor `effectiveSummaryLimit` at `minStubChars` instead of returning `empty_summary`,
  //     committing the minimal stub + cumulative source pointer so the single retry succeeds <= 6,000.
  let attempts39 = 0;
  let lastAcceptedTokens39 = 0;
  const rt39 = makeRuntime({
    name: 'undoc-6k-new-summary-zero-room-39',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts39 += 1;
      const tokens = estimateMessageTokens(messages);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens39 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-39' }] };
    },
    async completeText() {
      return SUMMARY('new-summary-zero-room-39');
    }
  });
  t.after(() => rt39.destroy());
  const bot39 = rt39.createBot({ name: 'New Summary Zero Room Bot 39' });
  const sess39Id = rt39.openBot(bot39.id).sessionId;
  rt39.store.appendMessage(sess39Id, 'user', [{ type: 'text', text: block('old-u-39', 2_000) }]);
  rt39.store.appendMessage(sess39Id, 'assistant', [{ type: 'text', text: block('old-a-39', 2_000) }]);
  rt39.store.appendMessage(sess39Id, 'user', [{ type: 'text', text: block('big-latest-user-39', 4_800) }]);
  const done39 = await rt39.runSession(sess39Id);
  assert.equal(done39.status, 'idle', 'new summary with zero guessed room must commit minimal stub and rescue single retry');
  assert.equal(attempts39, 2);
  assert.ok(lastAcceptedTokens39 > 0 && lastAcceptedTokens39 <= 6_000, `retry tokens (${lastAcceptedTokens39}) must fit <= 6000`);
  const summary39 = rt39.store.foldMessages(sess39Id).find((m) => m.key === 'compact-summary');
  assert.ok(summary39);
  assert.match(textOf(summary39), /History source: retained original messages 1-\d+\./);
});

test('forced recovery retries a background overflow with bounded summary input [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 40. [AC:bot-infinite-stream#AC-2] When an unbounded running background summary fails with
  //     `context_length_exceeded` on pure plain-text history (~38k tokens under a 6k unknown ceiling),
  //     foreground forced compaction must NOT downgrade to `pruneOnly`; it must still run bounded
  //     summarization / overflow retry so the single retry drops <= 6,000 and succeeds.
  let attempts40 = 0;
  let lastAcceptedTokens40 = 0;
  let completeCalls40 = 0;
  let releaseBgStarted40;
  const bgStarted40 = new Promise((resolve) => { releaseBgStarted40 = resolve; });
  let unblockBg40;
  const bgGate40 = new Promise((resolve) => { unblockBg40 = resolve; });
  const rt40 = makeRuntime({
    name: 'undoc-6k-bg-overflow-plaintext-40',
    contextWindow: 128_000,
    async runTurn({ messages }) {
      attempts40 += 1;
      const tokens = estimateMessageTokens(messages);
      if (attempts40 === 1) setTimeout(() => unblockBg40(), 20);
      if (tokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      lastAcceptedTokens40 = tokens;
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'recovered-40' }] };
    },
    async completeText({ system, user }) {
      completeCalls40 += 1;
      if (completeCalls40 === 1) {
        releaseBgStarted40();
        await bgGate40;
      }
      const reqTokens = Math.ceil((system.length + user.length) / 4);
      if (reqTokens > 6_000) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      return SUMMARY(`bg-overflow-recovered-40-${completeCalls40}`);
    }
  });
  t.after(() => rt40.destroy());
  const bot40 = rt40.createBot({ name: 'Bg Overflow Plaintext Bot 40' });
  const sess40Id = rt40.openBot(bot40.id).sessionId;
  for (let i = 0; i < 9; i += 1) {
    rt40.store.appendMessage(sess40Id, 'user', [{ type: 'text', text: block(`plain-u-40-${i}`, 2_000) }]);
    rt40.store.appendMessage(sess40Id, 'assistant', [{ type: 'text', text: block(`plain-a-40-${i}`, 2_000) }]);
  }
  rt40.store.appendMessage(sess40Id, 'user', [{ type: 'text', text: block('plain-latest-40', 800) }]);
  const ch40 = compactFrom(rt40);
  const ctx40 = { session: rt40.store.getSession(sess40Id), agent: rt40.store.getAgent(bot40.agentId) };
  scheduleBotSummary(ch40, ctx40, true);
  await bgStarted40;
  const done40 = await rt40.runSession(sess40Id);
  assert.equal(done40.status, 'idle', 'foreground forced compaction must recover after unbounded background summary overflow');
  assert.equal(attempts40, 2);
  assert.ok(completeCalls40 >= 2, 'must re-attempt bounded summarization after background unbounded overflow');
  assert.ok(lastAcceptedTokens40 > 0 && lastAcceptedTokens40 <= 6_000, `retry tokens (${lastAcceptedTokens40}) must fit <= 6000`);
  assert.equal(getLatestAssistantText(rt40.store, sess40Id), 'recovered-40');
});

test('the compact hook notice and summary precede conversation and retain the latest user [AC:bot-infinite-stream#AC-3]', async (t) => {
  // 41. [AC:bot-infinite-stream#AC-3] When `on_compact` injects a `[on-compact]` system notice during
  //     compaction on a normal user turn, the model input view must place both the hook notice and the
  //     compact-summary BEFORE the conversation turns and STILL end with the latest user message.
  let seenRoles41 = [];
  let seenLastText41 = '';
  let attempts41 = 0;
  const rt41 = makeRuntime({
    name: 'on-compact-order-41',
    contextWindow: 32_000,
    async runTurn({ messages }) {
      attempts41 += 1;
      if (attempts41 === 1) {
        throw new Error('Remote adapter request failed with 400: context_length_exceeded');
      }
      seenRoles41 = messages.map((m) => m.key === 'compact-summary' ? 'summary' : m.role);
      seenLastText41 = textOf(messages[messages.length - 1]);
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ordered-41' }] };
    },
    async completeText() {
      return SUMMARY('ordered-41');
    }
  });
  t.after(() => rt41.destroy());
  rt41.extensionRegistry.register({
    id: 'on-compact-order-hook-41',
    name: 'on-compact-order-hook-41',
    handlers: {
      on_compact: async () => ({ systemMessage: 'compaction audit marker 41' })
    }
  });
  const bot41 = rt41.createBot({ name: 'OnCompact Ordering Bot 41' });
  const sess41Id = rt41.openBot(bot41.id).sessionId;
  rt41.store.appendMessage(sess41Id, 'user', [{ type: 'text', text: block('old-u-41', 1_200) }]);
  rt41.store.appendMessage(sess41Id, 'assistant', [{ type: 'text', text: block('old-a-41', 1_200) }]);
  rt41.store.appendMessage(sess41Id, 'user', [{ type: 'text', text: 'FINAL_USER_QUESTION_41' }]);
  const done41 = await rt41.runSession(sess41Id);
  assert.equal(done41.status, 'idle');
  assert.equal(attempts41, 2);
  assert.equal(seenRoles41[seenRoles41.length - 1], 'user', `model input must end with latest user message, got [${seenRoles41.join(', ')}]`);
  assert.ok(seenLastText41.includes('FINAL_USER_QUESTION_41'));
  assert.ok(seenRoles41.indexOf('summary') < seenRoles41.length - 1, 'compact-summary must precede latest user');
  assert.ok(seenRoles41.indexOf('system') < seenRoles41.indexOf('summary'), '[on-compact] system notice must precede compact-summary and latest user');
});

test('a compact hook notice does not defeat failure deduplication [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 42. [AC:bot-infinite-stream#AC-2] When `on_compact` appends a `[on-compact]` system notice before a
  //     background summary fails with HTTP 503 (non-overflow), the hook notice must NOT invalidate the
  //     conversational WAL fingerprint; foreground forced compaction must still deduplicate to `pruneOnly`
  //     without sending a second summary call.
  const f42 = storeFixture(t);
  f42.host.extensionRegistry.register({
    id: 'on-compact-503-42',
    name: 'on-compact-503-42',
    handlers: {
      on_compact: async () => ({ systemMessage: 'hook notice before 503' })
    }
  });
  f42.store.appendMessage(f42.session.id, 'user', [{ type: 'text', text: block('old-u-42', 400) }]);
  f42.store.appendMessage(f42.session.id, 'assistant', [{ type: 'text', text: block('old-a-42', 400) }]);
  f42.store.appendMessage(f42.session.id, 'user', [{ type: 'text', text: 'check-42' }]);
  f42.store.appendMessage(f42.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-42', name: 'bash', input: {} }]);
  f42.store.appendMessage(f42.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-42', name: 'bash', content: block('big-tool-42', 1200), ok: true }]);
  let calls42 = 0;
  let release503;
  const started503 = new Promise((resolve) => {
    f42.host.modelAdapter.completeText = async () => {
      calls42 += 1;
      resolve();
      await new Promise((r) => { release503 = r; });
      throw new Error('Remote adapter request failed with 503: Service Unavailable');
    };
  });
  scheduleBotSummary(f42.host, f42.context, true);
  await started503;
  const forced42 = autoCompactForTurn(f42.host, f42.context, { force: true, fitHistoryTokens: 500 });
  release503();
  const res42 = await forced42;
  assert.ok(res42.replaced, 'foreground forced compaction must still rescue via pruneOnly after 503');
  assert.equal(calls42, 1, '[on-compact] hook notice must not mutate WAL fingerprint or trigger a duplicate 503 summary call');
});

test('default fit captures a running job before preparing the model view [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 43. [AC:bot-infinite-stream#AC-2] Forced compaction WITHOUT explicit `fitHistoryTokens` captures any
  //     in-flight background summary BEFORE awaiting `computeEffectiveFit()`; if the background summary
  //     finishes with HTTP 503 during that await, foreground still deduplicates to `pruneOnly` (calls === 1).
  const f43 = storeFixture(t);
  f43.store.appendMessage(f43.session.id, 'user', [{ type: 'text', text: block('old-u-43', 400) }]);
  f43.store.appendMessage(f43.session.id, 'assistant', [{ type: 'text', text: block('old-a-43', 400) }]);
  f43.store.appendMessage(f43.session.id, 'user', [{ type: 'text', text: 'check-43' }]);
  f43.store.appendMessage(f43.session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'tc-43', name: 'bash', input: {} }]);
  f43.store.appendMessage(f43.session.id, 'tool', [{ type: 'tool_result', toolCallId: 'tc-43', name: 'bash', content: block('big-tool-43', 1200), ok: true }]);
  let calls43 = 0;
  let releaseBg503;
  let bgFinishedResolve;
  const bgFinished43 = new Promise((resolve) => { bgFinishedResolve = resolve; });
  const bgStarted43 = new Promise((resolve) => {
    f43.host.modelAdapter.completeText = async () => {
      calls43 += 1;
      resolve();
      await new Promise((r) => { releaseBg503 = r; });
      throw new Error('Remote adapter request failed with 503: Service Unavailable');
    };
  });
  const origPrepare43 = f43.host.prepareMessagesForModel;
  let delayedFirstPrepare43 = false;
  f43.host.prepareMessagesForModel = async (sess, msgs) => {
    if (!delayedFirstPrepare43 && calls43 === 1) {
      delayedFirstPrepare43 = true;
      releaseBg503();
      await bgFinished43;
      await new Promise((r) => setTimeout(r, 15));
    }
    return origPrepare43(sess, msgs);
  };
  scheduleBotSummary(f43.host, f43.context, true);
  await bgStarted43;
  // Notify `bgFinished43` right after the background job settles.
  waitForBotSummary(f43.store, f43.session.id).then(() => bgFinishedResolve());
  const res43 = await autoCompactForTurn(f43.host, f43.context, { force: true });
  assert.ok(res43.replaced, 'foreground without explicit fit must still rescue via pruneOnly');
  assert.equal(calls43, 1, 'background 503 completing during computeEffectiveFit() must not cause a duplicate summary call');
});

test('/new cancels a background summary inside the compact hook [AC:bot-infinite-stream#AC-6]', async (t) => {
  // 44. [AC:bot-infinite-stream#AC-6] `/new` cancelling a background summary stuck inside an `on_compact`
  //     hook must unblock immediately (even if the hook never returns or resolves late) and must NEVER
  //     append the cancelled background hook's `systemMessage` into WAL or the next model view.
  const rt44 = makeRuntime({
    name: 'cancel-on-compact-hook-44',
    contextWindow: 32_000,
    async runTurn() {
      return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok-44' }] };
    },
    async completeText() {
      return SUMMARY('new-clean-44');
    }
  });
  t.after(() => rt44.destroy());
  let hookCalls44 = 0;
  let hookEnteredResolve44;
  const hookEntered44 = new Promise((resolve) => { hookEnteredResolve44 = resolve; });
  let releaseStaleHook44;
  rt44.extensionRegistry.register({
    id: 'slow-on-compact-44',
    name: 'slow-on-compact-44',
    handlers: {
      on_compact: async () => {
        hookCalls44 += 1;
        if (hookCalls44 === 1) {
          hookEnteredResolve44();
          await new Promise((r) => { releaseStaleHook44 = r; });
          return { systemMessage: 'STALE_CANCELLED_BG_HOOK_44' };
        }
        return { systemMessage: 'FRESH_NEW_HOOK_44' };
      }
    }
  });
  const bot44 = rt44.createBot({ name: 'Cancel Hook Bot 44' });
  const sess44Id = rt44.openBot(bot44.id).sessionId;
  for (let i = 0; i < 6; i += 1) {
    rt44.store.appendMessage(sess44Id, 'user', [{ type: 'text', text: block(`hist-u-44-${i}`, 200) }]);
    rt44.store.appendMessage(sess44Id, 'assistant', [{ type: 'text', text: block(`hist-a-44-${i}`, 200) }]);
  }
  rt44.store.appendMessage(sess44Id, 'user', [{ type: 'text', text: 'latest-before-new-44' }]);
  scheduleBotSummary(compactFrom(rt44.l5()), { session: rt44.store.getSession(sess44Id), agent: rt44.store.getAgent(bot44.agentId), repoRoot: rt44.repoRoot, stateDir: rt44.stateDir }, true);
  await hookEntered44;
  const newStarted44 = Date.now();
  // `/new` must NOT hang waiting for the stuck background `on_compact` hook!
  const newRes44 = await rt44.handleBotChatCommand(sess44Id, '/new');
  assert.ok(Date.now() - newStarted44 < 5_000, '/new must cancel a hung background on_compact hook promptly');
  assert.equal(newRes44?.code, 'compacted');
  assert.equal(newRes44?.sessionId, sess44Id);
  // Now let the stale background hook finally resolve; its systemMessage must be discarded.
  releaseStaleHook44();
  await new Promise((r) => setTimeout(r, 25));
  const walText44 = JSON.stringify(rt44.store.foldMessages(sess44Id));
  assert.equal(walText44.includes('STALE_CANCELLED_BG_HOOK_44'), false, 'cancelled background on_compact hook must never write into WAL');
  assert.equal(walText44.includes('FRESH_NEW_HOOK_44'), true, '/new hook systemMessage must still be preserved');
});

test('foreground waits for a successor scheduled during budget calculation [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 45. [AC:bot-infinite-stream#AC-2] When a background summary completes during `computeEffectiveFit()`
  //     and spawns a `dirty` successor that holds the summary lease (both when Job 1 published a partial
  //     compaction and when Job 1 published nothing), foreground forced compaction must drain the
  //     successor instead of checking stale Job 1 and aborting early with `lease_busy`.
  for (const publishFirst of [false, true]) {
    const f45 = storeFixture(t, { window: 8192 });
    const traces45 = [];
    const origEmit45 = f45.host.emitTrace.bind(f45.host);
    f45.host.emitTrace = (sid, ev) => {
      traces45.push(ev);
      return origEmit45(sid, ev);
    };
    if (publishFirst) {
      appendDense(f45.store, f45.session.id, 14, 300, 'dirty-part-45');
    } else {
      appendDense(f45.store, f45.session.id, 3, 200, 'dirty-small-45');
    }
    let job1DoneResolve45;
    const job1Done45 = new Promise((r) => { job1DoneResolve45 = r; });
    let job2StartedResolve45;
    const job2Started45 = new Promise((r) => { job2StartedResolve45 = r; });
    let releaseJob2_45;
    const job2Gate45 = new Promise((r) => { releaseJob2_45 = r; });
    let job1PrepareEnteredResolve45;
    const job1PrepareEntered45 = new Promise((r) => { job1PrepareEnteredResolve45 = r; });
    let releaseJob1_45;
    const job1Gate45 = new Promise((r) => { releaseJob1_45 = r; });
    let summaryCalls45 = 0;
    f45.host.modelAdapter.completeText = async () => {
      summaryCalls45 += 1;
      if (publishFirst && summaryCalls45 === 1) {
        job1PrepareEnteredResolve45();
        await job1Gate45;
        return SUMMARY('dirty-job1-45');
      }
      if ((publishFirst && summaryCalls45 === 2) || (!publishFirst && summaryCalls45 === 1)) {
        job2StartedResolve45();
        await job2Gate45;
        return SUMMARY('dirty-job2-45');
      }
      return SUMMARY(`dirty-fg-45-${summaryCalls45}`);
    };
    let prepareCalls45 = 0;
    const origPrepare45 = f45.host.prepareMessagesForModel.bind(f45.host);
    let fgInFitResolve45;
    const fgInFit45 = new Promise((r) => { fgInFitResolve45 = r; });
    f45.host.prepareMessagesForModel = async (sess, msgs) => {
      const callNo45 = ++prepareCalls45;
      if (!publishFirst && callNo45 === 1) {
        // Hold Job 1 inside `prepareMessagesForModel` so we can mark it dirty & enter foreground `computeEffectiveFit()`.
        job1PrepareEnteredResolve45();
        await job1Gate45;
      } else if (callNo45 === 2) {
        // Foreground's first `computeEffectiveFit()` await: wait until Job 1 settles and dirty Job 2 is in flight!
        fgInFitResolve45();
        await job2Started45;
        // Release Job 2 shortly after foreground resumes from `computeEffectiveFit()`.
        setTimeout(() => releaseJob2_45(), 20);
      }
      return origPrepare45(sess, msgs);
    };
    // Kick off Job 1 (`force: false` when !publishFirst so Job 1 does not publish; `force: true` when publishFirst).
    scheduleBotSummary(f45.host, f45.context, publishFirst);
    await job1PrepareEntered45;
    // Append heavy messages while Job 1 is running and trigger `scheduleBotSummary` so `job1.dirty = true`!
    appendDense(f45.store, f45.session.id, 18, 350, 'dirty-overflow-45');
    scheduleBotSummary(f45.host, f45.context, false);
    // Start foreground forced compaction (without explicit fit -> enters `computeEffectiveFit()`).
    const fgPromise45 = autoCompactForTurn(f45.host, f45.context, { force: true });
    await fgInFit45;
    // Now release Job 1 while foreground is paused inside `computeEffectiveFit()` -> Job 1 finishes and spawns Job 2!
    releaseJob1_45();
    job1DoneResolve45();
    await job1Done45;
    const res45 = await fgPromise45;
    assert.equal(
      traces45.some((e) => e.kind === 'compact_skipped' && e.payload?.reason === 'lease_busy'),
      false,
      `publishFirst=${publishFirst}: foreground must drain dirty successor instead of failing with lease_busy`
    );
    assert.ok(res45.replaced, `publishFirst=${publishFirst}: foreground must return a compacted replacement`);
    const postTokens45 = estimateMessageTokens(
      await origPrepare45(f45.store.getSession(f45.session.id), f45.store.foldMessages(f45.session.id))
    );
    assert.ok(
      postTokens45 < 5_000,
      `publishFirst=${publishFirst}: history after draining dirty successor + forced compaction must shrink well below overflow (got ${postTokens45})`
    );
  }
});

test('foreground drains two successor background summaries before deciding fit [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 46. [AC:bot-infinite-stream#AC-2] Even when a 2nd AND 3rd background summary start while foreground
  //     is awaiting `viewFits()` after draining earlier jobs, foreground must keep draining until no
  //     in-process job holds the summary lease before calling `claimSummaryLease` (never hitting `lease_busy`).
  const f46 = storeFixture(t, { window: 8192 });
  const traces46 = [];
  const origEmit46 = f46.host.emitTrace.bind(f46.host);
  f46.host.emitTrace = (sid, ev) => {
    traces46.push(ev);
    return origEmit46(sid, ev);
  };
  appendDense(f46.store, f46.session.id, 14, 300, 'third-job-base-46');
  let j1Enter46, j1Release46;
  const j1Entered46 = new Promise((r) => { j1Enter46 = r; });
  const j1Gate46 = new Promise((r) => { j1Release46 = r; });
  let j2Started46R, j2Release46;
  const j2Started46 = new Promise((r) => { j2Started46R = r; });
  const j2Gate46 = new Promise((r) => { j2Release46 = r; });
  let j3Started46R, j3Release46;
  const j3Started46 = new Promise((r) => { j3Started46R = r; });
  const j3Gate46 = new Promise((r) => { j3Release46 = r; });
  let ct46 = 0;
  f46.host.modelAdapter.completeText = async () => {
    const idx = ++ct46;
    if (idx === 1) {
      j1Enter46();
      await j1Gate46;
      return SUMMARY('j1-46');
    }
    if (idx === 2) {
      j2Started46R();
      await j2Gate46;
      return SUMMARY('j2-46');
    }
    if (idx === 3) {
      j3Started46R();
      await j3Gate46;
      return SUMMARY('j3-46');
    }
    return SUMMARY(`fg-46-${idx}`);
  };
  const origPrepare46 = f46.host.prepareMessagesForModel.bind(f46.host);
  let spawnedJ2 = false;
  let spawnedJ3 = false;
  f46.host.prepareMessagesForModel = async (sess, msgs) => {
    const result = await origPrepare46(sess, msgs);
    // After J1 publishes (`compact-summary` present in msgs), trigger J2 during the 1st `viewFits()` await,
    // and after J2 publishes, trigger J3 during the 2nd `viewFits()` await!
    const text = JSON.stringify(result);
    if (!spawnedJ2 && text.includes('DECISION-j1-46')) {
      spawnedJ2 = true;
      appendDense(f46.store, f46.session.id, 12, 350, 'third-job-wave2-46');
      scheduleBotSummary(f46.host, f46.context, true);
      await j2Started46;
      setTimeout(() => j2Release46(), 15);
    } else if (spawnedJ2 && !spawnedJ3 && text.includes('DECISION-j2-46')) {
      spawnedJ3 = true;
      appendDense(f46.store, f46.session.id, 12, 350, 'third-job-wave3-46');
      scheduleBotSummary(f46.host, f46.context, true);
      await j3Started46;
      setTimeout(() => j3Release46(), 15);
    }
    return result;
  };
  scheduleBotSummary(f46.host, f46.context, true);
  await j1Entered46;
  const fg46 = autoCompactForTurn(f46.host, f46.context, { force: true, fitHistoryTokens: 1_200 });
  await new Promise((r) => setTimeout(r, 15));
  j1Release46();
  const res46 = await fg46;
  assert.equal(spawnedJ2 && spawnedJ3, true, 'both 2nd and 3rd background jobs must have been spawned during viewFits awaits');
  assert.equal(
    traces46.some((e) => e.kind === 'compact_skipped' && e.payload?.reason === 'lease_busy'),
    false,
    'foreground must drain 3rd late background job without ever failing with lease_busy'
  );
  assert.ok(res46.replaced, 'foreground must complete compaction after draining 3rd late background job');
  const postTokens46 = estimateMessageTokens(
    await origPrepare46(f46.store.getSession(f46.session.id), f46.store.foldMessages(f46.session.id))
  );
  assert.ok(postTokens46 <= 1_200, `post-compaction tokens must fit <= 1200 (got ${postTokens46})`);
});

test('two-pass overflow recovery renews the lease across long summaries [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 47. [AC:bot-infinite-stream#AC-2] Two-pass overflow recovery where Pass 1 and Pass 2 each take 41s
  //     (total 82s > single 75s lease TTL) must renew the summary lease between passes so Pass 2 still
  //     commits and shrinks history below the upstream ceiling.
  const f47 = storeFixture(t, { window: 32_000 });
  // Pre-user conversation (Pass 1 span) + latest user + non-prunable closed post-user tool waves (Pass 2 span).
  appendDense(f47.store, f47.session.id, 8, 500, 'pre-47');
  f47.store.appendMessage(f47.session.id, 'user', [{ type: 'text', text: 'latest-user-question-47' }]);
  for (let i = 1; i <= 3; i += 1) {
    f47.store.appendMessage(f47.session.id, 'assistant', [
      { type: 'text', text: block(`post-assistant-47-${i}`, 1_200) },
      { type: 'tool_call', toolCallId: `w47-${i}`, name: 'read_file', input: { path: `f${i}.ts` } }
    ]);
    f47.store.appendMessage(f47.session.id, 'tool', [
      { type: 'tool_result', toolCallId: `w47-${i}`, name: 'read_file', ok: true, content: 'ok' }
    ]);
  }
  const origDateNow = Date.now;
  let virtualNow = origDateNow();
  Date.now = () => virtualNow;
  try {
    let calls47 = 0;
    f47.host.modelAdapter.completeText = async () => {
      calls47 += 1;
      // Simulate each pass taking 41s (under the 60s per-call deadline, but 82s > 75s single lease TTL!).
      virtualNow += 41_000;
      return SUMMARY(`two-pass-renew-47-${calls47}`);
    };
    const res47 = await autoCompactForTurn(f47.host, f47.context, {
      force: true,
      fitHistoryTokens: 2_500,
      keepRecent: 1
    });
    assert.ok(res47.replaced, 'two-pass recovery must commit replacement');
    assert.ok(calls47 >= 2, `both Pass 1 and Pass 2 must run (got ${calls47} summary calls)`);
    const postFold47 = f47.store.foldMessages(f47.session.id);
    const postTokens47 = estimateMessageTokens(postFold47);
    assert.ok(
      postTokens47 <= 2_500,
      `two-pass recovery with renewed lease must shrink history <= 2500 tokens (got ${postTokens47})`
    );
    assert.ok(
      postFold47.some((m) => m.role === 'user' && textOf(m).includes('latest-user-question-47')),
      'latest user message must be preserved after two-pass renewed recovery'
    );
  } finally {
    Date.now = origDateNow;
  }
});

test('foreground rechecks a fitting snapshot when a background job starts during view preparation [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 48. [AC:bot-infinite-stream#AC-2] When `viewFits()` evaluates `true` on an earlier small snapshot
  //     while new oversized messages + a 2nd background job arrive during `await viewFits()`, foreground
  //     must NOT short-circuit and return stale `settledReplaced`; it must drain the 2nd job and compact
  //     the live history down to <= `fitHistoryTokens` with zero `lease_busy`.
  const f48 = storeFixture(t, { window: 8192 });
  const traces48 = [];
  const origEmit48 = f48.host.emitTrace.bind(f48.host);
  f48.host.emitTrace = (sid, ev) => {
    traces48.push(ev);
    return origEmit48(sid, ev);
  };
  // Small initial history so Job 1's compacted snapshot fits <= 1200 tokens.
  appendDense(f48.store, f48.session.id, 6, 120, 'small-48');
  let j1Enter48, j1Release48;
  const j1Entered48 = new Promise((r) => { j1Enter48 = r; });
  const j1Gate48 = new Promise((r) => { j1Release48 = r; });
  let j2Started48R, j2Release48;
  const j2Started48 = new Promise((r) => { j2Started48R = r; });
  const j2Gate48 = new Promise((r) => { j2Release48 = r; });
  let ct48 = 0;
  f48.host.modelAdapter.completeText = async () => {
    const idx = ++ct48;
    if (idx === 1) {
      j1Enter48();
      await j1Gate48;
      return SUMMARY('j1-small-48');
    }
    if (idx === 2) {
      j2Started48R();
      await j2Gate48;
      return SUMMARY('j2-late-48');
    }
    return SUMMARY(`fg-48-${idx}`);
  };
  const origPrepare48 = f48.host.prepareMessagesForModel.bind(f48.host);
  let injectedDuringFit48 = false;
  f48.host.prepareMessagesForModel = async (sess, msgs) => {
    const result = await origPrepare48(sess, msgs);
    // Inside `viewFits()` on Job 1's small post-compaction snapshot (which fits <= 1200),
    // append 5000 tokens and start Job 2 holding the lease BEFORE returning the small snapshot!
    if (!injectedDuringFit48 && JSON.stringify(result).includes('DECISION-j1-small-48')) {
      injectedDuringFit48 = true;
      appendDense(f48.store, f48.session.id, 14, 360, 'late-burst-48');
      scheduleBotSummary(f48.host, f48.context, true);
      await j2Started48;
      setTimeout(() => j2Release48(), 15);
    }
    return result;
  };
  scheduleBotSummary(f48.host, f48.context, true);
  await j1Entered48;
  const fg48 = autoCompactForTurn(f48.host, f48.context, { force: true, fitHistoryTokens: 1_200 });
  await new Promise((r) => setTimeout(r, 15));
  j1Release48();
  const res48 = await fg48;
  assert.equal(injectedDuringFit48, true, 'late burst + Job 2 must have arrived during viewFits()');
  assert.equal(
    traces48.some((e) => e.kind === 'compact_skipped' && e.payload?.reason === 'lease_busy'),
    false,
    'must never fail with lease_busy after late burst during viewFits()'
  );
  assert.ok(res48.replaced, 'foreground must complete compaction after draining late Job 2');
  const postTokens48 = estimateMessageTokens(
    await origPrepare48(f48.store.getSession(f48.session.id), f48.store.foldMessages(f48.session.id))
  );
  assert.ok(
    postTokens48 <= 1_200,
    `stale viewFits=true must not skip compacting the 5000-token live burst (got ${postTokens48})`
  );
});

test('/new preempts a shared SQLite lease from another runtime [AC:bot-infinite-stream#AC-6]', async (t) => {
  // 49. [AC:bot-infinite-stream#AC-6] `/new` on Runtime B must preempt a background summary lease
  //     held by Runtime A on the same shared SQLite DB, commit `/new`'s summary, and cause Runtime A's
  //     older background summary to abort cleanly without overwriting WAL.
  const repoDir49 = mkdtempSync(join(tmpdir(), 'inf-repo49-'));
  const stateDir49 = mkdtempSync(join(tmpdir(), 'inf-state49-'));
  let bgAEnter49, bgARelease49;
  const bgAEntered49 = new Promise((r) => { bgAEnter49 = r; });
  const bgAGate49 = new Promise((r) => { bgARelease49 = r; });
  const rtA49 = new RawAgentRuntime({
    repoRoot: repoDir49,
    stateDir: stateDir49,
    modelAdapter: {
      name: 'rtA-49',
      contextWindow: 32_000,
      async runTurn() { return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] }; },
      async completeText() {
        bgAEnter49();
        await bgAGate49;
        return SUMMARY('STALE-RUNTIME-A-49');
      }
    }
  });
  const rtB49 = new RawAgentRuntime({
    repoRoot: repoDir49,
    stateDir: stateDir49,
    modelAdapter: {
      name: 'rtB-49',
      contextWindow: 32_000,
      async runTurn() { return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] }; },
      async completeText() {
        return SUMMARY('FRESH-NEW-RUNTIME-B-49');
      }
    }
  });
  t.after(async () => {
    await rtA49.destroy();
    await rtB49.destroy();
  });
  const bot49 = rtA49.createBot({ name: 'Cross-Runtime New Bot 49' });
  const sid49 = rtA49.openBot(bot49.id).sessionId;
  appendDense(rtA49.store, sid49, 10, 200, 'shared-49');
  scheduleBotSummary(
    compactFrom(rtA49.l5()),
    { session: rtA49.store.getSession(sid49), agent: rtA49.store.getAgent(bot49.agentId), repoRoot: repoDir49, stateDir: stateDir49 },
    true
  );
  await bgAEntered49;
  // Runtime B invokes `/new` while Runtime A still holds the SQLite summary lease!
  const newRes49 = await rtB49.handleBotChatCommand(sid49, '/new');
  assert.equal(newRes49?.code, 'compacted', 'Runtime B /new must preempt cross-runtime background lease');
  assert.equal(newRes49?.sessionId, sid49);
  // Now release Runtime A's stale background summary; it must detect lease loss and NOT publish.
  bgARelease49();
  await waitForBotSummary(rtA49.store, sid49);
  const finalSummary49 = rtB49.store.getSession(sid49)?.summary ?? '';
  assert.match(finalSummary49, /DECISION-FRESH-NEW-RUNTIME-B-49/);
  assert.equal(finalSummary49.includes('STALE-RUNTIME-A-49'), false, 'preempted Runtime A summary must never overwrite /new');
  const walText49 = JSON.stringify(rtB49.store.foldMessages(sid49));
  assert.equal(walText49.includes('STALE-RUNTIME-A-49'), false, 'preempted Runtime A summary must never appear in WAL');
});

test('/new renews its lease before the summarizer call [AC:bot-infinite-stream#AC-6]', async (t) => {
  // 50. [AC:bot-infinite-stream#AC-6] `/new` must renew its summary lease before summarization so
  //     a 17s `on_compact` hook + 59s summary call (76s total > 75s initial lease, each under 60s)
  //     still commits cleanly instead of expiring and reporting nothing to compact.
  const origDateNow50 = Date.now;
  let virtualNow50 = origDateNow50();
  const rt50 = makeRuntime({
    name: 'slow-new-renew-50',
    contextWindow: 32_000,
    async runTurn() { return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] }; },
    async completeText() {
      virtualNow50 += 59_000;
      return SUMMARY('SLOW-NEW-RENEWED-50');
    }
  });
  t.after(() => rt50.destroy());
  rt50.extensionRegistry.register({
    id: 'slow-on-compact-50',
    name: 'slow-on-compact-50',
    handlers: {
      on_compact: async () => {
        virtualNow50 += 17_000;
        return {};
      }
    }
  });
  const bot50 = rt50.createBot({ name: 'Slow New Renew Bot 50' });
  const sid50 = rt50.openBot(bot50.id).sessionId;
  appendDense(rt50.store, sid50, 10, 200, 'slow-new-50');
  Date.now = () => virtualNow50;
  try {
    const newRes50 = await rt50.handleBotChatCommand(sid50, '/new');
    assert.equal(newRes50?.code, 'compacted', '/new with 17s on_compact + 59s summary must renew lease and commit');
    assert.match(rt50.store.getSession(sid50)?.summary ?? '', /DECISION-SLOW-NEW-RENEWED-50/);
  } finally {
    Date.now = origDateNow50;
  }
});

test('foreground reuses a successor that commits while checking fit [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 51. [AC:bot-infinite-stream#AC-2] When a 2nd background summary starts AND commits during
  //     `await viewFits()`, shrinking history below `fitHistoryTokens` and removing itself from
  //     `sessions`, foreground must re-check live fit and reuse Job 2's replacement WITHOUT
  //     making a redundant 3rd summary call.
  const f51 = storeFixture(t, { window: 8192 });
  appendDense(f51.store, f51.session.id, 6, 40, 'base-51');
  let j1Enter51, j1Release51;
  const j1Entered51 = new Promise((r) => { j1Enter51 = r; });
  const j1Gate51 = new Promise((r) => { j1Release51 = r; });
  let ct51 = 0;
  f51.host.modelAdapter.completeText = async () => {
    const idx = ++ct51;
    if (idx === 1) {
      j1Enter51();
      await j1Gate51;
      return SUMMARY('j1-51');
    }
    return SUMMARY(`j${idx}-51`);
  };
  const origPrepare51 = f51.host.prepareMessagesForModel.bind(f51.host);
  let committedJ2DuringFit51 = false;
  f51.host.prepareMessagesForModel = async (sess, msgs) => {
    const result = await origPrepare51(sess, msgs);
    if (!committedJ2DuringFit51 && JSON.stringify(result).includes('DECISION-j1-51')) {
      committedJ2DuringFit51 = true;
      // Append enough history for Job 2 to summarize while staying <= 1200 after Job 2 commits!
      appendDense(f51.store, f51.session.id, 16, 25, 'wave2-51');
      scheduleBotSummary(f51.host, f51.context, true);
      await waitForBotSummary(f51.store, f51.session.id);
    }
    return result;
  };
  scheduleBotSummary(f51.host, f51.context, true);
  await j1Entered51;
  const fg51 = autoCompactForTurn(f51.host, f51.context, { force: true, fitHistoryTokens: 1_200 });
  await new Promise((r) => setTimeout(r, 15));
  j1Release51();
  const res51 = await fg51;
  assert.equal(committedJ2DuringFit51, true, 'Job 2 must have completed during viewFits()');
  assert.ok(res51.replaced, 'foreground must reuse Job 2 replacement');
  assert.equal(ct51, 2, 'foreground must NOT trigger a redundant 3rd summary when Job 2 already fit <= 1200');
  const postTokens51 = estimateMessageTokens(
    await origPrepare51(f51.store.getSession(f51.session.id), f51.store.foldMessages(f51.session.id))
  );
  assert.ok(postTokens51 <= 1_200, `history must already fit <= 1200 (got ${postTokens51})`);
});

test('forced compaction joins the other runtime on the same SQLite database [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 52. [AC:bot-infinite-stream#AC-2] When a SECOND runtime/store on the SAME SQLite DB holds
  //     an active background summary job, Runtime A's foreground forced compaction must join and
  //     wait for Runtime B's job instead of failing immediately with `lease_busy`, reusing its
  //     compacted result once Runtime B commits.
  const dir52 = mkdtempSync(join(tmpdir(), 'inf-shared52-'));
  const dbPath52 = join(dir52, 'state.db');
  const storeA52 = new SqliteStateStore(dbPath52);
  const storeB52 = new SqliteStateStore(dbPath52);
  t.after(() => {
    storeA52.db.close();
    storeB52.db.close();
    rmSync(dir52, { recursive: true, force: true });
  });
  const session52 = storeA52.createSession({
    title: 'shared-bot-52',
    mode: 'chat',
    agentId: 'b52',
    metadata: { canonicalBotChat: true, botId: 'b52', userId: 'u1' }
  });
  appendDense(storeA52, session52.id, 14, 360, 'shared-52');
  let bEntered52R, bRelease52;
  const bEntered52 = new Promise((r) => { bEntered52R = r; });
  const bGate52 = new Promise((r) => { bRelease52 = r; });
  let callsA52 = 0;
  let callsB52 = 0;
  const tracesA52 = [];
  const makeHost52 = (store, isB) => ({
    store,
    stateDir: dir52,
    modelAdapter: {
      name: isB ? 'rtB-52' : 'rtA-52',
      contextWindow: 8192,
      async completeText() {
        if (isB) {
          callsB52 += 1;
          bEntered52R();
          await bGate52;
          return SUMMARY('rtB-shared-52');
        }
        callsA52 += 1;
        return SUMMARY('rtA-fg-52');
      }
    },
    extensionRegistry: createExtensionRegistry(),
    turnShapeBySession: new Map(),
    emitTrace(_sid, ev) { if (!isB) tracesA52.push(ev); },
    async prepareMessagesForModel(_s, msgs) { return msgs; }
  });
  const ctx52 = (store) => ({
    session: store.getSession(session52.id),
    agent: { id: 'b52', name: 'b52', role: 'assistant', instructions: '', capabilities: [] },
    repoRoot: dir52,
    stateDir: dir52
  });
  const hostA52 = makeHost52(storeA52, false);
  const hostB52 = makeHost52(storeB52, true);
  scheduleBotSummary(hostB52, ctx52(storeB52), true);
  await bEntered52;
  const fg52 = autoCompactForTurn(hostA52, ctx52(storeA52), { force: true, fitHistoryTokens: 1_200 });
  setTimeout(() => bRelease52(), 15);
  const res52 = await fg52;
  assert.equal(
    tracesA52.some((e) => e.kind === 'compact_skipped' && e.payload?.reason === 'lease_busy'),
    false,
    'Runtime A must join Runtime B on the shared SQLite DB instead of failing with lease_busy'
  );
  assert.ok(res52.replaced, 'Runtime A must receive Runtime B compacted replacement');
  assert.equal(callsB52, 1);
  const postTokens52 = estimateMessageTokens(storeA52.foldMessages(session52.id));
  assert.ok(postTokens52 <= 1_200, `history must shrink <= 1200 (got ${postTokens52})`);
});

test('foreground recovers after the lease expires during a hung background compact hook [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 53. [AC:bot-infinite-stream#AC-2] When a background summary hangs inside `on_compact`,
  //     foreground forced compaction must unblock once the background job's 75s lease expires
  //     (even under a controlled clock), abort the hung hook without writing stale notices,
  //     claim a fresh lease, and complete summarization.
  const origDateNow53 = Date.now;
  let virtualNow53 = origDateNow53();
  let releaseHungHook53;
  const hungHook53 = new Promise((resolve) => { releaseHungHook53 = resolve; });
  let background53;
  Date.now = () => virtualNow53;
  try {
    const f53 = storeFixture(t, { window: 8192 });
    appendDense(f53.store, f53.session.id, 14, 300, 'hung-hook-53');
    let hookEntered53R;
    const hookEntered53 = new Promise((r) => { hookEntered53R = r; });
    let hookCalls53 = 0;
    f53.host.extensionRegistry.register({
      id: 'hung-on-compact-53',
      name: 'hung-on-compact-53',
      handlers: {
        on_compact: async () => {
          hookCalls53 += 1;
          if (hookCalls53 === 1) {
            hookEntered53R();
            await hungHook53;
            return { systemMessage: 'STALE_HUNG_HOOK_53' };
          }
          return {};
        }
      }
    });
    let summaryCalls53 = 0;
    f53.host.modelAdapter.completeText = async () => {
      summaryCalls53 += 1;
      return SUMMARY(`recovered-after-hung-hook-53-${summaryCalls53}`);
    };
    scheduleBotSummary(f53.host, f53.context, true);
    background53 = waitForBotSummary(f53.store, f53.session.id);
    await hookEntered53;
    // Start foreground forced compaction while the background job is wedged inside `on_compact`,
    // then advance the controlled clock past the 75s lease TTL.
    const fg53 = autoCompactForTurn(f53.host, f53.context, { force: true, fitHistoryTokens: 1_200 });
    await new Promise((r) => setTimeout(r, 15));
    virtualNow53 += 76_000;
    const res53 = await fg53;
    assert.ok(res53.replaced, 'foreground must unblock on lease expiry and complete compaction');
    assert.equal(summaryCalls53, 1, 'foreground must invoke summarizer once after evicting wedged background hook');
    const postTokens53 = estimateMessageTokens(f53.store.foldMessages(f53.session.id));
    assert.ok(postTokens53 <= 1_200, `history must shrink <= 1200 after recovering from wedged hook (got ${postTokens53})`);
  } finally {
    Date.now = origDateNow53;
    releaseHungHook53();
    await background53;
  }
});

test('default overflow reuses a concurrent replacement that meets the original fit target [AC:bot-infinite-stream#AC-2]', async (t) => {
  // 54. [AC:bot-infinite-stream#AC-2] On the default overflow path (`{ force: true }` WITHOUT
  //     explicit `fitHistoryTokens`), when Job 2 starts and commits during `await viewFits()` and
  //     already satisfies the original computed `effectiveFit`, foreground must NOT halve `effectiveFit`
  //     against the already-compacted view and must reuse Job 2's replacement with zero 3rd summary call.
  const f54 = storeFixture(t, { window: 8192 });
  // Start with ~3,650 tokens (10 large early + 6 small recent) so initial `effectiveFit` is ~1,825.
  appendDense(f54.store, f54.session.id, 10, 350, 'early-54');
  appendDense(f54.store, f54.session.id, 6, 25, 'recent-54');
  let j1Enter54, j1Release54;
  const j1Entered54 = new Promise((r) => { j1Enter54 = r; });
  const j1Gate54 = new Promise((r) => { j1Release54 = r; });
  let ct54 = 0;
  f54.host.modelAdapter.completeText = async () => {
    const idx = ++ct54;
    if (idx === 1) {
      j1Enter54();
      await j1Gate54;
      return SUMMARY('j1-54');
    }
    return SUMMARY(`j${idx}-54`);
  };
  const origPrepare54 = f54.host.prepareMessagesForModel.bind(f54.host);
  let committedJ2DuringFit54 = false;
  let j2ReplacedSeq54;
  f54.host.prepareMessagesForModel = async (sess, msgs) => {
    const result = await origPrepare54(sess, msgs);
    if (!committedJ2DuringFit54 && JSON.stringify(result).includes('DECISION-j1-54')) {
      committedJ2DuringFit54 = true;
      // Append 22 tiny messages so Job 2 rolls up all remaining large early messages and leaves ~420 tokens (<= ~1,825).
      appendDense(f54.store, f54.session.id, 22, 10, 'wave2-54');
      scheduleBotSummary(f54.host, f54.context, true);
      await waitForBotSummary(f54.store, f54.session.id);
      const latestRow = f54.store.db
        .prepare("SELECT replaces_start AS s, replaces_end AS e FROM session_messages WHERE session_id = ? AND key = 'compact-summary' ORDER BY seq DESC LIMIT 1")
        .get(f54.session.id);
      j2ReplacedSeq54 = latestRow ? { startSeq: latestRow.s, endSeq: latestRow.e } : undefined;
    }
    return result;
  };
  scheduleBotSummary(f54.host, f54.context, true);
  await j1Entered54;
  // Call default overflow path: `{ force: true }` ONLY (no `fitHistoryTokens`!).
  const fg54 = autoCompactForTurn(f54.host, f54.context, { force: true });
  await new Promise((r) => setTimeout(r, 15));
  j1Release54();
  const res54 = await fg54;
  assert.equal(committedJ2DuringFit54, true, 'Job 2 must have committed during viewFits()');
  assert.ok(j2ReplacedSeq54, 'Job 2 must have written a replacement row');
  assert.deepEqual(res54.replaced, j2ReplacedSeq54, 'default overflow path must return Job 2 replacement');
  assert.equal(ct54, 2, 'default overflow path must NOT halve effectiveFit and fire a redundant 3rd summary');
});
