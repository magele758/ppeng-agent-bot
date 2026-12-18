import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import {
  BotGoalService,
  DEFAULT_REALTIME_VOICE_SETTINGS,
  RawAgentRuntime,
  type RealtimeVoiceSettings,
  type RealtimeVoiceSseEvent,
  type ToolContract,
} from '@ppeng/agent-core';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  buildVoiceSessionInstructions,
  isReadOnlyVoiceTool,
  probeRealtimeVoiceHealth,
  RealtimeVoiceBridgeManager,
  type RealtimeWebSocketLike,
} from '../dist/realtime-voice-bridge.js';

const settings: RealtimeVoiceSettings = {
  ...DEFAULT_REALTIME_VOICE_SETTINGS,
  enabled: true,
  endpointUrl: 'ws://voice.example:8795/v1/realtime',
  instructions: 'Spell out uncommon acronyms.',
};

class FakeSocket extends EventTarget implements RealtimeWebSocketLike {
  readyState = 0;
  closeCount = 0;
  readonly sent: Record<string, any>[] = [];
  private readonly toolOutputs = new EventEmitter();

  send(data: string): void {
    assert.equal(this.readyState, 1, 'only an open WebSocket can send');
    const message = JSON.parse(data);
    this.sent.push(message);
    if (message.item?.type === 'function_call_output') {
      this.toolOutputs.emit(`tool:${message.item.call_id}`);
    }
  }

  async waitForToolOutput(callId: string): Promise<void> {
    await once(this.toolOutputs, `tool:${callId}`, { signal: AbortSignal.timeout(2000) });
  }

  close(): void {
    this.closeCount++;
    this.remoteClose();
  }

  remoteClose(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }

  receive(event: Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}

function boot(t: TestContext, { tools = [], idleTimeoutMs, disconnectGraceMs, approvalTimeoutMs, monitorIntervalMs, floorOptions, wakeGoalScheduler, fetchFn }: {
  tools?: ToolContract[];
  idleTimeoutMs?: number;
  disconnectGraceMs?: number;
  approvalTimeoutMs?: number;
  monitorIntervalMs?: number;
  floorOptions?: { silenceGuardMs?: number; toolCooldownMs?: number };
  wakeGoalScheduler?: () => void;
  fetchFn?: typeof fetch;
} = {}) {
  const dir = createTempDir(t, 'realtime-voice-bridge-');
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    extraTools: tools,
    modelAdapter: {
      name: 'voice-test',
      async runTurn() { return { stopReason: 'end', assistantParts: [] }; },
      async summarizeMessages() { return ''; },
    },
  });
  const sockets: FakeSocket[] = [];
  const endpoints: string[] = [];
  const manager = new RealtimeVoiceBridgeManager(runtime, {
    idleTimeoutMs,
    disconnectGraceMs,
    approvalTimeoutMs,
    monitorIntervalMs,
    floorOptions,
    wakeGoalScheduler,
    fetchFn,
    webSocketFactory(url) {
      endpoints.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  t.after(async () => {
    manager.destroy();
    await runtime.destroy();
  });
  const session = runtime.store.createSession({ title: 'Voice test', mode: 'chat', agentId: 'general' });
  return { dir, runtime, sessionId: session.id, manager, sockets, endpoints };
}

async function handshake(socket: FakeSocket): Promise<void> {
  socket.open();
  socket.receive({ type: 'session.created', session: { id: 'upstream-session' } });
  await nextTick();
  socket.receive({ type: 'session.updated', session: { id: 'upstream-session' } });
  await nextTick();
}

function functionCall(socket: FakeSocket, callId: string, name: string, args = '{}'): void {
  socket.receive({
    type: 'response.function_call_arguments.done',
    response_id: 'response-1',
    item_id: 'item-1',
    call_id: callId,
    name,
    arguments: args,
  });
}

test('probes derived health URL and reports sessions, capacity and latency [AC:realtime-voice#AC-2]', async () => {
  const result = await probeRealtimeVoiceHealth(' wss://voice.example:8443/v1/realtime?model=custom ', async (url, init) => {
    assert.equal(String(url), 'https://voice.example:8443/health');
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init.signal.aborted, false);
    return Response.json({ ok: true, sessions: 2, capacity: 6 });
  });
  assert.equal(result.ok, true);
  assert.equal(result.healthUrl, 'https://voice.example:8443/health');
  assert.equal(result.sessions, 2);
  assert.equal(result.capacity, 6);
  assert.ok(Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
});

test('health converts missing, invalid, refused, and non-OK endpoints to diagnostic results [AC:realtime-voice#AC-2]', async () => {
  for (const endpoint of ['', 'https://voice.example/health']) {
    const result = await probeRealtimeVoiceHealth(endpoint, async () => {
      assert.fail('invalid endpoint must be rejected without a fetch');
    });
    assert.equal(result.ok, false);
    assert.equal(result.healthUrl, '');
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /invalid endpoint must be rejected without a fetch/);
  }
  const failed = await probeRealtimeVoiceHealth(settings.endpointUrl, async () => {
    throw new Error('connection refused');
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.healthUrl, 'http://voice.example:8795/health');
  assert.match(failed.error ?? '', /connection refused/i);
  const unavailable = await probeRealtimeVoiceHealth(settings.endpointUrl, async () => {
    return new Response('capacity exhausted', { status: 503 });
  });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error ?? '', /503/);
});

test('health aborts a stalled request at the four-second deadline [AC:realtime-voice#AC-2]', async (t) => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 4000);
    return controller.signal;
  });
  const pending = probeRealtimeVoiceHealth(settings.endpointUrl, async (_url, init) => {
    assert.equal(init?.signal, controller.signal);
    return new Promise<Response>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
  });
  controller.abort(new DOMException('Deadline reached', 'TimeoutError'));
  const result = await pending;
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /timed out after 4 seconds/);
});

