import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { evalDynamic, evalDynamicString } from '../bindings.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import { translate } from '../../../lib/i18n/t.ts';

const localRequire = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const jsxRuntime = localRequire('react/jsx-runtime');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const opened: Array<{ type: unknown; props: Record<string, any> }> = [];
let pack: typeof zh = zh;

const trackedJsx = {
  ...jsxRuntime,
  jsx(type: unknown, props: Record<string, unknown> | null, key?: unknown) {
    if (props && (type === 'button' || type === 'tr' || type === 'svg' || type === 'input')) {
      opened.push({ type, props });
    }
    return jsxRuntime.jsx(type, props, key);
  },
  jsxs(type: unknown, props: Record<string, unknown> | null, key?: unknown) {
    if (props && (type === 'button' || type === 'tr' || type === 'svg' || type === 'input')) {
      opened.push({ type, props });
    }
    return jsxRuntime.jsxs(type, props, key);
  }
};

const cache = new Map<string, Record<string, unknown>>();

function resolveFile(spec: string, fromFile: string): string {
  const abs = path.resolve(path.dirname(fromFile), spec);
  const candidates = [abs, `${abs}.ts`, `${abs}.tsx`, `${abs}.js`, path.join(abs, 'index.ts'), path.join(abs, 'index.tsx')];
  const hit = candidates.find((item) => existsSync(item));
  if (!hit) throw new Error(`cannot resolve ${spec} from ${fromFile}`);
  return hit;
}

function resolveMockModule(id: string): unknown {
  if (id === 'react') return React;
  if (id === 'react/jsx-runtime') return trackedJsx;
  if (id.endsWith('.css')) return {};
  if (id === '@/lib/i18n' || id.startsWith('@/lib/i18n/')) {
    return {
      useI18n: () => ({
        t: (key: string, vars?: Record<string, string | number>) => translate(pack, key, vars)
      })
    };
  }
  return undefined;
}

function resolveRelativeOrExternal(id: string, file: string): unknown {
  if (id.startsWith('@/')) return loadFile(resolveFile(path.join(here, '../../..', id.slice(2)), file));
  if (id.startsWith('.')) return loadFile(resolveFile(id, file));
  return localRequire(id);
}

function loadFile(file: string): Record<string, unknown> {
  const cached = cache.get(file);
  if (cached) return cached;
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true
    },
    fileName: file
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  cache.set(file, mod.exports);
  const req = (id: string) => {
    const mocked = resolveMockModule(id);
    return mocked !== undefined ? mocked : resolveRelativeOrExternal(id, file);
  };
  new Function('require', 'module', 'exports', compiled)(req, mod, mod.exports);
  return mod.exports;
}

const tableMod = loadFile(path.join(here, 'table-card.tsx'));
const chartMod = loadFile(path.join(here, 'chart-card.tsx'));
const basicMod = loadFile(path.join(here, 'basic.tsx'));
const Table = tableMod.Table as React.ComponentType<Record<string, unknown>>;
const ChartCard = chartMod.ChartCard as React.ComponentType<Record<string, unknown>>;
const Chart = chartMod.Chart as React.ComponentType<Record<string, unknown>>;
const basicRenderers = basicMod.BASIC_RENDERERS as Record<string, React.ComponentType<Record<string, unknown>>>;
const Button = basicRenderers.Button as React.ComponentType<Record<string, unknown>>;

function paint(node: React.ReactElement) {
  opened.length = 0;
  const html = renderToStaticMarkup(node);
  return { html, nodes: opened.slice() };
}

function surfaceProps(
  component: Record<string, unknown>,
  model: unknown,
  dispatch: (...args: unknown[]) => void = () => {},
  extra: { childText?: string; resolveChildText?: (id: string) => string } = {}
) {
  return {
    component: { id: 'root', ...component },
    renderChild: () => extra.childText ?? '',
    renderChildren: () => null,
    evalProp: (value: unknown) => evalDynamic(value, model),
    evalText: (value: unknown) => evalDynamicString(value, model),
    setAt: () => undefined,
    dispatchAction: dispatch,
    resolveChildText: extra.resolveChildText,
    surfaceId: 'surface-1'
  };
}

function assertNoBrokenNumbers(html: string) {
  assert.equal(html.includes('NaN'), false);
  assert.equal(html.includes('Infinity'), false);
  assert.equal(html.includes('Recharts integration pending'), false);
}

test('table and charts follow the locale, bind paths, and avoid the chart placeholder [AC:a2ui-drafts-snapshots-charts#AC-4]', () => {
  const native = readFileSync(path.join(here, 'agent-native.tsx'), 'utf8');
  assert.equal(native.includes('Recharts integration pending'), false);
  assert.match(native, /Table,/);
  assert.match(native, /ChartCard,/);
  assert.equal(Chart, ChartCard);

  pack = zh;
  const emptyTable = paint(React.createElement(Table, surfaceProps({ component: 'Table', columns: ['Name'], rows: [] }, {})));
  assert.match(emptyTable.html, /暂无表格数据/);
  assert.match(emptyTable.html, /aria-label="数据表格：数据表格"/);
  assert.doesNotMatch(emptyTable.html, /<table[\s>]/);
  assert.match(emptyTable.html, /a2ui-table-card/);

  const emptyChart = paint(React.createElement(ChartCard, surfaceProps({ component: 'ChartCard', data: [] }, {})));
  assert.match(emptyChart.html, /暂无图表数据/);
  assert.doesNotMatch(emptyChart.html, /<svg[\s>]/);

  const bound = paint(React.createElement(Table, surfaceProps(
    {
      component: 'Table',
      title: '成绩',
      columns: { path: '/cols' },
      rows: { path: '/rows' },
      rowAction: { name: 'row.open' }
    },
    {
      cols: [{ key: 'name', label: 'Name' }, { key: 'score', label: 'Score', align: 'right' }],
      rows: [{ name: 'Ada', score: 10 }]
    }
  )));
  assert.match(bound.html, /a2ui-table-wrap/);
  assert.match(bound.html, /aria-label="数据表格：成绩"/);
  assert.match(bound.html, /a2ui-table__cell--right/);
  assert.match(bound.html, /Ada/);
  assert.match(bound.html, />10</);
  assert.match(bound.html, /选择第 1 行/);
  assertNoBrokenNumbers(bound.html);

  const chart = paint(React.createElement(Chart, surfaceProps(
    { component: 'Chart', kind: 'bar', title: '销售', data: { path: '/series' }, xKey: 'cat', yKey: 'n', unit: 'pts' },
    { series: [{ cat: 'Q1', n: 4 }] }
  )));
  assert.match(chart.html, /aria-label="柱状图表：销售"/);
  assert.match(chart.html, /Q1/);
  assert.match(chart.html, /4 pts/);
  assert.match(chart.html, /<svg[^>]*role="img"/);
  assertNoBrokenNumbers(chart.html);

  pack = en;
  const emptyEn = paint(React.createElement(Table, surfaceProps(
    { component: 'Table', columns: ['Name'], rows: [], emptyText: '' },
    {}
  )));
  assert.match(emptyEn.html, /No table rows/);
  assert.match(emptyEn.html, /aria-label="Data table: Data table"/);
  const chartEn = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'line', title: 'Trend', data: [{ label: 'Only', value: 4 }] },
    {}
  )));
  assert.match(chartEn.html, /aria-label="Line chart: Trend"/);
  assert.match(chartEn.html, /178\.00,140\.00/);
  assertNoBrokenNumbers(chartEn.html);

  const pieEn = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'pie', title: 'Share', data: [{ label: 'A', value: 1 }, { name: 'B', count: 3 }] },
    {}
  )));
  assert.match(pieEn.html, /aria-label="Pie chart: Share"/);
  assert.match(pieEn.html, /25%/);
  assert.match(pieEn.html, /75%/);
  assert.match(pieEn.html, /Total 4/);
  assert.match(pieEn.html, /<path/);
  assertNoBrokenNumbers(pieEn.html);

  const pieEmpty = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'pie', data: [{ label: 'None', value: 0 }, { label: 'Neg', value: -2 }] },
    {}
  )));
  assert.match(pieEmpty.html, /No chart data/);
  assert.doesNotMatch(pieEmpty.html, /<svg[\s>]/);
});

