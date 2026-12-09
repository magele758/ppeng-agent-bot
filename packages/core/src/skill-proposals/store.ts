/**
 * File-backed skill proposal queue: one JSON file per proposal under
 * `stateDir/skill-proposals/`, approved skills under `stateDir/skills/<name>/SKILL.md`.
 *
 * Why files (not daemon_control KV): bodies are up to ~20k chars and each decision
 * rewrites a single record; a KV row would rewrite the whole queue on every change.
 * Files keep the queue inspectable next to the installed skills and need no SQL migration.
 * Settings (tiny) stay in KV.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { FileRejectionLedger } from '../guard/rejection-ledger.js';
import { botSkillId } from '../skills/bot-scope.js';
import { builtinSkills, mergeSkillsByName, parseSkillFrontmatter } from '../skills/builtin-skills.js';
import { evaluateSkillRoutingNonRegression } from '../skills/skill-eval.js';
import { manifestForSkillFile } from '../skills/skill-manifest.js';
import { createId, nowIso } from '../id.js';
import type { SkillSpec } from '../types.js';
import {
  SKILL_PROPOSAL_MAX_PENDING,
  SkillProposalError,
  findSecretLikeContent,
  isValidSkillProposalName,
  validateSkillProposalDraft,
  type SkillProposalDraft
} from './validate.js';

export type SkillProposalStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

/** Outcome of deleting the installed skill directory on revoke. */
export type SkillRevokeOutcome = 'removed' | 'missing' | 'foreign';
export type SkillProposalKind = 'new' | 'update';

export interface SkillProposalRecord {
  id: string;
  captureId?: string;
  ownerBotId?: string;
  sharedBotIds?: string[];
  name: string;
  description: string;
  body: string;
  sessionId: string;
  agentId?: string;
  kind: SkillProposalKind;
  /** Existing skill this proposal updates (same name already in the catalog). */
  replaces?: { name: string; source?: string };
  status: SkillProposalStatus;
  createdAt: string;
  decidedAt?: string;
  rejectReason?: string;
  /** Set when an approved proposal is revoked (the approval time stays in `decidedAt`). */
  revokedAt?: string;
  revokeOutcome?: SkillRevokeOutcome;
  /** Path relative to stateDir, set once approved. */
  installedPath?: string;
  /** Previous SKILL.md copied to SKILL.md.<timestamp>.prev before an overwrite. Relative to stateDir. */
  archivedSkillPath?: string;
}

export type SkillProposalSummary = Omit<SkillProposalRecord, 'body'> & { bodyPreview: string; bodyChars: number };

const ID_RE = /^sp_[0-9a-f]{32}$/;
const PREVIEW_CHARS = 400;

export function userSkillsDir(stateDir: string): string {
  return join(stateDir, 'skills');
}

export function skillProposalsDir(stateDir: string): string {
  return join(stateDir, 'skill-proposals');
}

export function isSkillProposalId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