test('instructions carry the agent persona and recent visible dialogue into the call [AC:realtime-voice#AC-3]', (t) => {
  const { runtime } = boot(t);
  const agent = {
    id: 'voice-guide',
    name: 'Trail guide',
    role: 'guide',
    instructions: 'Always check trail closures.',
    capabilities: [],
  };
  runtime.store.upsertAgent(agent);
  const session = runtime.store.createSession({ title: 'Hiking', mode: 'chat', agentId: agent.id });
  runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'We are walking near the coast.' }]);
  runtime.store.appendMessage(session.id, 'assistant', [
    { type: 'reasoning', text: 'Private backstage thought.' },
    { type: 'text', text: 'I suggest the lighthouse trail.' },
  ]);
  runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Retracted planning detail.' }], { key: 'retracted' });
  runtime.store.hideByKey(session.id, 'retracted');
  const revoked = runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Shared detail.' }]);
  assert.ok(revoked.seq);
  runtime.store.setDaemonControl(`bot.sharedExposure:${session.id}`, {
    revoked: [{ fromSeq: revoked.seq, toSeq: revoked.seq, startedAt: revoked.createdAt, endedAt: revoked.createdAt }]
  });
  runtime.store.appendReplacement(session.id, {
    startSeq: revoked.seq, endSeq: revoked.seq, role: 'assistant',
    parts: [{ type: 'text', text: 'Paraphrased shared detail.' }]
  });
  const text = buildVoiceSessionInstructions(runtime, session.id, settings);
  assert.match(text, /Trail guide/);
  assert.match(text, /Always check trail closures/);
  assert.match(text, /walking near the coast/);
  assert.match(text, /lighthouse trail/);
  assert.doesNotMatch(text, /Private backstage thought|Retracted planning detail/);
  assert.doesNotMatch(text, /Paraphrased shared detail/);
  assert.match(text, /Spell out uncommon acronyms/);
  assert.match(text, /concise|brief/i);
  assert.match(buildVoiceSessionInstructions(runtime, session.id, settings, 'Use kilometres.'), /Use kilometres/);

  const bot = runtime.createBot({ name: 'Harbour watch', description: 'Check tide tables before advising.' });
  const botText = buildVoiceSessionInstructions(runtime, bot.canonicalSessionId, settings);
  assert.match(botText, /Harbour watch/);
  assert.match(botText, /Check tide tables before advising/);
  runtime.store.updateSession(session.id, { metadata: { ...session.metadata, botId: bot.id } });
  const spoofedText = buildVoiceSessionInstructions(runtime, session.id, settings);
  assert.match(spoofedText, /Trail guide/);
  assert.doesNotMatch(spoofedText, /Harbour watch|Check tide tables/);
});

test('negotiates GA formats, bounds pending audio, and fans out realtime audio and captions [AC:realtime-voice#AC-3]', async (t) => {
  const { manager, sessionId, sockets, endpoints } = boot(t);
  const call = manager.start(sessionId, { ...settings, audioFormat: 'g711_ulaw_8khz' }, {
    instructions: 'Use kilometres.',
    voiceLabel: 'Local voice',
  });
  const { callId } = call;
  const socket = sockets[0];
  assert.deepEqual(endpoints, [settings.endpointUrl]);
  assert.deepEqual(call, { callId, sessionId, audioFormat: 'g711_ulaw_8khz', voiceLabel: 'Local voice' });
  assert.equal(manager.hasCall(sessionId, callId), true);
  const events: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, (event) => events.push(event));
  assert.deepEqual(events, [{ type: 'voice_state', callId, phase: 'connecting' }]);

  const frames = Array.from({ length: 29 }, (_, i) => Buffer.from([i]).toString('base64'));
  for (const frame of frames) assert.equal(manager.appendAudio(sessionId, callId, frame), true);
  socket.open();
  assert.deepEqual(socket.sent, []);
  socket.receive({ type: 'session.created' });
  await nextTick();
  assert.deepEqual(socket.sent.map((event) => event.type), ['session.update']);
  assert.equal(socket.sent[0].session.type, 'realtime');
  assert.match(socket.sent[0].session.instructions, /Use kilometres/);
  assert.deepEqual(socket.sent[0].session.audio.input.format, { type: 'audio/pcmu' });
  assert.deepEqual(socket.sent[0].session.audio.output.format, { type: 'audio/pcmu' });
  socket.receive({ type: 'session.updated' });
  await nextTick();

  const lateEvents: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, (event) => lateEvents.push(event));
  assert.deepEqual(lateEvents, [{ type: 'voice_state', callId, phase: 'listening' }]);
  const silence = 'AAAAAA==';
  assert.equal(manager.appendAudio(sessionId, callId, silence), true);
  assert.deepEqual(socket.sent.slice(1), [...frames.slice(-25), silence].map((audio) => ({
    type: 'input_audio_buffer.append',
    audio,
  })));

  socket.receive({ type: 'response.created', response: { id: 'r1' } });
  socket.receive({ type: 'response.output_audio.delta', response_id: 'r1', item_id: 'i1', delta: 'AAAA' });
  socket.receive({ type: 'response.output_audio_transcript.delta', response_id: 'r1', item_id: 'i1', delta: 'Hello' });
  socket.receive({ type: 'response.done', response: { id: 'r1', status: 'completed' } });
  await nextTick();
  const live = [
    { type: 'voice_state', callId, phase: 'speaking' },
    { type: 'audio_delta', callId, responseId: 'r1', itemId: 'i1', delta: 'AAAA', audioFormat: 'g711_ulaw_8khz' },
    { type: 'transcript_delta', callId, responseId: 'r1', itemId: 'i1', delta: 'Hello' },
    { type: 'response_done', callId, responseId: 'r1', status: 'completed' },
    { type: 'voice_state', callId, phase: 'listening' },
  ];
  assert.deepEqual(events.slice(-live.length), live);
  assert.deepEqual(lateEvents.slice(1), live);

  socket.receive({ type: 'error', error: { message: 'Voice stream overloaded' } });
  await nextTick();
  assert.ok(events.some((event) => event.type === 'error' && event.message.includes('Voice stream overloaded')));
});