test('row actions and buttons pass the readable label [AC:a2ui-drafts-snapshots-charts#AC-4]', () => {
  pack = zh;
  const calls: unknown[][] = [];
  const row = { name: 'Ada', score: 0 };
  const painted = paint(React.createElement(Table, surfaceProps(
    {
      component: 'Table',
      title: '成绩',
      columns: ['name', 'score'],
      rows: [row, ['Bea', 2]],
      rowAction: 'row.open'
    },
    {},
    (...args) => { calls.push(args); }
  )));
  const rows = painted.nodes.filter((node) => node.type === 'tr' && typeof node.props.onClick === 'function');
  const buttons = painted.nodes.filter((node) => node.type === 'button');
  assert.equal(rows.length, 2);
  assert.equal(buttons.length, 2);
  rows[0]?.props.onClick?.();
  assert.deepEqual(calls[0], ['row.open', { rowIndex: 0, row }, '选择第 1 行']);
  let stopped = false;
  buttons[1]?.props.onClick?.({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.deepEqual(calls[1], ['row.open', { rowIndex: 1, row: ['Bea', 2] }, '选择第 2 行']);
  rows[0]?.props.onKeyDown?.({ key: 'Enter', preventDefault() {} });
  assert.equal(calls[2]?.[2], '选择第 1 行');

  calls.length = 0;
  const byChild = paint(React.createElement(Button, surfaceProps(
    { component: 'Button', child: 'lbl', action: { event: { name: 'demo.confirm', context: { ok: true } } } },
    {},
    (...args) => { calls.push(args); },
    { childText: 'Click me', resolveChildText: () => 'Click me' }
  )));
  assert.match(byChild.html, /Click me/);
  byChild.nodes.find((node) => node.type === 'button')?.props.onClick?.();
  assert.deepEqual(calls[0], ['demo.confirm', { ok: true }, 'Click me']);

  calls.length = 0;
  const byText = paint(React.createElement(Button, surfaceProps(
    { component: 'Button', text: 'Save', child: 'lbl', action: { event: { name: 'save', context: {} } } },
    {},
    (...args) => { calls.push(args); },
    { childText: 'Visible', resolveChildText: () => 'Child' }
  )));
  assert.match(byText.html, /Save/);
  assert.doesNotMatch(byText.html, /Visible/);
  byText.nodes.find((node) => node.type === 'button')?.props.onClick?.();
  assert.equal(calls[0]?.[2], 'Save');

  calls.length = 0;
  const fallback = paint(React.createElement(Button, surfaceProps(
    { component: 'Button', action: { event: { name: 'go' } } },
    {},
    (...args) => { calls.push(args); }
  )));
  assert.match(fallback.html, /操作/);
  fallback.nodes.find((node) => node.type === 'button')?.props.onClick?.();
  assert.equal(calls[0]?.[2], '操作');

  pack = en;
  calls.length = 0;
  const fallbackEn = paint(React.createElement(Button, surfaceProps(
    { component: 'Button', child: 'lbl', action: { event: { name: 'go', context: {} } } },
    {},
    (...args) => { calls.push(args); },
    { childText: 'Go' }
  )));
  assert.match(fallbackEn.html, /Go/);
  fallbackEn.nodes.find((node) => node.type === 'button')?.props.onClick?.();
  assert.equal(calls[0]?.[2], 'Action');
});

test('svg geometry stays finite for zero, single-point, and flat series [AC:a2ui-drafts-snapshots-charts#AC-4]', () => {
  const layoutBars = chartMod.layoutBars as (points: Array<{ label: string; value: number }>, unit?: string) => Array<{ x: number; y: number; width: number; height: number; valueText: string }>;
  const layoutLine = chartMod.layoutLine as (points: Array<{ label: string; value: number }>) => Array<{ x: number; y: number }>;
  const linePointsAttr = chartMod.linePointsAttr as (points: Array<{ x: number; y: number }>) => string;
  const layoutPie = chartMod.layoutPie as (points: Array<{ label: string; value: number }>) => Array<{ fraction: number }>;
  const pieIsCircle = chartMod.pieIsCircle as (fraction: number) => boolean;
  const fmt = chartMod.fmt as (value: number) => string;
  const readNumber = chartMod.readNumber as (value: unknown) => number | undefined;
  const lineX = chartMod.lineX as (index: number, count: number) => number;
  const chartHasValues = chartMod.chartHasValues as (kind: string, points: Array<{ label: string; value: number }>) => boolean;
  const normalizeSeries = chartMod.normalizeSeries as (raw: unknown, xKey: string, yKey: string) => Array<{ label: string; value: number }>;

  assert.equal(readNumber(Number.NaN), undefined);
  assert.equal(readNumber(Number.POSITIVE_INFINITY), undefined);
  assert.equal(readNumber(' 3 '), 3);
  assert.equal(fmt(Number.NaN), '0.00');
  assert.equal(lineX(0, 1), 178);
  assert.equal(lineX(0, 0), 178);

  const zero = layoutBars([{ label: 'Z', value: 0 }]);
  assert.equal(zero[0]?.height, 1);
  assert.equal(zero[0]?.y, 132);
  assert.ok(Number.isFinite(zero[0]?.x));

  const mixed = layoutBars([{ label: 'Down', value: -5 }, { label: 'Up', value: 5 }]);
  assert.equal(mixed[0]?.y, 77);
  assert.equal(mixed[0]?.height, 55);
  assert.equal(mixed[1]?.y, 22);
  assert.equal(mixed[1]?.height, 55);
  assert.ok(mixed.every((bar) => Number.isFinite(bar.x) && Number.isFinite(bar.y) && bar.height > 0));

  const fortyBars = layoutBars(Array.from({ length: 40 }, (_, i) => ({ label: `B${i}`, value: i + 1 })));
  assert.equal(fortyBars.length, 40);
  const lastBar = fortyBars.at(-1)!;
  assert.ok(lastBar.x >= 16 && lastBar.x + lastBar.width <= 344.01);

  const flat = layoutLine([{ label: 'A', value: 5 }, { label: 'B', value: 5 }]);
  assert.equal(flat[0]?.y, flat[1]?.y);
  assert.equal(flat[0]?.x, 28);
  assert.equal(flat[1]?.x, 328);
  assert.equal(linePointsAttr(flat), '28.00,140.00 328.00,140.00');

  const single = layoutLine([{ label: 'Only', value: 4 }]);
  assert.equal(linePointsAttr(single), '178.00,140.00');
  const full = layoutPie([{ label: 'All', value: 6 }]);
  assert.equal(pieIsCircle(full[0]?.fraction ?? 0), true);
  assert.equal(chartHasValues('bar', [{ label: 'Z', value: 0 }]), true);
  assert.equal(chartHasValues('pie', [{ label: 'Z', value: 0 }]), false);
  assert.deepEqual(normalizeSeries([{ cat: 'Q1', n: '8' }], 'cat', 'n'), [{ label: 'Q1', value: 8, color: undefined }]);

  pack = zh;
  const zeroHtml = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'bar', title: '零', data: [{ label: 'Z', value: 0 }] },
    {}
  )));
  assert.match(zeroHtml.html, /height="1.00"/);
  assert.match(zeroHtml.html, /柱状图表：零/);
  assertNoBrokenNumbers(zeroHtml.html);

  const pieHtml = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'pie', title: '满', data: [{ label: 'All', value: 6 }] },
    {}
  )));
  assert.match(pieHtml.html, /<circle/);
  assert.match(pieHtml.html, /合计 6/);
  assert.match(pieHtml.html, /100%/);
  assertNoBrokenNumbers(pieHtml.html);

  const sanitizeChartColor = chartMod.sanitizeChartColor as (v: unknown) => string | undefined;
  assert.equal(sanitizeChartColor('#6ea8fe'), '#6ea8fe');
  assert.equal(sanitizeChartColor('var(--color-accent)'), 'var(--color-accent)');
  assert.equal(sanitizeChartColor('red; background:url(javascript:alert(1))'), undefined);

  // Extreme finite IEEE-754 floats (1e308 / -1e308) do not overflow to NaN / Infinity / 0%
  pack = en;
  const extremePie = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'pie', title: 'HugePie', data: [{ label: 'A', value: 1e308 }, { label: 'B', value: 1e308 }] },
    {}
  )));
  assertNoBrokenNumbers(extremePie.html);
  assert.match(extremePie.html, /50%/);
  assert.match(extremePie.html, /Total 2\.00e\+308/);

  const extremeLine = paint(React.createElement(ChartCard, surfaceProps(
    { component: 'ChartCard', kind: 'line', title: 'HugeLine', data: [{ label: 'Lo', value: -1e308 }, { label: 'Hi', value: 1e308 }] },
    {}
  )));
  assertNoBrokenNumbers(extremeLine.html);
  assert.match(extremeLine.html, /28\.00,140\.00 328\.00,20\.00/);

  // SurfaceContext overlays submitted formState and increments dataRevision; fold increments generation on recreate
  const foldMod = loadFile(path.join(here, '../fold.ts'));
  const ctxMod = loadFile(path.join(here, '../SurfaceContext.tsx'));
  const foldA2uiMessages = foldMod.foldA2uiMessages as (msgs: unknown[]) => Map<string, { generation?: number; dataRevision: number }>;
  const buildSurfaceContext = ctxMod.buildSurfaceContext as (msgs: unknown[]) => {
    states: Map<string, { dataRevision: number; assistantRevision?: number; generation?: number; dataModel: Record<string, unknown> }>;
  };
  const folded = foldA2uiMessages([
    { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'cat' } },
    { version: 'v0.9', deleteSurface: { surfaceId: 's1' } },
    { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'cat' } }
  ]);
  assert.equal(folded.get('s1')?.generation, 1);

  const deleteFirst = foldA2uiMessages([
    { version: 'v0.9', deleteSurface: { surfaceId: 's1' } },
    { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'cat' } }
  ]);
  assert.equal(deleteFirst.get('s1')?.generation, 1);

  const ctx = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 's1',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 's1', catalogId: 'cat' } },
          { version: 'v0.9', updateDataModel: { surfaceId: 's1', value: { fields: { owner: 'initial', region: 'west' } } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{
        type: 'text',
        text: '[a2ui:action sales.save] {"surfaceId":"s1","name":"sales.save","context":{},"formState":{"fields":{"owner":"submitted"}}}'
      }]
    }
  ]);
  assert.equal(ctx.states.get('s1')?.dataRevision, 2);
  assert.deepEqual(ctx.states.get('s1')?.dataModel, { fields: { owner: 'submitted', region: 'west' } });

  // Delete A -> Submit B -> Create A preserves generation=1 on A across B's action map clone
  const multiCtx = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'A',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'A', catalogId: 'cat' } },
          { version: 'v0.9', createSurface: { surfaceId: 'B', catalogId: 'cat' } },
          { version: 'v0.9', deleteSurface: { surfaceId: 'A' } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{
        type: 'text',
        text: '[a2ui:action b.save] {"surfaceId":"B","name":"b.save","context":{},"formState":{"ok":true}}'
      }]
    },
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'A',
        messages: [{ version: 'v0.9', createSurface: { surfaceId: 'A', catalogId: 'cat' } }]
      }]
    }
  ]);
  assert.equal(multiCtx.states.get('A')?.generation, 1);

  // 512-bar dense series keeps every bar strictly inside [16, 344] of the 360-unit SVG viewBox
  const dense512 = Array.from({ length: 512 }, (_, idx) => ({ label: `P${idx}`, value: (idx % 9) + 1 }));
  const barSlot = chartMod.barSlot as (idx: number, count: number) => { x: number; width: number };
  for (let idx = 0; idx < dense512.length; idx += 1) {
    const slot = barSlot(idx, dense512.length);
    assert.ok(slot.width > 0);
    assert.ok(slot.x >= 16, `bar ${idx} x=${slot.x} < 16`);
    assert.ok(slot.x + slot.width <= 344.0001, `bar ${idx} right=${slot.x + slot.width} > 344`);
  }

  // 100-row truncated wire action replay retains all 100 rows in browser buildSurfaceContext
  const initial100 = Array.from({ length: 100 }, (_, i) => ({
    id: `row-${i}`,
    owner: `user-${i}-padding-alpha-beta`,
    status: 'pending'
  }));
  const wire81 = Array.from({ length: 81 }, (_, i) => ({
    id: `row-${i}`,
    owner: `edited-${i}-padding-alpha-beta`,
    status: 'updated'
  }));
  const ctx100 = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'tbl100',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'tbl100', catalogId: 'cat' } },
          { version: 'v0.9', updateDataModel: { surfaceId: 'tbl100', value: { rows: initial100 } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{
        type: 'text',
        text: `[a2ui:action tbl.save] ${JSON.stringify({
          surfaceId: 'tbl100',
          name: 'tbl.save',
          context: {},
          truncated: true,
          formState: { rows: wire81 }
        })}`
      }]
    }
  ]);
  const replayedRows = (ctx100.states.get('tbl100')?.dataModel?.rows ?? []) as Array<Record<string, unknown>>;
  assert.equal(replayedRows.length, 100);
  assert.equal(replayedRows[0]?.status, 'updated');
  assert.equal(replayedRows[80]?.status, 'updated');
  assert.equal(replayedRows[99]?.id, 'row-99');
  assert.equal(replayedRows[99]?.status, 'pending');

  // Resized draft array never leaks literal $a2uiKeep objects and matches server null fallback
  const draftMod = loadFile(path.join(here, '../draft-storage.ts'));
  const resolveSurfaceDataModel = draftMod.resolveSurfaceDataModel as (
    base: Record<string, unknown>,
    rev: number,
    local?: { dataRevision: number; generation?: number; dataModel: Record<string, unknown> }
  ) => Record<string, unknown>;
  const boundClientFormState = draftMod.boundClientFormState as (
    dm: Record<string, unknown>,
    maxBytes?: number,
    base?: Record<string, unknown>
  ) => Record<string, unknown>;
  const baseArrModel = { items: ['keep-alpha-long-item-12345', 'keep-beta-long-item-12345'] };
  const resizedModel = {
    items: ['keep-alpha-long-item-12345', 'keep-beta-long-item-12345', 'z'.repeat(20_000)]
  };
  const fittedResized = boundClientFormState(resizedModel, 16_384, baseArrModel);
  const restoredResized = resolveSurfaceDataModel(baseArrModel, 1, {
    dataRevision: 1,
    dataModel: fittedResized
  });
  assert.deepEqual(restoredResized, {
    items: ['keep-alpha-long-item-12345', 'keep-beta-long-item-12345', null]
  });
  assert.ok(!JSON.stringify(restoredResized).includes('$a2uiKeep'));

  // 2,624-bar dense rendered SVG keeps every formatted <rect> right edge <= 344.00
  const dense2624 = Array.from({ length: 2624 }, (_, idx) => ({ label: `B${idx}`, value: (idx % 7) + 1 }));
  const html2624 = paint(
    React.createElement(ChartCard, surfaceProps({ component: 'ChartCard', kind: 'bar', data: dense2624 }, {}, () => {}))
  ).html;
  const rectMatches = [...html2624.matchAll(/<rect x="([0-9.]+)" y="[0-9.]+" width="([0-9.]+)"/g)];
  assert.equal(rectMatches.length, 2624);
  for (const m of rectMatches) {
    const rx = Number(m[1]);
    const rw = Number(m[2]);
    assert.ok(rx >= 16, `rect x=${rx} < 16`);
    assert.ok(rx + rw <= 344.000001, `rect right=${rx + rw} > 344`);
  }

  // Editing one cell in row 100 of a 2D matrix preserves earlier rows and sibling cell in browser replay
  const matrix100 = Array.from({ length: 100 }, (_, r) => [
    `row-${r}-col-0-long-value-unchanged`,
    `row-${r}-col-1-long-value-unchanged`
  ]);
  const editedMatrix = matrix100.map((row, r) => (r === 99 ? [row[0], 'EDITED-R99-C1'] : row));
  const diffedPatch = boundClientFormState({ matrix: editedMatrix }, undefined, { matrix: matrix100 });
  const matrixCtx = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'mat100',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'mat100', catalogId: 'cat' } },
          { version: 'v0.9', updateDataModel: { surfaceId: 'mat100', value: { matrix: matrix100 } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{
        type: 'text',
        text: `[a2ui:action mat.save] ${JSON.stringify({
          surfaceId: 'mat100',
          name: 'mat.save',
          context: {},
          formState: diffedPatch
        })}`
      }]
    }
  ]);
  const replayedMatrix = (matrixCtx.states.get('mat100')?.dataModel?.matrix ?? []) as string[][];
  assert.equal(replayedMatrix.length, 100);
  assert.deepEqual(replayedMatrix[0], ['row-0-col-0-long-value-unchanged', 'row-0-col-1-long-value-unchanged']);
  assert.deepEqual(replayedMatrix[99], ['row-99-col-0-long-value-unchanged', 'EDITED-R99-C1']);

  // Reverting a hydrated 10,000-char authoritative value back to the older transcript value produces a non-empty patch
  const authoritative10k = { bio: 'X'.repeat(10_000) };
  const revertedToOld = { bio: 'old-transcript-val' };
  const revertPatch = boundClientFormState(revertedToOld, undefined, authoritative10k);
  assert.deepEqual(revertPatch, { bio: 'old-transcript-val' });

  // Combined action where dataModel has a keep marker on a cell and formState replaces that cell with an object
  const combinedCellCtx = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'comb1',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'comb1', catalogId: 'cat' } },
          {
            version: 'v0.9',
            updateDataModel: {
              surfaceId: 'comb1',
              value: { matrix: [[{ label: 'old-0-0', qty: 1 }, { label: 'old-0-1', qty: 2 }]] }
            }
          }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{
        type: 'text',
        text: `[a2ui:action comb.save] ${JSON.stringify({
          surfaceId: 'comb1',
          name: 'comb.save',
          context: {},
          dataModel: { matrix: [[{ $a2uiKeep: 1 }, { $a2uiKeep: 1 }]] },
          formState: { matrix: [[{ $a2uiKeep: 1 }, { label: 'replaced-0-1', qty: 9 }]] }
        })}`
      }]
    }
  ]);
  const combMatrix = (combinedCellCtx.states.get('comb1')?.dataModel?.matrix ?? []) as Array<Array<Record<string, unknown>>>;
  assert.deepEqual(combMatrix[0]?.[0], { label: 'old-0-0', qty: 1 });
  assert.deepEqual(combMatrix[0]?.[1], { label: 'replaced-0-1', qty: 9 });
});

type LinePointGeom = { x: number; y: number; labelAnchor?: string };

function assertLineLabelInside(point: LinePointGeom, labelX: (x: number) => number, labelY: (y: number) => number) {
  const x = labelX(point.x);
  const y = labelY(point.y);
  assert.equal(Number.isFinite(x), true);
  assert.equal(Number.isFinite(y), true);
  assert.equal(Number.isFinite(point.x), true);
  assert.equal(Number.isFinite(point.y), true);
  assert.ok(x >= 0 && x <= 360);
  assert.ok(y >= 0 && y <= 180);
  assert.ok(point.x >= 0 && point.x <= 360);
  assert.ok(point.y >= 0 && point.y <= 180);
}

test('line chart edge labels anchor inward and stay inside the viewBox', () => {
  const layoutLine = chartMod.layoutLine as (points: Array<{ label: string; value: number }>, unit?: string) => LinePointGeom[];
  const lineLabelAnchor = chartMod.lineLabelAnchor as (index: number, count: number) => string;
  const lineLabelX = chartMod.lineLabelX as (x: number) => number;
  const lineLabelY = chartMod.lineLabelY as (y: number) => number;
  assert.equal(lineLabelAnchor(0, 1), 'middle');
  assert.equal(lineLabelAnchor(0, 4), 'start');
  assert.equal(lineLabelAnchor(1, 4), 'middle');
  assert.equal(lineLabelAnchor(3, 4), 'end');
  const edge = layoutLine([
    { label: '12-06', value: 74.2 },
    { label: '12-07', value: 80 },
    { label: '12-08', value: 88 },
    { label: '12-09', value: 91.8 }
  ], '%');
  assert.deepEqual(edge.map((point) => point.labelAnchor), ['start', 'middle', 'middle', 'end']);
  assert.equal(edge[0]?.x, 28);
  assert.equal(edge[3]?.x, 328);
  for (const point of edge) assertLineLabelInside(point, lineLabelX, lineLabelY);
  assert.equal(lineLabelX(Number.NaN), 4);
  assert.equal(lineLabelY(Number.NaN), 14);
  const html = paint(React.createElement(ChartCard, surfaceProps(
    {
      component: 'ChartCard',
      kind: 'line',
      title: 'Trend',
      unit: '%',
      data: [
        { label: '12-06', value: 74.2 },
        { label: '12-07', value: 80 },
        { label: '12-09', value: 91.8 }
      ]
    },
    {}
  ))).html;
  assert.deepEqual(
    [...html.matchAll(/text-anchor="(start|middle|end)"/g)].map((match) => match[1]),
    ['start', 'middle', 'end']
  );
  assert.match(html, /text-anchor="start"[^>]*>12-06 74\.2 %/);
  assert.match(html, /text-anchor="end"[^>]*>12-09 91\.8 %/);
  assertNoBrokenNumbers(html);
});

