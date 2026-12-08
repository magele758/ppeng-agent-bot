import assert from 'node:assert/strict';
import test from 'node:test';
import { overlayA2uiRecords, parseA2uiActionBubble, parseA2uiActionModelPatch } from './a2ui-action-display.ts';
import {
  boundClientFormState,
  clearLocalA2uiDraft,
  draftStorageKey,
  hasMatchingLocalA2uiDraft,
  readLocalA2uiDraft,
  resolveSurfaceDataModel,
  writeLocalA2uiDraft
} from '../components/a2ui/draft-storage.ts';

const msg = (name: string, payload: Record<string, unknown>) => `[a2ui:action ${name}] ${JSON.stringify({ name, ...payload })}`;

test('动作消息解析为干净展示模型，优先 formState [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const bubble = parseA2uiActionBubble(
    msg('todo.save', { surfaceId: 's1', label: '保存', context: { a: 1 }, formState: { title: '买菜', n: 2 } })
  );
  assert.equal(bubble?.name, 'todo.save');
  assert.equal(bubble?.label, '保存');
  assert.equal(bubble?.surfaceId, 's1');
  assert.deepEqual(bubble?.submittedFields, [
    { key: 'title', value: '买菜' },
    { key: 'n', value: '2' }
  ]);
  assert.equal(bubble?.truncated, false);
});

test('无 formState 时回退 context；无 label 不带 label [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const bubble = parseA2uiActionBubble(msg('approval.approve', { surfaceId: 's', context: { approvalId: 'x' } }));
  assert.equal(bubble?.label, undefined);
  assert.deepEqual(bubble?.submittedFields, [{ key: 'approvalId', value: 'x' }]);
});

test('超长字段摘要截断并识别 truncated 标记 [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const bubble = parseA2uiActionBubble(
    msg('go', { surfaceId: 's', context: {}, formState: { big: 'x'.repeat(500) }, truncated: true })
  );
  assert.equal(bubble?.truncated, true);
  assert.ok((bubble?.submittedFields[0]?.value.length ?? 0) <= 201);
});

test('普通文本与坏 JSON 不识别 [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  assert.equal(parseA2uiActionBubble('你好'), undefined);
  assert.equal(parseA2uiActionBubble('[a2ui:action x] {oops'), undefined);
  assert.equal(parseA2uiActionBubble('[a2ui:action x] []'), undefined);
});

test('同版本草稿恢复，服务端新版本淘汰旧草稿 [AC:a2ui-drafts-snapshots-charts#AC-1]', () => {
  const server = { title: '服务端' };
  const draft = { dataRevision: 1, dataModel: { title: '草稿' } };
  assert.deepEqual(resolveSurfaceDataModel(server, 1, draft), draft.dataModel);
  assert.deepEqual(resolveSurfaceDataModel(server, 2, draft), server);
  assert.deepEqual(resolveSurfaceDataModel(server, 1, undefined, draft), draft.dataModel);
  assert.deepEqual(resolveSurfaceDataModel(server, 1), server);
});

