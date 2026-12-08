import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteStateStore } from '../dist/storage.js';
import {
  A2uiActionValidationError,
  applyA2uiEnvelopesToSessionMetadata,
  foldSessionA2uiSurfaces,
  parseA2uiActionMessageText,
  projectA2uiMessagesForModel,
  recordSessionA2uiDraft,
  replaySessionA2uiMetadata,
  validateAndBoundA2uiAction
} from '../dist/a2ui/surface-state.js';
import { MAX_A2UI_DRAFT_BYTES, MAX_A2UI_SNAPSHOT_BYTES } from '../dist/a2ui/protocol.js';
import { prepareMessagesForModel } from '../dist/turn/prepare-view.js';

const surfaceId = 'sales';
const catalogId = 'sales-catalog';
const sessionId = 'session';
const create = (id = surfaceId) => ({
  version: 'v0.9',
  createSurface: { surfaceId: id, catalogId, sendDataModel: true }
});
const components = (...list) => ({
  version: 'v0.9',
  updateComponents: { surfaceId, components: list }
});
const data = (value, path) => ({ version: 'v0.9', updateDataModel: { surfaceId, value, path } });
const dismiss = { version: 'v0.9', deleteSurface: { surfaceId } };
const button = {
  id: 'save', component: 'Button', child: 'label', action: { event: { name: 'sales.save' } }
};
const table = {
  id: 'tbl', component: 'Table', columns: [{ key: 'quarter', label: 'Quarter' }],
  rows: { path: '/rows' }, rowAction: { name: 'sales.inspect' }
};
const render = [create(), components({ id: 'root', component: 'Card', child: 'tbl' }, table, button),
  data({ fields: { owner: 'server', region: 'west' }, rows: [{ quarter: 'Q1', sales: 50 }] })];
const surfacePart = (...messages) => ({ type: 'surface_update', surfaceId, catalogId, messages });
const message = (seq, role, ...parts) => ({
  id: `m${seq}`, seq, sessionId, role, parts, createdAt: new Date(0).toISOString()
});
const user = (seq, text) => message(seq, 'user', { type: 'text', text });
const lastText = (msg) => msg.parts.at(-1).text;
const drafted = (metadata, dataRevision, dataModel) =>
  recordSessionA2uiDraft(metadata, { surfaceId, dataRevision, dataModel });
const action = (metadata, body, messages = []) => validateAndBoundA2uiAction({
  session: { id: sessionId, metadata }, messages, body: { surfaceId, ...body }
});
const active = (metadata, messages = []) =>
  foldSessionA2uiSurfaces({ id: sessionId, metadata }, messages).get(surfaceId);

test('matching draft overlays retained nested values and a later data revision supersedes it [AC:a2ui-drafts-snapshots-charts#AC-1]', () => {
  const initial = applyA2uiEnvelopesToSessionMetadata({}, render);
  const metadata = drafted(initial, 1, { fields: { owner: 'draft' } });
  assert.equal(active(metadata).dataRevision, 1);
  assert.deepEqual(active(metadata).dataModel.fields, { owner: 'draft', region: 'west' });
  assert.equal(initial.a2uiSurfaces[surfaceId].dataModel.fields.owner, 'server');
  assert.ok(Number.isFinite(Date.parse(metadata.a2uiDrafts[surfaceId].updatedAt)));

  const next = [message(4, 'tool', surfacePart(data('new', '/fields/owner')))];
  assert.equal(active(metadata, next).dataRevision, 2);
  assert.deepEqual(active(metadata, next).dataModel.fields, { owner: 'new', region: 'west' });
  assert.equal(active(drafted(initial, 2, { fields: { owner: 'future' } })).dataModel.fields.owner, 'server');
});

test('model updates decode JSON Pointer, edit arrays, and reset data and components on recreation [AC:a2ui-drafts-snapshots-charts#AC-1]', () => {
  const start = applyA2uiEnvelopesToSessionMetadata({}, render);
  const updated = applyA2uiEnvelopesToSessionMetadata(start, [
    components({ ...table, columns: [{ key: 'sales' }] }),
    data('escaped', '/fields/with~1slash~0suffix'),
    data(60, '/rows/0/sales'),
    data({ quarter: 'Q2', sales: 70 }, '/rows/-'),
    data(undefined, '/rows/0')
  ]);
  assert.deepEqual(active(updated).dataModel, {
    fields: { owner: 'server', region: 'west', 'with/slash~suffix': 'escaped' },
    rows: [{ quarter: 'Q2', sales: 70 }]
  });
  assert.equal(active(updated).components.root.component, 'Card');
  assert.deepEqual(active(updated).components.tbl.columns, [{ key: 'sales' }]);
  assert.equal(active(start).dataModel.rows[0].sales, 50);

  const reset = applyA2uiEnvelopesToSessionMetadata(drafted(updated, 0, { stale: true }), [create()]);
  assert.equal(active(reset).dataRevision, 0);
  assert.deepEqual(active(reset).components, {});
  assert.deepEqual(active(reset).dataModel, {});
  assert.equal(reset.a2uiDrafts[surfaceId], undefined);
  assert.deepEqual(active(applyA2uiEnvelopesToSessionMetadata(reset, [data({ newRoot: true }, '/')])).dataModel, {
    newRoot: true
  });
});

test('draft admission validates inputs and bounds storage by UTF-8 bytes and recency [AC:a2ui-drafts-snapshots-charts#AC-1]', () => {
  for (const invalid of [
    { surfaceId: ' ' }, { dataRevision: -1 }, { dataRevision: 1.1 }, { dataRevision: '1' },
    { dataModel: [] }, { dataModel: null }, { dataModel: new Date() },
    { dataModel: { text: '表'.repeat(MAX_A2UI_DRAFT_BYTES / 3) } }
  ]) {
    assert.throws(() => recordSessionA2uiDraft({}, { surfaceId, dataRevision: 1, dataModel: {}, ...invalid }),
      A2uiActionValidationError);
  }
  let metadata = applyA2uiEnvelopesToSessionMetadata({}, Array.from({ length: 25 }, (_, i) => create(`s${i}`)));
  assert.equal(foldSessionA2uiSurfaces({ metadata }, []).size, 24);
  assert.equal(metadata.a2uiSurfaces.s0, undefined);
  assert.throws(
    () => recordSessionA2uiDraft(metadata, { surfaceId: 's0', dataRevision: 0, dataModel: {} }),
    A2uiActionValidationError
  );
  assert.throws(
    () => recordSessionA2uiDraft(metadata, { surfaceId: 'unknown', dataRevision: 0, dataModel: {} }),
    A2uiActionValidationError
  );
  let draftMeta = {};
  for (let i = 0; i < 26; i++) {
    const id = i === 25 ? 's1' : `s${i}`;
    draftMeta = recordSessionA2uiDraft(draftMeta, { surfaceId: id, dataRevision: 1, dataModel: { i } });
  }
  assert.equal(Object.keys(draftMeta.a2uiDrafts).length, 24);
  assert.equal(draftMeta.a2uiDrafts.s0, undefined);
  assert.equal(draftMeta.a2uiDrafts.s1.dataModel.i, 25);

  // Lower revision cannot overwrite a newer stored draft, and previous lifecycle generation is ignored after recreate
  const newerDraft = recordSessionA2uiDraft({}, { surfaceId: 's1', dataRevision: 3, dataModel: { v: 3 } });
  const olderAttempt = recordSessionA2uiDraft(newerDraft, { surfaceId: 's1', dataRevision: 1, dataModel: { v: 1 } });
  assert.deepEqual(olderAttempt.a2uiDrafts.s1.dataModel, { v: 3 });

  const gen0 = applyA2uiEnvelopesToSessionMetadata({}, render);
  const recreated = applyA2uiEnvelopesToSessionMetadata(gen0, [dismiss, ...render]);
  assert.equal(recreated.a2uiSurfaces[surfaceId].generation, 1);
  const stalePrevLifecycle = recordSessionA2uiDraft(recreated, {
    surfaceId,
    dataRevision: 1,
    generation: 0,
    dataModel: { fields: { owner: 'from-old-instance' } }
  });
  assert.equal(stalePrevLifecycle.a2uiDrafts?.[surfaceId], undefined);
  assert.equal(active(stalePrevLifecycle).dataModel.fields.owner, 'server');
  const freshLifecycle = recordSessionA2uiDraft(recreated, {
    surfaceId,
    dataRevision: 1,
    generation: 1,
    dataModel: { fields: { owner: 'from-new-instance' } }
  });
  assert.equal(active(freshLifecycle).dataModel.fields.owner, 'from-new-instance');
});

