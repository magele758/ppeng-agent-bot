/** Shadow Git checkpoints attached to the host through the public kernel hook registry. */

import { createKernelHookRegistry, type KernelHookRegistry } from '@ppeng/agent-loop';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join, posix, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { sanitizeSpawnEnv } from '../sandbox/env-sanitizer.js';
import { readGitCheckpointSettings } from './settings.js';
import {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  GIT_CHECKPOINT_REF_PREFIX,
  type GitCheckpointCaptureInput,
  type GitCheckpointCaptureResult,
  type GitCheckpointDiff,
  type GitCheckpointHookHost,
  type GitCheckpointRecord,
  type GitCheckpointRewindResult,
} from './types.js';

const INHERITED_GIT_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_QUARANTINE_PATH',
  'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS',
];
const PROTECTED_NAMES = ['.git', '.env', '.env.*', '*.pem', '*.key', 'id_rsa', 'id_ed25519'];
const EXCLUDED_PATHS = PROTECTED_NAMES.flatMap((name) => [
  `:(exclude,glob,icase)**/${name}`, `:(exclude,glob,icase)**/${name}/**`,
]);
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv'];
const META_TRAILER = 'X-Git-Checkpoint-Meta';
const REF_FORMAT = [
  '%(refname)', '%(objectname)', '%(objecttype)', '%(symref)', '%(tree)', '%(parent)',
  `%(trailers:key=${META_TRAILER},valueonly,unfold,separator=%x1e)`,
].join('%00');

type CheckpointMeta = Pick<GitCheckpointRecord, 'seq' | 'reason' | 'toolNames' |
  'changedFilesCount' | 'summary' | 'createdAt'>;
const CHECKPOINT_REASONS: ReadonlySet<unknown> = new Set(['tools_done', 'pre_rewind', 'manual']);

interface GitOptions {
  indexFile?: string;
  input?: string;
  maxBytes?: number;
}

class GitError extends Error {
  constructor(readonly exitCode: number | null, command: string, stderr: string) {
    super(`git ${command} failed: ${stderr.trim() || `exit ${exitCode}`}`);
  }
}

function gitEnv(indexFile?: string): NodeJS.ProcessEnv {
  const base = { ...process.env };
  for (const key of INHERITED_GIT_ENV) delete base[key];
  const env = sanitizeSpawnEnv({ base, overrides: { GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: '0' } });
  // Secret-vault overrides are merged by the sanitizer after caller overrides.
  for (const key of INHERITED_GIT_ENV) delete env[key];
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function runGit(cwd: string, args: string[], { indexFile, input, maxBytes = Infinity }: GitOptions = {}) {
  return new Promise<{ bytes: Buffer; truncated: boolean }>((resolve, reject) => {
    const child = spawn('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', ...args], {
      cwd, env: gitEnv(indexFile), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      const keep = Math.min(chunk.length, Math.max(0, maxBytes - size));
      if (keep) stdout.push(chunk.subarray(0, keep));
      size += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new GitError(code, args[0] ?? '', Buffer.concat(stderr).toString()));
      resolve({ bytes: Buffer.concat(stdout), truncated: size > maxBytes });
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(input);
  });
}

async function git(cwd: string, args: string[], options?: GitOptions): Promise<string> {
  return (await runGit(cwd, args, options)).bytes.toString();
}

async function tryRevision(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return (await git(cwd, ['rev-parse', ...args])).replace(/\n$/, '');
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 128) return undefined;
    throw error;
  }
}

function repositoryRoot(workDir: string): Promise<string | undefined> {
  return tryRevision(workDir, ['--show-toplevel']);
}

