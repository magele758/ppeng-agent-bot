/**
 * Tier 1 Sandbox — OS-level process sandboxing.
 *
 * On macOS: wraps commands with `sandbox-exec -f <profile>`.
 * On Linux:  wraps commands with `bwrap` (bubblewrap) if available.
 * Elsewhere: gracefully degrades to Tier 0 (env sanitization only).
 *
 * The sandbox restricts file access to sensitive directories (~/.ssh, ~/.aws,
 * ~/.gnupg, ~/.config) while allowing the agent workspace and system binaries.
 */

import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeFileSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createId } from '../id.js';
import { commandHardlineProcessRefusal } from './command-hardline.js';
import { sanitizeSpawnEnv, type SanitizeEnvOptions } from './env-sanitizer.js';
import { TREE_KILL_GRACE_MS, terminateProcessTree, treeKillSpawnOptions } from './process-tree.js';
import { CloudflareComputerProvider } from './cloudflare-computer-provider.js';
import {
  parseSandboxMode,
  resolveSandboxMode,
  getBoundSandboxSettingsStore,
  type SandboxMode
} from './sandbox-settings.js';

export type { SandboxMode };

// ---------------------------------------------------------------------------
// SandboxProvider interface
// ---------------------------------------------------------------------------

export interface SandboxExecOptions {
  /** Working directory for the command. */
  cwd: string;
  /** Allowed read/write workspace path(s) (usually === cwd). */
  workspace: string | string[];
  /** Sanitized env (from Tier 0). */
  env: NodeJS.ProcessEnv;
  /** Timeout in ms. */
  timeoutMs?: number;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Network stays closed unless the caller passes true. */
  allowNetwork?: boolean;
  /** Remote workspace / Durable Object name when the provider is session-aware. */
  sessionId?: string;
  /** Grace between SIGTERM and SIGKILL of the process tree on timeout/abort. */
  killGraceMs?: number;
  /** `<stateDir>/attachments`. With sessionId, other sessions' attachments are hidden and this session's are read-only. */
  attachmentsRoot?: string;
}

// ---------------------------------------------------------------------------
// Cross-session attachment isolation
// ---------------------------------------------------------------------------

const attachmentIsolation = new AsyncLocalStorage<{ stateDir: string }>();

/** Run `fn` so any SandboxManager.execute inside it isolates `<stateDir>/attachments` per session. */
export function withAttachmentIsolation<T>(stateDir: string | undefined, fn: () => T): T {
  return stateDir ? attachmentIsolation.run({ stateDir: realStateDir(stateDir) }, fn) : fn();
}

/** Seatbelt matches real paths (/var → /private/var), so rules must use them. */
function realStateDir(stateDir: string): string {
  try {
    return realpathSync(stateDir);
  } catch {
    return resolve(stateDir);
  }
}

function currentAttachmentsRoot(): string | undefined {
  const stateDir = attachmentIsolation.getStore()?.stateDir;
  return stateDir ? join(stateDir, 'attachments') : undefined;
}

function currentImagesRoot(attachmentsRoot: string | undefined): string | undefined {
  return attachmentsRoot ? join(resolve(attachmentsRoot, '..'), 'images') : undefined;
}

/** Session ids are path segments; anything else is not isolated by name. */
function safeSessionSegment(sessionId: string | undefined): string | undefined {
  return sessionId && /^[A-Za-z0-9._-]+$/.test(sessionId) && sessionId !== '.' && sessionId !== '..'
    ? sessionId
    : undefined;
}

/** Seatbelt rules appended after the workspace allows (last match wins). Visible for testing. */
export function attachmentSeatbeltRules(attachmentsRoot: string | undefined, sessionId: string | undefined): string[] {
  const sid = safeSessionSegment(sessionId);
  if (!attachmentsRoot || !sid) return [];
  const own = join(attachmentsRoot, sid);
  const imagesRoot = currentImagesRoot(attachmentsRoot);
  return [
    '',
    '; --- Cross-session attachment isolation ---',
    `(deny file-read* (subpath "${attachmentsRoot}"))`,
    `(allow file-read* (subpath "${own}"))`,
    `(deny file-write* (subpath "${attachmentsRoot}"))`,
    `(deny file-write* (subpath "${own}"))`,
    ...(imagesRoot
      ? [`(deny file-read* (subpath "${imagesRoot}"))`, `(deny file-write* (subpath "${imagesRoot}"))`]
      : [])
  ];
}

