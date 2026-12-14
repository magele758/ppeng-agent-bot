/**
 * Incremental Markdown Memory Wiki with Obsidian-compatible YAML frontmatter,
 * Borges Map Bloat Guard, 2nd-pass dangling-link repair & duplicate merge,
 * and lexical search / paginated read / compact Dashboard index rendering.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, parse, resolve, sep } from 'node:path';
import { nowIso } from '../id.js';
import { sourcePage } from '../session/history-retrieval.js';
import { sensitiveReadRefusal } from '../workspace/sensitive-read.js';
import type {
  WikiConsolidateItem,
  WikiConsolidateResult,
  WikiPage,
  WikiPageSummary,
  WikiRepairReport,
  WikiScope,
  WikiSearchHit
} from './wiki-types.js';

export const DEFAULT_MAX_PAGE_CHARS = 4000;
export const DEFAULT_MAX_BLOAT_RATIO = 1.25;
export const DEFAULT_MIN_BUDGET_FLOOR_CHARS = 1200;
export const DEFAULT_WIKI_INDEX_MAX_CHARS = 1200;

export interface ResolveWikiRootOptions {
  stateDir?: string;
  scope?: WikiScope;
  wikiDir?: string;
  homeDir?: string;
}

export interface WikiMarkdownDocument {
  title: string;
  slug: string;
  aliases: string[];
  updatedAt: string;
  sources: string[];
  sourceChars: number;
  links: string[];
  body: string;
}

export interface ConsolidateWikiOptions {
  wikiRoot: string;
  items: WikiConsolidateItem[];
  maxPageChars?: number;
  maxBloatRatio?: number;
  minBudgetFloorChars?: number;
  now?: string;
}

export interface WikiPageReadResult {
  slug: string;
  title: string;
  ref: string;
  links: string[];
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
}

const WIKI_LINK_RE = /\[\[([^\]|#\r\n]+)((?:#[^\]|\r\n]*)?(?:\|[^\]\r\n]*)?)\]\]/g;
const BULLET_LINE_RE = /^\s*[-*]\s+/;
const HEADING_LINE_RE = /^#{1,6}\s+/;
const EXTRA_SYSTEM_PREFIXES = [
  '/System',
  '/Library/Keychains',
  '/private/var/root',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin'
];
const RESERVED_SLUGS = new Set([
  'index', 'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
]);

/* -------------------------------------------------------------------------- */
/* Safe Wiki Root Resolution                                                  */
/* -------------------------------------------------------------------------- */

