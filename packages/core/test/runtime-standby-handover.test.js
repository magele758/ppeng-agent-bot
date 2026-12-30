import assert from 'node:assert/strict';
import test from 'node:test';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { resolveBotPrincipal } from '../dist/bots/bot-identity.js';
import { RawAgentRuntime } from '../dist/runtime.js';
import { acquireRuntimeProcessOwnership } from '../dist/runtime/restart-recovery.js';

const done = { stopReason: 'end', assistantParts: [{ type: 'text', text: 'done' }] };
const immediateModel = {
  name: 'standby-handover',
  summarizeMessages: async () => '',
  runTurn: async () => done,
};

function runtimeOptions(t) {
  return {
    repoRoot: createTempDir(t, 'standby-repo-'),
    stateDir: createTempDir(t, 'standby-state-'),
    modelAdapter: immediateModel,
  };
}

function trackedRuntime(t, options) {
  const runtime = new RawAgentRuntime(options);
  t.after(async () => {
    if (runtime.store.db.isOpen) await runtime.destroy();
  });
  return runtime;
}

test('standby preserves live chat and Room work until explicit handover [AC:daemon-blue-green-phase2a#AC-4]', async (t) => {
  const options = runtimeOptions(t);
  const release = Promise.withResolvers();
  const enteredChat = Promise.withResolvers();
  const enteredRoom = Promise.withResolvers();
  t.after(() => { release.resolve(); });
  const owner = trackedRuntime(t, {
    ...options,
    modelAdapter: {
      ...immediateModel,
      async runTurn({ sessionId }) {
        const session = owner.getSession(sessionId);
        const entered = session.metadata?.roomId ? enteredRoom : enteredChat;
        entered.resolve(sessionId);
        await release.promise;
        return done;
      },
    },
  });
  const chat = owner.createChatSession({ message: 'Owner chat in progress' });
  const principal = resolveBotPrincipal(owner.store);
  const host = owner.createBot({ name: 'Room host' });
  const member = owner.createBot({ name: 'Room member' });
  const room = owner.rooms.create(principal, { title: 'Handover', botIds: [host.id, member.id], maxBotTurns: 1 });
  const sent = owner.rooms.send(principal, room.id, { text: 'Owner Room in progress', mentions: [host.id] });
  const roomTurn = (runtime) => runtime.rooms.turns(principal, room.id).find(({ id }) => id === sent.turn.id);

  const chatRun = owner.runSession(chat.id);
  const roomRun = owner.rooms.tick();
  let standby, tick, roomRecovery;
  try {
    const [chatSessionId, roomSessionId] = await Promise.all([
      Promise.race([enteredChat.promise, chatRun.then(() => null)]),
      Promise.race([enteredRoom.promise, roomRun.then(() => null)]),
    ]);
    assert.equal(chatSessionId, chat.id);
    assert.ok(roomSessionId);
    const liveChat = owner.getSession(chat.id);
    const liveRoom = roomTurn(owner);
    assert.equal(liveChat.status, 'running');
    assert.equal(liveRoom.status, 'running');

    standby = trackedRuntime(t, { ...options, deferBackgroundTasks: true });
    assert.deepEqual(standby.getSession(chat.id), liveChat);
    assert.deepEqual(roomTurn(standby), liveRoom);
    assert.equal(standby.getSession(roomSessionId).status, 'running');
    tick = t.mock.method(standby.rooms, 'tick').mock;
    roomRecovery = t.mock.method(standby.rooms, 'recoverInterrupted').mock;
    assert.equal(owner.hasProcessOwnership, true);
    assert.equal(standby.hasProcessOwnership, false);
    assert.equal(standby.activateBackgroundTasks(), false);
    await standby.runScheduler();
    assert.equal(tick.callCount(), 0);
    assert.equal(roomRecovery.callCount(), 0);
    assert.deepEqual(standby.getSession(chat.id), liveChat);
    assert.deepEqual(roomTurn(standby), liveRoom);
    assert.equal(standby.getSession(roomSessionId).status, 'running');

    const warmChat = standby.createChatSession({ message: 'Standby can serve foreground chat' });
    await standby.runSession(warmChat.id);
    assert.equal(standby.getLatestAssistantText(warmChat.id), 'done');
  } finally {
    release.resolve();
    await Promise.allSettled([chatRun, roomRun]);
  }
  assert.equal(owner.getLatestAssistantText(chat.id), 'done');
  assert.equal(roomTurn(owner).status, 'completed');

  const { turn: queuedRoom } = owner.rooms.send(principal, room.id, { text: 'Wait for activation', mentions: [host.id] });
  const queuedRoomTurn = () => standby.rooms.turns(principal, room.id).find(({ id }) => id === queuedRoom.id);
  await standby.rooms.tick();
  assert.equal(queuedRoomTurn().status, 'queued');

  const abandonedChat = owner.createChatSession({ title: 'Interrupted chat' });
  const abandonedWriter = 'interrupted-writer';
  owner.store.claimWriter(abandonedChat.id, abandonedWriter);
  owner.store.updateSession(abandonedChat.id, { status: 'running' });
  assert.equal(standby.store.isSessionWriterLive(abandonedChat.id), true);
  const { turn: abandonedRoom } = owner.rooms.send(principal, room.id, { text: 'Interrupted Room turn' });
  owner.store.db.prepare('UPDATE bot_room_turns SET status=?, data=? WHERE id=?')
    .run('running', JSON.stringify({ ...abandonedRoom, status: 'running' }), abandonedRoom.id);
  const abandonedRoomTurn = () => standby.rooms.turns(principal, room.id).find(({ id }) => id === abandonedRoom.id);

  const closeStore = owner.store.db.close.bind(owner.store.db);
  let acquiredDuringClose;
  t.mock.method(owner.store.db, 'close', () => {
    acquiredDuringClose = standby.activateBackgroundTasks();
    closeStore();
  });
  await owner.destroy();
  assert.equal(acquiredDuringClose, false);
  await standby.runScheduler();
  assert.equal(standby.hasProcessOwnership, false);
  assert.equal(tick.callCount(), 1);
  assert.equal(standby.getSession(abandonedChat.id).status, 'running');
  assert.equal(standby.getSession(abandonedChat.id).activeWriterRunId, abandonedWriter);
  assert.equal(standby.store.isSessionWriterLive(abandonedChat.id), false);
  assert.equal(abandonedRoomTurn().status, 'running');

  assert.equal(standby.activateBackgroundTasks(), true);
  assert.equal(standby.hasProcessOwnership, true);
  assert.equal(standby.getSession(abandonedChat.id).status, 'failed');
  assert.equal(standby.getSession(abandonedChat.id).activeWriterRunId, undefined);
  assert.equal(standby.getSession(abandonedChat.id).metadata.outcome.reason, 'process_interrupted');
  assert.equal(abandonedRoomTurn().status, 'unknown');
  assert.equal(abandonedRoomTurn().terminationReason, 'interrupted_requires_review');

  assert.equal(standby.activateBackgroundTasks(), true);
  assert.equal(roomRecovery.callCount(), 1);
  await standby.runScheduler();
  assert.equal(tick.callCount(), 2);
  assert.equal(queuedRoomTurn().status, 'completed');
});