test('actions enforce declarations and tombstones while preserving callbacks for unknown legacy surfaces [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const metadata = applyA2uiEnvelopesToSessionMetadata({}, [...render, components(
    { id: 'rows', component: 'Table', rowAction: 'rows.open' },
    { id: 'approval', component: 'ApprovalRequest' },
    { id: 'todo', component: 'TodoEditable' }
  )]);
  for (const name of ['sales.save', 'sales.inspect', 'rows.open', 'approval.approve', 'approval.deny', 'todo.save']) {
    assert.equal(action(metadata, { name }).payload.name, name);
  }
  for (const invalid of [
    { name: 'sales.unlisted' },
    { name: ' ' },
    { surfaceId: '', name: 'sales.save' },
    { surfaceId: 'unknown-in-active-session', name: 'sales.save' }
  ]) {
    assert.throws(() => action(metadata, invalid), A2uiActionValidationError);
  }
  assert.equal(action({}, { surfaceId: 'a2ui-e2e', name: 'save' }).payload.surfaceId, 'a2ui-e2e');

  const deletedMessage = message(6, 'tool', surfacePart(dismiss));
  const withDraft = drafted(metadata, 1, { notes: 'draft' });
  assert.throws(() => action(withDraft, { name: 'sales.save' }, [deletedMessage]), A2uiActionValidationError);
  const closed = applyA2uiEnvelopesToSessionMetadata(withDraft, [dismiss]);
  assert.equal(closed.a2uiSurfaces[surfaceId], undefined);
  assert.equal(closed.a2uiDrafts[surfaceId], undefined);
  assert.equal(active(closed).deleted, true);
  assert.throws(() => action(closed, { name: 'sales.save' }), A2uiActionValidationError);
  const reopened = applyA2uiEnvelopesToSessionMetadata(closed, [create(), components(button)]);
  assert.throws(() => action(reopened, { name: 'sales.save' }), A2uiActionValidationError);
  assert.throws(() => action(reopened, { name: 'sales.save', generation: 0 }), A2uiActionValidationError);
  assert.equal(action(reopened, { name: 'sales.save', generation: 1 }).payload.name, 'sales.save');

  const deleteBeforeCreate = applyA2uiEnvelopesToSessionMetadata({}, [dismiss, create()]);
  assert.equal(deleteBeforeCreate.a2uiSurfaces[surfaceId].generation, 1);
});

test('bounded action payload retains form fields, cleans the label, and clears the draft [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const metadata = drafted(applyA2uiEnvelopesToSessionMetadata({}, render), 1, { abandoned: true });
  const body = {
    name: 'sales.save',
    label: '\x00Save\n' + '✨'.repeat(150),
    context: { short: 'ok', long: '表'.repeat(9000) },
    formState: { fields: { owner: 'submitted' }, comment: '"\\'.repeat(9000) },
    dataModel: { flag: true, rows: Array.from({ length: 2500 }, (_, i) => ({ i })) }
  };
  const { payload, nextMetadata } = action(metadata, body);
  assert.deepEqual(payload, action(metadata, body).payload);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= MAX_A2UI_SNAPSHOT_BYTES);
  assert.equal(payload.truncated, true);
  assert.ok(payload.label.startsWith('Save✨'));
  assert.equal(Array.from(payload.label).length, 120);
  assert.equal(payload.context.short, 'ok');
  assert.equal(payload.formState.fields.owner, 'submitted');
  assert.equal(payload.dataModel.flag, true);
  assert.equal(nextMetadata.a2uiDrafts[surfaceId], undefined);
  assert.deepEqual(active(nextMetadata).dataModel.fields, { owner: 'submitted', region: 'west' });

  const wire = `[a2ui:action sales.save] ${JSON.stringify(payload)}`;
  assert.deepEqual(parseA2uiActionMessageText(wire), payload);
  assert.equal(parseA2uiActionMessageText('[a2ui:action sales.save] invalid JSON'), undefined);
  assert.equal(parseA2uiActionMessageText('[a2ui:action sales.save] {"surfaceId":"sales","name":"other"}'), undefined);
  const view = projectA2uiMessagesForModel({ metadata: {} }, [user(1, wire), user(2, 'continue')]);
  assert.match(lastText(view[0]), /^User action: Save.*action="sales.save", surface="sales"/);
  assert.match(lastText(view[0]), /context and form values = .*submitted/);
  assert.doesNotMatch(lastText(view[0]), /\[a2ui:action/);
});