async function withShadowIndex<T>(run: (indexFile: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'ppeng-git-checkpoint-'));
  try {
    return await run(join(directory, 'index'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const pendingMutations = new Map<string, Promise<unknown>>();

async function withRepositoryMutation<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previous = pendingMutations.get(root);
  const operation = previous ? previous.catch(() => {}).then(run) : run();
  pendingMutations.set(root, operation);
  try {
    return await operation;
  } finally {
    if (pendingMutations.get(root) === operation) pendingMutations.delete(root);
  }
}

export function safeCheckpointSessionSegment(sessionId: string): string {
  if (/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(sessionId) &&
      !sessionId.includes('..') && !sessionId.endsWith('.') &&
      !sessionId.toLowerCase().endsWith('.lock') && !sessionId.startsWith('_hashed-')) {
    return sessionId;
  }
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return `_hashed-${digest.slice(0, 56)}`;
}

function sessionRefPrefix(sessionId: string): string {
  return `${GIT_CHECKPOINT_REF_PREFIX}/${safeCheckpointSessionSegment(sessionId)}/`;
}

function checkpointRef(prefix: string, seq: number): string {
  return prefix + String(seq).padStart(6, '0');
}

function sequenceFromRef(ref: string, prefix: string): number {
  const seq = Number(ref.slice(prefix.length));
  return Number.isSafeInteger(seq) && seq > 0 && ref === checkpointRef(prefix, seq) ? seq : 0;
}

function nulPaths(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

function pathInput(paths: string[]): string {
  return paths.join('\0') + '\0';
}

function protectedPath(path: string): boolean {
  return path.split('/').some((part) => /^(?:\.git|\.env(?:\..*)?|id_rsa|id_ed25519)$|\.(?:pem|key)$/i.test(part));
}

async function snapshotTree(root: string, baseCommit: string): Promise<string> {
  return withShadowIndex(async (indexFile) => {
    const options = { indexFile };
    await git(root, ['read-tree', baseCommit], options);
    // Exclude secrets before git add can store their contents as blob objects.
    await git(root, ['add', '-A', '--', '.', ...EXCLUDED_PATHS], options);
    const tracked = nulPaths(await gitPaths(root, ['ls-files', '-z'], options));
    const excluded = tracked.filter(protectedPath);
    if (excluded.length) {
      await git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '-q',
        '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, input: pathInput(excluded) });
    }
    return (await git(root, ['write-tree'], options)).trim();
  });
}

function isCheckpointMeta(value: unknown): value is CheckpointMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Partial<CheckpointMeta>;
  return Number.isSafeInteger(meta.seq) && Number.isSafeInteger(meta.changedFilesCount) &&
    typeof meta.summary === 'string' && typeof meta.createdAt === 'string' &&
    Number.isFinite(Date.parse(meta.createdAt)) &&
    CHECKPOINT_REASONS.has(meta.reason) &&
    Array.isArray(meta.toolNames) && meta.toolNames.every((name) => typeof name === 'string');
}

function parseCheckpointMeta(json: string): CheckpointMeta | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (isCheckpointMeta(value) && value.seq > 0 && value.changedFilesCount >= 0) return value;
  } catch {
    // Refs without a valid checkpoint trailer do not represent checkpoints.
  }
  return undefined;
}

function parseCheckpointRef(row: string, prefix: string): GitCheckpointRecord | undefined {
  const [ref, commitSha, type, symbolic, treeSha, parents, trailer] = row.split('\0');
  if (type !== 'commit' || symbolic || !ref || !commitSha || !treeSha || !trailer) return undefined;
  const meta = parseCheckpointMeta(trailer);
  if (!meta || ref !== checkpointRef(prefix, meta.seq)) return undefined;
  return { ...meta, ref, commitSha, treeSha, parentSha: parents?.split(' ')[0] || null };
}

async function readSessionRefs(root: string, prefix: string) {
  const rows = await git(root, ['-c', 'trailer.separators=:', 'for-each-ref', `--format=${REF_FORMAT}`, prefix]);
  const records: GitCheckpointRecord[] = [];
  let highestSeq = 0;
  for (const row of rows.trimEnd().split('\n')) {
    const [ref] = row.split('\0', 1);
    if (ref) highestSeq = Math.max(highestSeq, sequenceFromRef(ref, prefix));
    const checkpoint = parseCheckpointRef(row, prefix);
    if (checkpoint) records.push(checkpoint);
  }
  return { records: records.sort((a, b) => a.seq - b.seq), highestSeq };
}