/** bwrap args: hide all attachments, then re-mount this session read-only. Visible for testing. */
export function attachmentBwrapArgs(
  attachmentsRoot: string | undefined,
  sessionId: string | undefined,
  exists: (p: string) => boolean = existsSync
): string[] {
  const sid = safeSessionSegment(sessionId);
  if (!attachmentsRoot || !sid || !exists(attachmentsRoot)) return [];
  const own = join(attachmentsRoot, sid);
  const imagesRoot = currentImagesRoot(attachmentsRoot);
  return [
    '--tmpfs', attachmentsRoot,
    ...(exists(own) ? ['--ro-bind', own, own] : []),
    ...(imagesRoot && exists(imagesRoot) ? ['--tmpfs', imagesRoot] : [])
  ];
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut?: boolean;
  /** Which sandbox tier was actually used. */
  tier: 0 | 1 | 2;
  /** Provider that ran, or `unavailable` when a strict per-call mode was refused. */
  backend?: string;
}

export interface SandboxProvider {
  readonly name: string;
  readonly tier: 0 | 1 | 2;
  /** Check if this provider is available on the current system. */
  isAvailable(): boolean;
  /** Execute a shell command within the sandbox. */
  execute(command: string, options: SandboxExecOptions): Promise<SandboxExecResult>;
}

// ---------------------------------------------------------------------------
// Shared child runner
// ---------------------------------------------------------------------------

/**
 * Spawn a sandboxed shell in its own process group and collect its output.
 * Timeout and abort terminate the whole tree (SIGTERM, then SIGKILL after
 * `killGraceMs`), so `bash -c "sleep 999 & wait"` cannot outlive the call.
 */
function runSandboxChild(
  file: string,
  args: string[],
  spawnOptions: Pick<SpawnOptions, 'cwd' | 'env' | 'shell'>,
  options: SandboxExecOptions,
  tier: 0 | 1,
): Promise<SandboxExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      ...spawnOptions,
      ...treeKillSpawnOptions(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let terminated = false;
    let timedOut = false;
    const terminate = () => {
      if (terminated) return;
      terminated = true;
      terminateProcessTree(child, options.killGraceMs ?? TREE_KILL_GRACE_MS);
    };

    options.signal?.addEventListener('abort', terminate, { once: true });
    const timer = options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => {
        if (terminated) return;
        timedOut = true;
        terminate();
      }, options.timeoutMs)
      : undefined;
    const cleanup = () => {
      options.signal?.removeEventListener('abort', terminate);
      if (timer) clearTimeout(timer);
    };

    child.stdout!.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr!.on('data', (chunk) => { stderr += chunk.toString(); });

    child.on('close', (code, signal) => {
      cleanup();
      resolve({ stdout, stderr, code, signal, tier, ...(timedOut ? { timedOut: true } : {}) });
    });

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });

    if (options.signal?.aborted) terminate();
  });
}

// ---------------------------------------------------------------------------
// macOS sandbox-exec provider
// ---------------------------------------------------------------------------

function normalizeWorkspaceRoots(workspace: string | string[]): string[] {
  const list = (Array.isArray(workspace) ? workspace : [workspace])
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(list)];
}

/** Seatbelt matches the real path (/var → /private/var). Missing paths stay literal. */
function canonicalSandboxPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function canonicalizeExecOptions(options: SandboxExecOptions): SandboxExecOptions {
  const home = canonicalSandboxPath(options.env.HOME ?? process.env.HOME ?? '/tmp');
  const workspace = Array.isArray(options.workspace)
    ? options.workspace.map((root) => canonicalSandboxPath(root))
    : canonicalSandboxPath(options.workspace);
  return {
    ...options,
    cwd: canonicalSandboxPath(options.cwd),
    workspace,
    env: { ...options.env, HOME: home },
  };
}

/** Home directories the OS sandbox hides. Shared by seatbelt and bwrap. */
export const OS_SANDBOX_SENSITIVE_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker'] as const;

