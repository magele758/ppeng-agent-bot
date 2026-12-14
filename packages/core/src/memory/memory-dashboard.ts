/**
 * Compact Dashboard & Index-First Pre-Injection (AC-4).
 *
 * Promotes high-confidence / verified / frequently accessed memories to `core`,
 * demotes stale low-access or refuted entries to `archive`, and renders a
 * line- and char-bounded top-layer dashboard with on-demand `memory:` index
 * pointers so the model drills down via memory_read / memory_search / history_search.
 */

import { decodePtcStoredValue } from './ptc-meta.js';
import type { AgentMemory, MemoryScope, MemoryTier } from './types.js';

export const DEFAULT_DASHBOARD_MAX_LINES = 180;
export const DEFAULT_DASHBOARD_MAX_CHARS = 3200;

const STALE_ARCHIVE_DAYS = 30;
const STALE_ARCHIVE_MS = STALE_ARCHIVE_DAYS * 24 * 60 * 60 * 1000;
const IDENTITY_PREF_KEY_RE = /^(?:preference|pref|identity|profile):/i;
const IDENTITY_PREF_NAMESPACES = new Set(['preference', 'identity', 'profile']);

const MAX_CORE_ITEM_CHARS = 180;
const MAX_CONCLUSION_CHARS = 140;
const MAX_INDEX_KEY_CHARS = 48;
const MAX_INDEX_SNIPPET_CHARS = 80;
const MIN_CLIPPED_LINE_CHARS = 16;

const WIKI_POINTER_NOTICE =
  '按需检索：如需查看完整笔记、日志或历史原话，请调用 memory_read / memory_search / history_search。';
const WORKING_LOG_HEADER = ['## 历史日志按需索引'];
const WORKING_LOG_NOTICE =
  '- 存在会话工作日志；为保持顶层上下文紧凑未全量注入，需要细节时请使用 history_search / memory_search。';

const REF_SCOPE_MAP: Record<MemoryScope, string> = {
  'session.scratch': 'scratch',
  'session.long': 'long',
  'user.memory': 'user',
  'team.memory': 'team',
  'project.memory': 'project',
  library: 'library'
};

export interface CompactDashboardInput {
  userProfile?: string;
  promotedCore: AgentMemory[];
  indexEntries: AgentMemory[];
  workingConclusions: AgentMemory[];
  wikiIndex?: string;
  /** Optional hint when raw working logs exist on disk (emits a brief pointer instead of a raw dump). */
  hasWorkingLogs?: boolean;
  maxLines?: number;
  maxChars?: number;
}

export interface CompactDashboardOutput {
  core: string;
  working: string;
  workingFile: string;
}

interface SlotBudget {
  maxLines: number;
  maxChars: number;
}

function isIdentityOrPreference(entry: AgentMemory): boolean {
  const ns = (entry.namespace || '').trim().toLowerCase();
  if (IDENTITY_PREF_NAMESPACES.has(ns)) return true;
  return IDENTITY_PREF_KEY_RE.test((entry.key || '').trim());
}

function numericImportance(entry: AgentMemory): number {
  return Number.isFinite(entry.importance) ? entry.importance : 0.5;
}

function numericAccessCount(entry: AgentMemory): number {
  return Number.isFinite(entry.accessCount) ? entry.accessCount : 0;
}

function isPromotedCore(entry: AgentMemory): boolean {
  const importance = numericImportance(entry);
  const accessCount = numericAccessCount(entry);
  if (entry.tier === 'core' || entry.confidence === 'high') return true;
  if (entry.verificationState === 'verified' && importance >= 0.65) return true;
  if (accessCount >= 3 && importance >= 0.6) return true;
  return isIdentityOrPreference(entry) && importance >= 0.75;
}

