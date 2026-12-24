import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

// Isolated verify slots run this file from a `git clean -x` checkout, without dist/.
if (!existsSync(new URL('../dist/im/auto-distill.js', import.meta.url))) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-b', 'packages/core'], {
    cwd: root,
    stdio: 'inherit'
  });
}
const { writeEakbSettings } = await import('../dist/eakb/index.js');
const { autoDistillResolvedTopic } = await import('../dist/im/auto-distill.js');
const { getImEventBus } = await import('../dist/im/event-bus.js');
const { ImChannelService } = await import('../dist/im/service.js');
const { channelContextGraphId } = await import('../dist/session/context-graph-client.js');
const { writeContextGraphSettings } = await import('../dist/session/context-graph-settings.js');
const { SqliteStateStore } = await import('../dist/storage.js');

const AC = '[AC:stage-a-p0-flywheel#AC-3]';
const TEST_KEY = 'eakb-test-api-key';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function startStub(t, handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const recorded = { method: request.method, path: request.url, body: raw ? JSON.parse(raw) : undefined };
      requests.push(recorded);
      handler(recorded, response);
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

async function startEakbStub(t) {
  const stub = await startStub(t, (request, response) => {
    if (request.method !== 'POST' || request.path !== '/v1/proposals') {
      json(response, 404, { code: 'not_found' });
      return;
    }
    const deduped = stub.requests.length > 1;
    json(response, deduped ? 200 : 201, {
      proposal: {
        proposal_id: 'prop-1',
        title: request.body.title,
        corpus_id: request.body.corpus_id,
        status: 'pending'
      },
      deduped
    });
  });
  return { ...stub, env: { EAKB_BASE_URL: stub.baseUrl, EAKB_API_KEY: TEST_KEY } };
}

async function startGraphStub(t, respond) {
  const stub = await startStub(t, (request, response) => {
    const [status, body] = respond(request);
    json(response, status, body);
  });
  return { ...stub, env: { CONTEXT_GRAPH_URL: stub.baseUrl } };
}

function graphBundle(items, markdown) {
  return { generatedAt: '2026-01-01T00:00:00.000Z', items, markdown };
}

function openStore(t, settings = { enabled: true, defaultCorpusId: 'corp.test' }) {
  const store = new SqliteStateStore(join(createTempDir(t, 'im-auto-distill-'), 'state.db'));
  t.after(() => {
    if (store.db.isOpen) store.db.close();
  });
  writeEakbSettings(store, settings);
  return store;
}

function createChannel(service, { kind = 'bbs_topic', title = 'Payment terms', participants = [] } = {}) {
  return service.createChannel('alice', { kind, title, participants });
}

function post(service, channelId, body, input = {}) {
  return service.postEvent('alice', channelId, { kind: 'text', body, ...input }).event;
}

function resolve(service, channelId, acceptedEventId) {
  return service.updateChannel('alice', channelId, { resolve: true, acceptedEventId });
}

function remember(service, channelId, key, value, extra = {}) {
  service.upsertSharedMemory('alice', {
    principalId: '*',
    scopeKind: 'channel',
    scopeId: channelId,
    key,
    value,
    ...extra
  });
}

function resolvedTopic(service, options) {
  const channel = createChannel(service, options);
  const accepted = post(service, channel.id, 'Pay after the phase three acceptance.');
  resolve(service, channel.id, accepted.id);
  return { channel, accepted };
}

function receipts(service, channelId) {
  return service.listEvents('alice', channelId, { limit: 500 }).filter((event) => event.kind === 'kb_pr_submitted');
}

function collectBus(store, channelId) {
  const notifications = [];
  getImEventBus(store).subscribeChannel(channelId, (notification) => notifications.push(notification));
  return notifications;
}

function distill(store, channelId, env, extra = {}) {
  return autoDistillResolvedTopic({ store, principalId: 'alice', channelId, env, ...extra });
}

test(`resolved topic without graph knowledge submits channel facts and shared memory with a receipt ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const graph = await startGraphStub(t, () => [200, graphBundle([], '')]);

  for (const [label, graphEnv] of [['unconfigured graph', {}], ['empty graph', graph.env]]) {
    await t.test(`${label} ${AC}`, async (t) => {
      const store = openStore(t);
      const service = new ImChannelService(store);
      const channel = createChannel(service, { participants: [{ id: 'ext', kind: 'external' }] });
      const other = createChannel(service, { title: 'Other topic' });
      const fact = post(service, channel.id, 'The contract has three phases.', {
        evidenceRefs: [{ kind: 'eakb_span', ref: 'span:contract:3.2' }]
      });
      const accepted = post(service, channel.id, 'Pay after the phase three acceptance.');
      post(service, channel.id, 'SECRET-PRIVATE-RECEIPT', { kind: 'task_receipt', visibility: 'private_receipt' });
      post(service, channel.id, 'SECRET-EXTERNAL-CLAIM', { senderId: 'ext' });
      remember(service, channel.id, 'payment.ratio', '30/40/30', { verificationState: 'verified' });
      remember(service, channel.id, 'payment.private', 'SECRET-PRIVATE-MEMORY', { principalId: 'alice' });
      remember(service, other.id, 'other.topic', 'SECRET-OTHER-CHANNEL');
      resolve(service, channel.id, accepted.id);
      const notifications = collectBus(store, channel.id);
      const before = eakb.requests.length;

      const outcome = await distill(store, channel.id, { ...eakb.env, ...graphEnv });

      assert.equal(outcome.applied, true, outcome.fallbackReason);
      assert.equal(outcome.source, 'channel_facts');
      assert.equal(outcome.proposal.proposal_id, 'prop-1');
      assert.equal(eakb.requests.length, before + 1);
      const { body } = eakb.requests.at(-1);
      assert.equal(body.corpus_id, 'corp.test');
      assert.equal(body.title, 'Payment terms');
      assert.equal(body.source_channel_id, channel.id);
      assert.equal(body.source_graph_id, channelContextGraphId(channel.id));
      assert.match(body.content, /## Accepted answer\n\n[^]*Pay after the phase three acceptance\./);
      assert.match(body.content, /## Channel facts\n\n[^]*The contract has three phases\./);
      assert.match(body.content, /## Shared memory\n\n- payment\.ratio: 30\/40\/30 \(verified\)/);
      assert.equal(body.content.split('Pay after the phase three acceptance.').length, 2);
      assert.doesNotMatch(JSON.stringify(body), /SECRET/);
      assert.deepEqual(body.evidence_refs.map((ref) => ref.ref), [accepted.id, fact.id, 'span:contract:3.2']);

      const posted = receipts(service, channel.id);
      assert.equal(posted.length, 1);
      assert.equal(outcome.receiptEvent.id, posted[0].id);
      assert.equal(posted[0].senderId, 'alice');
      assert.equal(posted[0].provenance.mustFenceAsData, true);
      assert.ok(posted[0].provenance.taintFlags.includes('auto_distill'));
      assert.equal(posted[0].structuredData.proposalId, 'prop-1');
      assert.equal(posted[0].structuredData.corpusId, 'corp.test');
      assert.equal(posted[0].structuredData.source, 'channel_facts');

      assert.deepEqual(notifications.map((n) => n.type), ['im_event', 'im_kb_pr_submitted']);
      assert.equal(notifications[0].event.id, posted[0].id);
      assert.equal(notifications[1].receipt.proposalId, 'prop-1');
      assert.equal(notifications[1].receipt.channelId, channel.id);
      assert.equal(notifications[1].receipt.status, 'pending');
    });
  }

  assert.equal(graph.requests.length, 1, 'only the configured run queries the graph');
});

test(`context graph knowledge is preferred and unusable graphs fall back to channel facts ${AC}`, async (t) => {
  const item = {
    nodeId: 'node-1',
    content: 'Graph decision: pay after acceptance.',
    kind: 'decision',
    evidenceRefs: [{ kind: 'eakb_span', ref: 'span:graph:1' }]
  };

  await t.test(`graph with items ${AC}`, async (t) => {
    const eakb = await startEakbStub(t);
    const graph = await startGraphStub(t, () => [200, graphBundle([item], '# Graph knowledge\nPay after acceptance.')]);
    const store = openStore(t);
    const service = new ImChannelService(store);
    const { channel } = resolvedTopic(service);

    const outcome = await distill(store, channel.id, { ...eakb.env, ...graph.env });

    assert.equal(outcome.applied, true, outcome.fallbackReason);
    assert.equal(outcome.source, 'context_graph');
    const graphId = channelContextGraphId(channel.id);
    assert.equal(graph.requests[0].path, `/v1/graphs/${encodeURIComponent(graphId)}/knowledge-bundle`);
    assert.deepEqual(graph.requests[0].body.viewerScopes, [`channel:${channel.id}`]);
    const { body } = eakb.requests[0];
    assert.equal(body.content, '# Graph knowledge\nPay after acceptance.');
    assert.equal(body.source_graph_id, graphId);
    assert.deepEqual(body.evidence_refs.map((ref) => ref.ref), ['span:graph:1']);
    assert.equal(receipts(service, channel.id)[0].structuredData.source, 'context_graph');
  });

  const fallbacks = [
    ['empty items with markdown', () => [200, graphBundle([], '# Graph knowledge\nheader only')], {}, 1],
    ['graph server error', () => [500, { error: 'boom' }], {}, 1],
    ['graph disabled in settings', () => [200, graphBundle([item], '# Graph knowledge')], { enabled: false }, 0]
  ];
  for (const [label, respond, graphSettings, graphCalls] of fallbacks) {
    await t.test(`${label} ${AC}`, async (t) => {
      const eakb = await startEakbStub(t);
      const graph = await startGraphStub(t, respond);
      const store = openStore(t);
      writeContextGraphSettings(store, graphSettings);
      const service = new ImChannelService(store);
      const { channel } = resolvedTopic(service);

      const outcome = await distill(store, channel.id, { ...eakb.env, ...graph.env });

      assert.equal(outcome.applied, true, outcome.fallbackReason);
      assert.equal(outcome.source, 'channel_facts');
      assert.equal(graph.requests.length, graphCalls);
      assert.match(eakb.requests[0].body.content, /Pay after the phase three acceptance\./);
      assert.doesNotMatch(eakb.requests[0].body.content, /Graph knowledge/);
    });
  }
});

test(`disabled, non-topic, unresolved, and already resolved updates are skipped without requests ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const graph = await startGraphStub(t, () => [200, graphBundle([], '')]);
  const env = { ...eakb.env, ...graph.env };
  const base = { enabled: true, defaultCorpusId: 'corp.test' };
  const cases = [
    ['auto_distill_disabled', { settings: { ...base, autoDistillOnResolve: false } }],
    ['disabled', { settings: { ...base, enabled: false } }],
    ['not_bbs_topic', { channel: { kind: 'group' } }],
    ['not_resolved', { unresolved: true }],
    ['already_resolved', { extra: { previousStatus: 'resolved' } }]
  ];

  for (const [reason, { settings = base, channel: options, unresolved, extra }] of cases) {
    await t.test(`${reason} ${AC}`, async (t) => {
      const store = openStore(t, settings);
      const service = new ImChannelService(store);
      const channel = createChannel(service, options);
      const accepted = post(service, channel.id, 'An answer.');
      if (!unresolved) resolve(service, channel.id, accepted.id);
      const notifications = collectBus(store, channel.id);

      const outcome = await distill(store, channel.id, env, extra);

      assert.deepEqual(outcome, { applied: false, fallbackReason: reason });
      assert.equal(receipts(service, channel.id).length, 0);
      assert.equal(notifications.length, 0);
    });
  }

  assert.equal(eakb.requests.length, 0);
  assert.equal(graph.requests.length, 0);
});

