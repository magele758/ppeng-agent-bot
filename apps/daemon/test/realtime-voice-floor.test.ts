import assert from 'node:assert/strict';
import test from 'node:test';
import { VoiceFloorArbiter, type VoiceAnnouncementItem } from '../src/realtime-voice-floor.ts';

function clock() {
  let now = 0;
  return {
    floor: new VoiceFloorArbiter({ now: () => now }),
    advance(ms: number) { now += ms; },
  };
}

function announcement(eventId: string, fields: Partial<VoiceAnnouncementItem> = {}): VoiceAnnouncementItem {
  return {
    eventId, priority: 'milestone', summary: `Update ${eventId}`,
    createdAtMs: 0, expiresAtMs: 20_000, ...fields,
  };
}

function finishAnnouncement(floor: VoiceFloorArbiter, id: string): void {
  assert.equal(floor.onResponseCreated(id, true)?.status, 'playing');
  assert.equal(floor.onResponseDone(id), undefined);
  assert.equal(floor.onPlayoutDrained(id)?.status, 'played');
}

test('queues approvals, terminal updates, reviews and latest milestones in priority order [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  floor.enqueue(announcement('milestone-old', { goalId: 'goal-1', revision: 2 }));
  floor.enqueue(announcement('milestone-new', { goalId: 'goal-1', revision: 2, createdAtMs: 3 }));
  floor.enqueue(announcement('milestone-late', { goalId: 'goal-1', revision: 2, createdAtMs: 2 }));
  floor.enqueue(announcement('milestone-other-revision', { goalId: 'goal-1', revision: 3 }));
  floor.enqueue(announcement('review', { priority: 'pending_review' }));
  floor.enqueue(announcement('terminal', { priority: 'terminal' }));
  floor.enqueue(announcement('approval-first', { priority: 'approval' }));
  floor.enqueue(announcement('approval-second', { priority: 'approval' }));
  floor.enqueue(announcement('approval-first', { priority: 'approval' }));
  floor.enqueue(announcement('expired', { priority: 'approval', expiresAtMs: 3 }));
  advance(3);

  for (const id of ['approval-first', 'approval-second', 'terminal', 'review', 'milestone-new', 'milestone-other-revision']) {
    assert.equal(floor.tryAcquireNext()?.item.eventId, id);
    finishAnnouncement(floor, `response-${id}`);
    advance(400);
  }
  floor.enqueue(announcement('approval-first', { priority: 'approval' }));
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);
});

test('reserves the floor and builds the H20 user item and response request [AC:realtime-agent-v2#AC-5]', () => {
  const { floor } = clock();
  const item = announcement('notice', { summary: '报告已生成。' });
  floor.enqueue(item);
  assert.equal(floor.nextRetryDelayMs(), 0);
  assert.deepEqual(floor.tryAcquireNext(), {
    item, floorEpoch: 0,
    wireMessages: [
      {
        type: 'conversation.item.create',
        item: {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: '[后台任务更新，请用自然口语简短向用户播报以下事实]\n报告已生成。' }],
        },
      },
      { type: 'response.create' },
    ],
  });

  floor.enqueue(announcement('another', { priority: 'approval' }));
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);
  finishAnnouncement(floor, 'response-notice');
  assert.equal(floor.nextRetryDelayMs(), 400);
});

test('waits for speech, tracked responses, playout and silence guard [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  floor.enqueue(announcement('update'));
  floor.onSpeechStarted();
  advance(1000);
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);
  floor.onSpeechStopped();
  assert.equal(floor.nextRetryDelayMs(), 400);
  advance(399);
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), 1);

  floor.onResponseCreated('live');
  advance(1000);
  floor.onResponseDone('stale');
  floor.onPlayoutDrained('stale');
  assert.equal(floor.tryAcquireNext(), undefined);
  floor.onResponseDone('live');
  advance(399);
  assert.equal(floor.nextRetryDelayMs(), undefined);
  floor.onPlayoutDrained('live');
  assert.equal(floor.nextRetryDelayMs(), 1);
  advance(1);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'update');
});

test('blocks during overlapping tool batches and for 5200 ms after the latest Fish tool output [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  floor.enqueue(announcement('update'));
  floor.onToolBatchStart();
  floor.onToolBatchStart();
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);
  floor.onToolOutputSent();
  advance(5200);
  assert.equal(floor.tryAcquireNext(), undefined);
  floor.onToolOutputSent();
  assert.equal(floor.nextRetryDelayMs(), 5200);
  advance(5199);
  assert.equal(floor.tryAcquireNext(), undefined);
  assert.equal(floor.nextRetryDelayMs(), 1);
  advance(1);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'update');
});

test('yields to speech at a new epoch and retries an interrupted announcement at most once [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  const item = announcement('terminal', { priority: 'terminal' });
  floor.enqueue(item);
  assert.equal(floor.tryAcquireNext()?.floorEpoch, 0);
  assert.equal(floor.onResponseCreated('first', true)?.status, 'playing');

  assert.deepEqual(floor.onSpeechStarted(), { item, responseId: 'first', status: 'interrupted' });
  assert.equal(floor.floorEpoch, 1);
  assert.equal(floor.onResponseDone('first'), undefined);
  assert.equal(floor.onPlayoutDrained('first'), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);
  floor.enqueue(announcement('approval', { priority: 'approval' }));
  floor.onSpeechStopped();
  advance(400);

  assert.equal(floor.tryAcquireNext()?.item.eventId, 'approval');
  finishAnnouncement(floor, 'new-approval');
  advance(400);
  assert.equal(floor.tryAcquireNext()?.floorEpoch, 1);
  floor.onResponseCreated('retry', true);
  assert.deepEqual(floor.onSpeechStarted(), { item, responseId: 'retry', status: 'interrupted' });
  assert.equal(floor.floorEpoch, 2);
  assert.equal(floor.onResponseDone('retry'), undefined);
  assert.equal(floor.onPlayoutDrained('retry'), undefined);
  floor.onSpeechStopped();
  advance(400);
  assert.equal(floor.tryAcquireNext(), undefined);
});