test('barge-in and controls preserve wire order and close when the last subscriber disconnects [AC:realtime-voice#AC-4]', async (t) => {
  const { manager, sessionId, sockets } = boot(t);
  const { callId } = manager.start(sessionId, settings);
  const events: RealtimeVoiceSseEvent[] = [];
  const unsubscribe = manager.subscribe(sessionId, callId, (event) => events.push(event));
  const unsubscribeOther = manager.subscribe(sessionId, callId, () => {});
  assert.ok(unsubscribe);
  assert.ok(unsubscribeOther);
  const socket = sockets[0];
  await handshake(socket);
  assert.deepEqual(socket.sent[0].session.audio.input.format, { type: 'audio/pcm', rate: 24000 });

  socket.receive({ type: 'response.created', response: { id: 'r1' } });
  socket.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 320 });
  socket.receive({ type: 'input_audio_buffer.speech_stopped', audio_end_ms: 960 });
  await nextTick();
  assert.deepEqual(events.slice(-4), [
    { type: 'voice_state', callId, phase: 'speaking' },
    { type: 'speech_started', callId, audioStartMs: 320 },
    { type: 'voice_state', callId, phase: 'listening' },
    { type: 'speech_stopped', callId, audioEndMs: 960 },
  ]);
  assert.equal(manager.control(sessionId, callId, { action: 'cancel' }), true);
  assert.equal(manager.control(sessionId, callId, { action: 'greet' }), true);
  assert.equal(manager.control(sessionId, callId, { action: 'prompt', text: 'How far is it?' }), true);
  assert.deepEqual(socket.sent.slice(1), [
    { type: 'response.cancel' },
    { type: 'response.create' },
    {
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How far is it?' }] },
    },
    { type: 'response.create' },
  ]);
  unsubscribeOther();
  assert.equal(socket.closeCount, 0);
  unsubscribe();
  assert.equal(socket.closeCount, 1);
  assert.equal(manager.subscribe(sessionId, callId, () => {}), undefined);
  assert.equal(manager.hangup(sessionId, callId), false);
});

test('replacement, upstream closure, hangup and destroy release the exact call [AC:realtime-voice#AC-4]', async (t) => {
  const { manager, sessionId, runtime, sockets } = boot(t);
  const otherSession = runtime.store.createSession({ title: 'Other', mode: 'chat', agentId: 'general' });
  const old = manager.start(sessionId, settings);
  const other = manager.start(otherSession.id, settings);
  const oldEvents: RealtimeVoiceSseEvent[] = [];
  let oldStreamClosed = 0;
  manager.subscribe(sessionId, old.callId, (event) => oldEvents.push(event), () => oldStreamClosed++);
  const replacement = manager.start(sessionId, settings);
  assert.notEqual(old.callId, replacement.callId);
  assert.equal(oldStreamClosed, 1);
  assert.equal(sockets[0].closeCount, 1);
  assert.equal(sockets[1].closeCount, 0);
  assert.equal(manager.hasCall(sessionId, old.callId), false);
  assert.equal(manager.hasCall(otherSession.id, replacement.callId), false);
  assert.equal(manager.hangup(sessionId, old.callId), false);
  assert.equal(manager.appendAudio(otherSession.id, replacement.callId, 'AAAA'), false);
  assert.equal(manager.control(otherSession.id, replacement.callId, { action: 'greet' }), false);
  assert.equal(oldEvents.at(-1)?.type, 'voice_state');

  let replacementClosed = 0;
  manager.subscribe(sessionId, replacement.callId, () => {}, () => replacementClosed++);
  sockets[2].remoteClose();
  await nextTick();
  assert.equal(replacementClosed, 1);
  assert.equal(manager.subscribe(sessionId, replacement.callId, () => {}), undefined);

  assert.equal(manager.hangup(otherSession.id, other.callId), true);
  assert.equal(sockets[1].closeCount, 1);

  const final = manager.start(sessionId, settings);
  let finalClosed = 0;
  manager.subscribe(sessionId, final.callId, () => {}, () => finalClosed++);
  manager.destroy();
  manager.destroy();
  assert.equal(finalClosed, 1);
  assert.equal(sockets[3].closeCount, 1);
  assert.equal(manager.appendAudio(sessionId, final.callId, 'AAAA'), false);
});

test('a stalled handshake is collected even while the browser sends audio [AC:realtime-voice#AC-4]', async (t) => {
  const { manager, sessionId, sockets } = boot(t, { idleTimeoutMs: 35 });
  const { callId } = manager.start(sessionId, settings);
  let frames = 0;
  const interval = setInterval(() => {
    if (manager.appendAudio(sessionId, callId, 'AAAA')) frames++;
  }, 3);
  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('connecting call remained active')), 1000);
      manager.subscribe(sessionId, callId, () => {}, () => {
        clearTimeout(deadline);
        resolve();
      });
    });
  } finally {
    clearInterval(interval);
  }
  assert.ok(frames > 0);
  assert.equal(sockets[0].closeCount, 1);
  assert.equal(manager.hangup(sessionId, callId), false);
});

function tool(name: string, fields: Partial<ToolContract> & { readOnly?: boolean } = {}): ToolContract & { readOnly?: boolean } {
  return {
    name,
    description: 'Look up trail status',
    inputSchema: { type: 'object', properties: { trail: { type: 'string' } } },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute() { return { ok: true, content: 'Trail is open.' }; },
    ...fields,
  };
}

test('read-only classification requires an explicit safe tool and excludes approval hooks [AC:realtime-voice#AC-5]', () => {
  assert.equal(isReadOnlyVoiceTool(tool('memory_get')), true);
  assert.equal(isReadOnlyVoiceTool(tool('trail_status', { readOnly: true })), true);
  assert.equal(isReadOnlyVoiceTool(tool('memory_set')), false);
  assert.equal(isReadOnlyVoiceTool(tool('read_file', { needsApproval: () => false })), false);
  assert.equal(isReadOnlyVoiceTool(tool('read_file', { readOnly: true })), true);
});

