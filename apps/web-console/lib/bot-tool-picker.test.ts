import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterToolItems,
  findUnavailableSelectedTools,
  mergeCatalogWithDraft,
  normalizeToolCatalog,
  toggleToolInDraft,
  type ToolCatalogItem
} from './bot-tool-picker.ts';

test('normalizeToolCatalog keeps named tools and drops junk', () => {
  const items = normalizeToolCatalog({
    tools: [
      { name: 'web_search', group: 'web', availability: 'unconfigured', unavailableReason: 'web_search_not_configured' },
      { name: 'bash' },
      { name: '  ' },
      { name: 12 },
      null,
      'web_fetch',
      { name: 'bash', group: 'dup' },
      { name: 'web_fetch', availability: 'nope', unavailableReason: '' }
    ]
  });
  assert.deepEqual(items, [
    {
      name: 'web_search',
      group: 'web',
      availability: 'unconfigured',
      unavailableReason: 'web_search_not_configured'
    },
    { name: 'bash' },
    { name: 'web_fetch' }
  ]);
  assert.deepEqual(normalizeToolCatalog([{ name: 'echo' }]), [{ name: 'echo' }]);
  assert.deepEqual(normalizeToolCatalog(null), []);
  assert.deepEqual(normalizeToolCatalog({ tools: 'nope' }), []);
});

test('mergeCatalogWithDraft keeps saved names that are absent from the catalog', () => {
  const catalog: ToolCatalogItem[] = [{ name: 'bash', availability: 'available' }];
  const merged = mergeCatalogWithDraft(catalog, ['bash', 'mcp_custom', '', 'mcp_custom']);
  assert.deepEqual(
    merged.map((item) => item.name),
    ['bash', 'mcp_custom']
  );
  assert.equal(merged[0]?.availability, 'available');
  assert.equal(catalog.length, 1);
});

test('toggleToolInDraft changes one tool and preserves the other forty', () => {
  const forty = Array.from({ length: 40 }, (_, index) => `tool_${index}`);
  const added = toggleToolInDraft(forty, 'web_search');
  assert.equal(added.length, 41);
  assert.deepEqual(added.slice(0, 40), forty);
  assert.equal(added[40], 'web_search');
  const removed = toggleToolInDraft(added, 'tool_7');
  assert.equal(removed.length, 40);
  assert.equal(removed.includes('tool_7'), false);
  assert.equal(removed.includes('web_search'), true);
  assert.deepEqual(
    removed.filter((name) => name !== 'web_search'),
    forty.filter((name) => name !== 'tool_7')
  );
  assert.deepEqual(toggleToolInDraft(added, 'web_search').slice(0, 40), forty);
});

test('filterToolItems searches names and can show the selected set only', () => {
  const items: ToolCatalogItem[] = [
    { name: 'bash' },
    { name: 'web_search' },
    { name: 'web_fetch' },
    { name: 'mcp_web' }
  ];
  const selected = new Set(['web_fetch', 'bash']);
  assert.deepEqual(
    filterToolItems(items, selected, 'WEB', 'all').map((item) => item.name),
    ['web_fetch', 'web_search', 'mcp_web']
  );
  assert.deepEqual(
    filterToolItems(items, selected, '', 'selected').map((item) => item.name),
    ['bash', 'web_fetch']
  );
  assert.deepEqual(
    filterToolItems(items, selected, 'web', 'selected').map((item) => item.name),
    ['web_fetch']
  );
});

test('findUnavailableSelectedTools returns only selected unconfigured or disabled tools', () => {
  const items: ToolCatalogItem[] = [
    { name: 'web_search', availability: 'unconfigured', unavailableReason: 'web_search_not_configured' },
    { name: 'computer', availability: 'disabled' },
    { name: 'bash', availability: 'available' },
    { name: 'hidden', availability: 'disabled' }
  ];
  const found = findUnavailableSelectedTools(items, ['web_search', 'bash', 'missing']);
  assert.deepEqual(
    found.map((item) => item.name),
    ['web_search']
  );
  assert.deepEqual(
    findUnavailableSelectedTools(items, ['computer', 'hidden']).map((item) => item.availability),
    ['disabled', 'disabled']
  );
});