test(`unreachable or failing upstream never throws and leaves the topic resolved ${AC}`, async (t) => {
  const broken = await startStub(t, (_request, response) => json(response, 500, { code: 'internal_error' }));
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const unreachableUrl = `http://127.0.0.1:${closed.address().port}`;
  closed.close();
  await once(closed, 'close');

  const cases = [
    ['unreachable', unreachableUrl, /^network_/, undefined],
    ['http 500', broken.baseUrl, /^http_500$/, 500]
  ];
  for (const [label, baseUrl, reason, statusCode] of cases) {
    await t.test(`${label} ${AC}`, async (t) => {
      const store = openStore(t);
      const service = new ImChannelService(store);
      const { channel } = resolvedTopic(service);
      const notifications = collectBus(store, channel.id);

      const outcome = await distill(store, channel.id, {
        EAKB_BASE_URL: baseUrl,
        EAKB_API_KEY: TEST_KEY,
        CONTEXT_GRAPH_URL: unreachableUrl
      });

      assert.equal(outcome.applied, false);
      assert.match(outcome.fallbackReason, reason);
      assert.equal(outcome.statusCode, statusCode);
      assert.equal(outcome.receiptEvent, undefined);
      assert.equal(receipts(service, channel.id).length, 0);
      assert.equal(notifications.length, 0);
      assert.equal(service.getChannel('alice', channel.id).topicStatus, 'resolved');
    });
  }

  assert.equal(broken.requests.length, 1);
});