test('only session-authorized read-only tools run and fish resumes without response.create [AC:realtime-voice#AC-5]', async (t) => {
  const executions: unknown[] = [];
  const execute: ToolContract['execute'] = async (ctx, args) => {
    executions.push({ sessionId: ctx.session.id, agentId: ctx.agent.id, args });
    return { ok: true, content: 'Trail is open.' };
  };
  const { manager, sessionId, runtime, sockets } = boot(t, { tools: [
    tool('trail_status', { readOnly: true, execute }),
    tool('other_status', { readOnly: true, execute }),
    tool('trail_update', { sideEffectLevel: 'workspace', execute }),
    tool('approved_status', { readOnly: true, needsApproval: () => true, execute }),
  ] });
  runtime.store.updateSession(sessionId, {
    metadata: { allowedTools: ['trail_status', 'trail_update', 'approved_status'] },
  });
  const { callId } = manager.start(sessionId, { ...settings, enableDualBrain: false });
  const events: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, (event) => events.push(event));
  const socket = sockets[0];
  await handshake(socket);
  assert.deepEqual(socket.sent[0].session.tools, [{
    type: 'function',
    name: 'trail_status',
    description: 'Look up trail status',
    parameters: { type: 'object', properties: { trail: { type: 'string' } } },
  }]);

  const accepted = socket.waitForToolOutput('accepted');
  functionCall(socket, 'accepted', 'trail_status', '{"trail":"lighthouse"}');
  await accepted;
  functionCall(socket, 'unlisted', 'other_status');
  functionCall(socket, 'write', 'trail_update');
  functionCall(socket, 'requires-approval', 'approved_status');
  functionCall(socket, 'bad-args', 'trail_status', '[]');
  await nextTick();

  assert.deepEqual(executions, [{ sessionId, agentId: 'general', args: { trail: 'lighthouse' } }]);
  assert.deepEqual(socket.sent.slice(1).map((m) => m.type), Array(5).fill('conversation.item.create'));
  const outputs = new Map(socket.sent.slice(1).map((m) => {
    assert.equal(m.item.type, 'function_call_output');
    return [m.item.call_id, m.item.output];
  }));
  assert.match(outputs.get('accepted'), /Trail is open/);
  for (const id of ['unlisted', 'write', 'requires-approval', 'bad-args']) {
    assert.ok(JSON.parse(outputs.get(id)).error, id);
  }
  assert.deepEqual(events.filter((event) => event.type === 'tool_call' && event.toolCallId === 'accepted').map((event) => event.status), ['running', 'done']);

  runtime.store.updateSession(sessionId, { metadata: { allowedTools: ['other_status'] } });
  const denied = socket.waitForToolOutput('revoked');
  functionCall(socket, 'revoked', 'trail_status', '{"trail":"lighthouse"}');
  await denied;
  assert.equal(executions.length, 1);
  const revoked = socket.sent.at(-1);
  assert.equal(revoked?.type, 'conversation.item.create');
  assert.equal(revoked?.item.call_id, 'revoked');
  assert.ok(JSON.parse(revoked?.item.output).error);
});

test('transcript final is written once per item and disabled features do not run [AC:realtime-voice#AC-5]', async (t) => {
  const execute = t.mock.fn<ToolContract['execute']>(async () => ({ ok: true, content: 'Tool result' }));
  const { manager, sessionId, runtime, sockets } = boot(t, { tools: [tool('voice_lookup', { readOnly: true, execute })] });
  const { callId } = manager.start(sessionId, settings);
  const events: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, (event) => events.push(event));
  const socket = sockets[0];
  await handshake(socket);
  const append = t.mock.method(runtime.store, 'appendMessage');
  const done = {
    type: 'response.output_audio_transcript.done',
    response_id: 'response-1',
    item_id: 'item-1',
    transcript: '  We reached the lighthouse.  ',
  };
  socket.receive(done);
  socket.receive(done);
  socket.receive({ ...done, item_id: 'empty', transcript: '  ' });
  await nextTick();
  assert.equal(append.mock.callCount(), 1);
  const [message] = runtime.store.listMessages(sessionId);
  assert.deepEqual(message.parts, [{ type: 'text', text: 'We reached the lighthouse.' }]);
  assert.equal(message.role, 'assistant');
  assert.equal(message.key, `realtime-voice:${callId}:item-1`);
  assert.ok(events.some((event) => event.type === 'transcript_done' && event.itemId === 'item-1' && event.persisted === true));

  const nextCall = manager.start(sessionId, { ...settings, enableTools: false, persistTranscript: false, enableDualBrain: false });
  const nextSocket = sockets[1];
  const nextEvents: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, nextCall.callId, (event) => nextEvents.push(event));
  await handshake(nextSocket);
  assert.deepEqual(nextSocket.sent[0].session.tools ?? [], []);
  const afterHandshake = nextSocket.sent.length;
  nextSocket.receive(done);
  functionCall(nextSocket, 'disabled', 'voice_lookup');
  await nextTick();
  assert.equal(append.mock.callCount(), 1);
  assert.equal(execute.mock.callCount(), 0);
  assert.ok(nextEvents.some((event) => event.type === 'transcript_done' && event.persisted === false));
  const afterTool = nextSocket.sent.slice(afterHandshake);
  assert.deepEqual(afterTool.map((m) => m.type), ['conversation.item.create']);
  assert.ok(JSON.parse(afterTool[0].item.output).error);

  const repeatedIdCall = manager.start(sessionId, settings);
  const repeatedIdSocket = sockets[2];
  await handshake(repeatedIdSocket);
  repeatedIdSocket.receive({ ...done, transcript: 'A second call uses the same upstream item ID.' });
  await nextTick();
  assert.equal(append.mock.callCount(), 2);
  assert.deepEqual(runtime.store.listMessages(sessionId).map((entry) => entry.key), [
    `realtime-voice:${callId}:item-1`,
    `realtime-voice:${repeatedIdCall.callId}:item-1`,
  ]);
});