test('only paired render calls with projected or superseded state are compacted [AC:a2ui-drafts-snapshots-charts#AC-3]', () => {
  const input = { surfaceId, catalogId, messages: render };
  const toolCall = (toolCallId, args = input) => ({ type: 'tool_call', toolCallId, name: 'a2ui_render', input: args });
  const result = (toolCallId) => ({ type: 'tool_result', toolCallId, name: 'a2ui_render', ok: true, content: 'updated' });
  const transcript = [
    user(1, 'Show sales'),
    message(2, 'assistant', toolCall('call-1')),
    message(3, 'tool', result('call-1'), surfacePart(...render)),
    message(4, 'assistant', toolCall('untracked', { surfaceId: 'other', messages: render })),
    message(5, 'tool', result('untracked')),
    user(6, 'Continue editing'),
    message(7, 'assistant', toolCall('call-1'))
  ];
  const original = structuredClone(transcript);
  const view = projectA2uiMessagesForModel({ metadata: {} }, transcript);
  assert.deepEqual(transcript, original);
  assert.deepEqual(view[1].parts[0], {
    ...transcript[1].parts[0],
    input: { surfaceId, catalogId, _compacted: 'active state projected in [Active A2UI surfaces]', envelopeCount: 3 }
  });
  assert.deepEqual(view[2].parts[0], result('call-1'));
  assert.equal(view[3].parts[0].input.messages.length, 3);
  assert.equal(view[6].parts[0].input.messages.length, 3);
  assert.equal(lastText(view[0]), 'Show sales');
  const snapshot = lastText(view[5]);
  assert.match(snapshot, /\[Active A2UI surfaces\]/);
  assert.match(snapshot, /root: Card\(child=tbl\)/);
  assert.match(snapshot, /tbl: Table\(columns=\[.*quarter/);
  assert.match(snapshot, /"sales":50/);

  const closed = projectA2uiMessagesForModel({ metadata: {} }, [
    ...transcript,
    message(8, 'tool', { ...result('delete'), name: 'a2ui_delete_surface' }, surfacePart(dismiss)),
    user(9, 'Anything left?')
  ]);
  assert.equal(closed[1].parts[0].input.envelopeCount, 3);
  assert.equal(lastText(closed.at(-1)), 'Anything left?');
});

test('snapshot stays within its character budget and includes current draft fields and component IDs [AC:a2ui-drafts-snapshots-charts#AC-3]', () => {
  const metadata = drafted(applyA2uiEnvelopesToSessionMetadata({}, [
    ...render, data('星'.repeat(7000), '/description')
  ]), 2, { fields: { owner: 'draft' } });
  const view = projectA2uiMessagesForModel({ metadata }, [user(1, 'continue')], { maxSnapshotChars: 400 });
  const snapshot = lastText(view[0]);
  assert.ok(snapshot.length <= 400);
  assert.match(snapshot, /"sales"/);
  assert.match(snapshot, /sales-catalog/);
  assert.match(snapshot, /root: Card\(child=tbl\)/);
  assert.match(snapshot, /"owner":"draft"/);
});

test('prepare-view persists canonical state before compaction and does not replay old updates across turns [AC:a2ui-drafts-snapshots-charts#AC-3]', async (t) => {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  const session = store.createSession({ mode: 'chat', agentId: 'general', title: 'Sales', metadata: {} });
  const host = {
    store, emitTrace() {}, turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  const seq = (n, role, ...parts) => ({ ...message(n, role, ...parts), sessionId: session.id });
  const request = (n, text) => seq(n, 'user', { type: 'text', text });
  const prefix = [seq(1, 'tool', surfacePart(...render)), seq(2, 'tool', surfacePart(data(60, '/rows/0/sales')))];
  await prepareMessagesForModel(host, session, [...prefix, request(3, 'Continue')]);
  let latest = store.getSession(session.id);
  assert.equal(latest.metadata.a2uiSurfaces[surfaceId].dataRevision, 2);
  const metadata = drafted(latest.metadata, 2, { fields: { owner: 'draft' } });
  latest = store.updateSession(session.id, { metadata: { ...metadata, unrelated: 'preserve' } });
  const view = await prepareMessagesForModel(host, session, [...prefix, request(4, 'Continue')]);
  assert.match(lastText(view.at(-1)), /"owner":"draft"/);
  assert.deepEqual(store.getSession(session.id).metadata, latest.metadata);
  const submitted = validateAndBoundA2uiAction({
    session: latest, messages: prefix, body: { surfaceId, name: 'sales.save', formState: { fields: { owner: 'submitted' } } }
  });
  latest = store.updateSession(session.id, { metadata: submitted.nextMetadata });
  const summary = { ...seq(5, 'system', { type: 'text', text: 'Earlier sales setup' }), key: 'compact-summary' };
  const compacted = await prepareMessagesForModel(host, latest, [
    prefix[1], request(6, 'Edit the sales table'), summary
  ]);
  assert.match(lastText(compacted.at(-1)), /"owner":"submitted"/);
  assert.match(lastText(compacted.at(-1)), /"sales":60/);
  assert.equal(store.getSession(session.id).metadata.a2uiSurfaces[surfaceId].dataRevision, 3);

  const deleted = seq(7, 'tool',
    { type: 'tool_result', toolCallId: 'delete', name: 'a2ui_delete_surface', ok: true, content: 'Dismissed' },
    surfacePart(dismiss));
  const afterDelete = await prepareMessagesForModel(host, latest, [prefix[1], summary, deleted, request(8, 'continue')]);
  assert.equal(lastText(afterDelete.at(-1)), 'continue');
  const persistedClose = store.getSession(session.id);
  assert.equal(persistedClose.metadata.a2uiSurfaces[surfaceId], undefined);
  assert.throws(() => action(persistedClose.metadata, { name: 'sales.save' }), A2uiActionValidationError);
});

test('tool-result replacements do not replay a processed A2UI update [AC:a2ui-drafts-snapshots-charts#AC-3]', async (t) => {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  const session = store.createSession({ mode: 'chat', agentId: 'general', title: 'Replacement' });
  const host = {
    store, emitTrace() {}, turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Render sales' }]);
  store.appendMessage(session.id, 'assistant', [{
    type: 'tool_call', toolCallId: 'render', name: 'a2ui_render', input: { surfaceId, messages: render }
  }]);
  const result = {
    type: 'tool_result', toolCallId: 'render', name: 'a2ui_render', ok: true, content: 'Original output'
  };
  const rendered = store.appendMessage(session.id, 'tool', [result, surfacePart(...render)]);
  await prepareMessagesForModel(host, session, store.foldMessages(session.id));
  const latest = store.getSession(session.id);
  store.updateSession(session.id, {
    metadata: drafted(latest.metadata, 1, { fields: { owner: 'draft' } })
  });

  const pruned = store.appendReplacement(session.id, {
    startSeq: rendered.seq, endSeq: rendered.seq, role: 'tool',
    parts: [{ ...result, content: 'Pruned output' }, surfacePart(...render)]
  });
  assert.ok(pruned.seq > rendered.seq);
  const view = await prepareMessagesForModel(host, session, store.foldMessages(session.id));
  assert.match(lastText(view[0]), /"owner":"draft"/);
  assert.equal(active(store.getSession(session.id).metadata).dataRevision, 1);
});

test('persisted A2UI snapshots respect revoked shared-context history [AC:a2ui-drafts-snapshots-charts#AC-3]', async (t) => {
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  const session = store.createSession({ mode: 'chat', agentId: 'general', title: 'Exposure' });
  const host = {
    store, emitTrace() {}, turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  const scoped = [
    { ...message(1, 'tool', surfacePart(...render)), sessionId: session.id },
    { ...user(2, 'continue'), sessionId: session.id }
  ];
  const before = await prepareMessagesForModel(host, session, scoped);
  assert.match(lastText(before.at(-1)), /Active A2UI surfaces/);
  store.setDaemonControl(`bot.sharedExposure:${session.id}`, {
    revoked: [{ fromSeq: 1, toSeq: 1, startedAt: new Date(0).toISOString(), endedAt: new Date(1).toISOString() }]
  });
  const after = await prepareMessagesForModel(host, store.getSession(session.id), scoped);
  assert.equal(lastText(after.at(-1)), 'continue');
});

test('unknown or evicted surface fails closed once session has A2UI history and oversize action keeps clean stored dataModel [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const meta = applyA2uiEnvelopesToSessionMetadata({}, render);
  assert.throws(
    () => validateAndBoundA2uiAction({
      session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: meta },
      messages: [],
      body: { surfaceId: 'unknown-or-evicted', name: 'sales.save' }
    }),
    A2uiActionValidationError
  );

  const huge = 'x'.repeat(6_000);
  const { payload, nextMetadata } = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: meta },
    messages: [],
    body: { surfaceId, name: 'sales.save', formState: { fields: { owner: huge, keep: 'intact', tooHuge: 'y'.repeat(20_000) } } }
  });
  assert.equal(payload.truncated, true);
  assert.equal(nextMetadata.a2uiSurfaces[surfaceId].dataModel.fields.keep, 'intact');
  assert.equal(nextMetadata.a2uiSurfaces[surfaceId].dataModel.fields.owner, huge);
  assert.equal(nextMetadata.a2uiSurfaces[surfaceId].dataModel.fields.tooHuge, undefined);
  assert.equal(payload.formState.fields.owner, huge);
  assert.equal(payload.formState.fields.keep, 'intact');

  const evictedMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    ...Array.from({ length: 25 }, (_, i) => [
      create(`s${i}`),
      { version: 'v0.9', updateComponents: { surfaceId: `s${i}`, components: [button] } }
    ]).flat()
  ]);
  assert.throws(
    () => validateAndBoundA2uiAction({
      session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: evictedMeta },
      messages: [],
      body: { surfaceId: 's0', name: 'sales.save' }
    }),
    A2uiActionValidationError
  );

  // Late in-flight draft PUT for pre-action dataRevision=1 cannot overwrite post-action submitted value (dataRevision=2)
  const lateDraftMeta = recordSessionA2uiDraft(nextMetadata, {
    surfaceId,
    dataRevision: 1,
    dataModel: { fields: { owner: 'stale-in-flight-draft' } }
  });
  assert.equal(lateDraftMeta.a2uiDrafts?.[surfaceId], undefined);
  assert.equal(active(lateDraftMeta).dataModel.fields.owner, huge);

  // Server canonical row 0 exceeding 16KB does not prevent action edits or snapshot projection on row 1 (even with sendDataModel=true or missing baseBytes)
  const bigRowMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(),
    components(button),
    data({ rows: [{ bio: 'x'.repeat(17_000) }, { status: 'old' }] })
  ]);
  delete bigRowMeta.a2uiSurfaces[surfaceId].baseBytes;
  const rowEdit = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: bigRowMeta },
    messages: [],
    body: {
      surfaceId,
      name: 'sales.save',
      formState: { rows: [{}, { status: 'approved' }] },
      dataModel: { rows: [{ bio: 'x'.repeat(17_000) }, { status: 'approved' }] }
    }
  });
  assert.equal(rowEdit.nextMetadata.a2uiSurfaces[surfaceId].dataModel.rows[0].bio.length, 17_000);
  assert.equal(rowEdit.nextMetadata.a2uiSurfaces[surfaceId].dataModel.rows[1].status, 'approved');
  assert.equal(rowEdit.payload.dataModel.rows[1].status, 'approved');
  const projectedRows = projectA2uiMessagesForModel({ metadata: rowEdit.nextMetadata }, [user(1, 'check rows')]);
  assert.match(lastText(projectedRows[0]), /"status":"approved"/);

  // 16,359-byte + 1,000-byte siblings in row 1 (even if both edited!) do not starve row 2 status=approved, nor do 1,500 trailing zeros
  const twoFieldRowMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(),
    components(button),
    data({ rows: [{ a: 'a'.repeat(16_359), b: 'b'.repeat(1_000) }, { status: 'old' }, ...Array(1_500).fill(0)] })
  ]);
  const twoFieldEdit = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: twoFieldRowMeta },
    messages: [],
    body: {
      surfaceId,
      name: 'sales.save',
      dataModel: { rows: [{ a: 'c'.repeat(16_359), b: 'd'.repeat(1_000) }, { status: 'approved' }, ...Array(1_500).fill(0)] }
    }
  });
  assert.equal(twoFieldEdit.nextMetadata.a2uiSurfaces[surfaceId].dataModel.rows[1].status, 'approved');
  assert.equal(twoFieldEdit.payload.dataModel.rows[1].status, 'approved');
  const twoFieldProj = projectA2uiMessagesForModel({ metadata: twoFieldEdit.nextMetadata }, [user(1, 'check')]);
  assert.match(lastText(twoFieldProj[0]), /"status":"approved"/);

  // Editing 1 cell in row 100 of a 2D matrix with keep markers preserves unchanged earlier rows and sibling cells
  const baseMatrix = Array.from({ length: 100 }, (_, r) => [
    `row-${r}-col-0-unchanged-long-cell`,
    `row-${r}-col-1-unchanged-long-cell`
  ]);
  const matMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(),
    components(button),
    data({ matrix: baseMatrix })
  ]);
  const matrixFormPatch = {
    matrix: baseMatrix.map((_, r) => (r === 99 ? [{ $a2uiKeep: 1 }, 'EDITED-R99-C1'] : { $a2uiKeep: 1 }))
  };
  const matRes = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: matMeta },
    messages: [],
    body: { surfaceId, name: 'sales.save', formState: matrixFormPatch }
  });
  const savedMatrix = matRes.nextMetadata.a2uiSurfaces[surfaceId].dataModel.matrix;
  assert.equal(savedMatrix.length, 100);
  assert.deepEqual(savedMatrix[0], ['row-0-col-0-unchanged-long-cell', 'row-0-col-1-unchanged-long-cell']);
  assert.deepEqual(savedMatrix[99], ['row-99-col-0-unchanged-long-cell', 'EDITED-R99-C1']);

  // Pre-creation revision-1 speculative draft is cleared when the surface is first created
  const preCreatedDraft = recordSessionA2uiDraft({}, {
    surfaceId: 'fresh-surf',
    dataRevision: 1,
    dataModel: { fields: { owner: 'speculative-before-create' } }
  });
  const afterFirstCreate = applyA2uiEnvelopesToSessionMetadata(preCreatedDraft, [
    create('fresh-surf'),
    { version: 'v0.9', updateDataModel: { surfaceId: 'fresh-surf', value: { fields: { owner: 'authoritative-rev1' } } } }
  ]);
  assert.equal(afterFirstCreate.a2uiDrafts?.['fresh-surf'], undefined);
  assert.equal(
    foldSessionA2uiSurfaces({ id: 's', metadata: afterFirstCreate }, []).get('fresh-surf').dataModel.fields.owner,
    'authoritative-rev1'
  );
});