function isStaleLowAccess(entry: AgentMemory, nowMs: number): boolean {
  if (numericAccessCount(entry) !== 0) return false;
  if (numericImportance(entry) >= 0.55) return false;
  const ts = Date.parse(entry.updatedAt || entry.createdAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts > STALE_ARCHIVE_MS;
}

/**
 * Determine a memory's placement tier in the memory hierarchy:
 * - `'archive'` for refuted entries, explicit archive tier, or stale low-access rows (> 30d, importance < 0.55)
 * - `'core'` for promoted high-confidence / verified / high-access / high-importance identity-preference rows
 * - `'index'` otherwise (on-demand lookup tier)
 */
export function computeMemoryTier(entry: AgentMemory, nowMs = Date.now()): MemoryTier {
  if (entry.verificationState === 'refuted' || entry.tier === 'archive') return 'archive';
  if (isPromotedCore(entry)) return 'core';
  if (isStaleLowAccess(entry, nowMs)) return 'archive';
  return 'index';
}

export function memoryRefScope(scope: MemoryScope): string {
  return REF_SCOPE_MAP[scope] ?? scope;
}

export function formatMemoryRef(entry: Pick<AgentMemory, 'scope' | 'id'>): string {
  return `memory:${memoryRefScope(entry.scope)}:${encodeURIComponent(entry.id)}`;
}

function singleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 1) return collapsed.slice(0, Math.max(0, maxChars));
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function decodedValue(entry: AgentMemory): string {
  return decodePtcStoredValue(entry.value || '').value;
}

function countLines(text: string): number {
  return text ? text.split('\n').length : 0;
}