test('probeRealtimeVoiceHealth blocks link-local metadata IP and oversized response bodies [AC:realtime-voice#AC-2]', async () => {
  let called = 0;
  for (const url of [
    'ws://169.254.169.254/v1/realtime',
    'ws://[fe80::1]:8795/v1/realtime',
    'ws://[fe90::1]:8795/v1/realtime',
    'ws://[::ffff:169.254.169.254]:8795/v1/realtime',
  ]) {
    const blocked = await probeRealtimeVoiceHealth(url, async () => {
      called += 1;
      return new Response(JSON.stringify({ ok: true }));
    });
    assert.equal(blocked.ok, false, url);
    assert.match(blocked.error ?? '', /link-local metadata/i, url);
  }
  assert.equal(called, 0);

  const oversized = await probeRealtimeVoiceHealth('ws://127.0.0.1:8795/v1/realtime', async () => {
    return new Response('x'.repeat(70_000), { status: 200 });
  });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error ?? '', /size limit/i);
});

test('voice history seeds dialogue after session.updated and before startup audio [AC:realtime-agent-v2#AC-2]', async t => {
  const { runtime, manager, sockets, sessionId } = boot(t);
  runtime.store.appendMessage(sessionId, 'user', [{ type: 'text', text: 'First useful question.' }]);
  for (let i = 0; i < 14; i++) {
    runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'tool_call', toolCallId: `tool-${i}`, name: 'lookup', input: {} }]);
  }
  runtime.store.appendMessage(sessionId, 'assistant', [{ type: 'text', text: 'A useful recent answer.' }]);
  const { callId } = manager.start(sessionId, settings);
  const socket = sockets[0];
  socket.open();
  manager.appendAudio(sessionId, callId, 'AAAA');
  socket.receive({ type: 'session.created' });
  await nextTick();
  assert.deepEqual(socket.sent.map(message => message.type), ['session.update']);
  socket.receive({ type: 'session.updated' });
  assert.deepEqual(socket.sent.slice(1).map(message => message.type), [
    'conversation.item.create', 'conversation.item.create', 'conversation.item.create', 'input_audio_buffer.append',
  ]);
  assert.deepEqual(socket.sent.slice(1, 4).map(message => message.item.role), ['user', 'assistant', 'assistant']);
  assert.match(socket.sent[1].item.content[0].text, /First useful question/);
  assert.match(socket.sent[2].item.content[0].text, /\[tool lookup -> called\]/);
  assert.match(socket.sent[3].item.content[0].text, /A useful recent answer/);
});

test('hangup runs post-call hooks and emits a realtime_voice turn_end trace [AC:realtime-agent-v2#AC-2] [AC:realtime-agent-v2#AC-7]', async t => {
  const { runtime, manager, sockets, sessionId } = boot(t);
  const traces: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  t.mock.method(runtime, 'emitTraceEvent', (_sid: string, event: { kind: string; payload: Record<string, unknown> }) => {
    traces.push(event);
  });
  const { callId } = manager.start(sessionId, settings);
  manager.subscribe(sessionId, callId, () => {});
  const socket = sockets[0];
  await handshake(socket);
  manager.control(sessionId, callId, { action: 'prompt', text: '请帮我盯着构建进度' });
  socket.receive({
    type: 'response.output_audio_transcript.done',
    response_id: 'r1',
    item_id: 'a1',
    transcript: '好的，我帮你盯着构建进度，有消息立刻通知你。',
  });
  await delay(30);
  assert.equal(manager.hangup(sessionId, callId), true);
  for (let i = 0; i < 40 && !traces.some(e => e.kind === 'turn_end' && e.payload.source === 'realtime_voice'); i++) {
    await delay(15);
  }
  const trace = traces.find(e => e.kind === 'turn_end' && e.payload.source === 'realtime_voice');
  assert.ok(trace, 'expected post-call turn_end trace event');
  assert.equal(trace.payload.callId, callId);
  assert.equal(trace.payload.finishPromiseDetected, true);
});

test('live local read_file runs without approval and redacts credentials with TTS-safe speech output [AC:realtime-agent-v2#AC-3]', async (t) => {
  const secret = 'sk-exampleSensitiveToken123';
  const envSecret = 'env-super-secret-voice-token-999';
  const prevEnv = process.env.VOICE_TEST_API_KEY;
  process.env.VOICE_TEST_API_KEY = envSecret;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.VOICE_TEST_API_KEY;
    else process.env.VOICE_TEST_API_KEY = prevEnv;
  });
  const { dir, manager, runtime, sessionId, sockets } = boot(t);
  writeFileSync(join(dir, 'status.txt'), `Status ready. API key: ${secret} env: ${envSecret}\n`, 'utf8');
  runtime.store.updateSession(sessionId, { metadata: { allowedTools: ['read_file'] } });
  const { callId } = manager.start(sessionId, settings);
  manager.subscribe(sessionId, callId, () => {});
  const socket = sockets[0];
  await handshake(socket);
  const output = socket.waitForToolOutput('secret');
  functionCall(socket, 'secret', 'read_file', JSON.stringify({ path: 'status.txt' }));
  await output;
  const result = socket.sent.find(message => message.item?.call_id === 'secret');
  assert.ok(result);
  assert.equal(result.item.output.includes(secret), false);
  assert.equal(result.item.output.includes(envSecret), false);
  assert.match(result.item.output, /（已隐藏敏感信息）/);
  assert.doesNotMatch(result.item.output, /\[REDACTED:/);
  await delay(30);
  const history = runtime.store.foldMessages(sessionId);
  assert.deepEqual(history.map(message => message.role), ['assistant', 'tool']);
  const resultPart = history[1]!.parts[0]!;
  assert.equal(resultPart.type, 'tool_result');
  if (resultPart.type === 'tool_result') {
    assert.match(resultPart.content, /\[REDACTED:VOICE_TEST_API_KEY\]/);
    assert.equal(resultPart.content.includes(envSecret), false);
  }
});