export async function listGitCheckpoints(workDir: string, sessionId: string): Promise<GitCheckpointRecord[]> {
  const root = await repositoryRoot(workDir);
  return root ? (await readSessionRefs(root, sessionRefPrefix(sessionId))).records : [];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkpointSummary(input: GitCheckpointCaptureInput): string {
  const supplied = input.summary?.replace(/[\r\n\0]+/g, ' ').trim();
  if (supplied) return supplied;
  if (input.toolNames?.length) return `Tools completed: ${input.toolNames.join(', ')}`.replace(/[\r\n\0]+/g, ' ');
  return 'Git checkpoint';
}

async function createCheckpointCommit(
  root: string, input: GitCheckpointCaptureInput, seq: number, parentSha: string, baseTree: string, treeSha: string,
): Promise<GitCheckpointRecord> {
  const changed = await git(root, ['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z',
    baseTree, treeSha, '--', ...EXCLUDED_PATHS]);
  const meta: CheckpointMeta = {
    seq,
    reason: input.reason ?? 'manual',
    toolNames: [...new Set(input.toolNames)],
    changedFilesCount: nulPaths(changed).length,
    summary: checkpointSummary(input),
    createdAt: new Date().toISOString(),
  };
  const message = `${meta.summary}\n\n${META_TRAILER}: ${JSON.stringify(meta)}`;
  const commitSha = (await git(root, ['-c', 'user.name=ppeng-checkpoint', '-c', 'user.email=checkpoint@local',
    'commit-tree', treeSha, '-p', parentSha, '--no-gpg-sign', '-m', message])).trim();
  return { ...meta, ref: checkpointRef(sessionRefPrefix(input.sessionId), seq), commitSha, treeSha, parentSha };
}

async function updateCheckpointRefs(root: string, changes: string[]): Promise<void> {
  if (!changes.length) return;
  // Run creation and pruning in one transaction. Each command addresses its own ref,
  // even if an existing ref in the checkpoint namespace is a symbolic ref.
  const input = changes.map((change) => `option no-deref\n${change}\n`).join('');
  await git(root, ['update-ref', '--stdin'], { input });
}

async function captureAtRoot(root: string, input: GitCheckpointCaptureInput): Promise<GitCheckpointCaptureResult> {
  const head = await tryRevision(root, ['--verify', 'HEAD']);
  if (!head) return { captured: false, skippedReason: 'no_head' };
  const prefix = sessionRefPrefix(input.sessionId);
  const treeSha = await snapshotTree(root, head);
  const { records, highestSeq } = await readSessionRefs(root, prefix);
  const latest = records.at(-1);
  const baseTree = latest?.treeSha ?? (await git(root, ['rev-parse', `${head}^{tree}`])).trim();
  if (treeSha === baseTree && !input.force) return { captured: false, skippedReason: 'unchanged' };

  const seq = highestSeq + 1;
  if (!Number.isSafeInteger(seq)) throw new Error('Git checkpoint sequence exhausted');
  const checkpoint = await createCheckpointCommit(root, input, seq, latest?.commitSha ?? head, baseTree, treeSha);
  const limit = input.maxCheckpointsPerSession ?? DEFAULT_GIT_CHECKPOINT_SETTINGS.maxCheckpointsPerSession;
  const pruned = records.slice(0, Math.max(0, records.length + 1 - limit));
  await updateCheckpointRefs(root, [
    `create ${checkpoint.ref} ${checkpoint.commitSha}`,
    ...pruned.map((row) => `delete ${row.ref} ${row.commitSha}`),
  ]);
  return { captured: true, checkpoint, prunedRefs: pruned.map((row) => row.ref) };
}

export async function captureGitCheckpoint(input: GitCheckpointCaptureInput): Promise<GitCheckpointCaptureResult> {
  try {
    const root = await repositoryRoot(input.workDir);
    if (!root) return { captured: false, skippedReason: 'not_git_repo' };
    return await withRepositoryMutation(root, () => captureAtRoot(root, input));
  } catch (error) {
    return { captured: false, skippedReason: 'error', error: errorMessage(error) };
  }
}

function checkpointNotFound(seq: number): Error {
  return new Error(`Git checkpoint ${seq} not found`);
}

async function findCheckpoint(root: string, sessionId: string, seq: number): Promise<GitCheckpointRecord> {
  const { records } = await readSessionRefs(root, sessionRefPrefix(sessionId));
  const checkpoint = records.find((row) => row.seq === seq);
  if (!checkpoint) throw checkpointNotFound(seq);
  return checkpoint;
}

async function workingTree(root: string): Promise<string> {
  const head = await tryRevision(root, ['--verify', 'HEAD']);
  if (!head) throw new Error('Git checkpoint operation requires a repository with HEAD');
  return snapshotTree(root, head);
}

async function diffRange(root: string, checkpoint: GitCheckpointRecord, vs: GitCheckpointDiff['vs']) {
  if (vs === 'working') return [checkpoint.commitSha, await workingTree(root)];
  const parent = checkpoint.parentSha ?? (await git(root, ['hash-object', '-w', '-t', 'tree', '--stdin'])).trim();
  return [parent, checkpoint.commitSha];
}

function decodePatch({ bytes, truncated }: { bytes: Buffer; truncated: boolean }, maxBytes: number) {
  const patch = truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
  // Git can emit non-UTF-8 bytes. Replacement characters must also fit the response limit.
  if (Buffer.byteLength(patch) <= maxBytes) return { patch, truncated };
  const prefix = Buffer.from(patch).subarray(0, maxBytes);
  return { patch: new StringDecoder('utf8').write(prefix), truncated: true };
}

export async function diffGitCheckpoint(
  workDir: string, sessionId: string, seq: number,
  { vs = 'parent', maxBytes = 65536 }: { vs?: 'parent' | 'working'; maxBytes?: number } = {},
): Promise<GitCheckpointDiff> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes must be a non-negative integer');
  const root = await repositoryRoot(workDir);
  if (!root) throw checkpointNotFound(seq);
  const checkpoint = await findCheckpoint(root, sessionId, seq);
  const range = await diffRange(root, checkpoint, vs);
  const paths = [...range, '--', ...EXCLUDED_PATHS];
  const [stat, patch] = await Promise.all([
    git(root, ['diff', ...DIFF_FLAGS, '--stat', ...paths]),
    runGit(root, ['diff', ...DIFF_FLAGS, '--patch', ...paths], { maxBytes }),
  ]);
  return { seq, ref: checkpoint.ref, vs, stat, ...decodePatch(patch, maxBytes) };
}

