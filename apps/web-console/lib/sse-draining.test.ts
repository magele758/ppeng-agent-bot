import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeSseDrainReconnectDelayMs,
  isSseDrainingEventName,
  nextSseDrainAttempt,
  parseSseDrainNotice,
} from './sse-draining.ts';

test('parseSseDrainNotice reads named draining frames and typed voice payloads [AC:daemon-blue-green-phase2a#AC-5]', () => {
  assert.equal(isSseDrainingEventName('draining'), true);
  assert.equal(isSseDrainingEventName('im_event'), false);
  assert.deepEqual(
    parseSseDrainNotice('draining', '{"reason":"deploy","graceMs":3000}'),
    { reason: 'deploy', graceMs: 3000 },
  );
  assert.deepEqual(
    parseSseDrainNotice('message', { type: 'draining', callId: 'c1', reason: 'deploy', graceMs: 1500 }),
    { reason: 'deploy', graceMs: 1500 },
  );
  assert.equal(parseSseDrainNotice('im_event', '{"type":"im_event","channelId":"chan"}'), undefined);
  assert.equal(parseSseDrainNotice('voice_state', '{"type":"voice_state","phase":"ready"}'), undefined);
});

test('parseSseDrainNotice still treats a named draining event as handover when JSON is missing [AC:daemon-blue-green-phase2a#AC-5]', () => {
  assert.deepEqual(parseSseDrainNotice('draining', 'not-json'), {
    reason: 'server_shutdown',
    graceMs: 0,
  });
  assert.deepEqual(parseSseDrainNotice('draining', { reason: '', graceMs: -4 }), {
    reason: 'server_shutdown',
    graceMs: 0,
  });
});

test('computeSseDrainReconnectDelayMs uses bounded exponential backoff with jitter [AC:daemon-blue-green-phase2a#AC-5]', () => {
  assert.equal(computeSseDrainReconnectDelayMs({ attempt: 0, baseMs: 0, maxMs: 30_000, random: () => 1 }), 0);
  assert.equal(computeSseDrainReconnectDelayMs({
    attempt: 0,
    baseMs: 400,
    maxMs: 2500,
    jitterRatio: 0.25,
    random: () => 0,
  }), 400);
  assert.equal(computeSseDrainReconnectDelayMs({
    attempt: 0,
    baseMs: 400,
    maxMs: 2500,
    jitterRatio: 0.25,
    random: () => 1,
  }), 500);
  assert.equal(computeSseDrainReconnectDelayMs({
    attempt: 3,
    baseMs: 400,
    maxMs: 2500,
    jitterRatio: 0.25,
    random: () => 1,
  }), 2500);
  assert.equal(computeSseDrainReconnectDelayMs({
    attempt: 1,
    baseMs: 1000,
    maxMs: 30_000,
    jitterRatio: 0,
    random: () => 1,
  }), 2000);
  assert.equal(nextSseDrainAttempt(0), 1);
  assert.equal(nextSseDrainAttempt(2.8), 3);
});