function expandTildePath(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

function matchesDirPrefix(absPath: string, prefix: string): boolean {
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const target = caseFold ? resolve(absPath).toLowerCase() : resolve(absPath);
  const base = caseFold ? resolve(prefix).toLowerCase() : resolve(prefix);
  return target === base || target.startsWith(base + sep);
}

function isSystemBlockedDir(absPath: string): boolean {
  if (parse(absPath).root === absPath) return true;
  if (EXTRA_SYSTEM_PREFIXES.some((prefix) => matchesDirPrefix(absPath, prefix))) return true;
  if (process.platform === 'win32' && matchesDirPrefix(absPath, 'C:\\Windows')) return true;
  return false;
}

const SENSITIVE_WIKI_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg']);

function canonicalizeIfExists(target: string): string {
  try {
    return existsSync(target) ? realpathSync(target) : resolve(target);
  } catch {
    return resolve(target);
  }
}

function hasSensitiveSegment(absPath: string): boolean {
  return absPath.split(/[/\\]+/).some((seg) => SENSITIVE_WIKI_SEGMENTS.has(seg.toLowerCase()));
}

function findExistingAncestor(absPath: string): string | null {
  let current = resolve(absPath);
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isUnsafeWikiPath(absPath: string, home: string): boolean {
  if (hasSensitiveSegment(absPath)) return true;
  if (sensitiveReadRefusal(absPath, home, 'directory')) return true;
  const canonicalHome = canonicalizeIfExists(home);
  if (canonicalHome !== home && sensitiveReadRefusal(absPath, canonicalHome, 'directory')) return true;
  return isSystemBlockedDir(absPath);
}

function assertSafeRealTarget(absPath: string, home: string, label: string): void {
  const ancestor = findExistingAncestor(absPath);
  if (!ancestor) return;
  const realAncestor = realpathSync(ancestor);
  const relTail = absPath.slice(ancestor.length);
  const effectiveReal = relTail ? resolve(realAncestor, relTail.replace(/^[/\\]+/, '')) : realAncestor;
  if (isUnsafeWikiPath(realAncestor, home) || isUnsafeWikiPath(effectiveReal, home)) {
    throw new Error(`Refused unsafe wiki directory target: ${label}`);
  }
}

function writeFileNoSymlink(filePath: string, content: string): void {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Refused to write through wiki symlink: ${basename(filePath)}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  writeFileSync(filePath, content, 'utf8');
}

export function validateWikiDir(wikiDir: string, homeDir = homedir()): string {
  if (typeof wikiDir !== 'string' || !wikiDir.trim()) {
    throw new Error('Invalid wikiDir: path must be a non-empty string');
  }
  if (wikiDir.includes('\0')) {
    throw new Error('Invalid wikiDir: null byte is not allowed');
  }
  const expanded = expandTildePath(wikiDir.trim(), homeDir);
  const absPath = resolve(expanded);
  if (isUnsafeWikiPath(absPath, homeDir)) {
    throw new Error(`Refused unsafe wikiDir: ${wikiDir}`);
  }
  assertSafeRealTarget(absPath, homeDir, wikiDir);
  return absPath;
}

function wikiPathComponent(id: string): string {
  return encodeURIComponent(id).replace(/%[0-9A-F]{2}|[A-Z.*]/g, (part) =>
    part.startsWith('%') ? part : `%${part.charCodeAt(0).toString(16)}`
  );
}

function appendScopeSegments(parts: string[], scope?: WikiScope): void {
  const tenantId = scope?.tenantId?.trim();
  const agentId = scope?.agentId?.trim();
  const projectId = scope?.projectId?.trim();
  if (tenantId) parts.push(`tenant-${wikiPathComponent(tenantId)}`);
  if (agentId) parts.push(`bot-${wikiPathComponent(agentId)}`);
  if (projectId) parts.push(`project-${wikiPathComponent(projectId)}`);
}

function hasAnyScope(scope?: WikiScope): boolean {
  return Boolean(
    scope?.userId?.trim() ||
    scope?.tenantId?.trim() ||
    scope?.agentId?.trim() ||
    scope?.projectId?.trim()
  );
}

export function resolveWikiRoot(options: ResolveWikiRootOptions): string {
  const home = options.homeDir ?? homedir();
  if (options.wikiDir?.trim()) {
    const base = validateWikiDir(options.wikiDir, home);
    if (!hasAnyScope(options.scope)) return base;
    const userSeg = wikiPathComponent(options.scope?.userId?.trim() || 'default');
    const parts = [base, userSeg];
    appendScopeSegments(parts, options.scope);
    const scoped = join(...parts);
    assertSafeRealTarget(scoped, home, options.wikiDir);
    return scoped;
  }
  const stateDir = options.stateDir?.trim();
  if (!stateDir || stateDir.includes('\0')) {
    throw new Error('Invalid stateDir for wiki root resolution');
  }
  const userSeg = wikiPathComponent(options.scope?.userId?.trim() || 'default');
  const parts = [resolve(stateDir), 'memory-wiki', userSeg];
  appendScopeSegments(parts, options.scope);
  return join(...parts);
}

/* -------------------------------------------------------------------------- */
/* Slugs, Frontmatter & Markdown Parsing/Serialization                        */
/* -------------------------------------------------------------------------- */

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

export function slugifyWikiTopic(topic: string): string {
  const normalized = String(topic ?? '').normalize('NFKC').trim().toLowerCase();
  if (!normalized) return 'topic-empty';
  const base = normalized
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!base) return `topic-${shortHash(normalized)}`;
  if (base.length > 80) {
    return `${base.slice(0, 64).replace(/-+$/, '')}-${shortHash(normalized)}`;
  }
  return RESERVED_SLUGS.has(base) ? `${base}-page` : base;
}

function uniqueStrings(items: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const val = raw.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function uniqueCaseInsensitive(items: Iterable<string>, exclude: ReadonlySet<string>): string[] {
  const seen = new Set<string>(exclude);
  const out: string[] = [];
  for (const raw of items) {
    const val = raw.trim();
    const key = val.toLowerCase();
    if (!val || seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out;
}

export function extractWikiLinks(body: string): string[] {
  const found: string[] = [];
  const re = new RegExp(WIKI_LINK_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const target = match[1]?.trim();
    if (target) found.push(target);
  }
  return uniqueStrings(found);
}

function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { frontmatter: null, body: normalized.trim() };
  const closeIdx = normalized.indexOf('\n---', 4);
  if (closeIdx < 0) return { frontmatter: null, body: normalized.trim() };
  const afterClose = normalized.slice(closeIdx + 4);
  if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
    return { frontmatter: null, body: normalized.trim() };
  }
  return {
    frontmatter: normalized.slice(4, closeIdx),
    body: afterClose.replace(/^\n/, '').trim()
  };
}

function parseDoubleQuotedScalar(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'string' ? parsed : String(parsed);
  } catch {
    return text.slice(1, -1);
  }
}

function parseYamlScalar(raw: string): string {
  const text = raw.trim();
  if (text.length < 2) return text;
  if (text.startsWith('"') && text.endsWith('"')) return parseDoubleQuotedScalar(text);
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

function isQuoteToggle(ch: string, prev: string | undefined, activeQuote: '"' | "'" | null): boolean {
  if (activeQuote) return ch === activeQuote && prev !== '\\';
  return ch === '"' || ch === "'";
}

function splitInlineYamlItems(inner: string): string[] {
  const items: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (isQuoteToggle(ch, inner[i - 1], quote)) {
      quote = quote ? null : (ch as '"' | "'");
      buf += ch;
    } else if (!quote && ch === ',') {
      items.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) items.push(buf);
  return items;
}

function parseYamlInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return uniqueStrings(splitInlineYamlItems(inner).map(parseYamlScalar));
}

function parseFrontmatterValue(val: string): string | string[] {
  const isInlineArray = val.startsWith('[') && val.endsWith(']');
  return isInlineArray ? parseYamlInlineArray(val) : parseYamlScalar(val);
}

function applyFrontmatterLine(
  line: string,
  fields: Record<string, string | string[]>,
  activeKey: string | null
): string | null {
  const listMatch = /^\s*-\s+(.*)$/.exec(line);
  if (listMatch && activeKey) {
    const target = fields[activeKey];
    if (Array.isArray(target)) target.push(parseYamlScalar(listMatch[1] ?? ''));
    return activeKey;
  }
  const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
  if (!kvMatch) return activeKey;
  const key = kvMatch[1]!;
  const val = (kvMatch[2] ?? '').trim();
  if (!val) {
    fields[key] = [];
    return key;
  }
  fields[key] = parseFrontmatterValue(val);
  return null;
}

function parseFrontmatterBlock(fm: string): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  let activeKey: string | null = null;
  for (const line of fm.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    activeKey = applyFrontmatterLine(line, fields, activeKey);
  }
  return fields;
}