test('tool_search hot-plugs discovered read-only tools via session.update and executes them [AC:realtime-agent-v2#AC-3]', async t => {
  const quoteExec = t.mock.fn(async () => ({ ok: true, content: 'ACME 142.50 USD' }));
  const quoteTool = tool('quote_get', { description: 'Fetch live stock quote ticker', execute: quoteExec });
  const { manager, sessionId, sockets } = boot(t, { tools: [quoteTool] });
  const { callId } = manager.start(sessionId, settings);
  manager.subscribe(sessionId, callId, () => {});
  const socket = sockets[0];
  await handshake(socket);
  const initialNames = (socket.sent[0].session.tools as Array<{ name: string }>).map(item => item.name);
  assert.equal(initialNames.includes('quote_get'), false, 'cold domain tool should not be in initial budget');
  assert.equal(initialNames.includes('tool_search'), true);

  const searchDone = socket.waitForToolOutput('search-1');
  functionCall(socket, 'search-1', 'tool_search', JSON.stringify({ query: 'quote_get' }));
  await searchDone;
  const hotUpdate = socket.sent.slice(1).find(m => m.type === 'session.update');
  assert.ok(hotUpdate, 'expected session.update after tool_search hot-plug');
  assert.equal(hotUpdate.session.type, 'realtime');
  assert.ok((hotUpdate.session.tools as Array<{ name: string }>).some(item => item.name === 'quote_get'));

  const quoteDone = socket.waitForToolOutput('quote-1');
  functionCall(socket, 'quote-1', 'quote_get', JSON.stringify({ symbol: 'ACME' }));
  await quoteDone;
  assert.equal(quoteExec.mock.callCount(), 1);
  const quoteOut = socket.sent.find(m => m.item?.call_id === 'quote-1');
  assert.match(String(quoteOut?.item.output ?? ''), /ACME 142\.50 USD/);
});

test('voice WAL retries the reserved user slot before the assistant, and filters waiting fillers [AC:realtime-agent-v2#AC-1]', async t => {
  const { runtime, manager, sockets, sessionId } = boot(t);
  const { callId } = manager.start(sessionId, settings);
  const events = new EventEmitter();
  const doneEvents: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, event => {
    if (event.type === 'user_transcript_done') doneEvents.push(event);
    events.emit(event.type, event);
  });
  await handshake(sockets[0]);
  runtime.store.claimWriter(sessionId, 'text-writer');
  try {
    const finished = once(events, 'user_transcript_done', { signal: AbortSignal.timeout(2000) });
    const socket = sockets[0];
    socket.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 50 });
    assert.equal(manager.appendAudio(sessionId, callId, 'AAAA'), true);
    socket.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'u', audio_end_ms: 550 });
    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'u' });
    socket.receive({ type: 'response.output_audio_transcript.done', item_id: 'a', transcript: 'You reached the lighthouse.' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', transcript: 'I reached the lighthouse.' });
    await delay(30);
    assert.deepEqual(runtime.store.foldMessages(sessionId), []);
    runtime.store.releaseWriter(sessionId, 'text-writer');
    const [doneEvent] = await finished;
    assert.equal(doneEvent.source, 'upstream');
    assert.equal(doneEvent.persisted, true);
    await delay(30);
    assert.equal(doneEvents.length, 1, 'upstream transcript must not emit duplicate user_transcript_done');
    const rows = runtime.store.foldMessages(sessionId);
    assert.deepEqual(rows.map(row => row.role), ['user', 'assistant']);
    assert.equal((rows[0]!.parts[0] as { text: string }).text, 'I reached the lighthouse.');
    assert.equal((rows[1]!.parts[0] as { text: string }).text, 'You reached the lighthouse.');

    const filtered = once(events, 'user_transcript_done', { signal: AbortSignal.timeout(2000) });
    socket.receive({ type: 'input_audio_buffer.committed', item_id: 'filler' });
    socket.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'filler', transcript: '请稍等。' });
    const [fillerEvent] = await filtered;
    assert.equal(fillerEvent.persisted, false);
    assert.equal(fillerEvent.transcript, '');
    socket.receive({ type: 'response.output_audio_transcript.done', item_id: 'a-filler', transcript: 'One moment, let me check.' });
    await delay(30);
    assert.deepEqual(runtime.store.foldMessages(sessionId), rows);
  } finally {
    runtime.store.releaseWriter(sessionId, 'text-writer');
  }
});