export function summarizeSkillProposal(record: SkillProposalRecord): SkillProposalSummary {
  const { body, ...rest } = record;
  return { ...rest, bodyPreview: body.slice(0, PREVIEW_CHARS), bodyChars: body.length };
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

export function renderSkillMarkdown(record: SkillProposalRecord): string {
  const skillName = record.replaces?.name ?? record.name;
  const description = record.description.replace(/"/g, "'");
  return [
    '---',
    `name: ${skillName}`,
    `description: "${description}"`,
    `proposed-by-session: ${record.sessionId}`,
    `approved-at: ${record.decidedAt ?? nowIso()}`,
    `proposal-id: ${record.id}`,
    ...(record.ownerBotId ? [`owner-bot: ${record.ownerBotId}`, `shared-bots: ${JSON.stringify(record.sharedBotIds ?? [])}`] : []),
    '---',
    '',
    record.body,
    ''
  ].join('\n');
}

export interface CreateSkillProposalInput extends SkillProposalDraft {
  captureId?: string;
  ownerBotId?: string;
  sharedBotIds?: string[];
  sessionId: string;
  agentId?: string;
  replaces?: { name: string; source?: string };
}

function revokingSkillPath(stateDir: string, record: SkillProposalRecord): string {
  const name = record.ownerBotId ? join('.bots', botSkillId(record.ownerBotId, record.name)) : record.name;
  return join(userSkillsDir(stateDir), name);
}

function moveApprovedRevokeBack(status: string, backup: string, target: string): boolean {
  if (status !== 'approved' || existsSync(target)) return false;
  renameSync(backup, target);
  return true;
}

function dropRevokedJournal(status: string, backup: string): void {
  if (status === 'revoked') rmSync(backup, { recursive: true, force: true });
}

export function skillRejectionLedgerPath(stateDir: string): string {
  return join(stateDir, 'skill-rejection-ledger.jsonl');
}

export interface SkillRoutingAnchor {
  query: string;
  expectedSkill: string;
}

export interface SkillRoutingRegression {
  code: 'routing_regression';
  displaced: string[];
  message: string;
}

export interface SkillProposalStoreOptions {
  /** Catalog the install can displace. Callers that know the live catalog (capture, daydream, learning, HTTP approve) pass it here. */
  listCatalogSkills?: () => SkillSpec[];
  /** Test seam. Production copies with copyFileSync and aborts the install when that copy throws. */
  copyFile?: (source: string, destination: string) => void;
}

export interface SkillProposalApproveOptions {
  allowSectionRewrite?: boolean;
  existingSkills?: SkillSpec[];
}

const SECTION_REWRITE_RE = /\[rewrite-sections\]/i;

export function sectionRewriteRequested(summary: string | undefined, allowSectionRewrite?: boolean): boolean {
  if (allowSectionRewrite === false) return false;
  if (allowSectionRewrite === true) return true;
  return SECTION_REWRITE_RE.test(summary ?? '');
}

function confirmedSectionSummary(record: SkillProposalRecord): string {
  const extra = record as SkillProposalRecord & {
    summary?: unknown;
    metadata?: { allowSectionRewrite?: unknown; summary?: unknown };
  };
  if (extra.metadata?.allowSectionRewrite === true) return '[rewrite-sections]';
  if (typeof extra.summary === 'string') return extra.summary;
  if (typeof extra.metadata?.summary === 'string') return extra.metadata.summary;
  return '';
}

function catalogWithCandidate(existingSkills: SkillSpec[], candidate: SkillSpec): SkillSpec[] {
  const index = existingSkills.findIndex((skill) => skill.name === candidate.name);
  if (index < 0) return [...existingSkills, candidate];
  const next = existingSkills.slice();
  next[index] = candidate;
  return next;
}

function canDisplace(candidate: SkillSpec, skill: SkillSpec): boolean {
  if (skill.name === candidate.name) return false;
  if (!skill.ownerBotId || skill.ownerBotId === candidate.ownerBotId) return true;
  return skill.source === 'workspace' || skill.source === 'builtin' || skill.source === 'agents';
}

function stripSkillName(text: string, name: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!name.trim()) return trimmed;
  const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return trimmed.replace(new RegExp(escaped, 'ig'), ' ').replace(/\s+/g, ' ').trim();
}

function nonNameQueries(skill: SkillSpec): string[] {
  const name = skill.name.trim().toLowerCase();
  const triggers = [...(skill.triggerWords ?? [])]
    .map((word) => word.replace(/\s+/g, ' ').trim())
    .filter((word) => word.length >= 3 && !word.toLowerCase().includes(name))
    .sort((left, right) => right.length - left.length || left.localeCompare(right));
  if (triggers.length > 0) return triggers.slice(0, 3);
  const description = stripSkillName(skill.description ?? '', skill.name);
  return description.length >= 3 ? [description] : [];
}

function bodyAnchorFragments(skill: SkillSpec): string[] {
  const source = (skill.content ?? '').trim();
  if (!source) return [];
  const seen = new Set<string>();
  const fragments: string[] = [];
  for (const piece of source.split(/\n+|(?<=[.!?。！？])\s+/)) {
    const cleaned = piece
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*(?:[-*]|\d+[.)])\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const stripped = stripSkillName(cleaned, skill.name);
    if (stripped.length < 12 || !/[a-z0-9\u4e00-\u9fff]/i.test(stripped)) continue;
    const key = stripped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fragments.push(stripped.slice(0, 160));
  }
  return fragments.sort((left, right) => right.length - left.length || left.localeCompare(right)).slice(0, 3);
}

function rawNameQueries(skill: SkillSpec): string[] {
  const raw = [skill.description ?? '', ...(skill.triggerWords ?? [])]
    .map((word) => word.replace(/\s+/g, ' ').trim())
    .filter((word) => word.length >= 3)
    .sort((left, right) => right.length - left.length || left.localeCompare(right));
  return raw.length > 0 ? [raw[0]!] : [];
}