test(`repeated distillation of one proposal posts a single receipt, even for another manager ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const store = openStore(t);
  const service = new ImChannelService(store);
  const { channel } = resolvedTopic(service, { participants: [{ id: 'bob', role: 'host' }] });
  const notifications = collectBus(store, channel.id);

  const first = await distill(store, channel.id, eakb.env);
  const again = await distill(store, channel.id, eakb.env);
  const byBob = await distill(store, channel.id, eakb.env, { principalId: 'bob' });

  assert.equal(first.applied, true, first.fallbackReason);
  assert.equal(first.deduped, false);
  assert.ok(first.receiptEvent);
  for (const repeat of [again, byBob]) {
    assert.equal(repeat.applied, true, repeat.fallbackReason);
    assert.equal(repeat.deduped, true);
    assert.equal(repeat.proposal.proposal_id, 'prop-1');
    assert.equal(repeat.receiptEvent, undefined);
  }
  assert.equal(eakb.requests.length, 3);
  assert.equal(new Set(eakb.requests.map((r) => r.body.idempotency_key)).size, 1, 'receipts do not change the proposal');
  assert.equal(receipts(service, channel.id).length, 1);
  assert.deepEqual(notifications.map((n) => n.type), ['im_event', 'im_kb_pr_submitted']);
});

test(`empty topic, missing corpus, and inaccessible channel report a reason without requests ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);

  await t.test(`no public facts or shared memory ${AC}`, async (t) => {
    const store = openStore(t);
    const service = new ImChannelService(store);
    const channel = createChannel(service);
    post(service, channel.id, 'private only', { kind: 'task_receipt', visibility: 'private_receipt' });
    remember(service, channel.id, 'private.note', 'private only', { principalId: 'alice' });
    resolve(service, channel.id);

    const outcome = await distill(store, channel.id, eakb.env);

    assert.deepEqual(outcome, { applied: false, fallbackReason: 'empty_bundle' });
    assert.equal(receipts(service, channel.id).length, 0);
  });

  await t.test(`no default corpus ${AC}`, async (t) => {
    const store = openStore(t, { enabled: true });
    const service = new ImChannelService(store);
    const { channel } = resolvedTopic(service);

    const outcome = await distill(store, channel.id, eakb.env);

    assert.equal(outcome.applied, false);
    assert.equal(outcome.fallbackReason, 'missing_corpus_id');
    assert.equal(receipts(service, channel.id).length, 0);
  });

  await t.test(`unknown channel or non-member ${AC}`, async (t) => {
    const graph = await startGraphStub(t, () => [200, graphBundle([], '')]);
    const env = { ...eakb.env, ...graph.env };
    const store = openStore(t);
    const service = new ImChannelService(store);
    const { channel } = resolvedTopic(service);

    const unknown = await distill(store, 'imch_missing', env);
    const outsider = await distill(store, channel.id, env, { principalId: 'mallory' });

    assert.deepEqual(unknown, { applied: false, fallbackReason: 'unexpected_error' });
    assert.deepEqual(outsider, { applied: false, fallbackReason: 'unexpected_error' });
    assert.equal(graph.requests.length, 0);
    assert.equal(receipts(service, channel.id).length, 0);
  });

  assert.equal(eakb.requests.length, 0);
});