test('本地草稿读写清除按会话与卡片隔离 [AC:a2ui-drafts-snapshots-charts#AC-1]', () => {
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k)
  };
  Object.defineProperty(globalThis, 'localStorage', { value: fake, configurable: true });
  try {
    writeLocalA2uiDraft('sess', 'surf', 3, { a: 'x' });
    assert.deepEqual(readLocalA2uiDraft('sess', 'surf'), { dataRevision: 3, dataModel: { a: 'x' } });
    assert.equal(readLocalA2uiDraft('sess', 'other'), undefined);
    store.set(draftStorageKey('sess', 'bad'), '{"dataRevision":"x"}');
    assert.equal(readLocalA2uiDraft('sess', 'bad'), undefined);
    clearLocalA2uiDraft('sess', 'surf');
    assert.equal(readLocalA2uiDraft('sess', 'surf'), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('表单快照超过上限时按字段丢弃超长项并保留嵌套有效兄弟字段 [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const model = { small: 'ok', huge: 'x'.repeat(10_000), tail: 1 };
  const bounded = boundClientFormState(model, 200);
  assert.deepEqual(bounded, { small: 'ok', tail: 1 });
  assert.deepEqual(boundClientFormState({ a: 1 }), { a: 1 });

  const nested = { fields: { owner: 'submitted', hugeNote: '表'.repeat(4000), region: 'west' } };
  assert.deepEqual(boundClientFormState(nested, 200), { fields: { owner: 'submitted', region: 'west' } });

  const inArray = { rows: [{ id: 1, keep: 'ok', huge: '表'.repeat(4000) }, { id: 2, keep: 'ok2' }] };
  assert.deepEqual(boundClientFormState(inArray, 200), {
    rows: [{ id: 1, keep: 'ok' }, { id: 2, keep: 'ok2' }]
  });

  const oversizedFirstItem = { rows: [{ huge: '表'.repeat(4000) }, { keep: 'ok2' }] };
  const fittedRows = boundClientFormState(oversizedFirstItem, 200);
  assert.deepEqual(fittedRows, { rows: [{}, { keep: 'ok2' }] });
  assert.deepEqual(
    overlayA2uiRecords({ rows: [{ huge: 'original' }, { keep: 'old' }] }, fittedRows),
    { rows: [{ huge: 'original' }, { keep: 'ok2' }] }
  );

  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k)
    },
    configurable: true
  });
  try {
    writeLocalA2uiDraft('sess', 'surf', 0, { stale: 1 }, 0);
    assert.equal(hasMatchingLocalA2uiDraft('sess', 'surf', 1, 0), false);
    assert.equal(hasMatchingLocalA2uiDraft('sess', 'surf', 0, 1), false);
    assert.equal(hasMatchingLocalA2uiDraft('sess', 'surf', 0, 0), true);
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }

  const patch = parseA2uiActionModelPatch(
    msg('sales.save', {
      surfaceId: 's1',
      context: {},
      formState: { fields: { owner: 'submitted', literalEllipsis: 'approved…', cut: 'abc\u200c…' } },
      truncated: true
    })
  );
  assert.deepEqual(patch, {
    surfaceId: 's1',
    truncated: true,
    patch: { fields: { owner: 'submitted', literalEllipsis: 'approved…' } }
  });

  // Client fitting with multi-field large row 1 + positional 17KB row 1 preserves row 2 edits
  const base8k9k = { rows: [{ f1: 'a'.repeat(8168), f2: 'b'.repeat(9000) }, { status: 'old' }] };
  const edited8k9k = { rows: [{ f1: 'c'.repeat(8168), f2: 'd'.repeat(9000) }, { status: 'approved' }] };
  const fitted8k9k = boundClientFormState(edited8k9k, 8192, base8k9k);
  assert.equal((overlayA2uiRecords(base8k9k, fitted8k9k).rows as Array<Record<string, unknown>>)[1]?.status, 'approved');

  const posBase = { rows: [['x'.repeat(17_000)], ['old']] };
  const posEdited = { rows: [['x'.repeat(17_000)], ['approved']] };
  const posFitted = boundClientFormState(posEdited, 8192, posBase);
  assert.deepEqual(resolveSurfaceDataModel(posBase, 1, { dataRevision: 1, dataModel: posFitted }), {
    rows: [['x'.repeat(17_000)], ['approved']]
  });

  // Action names containing ']' (such as choice[ok]) parse cleanly in both bubble and model patch
  const bracketWire = `[a2ui:action choice[ok]] ${JSON.stringify({
    surfaceId: 's1',
    name: 'choice[ok]',
    label: 'Confirm [OK]',
    context: {},
    formState: { picked: 'yes' }
  })}`;
  const bracketBubble = parseA2uiActionBubble(bracketWire);
  assert.equal(bracketBubble?.name, 'choice[ok]');
  assert.equal(bracketBubble?.label, 'Confirm [OK]');
  const bracketPatch = parseA2uiActionModelPatch(bracketWire);
  assert.deepEqual(bracketPatch, {
    surfaceId: 's1',
    truncated: false,
    patch: { picked: 'yes' }
  });

  // Sparse array patch in action bubble renders clean human field paths without exposing $a2uiArray or $a2uiKeep JSON
  const sparseWire = `[a2ui:action choice[ok]] ${JSON.stringify({
    surfaceId: 's1',
    name: 'choice[ok]',
    label: 'Save Row',
    context: {},
    formState: {
      items: { $a2uiArray: { length: 1500, '1499': 'edited' } },
      matrix: [{ $a2uiKeep: 1 }, [{ $a2uiKeep: 1 }, 'cell-edit']]
    }
  })}`;
  const sparseBubble = parseA2uiActionBubble(sparseWire);
  assert.deepEqual(sparseBubble?.submittedFields, [
    { key: 'items[1499]', value: 'edited' },
    { key: 'matrix[1][1]', value: 'cell-edit' }
  ]);
  assert.equal(JSON.stringify(sparseBubble).includes('$a2uiArray'), false);
  assert.equal(JSON.stringify(sparseBubble).includes('$a2uiKeep'), false);

  // Action names containing `] {` delimiter sequences parse cleanly without falling back to raw protocol text
  for (const trickyName of ['choice] {ok}', 'multi] {a] {b}', 'trick] {"surfaceId":"fake"}']) {
    const trickyWire = `[a2ui:action ${trickyName}] ${JSON.stringify({
      surfaceId: 's1',
      name: trickyName,
      label: 'Tricky OK',
      context: {},
      formState: { picked: trickyName }
    })}`;
    const trickyBubble = parseA2uiActionBubble(trickyWire);
    assert.equal(trickyBubble?.name, trickyName);
    assert.equal(trickyBubble?.surfaceId, 's1');
    assert.equal(trickyBubble?.label, 'Tricky OK');
    assert.deepEqual(trickyBubble?.submittedFields, [{ key: 'picked', value: trickyName }]);

    const trickyPatch = parseA2uiActionModelPatch(trickyWire);
    assert.deepEqual(trickyPatch, {
      surfaceId: 's1',
      truncated: false,
      patch: { picked: trickyName }
    });
  }
});