function buildSeatbeltProfile(
  workspace: string | string[],
  home: string,
  allowNetwork: boolean,
  attachments?: { root?: string; sessionId?: string }
): string {
  const roots = normalizeWorkspaceRoots(workspace);
  // Seatbelt is last-match-wins. Workspace allows must be written first so a
  // later sensitive-directory deny still wins when the workspace is $HOME or
  // otherwise covers those directories. Network deny stays after the allows.
  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '',
    '; --- Allow workspace ---',
  ];
  for (const root of roots) {
    lines.push(`(allow file-read* (subpath "${root}"))`);
    lines.push(`(allow file-write* (subpath "${root}"))`);
  }

  lines.push('', '; --- Deny access to sensitive directories ---');
  for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
    lines.push(`(deny file-read* (subpath "${home}/${dir}"))`);
    lines.push(`(deny file-write* (subpath "${home}/${dir}"))`);
  }

  if (!allowNetwork) {
    lines.push('', '; --- Deny network ---', '(deny network*)');
  }

  lines.push(...attachmentSeatbeltRules(attachments?.root, attachments?.sessionId));

  return lines.join('\n') + '\n';
}

/** Network is permitted only when the caller asks for it. */
export function explicitNetworkAllowed(allowNetwork: boolean | undefined): boolean {
  return allowNetwork === true;
}

/** Visible for testing. */
export { buildSeatbeltProfile };

export class MacOSSandboxProvider implements SandboxProvider {
  readonly name = 'sandbox-exec';
  readonly tier = 1 as const;
  private static availabilityCache: boolean | undefined;

  isAvailable(): boolean {
    if (process.platform !== 'darwin') return false;
    if (MacOSSandboxProvider.availabilityCache !== undefined) {
      return MacOSSandboxProvider.availabilityCache;
    }
    if (!existsSync('/usr/bin/sandbox-exec')) {
      MacOSSandboxProvider.availabilityCache = false;
      return false;
    }

    const smoke = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1)\n(allow default)\n', '/usr/bin/true'],
      {
        encoding: 'utf8',
        timeout: 3000
      }
    );
    MacOSSandboxProvider.availabilityCache = smoke.status === 0;
    return MacOSSandboxProvider.availabilityCache;
  }

  async execute(command: string, options: SandboxExecOptions): Promise<SandboxExecResult> {
    const normalized = canonicalizeExecOptions(options);
    const home = normalized.env.HOME ?? '/tmp';
    const profile = buildSeatbeltProfile(
      normalized.workspace,
      home,
      explicitNetworkAllowed(normalized.allowNetwork),
      { root: normalized.attachmentsRoot, sessionId: normalized.sessionId },
    );

    // Write profile to a temp file (sandbox-exec requires a file path)
    const profilePath = join(tmpdir(), `sandbox-${createId('sb')}.sb`);
    writeFileSync(profilePath, profile, 'utf8');

    try {
      return await this.spawnSandboxed(profilePath, command, normalized);
    } finally {
      try { unlinkSync(profilePath); } catch { /* ignore cleanup errors */ }
    }
  }

  private spawnSandboxed(
    profilePath: string,
    command: string,
    options: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    return runSandboxChild(
      'sandbox-exec',
      ['-f', profilePath, '--', 'bash', '-c', command],
      { cwd: options.cwd, env: options.env },
      options,
      1,
    );
  }
}

// ---------------------------------------------------------------------------
// Linux bubblewrap provider
// ---------------------------------------------------------------------------

/**
 * Bubblewrap argv without the trailing command.
 * Mounts apply in order: workspace `--bind` first, then an empty `--tmpfs`
 * on each sensitive home directory that exists, so a workspace of `$HOME`
 * cannot re-expose `~/.ssh` and the other secret directories.
 * `--unshare-net` is present only when `allowNetwork !== true`.
 */
