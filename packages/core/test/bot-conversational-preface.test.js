import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { RawAgentRuntime } from '../dist/runtime.js';
import {
  classifySupervisorWork,
  isSlowUserFacingTool,
  isSupervisorAckMessage,
  planSupervisorTurn,
  preToolAckForToolCall,
  supervisorAckKey,
  supervisorModelView
} from '../dist/bots/conversational-preface.js';

const WEB_ACK = '好的，我先联网查一下，马上告诉你。';
const COORD_ACK = '收到，我先查看并安排子任务，马上同步进展。';
const DATA_ACK = '好的，我先去查下数据，马上给你结果。';
const DEFAULT_ACK = '好的，我先查一下，马上回复你。';

test('classifySupervisorWork keeps exact, chat, lookup, and heavy apart', () => {
  assert.equal(classifySupervisorWork('查一下杭州天气', false), 'exact');
  assert.equal(classifySupervisorWork('你好', false), 'exact');
  assert.equal(classifySupervisorWork('只输出 JSON', true), 'exact');
  assert.equal(classifySupervisorWork('仅返回数字', true), 'exact');
  assert.equal(classifySupervisorWork('切回任务 Orion。只回“收到”。', true), 'exact');
  assert.equal(classifySupervisorWork('请保存文档，然后仅回复收到。', true), 'exact');
  assert.equal(classifySupervisorWork('你好', true), 'chat');
  assert.equal(classifySupervisorWork('什么是 RAG？', true), 'chat');
  assert.equal(classifySupervisorWork('查一下杭州天气', true), 'fast_lookup');
  assert.equal(classifySupervisorWork('重构成三个模块并补测试', true), 'heavy');
});

test('planSupervisorTurn acks lookup and heavy work only', () => {
  const chat = planSupervisorTurn({ canonical: true, userText: '你好' });
  assert.deepEqual({ workClass: chat.workClass, preface: chat.preface, lane: chat.lane, ackText: chat.ackText }, {
    workClass: 'chat', preface: 'none', lane: 'inline', ackText: undefined
  });
  const lookup = planSupervisorTurn({ canonical: true, userText: '查一下杭州天气' });
  assert.equal(lookup.workClass, 'fast_lookup');
  assert.equal(lookup.preface, 'ack');
  assert.equal(lookup.lane, 'inline');
  assert.equal(lookup.ackText, WEB_ACK);
  const heavy = planSupervisorTurn({ canonical: true, userText: '重构成三个模块并补测试' });
  assert.equal(heavy.workClass, 'heavy');
  assert.equal(heavy.preface, 'ack');
  assert.equal(heavy.lane, 'background-goal');
  assert.equal(heavy.ackText, COORD_ACK);
  const quiet = planSupervisorTurn({ canonical: false, userText: '查一下杭州天气' });
  assert.equal(quiet.workClass, 'exact');
  assert.equal(quiet.preface, 'none');
  assert.equal(quiet.lane, 'inline');
  assert.equal(quiet.ackText, undefined);
});

test('isSlowUserFacingTool ignores silent housekeeping', () => {
  for (const name of ['web_fetch', 'hotspot_social_product_scan', 'goal_stack', 'mcp_foo', 'browser_open', 'bash', 'read_file']) {
    assert.equal(isSlowUserFacingTool(name), true, name);
  }
  for (const name of ['TodoWrite', 'load_skill', 'tool_search', 'goal_checkpoint', 'memory_prefetch', 'memory_get', 'memory_read', 'load_capability_tool', 'spill_tool_result']) {
    assert.equal(isSlowUserFacingTool(name), false, name);
  }
});

test('preToolAckForToolCall picks a short sentence in the user language', () => {
  assert.equal(preToolAckForToolCall('web_fetch', '查一下'), WEB_ACK);
  assert.equal(preToolAckForToolCall('web_search', '查一下'), WEB_ACK);
  assert.equal(preToolAckForToolCall('browser_open', '查一下'), WEB_ACK);
  assert.equal(preToolAckForToolCall('goal_stack', '安排一下'), COORD_ACK);
  assert.equal(preToolAckForToolCall('spawn_subagent', '安排一下'), COORD_ACK);
  assert.equal(preToolAckForToolCall('hotspot_social_product_scan', '查数据'), DATA_ACK);
  assert.equal(preToolAckForToolCall('mcp_foo', '查数据'), DATA_ACK);
  assert.equal(preToolAckForToolCall('bash', '看一下日志'), DEFAULT_ACK);
  assert.equal(preToolAckForToolCall('web_fetch', 'Check the page'), 'On it — checking the web now and will reply right away.');
  assert.equal(preToolAckForToolCall('goal_dispatch', 'Coordinate the sub-task'), 'Got it — checking and coordinating the sub-task now.');
  assert.equal(preToolAckForToolCall('table_query', 'Query the table'), 'Let me query the data and get right back to you.');
  assert.equal(preToolAckForToolCall('grep_files', 'Find the helper'), 'On it — checking that now and will get right back to you.');
});