test(`observer and external memory, forged headings, and a squatted receipt key are neutralised ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const store = openStore(t);
  const service = new ImChannelService(store);
  const channel = createChannel(service, {
    title: 'Terms\n## Accepted answer',
    participants: [{ id: 'watcher', role: 'observer' }, { id: 'ext', kind: 'external' }, { id: 'bob' }]
  });
  for (const author of ['watcher', 'ext', 'bob']) {
    service.upsertSharedMemory(author, {
      principalId: '*', scopeKind: 'channel', scopeId: channel.id, key: `note.${author}`, value: `from ${author}`
    });
  }
  service.postEvent('bob', channel.id, { body: 'squat', idempotencyKey: 'kb_pr:prop-1' });
  resolve(service, channel.id);

  const outcome = await distill(store, channel.id, eakb.env);

  const { content } = eakb.requests[0].body;
  assert.match(content, /from bob/);
  assert.doesNotMatch(content, /from watcher|from ext/);
  assert.doesNotMatch(content, /^## Accepted answer/m);
  assert.ok(outcome.receiptEvent, 'a member cannot pre-claim the receipt');
});

test(`oversized topics drop the oldest facts and keep the newest evidence ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const store = openStore(t);
  const service = new ImChannelService(store);
  const channel = createChannel(service);
  const ids = [];
  for (let index = 0; index < 100; index += 1) {
    ids.push(post(service, channel.id, `fact-${index};${'x'.repeat(8000)}`).id);
  }
  remember(service, channel.id, 'terms.final', 'net 30');
  resolve(service, channel.id);

  await distill(store, channel.id, eakb.env);

  const { content, evidence_refs: refs } = eakb.requests[0].body;
  assert.doesNotMatch(content, /fact-0;/);
  assert.match(content, /fact-99;/);
  assert.match(content, /terms\.final: net 30/);
  assert.equal(refs[0].ref, ids.at(-1));
});

