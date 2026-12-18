import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sseSend } from '../../../apps/daemon/src/http-utils.ts';
import { feedSseBuffer as feedWeb } from '../../../apps/web-console/lib/sse.ts';
import { feedSseBuffer as feedDaemon } from '../../daemon-client/src/sse.ts';
import { BASIC_CATALOG_ID, validateA2uiStream } from '../dist/a2ui/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const sseGoldenPath = path.join(here, 'fixtures/wire-golden/sse-stream-frames.json');
const a2uiGoldenPath = path.join(here, 'fixtures/wire-golden/a2ui-envelope-stream.json');

function cleanFrame(item) {
  return `event: ${item.event}\ndata: ${JSON.stringify(item.payload)}\n\n`;
}

function commentedFrame(item) {
  return `event: ${item.event}\n: note\ndata: ${JSON.stringify(item.payload)}\n\n`;
}

function buildChallengeWire(events) {
  const [first, second, third, ...rest] = events;
  return [
    ': keep-alive\n\n',
    cleanFrame(first),
    cleanFrame(second),
    commentedFrame(third),
    ...rest.slice(0, 4).map(cleanFrame),
    'event: model\ndata: NOT_JSON\n\n',
    ...rest.slice(4).map(cleanFrame)
  ].join('');
}

function buildSseGolden(catalogId) {
  const events = [
    { event: 'model', payload: { type: 'text_delta', text: 'hello\n你好' } },
    { event: 'model', payload: { type: 'reasoning_delta', text: 'think' } },
    { event: 'model', payload: { type: 'tool_call_start', toolCallId: 'call_1', name: 'bash' } },
    { event: 'model', payload: { type: 'tool_call_delta', toolCallId: 'call_1', argumentsFragment: '{"cmd":"ls"}' } },
    {
      event: 'model',
      payload: {
        type: 'model_retry',
        phase: 'waiting',
        model: 'grok-4.7',
        retry: 1,
        maxRetries: 2,
        requests: 1,
        message: 'retrying',
        reason: 'temporary',
        delayMs: 250
      }
    },
    { event: 'model', payload: { type: 'stream_reset', reason: 'retry' } },
    { event: 'model', payload: { type: 'assistant_saved', messageId: 'msg_1' } },
    {
      event: 'model',
      payload: {
        type: 'a2ui_message',
        surfaceId: 'wire-golden',
        envelope: {
          version: 'v0.9',
          createSurface: { surfaceId: 'wire-golden', catalogId }
        }
      }
    },
    { event: 'model', payload: { type: 'done', stopReason: 'end' } }
  ];
  const lfWire = buildChallengeWire(events);
  const crlfWire = lfWire.replace(/\n/g, '\r\n');
  const lfSep = lfWire.indexOf('\n\n');
  const crlfSep = crlfWire.indexOf('\r\n\r\n');
  return {
    version: 1,
    events,
    lfWire,
    crlfWire,
    lfSplitAt: lfSep + 1,
    crlfSplitAt: crlfSep + 2
  };
}

function buildA2uiGolden(catalogId) {
  const surfaceId = 'wire-golden';
  return {
    version: 1,
    catalogId,
    messages: [
      { version: 'v0.9', createSurface: { surfaceId, catalogId } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId,
          components: [{ id: 'root', component: 'Text', text: 'wire golden' }]
        }
      },
      { version: 'v0.9', deleteSurface: { surfaceId } }
    ]
  };
}