test('an interrupted reservation ignores late announcement acknowledgements and waits for the live reply [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  const item = announcement('update');
  floor.enqueue(item);
  assert.equal(floor.tryAcquireNext()?.floorEpoch, 0);

  assert.deepEqual(floor.onSpeechStarted(), { item, status: 'interrupted' });
  assert.equal(floor.onResponseCreated('late-announcement', true), undefined);
  floor.onSpeechStopped();
  floor.onResponseCreated('live-reply');
  assert.equal(floor.onPlayoutDrained('late-announcement'), undefined);
  assert.equal(floor.onResponseDone('late-announcement'), undefined);
  advance(400);
  assert.equal(floor.tryAcquireNext(), undefined);
  floor.onPlayoutDrained('live-reply');
  floor.onResponseDone('live-reply');
  advance(400);
  assert.equal(floor.tryAcquireNext()?.floorEpoch, 1);
  finishAnnouncement(floor, 'retry');
});

test('drops queued notices that would expire before the exact retry time [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  floor.onToolOutputSent();
  floor.enqueue(announcement('expires-too-soon', { priority: 'approval', expiresAtMs: 5200 }));
  assert.equal(floor.nextRetryDelayMs(), undefined);
  floor.enqueue(announcement('will-still-be-valid'));
  assert.equal(floor.nextRetryDelayMs(), 5200);
  advance(5200);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'will-still-be-valid');
});

test('onAnnouncementFailed before response creation drops the active reservation and frees the floor [AC:realtime-agent-v2#AC-5]', () => {
  const { floor } = clock();
  const first = announcement('first', { priority: 'terminal' });
  const second = announcement('second', { priority: 'milestone' });
  floor.enqueue(first);
  floor.enqueue(second);

  assert.equal(floor.tryAcquireNext()?.item.eventId, 'first');
  assert.equal(floor.nextRetryDelayMs(), undefined);
  assert.equal(floor.tryAcquireNext(), undefined);

  assert.deepEqual(floor.onAnnouncementFailed(), { item: first, status: 'dropped' });
  assert.equal(floor.onAnnouncementFailed(), undefined);
  assert.equal(floor.nextRetryDelayMs(), 0);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'second');
  finishAnnouncement(floor, 'resp-second');
});

test('onAnnouncementFailed after response creation clears responses and active announcement without deadlock [AC:realtime-agent-v2#AC-5]', () => {
  const { floor } = clock();
  const first = announcement('first', { priority: 'approval' });
  const second = announcement('second', { priority: 'terminal' });
  const third = announcement('third', { priority: 'milestone' });
  floor.enqueue(first);
  floor.enqueue(second);
  floor.enqueue(third);

  assert.equal(floor.tryAcquireNext()?.item.eventId, 'first');
  assert.deepEqual(floor.onResponseCreated('resp-ann', true), { item: first, responseId: 'resp-ann', status: 'playing' });
  assert.equal(floor.nextRetryDelayMs(), undefined);

  assert.deepEqual(floor.onAnnouncementFailed('resp-ann'), { item: first, responseId: 'resp-ann', status: 'dropped' });
  assert.equal(floor.nextRetryDelayMs(), 0);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'second');

  assert.deepEqual(floor.onResponseCreated('resp-ann-2', true), { item: second, responseId: 'resp-ann-2', status: 'playing' });
  assert.deepEqual(floor.onAnnouncementFailed(), { item: second, responseId: 'resp-ann-2', status: 'dropped' });
  assert.equal(floor.nextRetryDelayMs(), 0);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'third');
  finishAnnouncement(floor, 'resp-third');
});

test('onAnnouncementFailed for an unrelated response clears only that response without dropping the active announcement [AC:realtime-agent-v2#AC-5]', () => {
  const { floor, advance } = clock();
  const active = announcement('active', { priority: 'approval' });
  const next = announcement('next', { priority: 'milestone' });
  floor.enqueue(active);
  floor.enqueue(next);

  assert.equal(floor.tryAcquireNext()?.item.eventId, 'active');
  assert.deepEqual(floor.onResponseCreated('resp-ann', true), { item: active, responseId: 'resp-ann', status: 'playing' });
  assert.equal(floor.onResponseCreated('other-resp', false), undefined);

  assert.equal(floor.onAnnouncementFailed('other-resp'), undefined);
  assert.equal(floor.nextRetryDelayMs(), undefined);

  assert.equal(floor.onResponseDone('resp-ann'), undefined);
  assert.deepEqual(floor.onPlayoutDrained('resp-ann'), { item: active, responseId: 'resp-ann', status: 'played' });
  assert.equal(floor.nextRetryDelayMs(), 400);
  advance(400);
  assert.equal(floor.tryAcquireNext()?.item.eventId, 'next');
  finishAnnouncement(floor, 'resp-next');
});