function validWorkTreePath(path: string): boolean {
  return !protectedPath(path) && path.split('/').every((part) => part && part !== '.' && part !== '..' &&
    (sep !== '\\' || !/[\\:]/.test(part)));
}

async function gitPaths(root: string, args: string[], options?: GitOptions): Promise<string> {
  const { bytes } = await runGit(root, args, options);
  // Replacing invalid bytes with U+FFFD can alias a different, valid filename.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function treePaths(root: string, tree: string): Promise<string[]> {
  const output = await gitPaths(root, ['ls-tree', '-r', '-z', tree]);
  return output.split('\0').flatMap((entry) => {
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (tab < 0 || entry.startsWith('160000 ') || !validWorkTreePath(path)) return [];
    return [path];
  });
}

async function ignoredPaths(root: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  try {
    // check-ignore parses pathspec magic at the start of each stdin path.
    const input = pathInput(paths.map((path) => './' + path));
    const output = await git(root, ['check-ignore', '--no-index', '-z', '--stdin'], { input });
    return new Set(nulPaths(output).map((path) => path.slice(2)));
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return new Set();
    throw error;
  }
}

function workTreeStat(root: string) {
  const cached = new Map<string, ReturnType<typeof readStat>>();
  function readStat(path: string) {
    return lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  }
  return (path: string) => {
    const existing = cached.get(path);
    if (existing) return existing;
    const pending = readStat(path);
    cached.set(path, pending);
    return pending;
  };
}

async function obstructingParent(path: string, stat: ReturnType<typeof workTreeStat>): Promise<string | undefined> {
  const parent = posix.dirname(path);
  if (parent === '.') return undefined;
  const blocked = await obstructingParent(parent, stat);
  if (blocked) return blocked;
  const entry = await stat(parent);
  return entry && !entry.isDirectory() ? parent : undefined;
}

function rewindConflict(path: string): Error {
  return new Error(`Cannot rewind Git checkpoint: protected or untracked path would be overwritten: ${path}`);
}

async function planDirectoryRemoval(root: string, path: string, removals: Set<string>, directories: string[]) {
  for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
    const child = `${path}/${entry.name}`;
    if (protectedPath(child)) throw rewindConflict(child);
    if (entry.isDirectory()) await planDirectoryRemoval(root, child, removals, directories);
    else if (!removals.has(child)) throw rewindConflict(child);
  }
  directories.push(path);
}

async function planRewind(root: string, currentPaths: string[], targetPaths: string[]) {
  const target = new Set(targetPaths);
  const candidates = currentPaths.filter((path) => !target.has(path));
  const ignored = await ignoredPaths(root, candidates);
  const removals = new Set(candidates.filter((path) => !ignored.has(path)));
  const directories: string[] = [];
  const existingFiles: string[] = [];
  const stat = workTreeStat(root);

  for (const path of targetPaths) {
    const blocked = await obstructingParent(path, stat);
    if (blocked && !removals.has(blocked)) throw rewindConflict(blocked);
    const entry = blocked ? undefined : await stat(path);
    if (entry?.isDirectory()) await planDirectoryRemoval(root, path, removals, directories);
    else if (entry) existingFiles.push(path);
  }
  const protectedPaths = await ignoredPaths(root, [...existingFiles, ...directories.map((path) => path + '/')]);
  for (const path of protectedPaths) {
    if (path.endsWith('/')) throw rewindConflict(path);
  }
  const restore = targetPaths.filter((path) => !protectedPaths.has(path));
  return { removals, directories, restore };
}

