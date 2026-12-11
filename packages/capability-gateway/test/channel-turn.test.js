import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGenericWebhookInbound, processChannelTurn } from '../dist/channels/channel-turn.js';

const baseInbound = {
  channelId: 'c1',
  channelType: 'webhook',
  kind: 'message',
  conversationKey: 'conv-1',
  text: 'hello'
};

test('turn-kernel: /ping and generic webhook parse', async () => {
  const ping = await processChannelTurn(
    {
      channelId: 'c1',
      channelType: 'webhook',
      kind: 'message',
      conversationKey: '1',
      text: '/ping'
    },
    {
      runAgentTurn: async () => {
        throw new Error('should not run');
      }
    }
  );
  assert.equal(ping.reply?.text, 'pong');

  const inbound = parseGenericWebhookInbound('tg', 'telegram', {
    message: { text: 'hi', chat: { id: 42 }, from: { id: 7 } }
  });
  assert.equal(inbound?.conversationKey, '42');
  assert.equal(inbound?.text, 'hi');

  let ran = false;
  const turn = await processChannelTurn(inbound, {
    defaultAgentId: 'general',
    runAgentTurn: async ({ text }) => {
      ran = true;
      assert.equal(text, 'hi');
      return { sessionId: 's1', assistantText: 'hello' };
    }
  });
  assert.equal(ran, true);
  assert.equal(turn.reply?.text, 'hello');
});

test('processChannelTurn rejects empty and whitespace-only text', async () => {
  let called = false;
  const deps = {
    runAgentTurn: async () => {
      called = true;
      return { sessionId: 's1', assistantText: 'ok' };
    }
  };

  assert.deepEqual(await processChannelTurn({ ...baseInbound, text: '' }, deps), {
    error: 'empty_message'
  });
  assert.deepEqual(await processChannelTurn({ ...baseInbound, text: '   \t\n  ' }, deps), {
    error: 'empty_message'
  });
  assert.equal(called, false);
});

test('processChannelTurn enforces allowedSenders for missing, disallowed, and allowed senders', async () => {
  const allowedSenders = new Set(['alice']);
  let called = 0;
  const deps = {
    allowedSenders,
    runAgentTurn: async () => {
      called += 1;
      return { sessionId: 's-ok', assistantText: 'welcome' };
    }
  };

  assert.deepEqual(await processChannelTurn({ ...baseInbound, senderId: undefined }, deps), {
    error: 'sender_not_allowed'
  });
  assert.deepEqual(await processChannelTurn({ ...baseInbound, senderId: 'bob' }, deps), {
    error: 'sender_not_allowed'
  });
  assert.equal(called, 0);

  const ok = await processChannelTurn({ ...baseInbound, senderId: 'alice' }, deps);
  assert.equal(called, 1);
  assert.equal(ok.sessionId, 's-ok');
  assert.equal(ok.reply?.text, 'welcome');
});

test('processChannelTurn defaults agentId to general and empty assistantText to (no reply)', async () => {
  let seenInput;
  const result = await processChannelTurn(
    { ...baseInbound, text: '  ping me  ' },
    {
      runAgentTurn: async (input) => {
        seenInput = input;
        return { sessionId: 'sess-9', assistantText: '' };
      }
    }
  );

  assert.deepEqual(seenInput, {
    agentId: 'general',
    conversationKey: 'conv-1',
    text: 'ping me',
    channelId: 'c1'
  });
  assert.deepEqual(result, {
    sessionId: 'sess-9',
    reply: {
      channelId: 'c1',
      conversationKey: 'conv-1',
      text: '(no reply)',
      metadata: { sessionId: 'sess-9' }
    }
  });
});

test('processChannelTurn catches Error and non-Error throws from runAgentTurn', async () => {
  const fromError = await processChannelTurn(baseInbound, {
    runAgentTurn: async () => {
      throw new Error('upstream boom');
    }
  });
  assert.deepEqual(fromError, { error: 'upstream boom' });

  const fromNonError = await processChannelTurn(baseInbound, {
    runAgentTurn: async () => {
      throw 503;
    }
  });
  assert.deepEqual(fromNonError, { error: '503' });
});

test('parseGenericWebhookInbound handles Telegram edited_message and threading fields', () => {
  const edited = parseGenericWebhookInbound('tg', 'telegram', {
    edited_message: { text: 'updated', chat: { id: 99 } }
  });
  assert.ok(edited);
  assert.equal(edited.conversationKey, '99');
  assert.equal(edited.senderId, undefined);
  assert.equal(edited.text, 'updated');

  const threaded = parseGenericWebhookInbound('tg', 'telegram', {
    message: { text: 'reply', chat: { id: 10 }, from: { id: 5 } },
    messageId: '   ',
    message_id: '  <tg-2@x>  ',
    subject: '',
    inReplyTo: ' ',
    in_reply_to: ' <tg-1@x> ',
    references: ' <root@x> <tg-1@x> '
  });
  assert.ok(threaded);
  assert.equal(threaded.conversationKey, '10');
  assert.equal(threaded.senderId, '5');
  assert.equal(threaded.messageId, '<tg-2@x>');
  assert.equal(threaded.subject, '');
  assert.equal(threaded.inReplyTo, '<tg-1@x>');
  assert.equal(threaded.references, '<root@x> <tg-1@x>');
});

test('parseGenericWebhookInbound returns undefined for unrecognized bodies', () => {
  assert.equal(parseGenericWebhookInbound('hook', 'webhook', {}), undefined);
  assert.equal(parseGenericWebhookInbound('hook', 'webhook', { text: 123 }), undefined);
  assert.equal(
    parseGenericWebhookInbound('tg', 'telegram', { message: { text: 'no chat id' } }),
    undefined
  );
  assert.equal(
    parseGenericWebhookInbound('tg', 'telegram', { message: { chat: { id: 1 } } }),
    undefined
  );
});

test('parseGenericWebhookInbound applies generic conversationKey fallback chain and omits blank threading', () => {
  const byConv = parseGenericWebhookInbound('hook', 'webhook', {
    text: 'a',
    conversationKey: 'ck-1',
    chatId: 'chat-1',
    senderId: 'user-1',
    messageId: '   ',
    subject: 42,
    inReplyTo: null,
    references: '   '
  });
  assert.ok(byConv);
  assert.equal(byConv.conversationKey, 'ck-1');
  assert.equal(byConv.senderId, 'user-1');
  assert.equal('messageId' in byConv, false);
  assert.equal('subject' in byConv, false);
  assert.equal('inReplyTo' in byConv, false);
  assert.equal('references' in byConv, false);

  const byChat = parseGenericWebhookInbound('hook', 'webhook', {
    text: 'b',
    chatId: 88,
    senderId: 'user-2'
  });
  assert.equal(byChat?.conversationKey, '88');
  assert.equal(byChat?.senderId, 'user-2');

  const bySender = parseGenericWebhookInbound('hook', 'webhook', {
    text: 'c',
    senderId: 'user-3'
  });
  assert.equal(bySender?.conversationKey, 'user-3');
  assert.equal(bySender?.senderId, 'user-3');

  const byDefault = parseGenericWebhookInbound('hook', 'webhook', {
    text: 'd'
  });
  assert.equal(byDefault?.conversationKey, 'default');
  assert.equal(byDefault?.senderId, undefined);
});
