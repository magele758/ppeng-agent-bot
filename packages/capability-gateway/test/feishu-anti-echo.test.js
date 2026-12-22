import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { handleGatewayHttp } from '../dist/http.js';
import { drainGatewayTurns, resetInboundDedupe } from '../dist/inbound-guard.js';
import { call, cleanupGatewayTemps, fakeRuntime, feishuMessageEvent, makeCtx } from './gateway-harness.mjs';

afterEach(async () => {
  await drainGatewayTurns();
  cleanupGatewayTemps();
});

function feishuGateway() {
  const runtime = fakeRuntime();
  const ctx = makeCtx({
    runtime,
    fileConfig: { providers: { feishu: { enabled: true, verificationToken: 'tok' } } }
  });
  async function post(body) {
    const response = await call(handleGatewayHttp, ctx, { path: '/providers/feishu/events', body });
    assert.equal(response.status, 200);
    assert.equal(response.text, '');
  }
  return { calls: runtime.calls, post };
}

test('Feishu acknowledges bot echoes without claiming the human message [AC:gateway-im-security#AC-2] [AC:stage-a-im-context-kb-bridge#AC-6]', async () => {
  const { calls, post } = feishuGateway();
  const body = feishuMessageEvent({ chatType: 'group' });
  body.event.sender.sender_type = 'bot';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.created.length, 0);
  assert.equal(calls.ran.length, 0);

  body.event.sender.sender_type = 'user';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 1);
});

test('Feishu acknowledges app echoes without claiming the human message [AC:gateway-im-security#AC-2] [AC:stage-a-im-context-kb-bridge#AC-6]', async () => {
  const { calls, post } = feishuGateway();
  const body = feishuMessageEvent({ chatType: 'group' });
  body.event.sender.sender_type = 'app';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.created.length, 0);
  assert.equal(calls.ran.length, 0);

  body.event.sender.sender_type = 'user';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 1);
});

test('Feishu redelivery with a new event_id still runs once after restart [AC:gateway-im-security#AC-5] [AC:stage-a-im-context-kb-bridge#AC-6]', async () => {
  const { calls, post } = feishuGateway();
  const body = feishuMessageEvent();
  await post(body);
  await drainGatewayTurns();
  resetInboundDedupe();
  body.header.event_id = 'ev_redelivery';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 1);
  assert.equal(calls.sent.length, 0);
});

test('Feishu processes distinct message_ids even with a shared event_id [AC:gateway-im-security#AC-2]', async () => {
  const { calls, post } = feishuGateway();
  const body = feishuMessageEvent();
  await post(body);
  body.event.message.message_id = 'om_second';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 2);
});

test('Feishu falls back to event_id for absent or blank message_id [AC:gateway-im-security#AC-5]', async () => {
  const { calls, post } = feishuGateway();
  const body = feishuMessageEvent();
  delete body.event.message.message_id;
  await post(body);
  body.event.message.message_id = '  ';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 1);
  body.header.event_id = 'ev_another';
  await post(body);
  await drainGatewayTurns();
  assert.equal(calls.ran.length, 2);
});