async function restorePaths(root: string, checkpoint: GitCheckpointRecord, paths: string[]): Promise<void> {
  if (!paths.length) return;
  await withShadowIndex(async (indexFile) => {
    await git(root, ['read-tree', checkpoint.commitSha], { indexFile });
    await git(root, ['checkout-index', '-f', `--prefix=${root}${sep}`, '-z', '--stdin'], {
      indexFile, input: pathInput(paths),
    });
  });
}

async function removePaths(root: string, paths: Set<string>): Promise<number> {
  let count = 0;
  const stat = workTreeStat(root);
  for (const path of paths) {
    if (await obstructingParent(path, stat)) throw rewindConflict(path);
    try {
      await unlink(join(root, path));
      count += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return count;
}

async function preRewindSnapshot(root: string, sessionId: string, maxCheckpointsPerSession?: number) {
  const result = await captureAtRoot(root, {
    sessionId, workDir: root, reason: 'pre_rewind', summary: 'Pre-rewind safety snapshot',
    maxCheckpointsPerSession, force: true,
  });
  if (!result.checkpoint) throw new Error(`Could not create Git checkpoint before rewind: ${result.skippedReason}`);
  return result.checkpoint;
}

export async function rewindGitCheckpoint(
  workDir: string, sessionId: string, seq: number,
  { capturePreRewindSnapshot = DEFAULT_GIT_CHECKPOINT_SETTINGS.capturePreRewindSnapshot, maxCheckpointsPerSession }:
    { capturePreRewindSnapshot?: boolean; maxCheckpointsPerSession?: number } = {},
): Promise<GitCheckpointRewindResult> {
  const root = await repositoryRoot(workDir);
  if (!root) throw checkpointNotFound(seq);
  return withRepositoryMutation(root, async () => {
    const checkpoint = await findCheckpoint(root, sessionId, seq);
    const currentTree = await workingTree(root);
    const [currentPaths, targetPaths] = await Promise.all([
      treePaths(root, currentTree), treePaths(root, checkpoint.treeSha),
    ]);
    const plan = await planRewind(root, currentPaths, targetPaths);
    const safetyCheckpoint = capturePreRewindSnapshot
      ? await preRewindSnapshot(root, sessionId, maxCheckpointsPerSession) : null;
    const removedFilesCount = await removePaths(root, plan.removals);
    for (const path of plan.directories) await rmdir(join(root, path));
    await restorePaths(root, checkpoint, plan.restore);
    return {
      rewoundToSeq: seq, rewoundToRef: checkpoint.ref, rewoundToCommitSha: checkpoint.commitSha,
      safetyCheckpoint, restoredFilesCount: plan.restore.length, removedFilesCount,
    };
  });
}

export async function clearGitCheckpoints(
  workDir: string, sessionId: string,
): Promise<{ deletedCount: number; deletedRefs: string[] }> {
  const root = await repositoryRoot(workDir);
  if (!root) return { deletedCount: 0, deletedRefs: [] };
  return withRepositoryMutation(root, async () => {
    const refs = await git(root, ['for-each-ref', '--format=%(refname)', sessionRefPrefix(sessionId)]);
    const deletedRefs = refs.split('\n').filter(Boolean);
    await updateCheckpointRefs(root, deletedRefs.map((ref) => `delete ${ref}`));
    return { deletedCount: deletedRefs.length, deletedRefs };
  });
}

type CheckpointHookEvent = Parameters<KernelHookRegistry['onEvent']>[0];
type TraceKind = Parameters<NonNullable<GitCheckpointHookHost['emitTrace']>>[1]['kind'];

async function captureToolsDone(host: GitCheckpointHookHost, event: CheckpointHookEvent): Promise<void> {
  if (event.type !== 'tools_done') return;
  try {
    const settings = readGitCheckpointSettings(host.store);
    if (!settings.enabled) return;
    const workDir = host.resolveWorkDir();
    if (!workDir) return;
    const toolNames = [...new Set(event.results.flatMap(({ name }) => name ? [name] : []))];
    const result = await captureGitCheckpoint({
      sessionId: host.sessionId, workDir, reason: 'tools_done', toolNames,
      maxCheckpointsPerSession: settings.maxCheckpointsPerSession,
    });
    host.emitTrace?.(host.sessionId, { kind: 'git_checkpoint' as TraceKind, payload: { ...result } });
  } catch {
    // Checkpointing and telemetry cannot fail the kernel's tool step.
  }
}

export function createSessionGitCheckpointHooks(host: GitCheckpointHookHost): KernelHookRegistry | undefined {
  try {
    if (!readGitCheckpointSettings(host.store).enabled) return undefined;
    const hooks = createKernelHookRegistry();
    hooks.register((event) => captureToolsDone(host, event));
    return hooks;
  } catch {
    return undefined;
  }
}
