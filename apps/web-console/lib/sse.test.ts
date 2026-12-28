import assert from 'node:assert/strict';
import test from 'node:test';
import { feedSseBuffer } from './sse.ts';

function stream() {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const events: Array<{ event: string; payload: unknown }> = [];
  let tail = '';
  return {
    events,
    feed(chunk: string | Uint8Array) {
      const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
      tail = feedSseBuffer(tail, bytes, decoder, (event, payload) => events.push({ event, payload }));
      return tail;
    },
  };
}

test('dispatches multiple frames in order in both LF and CRLF streams', () => {
  for (const newline of ['\n', '\r\n']) {
    const { feed, events } = stream();
    assert.equal(feed([
      'event: delta', 'data: {"text":"hello"}', '',
      'event: done', 'data: true', '', '',
    ].join(newline)), '');
    assert.deepEqual(events, [
      { event: 'delta', payload: { text: 'hello' } },
      { event: 'done', payload: true },
    ]);
  }
});

test('waits for CRLF pairs split across chunks before dispatching', () => {
  const { feed, events } = stream();
  assert.equal(feed('event: delta\r'), 'event: delta\r');
  assert.equal(feed('\ndata: 42\r'), 'event: delta\ndata: 42\r');
  assert.equal(feed('\n\r'), 'event: delta\ndata: 42\n\r');
  assert.deepEqual(events, []);
  assert.equal(feed('\n'), '');
  assert.deepEqual(events, [{ event: 'delta', payload: 42 }]);
});

test('preserves multi-byte UTF-8 characters split across chunks', () => {
  const { feed, events } = stream();
  const bytes = new TextEncoder().encode('你好🌊');
  assert.equal(feed('event: text\ndata: "'), 'event: text\ndata: "');
  assert.equal(feed(bytes.subarray(0, 1)), 'event: text\ndata: "');
  assert.equal(feed(bytes.subarray(1, 8)), 'event: text\ndata: "你好');
  assert.equal(feed(bytes.subarray(8)), 'event: text\ndata: "你好🌊');
  assert.deepEqual(events, []);
  assert.equal(feed('"\n\n'), '');
  assert.deepEqual(events, [{ event: 'text', payload: '你好🌊' }]);
});

test('ignores comment lines and unknown fields while joining data lines with LF', () => {
  const { feed, events } = stream();
  assert.equal(feed([
    ':keepalive', '',
    'id: old-id', 'retry: 5000', 'unrecognized', 'extra: ignored',
    'event: update', 'data: {"items": [1,', ':data: injected', 'data: 2]}', '',
    'event: invalid-if-joined-with-lf', 'data: 1', 'data: 2', '', '',
  ].join('\n')), '');
  assert.deepEqual(events, [{ event: 'update', payload: { items: [1, 2] } }]);
});

test('strips only one optional space after the field separator', () => {
  const { feed, events } = stream();
  assert.equal(feed([
    'event:no-space', 'data:0', '',
    'event: one-space', 'data: 1', '',
    'event:  two-spaces', 'data:  2', '',
    'event:\ttab', 'data:\t3', '', '',
  ].join('\n')), '');
  assert.deepEqual(events, [
    { event: 'no-space', payload: 0 },
    { event: 'one-space', payload: 1 },
    { event: ' two-spaces', payload: 2 },
    { event: '\ttab', payload: 3 },
  ]);
});

test('ignores empty blocks, missing fields, and invalid JSON and continues parsing', () => {
  const { feed, events } = stream();
  assert.equal(feed([
    '', '',
    'event: bad', 'data: {"bad":}', '',
    'event: missing-data', '',
    'event: empty-data', 'data:', '',
    'data: "missing-event"', '',
    'event: recovered', 'data: null', '', '',
  ].join('\n')), '');
  assert.deepEqual(events, [{ event: 'recovered', payload: null }]);
});

test('returns only the incomplete trailing frame and accumulates it across chunks', () => {
  const { feed, events } = stream();
  assert.equal(feed('event: first\ndata: false\n\neve'), 'eve');
  assert.deepEqual(events, [{ event: 'first', payload: false }]);
  assert.equal(feed('nt: next\nda'), 'event: next\nda');
  assert.equal(feed('ta: [1'), 'event: next\ndata: [1');
  assert.equal(feed(',2]\n'), 'event: next\ndata: [1,2]\n');
  assert.deepEqual(events, [{ event: 'first', payload: false }]);
  assert.equal(feed('\n'), '');
  assert.deepEqual(events, [
    { event: 'first', payload: false },
    { event: 'next', payload: [1, 2] },
  ]);
});