function autoAnchorsForSkill(skill: SkillSpec): SkillRoutingAnchor[] {
  const primary = nonNameQueries(skill);
  const queries = primary.length > 0 ? primary : bodyAnchorFragments(skill);
  const chosen = queries.length > 0 ? queries : rawNameQueries(skill);
  return chosen.map((query) => ({ query, expectedSkill: skill.name }));
}

/**
 * Install gate. Anchors come from trigger words or a name-stripped description.
 * Rank-1 loss and over-trigger both fail. Workspace skills and same-owner siblings are in scope.
 */
export function checkCandidateSkillRoutingRegression(input: {
  candidate: SkillSpec;
  existingSkills: SkillSpec[];
  anchorQueries?: SkillRoutingAnchor[];
  topK?: number;
}): SkillRoutingRegression | undefined {
  const existingSkills = input.existingSkills ?? [];
  const explicit = (input.anchorQueries ?? [])
    .filter((anchor) => anchor.query?.trim() && anchor.expectedSkill?.trim())
    .map((anchor) => ({ query: anchor.query.trim(), expectedSkill: anchor.expectedSkill.trim() }));
  const displaceable = existingSkills.filter((skill) => canDisplace(input.candidate, skill));
  const anchors = [...explicit, ...displaceable.flatMap(autoAnchorsForSkill)];
  if (anchors.length === 0) return undefined;
  const topK = input.topK && input.topK > 0 ? Math.floor(input.topK) : 5;
  const report = evaluateSkillRoutingNonRegression({
    baselineSkills: existingSkills,
    candidateSkills: catalogWithCandidate(existingSkills, input.candidate),
    anchors,
    topK,
    mode: 'hybrid'
  });
  if (report.passed) return undefined;
  const names = [...new Set([
    ...report.hurtAnchors.map((anchor) => anchor.expectedSkill),
    ...report.overTriggeredAnchors.map((anchor) => anchor.expectedSkill)
  ])].sort();
  if (names.length === 0) return undefined;
  return {
    code: 'routing_regression',
    displaced: names,
    message: `routing_regression: candidate "${input.candidate.name}" displaces existing shortlist skills: ${names.join(', ')}`
  };
}

function stripFencedCode(markdown: string): string {
  const kept: string[] = [];
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) kept.push(line);
  }
  return kept.join('\n');
}

function stemToken(token: string): string {
  const stemmed = token.replace(/(?:ing|es|s)$/i, '');
  return stemmed.length >= 4 ? stemmed : token;
}

const HEADING_STOP = new Set([
  'check', 'run', 'use', 'step', 'steps', 'note', 'notes', 'guide', 'how',
  'make', 'set', 'get', 'list', 'verify', 'ensure', 'update', 'do', 'the',
  'for', 'and', 'with'
]);

function headingStems(heading: string): string[] {
  return heading
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((token) => token.length >= 3)
    .map(stemToken)
    .filter((token) => !HEADING_STOP.has(token));
}

function headingsMatch(left: string, right: string): boolean {
  if (left.trim().toLowerCase() === right.trim().toLowerCase()) return true;
  const existing = headingStems(left);
  const incoming = headingStems(right);
  for (const token of existing) {
    for (const other of incoming) {
      if (token === other) return true;
      const short = token.length <= other.length ? token : other;
      const long = short === token ? other : token;
      if (short.length >= 5 && long.startsWith(short)) return true;
    }
  }
  return false;
}