test('standby leaves a free recovery lock available and defers sidechat recovery [AC:daemon-blue-green-phase2a#AC-4]', async (t) => {
  const options = runtimeOptions(t);
  const owner = trackedRuntime(t, options);
  const session = owner.createChatSession({ message: 'Sidechat source' });
  const { thread, runId } = owner.store.sidechats.start('reader', {
    sessionId: session.id,
    agentId: session.agentId,
    messageId: owner.store.listMessages(session.id)[0].id,
    question: 'What happens at handover?',
    requestId: 'sidechat-handover',
    anchor: { kind: 'message', quote: 'Sidechat source' },
  });
  assert.ok(runId);
  owner.store.sidechats.progress(thread.id, runId, 'Partial answer');
  await owner.destroy();

  const standby = trackedRuntime(t, { ...options, deferBackgroundTasks: true });
  const sidechat = () => standby.store.sidechats.get('reader', [session.id], thread.id);
  const available = acquireRuntimeProcessOwnership(standby.store);
  assert.ok(available);
  available.release();
  assert.equal(standby.hasProcessOwnership, false);
  assert.equal(sidechat().status, 'generating');

  assert.equal(standby.activateBackgroundTasks(), true);
  assert.equal(standby.hasProcessOwnership, true);
  assert.equal(sidechat().status, 'failed');
  assert.equal(sidechat().messages.at(-1).text, 'Partial answer');
});

test('failed recovery releases ownership for another contender and can be retried [AC:daemon-blue-green-phase2a#AC-4]', async (t) => {
  const options = { ...runtimeOptions(t), deferBackgroundTasks: true };
  const standby = trackedRuntime(t, options);
  const contender = trackedRuntime(t, options);
  const recoveryError = new Error('Room recovery failed');
  const recover = t.mock.method(standby.rooms, 'recoverInterrupted').mock;
  recover.mockImplementationOnce(() => { throw recoveryError; });

  assert.throws(() => standby.activateBackgroundTasks(), recoveryError);
  assert.equal(standby.hasProcessOwnership, false);
  assert.equal(contender.activateBackgroundTasks(), true);
  assert.equal(standby.activateBackgroundTasks(), false);

  const shuttingDown = contender.destroy();
  assert.equal(contender.activateBackgroundTasks(), false);
  await shuttingDown;
  assert.equal(contender.activateBackgroundTasks(), false);
  assert.equal(standby.activateBackgroundTasks(), true);
  assert.equal(recover.callCount(), 2);
});