function fmString(fields: Record<string, string | string[]>, key: string): string | undefined {
  const val = fields[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function fmArray(fields: Record<string, string | string[]>, key: string): string[] {
  const val = fields[key];
  if (Array.isArray(val)) return uniqueStrings(val);
  return typeof val === 'string' && val.trim() ? [val.trim()] : [];
}

function inferTitleFromBody(body: string, fallback?: string): string {
  const match = /^#\s+(.+)$/m.exec(body);
  if (match?.[1]?.trim()) return match[1].trim();
  return fallback?.trim() || 'Untitled';
}

function parseSourceChars(raw: string | undefined, fallback: number): number {
  const num = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

export function parseWikiMarkdown(raw: string, fallbackSlug?: string): WikiMarkdownDocument {
  const { frontmatter, body } = splitFrontmatter(raw);
  const fields = frontmatter !== null ? parseFrontmatterBlock(frontmatter) : {};
  const title = fmString(fields, 'title') ?? inferTitleFromBody(body, fallbackSlug);
  const slug = fmString(fields, 'slug') ?? (fallbackSlug?.trim() || slugifyWikiTopic(title));
  const aliases = fmArray(fields, 'aliases');
  const updatedAt = fmString(fields, 'updatedAt') ?? '';
  const sources = fmArray(fields, 'sources');
  const sourceChars = parseSourceChars(fmString(fields, 'sourceChars'), body.length);
  const links = uniqueStrings([...fmArray(fields, 'links'), ...extractWikiLinks(body)]);
  return { title, slug, aliases, updatedAt, sources, sourceChars, links, body };
}

function formatYamlArray(key: string, items: string[]): string {
  const clean = uniqueStrings(items);
  if (clean.length === 0) return `${key}: []`;
  return `${key}:\n${clean.map((item) => `  - ${JSON.stringify(item)}`).join('\n')}`;
}

export function serializeWikiMarkdown(doc: WikiMarkdownDocument): string {
  const mergedLinks = uniqueStrings([...doc.links, ...extractWikiLinks(doc.body)]);
  const header = [
    '---',
    `title: ${JSON.stringify(doc.title)}`,
    `slug: ${JSON.stringify(doc.slug)}`,
    formatYamlArray('aliases', doc.aliases),
    `updatedAt: ${JSON.stringify(doc.updatedAt)}`,
    formatYamlArray('sources', doc.sources),
    `sourceChars: ${Math.max(0, Math.round(doc.sourceChars))}`,
    formatYamlArray('links', mergedLinks),
    '---'
  ].join('\n');
  const trimmedBody = doc.body.trim();
  return trimmedBody ? `${header}\n${trimmedBody}\n` : `${header}\n`;
}

/* -------------------------------------------------------------------------- */
/* Disk Loading & Index Helpers                                               */
/* -------------------------------------------------------------------------- */

function isWikiContentFile(name: string): boolean {
  if (name.startsWith('.')) return false;
  if (extname(name).toLowerCase() !== '.md') return false;
  return name.toLowerCase() !== 'index.md';
}

interface LoadedWikiPage {
  slug: string;
  filePath: string;
  raw: string;
  doc: WikiMarkdownDocument;
}

function loadWikiFiles(wikiRoot: string): LoadedWikiPage[] {
  if (!existsSync(wikiRoot)) return [];
  const loaded: LoadedWikiPage[] = [];
  for (const entry of readdirSync(wikiRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !isWikiContentFile(entry.name)) continue;
    const filePath = join(wikiRoot, entry.name);
    const fileSlug = basename(entry.name, extname(entry.name));
    const raw = readFileSync(filePath, 'utf8');
    const doc = parseWikiMarkdown(raw, fileSlug);
    doc.slug = fileSlug;
    loaded.push({ slug: fileSlug, filePath, raw, doc });
  }
  return loaded;
}

function loadWikiDocumentMap(wikiRoot: string): Map<string, WikiMarkdownDocument> {
  const map = new Map<string, WikiMarkdownDocument>();
  for (const item of loadWikiFiles(wikiRoot)) {
    map.set(item.slug, item.doc);
  }
  return map;
}

function summarizeWikiBody(body: string, fallbackTitle: string): string {
  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || HEADING_LINE_RE.test(trimmed)) continue;
    const cleaned = trimmed.replace(BULLET_LINE_RE, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    return cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
  }
  return fallbackTitle;
}

function toWikiPageSummary(doc: WikiMarkdownDocument, rawChars: number): WikiPageSummary {
  return {
    slug: doc.slug,
    title: doc.title,
    summary: summarizeWikiBody(doc.body, doc.title),
    aliases: [...doc.aliases],
    links: [...doc.links],
    sourceCount: doc.sources.length,
    chars: rawChars,
    updatedAt: doc.updatedAt
  };
}

function formatIndexLine(summary: WikiPageSummary): string {
  return `- [[${summary.slug}]] — ${summary.title}: ${summary.summary}`;
}

function writeWikiIndexFile(wikiRoot: string, pages: Map<string, WikiMarkdownDocument>): string {
  const sorted = [...pages.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const lines = ['# Memory Wiki Index', ''];
  for (const doc of sorted) {
    lines.push(formatIndexLine(toWikiPageSummary(doc, serializeWikiMarkdown(doc).length)));
  }
  const indexPath = join(wikiRoot, 'index.md');
  writeFileNoSymlink(indexPath, `${lines.join('\n')}\n`);
  return indexPath;
}

/* -------------------------------------------------------------------------- */
/* Incremental Consolidation & Borges Map Bloat Guard                         */
/* -------------------------------------------------------------------------- */

function normalizeLineKey(line: string): string {
  return line.replace(BULLET_LINE_RE, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function formatItemBullets(item: WikiConsolidateItem): string[] {
  const lines = item.content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (BULLET_LINE_RE.test(line) || HEADING_LINE_RE.test(line) ? line : `- ${line}`));
  const inlineLinks = new Set(extractWikiLinks(item.content));
  const extraLinks = uniqueStrings(item.links ?? []).filter((link) => !inlineLinks.has(link));
  if (extraLinks.length > 0) {
    const suffix = extraLinks.map((link) => `[[${link}]]`).join(' ');
    if (lines.length > 0) {
      lines[lines.length - 1] = `${lines[lines.length - 1]} ${suffix}`;
    } else {
      lines.push(`- Related: ${suffix}`);
    }
  }
  return lines;
}

function createInitialDoc(slug: string, items: WikiConsolidateItem[], now: string): WikiMarkdownDocument {
  const firstTitle = items.find((item) => item.title?.trim())?.title?.trim();
  const title = firstTitle || items[0]?.topic.trim() || slug;
  return {
    title,
    slug,
    aliases: [],
    updatedAt: now,
    sources: [],
    sourceChars: 0,
    links: [],
    body: `# ${title}`
  };
}

function appendLinesToBody(body: string, newLines: string[]): string {
  if (newLines.length === 0) return body;
  const trimmed = body.trimEnd();
  if (!trimmed) return newLines.join('\n');
  const lastLine = trimmed.split('\n').pop() ?? '';
  const sepStr = HEADING_LINE_RE.test(lastLine.trim()) ? '\n\n' : '\n';
  return `${trimmed}${sepStr}${newLines.join('\n')}`;
}

function mergeItemAliases(doc: WikiMarkdownDocument, aliases?: string[]): boolean {
  if (!aliases?.length) return false;
  const exclude = new Set([doc.title.toLowerCase(), doc.slug.toLowerCase()]);
  const next = uniqueCaseInsensitive([...doc.aliases, ...aliases], exclude);
  if (next.length === doc.aliases.length) return false;
  doc.aliases = next;
  return true;
}

function mergeItemBodyLines(
  doc: WikiMarkdownDocument,
  item: WikiConsolidateItem,
  seenLines: Set<string>
): boolean {
  const newLines: string[] = [];
  for (const line of formatItemBullets(item)) {
    const key = normalizeLineKey(line);
    if (!key || seenLines.has(key)) continue;
    seenLines.add(key);
    newLines.push(line);
  }
  if (newLines.length === 0) return false;
  doc.body = appendLinesToBody(doc.body, newLines);
  return true;
}

function mergeItemSource(
  doc: WikiMarkdownDocument,
  item: WikiConsolidateItem,
  seenSources: Set<string>,
  bodyChanged: boolean
): boolean {
  const sourceId = (item.sourceRef || item.id || '').trim();
  const itemChars = Math.max(0, item.sourceChars ?? item.content.length);
  if (sourceId && !seenSources.has(sourceId)) {
    seenSources.add(sourceId);
    doc.sources.push(sourceId);
    doc.sourceChars += itemChars;
    return true;
  }
  if (!sourceId && bodyChanged) doc.sourceChars += itemChars;
  return false;
}

function mergeItemLinks(doc: WikiMarkdownDocument, links?: string[]): boolean {
  const merged = uniqueStrings([...doc.links, ...(links ?? []), ...extractWikiLinks(doc.body)]);
  if (merged.length === doc.links.length) return false;
  doc.links = merged;
  return true;
}

function applySingleConsolidateItem(
  doc: WikiMarkdownDocument,
  item: WikiConsolidateItem,
  seenLines: Set<string>,
  seenSources: Set<string>
): boolean {
  const aliasChanged = mergeItemAliases(doc, item.aliases);
  const bodyChanged = mergeItemBodyLines(doc, item, seenLines);
  const sourceChanged = mergeItemSource(doc, item, seenSources, bodyChanged);
  const linkChanged = mergeItemLinks(doc, item.links);
  return aliasChanged || bodyChanged || sourceChanged || linkChanged;
}

function mergeItemsIntoPage(
  existing: WikiMarkdownDocument | undefined,
  slug: string,
  items: WikiConsolidateItem[],
  now: string
): { doc: WikiMarkdownDocument; changed: boolean } {
  const doc: WikiMarkdownDocument = existing
    ? { ...existing, aliases: [...existing.aliases], sources: [...existing.sources], links: [...existing.links] }
    : createInitialDoc(slug, items, now);
  let changed = !existing;
  const seenLines = new Set(doc.body.split('\n').map(normalizeLineKey).filter(Boolean));
  const seenSources = new Set(doc.sources);
  for (const item of items) {
    if (applySingleConsolidateItem(doc, item, seenLines, seenSources)) changed = true;
  }
  if (changed) doc.updatedAt = now;
  return { doc, changed };
}

function countBulletLines(lines: string[]): number {
  let count = 0;
  for (const line of lines) {
    if (BULLET_LINE_RE.test(line)) count += 1;
  }
  return count;
}

function findLowestPriorityBulletIndex(lines: string[]): number {
  let fallbackIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!BULLET_LINE_RE.test(line)) continue;
    if (fallbackIdx < 0) fallbackIdx = i;
    if (!line.includes('[verified]') && !line.includes('[[')) return i;
  }
  return fallbackIdx;
}

function dropOneLowPriorityBullet(doc: WikiMarkdownDocument, minBulletsToKeep = 1): boolean {
  const lines = doc.body.split('\n');
  if (countBulletLines(lines) <= minBulletsToKeep) return false;
  const idx = findLowestPriorityBulletIndex(lines);
  if (idx < 0) return false;
  lines.splice(idx, 1);
  doc.body = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  doc.links = extractWikiLinks(doc.body);
  return true;
}

function trimDocMetadataForBudget(doc: WikiMarkdownDocument): boolean {
  if (doc.sources.length > 1) {
    doc.sources = doc.sources.slice(Math.max(1, Math.floor(doc.sources.length / 2)));
    return true;
  }
  if (doc.aliases.length > 0) {
    doc.aliases = doc.aliases.slice(0, Math.floor(doc.aliases.length / 2));
    return true;
  }
  return false;
}

function truncateDocBodyBy(doc: WikiMarkdownDocument, excess: number): boolean {
  if (!doc.body) return false;
  const targetLen = Math.max(0, doc.body.length - Math.max(excess, 8) - 1);
  const nextBody = targetLen > 0 ? `${doc.body.slice(0, targetLen).trimEnd()}…` : '';
  if (nextBody.length >= doc.body.length) return false;
  doc.body = nextBody;
  doc.links = extractWikiLinks(doc.body);
  return true;
}

function compactSinglePageToBudget(doc: WikiMarkdownDocument, budget: number): void {
  let prevLen = serializeWikiMarkdown(doc).length;
  while (prevLen > budget) {
    const excess = prevLen - budget;
    const shrunk =
      dropOneLowPriorityBullet(doc, 1) ||
      trimDocMetadataForBudget(doc) ||
      truncateDocBodyBy(doc, excess);
    const nextLen = serializeWikiMarkdown(doc).length;
    if (!shrunk || nextLen >= prevLen) break;
    prevLen = nextLen;
  }
}

function totalSerializedChars(pages: Map<string, WikiMarkdownDocument>): number {
  let sum = 0;
  for (const doc of pages.values()) sum += serializeWikiMarkdown(doc).length;
  return sum;
}

function canShrinkDoc(doc: WikiMarkdownDocument): boolean {
  return doc.body.length > 0 || doc.sources.length > 1 || doc.aliases.length > 0;
}

function pickLargestCompactionCandidate(
  pages: Map<string, WikiMarkdownDocument>,
  minExtraBullets: number
): WikiMarkdownDocument | null {
  let best: WikiMarkdownDocument | null = null;
  let bestLen = -1;
  for (const doc of pages.values()) {
    if (minExtraBullets > 0 && countBulletLines(doc.body.split('\n')) <= minExtraBullets) continue;
    if (minExtraBullets === 0 && !canShrinkDoc(doc)) continue;
    const len = serializeWikiMarkdown(doc).length;
    if (len > bestLen) {
      bestLen = len;
      best = doc;
    }
  }
  return best;
}

function shrinkOneGlobalStep(pages: Map<string, WikiMarkdownDocument>, excess: number): WikiMarkdownDocument | null {
  const multiBullet = pickLargestCompactionCandidate(pages, 1);
  if (multiBullet && dropOneLowPriorityBullet(multiBullet, 1)) return multiBullet;
  const largest = pickLargestCompactionCandidate(pages, 0);
  if (!largest) return null;
  const step = Math.min(excess, Math.max(24, Math.ceil(excess / 2)));
  const shrunk = trimDocMetadataForBudget(largest) || truncateDocBodyBy(largest, step);
  return shrunk ? largest : null;
}

function enforceGlobalWikiBudget(
  pages: Map<string, WikiMarkdownDocument>,
  totalCap: number,
  dirtySlugs: Set<string>
): boolean {
  let current = totalSerializedChars(pages);
  if (current <= totalCap) return false;
  while (current > totalCap) {
    const target = shrinkOneGlobalStep(pages, current - totalCap);
    const next = totalSerializedChars(pages);
    if (!target || next >= current) break;
    dirtySlugs.add(target.slug);
    current = next;
  }
  return true;
}

function applyBorgesBloatGuard(
  pages: Map<string, WikiMarkdownDocument>,
  dirtySlugs: Set<string>,
  maxPageChars: number,
  maxBloatRatio: number,
  minBudgetFloorChars: number
): { bloatGuarded: boolean; totalSourceChars: number; totalWikiChars: number } {
  let bloatGuarded = false;
  let totalSourceChars = 0;
  for (const doc of pages.values()) {
    totalSourceChars += Math.max(0, doc.sourceChars);
    if (serializeWikiMarkdown(doc).length > maxPageChars) {
      compactSinglePageToBudget(doc, maxPageChars);
      dirtySlugs.add(doc.slug);
      bloatGuarded = true;
    }
  }
  const totalCap = Math.max(minBudgetFloorChars, Math.floor(totalSourceChars * maxBloatRatio));
  if (enforceGlobalWikiBudget(pages, totalCap, dirtySlugs)) {
    bloatGuarded = true;
  }
  return { bloatGuarded, totalSourceChars, totalWikiChars: totalSerializedChars(pages) };
}

function groupConsolidateItems(items: WikiConsolidateItem[]): Map<string, WikiConsolidateItem[]> {
  const grouped = new Map<string, WikiConsolidateItem[]>();
  for (const item of items) {
    const slug = slugifyWikiTopic(item.topic || item.title || item.id);
    const bucket = grouped.get(slug) ?? [];
    bucket.push(item);
    grouped.set(slug, bucket);
  }
  return grouped;
}

function resolveConsolidateBudget(options: ConsolidateWikiOptions) {
  return {
    maxPageChars: Math.max(120, Math.floor(options.maxPageChars ?? DEFAULT_MAX_PAGE_CHARS)),
    maxBloatRatio: Math.max(0.1, options.maxBloatRatio ?? DEFAULT_MAX_BLOAT_RATIO),
    minBudgetFloorChars: Math.max(0, Math.floor(options.minBudgetFloorChars ?? DEFAULT_MIN_BUDGET_FLOOR_CHARS)),
    now: options.now ?? nowIso()
  };
}

export function consolidateWikiPages(options: ConsolidateWikiOptions): WikiConsolidateResult {
  const wikiRoot = validateWikiDir(options.wikiRoot);
  mkdirSync(wikiRoot, { recursive: true });
  const budget = resolveConsolidateBudget(options);
  const pages = loadWikiDocumentMap(wikiRoot);
  const dirtySlugs = new Set<string>();
  for (const [slug, group] of groupConsolidateItems(options.items)) {
    const merged = mergeItemsIntoPage(pages.get(slug), slug, group, budget.now);
    pages.set(slug, merged.doc);
    if (merged.changed) dirtySlugs.add(slug);
  }
  const guard = applyBorgesBloatGuard(
    pages,
    dirtySlugs,
    budget.maxPageChars,
    budget.maxBloatRatio,
    budget.minBudgetFloorChars
  );
  for (const slug of dirtySlugs) {
    const doc = pages.get(slug);
    if (doc) writeFileNoSymlink(join(wikiRoot, `${slug}.md`), serializeWikiMarkdown(doc));
  }
  const indexPath = writeWikiIndexFile(wikiRoot, pages);
  return {
    wikiRoot,
    pagesWritten: [...dirtySlugs].sort(),
    totalPages: pages.size,
    totalWikiChars: guard.totalWikiChars,
    totalSourceChars: guard.totalSourceChars,
    bloatGuarded: guard.bloatGuarded,
    indexPath
  };
}

/* -------------------------------------------------------------------------- */
/* Second-Pass Link Repair & Duplicate Merge                                  */
/* -------------------------------------------------------------------------- */

function normalizeLookupKey(text: string): string {
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
}

function pageDuplicateKeys(doc: WikiMarkdownDocument): string[] {
  const rawKeys = [doc.title, doc.slug, ...doc.aliases].map(normalizeLookupKey).filter(Boolean);
  return uniqueStrings(rawKeys);
}

function findClusterRoot(parent: Map<string, string>, key: string): string {
  let curr = key;
  while (parent.get(curr) && parent.get(curr) !== curr) {
    curr = parent.get(curr)!;
  }
  return curr;
}

function unionSlugs(parent: Map<string, string>, a: string, b: string): void {
  const ra = findClusterRoot(parent, a);
  const rb = findClusterRoot(parent, b);
  if (ra !== rb) parent.set(rb, ra);
}

function groupDuplicateSlugs(pages: Map<string, WikiMarkdownDocument>): string[][] {
  const parent = new Map<string, string>();
  const keyOwner = new Map<string, string>();
  for (const doc of pages.values()) {
    parent.set(doc.slug, doc.slug);
    for (const key of pageDuplicateKeys(doc)) {
      const prev = keyOwner.get(key);
      if (prev) unionSlugs(parent, prev, doc.slug);
      else keyOwner.set(key, doc.slug);
    }
  }
  const clusters = new Map<string, string[]>();
  for (const slug of pages.keys()) {
    const root = findClusterRoot(parent, slug);
    const list = clusters.get(root) ?? [];
    list.push(slug);
    clusters.set(root, list);
  }
  return [...clusters.values()].filter((cluster) => cluster.length > 1);
}

function completenessScore(doc: WikiMarkdownDocument): number {
  return doc.body.length + doc.sources.length * 40 + doc.aliases.length * 10;
}

function compareCanonicalPages(a: WikiMarkdownDocument, b: WikiMarkdownDocument): number {
  const scoreDiff = completenessScore(b) - completenessScore(a);
  if (scoreDiff !== 0) return scoreDiff;
  const ta = Date.parse(a.updatedAt);
  const tb = Date.parse(b.updatedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  return a.slug.length - b.slug.length || a.slug.localeCompare(b.slug);
}

function mergeBodyLinesFromDuplicate(keptBody: string, dupBody: string): string {
  const seen = new Set(keptBody.split('\n').map(normalizeLineKey).filter(Boolean));
  const additions: string[] = [];
  for (const rawLine of dupBody.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^#\s+/.test(trimmed)) continue;
    const key = normalizeLineKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    additions.push(rawLine);
  }
  return appendLinesToBody(keptBody, additions);
}

function mergePageIntoCanonical(kept: WikiMarkdownDocument, dup: WikiMarkdownDocument): void {
  const exclude = new Set([kept.title.toLowerCase(), kept.slug.toLowerCase()]);
  kept.aliases = uniqueCaseInsensitive([...kept.aliases, dup.title, dup.slug, ...dup.aliases], exclude);
  kept.body = mergeBodyLinesFromDuplicate(kept.body, dup.body);
  const existingSources = new Set(kept.sources);
  const newSources = dup.sources.filter((src) => !existingSources.has(src));
  kept.sources = [...kept.sources, ...newSources];
  if (newSources.length > 0 || dup.sources.length === 0) {
    kept.sourceChars += Math.max(0, dup.sourceChars);
  }
  kept.links = uniqueStrings([...kept.links, ...dup.links, ...extractWikiLinks(kept.body)]);
  if (dup.updatedAt && (!kept.updatedAt || dup.updatedAt > kept.updatedAt)) {
    kept.updatedAt = dup.updatedAt;
  }
}

function mergeDuplicateWikiPages(
  wikiRoot: string,
  pages: Map<string, WikiMarkdownDocument>,
  dirtySlugs: Set<string>
): { mergedDuplicates: Array<{ kept: string; merged: string }>; redirectMap: Map<string, string> } {
  const mergedDuplicates: Array<{ kept: string; merged: string }> = [];
  const redirectMap = new Map<string, string>();
  for (const cluster of groupDuplicateSlugs(pages)) {
    const docs = cluster.map((slug) => pages.get(slug)!).sort(compareCanonicalPages);
    const kept = docs[0]!;
    for (const dup of docs.slice(1)) {
      mergePageIntoCanonical(kept, dup);
      redirectMap.set(dup.slug, kept.slug);
      redirectMap.set(slugifyWikiTopic(dup.title), kept.slug);
      mergedDuplicates.push({ kept: kept.slug, merged: dup.slug });
      pages.delete(dup.slug);
      dirtySlugs.add(kept.slug);
      try {
        unlinkSync(join(wikiRoot, `${dup.slug}.md`));
      } catch {
        /* ignore missing duplicate file */
      }
    }
  }
  return { mergedDuplicates, redirectMap };
}

function pushCjkTokens(lower: string, out: string[]): void {
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    out.push(run);
    for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
  }
}

function extractTokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.normalize('NFKC').toLowerCase();
  for (const match of lower.match(/[a-z0-9]{2,}/g) ?? []) out.push(match);
  pushCjkTokens(lower, out);
  if (out.length === 0) {
    for (const ch of lower.match(/[\u4e00-\u9fff]/g) ?? []) out.push(ch);
  }
  return uniqueStrings(out);
}

function pairTokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const minLen = Math.min(a.length, b.length);
  if (minLen >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.85;
  return 0;
}

function bestTokenHit(token: string, candidates: string[]): number {
  let best = 0;
  for (const cand of candidates) {
    const sim = pairTokenSimilarity(token, cand);
    if (sim > best) best = sim;
  }
  return best;
}

function tokenFieldF1(targetTokens: string[], fieldTokens: string[]): number {
  if (targetTokens.length === 0 || fieldTokens.length === 0) return 0;
  let sum = 0;
  for (const tok of targetTokens) sum += bestTokenHit(tok, fieldTokens);
  const precision = sum / targetTokens.length;
  const recall = sum / fieldTokens.length;
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

function bestPageTokenScore(targetTokens: string[], doc: WikiMarkdownDocument): number {
  const fields = [doc.slug, doc.title, ...doc.aliases];
  let best = 0;
  for (const field of fields) {
    const score = tokenFieldF1(targetTokens, extractTokens(field));
    if (score > best) best = score;
  }
  return best;
}

function findStrongTokenMatch(
  target: string,
  sourceSlug: string,
  pages: WikiMarkdownDocument[]
): string | undefined {
  const targetTokens = extractTokens(target);
  if (targetTokens.length === 0) return undefined;
  let bestSlug: string | undefined;
  let bestScore = 0;
  let secondScore = 0;
  for (const doc of pages) {
    if (doc.slug === sourceSlug) continue;
    const score = bestPageTokenScore(targetTokens, doc);
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestSlug = doc.slug;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (bestScore < 0.55 || bestScore - secondScore < 0.05) return undefined;
  return bestSlug;
}

interface WikiLinkLookup {
  pages: Map<string, WikiMarkdownDocument>;
  pageList: WikiMarkdownDocument[];
  redirectMap: Map<string, string>;
  byNormTitle: Map<string, string>;
  byNormAlias: Map<string, string>;
}

function buildLinkLookup(pages: Map<string, WikiMarkdownDocument>, redirectMap: Map<string, string>): WikiLinkLookup {
  const byNormTitle = new Map<string, string>();
  const byNormAlias = new Map<string, string>();
  const pageList = [...pages.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  for (const doc of pageList) {
    const normTitle = normalizeLookupKey(doc.title);
    if (normTitle && !byNormTitle.has(normTitle)) byNormTitle.set(normTitle, doc.slug);
    for (const alias of doc.aliases) {
      const normAlias = normalizeLookupKey(alias);
      if (normAlias && !byNormAlias.has(normAlias)) byNormAlias.set(normAlias, doc.slug);
    }
  }
  return { pages, pageList, redirectMap, byNormTitle, byNormAlias };
}

function resolveDanglingTarget(target: string, sourceSlug: string, lookup: WikiLinkLookup): string | undefined {
  const slugified = slugifyWikiTopic(target);
  const redirected = lookup.redirectMap.get(target) ?? lookup.redirectMap.get(slugified);
  if (redirected && lookup.pages.has(redirected)) return redirected;
  if (lookup.pages.has(slugified)) return slugified;
  const normKey = normalizeLookupKey(target);
  const direct = lookup.byNormTitle.get(normKey) ?? lookup.byNormAlias.get(normKey);
  if (direct) return direct;
  return findStrongTokenMatch(target, sourceSlug, lookup.pageList);
}

interface LinkRepairAccum {
  repointedLinks: Array<{ page: string; from: string; to: string }>;
  brokenRemaining: Array<{ page: string; target: string }>;
  seenRepointed: Set<string>;
  seenBroken: Set<string>;
}

function recordRepointed(acc: LinkRepairAccum, page: string, from: string, to: string): void {
  const key = `${page}\0${from}\0${to}`;
  if (acc.seenRepointed.has(key)) return;
  acc.seenRepointed.add(key);
  acc.repointedLinks.push({ page, from, to });
}

function recordBroken(acc: LinkRepairAccum, page: string, target: string): void {
  const key = `${page}\0${target}`;
  if (acc.seenBroken.has(key)) return;
  acc.seenBroken.add(key);
  acc.brokenRemaining.push({ page, target });
}

function repairSinglePageLinks(
  doc: WikiMarkdownDocument,
  lookup: WikiLinkLookup,
  acc: LinkRepairAccum
): boolean {
  let changed = false;
  const nextBody = doc.body.replace(WIKI_LINK_RE, (full, rawTarget: string, suffix: string) => {
    const target = rawTarget.trim();
    if (!target || lookup.pages.has(target)) return full;
    const resolved = resolveDanglingTarget(target, doc.slug, lookup);
    if (!resolved) {
      recordBroken(acc, doc.slug, target);
      return full;
    }
    recordRepointed(acc, doc.slug, target, resolved);
    changed = true;
    return `[[${resolved}${suffix}]]`;
  });
  const nextLinks = repairFrontmatterLinks(doc, nextBody, lookup, acc);
  if (nextBody !== doc.body || nextLinks.join('\0') !== doc.links.join('\0')) {
    doc.body = nextBody;
    doc.links = nextLinks;
    changed = true;
  }
  return changed;
}

function repairFrontmatterLinks(
  doc: WikiMarkdownDocument,
  repairedBody: string,
  lookup: WikiLinkLookup,
  acc: LinkRepairAccum
): string[] {
  const out = [...extractWikiLinks(repairedBody)];
  for (const link of doc.links) {
    if (lookup.pages.has(link)) {
      out.push(link);
      continue;
    }
    const resolved = resolveDanglingTarget(link, doc.slug, lookup);
    if (resolved) {
      recordRepointed(acc, doc.slug, link, resolved);
      out.push(resolved);
    } else {
      recordBroken(acc, doc.slug, link);
      out.push(link);
    }
  }
  return uniqueStrings(out);
}

export function repairWikiLinks(wikiRoot: string): WikiRepairReport {
  const safeRoot = validateWikiDir(wikiRoot);
  const indexPath = join(safeRoot, 'index.md');
  if (!existsSync(safeRoot)) {
    return {
      wikiRoot: safeRoot,
      repointedLinks: [],
      mergedDuplicates: [],
      brokenRemaining: [],
      pageCount: 0,
      indexPath
    };
  }
  const pages = loadWikiDocumentMap(safeRoot);
  const dirtySlugs = new Set<string>();
  const { mergedDuplicates, redirectMap } = mergeDuplicateWikiPages(safeRoot, pages, dirtySlugs);
  const lookup = buildLinkLookup(pages, redirectMap);
  const acc: LinkRepairAccum = {
    repointedLinks: [],
    brokenRemaining: [],
    seenRepointed: new Set(),
    seenBroken: new Set()
  };
  for (const doc of lookup.pageList) {
    if (repairSinglePageLinks(doc, lookup, acc)) dirtySlugs.add(doc.slug);
  }
  for (const slug of dirtySlugs) {
    const doc = pages.get(slug);
    if (doc) writeFileNoSymlink(join(safeRoot, `${slug}.md`), serializeWikiMarkdown(doc));
  }
  writeWikiIndexFile(safeRoot, pages);
  return {
    wikiRoot: safeRoot,
    repointedLinks: acc.repointedLinks,
    mergedDuplicates,
    brokenRemaining: acc.brokenRemaining,
    pageCount: pages.size,
    indexPath
  };
}

/* -------------------------------------------------------------------------- */
/* List, Search, Read & Compact Index Rendering                               */
/* -------------------------------------------------------------------------- */

function compareSummaryOrder(a: WikiPageSummary, b: WikiPageSummary): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
  return a.slug.localeCompare(b.slug);
}

export function listWikiPages(wikiRoot: string): WikiPageSummary[] {
  const safeRoot = tryValidateWikiRoot(wikiRoot);
  if (!safeRoot) return [];
  return loadWikiFiles(safeRoot)
    .map((item) => toWikiPageSummary(item.doc, item.raw.length))
    .sort(compareSummaryOrder);
}

function isSafeSlugName(slug: string): boolean {
  const trimmed = slug.trim();
  if (!trimmed || trimmed.startsWith('.')) return false;
  return !/[\0/\\]|\.\./.test(trimmed);
}

function tryValidateWikiRoot(wikiRoot: string): string | null {
  if (!wikiRoot?.trim()) return null;
  try {
    const safeRoot = validateWikiDir(wikiRoot);
    return existsSync(safeRoot) ? safeRoot : null;
  } catch {
    return null;
  }
}

function verifyRealTargetInsideRoot(safeRoot: string, candidate: string): string | null {
  if (dirname(candidate) !== safeRoot || !existsSync(candidate)) return null;
  const realRoot = realpathSync(safeRoot);
  const realTarget = realpathSync(candidate);
  if (!realTarget.startsWith(realRoot + sep)) return null;
  return statSync(realTarget).isFile() ? realTarget : null;
}

function resolveSafePagePath(wikiRoot: string, slug: string): string | null {
  if (!isSafeSlugName(slug)) return null;
  const safeRoot = tryValidateWikiRoot(wikiRoot);
  if (!safeRoot) return null;
  const candidate = resolve(safeRoot, `${slug.trim()}.md`);
  return verifyRealTargetInsideRoot(safeRoot, candidate);
}

export function getWikiPage(wikiRoot: string, slug: string): WikiPage | null {
  const filePath = resolveSafePagePath(wikiRoot, slug);
  if (!filePath) return null;
  const raw = readFileSync(filePath, 'utf8');
  const doc = parseWikiMarkdown(raw, slug.trim());
  doc.slug = slug.trim();
  return {
    ...toWikiPageSummary(doc, raw.length),
    content: doc.body,
    sources: [...doc.sources]
  };
}

function queryTokenCoverage(queryTokens: string[], text: string): number {
  if (queryTokens.length === 0) return 0;
  const targetTokens = extractTokens(text);
  if (targetTokens.length === 0) return 0;
  let hits = 0;
  for (const tok of queryTokens) hits += bestTokenHit(tok, targetTokens);
  return hits / queryTokens.length;
}

function scoreWikiPage(doc: WikiMarkdownDocument, queryLower: string, queryTokens: string[]): number {
  let score = 0;
  if (doc.title.toLowerCase().includes(queryLower)) score += 3.0;
  if (doc.slug.toLowerCase().includes(queryLower)) score += 2.5;
  if (doc.aliases.some((alias) => alias.toLowerCase().includes(queryLower))) score += 2.5;
  if (doc.body.toLowerCase().includes(queryLower)) score += 1.5;
  score += 2.0 * queryTokenCoverage(queryTokens, doc.title);
  score += 1.8 * queryTokenCoverage(queryTokens, doc.aliases.join(' '));
  score += 1.5 * queryTokenCoverage(queryTokens, doc.slug);
  score += 1.0 * queryTokenCoverage(queryTokens, doc.body);
  return score;
}

function findExcerptMatchIndex(bodyLower: string, queryLower: string, queryTokens: string[]): number {
  const exact = bodyLower.indexOf(queryLower);
  if (exact >= 0) return exact;
  for (const tok of queryTokens) {
    const idx = bodyLower.indexOf(tok);
    if (idx >= 0) return idx;
  }
  return 0;
}

function buildSearchExcerpt(body: string, queryLower: string, queryTokens: string[], maxLen = 240): string {
  const cleaned = body.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const hitIdx = findExcerptMatchIndex(cleaned.toLowerCase(), queryLower, queryTokens);
  const start = Math.max(0, hitIdx - 60);
  const slice = cleaned.slice(start, start + maxLen).trim();
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < cleaned.length ? '…' : ''}`;
}

function clampSearchLimit(limit: number): number {
  return Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 50) : 5;
}

function collectScoredWikiPages(
  wikiRoot: string,
  queryLower: string,
  queryTokens: string[]
): Array<{ doc: WikiMarkdownDocument; score: number }> {
  const scored: Array<{ doc: WikiMarkdownDocument; score: number }> = [];
  for (const item of loadWikiFiles(wikiRoot)) {
    const score = scoreWikiPage(item.doc, queryLower, queryTokens);
    if (score > 0) scored.push({ doc: item.doc, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.doc.updatedAt.localeCompare(a.doc.updatedAt) ||
      a.doc.slug.localeCompare(b.doc.slug)
  );
  return scored;
}

export function searchWikiPages(wikiRoot: string, query: string, limit = 5): WikiSearchHit[] {
  const trimmed = typeof query === 'string' ? query.trim() : '';
  const safeRoot = trimmed ? tryValidateWikiRoot(wikiRoot) : null;
  if (!safeRoot) return [];
  const queryLower = trimmed.toLowerCase();
  const queryTokens = extractTokens(trimmed);
  const scored = collectScoredWikiPages(safeRoot, queryLower, queryTokens);
  return scored.slice(0, clampSearchLimit(limit)).map(({ doc, score }) => ({
    slug: doc.slug,
    title: doc.title,
    ref: `memory:wiki:${doc.slug}`,
    excerpt: buildSearchExcerpt(doc.body, queryLower, queryTokens),
    score: Number(score.toFixed(4)),
    links: [...doc.links]
  }));
}

export function readWikiPage(
  wikiRoot: string,
  slug: string,
  offset?: number,
  limit?: number
): WikiPageReadResult | null {
  const filePath = resolveSafePagePath(wikiRoot, slug);
  if (!filePath) return null;
  const raw = readFileSync(filePath, 'utf8');
  const doc = parseWikiMarkdown(raw, slug.trim());
  doc.slug = slug.trim();
  return {
    slug: doc.slug,
    title: doc.title,
    ref: `memory:wiki:${doc.slug}`,
    links: [...doc.links],
    ...sourcePage(raw, offset, limit)
  };
}

function fitIndexLines(pages: WikiPageSummary[], header: string, maxChars: number): string {
  const lines = [header];
  let used = header.length;
  for (let i = 0; i < pages.length; i += 1) {
    const line = formatIndexLine(pages[i]!);
    const remaining = pages.length - i - 1;
    const moreNote = remaining > 0 ? `\n- … (+${remaining} more)` : '';
    if (used + 1 + line.length + moreNote.length > maxChars) {
      const overflow = `\n- … (+${pages.length - i} more)`;
      if (used + overflow.length <= maxChars) lines.push(`- … (+${pages.length - i} more)`);
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  const out = lines.join('\n');
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

export function renderWikiIndex(wikiRoot: string, maxChars = DEFAULT_WIKI_INDEX_MAX_CHARS): string {
  const budget = Math.floor(maxChars);
  if (!Number.isFinite(budget) || budget <= 0) return '';
  const pages = listWikiPages(wikiRoot);
  if (pages.length === 0) return '';
  const header = `## Memory Wiki (${pages.length})`;
  if (header.length >= budget) return header.slice(0, budget);
  return fitIndexLines(pages, header, budget);
}