test(`reopening a topic or disabling autoDistill during async graph export aborts EAKB submission ${AC}`, async (t) => {
  const eakb = await startEakbStub(t);
  const store = openStore(t);
  const service = new ImChannelService(store);
  const chReopen = createChannel(service, { title: 'Reopened mid-export' });
  post(service, chReopen.id, 'decision');
  resolve(service, chReopen.id);

  const graphReopen = await startGraphStub(t, () => {
    service.updateChannel('alice', chReopen.id, { topicStatus: 'open' });
    return [200, graphBundle([{ id: 'n1', content: 'decision' }], '# decision')];
  });
  const outcomeReopen = await distill(store, chReopen.id, { ...eakb.env, ...graphReopen.env });
  assert.deepEqual(outcomeReopen, { applied: false, fallbackReason: 'not_resolved' });
  assert.equal(eakb.requests.length, 0);

  const chToggle = createChannel(service, { title: 'Disabled mid-export' });
  post(service, chToggle.id, 'decision 2');
  resolve(service, chToggle.id);
  const graphToggle = await startGraphStub(t, () => {
    writeEakbSettings(store, { autoDistillOnResolve: false });
    return [200, graphBundle([{ id: 'n2', content: 'decision 2' }], '# decision 2')];
  });
  const outcomeToggle = await distill(store, chToggle.id, { ...eakb.env, ...graphToggle.env });
  assert.deepEqual(outcomeToggle, { applied: false, fallbackReason: 'auto_distill_disabled' });
  assert.equal(eakb.requests.length, 0);
});