test('supervisorModelView is zero-copy until a supervisor ack exists', () => {
  const messages = [{ role: 'user', key: 'user:1' }, { role: 'assistant', key: 'assistant:1' }];
  assert.equal(supervisorModelView(messages), messages);
  assert.equal(isSupervisorAckMessage(undefined), false);
  assert.equal(isSupervisorAckMessage({ key: 'assistant:1' }), false);
  const ack = { role: 'assistant', key: supervisorAckKey('user-1') };
  assert.equal(isSupervisorAckMessage(ack), true);
  const mixed = [...messages, ack];
  const viewed = supervisorModelView(mixed);
  assert.notEqual(viewed, mixed);
  assert.deepEqual(viewed, messages);
});

function toolTurn(id) {
  return {
    stopReason: 'tool_use',
    assistantParts: [{ type: 'tool_call', toolCallId: id, name: 'web_fetch', input: { url: 'not a url' } }]
  };
}

function scriptedAdapter(script) {
  const seen = { calls: 0 };
  const runTurn = async (input) => {
    seen.calls += 1;
    return script(input, seen.calls);
  };
  return {
    seen,
    adapter: {
      name: 'preface-test',
      runTurn,
      async runTurnStream(input, send) {
        const result = await runTurn(input);
        for (const part of result.assistantParts) {
          if (part.type === 'text' && part.text) send({ type: 'text_delta', text: part.text });
          else if (part.type === 'tool_call') send({ type: 'tool_call_start', toolCallId: part.toolCallId, name: part.name });
        }
        send({ type: 'done', stopReason: result.stopReason });
        return result;
      },
      async summarizeMessages() { return 'summary'; },
      async completeText() {
        return JSON.stringify({ verdict: 'stop', category: 'answered', reason: 'done', intents: [] });
      }
    }
  };
}

function ackCount(chunks) {
  return chunks.filter((chunk) => chunk.type === 'text_delta' && String(chunk.text).includes(WEB_ACK)).length;
}

async function runScript(t, prefix, userText, script, options = {}) {
  const { seen, adapter } = scriptedAdapter(script);
  const runtime = new RawAgentRuntime({
    repoRoot: createTempDir(t, `${prefix}-repo-`),
    stateDir: createTempDir(t, `${prefix}-state-`),
    modelAdapter: adapter
  });
  t.after(() => runtime.destroy());
  const chunks = [];
  let sessionId;
  if (options.canonical === false) {
    sessionId = runtime.createChatSession({ title: prefix, message: userText }).id;
  } else {
    const bot = runtime.createBot({ name: prefix });
    sessionId = runtime.openBot(bot.id).sessionId;
    runtime.sendUserMessage(sessionId, userText);
  }
  let toolStarts = 0;
  await runtime.runHumanSession(sessionId, {
    onModelStreamChunk: (chunk) => {
      chunks.push(chunk);
      if (chunk.type !== 'tool_call_start' || chunk.name !== 'web_fetch') return;
      toolStarts += 1;
      if (toolStarts !== 1 || options.expectAck === false) return;
      const ackAt = chunks.findIndex((item) => item.type === 'text_delta' && String(item.text).includes(WEB_ACK));
      assert.ok(ackAt >= 0 && ackAt < chunks.length - 1);
      assert.equal(runtime.store.foldMessages(sessionId).some((message) => message.role === 'tool'), false);
    }
  });
  return { runtime, sessionId, chunks, seen, toolStarts };
}

function persistedAckParts(runtime, sessionId) {
  return runtime.store.foldMessages(sessionId)
    .filter((message) => message.role === 'assistant')
    .flatMap((message) => message.parts)
    .filter((part) => part.type === 'text' && String(part.text).includes(WEB_ACK));
}