test('shadow user STT transcribes PCM16 and u-law asynchronously without blocking audio and falls back cleanly [AC:realtime-agent-v2#AC-1]', async t => {
  const sttRequests: Array<{ url: string; sampleRate: number; byteLength: number }> = [];
  let sttShouldFail = false;
  const fetchFn: typeof fetch = async (input, init) => {
    const form = init?.body as FormData;
    const file = form.get('file') as Blob;
    const wav = Buffer.from(await file.arrayBuffer());
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    sttRequests.push({ url: String(input), sampleRate: wav.readUInt32LE(24), byteLength: wav.length });
    if (sttShouldFail) return new Response('unavailable', { status: 503 });
    return Response.json({ text: '检查一下生产日志' });
  };
  const { runtime, manager, sockets, sessionId } = boot(t, { fetchFn });
  runtime.store.setDaemonControl('media_settings', {
    sttBaseUrl: 'https://stt.example/v1',
    sttApiKey: 'test-stt-key',
    sttModel: 'whisper-1',
  });

  // 1) pcm_24khz -> resampled 16 kHz WAV, reserved placeholder before assistant, then backfilled in-place.
  const { callId } = manager.start(sessionId, { ...settings, audioFormat: 'pcm_24khz' });
  const events = new EventEmitter();
  const seen: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, event => {
    seen.push(event);
    events.emit(event.type, event);
  });
  const socket = sockets[0];
  await handshake(socket);
  const pcmFrame = Buffer.alloc(4800, 0x11).toString('base64');
  assert.equal(manager.appendAudio(sessionId, callId, pcmFrame), true);
  socket.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 100 });
  assert.equal(manager.appendAudio(sessionId, callId, pcmFrame), true);
  const placeholder = once(events, 'user_transcript_placeholder', { signal: AbortSignal.timeout(2000) });
  const sttDone = once(events, 'user_transcript_done', { signal: AbortSignal.timeout(2000) });
  socket.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-pcm', audio_end_ms: 900 });
  socket.receive({ type: 'response.output_audio_transcript.done', item_id: 'a-pcm', transcript: '好的，我来看看。' });
  await placeholder;
  const [donePcm] = await sttDone;
  assert.equal(donePcm.source, 'shadow_stt');
  assert.equal(donePcm.transcript, '检查一下生产日志');
  assert.equal(donePcm.persisted, true);
  assert.equal(sttRequests.length, 1);
  assert.equal(sttRequests[0]!.url, 'https://stt.example/v1/audio/transcriptions');
  assert.equal(sttRequests[0]!.sampleRate, 16_000);
  const rows = runtime.store.foldMessages(sessionId);
  assert.deepEqual(rows.map(r => r.role), ['user', 'assistant']);
  assert.equal((rows[0]!.parts[0] as { text: string }).text, '检查一下生产日志');

  // 2) g711_ulaw_8khz -> 8 kHz WAV; and STT failure falls back to timed placeholder.
  sttShouldFail = true;
  const call2 = manager.start(sessionId, { ...settings, audioFormat: 'g711_ulaw_8khz' });
  const events2 = new EventEmitter();
  manager.subscribe(sessionId, call2.callId, event => events2.emit(event.type, event));
  const socket2 = sockets[1];
  await handshake(socket2);
  socket2.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 0 });
  assert.equal(manager.appendAudio(sessionId, call2.callId, Buffer.alloc(800, 0xff).toString('base64')), true);
  const fallbackDone = once(events2, 'user_transcript_done', { signal: AbortSignal.timeout(2000) });
  socket2.receive({ type: 'input_audio_buffer.speech_stopped', audio_end_ms: 1200 });
  socket2.receive({ type: 'input_audio_buffer.committed', item_id: 'u-ulaw' });
  const [doneFallback] = await fallbackDone;
  assert.equal(doneFallback.source, 'fallback');
  assert.equal(doneFallback.transcript, '[用户语音 1.2s]');
  assert.equal(doneFallback.persisted, true);
  assert.equal(sttRequests.length, 2);
  assert.equal(sttRequests[1]!.sampleRate, 8_000);
});

test('dual-brain meta-tools dispatch goals and background monitor announces terminal goals and child approvals [AC:realtime-agent-v2#AC-4] [AC:realtime-agent-v2#AC-5]', async t => {
  let schedulerWakes = 0;
  const { runtime, manager, sockets } = boot(t, {
    monitorIntervalMs: 25,
    floorOptions: { silenceGuardMs: 15, toolCooldownMs: 15 },
    wakeGoalScheduler: () => { schedulerWakes += 1; },
  });
  const bot = runtime.createBot({ name: 'Ops Commander', description: 'Tracks production releases.' });
  const sessionId = bot.canonicalSessionId;
  const { callId } = manager.start(sessionId, settings);
  const events = new EventEmitter();
  const allEvents: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, event => {
    allEvents.push(event);
    events.emit(event.type, event);
  });
  const socket = sockets[0];
  await handshake(socket);
  const advertised = (socket.sent[0].session.tools as Array<{ name: string }>).map(item => item.name);
  for (const meta of ['inspect_goals', 'dispatch_agent_task', 'steer_or_cancel_goal', 'get_task_result', 'respond_approval']) {
    assert.ok(advertised.includes(meta), `expected dual-brain meta-tool ${meta}`);
  }

  // Dispatch a goal through the voice gateway tool.
  const goalEvent = once(events, 'goal_update', { signal: AbortSignal.timeout(2000) });
  const dispatched = socket.waitForToolOutput('dispatch-1');
  functionCall(socket, 'dispatch-1', 'dispatch_agent_task', JSON.stringify({
    objective: 'Check staging deployment logs',
    requestId: 'req-1',
  }));
  await dispatched;
  const [directGoal] = await goalEvent;
  assert.equal(directGoal.botId, bot.id);
  assert.equal(schedulerWakes, 1);
  const service = new BotGoalService(runtime.store, Date.now, sessionId);
  const [goal] = service.list(bot.id);
  assert.ok(goal);

  // Create a pending approval on an owned goal worker child session -> background monitor detects & announces it.
  const parent = runtime.getSession(sessionId)!;
  const child = runtime.store.createSession({
    mode: 'subagent',
    agentId: 'general',
    title: 'Goal worker',
    parentSessionId: sessionId,
    metadata: {
      botId: bot.id,
      botGoalId: goal.id,
      botGoalScopeSessionId: sessionId,
      userId: parent.metadata.userId,
      tenantId: parent.metadata.tenantId,
    },
  });
  const approvalNeeded = once(events, 'approval_required', { signal: AbortSignal.timeout(2000) });
  const approval = runtime.store.createApproval({
    sessionId: child.id,
    toolName: 'bash',
    reason: 'Run restart script',
    args: { command: 'echo ok' },
  });
  const [approvalEvent] = await approvalNeeded;
  assert.equal(approvalEvent.approvalId, approval.id);
  assert.equal(approvalEvent.goalId, goal.id);
  assert.ok(allEvents.some(e => e.type === 'announcement' && e.priority === 'approval' && e.status === 'queued'));

  // Floor arbiter acquires floor after cooldown and injects announcement user item + response.create.
  for (let i = 0; i < 40 && !socket.sent.some(m => m.type === 'response.create'); i++) {
    await delay(15);
  }
  const announceItem = socket.sent.find(m => m.type === 'conversation.item.create' && m.item?.role === 'user' && String(m.item?.content?.[0]?.text ?? '').includes('后台任务更新'));
  assert.ok(announceItem, 'expected floor arbiter to inject announcement wire message');
  assert.ok(socket.sent.some(m => m.type === 'response.create'));

  socket.receive({ type: 'response.created', response: { id: 'announce-resp-1' } });
  socket.receive({ type: 'response.done', response: { id: 'announce-resp-1', status: 'completed' } });
  await nextTick();
  assert.ok(allEvents.some(e => e.type === 'announcement' && e.status === 'playing'));
  assert.ok(allEvents.some(e => e.type === 'announcement' && e.status === 'played'));
});