export function buildBwrapArgs(
  workspace: string | string[],
  home: string,
  allowNetwork: boolean | undefined,
  extras?: {
    attachmentsRoot?: string;
    sessionId?: string;
    exists?: (path: string) => boolean;
  },
): string[] {
  const exists = extras?.exists ?? existsSync;
  const roots = normalizeWorkspaceRoots(workspace);
  const sensitive = OS_SANDBOX_SENSITIVE_HOME_DIRS
    .map((dir) => join(home, dir))
    .filter((dirPath) => exists(dirPath));
  const args = [
    '--ro-bind', '/', '/',
    // /tmp must come before the workspace binds or a workspace under /tmp
    // would be hidden by the empty tmpfs.
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    ...roots.flatMap((root) => ['--bind', root, root]),
    '--unshare-pid',
    '--die-with-parent',
    ...sensitive.flatMap((dirPath) => ['--tmpfs', dirPath]),
    ...attachmentBwrapArgs(extras?.attachmentsRoot, extras?.sessionId, exists),
  ];
  if (allowNetwork !== true) args.push('--unshare-net');
  return args;
}

export class LinuxBwrapProvider implements SandboxProvider {
  readonly name = 'bwrap';
  readonly tier = 1 as const;

  isAvailable(): boolean {
    if (process.platform !== 'linux') return false;
    const result = spawnSync('bwrap', ['--version'], { encoding: 'utf8', timeout: 3000 });
    return result.status === 0;
  }

  async execute(command: string, options: SandboxExecOptions): Promise<SandboxExecResult> {
    const normalized = canonicalizeExecOptions(options);
    const home = normalized.env.HOME ?? '/tmp';
    const args = [
      ...buildBwrapArgs(normalized.workspace, home, normalized.allowNetwork, {
        attachmentsRoot: normalized.attachmentsRoot,
        sessionId: normalized.sessionId,
      }),
      '--',
      'bash',
      '-c',
      command,
    ];
    return this.spawnBwrap(args, normalized);
  }

  private spawnBwrap(
    args: string[],
    options: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    return runSandboxChild('bwrap', args, { cwd: options.cwd, env: options.env }, options, 1);
  }
}

// ---------------------------------------------------------------------------
// Tier 0 fallback (no OS sandbox, just env sanitization)
// ---------------------------------------------------------------------------

const CONTAINER_UNAVAILABLE_STDERR = 'Isolation container is not available; command was not run.';

/** Container isolation is not implemented. It must not run commands and must not look like direct. */
class UnavailableContainerProvider implements SandboxProvider {
  readonly name = 'unavailable';
  readonly tier = 0 as const;

  isAvailable(): boolean {
    return false;
  }

  async execute(): Promise<SandboxExecResult> {
    return containerIsolationRefusal();
  }
}

function containerIsolationRefusal(): SandboxExecResult {
  return {
    stdout: '',
    stderr: CONTAINER_UNAVAILABLE_STDERR,
    code: 126,
    signal: null,
    tier: 0,
    backend: 'unavailable',
  };
}

export class DirectProvider implements SandboxProvider {
  readonly name = 'direct';
  readonly tier = 0 as const;

  isAvailable(): boolean {
    return true; // always available
  }

  async execute(command: string, options: SandboxExecOptions): Promise<SandboxExecResult> {
    return runSandboxChild(command, [], { cwd: options.cwd, env: options.env, shell: true }, options, 0);
  }
}

// ---------------------------------------------------------------------------
// SandboxManager — auto-selects the best available provider
// ---------------------------------------------------------------------------

export type SandboxModeResolver = SandboxMode | (() => SandboxMode);

export class SandboxManager {
  private provider: SandboxProvider;
  private mode: SandboxMode;
  private readonly resolveMode: () => SandboxMode;

  constructor(mode: SandboxModeResolver = 'auto') {
    this.resolveMode = typeof mode === 'function' ? mode : () => mode;
    this.mode = this.resolveMode();
    this.provider = this.selectProvider(this.mode);
  }

  get activeProvider(): SandboxProvider {
    this.refreshProvider();
    return this.provider;
  }

  get activeTier(): 0 | 1 | 2 {
    return this.activeProvider.tier;
  }