function dedupeEligible(rows: AgentMemory[], excludeIds?: ReadonlySet<string>): AgentMemory[] {
  const seen = new Set<string>();
  const result: AgentMemory[] = [];
  for (const row of rows) {
    if (!row || row.verificationState === 'refuted') continue;
    if (excludeIds?.has(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    result.push(row);
  }
  return result;
}

function corePriorityScore(entry: AgentMemory): number {
  const verifiedBoost = entry.verificationState === 'verified' ? 4 : 0;
  const highBoost = entry.confidence === 'high' ? 2 : 0;
  const tierBoost = entry.tier === 'core' ? 1 : 0;
  return verifiedBoost + highBoost + tierBoost + numericImportance(entry);
}

function sortCoreEntries(rows: AgentMemory[]): AgentMemory[] {
  return [...rows].sort(
    (a, b) =>
      corePriorityScore(b) - corePriorityScore(a) ||
      numericAccessCount(b) - numericAccessCount(a) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id)
  );
}

function renderSectionWithHeader(
  headerLines: string[],
  items: Array<{ id?: string; line: string }>,
  budget: SlotBudget
): { text: string; includedIds: string[] } {
  if (items.length === 0 || budget.maxLines <= headerLines.length || budget.maxChars <= 0) {
    return { text: '', includedIds: [] };
  }
  const headerText = headerLines.join('\n');
  if (headerText.length + 1 + MIN_CLIPPED_LINE_CHARS > budget.maxChars) {
    return { text: '', includedIds: [] };
  }
  const lines = [...headerLines];
  const includedIds: string[] = [];
  let usedChars = headerText.length;

  for (const item of items) {
    if (lines.length >= budget.maxLines) break;
    const remaining = budget.maxChars - usedChars - 1;
    if (remaining < MIN_CLIPPED_LINE_CHARS) break;
    const fitted = item.line.length <= remaining ? item.line : singleLine(item.line, remaining);
    if (!fitted) break;
    lines.push(fitted);
    usedChars += 1 + fitted.length;
    if (item.id) includedIds.push(item.id);
  }

  if (includedIds.length === 0 && lines.length === headerLines.length) {
    return { text: '', includedIds: [] };
  }
  return { text: lines.join('\n'), includedIds };
}

function fitPlainLines(lines: string[], budget: SlotBudget): string {
  if (budget.maxLines <= 0 || budget.maxChars <= 0 || lines.length === 0) return '';
  const kept: string[] = [];
  let usedChars = 0;
  for (const line of lines) {
    if (kept.length >= budget.maxLines) break;
    const sep = kept.length > 0 ? 1 : 0;
    const remaining = budget.maxChars - usedChars - sep;
    if (remaining <= 0) break;
    if (line.length <= remaining) {
      kept.push(line);
      usedChars += sep + line.length;
      continue;
    }
    if (remaining >= MIN_CLIPPED_LINE_CHARS) {
      const clipped = singleLine(line, remaining);
      kept.push(clipped);
      usedChars += sep + clipped.length;
    }
    break;
  }
  return kept.join('\n');
}

function formatCoreLine(entry: AgentMemory): string {
  const tag = entry.verificationState === 'verified' ? '[verified] ' : '';
  const body = singleLine(decodedValue(entry), MAX_CORE_ITEM_CHARS);
  return `- ${tag}${body}`;
}

function formatConclusionLine(entry: AgentMemory): string {
  const key = singleLine(entry.key || 'note', MAX_INDEX_KEY_CHARS);
  const body = singleLine(decodedValue(entry), MAX_CONCLUSION_CHARS);
  return `- ${key}: ${body}`;
}

function formatIndexPointerLine(entry: AgentMemory): string {
  const ref = formatMemoryRef(entry);
  const key = singleLine(entry.key || entry.id, MAX_INDEX_KEY_CHARS);
  const snippet = singleLine(decodedValue(entry), MAX_INDEX_SNIPPET_CHARS);
  return `- [ref: ${ref}] ${key} — ${snippet}`;
}

function splitBudget(total: SlotBudget, ratio: number, minLines: number, minChars: number): SlotBudget {
  return {
    maxLines: Math.min(total.maxLines, Math.max(minLines, Math.floor(total.maxLines * ratio))),
    maxChars: Math.min(total.maxChars, Math.max(minChars, Math.floor(total.maxChars * ratio)))
  };
}

function availableAfterPrev(rem: SlotBudget, hasPrev: boolean): SlotBudget {
  return {
    maxLines: Math.max(0, rem.maxLines - (hasPrev ? 1 : 0)),
    maxChars: Math.max(0, rem.maxChars - (hasPrev ? 2 : 0))
  };
}

function consumeSlotBudget(rem: SlotBudget, rendered: string, hasPrev: boolean): boolean {
  if (!rendered) return hasPrev;
  rem.maxLines = Math.max(0, rem.maxLines - countLines(rendered) - (hasPrev ? 1 : 0));
  rem.maxChars = Math.max(0, rem.maxChars - rendered.length - (hasPrev ? 2 : 0));
  return true;
}

function renderWorkingSlot(
  conclusions: AgentMemory[],
  indexRows: AgentMemory[],
  budget: SlotBudget
): string {
  if (budget.maxLines <= 0 || budget.maxChars <= 0) return '';
  const rem: SlotBudget = { ...budget };
  const hasIndex = indexRows.length > 0;

  const conclusionBudget = hasIndex ? splitBudget(rem, 0.4, 3, 120) : rem;
  const conclusionRender = renderSectionWithHeader(
    ['## 当前目标与工作结论'],
    conclusions.map((row) => ({ id: row.id, line: formatConclusionLine(row) })),
    conclusionBudget
  );

  const hasConclusions = Boolean(conclusionRender.text);
  consumeSlotBudget(rem, conclusionRender.text, false);

  const excluded = new Set(conclusionRender.includedIds);
  const remainingIndexRows = indexRows.filter((row) => !excluded.has(row.id));
  const indexBudget = availableAfterPrev(rem, hasConclusions);
  const indexHeader = [
    '## 按需记忆目录（Compact Memory Index；可用 memory_read / memory_search / history_search 展开）'
  ];
  const indexRender = renderSectionWithHeader(
    indexHeader,
    remainingIndexRows.map((row) => ({ id: row.id, line: formatIndexPointerLine(row) })),
    indexBudget
  );

  return [conclusionRender.text, indexRender.text].filter(Boolean).join('\n\n');
}

function renderWorkingFileSlot(wikiIndex: string, hasWorkingLogs: boolean, budget: SlotBudget): string {
  if (budget.maxLines <= 0 || budget.maxChars <= 0) return '';
  const trimmedWiki = wikiIndex.trim();
  if (!trimmedWiki) {
    return hasWorkingLogs
      ? renderSectionWithHeader(WORKING_LOG_HEADER, [{ line: WORKING_LOG_NOTICE }], budget).text
      : '';
  }

  const rawLines = trimmedWiki.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.length > 0);
  const prefixedLines = trimmedWiki.startsWith('#') ? rawLines : ['## 记忆 Wiki 索引', ...rawLines];
  const canReservePointer =
    budget.maxLines >= 3 && budget.maxChars >= WIKI_POINTER_NOTICE.length + 48;

  if (!canReservePointer) {
    return fitPlainLines(prefixedLines, budget);
  }
  const wikiBody = fitPlainLines(prefixedLines, {
    maxLines: budget.maxLines - 1,
    maxChars: budget.maxChars - WIKI_POINTER_NOTICE.length - 1
  });
  return wikiBody ? `${wikiBody}\n${WIKI_POINTER_NOTICE}` : '';
}