test('barge-in aborts the in-flight tool, drops late output/stale audio, and truncate/context_sync preserve wire semantics [AC:realtime-agent-v2#AC-7]', async t => {
  const entered = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const lookup = tool('read_file', {
    async execute(context) {
      entered.resolve(context.abortSignal!);
      await finish.promise;
      return { ok: true, content: 'late output' };
    },
  });
  const { manager, runtime, sessionId, sockets } = boot(t);
  const origAvailable = runtime.availableTools.bind(runtime);
  t.mock.method(runtime, 'availableTools', () => [lookup, ...origAvailable()]);
  runtime.store.updateSession(sessionId, { metadata: { allowedTools: ['read_file'] } });
  const { callId } = manager.start(sessionId, settings);
  const events: RealtimeVoiceSseEvent[] = [];
  manager.subscribe(sessionId, callId, event => events.push(event));
  const socket = sockets[0];
  await handshake(socket);
  socket.receive({ type: 'response.created', response: { id: 'response-1' } });
  functionCall(socket, 'old', 'read_file');
  const signal = await entered.promise;
  socket.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 0 });
  assert.equal(signal.aborted, true);
  finish.resolve();
  socket.receive({ type: 'response.output_audio.delta', response_id: 'response-1', item_id: 'item-1', delta: 'AAAA' });
  await nextTick();
  assert.ok(!events.some(event => event.type === 'audio_delta'));
  assert.ok(!socket.sent.some(message => message.item?.call_id === 'old'));
  assert.deepEqual(runtime.store.foldMessages(sessionId), []);

  // Truncate forwards conversation.item.truncate + response.cancel and marks transcript_done interrupted & truncated.
  const sentBeforeControl = socket.sent.length;
  assert.equal(manager.control(sessionId, callId, { action: 'truncate', itemId: 'item-trunc', responseId: 'resp-2', audioEndMs: 420 }), true);
  assert.equal(manager.control(sessionId, callId, { action: 'context_sync', text: 'User attached error.log' }), true);
  assert.deepEqual(socket.sent.slice(sentBeforeControl), [
    { type: 'conversation.item.truncate', item_id: 'item-trunc', content_index: 0, audio_end_ms: 420 },
    { type: 'response.cancel' },
    { type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'User attached error.log' }] } },
  ]);
  socket.receive({ type: 'response.output_audio_transcript.done', response_id: 'resp-2', item_id: 'item-trunc', transcript: 'Partial answer.' });
  await delay(30);
  const truncDone = events.find(e => e.type === 'transcript_done' && e.itemId === 'item-trunc');
  assert.ok(truncDone && truncDone.type === 'transcript_done');
  assert.equal(truncDone.interrupted, true);
  assert.equal(truncDone.truncated, true);
  // context_sync must not duplicate a user DB message.
  assert.equal(runtime.store.foldMessages(sessionId).some(m => m.role === 'user'), false);
});

test('approval pauses idle timeout, executes only when approved, and rejects on timeout [AC:realtime-agent-v2#AC-6]', async t => {
  const { dir, manager, runtime, sessionId, sockets } = boot(t, { idleTimeoutMs: 80, approvalTimeoutMs: 250 });
  writeFileSync(join(dir, 'approved.txt'), 'approved file body', 'utf8');
  runtime.store.updateSession(sessionId, { metadata: { allowedTools: ['read_file'] } });
  runtime.setPermissionMode(sessionId, { mode: 'ask' });
  const { callId } = manager.start(sessionId, settings);
  const events = new EventEmitter();
  manager.subscribe(sessionId, callId, event => events.emit(event.type, event));
  const socket = sockets[0];
  await handshake(socket);
  for (const status of ['rejected', 'approved'] as const) {
    const awaiting = once(events, 'approval_required', { signal: AbortSignal.timeout(2000) });
    const output = socket.waitForToolOutput(status);
    functionCall(socket, status, 'read_file', JSON.stringify({ path: 'approved.txt' }));
    const [approval] = await awaiting;
    await delay(100);
    assert.equal(manager.hasCall(sessionId, callId), true, 'idle timeout must pause during pending approval');
    runtime.store.updateApproval(approval.approvalId, status);
    await output;
    assert.match(socket.sent.at(-1)?.item.output, status === 'approved' ? /approved file body/ : /Approval for read_file was rejected/);
  }
  // Unanswered approval times out cleanly and marks approval expired without leaking timers.
  const timedOutOutput = socket.waitForToolOutput('timed-out');
  const awaitingTimeout = once(events, 'approval_required', { signal: AbortSignal.timeout(2000) });
  functionCall(socket, 'timed-out', 'read_file', JSON.stringify({ path: 'approved.txt' }));
  const [timeoutApproval] = await awaitingTimeout;
  await timedOutOutput;
  assert.match(socket.sent.at(-1)?.item.output, /Approval for read_file was rejected/);
  assert.equal(runtime.store.getApproval(timeoutApproval.approvalId)?.status, 'rejected');
});

test('disconnect grace preserves the same call across a subscriber replacement [AC:realtime-agent-v2#AC-8]', async t => {
  const { manager, sessionId, sockets } = boot(t, { disconnectGraceMs: 8000 });
  const { callId } = manager.start(sessionId, settings);
  const unsubscribe = manager.subscribe(sessionId, callId, () => {});
  await handshake(sockets[0]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  unsubscribe?.();
  t.mock.timers.tick(7999);
  assert.equal(manager.hasCall(sessionId, callId), true);
  const stop = manager.subscribe(sessionId, callId, () => {});
  t.mock.timers.tick(1);
  assert.equal(manager.hasCall(sessionId, callId), true);
  stop?.();
  t.mock.timers.tick(8000);
  assert.equal(manager.hasCall(sessionId, callId), false);
  assert.equal(sockets[0].closeCount, 1);
});