test('canonical silent web_fetch streams one ack before the tool and persists it once', async (t) => {
  const run = await runScript(t, 'ack-web', '查一下这个页面', (_input, n) => (
    n < 3 ? toolTurn(`fetch-${n}`) : { stopReason: 'end', assistantParts: [{ type: 'text', text: '查完了。' }] }
  ));
  assert.ok(run.seen.calls >= 2);
  assert.ok(run.toolStarts >= 2);
  assert.equal(ackCount(run.chunks), 1);
  const acks = persistedAckParts(run.runtime, run.sessionId);
  assert.equal(acks.length, 1);
  assert.equal(acks[0].text, WEB_ACK);
  const first = run.runtime.store.foldMessages(run.sessionId).find((message) => message.role === 'assistant');
  assert.equal(first.parts[0].text, WEB_ACK);
  assert.equal(first.parts[1].type, 'tool_call');
  assert.equal(first.parts[1].name, 'web_fetch');
});

test('canonical text before web_fetch is not duplicated by a synthetic ack on later steps', async (t) => {
  const opening = '我先看这个页面。';
  const run = await runScript(t, 'ack-own', '查一下这个页面', (_input, n) => {
    if (n === 1) {
      return {
        stopReason: 'tool_use',
        assistantParts: [
          { type: 'text', text: opening },
          { type: 'tool_call', toolCallId: 'own-1', name: 'web_fetch', input: { url: 'not a url' } }
        ]
      };
    }
    if (n === 2) return toolTurn('own-2');
    return { stopReason: 'end', assistantParts: [{ type: 'text', text: '查完了。' }] };
  }, { expectAck: false });
  assert.ok(run.toolStarts >= 2);
  assert.equal(ackCount(run.chunks), 0);
  assert.equal(persistedAckParts(run.runtime, run.sessionId).length, 0);
  const first = run.runtime.store.foldMessages(run.sessionId).find((message) => message.role === 'assistant');
  assert.equal(first.parts[0].text, opening);
  assert.equal(first.parts.some((part) => part.type === 'tool_call' && part.name === 'web_fetch'), true);
});

test('strict JSON output and pure chat get no synthetic ack', async (t) => {
  const strict = await runScript(t, 'ack-json', '只输出 JSON', (_input, n) => (
    n === 1 ? toolTurn('json-1') : { stopReason: 'end', assistantParts: [{ type: 'text', text: '{"ok":true}' }] }
  ), { expectAck: false });
  assert.equal(ackCount(strict.chunks), 0);
  assert.equal(persistedAckParts(strict.runtime, strict.sessionId).length, 0);

  const chat = await runScript(t, 'ack-chat', '你好', () => (
    { stopReason: 'end', assistantParts: [{ type: 'text', text: '你好，我在。' }] }
  ), { expectAck: false });
  assert.equal(ackCount(chat.chunks), 0);
  assert.equal(persistedAckParts(chat.runtime, chat.sessionId).length, 0);
  assert.equal(chat.runtime.store.foldMessages(chat.sessionId).some((message) => JSON.stringify(message.parts).includes(WEB_ACK)), false);
});

test('non-canonical sessions stay free of synthetic acks', async (t) => {
  const run = await runScript(t, 'ack-eval', '查一下这个页面', (_input, n) => (
    n === 1 ? toolTurn('eval-1') : { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] }
  ), { canonical: false, expectAck: false });
  assert.equal(run.runtime.getSession(run.sessionId).metadata.canonicalBotChat, undefined);
  assert.equal(ackCount(run.chunks), 0);
  assert.equal(persistedAckParts(run.runtime, run.sessionId).length, 0);
});

test('silent housekeeping tools do not get a synthetic ack', async (t) => {
  const run = await runScript(t, 'ack-todo', '查一下这个页面', (_input, n) => (
    n === 1
      ? { stopReason: 'tool_use', assistantParts: [{ type: 'tool_call', toolCallId: 'todo-1', name: 'TodoWrite', input: { todos: [] } }] }
      : { stopReason: 'end', assistantParts: [{ type: 'text', text: '记好了。' }] }
  ), { expectAck: false });
  assert.equal(ackCount(run.chunks), 0);
  assert.equal(persistedAckParts(run.runtime, run.sessionId).length, 0);
});