test('concurrent action submits, >8KiB matrix replay, and 65601-bar positive width [AC:a2ui-drafts-snapshots-charts#AC-1] [AC:a2ui-drafts-snapshots-charts#AC-2] [AC:a2ui-drafts-snapshots-charts#AC-4]', async () => {
  const ctxMod = loadFile(path.join(here, '../SurfaceContext.tsx'));
  const draftMod = loadFile(path.join(here, '../draft-storage.ts')) as {
    boundClientFormState: (
      model: Record<string, unknown>,
      maxBytes?: number,
      baseModel?: Record<string, unknown>
    ) => Record<string, unknown>;
    readLocalA2uiDraft: (
      sid: string,
      surf: string
    ) => { dataRevision: number; generation?: number; dataModel: Record<string, unknown> } | undefined;
    writeLocalA2uiDraft: (sid: string, surf: string, rev: number, model: Record<string, unknown>, gen?: number) => void;
    resolveSurfaceDataModel: (base: Record<string, unknown>, rev: number, local?: unknown) => Record<string, unknown>;
  };
  const buildSurfaceContext = ctxMod.buildSurfaceContext as (msgs: unknown[]) => {
    states: Map<
      string,
      {
        surfaceId: string;
        catalogId: string;
        components: Map<string, unknown>;
        dataRevision: number;
        assistantRevision?: number;
        generation?: number;
        dataModel: Record<string, unknown>;
      }
    >;
  };

  // 65,601 non-zero bars render every formatted <rect> with positive non-zero width and right edge <= 344.00
  const htmlDense = paint(
    React.createElement(
      ChartCard,
      surfaceProps(
        {
          component: 'ChartCard',
          kind: 'bar',
          data: Array.from({ length: 65_601 }, (_, idx) => ({ label: `K${idx}`, value: (idx % 5) + 1 }))
        },
        {},
        () => {}
      )
    )
  ).html;
  const rects = [...htmlDense.matchAll(/<rect x="([0-9.]+)" y="[0-9.]+" width="([0-9.]+)"/g)];
  assert.equal(rects.length, 65_601);
  for (const m of rects) {
    const rx = Number(m[1]);
    const rw = Number(m[2]);
    assert.ok(rw > 0, `expected width > 0 for 65601 bars, got ${rw}`);
    assert.ok(rx >= 16 && rx + rw <= 344.000001, `out of bounds rect x=${rx} w=${rw}`);
  }

  // >8 KiB action snapshot wire replay preserves 3800-char submitted value in nested matrix AND keeps server===replay parity when 3800 + 3x2300 cells are edited together
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coreMod: Record<string, any> = await import('../../../../../packages/core/dist/a2ui/surface-state.js');
  const submitted3800 = 'Z'.repeat(3800);
  const initMat = [
    ['old-0-0', 'old-0-1'],
    ['old-1-0', 'old-1-1']
  ];
  const over8kMeta = coreMod.applyA2uiEnvelopesToSessionMetadata({}, [
    { version: 'v0.9', createSurface: { surfaceId: 'm8k', catalogId: 'cat', sendDataModel: true } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'm8k',
        components: [{ id: 'btn', component: 'Button', action: { event: { name: 'm8k.save' } } }]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'm8k', value: { matrix: initMat } } }
  ]);
  const over8kValidated = coreMod.validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: over8kMeta },
    messages: [],
    body: {
      surfaceId: 'm8k',
      name: 'm8k.save',
      context: { blob: 'C'.repeat(5000) },
      formState: { matrix: [[submitted3800, 'old-0-1'], ['old-1-0', 'Y'.repeat(17_000)]] },
      dataModel: { matrix: [[submitted3800, 'old-0-1'], ['old-1-0', 'Y'.repeat(17_000)]] }
    }
  });
  assert.equal(over8kValidated.nextMetadata.a2uiSurfaces.m8k.dataModel.matrix[0][0], submitted3800);
  const replayedOver8k = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'm8k',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'm8k', catalogId: 'cat', sendDataModel: true } },
          { version: 'v0.9', updateDataModel: { surfaceId: 'm8k', value: { matrix: initMat } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{ type: 'text', text: `[a2ui:action m8k.save] ${JSON.stringify(over8kValidated.payload)}` }]
    }
  ]);
  assert.deepEqual(replayedOver8k.states.get('m8k')?.dataModel, over8kValidated.nextMetadata.a2uiSurfaces.m8k.dataModel);

  // Production client payload with 3800-char cell + three 2300-char cells (>8 KiB): server stored state and chat history replay remain 100% identical
  const editedFourCells = {
    matrix: [
      [submitted3800, 'A'.repeat(2300)],
      ['B'.repeat(2300), 'D'.repeat(2300)]
    ]
  };
  const clientForm = draftMod.boundClientFormState(editedFourCells, undefined, { matrix: initMat });
  const clientData = draftMod.boundClientFormState(editedFourCells, 16000, { matrix: initMat });
  const fourCellValidated = coreMod.validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: over8kMeta },
    messages: [],
    body: {
      surfaceId: 'm8k',
      name: 'm8k.save',
      context: {},
      formState: clientForm,
      dataModel: clientData
    }
  });
  const replayedFourCells = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'm8k',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'm8k', catalogId: 'cat', sendDataModel: true } },
          { version: 'v0.9', updateDataModel: { surfaceId: 'm8k', value: { matrix: initMat } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{ type: 'text', text: `[a2ui:action m8k.save] ${JSON.stringify(fourCellValidated.payload)}` }]
    }
  ]);
  assert.deepEqual(replayedFourCells.states.get('m8k')?.dataModel, fourCellValidated.nextMetadata.a2uiSurfaces.m8k.dataModel);

  // 1,500-item array editing only the last item (index 1499) THROUGH REAL CLIENT draftPayload + buildActionPayload
  const surfaceMod = loadFile(path.join(here, '../A2uiSurface.tsx'));
  const displayMod = loadFile(path.join(here, '../../../lib/a2ui-action-display.ts')) as {
    parseA2uiActionBubble: (txt: string) => { submittedFields: Array<{ key: string; value: string }> } | undefined;
  };
  const draftPayloadFn = surfaceMod.draftPayload as (
    surfaceId: string,
    dataRevision: number,
    generation: number,
    dataModel: Record<string, unknown>,
    baseModel: Record<string, unknown>
  ) => { surfaceId: string; dataRevision: number; generation?: number; dataModel: Record<string, unknown> };
  const buildActionPayloadFn = surfaceMod.buildActionPayload as (
    state: { surfaceId: string; catalogId: string; components: Map<string, unknown>; dataModel: Record<string, unknown>; dataRevision: number; generation?: number; sendDataModel?: boolean },
    baseModel: Record<string, unknown>,
    name: string,
    label: string | undefined,
    context: Record<string, unknown>,
    dataModel: Record<string, unknown>
  ) => Record<string, unknown>;

  const arr1500 = Array.from({ length: 1500 }, (_, i) => `existing value ${i}`);
  const edited1500 = arr1500.map((v, i) => (i === 1499 ? 'edited' : v));
  const arr1500Meta = coreMod.applyA2uiEnvelopesToSessionMetadata({}, [
    { version: 'v0.9', createSurface: { surfaceId: 'a1500', catalogId: 'cat', sendDataModel: true } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'a1500',
        components: [{ id: 'btn', component: 'Button', action: { event: { name: 'choice[ok]' } } }]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'a1500', value: { items: arr1500 } } }
  ]);
  const clientDraftReq = draftPayloadFn('a1500', 1, 0, { items: edited1500 }, { items: arr1500 });
  assert.ok(Object.keys(clientDraftReq.dataModel).length > 0, 'client draft PUT must not discard 1500-item tail edit');
  const afterDraftMeta = coreMod.recordSessionA2uiDraft(arr1500Meta, clientDraftReq);
  const foldedAfterDraft = coreMod.foldSessionA2uiSurfaces({ id: 's', metadata: afterDraftMeta }, []);
  assert.equal(foldedAfterDraft.get('a1500').dataModel.items[1499], 'edited');

  const clientActionReq = buildActionPayloadFn(
    { surfaceId: 'a1500', catalogId: 'cat', components: new Map(), dataModel: { items: arr1500 }, dataRevision: 1, sendDataModel: true },
    { items: arr1500 },
    'choice[ok]',
    'Confirm',
    { pad: 'P'.repeat(8100) },
    { items: edited1500 }
  );
  assert.ok(clientActionReq.formState && Object.keys(clientActionReq.formState as object).length > 0, 'client action POST must not drop 1500-item tail edit');
  const arr1500Validated = coreMod.validateAndBoundA2uiAction({
    session: { id: 's', mode: 'chat', status: 'idle', agentId: 'general', title: 't', createdAt: '', updatedAt: '', metadata: arr1500Meta },
    messages: [],
    body: clientActionReq
  });
  assert.equal(arr1500Validated.nextMetadata.a2uiSurfaces.a1500.dataModel.items[1499], 'edited');
  const wire1500 = `[a2ui:action choice[ok]] ${JSON.stringify(arr1500Validated.payload)}`;
  const bubble1500 = displayMod.parseA2uiActionBubble(wire1500);
  assert.equal(JSON.stringify(bubble1500).includes('$a2uiArray'), false);
  assert.deepEqual(bubble1500?.submittedFields, [{ key: 'items[1499]', value: 'edited' }]);
  const replayed1500 = buildSurfaceContext([
    {
      role: 'tool',
      parts: [{
        type: 'surface_update',
        surfaceId: 'a1500',
        messages: [
          { version: 'v0.9', createSurface: { surfaceId: 'a1500', catalogId: 'cat', sendDataModel: true } },
          { version: 'v0.9', updateDataModel: { surfaceId: 'a1500', value: { items: arr1500 } } }
        ]
      }]
    },
    {
      role: 'user',
      parts: [{ type: 'text', text: wire1500 }]
    }
  ]);
  assert.equal((replayed1500.states.get('a1500')?.dataModel?.items as string[])[1499], 'edited');
  assert.deepEqual(replayed1500.states.get('a1500')?.dataModel, arr1500Validated.nextMetadata.a2uiSurfaces.a1500.dataModel);

  // Concurrent double action submits across ALL orderings + remoteSurface rev 3/4 priority + out-of-order server commits + delayed rev 3 after rev 4
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k)
    },
    configurable: true
  });
  try {
    const createDraftTracker = surfaceMod.createDraftTracker as (rev: number) => {
      settledRev: number;
      inFlight: number;
      batchBaseRev: number;
      batchSucceeded: number;
      lastSubmitSeq: number;
      submitOrder: number;
      latestCommitRev: number;
    };
    const advanceSettledFloor = surfaceMod.advanceSettledFloor as (
      t: ReturnType<typeof createDraftTracker>,
      rev: number
    ) => void;
    const beginTrackedSubmit = surfaceMod.beginTrackedSubmit as (
      t: ReturnType<typeof createDraftTracker>,
      p: { current: unknown },
      seq: number,
      stateRev: number,
      gen: number
    ) => number;
    const settleActionRevision = surfaceMod.settleActionRevision as (
      t: ReturnType<typeof createDraftTracker>,
      authRev: number,
      gen: number,
      res?: { dataRevision?: number; generation?: number; dataModel?: Record<string, unknown> }
    ) => { commitRev: number; settledRev: number };
    const applySettledActionModel = surfaceMod.applySettledActionModel as (
      t: ReturnType<typeof createDraftTracker>,
      commitRev: number,
      authServer: { base: Record<string, unknown>; rev: number },
      gen: number,
      snap: Record<string, unknown>,
      subRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null },
      baseRef: { current: Record<string, unknown> },
      res?: { dataRevision?: number; generation?: number; dataModel?: Record<string, unknown> }
    ) => void;
    const pickBaseModel = surfaceMod.pickBaseModel as (
      state: { surfaceId: string; catalogId: string; components: Map<string, unknown>; dataModel: Record<string, unknown>; dataRevision: number; generation?: number },
      submitted: { rev: number; gen: number; model: Record<string, unknown> } | null,
      remoteSurface?: { dataRevision: number; generation: number; dataModel: Record<string, unknown> }
    ) => { base: Record<string, unknown>; rev: number };
    const syncDraftOnModelChange = surfaceMod.syncDraftOnModelChange as (
      isDirty: boolean,
      inFlight: number,
      meta: { sessionId: string; surfaceId: string; generation: number },
      rev: number,
      dataModel: Record<string, unknown>,
      baseModel: Record<string, unknown>,
      timer: { current: ReturnType<typeof setTimeout> | undefined },
      abortRef: { current: AbortController | undefined }
    ) => void;

    // Ordering A: POST callbacks return before history refresh (authRev = 1) -> settles at 3
    const tracker = createDraftTracker(1);
    const pendingRef: { current: unknown } = { current: null };
    const submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseRef: { current: Record<string, unknown> } = { current: { note: 'v1' } };
    const timerRef: { current: ReturnType<typeof setTimeout> | undefined } = { current: undefined };
    const abortRef: { current: AbortController | undefined } = { current: undefined };
    const meta = { sessionId: 'sess-c', surfaceId: 'surf-c', generation: 0 };

    beginTrackedSubmit(tracker, pendingRef, 1, 1, 0);
    beginTrackedSubmit(tracker, pendingRef, 1, 1, 0);
    assert.equal(tracker.inFlight, 2);

    syncDraftOnModelChange(true, tracker.inFlight, meta, tracker.settledRev, { note: 'typed-in-flight' }, baseRef.current, timerRef, abortRef);
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-c', 'surf-c'), {
      dataRevision: 1,
      dataModel: { note: 'typed-in-flight' }
    });
    assert.equal(timerRef.current, undefined);

    tracker.inFlight -= 1;
    const out1 = settleActionRevision(tracker, 1, 0);
    applySettledActionModel(tracker, out1.commitRev, { base: { note: 'v1' }, rev: 1 }, 0, { note: 'sub1' }, submittedRef, baseRef);
    assert.equal(out1.settledRev, 2);

    tracker.inFlight -= 1;
    pendingRef.current = null;
    const out2 = settleActionRevision(tracker, 1, 0);
    applySettledActionModel(tracker, out2.commitRev, { base: { note: 'v1' }, rev: 1 }, 0, { note: 'sub2' }, submittedRef, baseRef);
    assert.equal(out2.settledRev, 3);
    assert.equal(tracker.settledRev, 3);

    syncDraftOnModelChange(true, tracker.inFlight, meta, tracker.settledRev, { note: 'draft-at-v3' }, baseRef.current, timerRef, abortRef);
    if (timerRef.current) clearTimeout(timerRef.current);
    const localV3 = draftMod.readLocalA2uiDraft('sess-c', 'surf-c');
    assert.deepEqual(localV3, { dataRevision: 3, dataModel: { note: 'draft-at-v3' } });
    assert.deepEqual(draftMod.resolveSurfaceDataModel({ note: 'sub2' }, 3, localV3), { note: 'draft-at-v3' });

    // Ordering B: Chat history refreshes 1 -> 2 -> 3 BEFORE late POST callbacks where 2nd click had oversized 9000-char x
    const trackerB = createDraftTracker(1);
    const pendingB: { current: unknown } = { current: null };
    const submittedB: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseB: { current: Record<string, unknown> } = { current: { x: 'init', y: 'init' } };
    const metaB = { sessionId: 'sess-b', surfaceId: 'surf-b', generation: 0 };
    beginTrackedSubmit(trackerB, pendingB, 1, 1, 0);
    beginTrackedSubmit(trackerB, pendingB, 1, 1, 0);
    syncDraftOnModelChange(true, trackerB.inFlight, metaB, trackerB.settledRev, { x: 'first', y: 'in-flight-b' }, baseB.current, timerRef, abortRef);

    const authoritativeV3 = { x: 'first', y: 'second' };
    advanceSettledFloor(trackerB, 2);
    advanceSettledFloor(trackerB, 3);
    draftMod.writeLocalA2uiDraft('sess-b', 'surf-b', trackerB.settledRev, { x: 'first', y: 'in-flight-b' }, 0);

    trackerB.inFlight -= 1;
    const outB1 = settleActionRevision(trackerB, 3, 0);
    applySettledActionModel(trackerB, outB1.commitRev, { base: authoritativeV3, rev: 3 }, 0, { x: 'first', y: 'init' }, submittedB, baseB);
    assert.equal(outB1.settledRev, 3);

    trackerB.inFlight -= 1;
    pendingB.current = null;
    const outB2 = settleActionRevision(trackerB, 3, 0);
    applySettledActionModel(trackerB, outB2.commitRev, { base: authoritativeV3, rev: 3 }, 0, { x: 'X'.repeat(9000), y: 'second' }, submittedB, baseB);
    assert.equal(outB2.settledRev, 3);
    assert.equal(submittedB.current, null);
    assert.deepEqual(baseB.current, authoritativeV3);

    // Ordering C: Click #2 commits on server first as rev 2, Click #1 commits second as rev 3 -> rev 3 wins;
    // then history advances to rev 4 and a delayed rev 3 response arrives -> rev 4 stays authoritative!
    const trackerC = createDraftTracker(1);
    const pendingC: { current: unknown } = { current: null };
    const submittedC: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseC: { current: Record<string, unknown> } = { current: { val: 'v1' } };
    beginTrackedSubmit(trackerC, pendingC, 1, 1, 0);
    beginTrackedSubmit(trackerC, pendingC, 1, 1, 0);

    // Second click lands first at server rev 2
    trackerC.inFlight -= 1;
    const outC2 = settleActionRevision(trackerC, 1, 0, { dataRevision: 2, dataModel: { val: 'rev2-from-click2' } });
    applySettledActionModel(trackerC, outC2.commitRev, { base: { val: 'v1' }, rev: 1 }, 0, { val: 'click2' }, submittedC, baseC, {
      dataRevision: 2,
      dataModel: { val: 'rev2-from-click2' }
    });
    assert.deepEqual(baseC.current, { val: 'rev2-from-click2' });

    // First click lands second at server rev 3 -> must NOT be discarded by click order!
    trackerC.inFlight -= 1;
    pendingC.current = null;
    const outC1 = settleActionRevision(trackerC, 1, 0, { dataRevision: 3, dataModel: { val: 'rev3-from-click1' } });
    applySettledActionModel(trackerC, outC1.commitRev, { base: { val: 'v1' }, rev: 1 }, 0, { val: 'click1' }, submittedC, baseC, {
      dataRevision: 3,
      dataModel: { val: 'rev3-from-click1' }
    });
    assert.deepEqual(baseC.current, { val: 'rev3-from-click1' });
    assert.deepEqual(submittedC.current, { rev: 3, gen: 0, model: { val: 'rev3-from-click1' } });

    // pickBaseModel prefers remoteSurface rev 3 or 4 over submitted rev 3 even when history is still at rev 1
    const staleHistoryState = { surfaceId: 'surf-c', catalogId: 'cat', components: new Map(), dataModel: { val: 'v1' }, dataRevision: 1 };
    assert.deepEqual(
      pickBaseModel(staleHistoryState, submittedC.current, { dataRevision: 3, generation: 0, dataModel: { val: 'remote-rev3' } }),
      { base: { val: 'remote-rev3' }, rev: 3 }
    );
    assert.deepEqual(
      pickBaseModel(staleHistoryState, submittedC.current, { dataRevision: 4, generation: 0, dataModel: { val: 'remote-rev4' } }),
      { base: { val: 'remote-rev4' }, rev: 4 }
    );

    // Delayed rev 3 POST arriving after history/remote already advanced to rev 4 must NEVER overwrite rev 4
    advanceSettledFloor(trackerC, 4);
    const lateOut = settleActionRevision(trackerC, 4, 0, { dataRevision: 3, dataModel: { val: 'stale-rev3' } });
    applySettledActionModel(trackerC, lateOut.commitRev, { base: { val: 'authoritative-rev4' }, rev: 4 }, 0, { val: 'stale-rev3' }, submittedC, baseC, {
      dataRevision: 3,
      dataModel: { val: 'stale-rev3' }
    });
    assert.equal(lateOut.settledRev, 4);
    assert.equal(submittedC.current, null);
    assert.deepEqual(baseC.current, { val: 'authoritative-rev4' });

    // Ordering D (Daemon HTTP response shape via extractPostResult + executeTrackedActionSubmit):
    // Click #1 committed rev 2, Click #2 committed rev 3, assistant pushed rev 4 before Click #1's response returned
    const actionsMod = loadFile(path.resolve(here, '../actions.ts')) as {
      extractPostResult: (
        data: unknown,
        surfaceId: string
      ) => {
        dataRevision?: number;
        generation?: number;
        dataModel?: Record<string, unknown>;
        latestSurface?: { dataRevision: number; generation: number; dataModel: Record<string, unknown> };
      };
    };
    const parsedReq1 = actionsMod.extractPostResult(
      {
        committedSurface: { surfaceId: 'surf-d', dataRevision: 2, generation: 0, dataModel: { val: 'click1-rev2' } },
        latestSurface: { surfaceId: 'surf-d', dataRevision: 4, generation: 0, dataModel: { val: 'assistant-rev4' } },
        session: { metadata: { a2uiSurfaces: { 'surf-d': { dataRevision: 4, generation: 0, dataModel: { val: 'assistant-rev4' } } } } }
      },
      'surf-d'
    );
    assert.equal(parsedReq1.dataRevision, 2);
    assert.deepEqual(parsedReq1.dataModel, { val: 'click1-rev2' });
    assert.equal(parsedReq1.latestSurface?.dataRevision, 4);

    const mergePostLatestServer = surfaceMod.mergePostLatestServer as (
      authServer: { base: Record<string, unknown>; rev: number },
      generation: number,
      res?: typeof parsedReq1
    ) => { base: Record<string, unknown>; rev: number };
    const trackerD = createDraftTracker(1);
    const pendingD: { current: unknown } = { current: null };
    const submittedD: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseD: { current: Record<string, unknown> } = { current: { val: 'v1' } };
    beginTrackedSubmit(trackerD, pendingD, 0, 1, 0);
    trackerD.inFlight -= 1;
    pendingD.current = null;
    const serverD = mergePostLatestServer({ base: { val: 'v1' }, rev: 1 }, 0, parsedReq1);
    const outD1 = settleActionRevision(trackerD, serverD.rev, 0, parsedReq1);
    applySettledActionModel(trackerD, outD1.commitRev, serverD, 0, { val: 'click1-rev2' }, submittedD, baseD, parsedReq1);
    assert.equal(outD1.commitRev, 2);
    assert.equal(outD1.settledRev, 4);
    assert.equal(submittedD.current, null);
    assert.deepEqual(baseD.current, { val: 'assistant-rev4' });

    // Ordering E (Unmount / Remount race):
    // Unmounted instance's in-flight POST callback must NEVER delete a newly mounted instance's rev 3 localStorage draft
    const executeTrackedActionSubmit = surfaceMod.executeTrackedActionSubmit as (
      ctx: {
        sessionId: string;
        generation: number;
        lifeRef: { current: number };
        tracker: ReturnType<typeof createDraftTracker>;
        pendingSubmitRef: { current: unknown };
        editSeqRef: { current: number };
        dirtyRef: { current: boolean };
        authServerRef: { current: { base: Record<string, unknown>; rev: number } };
        timer: { current: ReturnType<typeof setTimeout> | undefined };
        inflightAbort: { current: AbortController | undefined };
        sendAction: () => Promise<typeof parsedReq1>;
        onSuccess: (snap: Record<string, unknown>, res?: typeof parsedReq1) => void;
        onFailure: (wasDirty: boolean, snap: Record<string, unknown>) => void;
      },
      payload: Record<string, unknown>,
      snapshotModel: Record<string, unknown>
    ) => Promise<void>;
    const disposeSurfaceLife = surfaceMod.disposeSurfaceLife as (lifeRef: { current: number }) => void;
    const finalizeCleanSuccess = surfaceMod.finalizeCleanSuccess as (
      inFlight: number,
      meta: { sessionId: string; surfaceId: string; generation: number },
      settledRev: number,
      dirtyRef: { current: boolean },
      confirmedBase: Record<string, unknown>,
      userEditedRef: { current: Record<string, unknown> },
      setDataModel: (m: Record<string, unknown>) => void
    ) => void;

    let resolveOldPost: ((v: typeof parsedReq1) => void) | undefined;
    const oldLife = { current: 1 };
    const oldTracker = createDraftTracker(2);
    const oldDirty = { current: true };
    const oldEdited = { current: { note: 'old-submit' } };
    let oldSuccessCalled = false;
    const oldSubmitPromise = executeTrackedActionSubmit(
      {
        sessionId: 'sess-unmount',
        generation: 0,
        lifeRef: oldLife,
        tracker: oldTracker,
        pendingSubmitRef: { current: null },
        editSeqRef: { current: 1 },
        dirtyRef: oldDirty,
        authServerRef: { current: { base: { note: 'v2' }, rev: 2 } },
        timer: { current: undefined },
        inflightAbort: { current: undefined },
        sendAction: () =>
          new Promise((resolve) => {
            resolveOldPost = resolve;
          }),
        onSuccess: (_snap, res) => {
          oldSuccessCalled = true;
          finalizeCleanSuccess(
            0,
            { sessionId: 'sess-unmount', surfaceId: 'surf-u', generation: 0 },
            res?.dataRevision ?? 3,
            oldDirty,
            { note: 'old-confirmed' },
            oldEdited,
            () => {}
          );
        },
        onFailure: () => {}
      },
      { surfaceId: 'surf-u', name: 'save', context: {} },
      { note: 'old-submit' }
    );

    // Old instance unmounts; new instance mounts at rev 3 and writes a rev 3 draft to localStorage
    disposeSurfaceLife(oldLife);
    draftMod.writeLocalA2uiDraft('sess-unmount', 'surf-u', 3, { note: 'new-instance-rev3-edit' }, 0);

    // Old POST response finally arrives with rev 3 -> must NOT run onSuccess or delete new instance's rev 3 draft!
    resolveOldPost?.({ dataRevision: 3, generation: 0, dataModel: { note: 'old-submit' } });
    await oldSubmitPromise;
    assert.equal(oldSuccessCalled, false);
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-unmount', 'surf-u'), {
      dataRevision: 3,
      dataModel: { note: 'new-instance-rev3-edit' }
    });

    // Defense-in-depth: even finalizeCleanSuccess at settledRev=2 never deletes a stored rev=3 draft
    finalizeCleanSuccess(
      0,
      { sessionId: 'sess-unmount', surfaceId: 'surf-u', generation: 0 },
      2,
      { current: true },
      { note: 'v2' },
      { current: { note: 'v2' } },
      () => {}
    );
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-unmount', 'surf-u'), {
      dataRevision: 3,
      dataModel: { note: 'new-instance-rev3-edit' }
    });

    // Ordering F1 (Concurrent rev 2 & rev 3 submits where rev 3 settles first, user edits /note,
    // then rev 2 returns with assistant's latestSurface rev 4 { status: 'approved', note: 'sub2' }):
    // Assistant's newer rev 4 MUST win cleanly (status === 'approved', no stale status='pending' in UI/localStorage/PUT)
    const settleTrackedPostSuccess = surfaceMod.settleTrackedPostSuccess as (
      deps: {
        tracker: ReturnType<typeof createDraftTracker>;
        meta: { sessionId: string; surfaceId: string; generation: number };
        pendingSubmitRef: { current: { seqAtSubmit: number; targetRev: number; gen: number } | null };
        authServerRef: { current: { base: Record<string, unknown>; rev: number } };
        submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null };
        baseModelRef: { current: Record<string, unknown> };
        userEditedModelRef: { current: Record<string, unknown> };
        unsubmittedOpsRef: { current: Array<{ path: string; value: unknown }> };
        editMaxOwnRevRef: { current: number };
        editSeqRef: { current: number };
        dirtyRef: { current: boolean };
        onLatestSurface?: (next: { dataRevision: number; generation: number; dataModel: Record<string, unknown> }) => void;
        onFloorRev: (rev: number) => void;
        setDataModel: (model: Record<string, unknown>) => void;
        persistDraftAt: (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => void;
      },
      snapshotModel: Record<string, unknown>,
      res?: typeof parsedReq1
    ) => void;
    const recordDraftPointerOp = surfaceMod.recordDraftPointerOp as (
      ops: Array<{ path: string; value: unknown }>,
      p: string,
      v: unknown
    ) => Array<{ path: string; value: unknown }>;
    const computeEditMaxOwnRev = surfaceMod.computeEditMaxOwnRev as (
      settledRev: number,
      pending: { seqAtSubmit: number; targetRev: number; gen: number } | null,
      generation: number
    ) => number;

    const trackerF1 = createDraftTracker(1);
    const pendingF1: { current: { seqAtSubmit: number; targetRev: number; gen: number } | null } = { current: null };
    const authServerF1 = { current: { base: { status: 'pending', note: 'init' }, rev: 1 } };
    const submittedF1: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseF1 = { current: { status: 'pending', note: 'init' } };
    const editedF1 = { current: { status: 'pending', note: 'sub2' } };
    const opsF1: { current: Array<{ path: string; value: unknown }> } = { current: [] };
    const editMaxF1 = { current: 1 };
    const editSeqF1 = { current: 2 };
    const dirtyF1 = { current: false };
    let renderedF1: Record<string, unknown> = editedF1.current;
    const persistedPutsF1: Array<{ rev: number; model: Record<string, unknown> }> = [];
    const metaF1 = { sessionId: 'sess-f1', surfaceId: 'surf-f1', generation: 0 };

    // Both POST #1 (rev 2) and POST #2 (rev 3) start
    beginTrackedSubmit(trackerF1, pendingF1, 1, 1, 0);
    beginTrackedSubmit(trackerF1, pendingF1, 2, 1, 0);
    assert.equal(pendingF1.current?.targetRev, 3);

    // POST #2 (rev 3) settles first while POST #1 is still in flight
    trackerF1.inFlight -= 1;
    const depsF1 = {
      tracker: trackerF1,
      meta: metaF1,
      pendingSubmitRef: pendingF1,
      authServerRef: authServerF1,
      submittedRef: submittedF1,
      baseModelRef: baseF1,
      userEditedModelRef: editedF1,
      unsubmittedOpsRef: opsF1,
      editMaxOwnRevRef: editMaxF1,
      editSeqRef: editSeqF1,
      dirtyRef: dirtyF1,
      onFloorRev: () => {},
      setDataModel: (m: Record<string, unknown>) => {
        renderedF1 = m;
      },
      persistDraftAt: (rev: number, model: Record<string, unknown>) => {
        persistedPutsF1.push({ rev, model });
      }
    };
    settleTrackedPostSuccess(
      depsF1,
      { status: 'pending', note: 'sub2' },
      {
        dataRevision: 3,
        generation: 0,
        dataModel: { status: 'pending', note: 'sub2' },
        latestSurface: { dataRevision: 3, generation: 0, dataModel: { status: 'pending', note: 'sub2' } }
      }
    );

    // User now edits ONLY /note at rev 3 while POST #1 is still awaiting runHumanSession
    editSeqF1.current += 1;
    dirtyF1.current = true;
    opsF1.current = recordDraftPointerOp(opsF1.current, '/note', 'typed-at-rev3');
    editMaxF1.current = computeEditMaxOwnRev(trackerF1.settledRev, pendingF1.current, 0);
    editedF1.current = { status: 'pending', note: 'typed-at-rev3' };
    draftMod.writeLocalA2uiDraft('sess-f1', 'surf-f1', trackerF1.settledRev, editedF1.current, 0);

    // POST #1 (commitRev 2) now returns carrying assistant's latestSurface rev 4 { status: 'approved', note: 'sub2' }
    trackerF1.inFlight -= 1;
    pendingF1.current = null;
    settleTrackedPostSuccess(
      depsF1,
      { status: 'pending', note: 'sub1' },
      {
        dataRevision: 2,
        generation: 0,
        dataModel: { status: 'pending', note: 'sub1' },
        latestSurface: { dataRevision: 4, generation: 0, dataModel: { status: 'approved', note: 'sub2' } }
      }
    );

    assert.equal(renderedF1.status, 'approved');
    assert.deepEqual(renderedF1, { status: 'approved', note: 'sub2' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-f1', 'surf-f1'), undefined);
    assert.equal(persistedPutsF1.length, 0);

    // Ordering F2 (Within own batch <= targetRev 3: rev 2 returns first, user edits ONLY /note,
    // then rev 3 returns with { status: 'approved', note: 'sub2' } -> /note edit is rebased onto rev 3 keeping status='approved'!)
    const trackerF2 = createDraftTracker(1);
    const pendingF2: { current: { seqAtSubmit: number; targetRev: number; gen: number } | null } = { current: null };
    const authServerF2 = { current: { base: { status: 'pending', note: 'init' }, rev: 1 } };
    const submittedF2: { current: { rev: number; gen: number; model: Record<string, unknown> } | null } = { current: null };
    const baseF2 = { current: { status: 'pending', note: 'init' } };
    const editedF2 = { current: { status: 'pending', note: 'sub1' } };
    const opsF2: { current: Array<{ path: string; value: unknown }> } = { current: [] };
    const editMaxF2 = { current: 1 };
    const editSeqF2 = { current: 2 };
    const dirtyF2 = { current: false };
    let renderedF2: Record<string, unknown> = editedF2.current;
    const persistedPutsF2: Array<{ rev: number; model: Record<string, unknown>; patch: Record<string, unknown> }> = [];
    const metaF2 = { sessionId: 'sess-f2', surfaceId: 'surf-f2', generation: 0 };

    beginTrackedSubmit(trackerF2, pendingF2, 1, 1, 0);
    beginTrackedSubmit(trackerF2, pendingF2, 2, 1, 0);
    trackerF2.inFlight -= 1;
    const depsF2 = {
      tracker: trackerF2,
      meta: metaF2,
      pendingSubmitRef: pendingF2,
      authServerRef: authServerF2,
      submittedRef: submittedF2,
      baseModelRef: baseF2,
      userEditedModelRef: editedF2,
      unsubmittedOpsRef: opsF2,
      editMaxOwnRevRef: editMaxF2,
      editSeqRef: editSeqF2,
      dirtyRef: dirtyF2,
      onFloorRev: () => {},
      setDataModel: (m: Record<string, unknown>) => {
        renderedF2 = m;
      },
      persistDraftAt: (rev: number, model: Record<string, unknown>, baseOverride?: Record<string, unknown>) => {
        const makeDraftPayload = surfaceMod.draftPayload as (
          sid: string,
          r: number,
          gen: number,
          m: Record<string, unknown>,
          b: Record<string, unknown>
        ) => { dataModel: Record<string, unknown> };
        const p = makeDraftPayload('surf-f2', rev, 0, model, baseOverride ?? baseF2.current);
        draftMod.writeLocalA2uiDraft('sess-f2', 'surf-f2', rev, model, 0);
        persistedPutsF2.push({ rev, model, patch: p.dataModel });
      }
    };
    settleTrackedPostSuccess(
      depsF2,
      { status: 'pending', note: 'sub1' },
      { dataRevision: 2, generation: 0, dataModel: { status: 'pending', note: 'sub1' } }
    );

    // User edits ONLY /note while POST #2 (rev 3) is still in flight
    editSeqF2.current += 1;
    dirtyF2.current = true;
    opsF2.current = recordDraftPointerOp(opsF2.current, '/note', 'rebased-note');
    editMaxF2.current = computeEditMaxOwnRev(trackerF2.settledRev, pendingF2.current, 0);
    editedF2.current = { status: 'pending', note: 'rebased-note' };

    trackerF2.inFlight -= 1;
    pendingF2.current = null;
    settleTrackedPostSuccess(
      depsF2,
      { status: 'approved', note: 'sub2' },
      {
        dataRevision: 3,
        generation: 0,
        dataModel: { status: 'approved', note: 'sub2' },
        latestSurface: { dataRevision: 3, generation: 0, dataModel: { status: 'approved', note: 'sub2' } }
      }
    );

    assert.deepEqual(renderedF2, { status: 'approved', note: 'rebased-note' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-f2', 'surf-f2'), {
      dataRevision: 3,
      dataModel: { status: 'approved', note: 'rebased-note' }
    });
    assert.equal(persistedPutsF2.length, 1);
    assert.deepEqual(persistedPutsF2[0]?.patch, { note: 'rebased-note' });

    // Ordering G (Full syncSurfaceFrame React effect lifecycle):
    // 1) Mount / Page refresh at rev 0, rev 1, and rev 2 (history rev 1 + GET /draft fetchedSurface rev 2) MUST restore localStorage draft without deleting it!
    // 2) Post-settle re-render triggered by setFetchedSurface(rev 3) after Ordering F2 MUST keep the rebased rev 3 draft!
    // 3) Assistant rev 4 push via syncSurfaceFrame supersedes rev 3 draft and prunes <= 3 from localStorage!
    const syncSurfaceFrame = surfaceMod.syncSurfaceFrame as (deps: {
      sessionId: string;
      state: {
        surfaceId: string;
        catalogId: string;
        components: Map<string, unknown>;
        dataModel: Record<string, unknown>;
        dataRevision: number;
        generation?: number;
      };
      activeServerDraft: { dataRevision: number; generation?: number; dataModel: Record<string, unknown> } | undefined;
      fetchedSurface: { dataRevision: number; generation: number; dataModel: Record<string, unknown> } | undefined;
      tracker: ReturnType<typeof createDraftTracker>;
      pendingSubmitRef: { current: { seqAtSubmit: number; targetRev: number; gen: number } | null };
      submittedRef: { current: { rev: number; gen: number; model: Record<string, unknown> } | null };
      baseModelRef: { current: Record<string, unknown> };
      userEditedModelRef: { current: Record<string, unknown> };
      unsubmittedOpsRef: { current: Array<{ path: string; value: unknown }> };
      editMaxOwnRevRef: { current: number };
      editSeqRef: { current: number };
      dirtyRef: { current: boolean };
      setDataModel: (m: Record<string, unknown>) => void;
    }) => void;

    // G1: Page refresh at rev 1 restores localStorage rev 1 draft
    draftMod.writeLocalA2uiDraft('sess-g1', 'surf-g1', 1, { title: 'saved-before-refresh' }, 0);
    let renderedG1: Record<string, unknown> = {};
    syncSurfaceFrame({
      sessionId: 'sess-g1',
      state: { surfaceId: 'surf-g1', catalogId: 'cat', components: new Map(), dataModel: { title: 'server-v1' }, dataRevision: 1 },
      activeServerDraft: undefined,
      fetchedSurface: undefined,
      tracker: createDraftTracker(1),
      pendingSubmitRef: { current: null },
      submittedRef: { current: null },
      baseModelRef: { current: { title: 'server-v1' } },
      userEditedModelRef: { current: { title: 'server-v1' } },
      unsubmittedOpsRef: { current: [] },
      editMaxOwnRevRef: { current: 1 },
      editSeqRef: { current: 0 },
      dirtyRef: { current: false },
      setDataModel: (m) => {
        renderedG1 = m;
      }
    });
    assert.deepEqual(renderedG1, { title: 'saved-before-refresh' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-g1', 'surf-g1'), {
      dataRevision: 1,
      dataModel: { title: 'saved-before-refresh' }
    });

    // G2: Page refresh after an earlier action committed rev 2 (history state.dataRevision is still 1, then GET /draft hydrates fetchedSurface rev 2)
    draftMod.writeLocalA2uiDraft('sess-g2', 'surf-g2', 2, { title: 'rev2-draft-before-refresh' }, 0);
    let renderedG2: Record<string, unknown> = {};
    const trackerG2 = createDraftTracker(1);
    const frameBaseG2 = {
      sessionId: 'sess-g2',
      state: { surfaceId: 'surf-g2', catalogId: 'cat', components: new Map(), dataModel: { title: 'history-v1' }, dataRevision: 1 },
      activeServerDraft: undefined,
      tracker: trackerG2,
      pendingSubmitRef: { current: null },
      submittedRef: { current: null },
      baseModelRef: { current: { title: 'history-v1' } },
      userEditedModelRef: { current: { title: 'history-v1' } },
      unsubmittedOpsRef: { current: [] },
      editMaxOwnRevRef: { current: 1 },
      editSeqRef: { current: 0 },
      dirtyRef: { current: false },
      setDataModel: (m: Record<string, unknown>) => {
        renderedG2 = m;
      }
    };
    // Initial mount effect before GET /draft resolves
    syncSurfaceFrame({ ...frameBaseG2, fetchedSurface: undefined });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-g2', 'surf-g2'), {
      dataRevision: 2,
      dataModel: { title: 'rev2-draft-before-refresh' }
    });
    // GET /draft resolves with remote.surface at rev 2
    advanceSettledFloor(trackerG2, 2);
    syncSurfaceFrame({
      ...frameBaseG2,
      fetchedSurface: { dataRevision: 2, generation: 0, dataModel: { title: 'committed-v2' } }
    });
    assert.deepEqual(renderedG2, { title: 'rev2-draft-before-refresh' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-g2', 'surf-g2'), {
      dataRevision: 2,
      dataModel: { title: 'rev2-draft-before-refresh' }
    });

    // G3: Post-settle re-render after Ordering F2 (setFetchedSurface(rev 3) triggers syncSurfaceFrame with pendingSubmitRef.current === null)
    syncSurfaceFrame({
      sessionId: 'sess-f2',
      state: { surfaceId: 'surf-f2', catalogId: 'cat', components: new Map(), dataModel: { status: 'pending', note: 'init' }, dataRevision: 1 },
      activeServerDraft: undefined,
      fetchedSurface: { dataRevision: 3, generation: 0, dataModel: { status: 'approved', note: 'sub2' } },
      tracker: trackerF2,
      pendingSubmitRef: pendingF2,
      submittedRef: submittedF2,
      baseModelRef: baseF2,
      userEditedModelRef: editedF2,
      unsubmittedOpsRef: opsF2,
      editMaxOwnRevRef: editMaxF2,
      editSeqRef: editSeqF2,
      dirtyRef: dirtyF2,
      setDataModel: (m) => {
        renderedF2 = m;
      }
    });
    assert.deepEqual(renderedF2, { status: 'approved', note: 'rebased-note' });
    assert.equal(dirtyF2.current, true);
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-f2', 'surf-f2'), {
      dataRevision: 3,
      dataModel: { status: 'approved', note: 'rebased-note' }
    });

    // G4: Assistant subsequently pushes rev 4 via SSE -> syncSurfaceFrame supersedes rev 3 draft and prunes localStorage!
    syncSurfaceFrame({
      sessionId: 'sess-f2',
      state: { surfaceId: 'surf-f2', catalogId: 'cat', components: new Map(), dataModel: { status: 'closed', note: 'assistant-v4' }, dataRevision: 4 },
      activeServerDraft: undefined,
      fetchedSurface: { dataRevision: 3, generation: 0, dataModel: { status: 'approved', note: 'sub2' } },
      tracker: trackerF2,
      pendingSubmitRef: pendingF2,
      submittedRef: submittedF2,
      baseModelRef: baseF2,
      userEditedModelRef: editedF2,
      unsubmittedOpsRef: opsF2,
      editMaxOwnRevRef: editMaxF2,
      editSeqRef: editSeqF2,
      dirtyRef: dirtyF2,
      setDataModel: (m) => {
        renderedF2 = m;
      }
    });
    assert.deepEqual(renderedF2, { status: 'closed', note: 'assistant-v4' });
    assert.equal(dirtyF2.current, false);
    assert.equal(draftMod.readLocalA2uiDraft('sess-f2', 'surf-f2'), undefined);

    // Ordering H (Real useSurfaceDraft hook in exact React render-then-useEffect lifecycle order):
    // H1 (D1): User edits at rev 1 (no submit), then assistant pushes rev 2 -> rev 2 MUST win over stale rev 1 draft!
    // H2 (D2): Multi-field hydrated draft { a: 'draft-a', b: 'draft-b' } -> user edits only /b -> same-rev re-render MUST preserve both /a and /b!
    // H3 (D3): Action POST submitted at rev 1 fails AFTER assistant pushed rev 2 -> late failure MUST NOT resurrect rev 1 draft onto rev 2!
    // H4 (D4): Direct client overlay helpers cap untrusted huge $a2uiArray lengths without OOM.
    function mountUseSurfaceDraftHarness() {
      const cells: unknown[] = [];
      const effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = [];
      let cursor = 0;
      let pendingEffects: Array<() => void> = [];
      let latestProps: {
        state: {
          surfaceId: string;
          catalogId: string;
          components: Map<string, unknown>;
          dataModel: Record<string, unknown>;
          dataRevision: number;
          assistantRevision?: number;
          generation?: number;
        };
        sessionId: string;
        serverDraft?: { dataRevision: number; generation?: number; dataModel: Record<string, unknown> };
      } | null = null;
      let latestResult: {
        dataModel: Record<string, unknown>;
        baseModelRef: { current: Record<string, unknown> };
        setAt: (p: string, v: unknown) => void;
        submitAction: (payload: Record<string, unknown>, snap: Record<string, unknown>) => Promise<void>;
      } | null = null;
      let inCycle = false;
      let needsRerender = false;

      const depsChanged = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined) => {
        if (!prev || !next || prev.length !== next.length) return true;
        return next.some((item, idx) => !Object.is(item, prev[idx]));
      };

      const fakeReact = {
        ...React,
        useState(init: unknown) {
          const idx = cursor++;
          if (!(idx in cells)) {
            cells[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
          }
          const setState = (updater: unknown) => {
            const next = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(cells[idx]) : updater;
            if (!Object.is(next, cells[idx])) {
              cells[idx] = next;
              if (inCycle) needsRerender = true;
              else if (latestProps) runRender(latestProps);
            }
          };
          return [cells[idx], setState];
        },
        useRef(init: unknown) {
          const idx = cursor++;
          if (!(idx in cells)) cells[idx] = { current: init };
          return cells[idx];
        },
        useCallback(fn: unknown, deps?: readonly unknown[]) {
          const idx = cursor++;
          const prev = cells[idx] as { fn: unknown; deps?: readonly unknown[] } | undefined;
          if (!prev || depsChanged(prev.deps, deps)) cells[idx] = { fn, deps };
          return (cells[idx] as { fn: unknown }).fn;
        },
        useMemo(factory: () => unknown, deps?: readonly unknown[]) {
          const idx = cursor++;
          const prev = cells[idx] as { val: unknown; deps?: readonly unknown[] } | undefined;
          if (!prev || depsChanged(prev.deps, deps)) cells[idx] = { val: factory(), deps };
          return (cells[idx] as { val: unknown }).val;
        },
        useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
          const idx = cursor++;
          const slot = effectSlots[idx] ?? {};
          effectSlots[idx] = slot;
          if (!('deps' in slot) || depsChanged(slot.deps, deps)) {
            slot.deps = deps;
            pendingEffects.push(() => {
              slot.cleanup?.();
              const cleanup = create();
              slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
            });
          }
        }
      };

      let mockedPostAction: (sid: string, payload: Record<string, unknown>) => Promise<unknown> = async () => ({});
      const draftPuts: Array<{ sid: string; payload: Record<string, unknown> }> = [];
      const hookCache = new Map<string, Record<string, unknown>>();
      const loadHookFile = (file: string): Record<string, unknown> => {
        const hit = hookCache.get(file);
        if (hit) return hit;
        const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.CommonJS,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true
          },
          fileName: file
        }).outputText;
        const m = { exports: {} as Record<string, unknown> };
        hookCache.set(file, m.exports);
        const req = (id: string) => {
          if (id === 'react') return fakeReact;
          if (id === './actions') {
            return {
              fetchServerA2uiState: async () => undefined,
              putA2uiDraft: async (sid: string, p: Record<string, unknown>) => {
                draftPuts.push({ sid, payload: p });
              },
              postA2uiAction: (sid: string, p: Record<string, unknown>) => mockedPostAction(sid, p)
            };
          }
          const mocked = resolveMockModule(id);
          if (mocked !== undefined) return mocked;
          if (id.startsWith('@/')) return loadHookFile(resolveFile(path.join(here, '../../..', id.slice(2)), file));
          if (id.startsWith('.')) return loadHookFile(resolveFile(id, file));
          return localRequire(id);
        };
        new Function('require', 'module', 'exports', compiled)(req, m, m.exports);
        return m.exports;
      };

      const hookMod = loadHookFile(path.join(here, '../A2uiSurface.tsx'));
      const useSurfaceDraftFn = hookMod.useSurfaceDraft as (
        state: NonNullable<typeof latestProps>['state'],
        sessionId: string,
        serverDraft?: NonNullable<typeof latestProps>['serverDraft']
      ) => NonNullable<typeof latestResult>;

      function runRender(props: NonNullable<typeof latestProps>) {
        latestProps = props;
        inCycle = true;
        try {
          for (let guard = 0; guard < 12; guard += 1) {
            cursor = 0;
            pendingEffects = [];
            needsRerender = false;
            latestResult = useSurfaceDraftFn(props.state, props.sessionId, props.serverDraft);
            const effects = pendingEffects.slice();
            pendingEffects = [];
            for (const run of effects) run();
            if (!needsRerender) break;
          }
        } finally {
          inCycle = false;
        }
        return latestResult!;
      }

      return {
        render: runRender,
        current: () => latestResult!,
        draftPuts,
        setPostAction: (fn: typeof mockedPostAction) => {
          mockedPostAction = fn;
        },
        unmount: () => {
          for (const slot of effectSlots) slot?.cleanup?.();
        }
      };
    }

    // H1 (D1): Render at rev 1 -> user edits /title -> assistant pushes rev 2 -> rev 2 wins in real React render-then-effect order!
    const h1 = mountUseSurfaceDraftHarness();
    h1.render({
      sessionId: 'sess-h1',
      state: { surfaceId: 'surf-h1', catalogId: 'cat', components: new Map(), dataModel: { title: 'rev1' }, dataRevision: 1 },
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    h1.current().setAt('/title', 'user-rev1-edit');
    assert.deepEqual(h1.current().dataModel, { title: 'user-rev1-edit' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-h1', 'surf-h1')?.dataRevision, 1);

    h1.render({
      sessionId: 'sess-h1',
      state: { surfaceId: 'surf-h1', catalogId: 'cat', components: new Map(), dataModel: { title: 'assistant-rev2' }, dataRevision: 2 },
      serverDraft: { dataRevision: 1, dataModel: { title: 'user-rev1-edit' } }
    });
    assert.deepEqual(h1.current().dataModel, { title: 'assistant-rev2' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-h1', 'surf-h1'), undefined);
    h1.unmount();

    // H2 (D2): Hydrate 2-field draft { a: 'draft-a', b: 'draft-b' } over server { a: 'srv-a', b: 'srv-b' } -> edit ONLY /b -> same-rev re-render keeps BOTH /a and /b!
    const h2 = mountUseSurfaceDraftHarness();
    h2.render({
      sessionId: 'sess-h2',
      state: {
        surfaceId: 'surf-h2',
        catalogId: 'cat',
        components: new Map(),
        dataModel: { a: 'srv-a', b: 'srv-b', c: 'srv-c' },
        dataRevision: 1
      },
      serverDraft: { dataRevision: 1, dataModel: { a: 'draft-a', b: 'draft-b' } }
    });
    assert.deepEqual(h2.current().dataModel, { a: 'draft-a', b: 'draft-b', c: 'srv-c' });
    h2.current().setAt('/b', 'draft-b2');
    assert.deepEqual(h2.current().dataModel, { a: 'draft-a', b: 'draft-b2', c: 'srv-c' });

    // Same-revision re-render with fresh dataModel object reference
    h2.render({
      sessionId: 'sess-h2',
      state: {
        surfaceId: 'surf-h2',
        catalogId: 'cat',
        components: new Map(),
        dataModel: { a: 'srv-a', b: 'srv-b', c: 'srv-c' },
        dataRevision: 1
      },
      serverDraft: { dataRevision: 1, dataModel: { a: 'draft-a', b: 'draft-b' } }
    });
    assert.deepEqual(h2.current().dataModel, { a: 'draft-a', b: 'draft-b2', c: 'srv-c' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-h2', 'surf-h2')?.dataModel, {
      a: 'draft-a',
      b: 'draft-b2',
      c: 'srv-c'
    });
    h2.unmount();

    // H3 (D3): Submit at rev 1 hangs -> assistant pushes rev 2 -> rev 1 POST rejects -> rev 2 MUST stay intact without writing a rev 2 draft!
    const h3 = mountUseSurfaceDraftHarness();
    let rejectRev1Post: ((err: Error) => void) | undefined;
    h3.setPostAction(
      () =>
        new Promise((_resolve, reject) => {
          rejectRev1Post = reject;
        })
    );
    h3.render({
      sessionId: 'sess-h3',
      state: { surfaceId: 'surf-h3', catalogId: 'cat', components: new Map(), dataModel: { title: 'srv-rev1' }, dataRevision: 1 },
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    h3.current().setAt('/title', 'submitting-rev1');
    const pendingFailSubmit = h3.current().submitAction(
      { surfaceId: 'surf-h3', name: 'save', context: {}, formState: { title: 'submitting-rev1' } },
      h3.current().dataModel
    );
    for (let tick = 0; tick < 5 && !rejectRev1Post; tick += 1) {
      await Promise.resolve();
    }
    assert.equal(typeof rejectRev1Post, 'function');

    // Assistant pushes rev 2 while rev 1 POST is still in flight
    h3.render({
      sessionId: 'sess-h3',
      state: { surfaceId: 'surf-h3', catalogId: 'cat', components: new Map(), dataModel: { title: 'assistant-rev2' }, dataRevision: 2 },
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    assert.deepEqual(h3.current().dataModel, { title: 'assistant-rev2' });

    // Now the stale rev 1 POST fails
    rejectRev1Post!(new Error('network failure on rev 1 submit'));
    await pendingFailSubmit;
    assert.deepEqual(h3.current().dataModel, { title: 'assistant-rev2' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-h3', 'surf-h3'), undefined);
    h3.unmount();

    // H4 (D4): Client helpers clamp untrusted huge $a2uiArray lengths without OOM
    const clampedClientDraft = draftMod.resolveSurfaceDataModel(
      { items: ['seed'] },
      1,
      { dataRevision: 1, dataModel: { items: { $a2uiArray: { length: 100_000_000, '0': 'safe' } } } }
    );
    assert.ok((clampedClientDraft.items as unknown[]).length < 100);
    assert.equal((clampedClientDraft.items as unknown[])[0], 'safe');
    const displayFullMod = loadFile(path.join(here, '../../../lib/a2ui-action-display.ts')) as {
      overlayA2uiRecords: (b: Record<string, unknown>, p: Record<string, unknown>) => Record<string, unknown>;
    };
    const clampedOverlay = displayFullMod.overlayA2uiRecords(
      { items: ['seed'] },
      { items: { $a2uiArray: { length: 100_000_000, '0': 'safe' } } }
    );
    assert.ok((clampedOverlay.items as unknown[]).length < 100);
    assert.equal((clampedOverlay.items as unknown[])[0], 'safe');

    // H5 (Concurrent double-submit D3): Edit + submit TWICE at rev 1, assistant pushes rev 2, then BOTH POSTs fail (in #1->#2 and #2->#1 orders):
    // Neither failure may restore rev 1 snapshots, write rev 2 localStorage draft, or schedule rev 2 PUT!
    for (const reverseFailOrder of [false, true]) {
      const h5 = mountUseSurfaceDraftHarness();
      const sid5 = reverseFailOrder ? 'sess-h5b' : 'sess-h5a';
      const rejects5: Array<(err: Error) => void> = [];
      h5.setPostAction(
        () =>
          new Promise((_resolve, reject) => {
            rejects5.push(reject);
          })
      );
      h5.render({
        sessionId: sid5,
        state: { surfaceId: 'surf-h5', catalogId: 'cat', components: new Map(), dataModel: { title: 'srv-v1' }, dataRevision: 1 },
        serverDraft: { dataRevision: 1, dataModel: {} }
      });
      h5.current().setAt('/title', 'rev1-sub1');
      const p5a = h5.current().submitAction(
        { surfaceId: 'surf-h5', name: 'save', context: {}, formState: { title: 'rev1-sub1' } },
        h5.current().dataModel
      );
      h5.current().setAt('/title', 'rev1-sub2');
      const p5b = h5.current().submitAction(
        { surfaceId: 'surf-h5', name: 'save', context: {}, formState: { title: 'rev1-sub2' } },
        h5.current().dataModel
      );
      for (let tick = 0; tick < 8 && rejects5.length < 2; tick += 1) {
        await Promise.resolve();
      }
      assert.equal(rejects5.length, 2);

      // Assistant pushes rev 2 while both rev 1 submits are in flight
      h5.render({
        sessionId: sid5,
        state: { surfaceId: 'surf-h5', catalogId: 'cat', components: new Map(), dataModel: { title: 'assistant-v2' }, dataRevision: 2 },
        serverDraft: { dataRevision: 1, dataModel: {} }
      });
      assert.deepEqual(h5.current().dataModel, { title: 'assistant-v2' });

      if (reverseFailOrder) {
        rejects5[1]!(new Error('fail #2 first'));
        await p5b;
        rejects5[0]!(new Error('fail #1 second'));
        await p5a;
      } else {
        rejects5[0]!(new Error('fail #1 first'));
        await p5a;
        rejects5[1]!(new Error('fail #2 second'));
        await p5b;
      }
      assert.deepEqual(h5.current().dataModel, { title: 'assistant-v2' });
      assert.equal(draftMod.readLocalA2uiDraft(sid5, 'surf-h5'), undefined);
      h5.unmount();
      assert.equal(h5.draftPuts.length, 0);
    }

    // H6: Edit + submit TWICE at rev 1 where #1 SUCCEEDS at rev 2 and #2 FAILS (no external rev 3) -> #2's diff IS preserved on rev 2!
    const h6 = mountUseSurfaceDraftHarness();
    const handlers6: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    h6.setPostAction(
      () =>
        new Promise((resolve, reject) => {
          handlers6.push({ resolve, reject });
        })
    );
    h6.render({
      sessionId: 'sess-h6',
      state: { surfaceId: 'surf-h6', catalogId: 'cat', components: new Map(), dataModel: { a: 'v1', b: 'v1' }, dataRevision: 1 },
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    h6.current().setAt('/a', 'sub1-a');
    const p6a = h6.current().submitAction(
      { surfaceId: 'surf-h6', name: 'save', context: {}, formState: { a: 'sub1-a' } },
      h6.current().dataModel
    );
    h6.current().setAt('/b', 'sub2-b');
    const p6b = h6.current().submitAction(
      { surfaceId: 'surf-h6', name: 'save', context: {}, formState: { a: 'sub1-a', b: 'sub2-b' } },
      h6.current().dataModel
    );
    for (let tick = 0; tick < 8 && handlers6.length < 2; tick += 1) {
      await Promise.resolve();
    }
    assert.equal(handlers6.length, 2);
    handlers6[0]!.resolve({
      dataRevision: 2,
      generation: 0,
      dataModel: { a: 'sub1-a', b: 'v1' },
      latestSurface: { dataRevision: 2, generation: 0, dataModel: { a: 'sub1-a', b: 'v1' } }
    });
    await p6a;
    handlers6[1]!.reject(new Error('second submit failed'));
    await p6b;
    assert.deepEqual(h6.current().dataModel, { a: 'sub1-a', b: 'sub2-b' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-h6', 'surf-h6'), {
      dataRevision: 2,
      dataModel: { a: 'sub1-a', b: 'sub2-b' }
    });
    h6.unmount();

    // H7 (Finding 1): #1 edits a, #2 edits b at rev 1; #1 commits rev 2 on server and client receives session update FIRST,
    // then #2 fails, and finally #1's HTTP response returns -> b MUST remain in UI, localStorage (rev 2), and PUT /draft!
    const h7 = mountUseSurfaceDraftHarness();
    const handlers7: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    h7.setPostAction(
      () =>
        new Promise((resolve, reject) => {
          handlers7.push({ resolve, reject });
        })
    );
    const initialFolded7 = buildSurfaceContext([
      {
        role: 'tool',
        parts: [
          {
            type: 'surface_update',
            surfaceId: 'surf-h7',
            messages: [
              { version: 'v0.9', createSurface: { surfaceId: 'surf-h7', catalogId: 'cat', sendDataModel: true } },
              { version: 'v0.9', updateDataModel: { surfaceId: 'surf-h7', value: { a: 'v1', b: 'v1' } } }
            ]
          }
        ]
      }
    ]).states.get('surf-h7')!;
    assert.equal(initialFolded7.dataRevision, 1);
    assert.equal(initialFolded7.assistantRevision, 1);
    h7.render({ sessionId: 'sess-h7', state: initialFolded7, serverDraft: { dataRevision: 1, dataModel: {} } });
    h7.current().setAt('/a', 'sub1-a');
    const p7a = h7.current().submitAction(
      { surfaceId: 'surf-h7', name: 'save', context: {}, formState: { a: 'sub1-a' } },
      h7.current().dataModel
    );
    h7.current().setAt('/b', 'sub2-b');
    const p7b = h7.current().submitAction(
      { surfaceId: 'surf-h7', name: 'save', context: {}, formState: { a: 'sub1-a', b: 'sub2-b' } },
      h7.current().dataModel
    );
    for (let tick = 0; tick < 8 && handlers7.length < 2; tick += 1) {
      await Promise.resolve();
    }
    // Session update arrives with #1's [a2ui:action save] committed at rev 2 (assistantRevision stays 1!) before HTTP callbacks
    const sessionAfterSub1 = buildSurfaceContext([
      {
        role: 'tool',
        parts: [
          {
            type: 'surface_update',
            surfaceId: 'surf-h7',
            messages: [
              { version: 'v0.9', createSurface: { surfaceId: 'surf-h7', catalogId: 'cat', sendDataModel: true } },
              { version: 'v0.9', updateDataModel: { surfaceId: 'surf-h7', value: { a: 'v1', b: 'v1' } } }
            ]
          }
        ]
      },
      {
        role: 'user',
        parts: [{ type: 'text', text: `[a2ui:action save] ${JSON.stringify({ surfaceId: 'surf-h7', name: 'save', context: {}, formState: { a: 'sub1-a' } })}` }]
      }
    ]).states.get('surf-h7')!;
    assert.equal(sessionAfterSub1.dataRevision, 2);
    assert.equal(sessionAfterSub1.assistantRevision, 1);
    h7.render({ sessionId: 'sess-h7', state: sessionAfterSub1, serverDraft: { dataRevision: 1, dataModel: {} } });

    // #2 fails BEFORE #1's HTTP response arrives
    handlers7[1]!.reject(new Error('second submit failed while #1 still in flight'));
    await p7b;
    assert.deepEqual(h7.current().dataModel, { a: 'sub1-a', b: 'sub2-b' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-h7', 'surf-h7'), {
      dataRevision: 2,
      dataModel: { a: 'sub1-a', b: 'sub2-b' }
    });

    // Now #1's HTTP response returns
    handlers7[0]!.resolve({
      dataRevision: 2,
      assistantRevision: 1,
      generation: 0,
      dataModel: { a: 'sub1-a', b: 'v1' },
      latestSurface: { dataRevision: 2, assistantRevision: 1, generation: 0, dataModel: { a: 'sub1-a', b: 'v1' } }
    });
    await p7a;
    assert.deepEqual(h7.current().dataModel, { a: 'sub1-a', b: 'sub2-b' });
    assert.deepEqual(draftMod.readLocalA2uiDraft('sess-h7', 'surf-h7'), {
      dataRevision: 2,
      dataModel: { a: 'sub1-a', b: 'sub2-b' }
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(h7.draftPuts.length, 1);
    assert.equal(h7.draftPuts[0]?.payload.dataRevision, 2);
    assert.deepEqual(h7.draftPuts[0]?.payload.dataModel, { b: 'sub2-b' });
    h7.unmount();

    // H8 (Finding 2): Both submits start at rev 1, #2 fails first, assistant pushes rev 2 while #1 is still hanging,
    // then user refreshes before #1 returns -> old fields MUST NOT be written to rev 2 localStorage or restored on refresh!
    const h8 = mountUseSurfaceDraftHarness();
    const handlers8: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
    h8.setPostAction(
      () =>
        new Promise((resolve, reject) => {
          handlers8.push({ resolve, reject });
        })
    );
    h8.render({
      sessionId: 'sess-h8',
      state: { surfaceId: 'surf-h8', catalogId: 'cat', components: new Map(), dataModel: { a: 'v1', b: 'v1' }, dataRevision: 1, assistantRevision: 1 },
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    h8.current().setAt('/a', 'old-a');
    const p8a = h8.current().submitAction(
      { surfaceId: 'surf-h8', name: 'save', context: {}, formState: { a: 'old-a' } },
      h8.current().dataModel
    );
    h8.current().setAt('/b', 'old-b');
    const p8b = h8.current().submitAction(
      { surfaceId: 'surf-h8', name: 'save', context: {}, formState: { a: 'old-a', b: 'old-b' } },
      h8.current().dataModel
    );
    for (let tick = 0; tick < 8 && handlers8.length < 2; tick += 1) {
      await Promise.resolve();
    }
    // #2 fails first at rev 1
    handlers8[1]!.reject(new Error('#2 fails first'));
    await p8b;
    // Assistant pushes rev 2 while #1 is still in flight
    const assistantRev2State = {
      surfaceId: 'surf-h8',
      catalogId: 'cat',
      components: new Map(),
      dataModel: { a: 'assistant-a2', b: 'assistant-b2' },
      dataRevision: 2,
      assistantRevision: 2
    };
    h8.render({
      sessionId: 'sess-h8',
      state: assistantRev2State,
      serverDraft: { dataRevision: 1, dataModel: {} }
    });
    assert.deepEqual(h8.current().dataModel, { a: 'assistant-a2', b: 'assistant-b2' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-h8', 'surf-h8'), undefined);

    // Simulate page refresh (unmount old instance while #1 is still hanging; mount fresh instance at rev 2)
    h8.unmount();
    const h8Refreshed = mountUseSurfaceDraftHarness();
    h8Refreshed.render({
      sessionId: 'sess-h8',
      state: assistantRev2State,
      serverDraft: { dataRevision: 2, dataModel: {} }
    });
    assert.deepEqual(h8Refreshed.current().dataModel, { a: 'assistant-a2', b: 'assistant-b2' });
    handlers8[0]!.reject(new Error('late #1 failure on unmounted instance'));
    await p8a;
    assert.deepEqual(h8Refreshed.current().dataModel, { a: 'assistant-a2', b: 'assistant-b2' });
    assert.equal(draftMod.readLocalA2uiDraft('sess-h8', 'surf-h8'), undefined);
    h8Refreshed.unmount();

    // H9 (Finding 3): Edit ONCE at rev 1, click Submit TWICE with no edit between clicks, both fail in either order ->
    // MUST restore local draft AND send debounced PUT /a2ui/draft at rev 1!
    for (const reverseOrder9 of [false, true]) {
      const h9 = mountUseSurfaceDraftHarness();
      const sid9 = reverseOrder9 ? 'sess-h9b' : 'sess-h9a';
      const rejects9: Array<(e: Error) => void> = [];
      h9.setPostAction(
        () =>
          new Promise((_resolve, reject) => {
            rejects9.push(reject);
          })
      );
      h9.render({
        sessionId: sid9,
        state: { surfaceId: 'surf-h9', catalogId: 'cat', components: new Map(), dataModel: { note: 'srv' }, dataRevision: 1, assistantRevision: 1 },
        serverDraft: { dataRevision: 1, dataModel: {} }
      });
      h9.current().setAt('/note', 'edited-once');
      const snap9 = h9.current().dataModel;
      const p9a = h9.current().submitAction({ surfaceId: 'surf-h9', name: 'save', context: {}, formState: { note: 'edited-once' } }, snap9);
      const p9b = h9.current().submitAction({ surfaceId: 'surf-h9', name: 'save', context: {}, formState: { note: 'edited-once' } }, snap9);
      for (let tick = 0; tick < 8 && rejects9.length < 2; tick += 1) {
        await Promise.resolve();
      }
      if (reverseOrder9) {
        rejects9[1]!(new Error('fail #2'));
        await p9b;
        rejects9[0]!(new Error('fail #1'));
        await p9a;
      } else {
        rejects9[0]!(new Error('fail #1'));
        await p9a;
        rejects9[1]!(new Error('fail #2'));
        await p9b;
      }
      assert.deepEqual(h9.current().dataModel, { note: 'edited-once' });
      assert.deepEqual(draftMod.readLocalA2uiDraft(sid9, 'surf-h9'), {
        dataRevision: 1,
        dataModel: { note: 'edited-once' }
      });
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(h9.draftPuts.length, 1);
      assert.equal(h9.draftPuts[0]?.payload.dataRevision, 1);
      assert.deepEqual(h9.draftPuts[0]?.payload.dataModel, { note: 'edited-once' });
      h9.unmount();
    }

    // H10 (Duplicate-submit one-fail-one-succeed in BOTH callback orders, including #2 fail BEFORE #1 ok):
    // Once #1 succeeds at rev 2 with the exact same snapshot, UI stays { note: 'edited-once' }, localStorage has NO draft, and NO redundant PUT is sent!
    for (const failSecondFirst of [true, false]) {
      const h10 = mountUseSurfaceDraftHarness();
      const sid10 = failSecondFirst ? 'sess-h10a' : 'sess-h10b';
      const handlers10: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
      h10.setPostAction(
        () =>
          new Promise((resolve, reject) => {
            handlers10.push({ resolve, reject });
          })
      );
      h10.render({
        sessionId: sid10,
        state: { surfaceId: 'surf-h10', catalogId: 'cat', components: new Map(), dataModel: { note: 'srv' }, dataRevision: 1, assistantRevision: 1 },
        serverDraft: { dataRevision: 1, dataModel: {} }
      });
      h10.current().setAt('/note', 'edited-once');
      const snap10 = h10.current().dataModel;
      const p10a = h10.current().submitAction({ surfaceId: 'surf-h10', name: 'save', context: {}, formState: { note: 'edited-once' } }, snap10);
      const p10b = h10.current().submitAction({ surfaceId: 'surf-h10', name: 'save', context: {}, formState: { note: 'edited-once' } }, snap10);
      for (let tick = 0; tick < 8 && handlers10.length < 2; tick += 1) {
        await Promise.resolve();
      }
      if (failSecondFirst) {
        handlers10[1]!.reject(new Error('duplicate #2 fails before #1 response'));
        await p10b;
        handlers10[0]!.resolve({
          dataRevision: 2,
          assistantRevision: 1,
          generation: 0,
          dataModel: { note: 'edited-once' },
          latestSurface: { dataRevision: 2, assistantRevision: 1, generation: 0, dataModel: { note: 'edited-once' } }
        });
        await p10a;
      } else {
        handlers10[0]!.resolve({
          dataRevision: 2,
          assistantRevision: 1,
          generation: 0,
          dataModel: { note: 'edited-once' },
          latestSurface: { dataRevision: 2, assistantRevision: 1, generation: 0, dataModel: { note: 'edited-once' } }
        });
        await p10a;
        handlers10[1]!.reject(new Error('duplicate #2 fails after #1 response'));
        await p10b;
      }
      assert.deepEqual(h10.current().dataModel, { note: 'edited-once' });
      assert.equal(draftMod.readLocalA2uiDraft(sid10, 'surf-h10'), undefined);
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(h10.draftPuts.length, 0);
      h10.unmount();
    }
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('TodoEditable 与 ApprovalRequest 传递可读按钮 label，Table/Chart 单元格支持 { path }，且根数组 dataModel ([1,2,3]) 全链路渲染一致 [AC:a2ui-drafts-snapshots-charts#AC-2] [AC:a2ui-drafts-snapshots-charts#AC-4]', () => {
  const agentNativeMod = loadFile(path.join(here, 'agent-native.tsx')) as {
    AGENT_NATIVE_RENDERERS: Record<
      string,
      (props: {
        component: Record<string, unknown>;
        evalProp: (v: unknown) => unknown;
        evalText: (v: unknown) => string;
        setAt: (p: string, v: unknown) => void;
        dispatchAction: (name: string, context?: Record<string, unknown>, label?: string) => void;
        renderChild: (id: string) => React.ReactNode;
        renderChildren: () => React.ReactNode;
      }) => React.ReactElement
    >;
  };
  const tableMod = loadFile(path.join(here, 'table-card.tsx')) as {
    Table: (props: {
      component: Record<string, unknown>;
      evalProp: (v: unknown) => unknown;
      evalText: (v: unknown) => string;
      setAt: (p: string, v: unknown) => void;
      dispatchAction: (name: string, context?: Record<string, unknown>, label?: string) => void;
      renderChild: (id: string) => React.ReactNode;
      renderChildren: () => React.ReactNode;
    }) => React.ReactElement;
  };
  const chartMod = loadFile(path.join(here, 'chart-card.tsx')) as {
    ChartCard: (props: {
      component: Record<string, unknown>;
      evalProp: (v: unknown) => unknown;
      evalText: (v: unknown) => string;
      setAt: (p: string, v: unknown) => void;
      dispatchAction: (name: string, context?: Record<string, unknown>, label?: string) => void;
      renderChild: (id: string) => React.ReactNode;
      renderChildren: () => React.ReactNode;
    }) => React.ReactElement;
  };
  const actionDisplayMod = loadFile(path.join(here, '../../../lib/a2ui-action-display.ts')) as {
    parseA2uiActionBubble: (text: string) => { actionName: string; label?: string } | null;
    overlayA2uiRecords: (
      base: Record<string, unknown> | unknown[],
      patch: Record<string, unknown>
    ) => unknown;
  };
  const actionsMod = loadFile(path.join(here, '../actions.ts')) as {
    extractPostResult: (data: unknown, surfaceId: string) => { dataModel?: unknown };
  };
  const draftMod = loadFile(path.join(here, '../draft-storage.ts')) as {
    resolveSurfaceDataModel: (
      base: Record<string, unknown> | unknown[],
      rev: number,
      local?: { dataRevision: number; dataModel: Record<string, unknown> }
    ) => unknown;
    boundClientFormState: (
      cur: Record<string, unknown> | unknown[],
      maxBytes?: number,
      base?: Record<string, unknown> | unknown[]
    ) => Record<string, unknown>;
  };
  const bindingsMod = loadFile(path.join(here, '../bindings.ts')) as {
    setAtPointer: (model: unknown, pointer: string, value: unknown) => unknown;
  };
  const foldMod = loadFile(path.join(here, '../fold.ts')) as {
    foldA2uiMessages: (msgs: unknown[]) => Map<string, { dataModel: unknown }>;
  };

  // 1. F1: TodoEditable & ApprovalRequest pass localized readable label to dispatchAction
  pack = zh;
  opened.length = 0;
  const todoModel = { todos: [{ content: '核对线索', status: 'pending' }] };
  const dispatched: Array<{ name: string; context?: Record<string, unknown>; label?: string }> = [];
  const TodoEditable = agentNativeMod.AGENT_NATIVE_RENDERERS.TodoEditable!;
  renderToStaticMarkup(
    React.createElement(TodoEditable, {
      component: { id: 'todo', component: 'TodoEditable' },
      evalProp: (v) => evalDynamic(v, todoModel),
      evalText: (v) => evalDynamicString(v, todoModel),
      setAt: () => {},
      dispatchAction: (name, context, label) => dispatched.push({ name, context, label }),
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  const saveBtn = opened.find((item) => item.type === 'button');
  assert.ok(saveBtn);
  saveBtn.props.onClick();
  assert.equal(dispatched[0]?.name, 'todo.save');
  assert.equal(dispatched[0]?.label, '保存');
  const wireTodo = `[a2ui:action todo.save] ${JSON.stringify({
    surfaceId: 's-todo',
    name: 'todo.save',
    label: dispatched[0]?.label,
    context: {}
  })}`;
  assert.equal(actionDisplayMod.parseA2uiActionBubble(wireTodo)?.label, '保存');

  opened.length = 0;
  dispatched.length = 0;
  const ApprovalRequest = agentNativeMod.AGENT_NATIVE_RENDERERS.ApprovalRequest!;
  renderToStaticMarkup(
    React.createElement(ApprovalRequest, {
      component: { id: 'appr', component: 'ApprovalRequest', approvalId: '' },
      evalProp: (v) => v,
      evalText: (v) => (typeof v === 'string' ? v : ''),
      setAt: () => {},
      dispatchAction: (name, context, label) => dispatched.push({ name, context, label }),
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  const apprBtns = opened.filter((item) => item.type === 'button');
  assert.equal(apprBtns.length, 2);
  apprBtns[0]!.props.onClick();
  apprBtns[1]!.props.onClick();
  assert.equal(dispatched[0]?.label, '批准');
  assert.equal(dispatched[1]?.label, '拒绝');

  // 2. F3: Table & ChartCard resolve individual cell/field { path: '/...' } bindings
  opened.length = 0;
  dispatched.length = 0;
  const cellModel = {
    colKey: 'name',
    colLabel: '客户',
    customer: 'Ada Lovelace',
    amount: 47,
    qLabel: '2026-Q1',
    qVal: 128
  };
  const tableHtml = renderToStaticMarkup(
    React.createElement(tableMod.Table, {
      component: {
        id: 'tbl',
        component: 'Table',
        columns: [{ key: { path: '/colKey' }, label: { path: '/colLabel' } }, 'sales'],
        rows: [{ name: { path: '/customer' }, sales: { path: '/amount' } }],
        rowAction: 'customer.open'
      },
      evalProp: (v) => evalDynamic(v, cellModel),
      evalText: (v) => evalDynamicString(v, cellModel),
      setAt: () => {},
      dispatchAction: (name, context, label) => dispatched.push({ name, context, label }),
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  assert.match(tableHtml, /客户/);
  assert.match(tableHtml, /Ada Lovelace/);
  assert.doesNotMatch(tableHtml, /"path"/);
  const rowTr = opened.find((item) => item.type === 'tr' && typeof item.props.onClick === 'function');
  assert.ok(rowTr);
  rowTr.props.onClick();
  assert.deepEqual(dispatched[0]?.context, {
    rowIndex: 0,
    row: { name: 'Ada Lovelace', sales: 47 }
  });

  const boundChartHtml = renderToStaticMarkup(
    React.createElement(chartMod.ChartCard, {
      component: {
        id: 'chart',
        component: 'ChartCard',
        kind: 'bar',
        data: [{ label: { path: '/qLabel' }, value: { path: '/qVal' } }]
      },
      evalProp: (v) => evalDynamic(v, cellModel),
      evalText: (v) => evalDynamicString(v, cellModel),
      setAt: () => {},
      dispatchAction: () => {},
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  assert.match(boundChartHtml, /2026-Q1/);
  assert.match(boundChartHtml, /128/);

  // 3. F4: Root array dataModel ([1, 2, 3]) bound via data: { path: '/' } works end-to-end
  const foldedRootArr = foldMod.foldA2uiMessages([
    { version: 'v0.9', createSurface: { surfaceId: 'spark', catalogId: 'basic' } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', value: [1, 2, 3] } }
  ]);
  const rootArrModel = foldedRootArr.get('spark')?.dataModel;
  assert.deepEqual(rootArrModel, [1, 2, 3]);
  const postParsed = actionsMod.extractPostResult(
    { committedSurface: { surfaceId: 'spark', dataRevision: 2, generation: 0, dataModel: [1, 2, 3] } },
    'spark'
  );
  assert.deepEqual(postParsed.dataModel, [1, 2, 3]);
  const resolvedUnchanged = draftMod.resolveSurfaceDataModel(
    rootArrModel,
    1,
    { dataRevision: 1, dataModel: {} }
  );
  assert.deepEqual(resolvedUnchanged, [1, 2, 3]);

  const editedArr = bindingsMod.setAtPointer(rootArrModel, '/0', 9);
  assert.deepEqual(editedArr, [9, 2, 3]);
  const arrPatch = draftMod.boundClientFormState(
    editedArr,
    8192,
    rootArrModel
  );
  assert.deepEqual(
    actionDisplayMod.overlayA2uiRecords(rootArrModel, arrPatch),
    [9, 2, 3]
  );

  const rootArrChartHtml = renderToStaticMarkup(
    React.createElement(chartMod.ChartCard, {
      component: { id: 'spark-chart', component: 'ChartCard', kind: 'line', data: { path: '/' } },
      evalProp: (v) => evalDynamic(v, resolvedUnchanged),
      evalText: (v) => evalDynamicString(v, resolvedUnchanged),
      setAt: () => {},
      dispatchAction: () => {},
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  assert.match(rootArrChartHtml, /<svg/);

  // 4. Client fold /- append, numeric-key root-array patches {"1":9}, root $a2uiArray bubble formatting, and sendDataModel full snapshot
  const appendedFold = foldMod.foldA2uiMessages([
    { version: 'v0.9', createSurface: { surfaceId: 'spark', catalogId: 'basic' } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', value: [1, 2, 3] } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', path: '/-', value: 4 } }
  ]);
  assert.deepEqual(appendedFold.get('spark')?.dataModel, [1, 2, 3, 4]);

  assert.deepEqual(
    draftMod.resolveSurfaceDataModel([1, 2, 3], 1, { dataRevision: 1, dataModel: { '1': 9 } }),
    [1, 9, 3]
  );
  assert.deepEqual(actionDisplayMod.overlayA2uiRecords([1, 2, 3], { '1': 9 }), [1, 9, 3]);

  const rootEditPatch = draftMod.boundClientFormState([1, 9, 3], 8192, [1, 2, 3]);
  const rootEditWire = `[a2ui:action spark.save] ${JSON.stringify({
    surfaceId: 'spark',
    name: 'spark.save',
    label: '保存',
    context: {},
    formState: rootEditPatch
  })}`;
  const parsedRootBubble = actionDisplayMod.parseA2uiActionBubble(rootEditWire) as unknown as {
    submittedFields: Array<{ key: string; value: string }>;
  };
  assert.equal(JSON.stringify(parsedRootBubble).includes('$a2uiArray'), false);
  assert.equal(
    parsedRootBubble.submittedFields.some((f) => f.key === '[1]' && f.value === '9'),
    true
  );

  const surfaceMod = loadFile(path.join(here, '../A2uiSurface.tsx')) as {
    buildActionPayload: (
      state: {
        surfaceId: string;
        catalogId: string;
        components: Map<string, unknown>;
        dataModel: Record<string, unknown>;
        dataRevision: number;
        generation?: number;
        sendDataModel?: boolean;
      },
      baseModel: Record<string, unknown>,
      name: string,
      label: string | undefined,
      context: Record<string, unknown>,
      dataModel: Record<string, unknown>,
      baseDataRevision?: number
    ) => { baseDataRevision?: number; formState?: Record<string, unknown>; dataModel?: Record<string, unknown> };
  };
  const unchangedSendDataPayload = surfaceMod.buildActionPayload(
    {
      surfaceId: 's-full',
      catalogId: 'basic',
      components: new Map(),
      dataModel: { status: 'ready', count: 5 },
      dataRevision: 1,
      sendDataModel: true
    },
    { status: 'ready', count: 5 },
    's.submit',
    '提交',
    {},
    { status: 'ready', count: 5 }
  );
  assert.equal(unchangedSendDataPayload.baseDataRevision, 1);
  assert.equal(unchangedSendDataPayload.formState, undefined);
  assert.deepEqual(unchangedSendDataPayload.dataModel, { status: 'ready', count: 5 });

  // 5. Root/nested array pointer parity with Core: undefined splices element without hole; out-of-bounds /5 is a no-op
  const splicedAndOobFold = foldMod.foldA2uiMessages([
    { version: 'v0.9', createSurface: { surfaceId: 'spark', catalogId: 'basic' } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', value: [1, 2, 3] } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', path: '/1' } },
    { version: 'v0.9', updateDataModel: { surfaceId: 'spark', path: '/5', value: 99 } }
  ]);
  assert.deepEqual(splicedAndOobFold.get('spark')?.dataModel, [1, 3]);
  assert.equal(1 in (splicedAndOobFold.get('spark')?.dataModel as unknown[]), true);
  assert.equal((splicedAndOobFold.get('spark')?.dataModel as unknown[]).length, 2);

  // 6. Client boundClientFormState encodes unchanged scalar AND object array items as $a2uiKeep so stale array edits keep newer server elements (even when server replaced an object slot with a scalar!)
  const nestedPatch = draftMod.boundClientFormState({ items: [9, 2, 3] }, 8192, { items: [1, 2, 3] });
  assert.deepEqual(nestedPatch, { items: [9, { $a2uiKeep: 1 }, { $a2uiKeep: 1 }] });
  const nestedObjToScalarPatch = draftMod.boundClientFormState(
    { items: [9, { old: true }, 40] },
    8192,
    { items: [1, { old: true }, 40] }
  );
  assert.deepEqual(nestedObjToScalarPatch, { items: [9, { $a2uiKeep: 1 }, { $a2uiKeep: 1 }] });
  assert.deepEqual(actionDisplayMod.overlayA2uiRecords({ items: [1, 20, 40] }, nestedObjToScalarPatch), {
    items: [9, 20, 40]
  });
  const rootPatchKeep = draftMod.boundClientFormState([9, 2, 3], 8192, [1, 2, 3]);
  assert.deepEqual(rootPatchKeep, { $a2uiArray: { length: 3, '0': 9 } });

  // 7. Data records with a literal "path" field ({ path: '/reports/one', count: 5 }) render as data, never misclassified as Dynamic path refs
  const literalPathModel = { rows: [{ path: '/reports/one', count: 5 }] };
  const literalPathTableHtml = renderToStaticMarkup(
    React.createElement(tableMod.Table, {
      component: {
        id: 'tbl-path-col',
        component: 'Table',
        columns: ['path', 'count'],
        rows: { path: '/rows' }
      },
      evalProp: (v) => evalDynamic(v, literalPathModel),
      evalText: (v) => evalDynamicString(v, literalPathModel),
      setAt: () => {},
      dispatchAction: () => {},
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  assert.match(literalPathTableHtml, /\/reports\/one/);
  assert.match(literalPathTableHtml, />5</);

  const literalPathChartHtml = renderToStaticMarkup(
    React.createElement(chartMod.ChartCard, {
      component: {
        id: 'chart-path-col',
        component: 'ChartCard',
        kind: 'bar',
        xKey: 'path',
        yKey: 'count',
        data: { path: '/rows' }
      },
      evalProp: (v) => evalDynamic(v, literalPathModel),
      evalText: (v) => evalDynamicString(v, literalPathModel),
      setAt: () => {},
      dispatchAction: () => {},
      renderChild: () => null,
      renderChildren: () => null
    })
  );
  assert.match(literalPathChartHtml, /\/reports\/one/);

  // 8. List template bound to RFC 6901 escaped path (/report~1groups) scopes relative TextField edits, enables relative Button action-name + context bindings, and renders Table
  const escapedSurfaceMod = loadFile(path.join(here, '../A2uiSurface.tsx')) as {
    A2uiSurface: React.ComponentType<{
      state: Record<string, unknown>;
      sessionId: string;
      serverDraft?: { dataRevision: number; dataModel: Record<string, unknown> };
    }>;
  };
  const draftStorageFull = loadFile(path.join(here, '../draft-storage.ts')) as {
    readLocalA2uiDraft: (sid: string, surfId: string) => { dataRevision: number; dataModel: Record<string, unknown> } | undefined;
  };
  const storeMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => void storeMap.set(k, v),
      removeItem: (k: string) => void storeMap.delete(k)
    }
  });
  try {
    const foldedEscaped = foldMod.foldA2uiMessages([
      { version: 'v0.9', createSurface: { surfaceId: 'tpl-esc', catalogId: 'https://a2ui.org/specification/v0_9/basic_catalog.json' } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'tpl-esc',
          components: [
            { id: 'root', component: 'List', children: { path: '/report~1groups', componentId: 'grpRow' } },
            { id: 'grpRow', component: 'Column', children: ['grpOwner', 'grpTier', 'grpBtn', 'grpTbl'] },
            { id: 'grpOwner', component: 'TextField', label: '负责人', value: { path: 'owner' } },
            {
              id: 'grpTier',
              component: 'ChoicePicker',
              variant: 'mutuallyExclusive',
              value: { path: 'tier' },
              options: [
                { label: '基础', value: 'basic' },
                { label: '专业', value: 'pro' }
              ]
            },
            {
              id: 'grpBtn',
              component: 'Button',
              text: '打开分组',
              action: { event: { name: { path: 'actionName' }, context: { owner: { path: 'owner' } } } }
            },
            { id: 'grpTbl', component: 'Table', columns: ['path'], rows: { path: 'rows' } }
          ]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'tpl-esc',
          value: {
            'report/groups': [
              { owner: 'Ada', tier: ['basic'], actionName: 'group.open', rows: [{ path: '/reports/one' }] },
              { owner: 'Lin', tier: ['pro'], actionName: 'group.inspect', rows: [{ path: '/reports/two' }] }
            ]
          }
        }
      }
    ]);
    opened.length = 0;
    const html = renderToStaticMarkup(
      React.createElement(escapedSurfaceMod.A2uiSurface, {
        state: foldedEscaped.get('tpl-esc') as Record<string, unknown>,
        sessionId: 'sess-esc',
        serverDraft: { dataRevision: 1, dataModel: {} }
      })
    );
    // One-column bound Table whose sole column is named "path" displays literal "/reports/one" and "/reports/two"
    assert.match(html, /\/reports\/one/);
    assert.match(html, /\/reports\/two/);

    // Repeated mutuallyExclusive ChoicePickers inside List items get distinct HTML radio group names per item
    const radios = opened.filter((item) => item.type === 'input' && item.props.type === 'radio');
    assert.equal(radios.length, 4);
    assert.equal(radios[0]!.props.name, radios[1]!.props.name);
    assert.equal(radios[2]!.props.name, radios[3]!.props.name);
    assert.notEqual(radios[0]!.props.name, radios[2]!.props.name);
    assert.equal(radios[0]!.props.checked, true);
    assert.equal(radios[3]!.props.checked, true);

    const ownerInput = opened.find((item) => item.type === 'input' && item.props.type === 'text');
    assert.ok(ownerInput);
    assert.equal(ownerInput.props.value, 'Ada');
    assert.equal(ownerInput.props.readOnly, false);

    const relButton = opened.find((item) => item.type === 'button');
    assert.ok(relButton);
    assert.equal(relButton.props.disabled, false);

    // Edit relative TextField ('owner' -> '/report~1groups/0/owner') and verify draft persists Grace for refresh recovery
    ownerInput.props.onChange({ target: { value: 'Grace' } });
    const savedDraft = draftStorageFull.readLocalA2uiDraft('sess-esc', 'tpl-esc');
    assert.deepEqual(savedDraft?.dataModel, {
      'report/groups': [
        { owner: 'Grace', tier: ['basic'], actionName: 'group.open', rows: [{ path: '/reports/one' }] },
        { owner: 'Lin', tier: ['pro'], actionName: 'group.inspect', rows: [{ path: '/reports/two' }] }
      ]
    });

    // Re-render from persisted draft (simulating browser refresh) and verify input restores 'Grace'
    opened.length = 0;
    renderToStaticMarkup(
      React.createElement(escapedSurfaceMod.A2uiSurface, {
        state: foldedEscaped.get('tpl-esc') as Record<string, unknown>,
        sessionId: 'sess-esc'
      })
    );
    const restoredInput = opened.find((item) => item.type === 'input' && item.props.type === 'text');
    assert.equal(restoredInput?.props.value, 'Grace');

    // 9. Colon-collision immunity in ChoicePicker radio names, inline one-column {"path":"/report"} preservation when /report exists as an object, and single-hop row/point binding inside inline arrays
    const trickyFold = foldMod.foldA2uiMessages([
      { version: 'v0.9', createSurface: { surfaceId: 'tpl-tricky', catalogId: 'https://a2ui.org/specification/v0_9/basic_catalog.json' } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'tpl-tricky',
          components: [
            { id: 'root', component: 'Column', children: ['picker', 'picker:tier', 'inlinePathTbl', 'singleHopTbl', 'singleHopChart'] },
            {
              id: 'picker',
              component: 'ChoicePicker',
              variant: 'mutuallyExclusive',
              value: { path: 'tier:level' },
              options: [{ label: 'A', value: 'a' }]
            },
            {
              id: 'picker:tier',
              component: 'ChoicePicker',
              variant: 'mutuallyExclusive',
              value: { path: 'level' },
              options: [{ label: 'B', value: 'b' }]
            },
            {
              id: 'inlinePathTbl',
              component: 'Table',
              columns: ['path'],
              rows: [{ path: '/report' }],
              rowAction: { name: { call: 'concat', args: { values: ['row.', { path: '/verb' }] } } }
            },
            {
              id: 'singleHopTbl',
              component: 'Table',
              columns: ['name'],
              rows: [{ path: '/boundRow' }]
            },
            {
              id: 'singleHopChart',
              component: 'ChartCard',
              kind: 'bar',
              data: [{ path: '/boundPoint' }]
            }
          ]
        }
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'tpl-tricky',
          value: {
            verb: 'open',
            report: { path: '/wrong-replacement', extra: 1 },
            boundRow: { name: { call: 'literal' } },
            boundPoint: { label: { path: '/report' }, value: 7 }
          }
        }
      }
    ]);
    opened.length = 0;
    const trickyHtml = renderToStaticMarkup(
      React.createElement(escapedSurfaceMod.A2uiSurface, {
        state: trickyFold.get('tpl-tricky') as Record<string, unknown>,
        sessionId: 'sess-tricky',
        serverDraft: { dataRevision: 1, dataModel: {} }
      })
    );
    const trickyRadios = opened.filter((item) => item.type === 'input' && item.props.type === 'radio');
    assert.equal(trickyRadios.length, 2);
    assert.notEqual(trickyRadios[0]!.props.name, trickyRadios[1]!.props.name);
    assert.match(trickyHtml, />\/report</);
    assert.doesNotMatch(trickyHtml, /wrong-replacement/);
    assert.doesNotMatch(trickyHtml, /\[fn literal\]/);
    assert.match(trickyHtml, /&quot;call&quot;:&quot;literal&quot;/);
    assert.match(trickyHtml, /&quot;path&quot;:&quot;\/report&quot;/);

    // Also verify direct Table fireRowAction on inline {"path":"/report"} preserves { path: '/report' }
    opened.length = 0;
    const rowCalls: Array<{ name: string; context?: Record<string, unknown> }> = [];
    const trickyModel = (trickyFold.get('tpl-tricky') as { dataModel: Record<string, unknown> }).dataModel;
    renderToStaticMarkup(
      React.createElement(tableMod.Table, {
        component: {
          id: 'inlinePathTbl',
          component: 'Table',
          columns: ['path'],
          rows: [{ path: '/report' }],
          rowAction: { name: { call: 'concat', args: { values: ['row.', { path: '/verb' }] } } }
        },
        evalProp: (v) => evalDynamic(v, trickyModel),
        evalText: (v) => evalDynamicString(v, trickyModel),
        setAt: () => {},
        dispatchAction: (name, context) => rowCalls.push({ name, context }),
        renderChild: () => null,
        renderChildren: () => null
      })
    );
    const inlineTr = opened.find((item) => item.type === 'tr' && typeof item.props.onClick === 'function');
    inlineTr?.props.onClick();
    assert.equal(rowCalls[0]?.name, 'row.open');
    assert.deepEqual(rowCalls[0]?.context, { rowIndex: 0, row: { path: '/report' } });

    // 10. Bound Button action/event objects do not re-evaluate resolved literal {call}/{path} context entries; formatDate produces UTC ISO-8601; inline Table preserves own "__proto__" column
    const basicLoaded = loadFile(path.join(here, 'basic.tsx')) as {
      actionFrom: (c: Record<string, unknown>, evalP?: (v: unknown) => unknown) => { name: string; context: Record<string, unknown> } | undefined;
    };
    const boundActionModel = {
      other: 'WRONG',
      actObj: {
        event: {
          name: 'btn.bound',
          context: { litCall: { call: 'data' }, litPath: { path: '/other' } }
        }
      },
      tblActObj: { name: { call: 'data' } }
    };
    const resolvedBtnAct = basicLoaded.actionFrom(
      { id: 'b', component: 'Button', action: { path: '/actObj' } },
      (v) => evalDynamic(v, boundActionModel)
    );
    assert.deepEqual(resolvedBtnAct, {
      name: 'btn.bound',
      context: { litCall: { call: 'data' }, litPath: { path: '/other' } }
    });
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: '2026-12-08T00:00:00' } }, {}),
      '2026-12-08T00:00:00.000Z'
    );
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: '2026-12-08t00:00:00' } }, {}),
      '2026-12-08T00:00:00.000Z'
    );
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: 'Dec 8, 2026' } }, {}),
      ''
    );
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: '2026-02-30T00:00:00Z' } }, {}),
      ''
    );
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: '2024-02-29T00:00:00Z' } }, {}),
      '2024-02-29T00:00:00.000Z'
    );
    assert.equal(
      evalDynamic({ call: 'formatDate', args: { value: '2026-01-01T00:00:00+12:' } }, {}),
      ''
    );

    const protoRow = JSON.parse('{"__proto__":"proto-cell-val"}') as Record<string, unknown>;
    opened.length = 0;
    const protoRowCalls: Array<{ name: string; context?: Record<string, unknown> }> = [];
    const protoHtml = renderToStaticMarkup(
      React.createElement(tableMod.Table, {
        component: {
          id: 'protoTbl',
          component: 'Table',
          columns: ['__proto__'],
          rows: [protoRow],
          rowAction: 'proto.open'
        },
        evalProp: (v) => evalDynamic(v, boundActionModel),
        evalText: (v) => evalDynamicString(v, boundActionModel),
        setAt: () => {},
        dispatchAction: (name, context) => protoRowCalls.push({ name, context }),
        renderChild: () => null,
        renderChildren: () => null
      })
    );
    assert.match(protoHtml, />proto-cell-val</);
    const protoTr = opened.find((item) => item.type === 'tr' && typeof item.props.onClick === 'function');
    protoTr?.props.onClick();
    assert.equal(Object.hasOwn(protoRowCalls[0]?.context?.row as object, '__proto__'), true);
    assert.equal((protoRowCalls[0]?.context?.row as Record<string, unknown>)['__proto__'], 'proto-cell-val');

    // Bound rowAction object with non-string nested name ({ call: 'data' }) stays empty rather than evaluating to '[fn data]'
    const nonStringBoundRowActHtml = renderToStaticMarkup(
      React.createElement(tableMod.Table, {
        component: {
          id: 'boundRowActTbl',
          component: 'Table',
          columns: ['a'],
          rows: [{ a: 1 }],
          rowAction: { path: '/tblActObj' }
        },
        evalProp: (v) => evalDynamic(v, boundActionModel),
        evalText: (v) => evalDynamicString(v, boundActionModel),
        setAt: () => {},
        dispatchAction: () => {},
        renderChild: () => null,
        renderChildren: () => null
      })
    );
    assert.doesNotMatch(nonStringBoundRowActHtml, /a2ui-table__row--action/);
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('persisted text-only and optimistic A2UI action user messages render clean human bubble instead of raw protocol JSON [AC:a2ui-drafts-snapshots-charts#AC-2]', () => {
  const prevPack = pack;
  try {
    pack = zh;
    const chatTurns = loadFile(path.resolve(here, '../../ChatTurns.tsx')) as {
      ChatTurnIfVisible: React.ComponentType<Record<string, unknown>>;
      ChatTurnFromMessage: React.ComponentType<Record<string, unknown>>;
      ChatTurnPlain: React.ComponentType<Record<string, unknown>>;
    };
    const wire = `[a2ui:action sales.save] ${JSON.stringify({
      surfaceId: 'sales',
      name: 'sales.save',
      label: '保存修改',
      context: { region: 'APAC' },
      formState: { owner: 'Ada', note: '<think>keep-field</think>' }
    })}`;
    const storedMsg = {
      id: 'm-action-1',
      role: 'user',
      parts: [{ type: 'text', text: wire }]
    };

    for (const brief of [false, true]) {
      const html = renderToStaticMarkup(
        React.createElement(chatTurns.ChatTurnIfVisible, {
          m: storedMsg,
          sessionId: 'sess-a2ui-bubble',
          msgIndex: 1,
          brief
        })
      );
      assert.match(html, /a2ui-action-bubble/);
      assert.match(html, />保存修改</);
      assert.match(html, /<details[^>]*a2ui-action-bubble__details/);
      assert.match(html, /<dt>owner<\/dt><dd>Ada<\/dd>/);
      assert.match(html, /<dt>note<\/dt><dd>&lt;think&gt;keep-field&lt;\/think&gt;<\/dd>/);
      assert.doesNotMatch(html, /\[a2ui:action/);
      assert.doesNotMatch(html, /"surfaceId"/);
    }

    const plainHtml = renderToStaticMarkup(
      React.createElement(chatTurns.ChatTurnPlain, {
        role: 'user',
        text: wire
      })
    );
    assert.match(plainHtml, /a2ui-action-bubble/);
    assert.match(plainHtml, />保存修改</);
    assert.doesNotMatch(plainHtml, /\[a2ui:action/);
    assert.doesNotMatch(plainHtml, /"surfaceId"/);

    // Model view renders underlying text rather than the chat prettifier
    const modelHtml = renderToStaticMarkup(
      React.createElement(chatTurns.ChatTurnFromMessage, {
        m: storedMsg,
        sessionId: 'sess-a2ui-bubble',
        msgIndex: 1,
        modelView: true
      })
    );
    assert.doesNotMatch(modelHtml, /a2ui-action-bubble/);
    assert.match(modelHtml, /\[a2ui:action sales\.save\]/);

    // Locale switch when label is omitted
    pack = en;
    const unlabeledWire = `[a2ui:action row.inspect] ${JSON.stringify({
      surfaceId: 'sales',
      name: 'row.inspect',
      context: {}
    })}`;
    const enHtml = renderToStaticMarkup(
      React.createElement(chatTurns.ChatTurnIfVisible, {
        m: { id: 'm-action-2', role: 'user', parts: [{ type: 'text', text: unlabeledWire }] },
        sessionId: 'sess-a2ui-bubble',
        msgIndex: 2
      })
    );
    assert.match(enHtml, /a2ui-action-bubble/);
    assert.match(enHtml, /row\.inspect/);
    assert.doesNotMatch(enHtml, /\[a2ui:action/);
    assert.doesNotMatch(enHtml, /"surfaceId"/);
  } finally {
    pack = prevPack;
  }
});