/**
 * Render a compact, line- and character-bounded top-layer memory dashboard.
 * Accounts for `userProfile` so the full combined pack stays within `maxLines` and `maxChars`.
 */
export function renderCompactDashboard(input: CompactDashboardInput): CompactDashboardOutput {
  const maxLines = Math.max(0, Math.floor(input.maxLines ?? DEFAULT_DASHBOARD_MAX_LINES));
  const maxChars = Math.max(0, Math.floor(input.maxChars ?? DEFAULT_DASHBOARD_MAX_CHARS));
  const rem: SlotBudget = { maxLines, maxChars };

  const profileText = (input.userProfile || '').trim();
  let hasPrev = consumeSlotBudget(rem, profileText, false);

  const coreRows = sortCoreEntries(dedupeEligible(input.promotedCore));
  const conclusionRows = dedupeEligible(input.workingConclusions);
  const indexRows = dedupeEligible(input.indexEntries);
  const wikiText = (input.wikiIndex || '').trim();
  const hasWorkingLogs = Boolean(input.hasWorkingLogs);

  const hasWorking = conclusionRows.length > 0 || indexRows.length > 0;
  const hasWorkingFile = wikiText.length > 0 || hasWorkingLogs;

  const coreAvail = availableAfterPrev(rem, hasPrev);
  const coreRatio = hasWorking && hasWorkingFile ? 0.42 : hasWorking || hasWorkingFile ? 0.5 : 1;
  const coreBudget = coreRatio < 1 ? splitBudget(coreAvail, coreRatio, 3, 120) : coreAvail;
  const coreRender = renderSectionWithHeader(
    ['## 核心记忆（高置信与已验证规则）'],
    coreRows.map((row) => ({ id: row.id, line: formatCoreLine(row) })),
    coreBudget
  );
  hasPrev = consumeSlotBudget(rem, coreRender.text, hasPrev);

  const coreRenderedIds = new Set(coreRender.includedIds);
  const filteredConclusions = conclusionRows.filter((row) => !coreRenderedIds.has(row.id));
  const filteredIndex = indexRows.filter((row) => !coreRenderedIds.has(row.id));

  const workingAvail = availableAfterPrev(rem, hasPrev);
  const workingBudget = hasWorkingFile ? splitBudget(workingAvail, 0.72, 4, 160) : workingAvail;
  const working = renderWorkingSlot(filteredConclusions, filteredIndex, workingBudget);
  hasPrev = consumeSlotBudget(rem, working, hasPrev);

  const workingFileAvail = availableAfterPrev(rem, hasPrev);
  const workingFile = renderWorkingFileSlot(wikiText, hasWorkingLogs, workingFileAvail);

  return { core: coreRender.text, working, workingFile };
}
