export type ToolAvailability = 'available' | 'unconfigured' | 'disabled';

export interface ToolCatalogItem {
  name: string;
  group?: string;
  availability?: ToolAvailability;
  unavailableReason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readAvailability(value: unknown): ToolAvailability | undefined {
  if (value === 'available' || value === 'unconfigured' || value === 'disabled') return value;
  return undefined;
}

function withText(item: ToolCatalogItem, key: 'group' | 'unavailableReason', value: string): ToolCatalogItem {
  if (!value) return item;
  return { ...item, [key]: value };
}

function withAvailability(item: ToolCatalogItem, raw: Record<string, unknown>): ToolCatalogItem {
  const availability = readAvailability(raw.availability);
  if (!availability) return item;
  return { ...item, availability };
}

function readToolItem(raw: unknown): ToolCatalogItem | undefined {
  if (!isRecord(raw)) return undefined;
  const name = readString(raw.name);
  if (!name) return undefined;
  const grouped = withText({ name }, 'group', readString(raw.group));
  return withText(withAvailability(grouped, raw), 'unavailableReason', readString(raw.unavailableReason));
}

function rawToolEntries(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (isRecord(raw) && Array.isArray(raw.tools)) return raw.tools;
  return [];
}

export function normalizeToolCatalog(raw: unknown): ToolCatalogItem[] {
  const items: ToolCatalogItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawToolEntries(raw)) {
    const item = readToolItem(entry);
    if (!item || seen.has(item.name)) continue;
    seen.add(item.name);
    items.push(item);
  }
  return items;
}

function appendDraftOnly(merged: ToolCatalogItem[], seen: Set<string>, name: string): void {
  if (!name || seen.has(name)) return;
  seen.add(name);
  merged.push({ name });
}

export function mergeCatalogWithDraft(
  catalog: readonly ToolCatalogItem[],
  draft: readonly string[]
): ToolCatalogItem[] {
  const merged = catalog.map((item) => ({ ...item }));
  const seen = new Set(merged.map((item) => item.name));
  for (const name of draft) appendDraftOnly(merged, seen, name);
  return merged;
}

export function toggleToolInDraft(draft: readonly string[], name: string): string[] {
  if (draft.includes(name)) return draft.filter((entry) => entry !== name);
  return [...draft, name];
}

export function isToolUnavailable(item: ToolCatalogItem): boolean {
  return item.availability === 'unconfigured' || item.availability === 'disabled';
}

function nameMatches(name: string, needle: string): boolean {
  return name.toLowerCase().includes(needle);
}

function passesToolFilter(
  item: ToolCatalogItem,
  needle: string,
  filterMode: 'all' | 'selected',
  selectedSet: ReadonlySet<string>
): boolean {
  if (needle && !nameMatches(item.name, needle)) return false;
  if (filterMode === 'selected' && !selectedSet.has(item.name)) return false;
  return true;
}

function selectedRank(selectedSet: ReadonlySet<string>, name: string): number {
  return selectedSet.has(name) ? 0 : 1;
}

function bySelectedFirst(selectedSet: ReadonlySet<string>) {
  return (left: ToolCatalogItem, right: ToolCatalogItem) =>
    selectedRank(selectedSet, left.name) - selectedRank(selectedSet, right.name);
}

function orderToolItems(
  items: ToolCatalogItem[],
  needle: string,
  selectedSet: ReadonlySet<string>
): ToolCatalogItem[] {
  if (!needle) return items;
  return [...items].sort(bySelectedFirst(selectedSet));
}

export function filterToolItems(
  items: readonly ToolCatalogItem[],
  selectedSet: ReadonlySet<string>,
  query: string,
  filterMode: 'all' | 'selected'
): ToolCatalogItem[] {
  const needle = query.trim().toLowerCase();
  const matched = items.filter((item) => passesToolFilter(item, needle, filterMode, selectedSet));
  return orderToolItems(matched, needle, selectedSet);
}

export function findUnavailableSelectedTools(
  items: readonly ToolCatalogItem[],
  draft: readonly string[]
): ToolCatalogItem[] {
  const selected = new Set(draft);
  return items.filter((item) => selected.has(item.name) && isToolUnavailable(item));
}