  /**
   * Execute a shell command in the sandbox.
   *
   * Builtin hardline commands are refused before provider selection, so
   * direct, OS, and container/computer backends all miss the spawn.
   * Then applies Tier 0 env sanitization and delegates to the provider.
   * Tool children lose credential env names unless the caller sets
   * `envOptions.stripCredentials` to false. Network is off unless
   * `allowNetwork` is true (seatbelt / bwrap). bash, bg_run, and work_evidence
   * pass true so curl, npm, git fetch, and gh keep working. Direct mode has no network namespace.
   */
  async execute(
    command: string,
    cwd: string,
    options?: {
      workspace?: string | string[];
      timeoutMs?: number;
      signal?: AbortSignal;
      allowNetwork?: boolean;
      envOptions?: SanitizeEnvOptions;
      sessionId?: string;
      /**
       * Per-call isolation. When set with `strict`, an unavailable mode does not
       * fall back to direct — the command is not started.
       */
      mode?: SandboxMode;
      strict?: boolean;
    },
  ): Promise<SandboxExecResult> {
    const refused = commandHardlineProcessRefusal(command);
    if (refused) {
      return { stdout: '', stderr: refused.stderr, code: refused.code, signal: null, tier: 0 };
    }
    this.refreshProvider();
    // Container is unimplemented. A saved container mode must refuse even if this
    // call asks for direct, and a per-call container mode must refuse even if the
    // instance was direct. `options.mode ?? this.mode` let direct overwrite container.
    if (this.mode === 'container' || options?.mode === 'container') {
      return containerIsolationRefusal();
    }
    let provider = this.provider;
    if (options?.mode) {
      const picked = this.selectProvider(options.mode);
      if (options.strict && !explicitModeHonored(options.mode, picked)) {
        return {
          stdout: '',
          stderr: `Isolation ${options.mode} is not available; command was not run.`,
          code: 126,
          signal: null,
          tier: 0,
          backend: 'unavailable'
        };
      }
      provider = picked;
    }
    const env = sanitizeSpawnEnv({
      ...options?.envOptions,
      stripCredentials: options?.envOptions?.stripCredentials ?? true,
    });
    const result = await provider.execute(command, {
      cwd,
      workspace: options?.workspace ?? cwd,
      env,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      allowNetwork: explicitNetworkAllowed(options?.allowNetwork),
      sessionId: options?.sessionId,
      attachmentsRoot: currentAttachmentsRoot(),
    });
    return { ...result, backend: provider.name };
  }

  private refreshProvider(): void {
    const next = this.resolveMode();
    if (next === this.mode) return;
    this.mode = next;
    this.provider = this.selectProvider(next);
  }

  private selectProvider(mode: SandboxMode): SandboxProvider {
    // Never fall through to DirectProvider. Callers that skip the tool gate
    // and omit `strict` still get a provider that will not spawn.
    if (mode === 'container') return new UnavailableContainerProvider();

    if (mode === 'cloudflare-computer') {
      return new CloudflareComputerProvider();
    }

    if (mode === 'direct') {
      return new DirectProvider();
    }

    if (mode === 'os' || mode === 'auto') {
      const macOS = new MacOSSandboxProvider();
      if (macOS.isAvailable()) return macOS;

      const bwrap = new LinuxBwrapProvider();
      if (bwrap.isAvailable()) return bwrap;

      if (mode === 'os') {
        // Explicitly requested but not available — still fall back gracefully
        return new DirectProvider();
      }
    }

    // Configured 'auto' with no OS sandbox. Explicit container is returned
    // above and is not downgraded to direct.
    return new DirectProvider();
  }
}

function explicitModeHonored(mode: SandboxMode, provider: SandboxProvider): boolean {
  switch (mode) {
    case 'direct':
      return provider.name === 'direct';
    case 'os':
      return provider.tier === 1;
    case 'cloudflare-computer':
      return provider.name === 'cloudflare-computer' && provider.isAvailable();
    case 'container':
      return false;
    case 'auto':
      return true;
    default: {
      const neverMode: never = mode;
      return neverMode;
    }
  }
}

/** Create a SandboxManager from Lab KV (when bound) or env fallback. */
export function createSandboxFromEnv(env?: NodeJS.ProcessEnv): SandboxManager {
  const e = env ?? process.env;
  return new SandboxManager(() => resolveSandboxMode(getBoundSandboxSettingsStore(), e));
}

export { parseSandboxMode };