test('first snapshot replay orders tool-pruned replacements by source sequence in SQLite [AC:a2ui-drafts-snapshots-charts#AC-2]', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { SqliteStateStore } = await import('../dist/storage.js');
  const { prepareMessagesForModel } = await import('../dist/turn/prepare-view.js');
  const dir = mkdtempSync(join(tmpdir(), 'a2ui-prune-order-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  try {
    const session = store.createSession({ title: 'prune-order', mode: 'chat', agentId: 'general' });
    store.appendMessage(session.id, 'user', [{ type: 'text', text: 'render dashboard' }]);
    const first = store.appendMessage(session.id, 'tool', [
      { type: 'tool_result', toolCallId: 'c1', name: 'a2ui_render', content: 'ok', ok: true },
      {
        type: 'surface_update',
        surfaceId,
        messages: [create(), components(button), data({ status: 'old' })]
      }
    ]);
    const second = store.appendMessage(session.id, 'tool', [
      { type: 'tool_result', toolCallId: 'c2', name: 'a2ui_render', content: 'ok', ok: true },
      {
        type: 'surface_update',
        surfaceId,
        messages: [data({ status: 'new' })]
      }
    ]);
    // Prune original render AFTER newer update before any snapshot cursor has been recorded
    store.sessions.appendReplacement(session.id, {
      startSeq: first.seq,
      endSeq: first.seq,
      role: first.role,
      parts: first.parts
    });
    store.appendMessage(session.id, 'user', [{ type: 'text', text: 'what is the current status?' }]);
    const beforeStored = JSON.stringify(store.listMessages(session.id));
    const host = {
      store,
      emitTrace: () => {},
      turnShapeBySession: new Map(),
      promptBuilder: { lastCognitivePhaseBySession: new Map() }
    };
    const folded = store.foldMessages(session.id);
    const prepared = await prepareMessagesForModel(host, store.getSession(session.id), folded);
    const updatedSession = store.getSession(session.id);
    assert.equal(updatedSession.metadata.a2uiSurfaces[surfaceId].dataModel.status, 'new');
    assert.equal(updatedSession.metadata.a2uiSurfaceCursor.seq, second.seq);
    assert.match(lastText(prepared.at(-1)), /"status":"new"/);
    assert.doesNotMatch(lastText(prepared.at(-1)), /"status":"old"/);
    assert.equal(JSON.stringify(store.listMessages(session.id)), beforeStored);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('24 active surfaces under 4800-char snapshot budget never project empty shells and keep unprojected render calls intact [AC:a2ui-drafts-snapshots-charts#AC-3]', () => {
  const count = 24;
  const envelopes = [];
  const history = [];
  const createCallIdx = new Map();
  let seq = 1;
  let incCallIndex = -1;
  const sid0 = 'card-dashboard-surface-00';
  for (let i = 0; i < count; i += 1) {
    const sid = `card-dashboard-surface-${String(i).padStart(2, '0')}`;
    const envList = [
      create(sid, true),
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: sid,
          components: [
            { id: 'root', component: 'Column', children: ['hdr', 'tbl', 'btn'] },
            { id: 'hdr', component: 'Text', text: `Metric Card ${i}` },
            { id: 'tbl', component: 'Table', columns: ['region', 'revenue', 'status'] },
            button
          ]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: sid,
          value: {
            region: `APAC-${i}`,
            revenue: 10000 + i * 250,
            notes: `Quarterly performance summary for surface ${i} with active details and regional KPI breakdown metrics across channels`
          }
        }
      }
    ];
    envelopes.push(...envList);
    createCallIdx.set(sid, history.length);
    history.push(
      {
        id: `a-${i}`,
        sessionId: 's',
        seq: seq++,
        role: 'assistant',
        parts: [{ type: 'tool_call', toolCallId: `tc-${i}`, name: 'a2ui_render', input: { surfaceId: sid, catalogId, messages: envList } }],
        createdAt: ''
      },
      {
        id: `t-${i}`,
        sessionId: 's',
        seq: seq++,
        role: 'tool',
        parts: [{ type: 'tool_result', toolCallId: `tc-${i}`, name: 'a2ui_render', content: 'ok', ok: true }],
        createdAt: ''
      }
    );
    if (i === 0) {
      // Incremental /region update on card-00 before newer cards push card-00 out of the 4800-char snapshot
      const regionPatch = [{ version: 'v0.9', updateDataModel: { surfaceId: sid0, path: '/region', value: 'EMEA-UPDATED' } }];
      envelopes.push(...regionPatch);
      incCallIndex = history.length;
      history.push(
        {
          id: 'a-0-inc',
          sessionId: 's',
          seq: seq++,
          role: 'assistant',
          parts: [{ type: 'tool_call', toolCallId: 'tc-0-inc', name: 'a2ui_render', input: { surfaceId: sid0, catalogId, messages: regionPatch } }],
          createdAt: ''
        },
        {
          id: 't-0-inc',
          sessionId: 's',
          seq: seq++,
          role: 'tool',
          parts: [{ type: 'tool_result', toolCallId: 'tc-0-inc', name: 'a2ui_render', content: 'ok', ok: true }],
          createdAt: ''
        }
      );
    }
  }
  history.push(user(seq++, 'summarize all 24 active surfaces'));
  const meta24 = applyA2uiEnvelopesToSessionMetadata({}, envelopes);
  const projected = projectA2uiMessagesForModel({ id: 's', metadata: meta24 }, history);
  const finalUserText = lastText(projected.at(-1));
  const snapshotIdx = finalUserText.indexOf('[Active A2UI surfaces]');
  assert.ok(snapshotIdx >= 0);
  const snapshotBlock = finalUserText.slice(snapshotIdx);
  assert.ok(snapshotBlock.length <= 4800, `snapshot length ${snapshotBlock.length} > 4800`);

  const projectedIds = new Set();
  for (const line of snapshotBlock.split('\n').slice(1)) {
    if (line === '…' || !line.startsWith('- surfaceId=')) continue;
    assert.equal(line.includes('components=[]'), false, `empty components projected: ${line}`);
    assert.equal(line.includes('dataModel={}'), false, `empty dataModel projected: ${line}`);
    const match = /surfaceId="([^"]+)"/.exec(line);
    assert.ok(match);
    projectedIds.add(match[1]);
  }
  assert.ok(projectedIds.size >= 8, `expected multiple cards projected, got ${projectedIds.size}`);
  assert.equal(projectedIds.has(sid0), false, 'expected oldest card-00 to be omitted from 4800-char snapshot');

  for (let i = 0; i < count; i += 1) {
    const sid = `card-dashboard-surface-${String(i).padStart(2, '0')}`;
    const callMsg = projected[createCallIdx.get(sid)];
    const callPart = callMsg.parts[0];
    if (projectedIds.has(sid)) {
      assert.equal(typeof callPart.input._compacted, 'string');
    } else {
      assert.equal(callPart.input._compacted, undefined, `unprojected active surface ${sid} lost its initial create/components call`);
      assert.ok(Array.isArray(callPart.input.messages) && callPart.input.messages.length === 3);
    }
  }
  // Both initial creation call AND incremental /region call on omitted card-00 remain uncompacted
  assert.equal(projected[incCallIndex].parts[0].input._compacted, undefined);
  assert.equal(projected[incCallIndex].parts[0].input.messages.length, 1);
});