function extractMasteredHeadings(markdown: string): string[] {
  const seen = new Set<string>();
  const headings: string[] = [];
  for (const match of stripFencedCode(markdown).matchAll(/^#{2,3}[ \t]+(.+?)[ \t]*$/gm)) {
    const text = (match[1] ?? '').replace(/\s+/g, ' ').trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    headings.push(text);
  }
  return headings;
}

/** Update-path check. Fenced examples are ignored. Verb wording is not an opt-out. */
export function findHeadingRegression(
  existingMarkdown: string | undefined,
  distilledBody: string,
  summary: string,
  options?: { allowSectionRewrite?: boolean }
): string | undefined {
  if (!existingMarkdown || sectionRewriteRequested(summary, options?.allowSectionRewrite)) return undefined;
  const existing = extractMasteredHeadings(existingMarkdown);
  if (existing.length < 2) return undefined;
  const incoming = extractMasteredHeadings(distilledBody);
  const dropped = unmatchedHeadingCount(existing, incoming);
  if (dropped / existing.length <= 0.5) return undefined;
  return `heading_regression: distilled body drops ${dropped} of ${existing.length} mastered H2/H3 headings`;
}

function unmatchedHeadingCount(existing: string[], incoming: string[]): number {
  const used = new Set<number>();
  let dropped = 0;
  for (const heading of existing) {
    const index = incoming.findIndex((next, at) => !used.has(at) && headingsMatch(heading, next));
    if (index < 0) {
      dropped += 1;
      continue;
    }
    used.add(index);
  }
  return dropped;
}

function candidateFromProposal(record: SkillProposalRecord): SkillSpec {
  return {
    id: record.name,
    name: record.name,
    description: record.description,
    content: record.body,
    ownerBotId: record.ownerBotId,
    source: 'user'
  };
}

function metaString(meta: Record<string, string | string[] | undefined>, key: string): string | undefined {
  const value = meta[key];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) return value.find((item) => item.trim())?.trim();
  return undefined;
}

function metaList(meta: Record<string, string | string[] | undefined>, keys: string[]): string[] | undefined {
  const values: string[] = [];
  for (const key of keys) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim()) values.push(value.trim());
    else if (Array.isArray(value)) values.push(...value.map((item) => item.trim()).filter(Boolean));
  }
  const deduped = [...new Set(values)];
  return deduped.length > 0 ? deduped : undefined;
}

function collectSkillFiles(rootDir: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile() && entry.name === 'SKILL.md') files.push(fullPath);
    }
  }
  return files;
}

function skillFromMarkdown(file: string, source: NonNullable<SkillSpec['source']>): SkillSpec | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parseSkillFrontmatter(text);
  const meta = parsed.meta as Record<string, string | string[] | undefined>;
  if (!manifestForSkillFile(dirname(file), meta as Record<string, unknown>).ok) return undefined;
  const folder = basename(dirname(file));
  const name = metaString(meta, 'name') ?? (folder || `${source}-skill`);
  const ownerBotId = source === 'user' ? metaString(meta, 'owner-bot') : undefined;
  const id = ownerBotId ? botSkillId(ownerBotId, name) : metaString(meta, 'id') ?? name;
  return {
    id,
    ownerBotId,
    name,
    description: metaString(meta, 'description') ?? `${source} skill`,
    content: parsed.body,
    source,
    triggerWords: metaList(meta, ['triggerWords', 'trigger_words', 'trigger-words', 'triggers', 'keywords'])
  };
}

