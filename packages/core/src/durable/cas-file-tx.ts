/**
 * Content-Addressed File Journal WorkspaceTx backend (Tier 3 / fallback).
 *
 * Stores raw binary blobs under `<stateDir>/tx-blobs/<sha256>` and JSON
 * manifests under `<stateDir>/tx-manifests/<id>.json`. Preserves exact bytes
 * and POSIX file modes, supports CAS external-modification conflict checks,
 * and never mutates `.git`. Every helper kept at CC <= 5.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import {
  createId,
  nowIso,
  type WorkspaceRollbackConflict,
  type WorkspaceRollbackResult,
  type WorkspaceSavepoint,
} from '@ppeng/agent-loop';

export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_TX_KEEP_LATEST_PER_SCOPE = 2;
const TX_TMP_GRACE_MS = 60 * 60 * 1000;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.agent-state', '.next', 'dist']);
const MANIFEST_ID_PREFIX = 'casm';

/** Savepoint refs hold either a git tree SHA or a CAS manifest id; only the latter carries this prefix. */
export function isCasManifestRef(ref: string | undefined): ref is string {
  return Boolean(ref?.startsWith(`${MANIFEST_ID_PREFIX}_`));
}

export interface CasFileEntry {
  sha256: string;
  mode: number;
  size: number;
}

export interface CasManifest {
  id: string;
  scopeId: string;
  workspaceRoot: string;
  createdAt: string;
  files: Record<string, CasFileEntry>;
}

function toPosixRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function atomicWriteFile(targetPath: string, data: Buffer, mode: number): void {
  ensureDir(dirname(targetPath));
  const tmp = `${targetPath}.tx-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, data);
  try {
    chmodSync(tmp, mode & 0o777);
  } catch {
    /* ignore chmod failure on platforms that disallow it */
  }
  renameSync(tmp, targetPath);
}

export function pruneEmptyParentDirs(filePath: string, stopRoot: string): void {
  let cur = dirname(filePath);
  const normRoot = stopRoot.replace(/\/+$/, '');
  while (cur && cur !== normRoot && cur.startsWith(`${normRoot}${sep}`)) {
    try {
      if (readdirSync(cur).length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * True when `rel` exists, or when one of its parents is a symlink or file, so writing
 * `rel` would replace unknown content or land outside the workspace.
 */
function isPathOccupied(root: string, rel: string): boolean {
  let abs = root;
  for (const segment of rel.split('/')) {
    abs = join(abs, segment);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return false;
    if (!st.isDirectory()) return true;
  }
  return true;
}

export function collectWorkspaceFiles(
  root: string,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  extraSkip?: ReadonlySet<string>
): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  walkDir(root, root, maxFileBytes, extraSkip, out);
  return out.sort();
}

function shouldSkipEntry(name: string, extraSkip?: ReadonlySet<string>): boolean {
  return SKIPPED_DIRS.has(name) || Boolean(extraSkip?.has(name));
}

function walkDir(
  root: string,
  dir: string,
  maxFileBytes: number,
  extraSkip: ReadonlySet<string> | undefined,
  out: string[]
): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (shouldSkipEntry(entry.name, extraSkip)) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(root, abs, maxFileBytes, extraSkip, out);
    } else if (entry.isFile()) {
      if (fileWithinSizeLimit(abs, maxFileBytes)) out.push(toPosixRel(root, abs));
    }
  }
}

function fileWithinSizeLimit(absPath: string, maxFileBytes: number): boolean {
  try {
    const st = lstatSync(absPath);
    return st.isFile() && st.size <= maxFileBytes;
  } catch {
    return false;
  }
}

export class CasFileJournalTx {
  private readonly blobsDir: string;
  private readonly manifestsDir: string;

  constructor(private readonly stateDir: string, private readonly maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
    this.blobsDir = join(stateDir, 'tx-blobs');
    this.manifestsDir = join(stateDir, 'tx-manifests');
    ensureDir(this.blobsDir);
    ensureDir(this.manifestsDir);
  }

  private blobPath(sha: string): string {
    return join(this.blobsDir, sha);
  }

  private manifestPath(id: string): string {
    return join(this.manifestsDir, `${id}.json`);
  }

  private storeBlob(buf: Buffer): string {
    const sha = sha256Buffer(buf);
    const dest = this.blobPath(sha);
    if (!existsSync(dest)) atomicWriteFile(dest, buf, 0o644);
    return sha;
  }

  readBlob(sha: string): Buffer | undefined {
    const dest = this.blobPath(sha);
    return existsSync(dest) ? readFileSync(dest) : undefined;
  }

  readManifest(id: string): CasManifest | undefined {
    const p = this.manifestPath(id);
    if (!existsSync(p)) return undefined;
    return JSON.parse(readFileSync(p, 'utf8')) as CasManifest;
  }

  captureManifest(scopeId: string, workspaceRoot: string): CasManifest {
    const id = createId(MANIFEST_ID_PREFIX);
    const files: Record<string, CasFileEntry> = {};
    for (const rel of collectWorkspaceFiles(workspaceRoot, this.maxFileBytes)) {
      const abs = join(workspaceRoot, rel);
      const st = lstatSync(abs);
      const buf = readFileSync(abs);
      files[rel] = { sha256: this.storeBlob(buf), mode: st.mode & 0o777, size: buf.length };
    }
    const manifest: CasManifest = { id, scopeId, workspaceRoot, createdAt: nowIso(), files };
    writeFileSync(this.manifestPath(id), JSON.stringify(manifest), 'utf8');
    return manifest;
  }

  createSavepoint(scopeId: string, workspaceRoot: string, label?: string): WorkspaceSavepoint {
    const manifest = this.captureManifest(scopeId, workspaceRoot);
    return {
      id: createId('sp'),
      scopeId,
      backend: 'cas_file',
      ref: manifest.id,
      baselineDirty: true,
      ...(label ? { label } : {}),
      createdAt: manifest.createdAt,
    };
  }

  rollbackToManifest(input: {
    workspaceRoot: string;
    targetManifestId: string;
    expectedCurrentManifestId?: string;
    force?: boolean;
  }): WorkspaceRollbackResult {
    const target = this.readManifest(input.targetManifestId);
    if (!target) {
      return { ok: false, restoredFiles: [], removedFiles: [], conflicts: [], error: `Manifest not found: ${input.targetManifestId}` };
    }
    const current = this.captureManifest(target.scopeId, input.workspaceRoot);
    const expected = input.expectedCurrentManifestId ? this.readManifest(input.expectedCurrentManifestId) : undefined;
    const allPaths = collectUnionPaths(target.files, current.files);
    const conflicts: WorkspaceRollbackConflict[] = [];
    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];

    for (const rel of allPaths) {
      const targetEntry = target.files[rel];
      const curEntry = current.files[rel];
      if (entriesEqual(targetEntry, curEntry)) continue;
      if (!input.force && expected && isExternallyModified(expected.files[rel], curEntry)) {
        conflicts.push({ path: rel, reason: 'modified_externally' });
        continue;
      }
      this.applyRollbackEntry(input.workspaceRoot, rel, targetEntry, restoredFiles, removedFiles);
    }

    return { ok: conflicts.length === 0, restoredFiles, removedFiles, conflicts };
  }

  /**
   * Tell which paths changed since a recorded manifest. Files the journal never records
   * (oversized, symlinks, skipped dirs) cannot be verified, so they count as external edits.
   */
  externalEditProbe(scopeId: string, workspaceRoot: string, expectedManifestId: string): (rel: string) => boolean {
    const expected = this.readManifest(expectedManifestId)?.files ?? {};
    const current = this.captureManifest(scopeId, workspaceRoot).files;
    return (rel) => {
      if (expected[rel] || current[rel]) return isExternallyModified(expected[rel], current[rel]);
      return isPathOccupied(workspaceRoot, rel);
    };
  }

  private applyRollbackEntry(
    workspaceRoot: string,
    rel: string,
    targetEntry: CasFileEntry | undefined,
    restoredFiles: string[],
    removedFiles: string[]
  ): void {
    const abs = join(workspaceRoot, rel);
    if (targetEntry) {
      const data = this.readBlob(targetEntry.sha256);
      if (!data) throw new Error(`Missing CAS blob ${targetEntry.sha256} for ${rel}`);
      atomicWriteFile(abs, data, targetEntry.mode);
      restoredFiles.push(rel);
      return;
    }
    if (existsSync(abs)) {
      unlinkSync(abs);
      pruneEmptyParentDirs(abs, workspaceRoot);
      removedFiles.push(rel);
    }
  }

  gc(options?: { maxAgeMs?: number; keepLatestPerScope?: number; nowMs?: number }): {
    removedManifests: number;
    removedBlobs: number;
    reclaimedBytes: number;
  } {
    const nowMs = options?.nowMs ?? Date.now();
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_TX_MAX_AGE_MS;
    const keepLatest = options?.keepLatestPerScope ?? DEFAULT_TX_KEEP_LATEST_PER_SCOPE;
    const kept = retainManifests(readGcManifests(this.manifestsDir), nowMs, maxAgeMs, keepLatest);
    const swept = sweepOrphanBlobs(this.blobsDir, digestSet(kept.surviving), nowMs);
    return {
      removedManifests: kept.removedManifests,
      removedBlobs: swept.removedBlobs,
      reclaimedBytes: kept.reclaimedBytes + swept.reclaimedBytes,
    };
  }
}

export function entriesEqual(a: CasFileEntry | undefined, b: CasFileEntry | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.sha256 === b.sha256 && (a.mode & 0o777) === (b.mode & 0o777);
}

export function isExternallyModified(
  expected: CasFileEntry | undefined,
  current: CasFileEntry | undefined
): boolean {
  return !entriesEqual(expected, current);
}

export function collectUnionPaths(
  a: Record<string, CasFileEntry>,
  b: Record<string, CasFileEntry>
): string[] {
  const set = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  return [...set].sort();
}

interface GcManifest {
  id: string;
  scopeId: string;
  createdAt: string;
  createdMs: number;
  path: string;
  bytes: number;
  digests: string[];
}

interface GcIdentity {
  id: string;
  scopeId: string;
  createdAt: string;
  files?: Record<string, { sha256?: string }>;
}

interface GcTally {
  surviving: GcManifest[];
  removedManifests: number;
  reclaimedBytes: number;
}

function readGcManifests(dir: string): GcManifest[] {
  const out: GcManifest[] = [];
  for (const name of jsonNames(dir)) pushGcManifest(out, join(dir, name));
  return out;
}

function pushGcManifest(out: GcManifest[], path: string): void {
  const parsed = parseGcManifest(path);
  if (parsed) out.push(parsed);
}

function jsonNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter(isJsonName);
  } catch {
    return [];
  }
}

function isJsonName(name: string): boolean {
  return name.endsWith('.json');
}

function parseGcManifest(path: string): GcManifest | undefined {
  try {
    const text = readFileSync(path);
    const parsed: unknown = JSON.parse(text.toString('utf8'));
    if (!isGcIdentity(parsed)) return undefined;
    return toGcManifest(path, text.length, parsed);
  } catch {
    return undefined;
  }
}

function isGcIdentity(value: unknown): value is GcIdentity {
  if (!isRecord(value)) return false;
  return hasIdentityFields(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function hasIdentityFields(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string') return false;
  if (typeof value.scopeId !== 'string') return false;
  return typeof value.createdAt === 'string';
}

function toGcManifest(path: string, bytes: number, value: GcIdentity): GcManifest {
  return {
    id: value.id,
    scopeId: value.scopeId,
    createdAt: value.createdAt,
    createdMs: Date.parse(value.createdAt),
    path,
    bytes,
    digests: manifestDigests(value.files),
  };
}

function manifestDigests(files: GcIdentity['files']): string[] {
  if (!files) return [];
  return Object.values(files).map(digestOf).filter(isDigest);
}

function digestOf(entry: { sha256?: string } | undefined): string | undefined {
  if (typeof entry?.sha256 !== 'string') return undefined;
  if (entry.sha256.length === 0) return undefined;
  return entry.sha256;
}

function isDigest(sha: string | undefined): sha is string {
  return typeof sha === 'string';
}

function retainManifests(manifests: GcManifest[], nowMs: number, maxAgeMs: number, keepLatest: number): GcTally {
  const tally: GcTally = { surviving: [], removedManifests: 0, reclaimedBytes: 0 };
  for (const group of groupManifests(manifests).values()) mergeTally(tally, tallyGroup(group, nowMs, maxAgeMs, keepLatest));
  return tally;
}

function mergeTally(into: GcTally, extra: GcTally): void {
  into.surviving.push(...extra.surviving);
  into.removedManifests += extra.removedManifests;
  into.reclaimedBytes += extra.reclaimedBytes;
}

function groupManifests(manifests: GcManifest[]): Map<string, GcManifest[]> {
  const groups = new Map<string, GcManifest[]>();
  for (const manifest of manifests) pushGroup(groups, manifest);
  return groups;
}

function pushGroup(groups: Map<string, GcManifest[]>, manifest: GcManifest): void {
  const list = groups.get(manifest.scopeId);
  if (list) list.push(manifest);
  else groups.set(manifest.scopeId, [manifest]);
}

function tallyGroup(group: GcManifest[], nowMs: number, maxAgeMs: number, keepLatest: number): GcTally {
  const ordered = [...group].sort(compareManifestNewest);
  const tally: GcTally = { surviving: [], removedManifests: 0, reclaimedBytes: 0 };
  for (let i = 0; i < ordered.length; i++) applyKeep(tally, ordered[i]!, i, nowMs, maxAgeMs, keepLatest);
  return tally;
}

function applyKeep(
  tally: GcTally,
  item: GcManifest,
  index: number,
  nowMs: number,
  maxAgeMs: number,
  keepLatest: number
): void {
  if (keepManifest(index, nowMs - item.createdMs, keepLatest, maxAgeMs)) tally.surviving.push(item);
  else dropManifest(tally, item);
}

function dropManifest(tally: GcTally, item: GcManifest): void {
  tally.reclaimedBytes += unlinkReclaim(item.path, item.bytes);
  tally.removedManifests += 1;
}

function keepManifest(index: number, ageMs: number, keepLatest: number, maxAgeMs: number): boolean {
  if (index < keepLatest) return true;
  return ageMs <= maxAgeMs;
}

function compareManifestNewest(a: GcManifest, b: GcManifest): number {
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

function digestSet(manifests: GcManifest[]): Set<string> {
  const set = new Set<string>();
  for (const manifest of manifests) addDigests(set, manifest.digests);
  return set;
}

function addDigests(set: Set<string>, digests: string[]): void {
  for (const sha of digests) set.add(sha);
}

function sweepOrphanBlobs(dir: string, referenced: Set<string>, nowMs: number): { removedBlobs: number; reclaimedBytes: number } {
  const totals = { removedBlobs: 0, reclaimedBytes: 0 };
  for (const name of blobNames(dir)) noteSweptBlob(totals, reclaimBlob(join(dir, name), name, referenced, nowMs));
  return totals;
}

function noteSweptBlob(totals: { removedBlobs: number; reclaimedBytes: number }, gained: number | undefined): void {
  if (gained === undefined) return;
  totals.reclaimedBytes += gained;
  totals.removedBlobs += 1;
}

function blobNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function reclaimBlob(path: string, name: string, referenced: Set<string>, nowMs: number): number | undefined {
  if (referenced.has(name)) return undefined;
  const st = statFile(path);
  if (!st) return undefined;
  if (skipRecentTmp(name, st.mtimeMs, nowMs)) return undefined;
  return unlinkReclaim(path, st.size);
}

function statFile(path: string): { size: number; mtimeMs: number } | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile()) return undefined;
    return st;
  } catch {
    return undefined;
  }
}

function skipRecentTmp(name: string, mtimeMs: number, nowMs: number): boolean {
  if (!isTxTmpName(name)) return false;
  return nowMs - mtimeMs <= TX_TMP_GRACE_MS;
}

function isTxTmpName(name: string): boolean {
  return name.startsWith('.tx-tmp-') || name.includes('.tx-tmp-');
}

function unlinkReclaim(path: string, bytes: number): number {
  try {
    unlinkSync(path);
    return bytes;
  } catch (err) {
    if (txErrno(err) === 'ENOENT') return 0;
    throw err;
  }
}

function txErrno(err: unknown): string | undefined {
  if (!isTxErrno(err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function isTxErrno(err: unknown): err is { code?: unknown } {
  return Boolean(err) && typeof err === 'object';
}