function syncGolden(file, built) {
  if (process.env.REGENERATE_WIRE_GOLDENS === '1') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(built, null, 2)}\n`);
  }
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(stored, built);
  return stored;
}

function consume(feed, pieces) {
  const decoder = new TextDecoder();
  const events = [];
  let buf = '';
  const encoder = new TextEncoder();
  for (const piece of pieces) {
    const bytes = typeof piece === 'string' ? encoder.encode(piece) : piece;
    buf = feed(buf, bytes, decoder, (event, payload) => {
      events.push({ event, payload });
    });
  }
  return { events, rest: buf };
}

function bytePieces(text, size) {
  const bytes = new TextEncoder().encode(text);
  const pieces = [];
  for (let index = 0; index < bytes.length; index += size) pieces.push(bytes.subarray(index, index + size));
  return pieces;
}

function sseSendText(event, data) {
  let written = '';
  sseSend(
    {
      destroyed: false,
      writableEnded: false,
      write(chunk) {
        written += chunk;
        return true;
      }
    },
    event,
    data
  );
  return written;
}

function assertSameParse(pieces, expected, label) {
  const daemon = consume(feedDaemon, pieces);
  const web = consume(feedWeb, pieces);
  const encoded = JSON.stringify(expected);
  assert.equal(daemon.rest, '', `${label} daemon tail`);
  assert.equal(web.rest, '', `${label} web tail`);
  assert.equal(JSON.stringify(daemon.events), encoded, `${label} daemon`);
  assert.equal(JSON.stringify(web.events), encoded, `${label} web`);
}

function extractChunkTypes(source, label) {
  const retryAt = source.indexOf('export interface ModelRetryProgress');
  const chunkAt = source.indexOf('export type ModelStreamChunk');
  assert.ok(chunkAt >= 0, `${label} missing ModelStreamChunk`);
  const start = retryAt >= 0 && retryAt < chunkAt ? retryAt : chunkAt;
  const region = source.slice(start);
  const endRel = region.search(/\nexport (?:type|interface|function|const|class|enum) (?!ModelStreamChunk\b)/);
  const body = endRel === -1 ? region : region.slice(0, endRel);
  return [...new Set([...body.matchAll(/type:\s*['"]([^'"]+)['"]/g)].map((match) => match[1]))].sort();
}

test('网页与命令行解析同一 SSE 金样得到相同事件 [AC:cross-end-wire-golden#AC-1]', () => {
  const golden = syncGolden(sseGoldenPath, buildSseGolden(BASIC_CATALOG_ID));
  assert.match(golden.lfWire, /: keep-alive/);
  assert.match(golden.lfWire, /: note/);
  assert.match(golden.lfWire, /NOT_JSON/);
  assert.equal(golden.lfWire.slice(golden.lfSplitAt - 1, golden.lfSplitAt + 1), '\n\n');
  assert.equal(golden.crlfWire.slice(golden.crlfSplitAt - 2, golden.crlfSplitAt + 2), '\r\n\r\n');

  const sseBytes = golden.events.map((item) => sseSendText(item.event, item.payload)).join('');
  const manual = golden.events.map((item) => cleanFrame(item)).join('');
  assert.equal(sseBytes, manual);

  assertSameParse([sseBytes], golden.events, 'sseSend');
  assertSameParse(bytePieces(sseBytes, 1), golden.events, 'sseSend bytes');
  assertSameParse([golden.lfWire.slice(0, golden.lfSplitAt), golden.lfWire.slice(golden.lfSplitAt)], golden.events, 'lf split');
  assertSameParse(
    [golden.crlfWire.slice(0, golden.crlfSplitAt), golden.crlfWire.slice(golden.crlfSplitAt)],
    golden.events,
    'crlf split'
  );
  assertSameParse(bytePieces(golden.lfWire, 3), golden.events, 'lf bytes');
  assertSameParse(bytePieces(golden.crlfWire, 3), golden.events, 'crlf bytes');
});

test('命令行流式事件种类覆盖内核定义 [AC:cross-end-wire-golden#AC-2]', () => {
  const loopTypes = extractChunkTypes(
    fs.readFileSync(path.join(repoRoot, 'packages/agent-loop/src/types.ts'), 'utf8'),
    'agent-loop'
  );
  const clientTypes = extractChunkTypes(
    fs.readFileSync(path.join(repoRoot, 'packages/daemon-client/src/types.ts'), 'utf8'),
    'daemon-client'
  );
  const required = [
    'a2ui_message',
    'assistant_saved',
    'done',
    'model_retry',
    'reasoning_delta',
    'stream_reset',
    'text_delta',
    'tool_call_delta',
    'tool_call_start'
  ];
  assert.deepEqual(clientTypes, loopTypes);
  assert.deepEqual(clientTypes, required);
});

test('界面卡片金样通过校验且目录标识一致 [AC:cross-end-wire-golden#AC-3]', () => {
  const golden = syncGolden(a2uiGoldenPath, buildA2uiGolden(BASIC_CATALOG_ID));
  assert.equal(golden.catalogId, BASIC_CATALOG_ID);
  assert.equal(golden.messages[0].createSurface.catalogId, golden.catalogId);
  const live = validateA2uiStream(golden.messages.slice(0, 2));
  const surface = live.surfaces.get('wire-golden');
  assert.equal(live.warnings.length, 0);
  assert.ok(surface);
  assert.equal(surface.catalogId, golden.catalogId);
  assert.equal(surface.hasRoot, true);
  const finished = validateA2uiStream(golden.messages);
  assert.equal(finished.warnings.length, 0);
  assert.equal(finished.surfaces.has('wire-golden'), false);
});