function readSkillTree(rootDir: string, source: NonNullable<SkillSpec['source']>): SkillSpec[] {
  if (!existsSync(rootDir)) return [];
  return collectSkillFiles(rootDir)
    .map((file) => skillFromMarkdown(file, source))
    .filter((skill): skill is SkillSpec => Boolean(skill))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function discoverRepoRoot(): string | undefined {
  const cwd = process.cwd();
  if (existsSync(join(cwd, 'packages', 'core', 'package.json')) && existsSync(join(cwd, 'skills'))) return cwd;
  return undefined;
}

/** Builtin + workspace + on-disk user skills. Used when approve() is not given a catalog. */
export function loadProposalGuardCatalog(stateDir: string, repoRoot = discoverRepoRoot()): SkillSpec[] {
  const user = readSkillTree(join(stateDir, 'skills'), 'user');
  const workspace = repoRoot ? readSkillTree(join(repoRoot, 'skills'), 'workspace') : [];
  return mergeSkillsByName(mergeSkillsByName(builtinSkills, workspace), user);
}

export class SkillProposalStore {
  private readonly rejections: FileRejectionLedger;
  private readonly listCatalogSkills?: () => SkillSpec[];
  private readonly copyFile: (source: string, destination: string) => void;
  constructor(private readonly stateDir: string, options: SkillProposalStoreOptions = {}) {
    this.listCatalogSkills = options.listCatalogSkills;
    this.copyFile = options.copyFile ?? copyFileSync;
    this.rejections = new FileRejectionLedger(skillRejectionLedgerPath(stateDir), 12);
    const directory = skillProposalsDir(stateDir);
    if (!existsSync(directory)) return;
    for (const file of readdirSync(directory).filter(name => /^sp_[a-f0-9]{32}\.revoking$/.test(name))) {
      this.restoreRevokingFile(file);
    }
  }

  private restoreRevokingFile(file: string): void {
    const record = this.get(file.replace(/\.revoking$/, ''));
    if (!record || !isValidSkillProposalName(record.name)) return;
    const backup = join(skillProposalsDir(this.stateDir), file);
    const target = revokingSkillPath(this.stateDir, record);
    if (moveApprovedRevokeBack(record.status, backup, target)) return;
    dropRevokedJournal(record.status, backup);
  }

  private recordPath(id: string): string {
    return join(skillProposalsDir(this.stateDir), `${id}.json`);
  }

  private write(record: SkillProposalRecord): void {
    mkdirSync(skillProposalsDir(this.stateDir), { recursive: true });
    atomicWrite(this.recordPath(record.id), JSON.stringify(record, null, 2));
  }

  list(filter?: { status?: SkillProposalStatus }): SkillProposalRecord[] {
    let files: string[];
    try {
      files = readdirSync(skillProposalsDir(this.stateDir));
    } catch {
      return [];
    }
    const out: SkillProposalRecord[] = [];
    for (const file of files) {
      const id = file.endsWith('.json') ? file.slice(0, -5) : '';
      if (!isSkillProposalId(id)) continue;
      const rec = this.get(id);
      if (rec && (!filter?.status || rec.status === filter.status)) out.push(rec);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): SkillProposalRecord | undefined {
    if (!isSkillProposalId(id)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.recordPath(id), 'utf8')) as SkillProposalRecord;
      return parsed && parsed.id === id ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private rejectionScope(ownerBotId?: string): string {
    return `skill:${ownerBotId || 'global'}`;
  }

  private rememberRejection(
    record: { ownerBotId?: string; name?: string; description?: string; body?: string },
    reason: string,
    details?: string
  ): void {
    try {
      const text = [record.name, record.description, record.body].filter((part) => typeof part === 'string' && part.trim()).join('\n');
      this.rejections.record({
        scope: this.rejectionScope(record.ownerBotId),
        text: text || reason,
        reason,
        ...(details ? { details } : {})
      });
    } catch {
      // A ledger write must not hide the original review decision.
    }
  }

  private archiveExistingSkill(path: string): string | undefined {
    if (!existsSync(path)) return undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let backup = `${path}.${stamp}.prev`;
    let n = 0;
    while (existsSync(backup)) {
      n += 1;
      backup = `${path}.${stamp}-${n}.prev`;
    }
    try {
      this.copyFile(path, backup);
      return backup;
    } catch (error) {
      if (error instanceof SkillProposalError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new SkillProposalError(`backup failed before replacing SKILL.md: ${message}`);
    }
  }

  private assertInstallGates(
    record: SkillProposalRecord,
    previous: string | undefined,
    gate: SkillProposalApproveOptions
  ): void {
    const headingError = findHeadingRegression(previous, record.body, confirmedSectionSummary(record), {
      allowSectionRewrite: gate.allowSectionRewrite
    });
    if (headingError) {
      this.rememberRejection(record, 'heading_regression', headingError);
      throw new SkillProposalError(headingError, 'heading_regression');
    }
    const catalog = gate.existingSkills ?? this.listCatalogSkills?.() ?? loadProposalGuardCatalog(this.stateDir);
    const routingError = checkCandidateSkillRoutingRegression({
      candidate: candidateFromProposal(record),
      existingSkills: catalog
    });
    if (!routingError) return;
    this.rememberRejection(record, 'routing_regression', routingError.message);
    throw new SkillProposalError(routingError.message, 'routing_regression');
  }

  create(input: CreateSkillProposalInput): SkillProposalRecord {
    let draft: SkillProposalDraft;
    try {
      draft = validateSkillProposalDraft(input);
    } catch (error) {
      if (error instanceof SkillProposalError) {
        this.rememberRejection(
          {
            ownerBotId: input.ownerBotId,
            name: typeof input.name === 'string' ? input.name : '',
            description: typeof input.description === 'string' ? input.description : '',
            body: typeof input.body === 'string' ? input.body : ''
          },
          error.code === 'secret' ? 'secret' : 'validation_failed',
          error.message
        );
      }
      throw error;
    }
    const pending = this.list({ status: 'pending' });
    const sameName = pending.find((p) => p.name === draft.name && p.ownerBotId === input.ownerBotId);
    if (sameName) {
      if (sameName.sessionId !== input.sessionId) {
        throw new SkillProposalError(
          `a pending proposal named "${draft.name}" from another session already exists; choose a different name`,
          'conflict'
        );
      }
      rmSync(this.recordPath(sameName.id), { force: true });
    } else if (pending.length >= SKILL_PROPOSAL_MAX_PENDING) {
      throw new SkillProposalError(
        `review queue is full (${SKILL_PROPOSAL_MAX_PENDING} pending); a human must approve or reject some first`,
        'limit'
      );
    }
    const record: SkillProposalRecord = {
      id: createId('sp'),
      ...(input.captureId ? { captureId: input.captureId } : {}),
      ...draft,
      ...(input.ownerBotId ? { ownerBotId: input.ownerBotId, sharedBotIds: input.sharedBotIds ?? [] } : {}),
      sessionId: input.sessionId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      kind: input.replaces ? 'update' : 'new',
      ...(input.replaces ? { replaces: input.replaces } : {}),
      status: 'pending',
      createdAt: nowIso()
    };
    this.write(record);
    return record;
  }

  private requirePending(id: string): SkillProposalRecord {
    const record = this.get(id);
    if (!record) throw new SkillProposalError(`skill proposal ${String(id)} not found`, 'not_found');
    if (record.status !== 'pending') {
      throw new SkillProposalError(`skill proposal is already ${record.status}`, 'conflict');
    }
    return record;
  }

  /** Install into stateDir/skills/<name>/SKILL.md. Never touches repo `skills/` or ~/.agents. */
  approve(id: string, gate: SkillProposalApproveOptions = {}): SkillProposalRecord {
    const record = this.requirePending(id);
    // Stored files can be edited out-of-band; re-check before writing anything.
    if (!isValidSkillProposalName(record.name) || basename(record.name) !== record.name) {
      this.rememberRejection(record, 'validation_failed', 'invalid name');
      throw new SkillProposalError('stored proposal has an invalid name');
    }
    const secret = findSecretLikeContent(`${record.description}\n${record.body}`);
    if (secret) {
      this.rememberRejection(record, 'secret', secret);
      throw new SkillProposalError(`stored proposal looks like it contains a secret (${secret})`, 'secret');
    }
    const root = resolve(userSkillsDir(this.stateDir));
    const relativeDir = record.ownerBotId ? join('.bots', botSkillId(record.ownerBotId, record.name)) : basename(record.name);
    const dir = resolve(root, relativeDir);
    if (!dir.startsWith(root + sep)) {
      throw new SkillProposalError('resolved skill path escapes the user skills directory');
    }
    const decided: SkillProposalRecord = {
      ...record,
      status: 'approved',
      decidedAt: nowIso(),
      installedPath: join('skills', relativeDir, 'SKILL.md')
    };
    const path = join(dir, 'SKILL.md');
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    this.assertInstallGates(record, previous, gate);
    mkdirSync(dir, { recursive: true });
    const archivedAbsolute = this.archiveExistingSkill(path);
    if (archivedAbsolute) {
      decided.archivedSkillPath = join('skills', relativeDir, basename(archivedAbsolute));
    }
    atomicWrite(path, renderSkillMarkdown(decided));
    try {
      this.write(decided);
    } catch (error) {
      if (previous !== undefined) atomicWrite(path, previous);
      else rmSync(path, { force: true });
      throw error;
    }
    return decided;
  }

  isInstalled(record: SkillProposalRecord): boolean {
    if (!isValidSkillProposalName(record.name)) return false;
    const path = join(this.stateDir, 'skills', record.ownerBotId ? join('.bots', botSkillId(record.ownerBotId, record.name)) : record.name, 'SKILL.md');
    try {
      const head = readFileSync(path, 'utf8').split('\n').slice(0, 8);
      return head.includes(`approved-at: ${record.decidedAt}`) && head.includes(`proposed-by-session: ${record.sessionId}`) && (!head.some(line => line.startsWith('proposal-id:')) || head.includes(`proposal-id: ${record.id}`));
    } catch { return false; }
  }

  setSharing(id: string, ownerBotId: string, sharedBotIds: string[], validate: (owner: string, ids: string[]) => void): SkillProposalRecord {
    const record = this.get(id);
    if (!record || record.status !== 'approved') throw new SkillProposalError('Approved skill not found', 'not_found');
    if (!isValidSkillProposalName(record.name)) throw new SkillProposalError('Invalid skill name');
    if (record.ownerBotId && record.ownerBotId !== ownerBotId) throw new SkillProposalError('Skill owner cannot be changed', 'conflict');
    if (!Array.isArray(sharedBotIds) || sharedBotIds.some(id => typeof id !== 'string') || !ownerBotId) throw new SkillProposalError('Invalid sharing scope');
    const recipients = [...new Set(sharedBotIds)].filter(id => id !== ownerBotId);
    validate(ownerBotId, recipients);
    const oldPath = join(this.stateDir, 'skills', record.ownerBotId ? join('.bots', botSkillId(record.ownerBotId, record.name)) : record.name, 'SKILL.md');
    const before = readFileSync(oldPath, 'utf8');
    if (!this.isInstalled(record)) throw new SkillProposalError('Skill was changed by another approval', 'conflict');
    const relativeDir = join('skills', '.bots', botSkillId(ownerBotId, record.name));
    const newPath = join(this.stateDir, relativeDir, 'SKILL.md');
    if (oldPath !== newPath && existsSync(newPath)) throw new SkillProposalError('This Bot already owns a skill with that name', 'conflict');
    const next = { ...record, ownerBotId, sharedBotIds: recipients, installedPath: join(relativeDir, 'SKILL.md') };
    mkdirSync(join(this.stateDir, relativeDir), { recursive: true });
    atomicWrite(newPath, renderSkillMarkdown(next));
    try {
      if (oldPath !== newPath) rmSync(oldPath);
      this.write(next);
    } catch (error) {
      atomicWrite(oldPath, before);
      if (oldPath !== newPath) rmSync(newPath, { force: true });
      throw error;
    }
    return next;
  }

  reject(id: string, reason?: string): SkillProposalRecord {
    const record = this.requirePending(id);
    const trimmed = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const decided: SkillProposalRecord = {
      ...record,
      status: 'rejected',
      decidedAt: nowIso(),
      ...(trimmed ? { rejectReason: trimmed } : {})
    };
    this.rememberRejection(record, trimmed || 'rejected', record.name);
    this.write(decided);
    return decided;
  }

  /**
   * Undo an approval: delete the `stateDir/skills/<name>` directory this proposal wrote and keep
   * the record as `revoked`. Only the user layer is touched, so a repo skill of the same name
   * (update proposal) becomes visible again. A directory that is gone counts as success
   * (`missing`); one whose SKILL.md no longer carries this proposal's approval stamp (edited by
   * hand or overwritten by a later approval of the same name) is left alone (`foreign`).
   */
  revoke(id: string): { proposal: SkillProposalRecord; outcome: SkillRevokeOutcome } {
    const record = this.get(id);
    if (!record) throw new SkillProposalError(`skill proposal ${String(id)} not found`, 'not_found');
    if (record.status !== 'approved') {
      throw new SkillProposalError(`only approved proposals can be revoked (this one is ${record.status})`, 'conflict');
    }
    if (!isValidSkillProposalName(record.name) || basename(record.name) !== record.name) {
      throw new SkillProposalError('stored proposal has an invalid name');
    }
    const root = resolve(userSkillsDir(this.stateDir));
    const dir = resolve(root, record.ownerBotId ? join('.bots', botSkillId(record.ownerBotId, record.name)) : record.name);
    if (!dir.startsWith(root + sep)) {
      throw new SkillProposalError('resolved skill path escapes the user skills directory');
    }
    let outcome: SkillRevokeOutcome = 'missing';
    const backup = join(skillProposalsDir(this.stateDir), `${id}.revoking`);
    if (existsSync(dir)) {
      const ours = this.isInstalled(record);
      if (ours) {
        renameSync(dir, backup);
        outcome = 'removed';
      } else {
        outcome = 'foreign';
      }
    }
    const revoked: SkillProposalRecord = {
      ...record,
      status: 'revoked',
      revokedAt: nowIso(),
      revokeOutcome: outcome
    };
    try { this.write(revoked); } catch (error) {
      if (outcome === 'removed') renameSync(backup, dir);
      throw error;
    }
    if (outcome === 'removed') {
      try { rmSync(backup, { recursive: true, force: true }); } catch { /* Already revoked; retry journal cleanup when the store reopens. */ }
    }
    return { proposal: revoked, outcome };
  }
}