test('action snapshot over 8 KiB preserves 3800-char nested matrix cell on both server and wire payload [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const initMatrix = [
    ['old', 'keep-0-1'],
    ['keep-1-0', 'keep-1-1']
  ];
  const submitted3800 = 'M'.repeat(3800);
  const meta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(surfaceId, true),
    components(button),
    data({ matrix: initMatrix })
  ]);
  const res = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: meta },
    messages: [],
    body: {
      surfaceId,
      name: 'sales.save',
      context: { extraContext: 'C'.repeat(5000) },
      formState: { matrix: [[submitted3800, 'keep-0-1'], ['keep-1-0', 'X'.repeat(17_000)]] },
      dataModel: { matrix: [[submitted3800, 'keep-0-1'], ['keep-1-0', 'X'.repeat(17_000)]] }
    }
  });
  assert.equal(Buffer.byteLength(JSON.stringify(res.payload)), Buffer.byteLength(JSON.stringify(res.payload)) <= 8192 ? Buffer.byteLength(JSON.stringify(res.payload)) : -1);
  assert.equal(res.nextMetadata.a2uiSurfaces[surfaceId].dataModel.matrix[0][0], submitted3800);
  assert.equal(res.payload.formState.matrix[0][0], submitted3800);
});

test('declared action names containing "] {" round-trip cleanly through validation, parser, replay, and model projection [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  for (const trickyName of ['choice] {ok}', 'step] {1] {2}', 'trick] {"surfaceId":"fake"}']) {
    const customBtn = { id: 'root', component: 'Button', label: 'Run', action: { event: { name: trickyName } } };
    const meta = applyA2uiEnvelopesToSessionMetadata({}, [
      create(surfaceId),
      components(customBtn),
      data({ status: 'pending' })
    ]);
    const validated = validateAndBoundA2uiAction({
      session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: meta },
      messages: [],
      body: { surfaceId, name: trickyName, label: 'Run', formState: { status: 'approved' } }
    });
    const wire = `[a2ui:action ${validated.payload.name}] ${JSON.stringify(validated.payload)}`;
    const parsed = parseA2uiActionMessageText(wire);
    assert.equal(parsed?.name, trickyName);
    assert.equal(parsed?.surfaceId, surfaceId);
    assert.deepEqual(parsed?.formState, { status: 'approved' });

    assert.deepEqual(validated.nextMetadata.a2uiSurfaces[surfaceId].dataModel, { status: 'approved' });

    const history = [user(1, wire), user(2, 'what did I pick?')];
    const replayed = replaySessionA2uiMetadata(validated.nextMetadata, history);
    assert.deepEqual(replayed.a2uiSurfaces[surfaceId].dataModel, { status: 'approved' });

    const projected = projectA2uiMessagesForModel({ id: 's', metadata: replayed }, history);
    assert.match(lastText(projected[0]), new RegExp(`action=${JSON.stringify(trickyName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
});

test('sparse $a2uiArray expansion bombs are rejected while existing 1500-item sparse diffs succeed [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const smallMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(surfaceId, true),
    components(button),
    data({ items: ['a', 'b'] })
  ]);
  assert.throws(
    () =>
      recordSessionA2uiDraft(smallMeta, {
        surfaceId,
        dataRevision: 1,
        dataModel: { items: { $a2uiArray: { length: 100_000_000, '0': 'x' } } }
      }),
    A2uiActionValidationError
  );
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: smallMeta },
        messages: [],
        body: {
          surfaceId,
          name: 'sales.save',
          formState: { items: { $a2uiArray: { length: 100_000_000, '0': 'x' } } }
        }
      }),
    A2uiActionValidationError
  );

  // Oversize raw dense array on empty base truncates without inflating trailing phantom nulls
  const denseTruncated = validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: smallMeta },
    messages: [],
    body: {
      surfaceId,
      name: 'sales.save',
      formState: { items: Array.from({ length: 5000 }, (_, idx) => `item-${idx}`) }
    }
  });
  assert.equal(denseTruncated.payload.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(denseTruncated.payload)) <= 8192);
  const storedItems = denseTruncated.nextMetadata.a2uiSurfaces[surfaceId].dataModel.items;
  assert.ok(Array.isArray(storedItems));
  assert.ok(Buffer.byteLength(JSON.stringify(storedItems)) <= 8192);
  assert.equal(storedItems.includes(null), false);
});

test('inline literal Table rows and ChartCard data survive render-call compaction in [Active A2UI surfaces] [AC:a2ui-drafts-snapshots-charts#AC-3]', () => {
  const inlineEnvelopes = [
    create('inline-dash'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'inline-dash',
        components: [
          { id: 'root', component: 'Column', children: ['tbl', 'chart'] },
          {
            id: 'tbl',
            component: 'Table',
            title: 'Top Reps',
            columns: [{ key: 'name', label: 'Name' }, { key: 'sales', label: 'Sales' }],
            rows: [{ name: 'Ada', sales: 47 }],
            rowAction: 'rep.open'
          },
          {
            id: 'chart',
            component: 'ChartCard',
            kind: 'bar',
            title: 'Quarterly',
            unit: 'k',
            data: [{ label: 'Q1', value: 12 }]
          }
        ]
      }
    }
  ];
  const callPart = {
    type: 'tool_call',
    toolCallId: 'inline-c1',
    name: 'a2ui_render',
    input: { surfaceId: 'inline-dash', catalogId, messages: inlineEnvelopes }
  };
  const resultPart = { type: 'tool_result', toolCallId: 'inline-c1', name: 'a2ui_render', ok: true, content: 'ok' };
  const transcript = [
    user(1, 'Show inline report'),
    message(2, 'assistant', callPart),
    message(3, 'tool', resultPart, { type: 'surface_update', surfaceId: 'inline-dash', catalogId, messages: inlineEnvelopes }),
    user(4, 'What are Ada sales and Q1 value?')
  ];
  const projected = projectA2uiMessagesForModel({ id: sessionId, metadata: {} }, transcript);
  assert.equal(projected[1].parts[0].input._compacted, 'active state projected in [Active A2UI surfaces]');
  const snapshot = lastText(projected[3]);
  assert.match(snapshot, /Ada/);
  assert.match(snapshot, /47/);
  assert.match(snapshot, /Q1/);
  assert.match(snapshot, /12/);
});

test('root array updateDataModel preserves array container across pointer edits, actions, and snapshot projection [AC:a2ui-drafts-snapshots-charts#AC-3] [AC:a2ui-drafts-snapshots-charts#AC-4]', () => {
  const arrEnvelopes = [
    create('spark'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'spark',
        components: [
          { id: 'root', component: 'Column', children: ['chart', 'btn'] },
          { id: 'chart', component: 'ChartCard', kind: 'line', data: { path: '/' } },
          { id: 'btn', component: 'Button', text: 'Refresh', action: { event: { name: 'spark.refresh' } } }
        ]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', value: [1, 2, 3] } }
  ];
  const meta1 = applyA2uiEnvelopesToSessionMetadata({}, arrEnvelopes);
  assert.deepEqual(meta1.a2uiSurfaces.spark.dataModel, [1, 2, 3]);

  const meta2 = applyA2uiEnvelopesToSessionMetadata(meta1, [
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', path: '/1', value: 20 } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', path: '/-', value: 40 } }
  ]);
  assert.deepEqual(meta2.a2uiSurfaces.spark.dataModel, [1, 20, 3, 40]);

  const projected = projectA2uiMessagesForModel({ id: sessionId, metadata: meta2 }, [user(1, 'summarize spark')]);
  assert.match(lastText(projected[0]), /dataModel=\[1,20,3,40\]/);

  // Empty formState action keeps root array intact rather than turning it into {"0":1,...}
  const afterNoopAction = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: meta2 },
    messages: [],
    body: { surfaceId: 'spark', name: 'spark.refresh', label: 'Refresh', formState: {} }
  });
  assert.ok(Array.isArray(afterNoopAction.nextMetadata.a2uiSurfaces.spark.dataModel));
  assert.deepEqual(afterNoopAction.nextMetadata.a2uiSurfaces.spark.dataModel, [1, 20, 3, 40]);

  // Sparse array patch at root updates slot 0 cleanly
  const draftedMeta = recordSessionA2uiDraft(afterNoopAction.nextMetadata, {
    surfaceId: 'spark',
    dataRevision: afterNoopAction.nextMetadata.a2uiSurfaces.spark.dataRevision,
    dataModel: { $a2uiArray: { length: 4, '0': 99 } }
  });
  assert.deepEqual(foldSessionA2uiSurfaces({ id: sessionId, metadata: draftedMeta }, []).get('spark').dataModel, [
    99, 20, 3, 40
  ]);
});

test('30-point literal chart, column label/align, and pre-first-projection compaction preserve full active surface state [AC:a2ui-drafts-snapshots-charts#AC-3]', async (t) => {
  const pts30 = Array.from({ length: 30 }, (_, idx) => ({ label: `D${idx + 1}`, value: (idx + 1) * 10 }));
  const richEnvelopes = [
    create('rich-inline'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'rich-inline',
        components: [
          { id: 'root', component: 'Column', children: ['tbl', 'chart'] },
          {
            id: 'tbl',
            component: 'Table',
            columns: [{ key: 'sales', label: 'Quarterly Sales', align: 'right' }],
            rows: [{ sales: 990 }]
          },
          {
            id: 'chart',
            component: 'ChartCard',
            kind: 'line',
            data: pts30
          }
        ]
      }
    }
  ];
  const richTranscript = [
    user(1, 'render 30 points'),
    message(2, 'assistant', {
      type: 'tool_call',
      toolCallId: 'c-30',
      name: 'a2ui_render',
      input: { surfaceId: 'rich-inline', catalogId, messages: richEnvelopes }
    }),
    message(
      3,
      'tool',
      { type: 'tool_result', toolCallId: 'c-30', name: 'a2ui_render', ok: true, content: 'ok' },
      { type: 'surface_update', surfaceId: 'rich-inline', catalogId, messages: richEnvelopes }
    ),
    user(4, 'what is D30 and column alignment?')
  ];
  const richProjected = projectA2uiMessagesForModel({ id: sessionId, metadata: {} }, richTranscript);
  const richSnap = lastText(richProjected[3]);
  assert.match(richSnap, /D30/);
  assert.match(richSnap, /300/);
  assert.match(richSnap, /Quarterly Sales/);
  assert.match(richSnap, /right/);

  // Session compacted in SQLite BEFORE prepareMessagesForModel ever ran still recovers and projects the open card
  const store = new SqliteStateStore(':memory:');
  t.after(() => store.db.close());
  const session = store.createSession({ mode: 'chat', agentId: 'general', title: 'Compacted Before First Projection' });
  const m1 = store.appendMessage(session.id, 'user', [{ type: 'text', text: 'open sales card' }]);
  store.appendMessage(session.id, 'assistant', [{
    type: 'tool_call',
    toolCallId: 'pre-compact-c1',
    name: 'a2ui_render',
    input: { surfaceId, catalogId, messages: render }
  }]);
  const m3 = store.appendMessage(session.id, 'tool', [
    { type: 'tool_result', toolCallId: 'pre-compact-c1', name: 'a2ui_render', ok: true, content: 'ok' },
    surfacePart(...render)
  ]);
  // Compact 1..3 into a text-only compact-summary BEFORE any prepareMessagesForModel call
  store.appendReplacement(session.id, {
    startSeq: m1.seq,
    endSeq: m3.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: 'Compacted earlier conversation' }],
    key: 'compact-summary'
  });
  store.appendMessage(session.id, 'user', [{ type: 'text', text: 'What is in the open sales card?' }]);
  const host = {
    store,
    emitTrace() {},
    turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  const view = await prepareMessagesForModel(host, store.getSession(session.id), store.foldMessages(session.id));
  const persisted = store.getSession(session.id);
  assert.ok(persisted.metadata?.a2uiSurfaces?.[surfaceId]);
  assert.equal(persisted.metadata.a2uiSurfaceCursor.seq, m3.seq);
  assert.match(lastText(view.at(-1)), /\[Active A2UI surfaces\]/);
  assert.match(lastText(view.at(-1)), /"sales":50/);
});

test('WAL recovery across hide+replace tool-pruning before compaction, stale sendDataModel protection, and 7KB+1.5KB action budgeting [AC:a2ui-drafts-snapshots-charts#AC-1] [AC:a2ui-drafts-snapshots-charts#AC-2] [AC:a2ui-drafts-snapshots-charts#AC-3]', async (t) => {
  // 1. Open card re-seated via hideRange + appendReplacement before compaction still recovers
  const storeOpen = new SqliteStateStore(':memory:');
  t.after(() => storeOpen.db.close());
  const sOpen = storeOpen.createSession({ mode: 'chat', agentId: 'general', title: 'Pruned Then Compacted Open' });
  const o1 = storeOpen.appendMessage(sOpen.id, 'user', [{ type: 'text', text: 'run big tool and open card' }]);
  storeOpen.appendMessage(sOpen.id, 'assistant', [
    { type: 'tool_call', toolCallId: 'big-1', name: 'bash', input: { cmd: 'ls' } },
    { type: 'tool_call', toolCallId: 'ui-1', name: 'a2ui_render', input: { surfaceId, catalogId, messages: render } }
  ]);
  const oBig = storeOpen.appendMessage(sOpen.id, 'tool', [
    { type: 'tool_result', toolCallId: 'big-1', name: 'bash', ok: true, content: 'X'.repeat(5000) }
  ]);
  const oCard = storeOpen.appendMessage(sOpen.id, 'tool', [
    { type: 'tool_result', toolCallId: 'ui-1', name: 'a2ui_render', ok: true, content: 'ok' },
    surfacePart(...render)
  ]);
  // Simulate pruneToolMessagePreservingOrder: replace big tool, hide+replace suffix oCard, then compact all
  storeOpen.appendReplacement(sOpen.id, {
    startSeq: oBig.seq,
    endSeq: oBig.seq,
    role: 'tool',
    parts: [{ type: 'tool_result', toolCallId: 'big-1', name: 'bash', ok: true, content: '[pruned]' }]
  });
  storeOpen.hideRange(sOpen.id, oCard.seq, oCard.seq);
  const oReseated = storeOpen.appendReplacement(sOpen.id, {
    startSeq: oCard.seq,
    endSeq: oCard.seq,
    role: oCard.role,
    parts: oCard.parts
  });
  storeOpen.appendReplacement(sOpen.id, {
    startSeq: o1.seq,
    endSeq: oReseated.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: 'Summary of pruned wave' }],
    key: 'compact-summary'
  });
  storeOpen.appendMessage(sOpen.id, 'user', [{ type: 'text', text: 'check open card' }]);
  const hostOpen = {
    store: storeOpen,
    emitTrace() {},
    turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  const viewOpen = await prepareMessagesForModel(hostOpen, storeOpen.getSession(sOpen.id), storeOpen.foldMessages(sOpen.id));
  assert.match(lastText(viewOpen.at(-1)), /\[Active A2UI surfaces\]/);
  assert.match(lastText(viewOpen.at(-1)), /"sales":50/);

  // 2. Same sequence PLUS a2ui_delete_surface re-seated via hide+replace before compaction leaves card CLOSED and rejects actions
  const storeDel = new SqliteStateStore(':memory:');
  t.after(() => storeDel.db.close());
  const sDel = storeDel.createSession({ mode: 'chat', agentId: 'general', title: 'Pruned Delete Then Compacted' });
  const d1 = storeDel.appendMessage(sDel.id, 'user', [{ type: 'text', text: 'open then close' }]);
  storeDel.appendMessage(sDel.id, 'assistant', [
    { type: 'tool_call', toolCallId: 'ui-open', name: 'a2ui_render', input: { surfaceId, catalogId, messages: render } },
    { type: 'tool_call', toolCallId: 'ui-del', name: 'a2ui_delete_surface', input: { surfaceId } }
  ]);
  const dOpen = storeDel.appendMessage(sDel.id, 'tool', [
    { type: 'tool_result', toolCallId: 'ui-open', name: 'a2ui_render', ok: true, content: 'ok' },
    surfacePart(...render)
  ]);
  const dClose = storeDel.appendMessage(sDel.id, 'tool', [
    { type: 'tool_result', toolCallId: 'ui-del', name: 'a2ui_delete_surface', ok: true, content: 'closed' },
    surfacePart(dismiss)
  ]);
  storeDel.hideRange(sDel.id, dClose.seq, dClose.seq);
  const dCloseReseated = storeDel.appendReplacement(sDel.id, {
    startSeq: dClose.seq,
    endSeq: dClose.seq,
    role: dClose.role,
    parts: dClose.parts
  });
  storeDel.appendReplacement(sDel.id, {
    startSeq: d1.seq,
    endSeq: dCloseReseated.seq,
    role: 'assistant',
    parts: [{ type: 'text', text: 'Compacted after close' }],
    key: 'compact-summary'
  });
  storeDel.appendMessage(sDel.id, 'user', [{ type: 'text', text: 'is sales still open?' }]);
  const hostDel = {
    store: storeDel,
    emitTrace() {},
    turnShapeBySession: new Map(),
    promptBuilder: { lastCognitivePhaseBySession: new Map() }
  };
  const viewDel = await prepareMessagesForModel(hostDel, storeDel.getSession(sDel.id), storeDel.foldMessages(sDel.id));
  assert.doesNotMatch(lastText(viewDel.at(-1)), /\[Active A2UI surfaces\]/);
  assert.throws(
    () => action(storeDel.getSession(sDel.id).metadata, { name: 'sales.save' }),
    A2uiActionValidationError
  );
  assert.ok(dOpen.seq < dClose.seq);

  // 3. Stale unchanged sendDataModel click (baseDataRevision: 1 < stored.dataRevision: 2) never overwrites newer canonical status
  let canonicalMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create(surfaceId),
    components(button),
    data({ status: 'ready', note: 'initial' })
  ]);
  canonicalMeta = applyA2uiEnvelopesToSessionMetadata(canonicalMeta, [
    data('approved', '/status')
  ]);
  assert.equal(canonicalMeta.a2uiSurfaces[surfaceId].dataRevision, 2);
  const staleUnchangedClick = action(canonicalMeta, {
    name: 'sales.save',
    baseDataRevision: 1,
    context: {},
    dataModel: { status: 'ready', note: 'initial' }
  });
  assert.equal(staleUnchangedClick.nextMetadata.a2uiSurfaces[surfaceId].dataModel.status, 'approved');
  assert.equal(staleUnchangedClick.payload.dataModel.status, 'approved');

  const stalePartialEditClick = action(canonicalMeta, {
    name: 'sales.save',
    baseDataRevision: 1,
    context: {},
    formState: { note: 'user-edited' },
    dataModel: { status: 'ready', note: 'user-edited' }
  });
  assert.deepEqual(stalePartialEditClick.nextMetadata.a2uiSurfaces[surfaceId].dataModel, {
    status: 'approved',
    note: 'user-edited'
  });
  assert.deepEqual(stalePartialEditClick.payload.dataModel, {
    status: 'approved',
    note: 'user-edited'
  });

  // 4. 7,015-byte unchanged dataModel + 1,512-byte context (> 8,192 combined) never erases payload.dataModel to {}
  const model7k = {};
  for (let i = 0; i < 35; i += 1) {
    model7k[`k${String(i).padStart(2, '0')}`] = 'v'.repeat(192);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(model7k)) >= 7000 && Buffer.byteLength(JSON.stringify(model7k)) <= 7200);
  const meta7k = applyA2uiEnvelopesToSessionMetadata({}, [
    create(surfaceId),
    components(button),
    data(model7k)
  ]);
  const ctx1500 = { detail: 'c'.repeat(1495) };
  assert.ok(Buffer.byteLength(JSON.stringify(ctx1500)) >= 1505);
  const budgeted = action(meta7k, {
    name: 'sales.save',
    baseDataRevision: 1,
    context: ctx1500,
    dataModel: model7k
  });
  assert.equal(budgeted.payload.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted.payload)) <= MAX_A2UI_SNAPSHOT_BYTES);
  assert.equal(budgeted.payload.context.detail.length, 1495);
  assert.ok(Object.keys(budgeted.payload.dataModel).length >= 25, 'unchanged 7KB dataModel must not be erased to {}');
  assert.deepEqual(budgeted.nextMetadata.a2uiSurfaces[surfaceId].dataModel, model7k);

  // 5. Stale array edit (slot 0 -> 9 at baseDataRevision=1) preserves untouched server slot 1 (20) AND server-appended slot 3 (40)
  const rootArrRev2 = applyA2uiEnvelopesToSessionMetadata(
    applyA2uiEnvelopesToSessionMetadata({}, [
      create('arr-stale'),
      { version: 'v0.9', updateComponents: { surfaceId: 'arr-stale', components: [button] } },
      { version: 'v0.9', updateDataModel: { surfaceId: 'arr-stale', value: [1, 2, 3] } }
    ]),
    [
      { version: 'v0.9', updateDataModel: { surfaceId: 'arr-stale', path: '/1', value: 20 } },
      { version: 'v0.9', updateDataModel: { surfaceId: 'arr-stale', path: '/-', value: 40 } }
    ]
  );
  const staleRootArrEdit = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: rootArrRev2 },
    messages: [],
    body: {
      surfaceId: 'arr-stale',
      name: 'sales.save',
      baseDataRevision: 1,
      formState: { $a2uiArray: { length: 3, '0': 9 } },
      dataModel: { $a2uiArray: { length: 3, '0': 9, '1': 2, '2': 3 } }
    }
  });
  assert.deepEqual(staleRootArrEdit.nextMetadata.a2uiSurfaces['arr-stale'].dataModel, [9, 20, 3, 40]);

  // 6. Path-bound Table rowAction ({ name: { path: '/actionName' } }) is accepted by Core action declaration check
  const boundActionMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('bound-tbl'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'bound-tbl',
        components: [{ id: 'root', component: 'Table', rowAction: { name: { path: '/actionName' } } }]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'bound-tbl', value: { actionName: 'row.open' } } }
  ]);
  const acceptedBoundRow = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: boundActionMeta },
    messages: [],
    body: { surfaceId: 'bound-tbl', name: 'row.open', context: { rowIndex: 0 } }
  });
  assert.equal(acceptedBoundRow.payload.name, 'row.open');
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: boundActionMeta },
        messages: [],
        body: { surfaceId: 'bound-tbl', name: 'undeclared.open', context: { rowIndex: 0 } }
      }),
    A2uiActionValidationError
  );

  // 7. Table rendered inside a List template (children: { path: '/groups', componentId: 'grpTbl' }) with relative rowAction ({ name: { path: 'actionName' } }) is accepted by Core
  const templateMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('tpl-list'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'tpl-list',
        components: [
          { id: 'root', component: 'List', children: { path: '/groups', componentId: 'grpTbl' } },
          { id: 'grpTbl', component: 'Table', rowAction: { name: { path: 'actionName' } } }
        ]
      }
    },
    {
      version: 'v0.9',
      updateDataModel: {
        surfaceId: 'tpl-list',
        value: { groups: [{ actionName: 'row.open', rows: [{ a: 1 }] }, { actionName: 'row.inspect', rows: [] }] }
      }
    }
  ]);
  const acceptedTpl0 = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: templateMeta },
    messages: [],
    body: { surfaceId: 'tpl-list', name: 'row.open', context: { rowIndex: 0 } }
  });
  assert.equal(acceptedTpl0.payload.name, 'row.open');
  const acceptedTpl1 = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: templateMeta },
    messages: [],
    body: { surfaceId: 'tpl-list', name: 'row.inspect', context: { rowIndex: 0 } }
  });
  assert.equal(acceptedTpl1.payload.name, 'row.inspect');
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: templateMeta },
        messages: [],
        body: { surfaceId: 'tpl-list', name: 'row.forbidden', context: { rowIndex: 0 } }
      }),
    A2uiActionValidationError
  );

  // 8. List template beyond 256 instances (instance 257 at index 256) and RFC 6901 escaped List path (/report~1groups) are accepted by Core
  const manyGroups = Array.from({ length: 260 }, (_, idx) => ({
    actionName: idx === 256 ? 'row.instance257' : 'row.common',
    rows: [{ a: idx }]
  }));
  const largeAndEscapedMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('tpl-257'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'tpl-257',
        components: [
          { id: 'root', component: 'List', children: { path: '/report~1groups', componentId: 'grpRow' } },
          { id: 'grpRow', component: 'Column', children: ['grpTbl', 'grpBtn'] },
          { id: 'grpTbl', component: 'Table', rowAction: { name: { path: 'actionName' } } },
          { id: 'grpBtn', component: 'Button', action: { event: { name: { path: 'btnAction' } } } }
        ]
      }
    },
    {
      version: 'v0.9',
      updateDataModel: {
        surfaceId: 'tpl-257',
        value: { actionName: 'root.unrendered', btnAction: 'root.btnUnrendered', 'report/groups': manyGroups }
      }
    }
  ]);
  const accepted257 = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: largeAndEscapedMeta },
    messages: [],
    body: { surfaceId: 'tpl-257', name: 'row.instance257', context: { rowIndex: 0 } }
  });
  assert.equal(accepted257.payload.name, 'row.instance257');
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: largeAndEscapedMeta },
        messages: [],
        body: { surfaceId: 'tpl-257', name: 'root.unrendered', context: { rowIndex: 0 } }
      }),
    A2uiActionValidationError
  );
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: largeAndEscapedMeta },
        messages: [],
        body: { surfaceId: 'tpl-257', name: 'root.btnUnrendered', context: {} }
      }),
    A2uiActionValidationError
  );

  // 9. Dynamic { call: 'concat', ... } in Table rowAction and Button action is accepted by Core action declaration check
  const callActionMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('tpl-call'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'tpl-call',
        components: [
          { id: 'root', component: 'Table', rowAction: { name: { call: 'concat', args: { values: ['row.', { path: '/verb' }] } } } }
        ]
      }
    },
    {
      version: 'v0.9',
      updateDataModel: { surfaceId: 'tpl-call', value: { verb: 'open' } }
    }
  ]);
  const acceptedCallAct = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: callActionMeta },
    messages: [],
    body: { surfaceId: 'tpl-call', name: 'row.open', context: { rowIndex: 0 } }
  });
  assert.equal(acceptedCallAct.payload.name, 'row.open');

  // 10. Immediate click after editing a field driving a Dynamic action name (before debounced draft PUT) is accepted via formState, and formatDate uses deterministic UTC ISO-8601
  const immediateEditAct = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: callActionMeta },
    messages: [],
    body: {
      surfaceId: 'tpl-call',
      name: 'row.special',
      baseDataRevision: 1,
      formState: { verb: 'special' },
      context: { rowIndex: 0 }
    }
  });
  assert.equal(immediateEditAct.payload.name, 'row.special');
  assert.equal(immediateEditAct.nextMetadata.a2uiSurfaces['tpl-call'].dataModel.verb, 'special');

  const dateActMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('tpl-date'),
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'tpl-date',
        components: [
          {
            id: 'root',
            component: 'Button',
            action: {
              event: {
                name: { call: 'concat', args: { values: ['at.', { call: 'formatDate', args: { value: { path: '/ts' } } }] } }
              }
            }
          }
        ]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'tpl-date', value: { ts: '2026-12-08T00:00:00' } } }
  ]);
  const acceptedDateAct = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: dateActMeta },
    messages: [],
    body: { surfaceId: 'tpl-date', name: 'at.2026-12-08T00:00:00.000Z', context: {} }
  });
  assert.equal(acceptedDateAct.payload.name, 'at.2026-12-08T00:00:00.000Z');

  // Lowercase 't' timestamp parses identically in UTC without host-TZ fallback
  const lowerTDateMeta = applyA2uiEnvelopesToSessionMetadata(dateActMeta, [
    { version: 'v0.9', updateDataModel: { surfaceId: 'tpl-date', value: { ts: '2026-12-08t00:00:00' } } }
  ]);
  const acceptedLowerTDate = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: lowerTDateMeta },
    messages: [],
    body: { surfaceId: 'tpl-date', name: 'at.2026-12-08T00:00:00.000Z', context: {} }
  });
  assert.equal(acceptedLowerTDate.payload.name, 'at.2026-12-08T00:00:00.000Z');

  // Reverting a saved server draft field ('compact' -> original 'open') and immediately clicking (omitted empty formState diff) succeeds
  const withCompactDraft = recordSessionA2uiDraft(callActionMeta, {
    surfaceId: 'tpl-call',
    dataRevision: 1,
    dataModel: { verb: 'compact' }
  });
  const revertedClick = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: withCompactDraft },
    messages: [],
    body: { surfaceId: 'tpl-call', name: 'row.open', baseDataRevision: 1, context: { rowIndex: 0 } }
  });
  assert.equal(revertedClick.payload.name, 'row.open');
  assert.equal(revertedClick.nextMetadata.a2uiDrafts?.['tpl-call'], undefined);
  assert.equal(revertedClick.nextMetadata.a2uiSurfaces['tpl-call'].dataModel.verb, 'open');

  // Truncated submission with baseDataRevision still uses authoritative postActionModel (rejects old draft action 'row.compact')
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: withCompactDraft },
        messages: [],
        body: {
          surfaceId: 'tpl-call',
          name: 'row.compact',
          baseDataRevision: 1,
          truncated: true,
          context: { rowIndex: 0 }
        }
      }),
    A2uiActionValidationError
  );

  // Impossible calendar date (2026-02-30T00:00:00Z) resolves to '' in Core formatDate rather than normalizing to 2026-03-02
  const impossibleDateMeta = applyA2uiEnvelopesToSessionMetadata(dateActMeta, [
    { version: 'v0.9', updateDataModel: { surfaceId: 'tpl-date', value: { ts: '2026-02-30T00:00:00Z' } } }
  ]);
  const acceptedInvalidDate = validateAndBoundA2uiAction({
    session: { id: sessionId, metadata: impossibleDateMeta },
    messages: [],
    body: { surfaceId: 'tpl-date', name: 'at.', context: {} }
  });
  assert.equal(acceptedInvalidDate.payload.name, 'at.');
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: impossibleDateMeta },
        messages: [],
        body: { surfaceId: 'tpl-date', name: 'at.2026-03-02T00:00:00.000Z', context: {} }
      }),
    A2uiActionValidationError
  );

  // Malformed offset separator without minutes (2026-01-01T00:00:00+12:) resolves to ''
  const malformedOffsetMeta = applyA2uiEnvelopesToSessionMetadata(dateActMeta, [
    { version: 'v0.9', updateDataModel: { surfaceId: 'tpl-date', value: { ts: '2026-01-01T00:00:00+12:' } } }
  ]);
  assert.equal(
    validateAndBoundA2uiAction({
      session: { id: sessionId, metadata: malformedOffsetMeta },
      messages: [],
      body: { surfaceId: 'tpl-date', name: 'at.', context: {} }
    }).payload.name,
    'at.'
  );

  // Action bound to an oversized (>8 KiB) dynamic field dropped by server truncation is rejected against committedModel
  const hugeVerb = 'x'.repeat(5300);
  assert.throws(
    () =>
      validateAndBoundA2uiAction({
        session: { id: sessionId, metadata: callActionMeta },
        messages: [],
        body: {
          surfaceId: 'tpl-call',
          name: `row.${hugeVerb}`,
          baseDataRevision: 1,
          formState: { verb: hugeVerb, pad: 'p'.repeat(5000) },
          context: { rowIndex: 0 }
        }
      }),
    A2uiActionValidationError
  );

  // Overlay indexed object patch, empty patch, cap-exceeding sparse key, and non-indexed object patch onto root array models
  const arrMeta = applyA2uiEnvelopesToSessionMetadata({}, [
    create('arr-overlay'),
    { version: 'v0.9', updateDataModel: { surfaceId: 'arr-overlay', value: ['a', 'b'] } }
  ]);
  const emptyOverlay = foldSessionA2uiSurfaces({
    id: sessionId,
    metadata: recordSessionA2uiDraft(arrMeta, { surfaceId: 'arr-overlay', dataRevision: 1, dataModel: {} })
  }, []).get('arr-overlay');
  assert.deepEqual(emptyOverlay.dataModel, ['a', 'b']);
  const indexedOverlay = foldSessionA2uiSurfaces({
    id: sessionId,
    metadata: recordSessionA2uiDraft(arrMeta, { surfaceId: 'arr-overlay', dataRevision: 1, dataModel: { '0': 'A', '3': 'd', '999999': 'ignored' } })
  }, []).get('arr-overlay');
  assert.deepEqual(indexedOverlay.dataModel, ['A', 'b', null, 'd']);
  const objOverlay = foldSessionA2uiSurfaces({
    id: sessionId,
    metadata: recordSessionA2uiDraft(arrMeta, { surfaceId: 'arr-overlay', dataRevision: 1, dataModel: { note: 'replaced' } })
  }, []).get('arr-overlay');
  assert.deepEqual(objOverlay.dataModel, { note: 'replaced' });
});
